// Collects live information every ~30 minutes and writes one file for the site: <out>/live.json
//
//  1. DTEK schedule from two places (the DTEK page and the outage-data-ua mirror); the newer one wins.
//  2. Outages going on right now at each address, from the DTEK address form (emergency repairs,
//     hourly schedule), for every street of Boryspil.
//  3. Posts from public Telegram channels about electricity (t.me/s web preview, no account).
//     The ElectroNews daily forecast is parsed and compared with the DTEK schedule.
//  4. Schedule changes: the new DTEK schedule is compared with the previous live.json.
//  5. Outage history (<out>/outage-history.json): the outages of this scan laid over the previous
//     history (lib/outage-history.mjs). Without a previous history it starts from the seed file.
//
// Each source can fail on its own; the file then says which source failed and keeps the rest.
//
// Usage: node collector/collect-live.mjs [--out DIR] [--prev FILE] [--prev-history FILE] [--no-dtek] [--limit N]

import fs from 'node:fs/promises';
import path from 'node:path';
import { TELEGRAM, OUTAGE_DATA_UA } from './sources.mjs';
import { parsePreview, classify, mentionedGroups, parseForecast, forecastDate } from '../lib/telegram.mjs';
import { pickSchedule, scheduleChanges, trimChanges, outageItems, crossCheck } from '../lib/live.mjs';
import { applyScan } from '../lib/outage-history.mjs';

const arg = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; };
const OUT_DIR = path.resolve(arg('--out', 'live'));
const PREV = arg('--prev', path.join(OUT_DIR, 'live.json'));
const PREV_HISTORY = arg('--prev-history', path.join(OUT_DIR, 'outage-history.json'));
const SEED_HISTORY = 'data/outage-history-seed.json';
const NO_DTEK = process.argv.includes('--no-dtek');
const LIMIT = Number(arg('--limit', Infinity));
const DELAY_MS = Number(process.env.DELAY_MS || 800);
const POST_HOURS = 48; // keep Telegram posts this recent
// The job has 25 minutes; the address scan normally takes ~8. Past this budget, or after this many
// streets in a row without an answer, the scan stops and the run publishes what it has.
const DTEK_BUDGET_MIN = Number(process.env.DTEK_BUDGET_MIN || 15);
const MAX_FAILS_IN_A_ROW = 5;
const FETCH_TIMEOUT_MS = 30000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const sources = {}; // name -> { ok, at, error?, ... } shown on the site
const mark = (name, info) => { sources[name] = { at: new Date().toISOString(), ...info }; };

async function getText(url) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'uk-UA,uk;q=0.9' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

/* ---------- Telegram ---------- */

async function telegram() {
  const posts = [];
  const forecasts = [];
  const since = Date.now() - POST_HOURS * 3600000;
  for (const src of TELEGRAM) {
    try {
      let all = [];
      let before = '';
      for (let p = 0; p < (src.pages || 1); p++) {
        const html = await getText(`https://t.me/s/${src.channel}${before}`);
        const page = parsePreview(html);
        if (!page.length) break;
        all = page.concat(all);
        before = `?before=${page[0].id}`;
      }
      let kept = 0;
      for (const post of all) {
        const kind = classify(post.text);
        if (src.forecast && kind === 'forecast') {
          const date = forecastDate(post.text, post.date);
          const groups = parseForecast(post.text);
          if (date && Object.keys(groups).length) forecasts.push({ date, groups, url: post.url, posted: post.date, edited: post.edited, asOf: post.text.match(/станом на (\d{1,2}:\d{2})/)?.[1] || null, source: src.name });
        }
        if (new Date(post.date).getTime() < since) continue;
        if (!post.text && !post.photos.length) continue;
        if (src.filter && !src.filter.test(post.text)) continue;
        if (/pinned a (photo|message|file)/.test(post.text)) continue;
        posts.push({
          channel: src.channel, source: src.name, url: post.url, date: post.date, edited: post.edited,
          kind: kind || 'info', groups: mentionedGroups(post.text), text: post.text.slice(0, 1500), photo: post.photos[0] || null,
        });
        kept++;
      }
      mark(`telegram:${src.channel}`, { ok: true, name: src.name, url: `https://t.me/${src.channel}`, posts: kept });
    } catch (e) {
      console.warn(`Telegram ${src.channel}: ${e.message}`);
      mark(`telegram:${src.channel}`, { ok: false, name: src.name, url: `https://t.me/${src.channel}`, error: e.message });
    }
  }
  posts.sort((a, b) => (a.date < b.date ? 1 : -1));
  // The newest forecast for each day.
  const byDate = {};
  for (const f of forecasts) if (!byDate[f.date] || f.posted > byDate[f.date].posted) byDate[f.date] = f;
  return { posts, forecasts: Object.values(byDate) };
}

/* ---------- outage-data-ua mirror ---------- */

async function mirror() {
  try {
    const j = JSON.parse(await getText(OUTAGE_DATA_UA));
    mark('outage-data-ua', { ok: true, name: 'outage-data-ua', url: 'https://github.com/Baskerville42/outage-data-ua', update: j.fact?.update || null });
    return { name: 'outage-data-ua', fact: j.fact, preset: j.preset, attention: j.attention?.text || null };
  } catch (e) {
    mark('outage-data-ua', { ok: false, name: 'outage-data-ua', url: 'https://github.com/Baskerville42/outage-data-ua', error: e.message });
    return null;
  }
}

/* ---------- DTEK website ---------- */

async function dtek() {
  if (NO_DTEK) return { schedule: null, outages: null };
  const { chromium } = await import('playwright');
  const { openPage, readInline, fetchStreetRaw, CITY, PAGE_URL } = await import('../lib/dtek.mjs');
  const browser = await chromium.launch({ headless: true });
  const started = Date.now();
  let schedule = null, outages = null;
  // A new page when the old one stops answering (the session may have expired); the old one is closed.
  const reopen = async (old) => {
    const fresh = await openPage(browser, { attempts: 1 }).catch(() => null);
    if (!fresh) return old;
    await old.context().close().catch(() => {});
    return fresh;
  };
  try {
    let page = await openPage(browser, { attempts: 2 });
    const inline = await readInline(page);
    if (inline.fact && inline.preset) schedule = { name: 'ДТЕК КРЕМ', fact: inline.fact, preset: inline.preset };
    mark('dtek-schedule', { ok: !!schedule, name: 'Сайт ДТЕК КРЕМ', url: PAGE_URL, update: inline.fact?.update || null });

    const streets = (inline.streets?.[CITY] || []).slice(0, LIMIT);
    const raw = {};
    let failed = 0, inARow = 0, stopped = null;
    const unread = [];
    const deadline = started + DTEK_BUDGET_MIN * 60000;
    for (const s of streets) {
      // When DTEK stops answering (it sometimes blocks GitHub's servers for hours), stop early so
      // that the rest of live.json (schedule, Telegram, history) is still published this run.
      if (!stopped && inARow >= MAX_FAILS_IN_A_ROW) stopped = `${inARow} вулиць поспіль не відповіли`;
      if (!stopped && Date.now() > deadline) stopped = `не встигли за ${DTEK_BUDGET_MIN} хв`;
      if (stopped) { failed++; unread.push(s); continue; }
      let ok = false;
      for (let attempt = 1; attempt <= 2 && !ok; attempt++) {
        try { raw[s] = await fetchStreetRaw(page, s); ok = true; } catch (e) {
          await page.waitForTimeout(4000 * attempt);
          if (attempt === 1) page = await reopen(page);
        }
      }
      if (ok) inARow = 0; else { failed++; inARow++; unread.push(s); }
      await page.waitForTimeout(DELAY_MS);
    }
    if (stopped) console.warn(`DTEK: scan stopped (${stopped}), ${failed} of ${streets.length} streets not read`);
    // A mostly failed scan says nothing reliable about outages.
    if (streets.length && failed < streets.length * 0.2) {
      // Streets that did not answer: the outage history keeps their outages as they were.
      outages = { ...outageItems(raw), ...(unread.length ? { failed: unread } : {}) };
      mark('dtek-outages', { ok: true, name: 'ДТЕК КРЕМ, відключення за адресами', url: PAGE_URL, streets: streets.length, failed });
    } else {
      mark('dtek-outages', { ok: false, name: 'ДТЕК КРЕМ, відключення за адресами', url: PAGE_URL, error: `не відповіли ${failed} з ${streets.length} вулиць${stopped ? ` (${stopped})` : ''}` });
    }
  } catch (e) {
    console.warn(`DTEK: ${e.message}`);
    mark('dtek-schedule', { ok: false, name: 'Сайт ДТЕК КРЕМ', url: PAGE_URL, error: e.message });
  } finally {
    await browser.close();
  }
  return { schedule, outages };
}

/* ---------- main ---------- */

async function main() {
  const now = new Date().toISOString();
  const prev = JSON.parse(await fs.readFile(PREV, 'utf8').catch(() => 'null'));

  const [tg, mirrorSchedule, site] = await Promise.all([telegram(), mirror(), dtek()]);

  // Never go back to an older copy of the schedule than the one already published.
  const prevSched = prev?.schedule ? { ...prev.schedule, name: prev.schedule.from } : null;
  const picked = pickSchedule([site.schedule, mirrorSchedule, prevSched]);
  const chosen = picked === prevSched ? null : picked;
  const attention = mirrorSchedule?.attention || prev?.schedule?.attention || null;
  const best = chosen || prevSched;
  const schedule = best ? { from: best.name, fact: best.fact, preset: best.preset, attention } : null;

  const fresh = chosen ? scheduleChanges(prev?.schedule?.fact, chosen.fact, now) : [];
  const changes = trimChanges([...fresh, ...(prev?.changes || [])]);

  const checks = tg.forecasts.map((f) => ({
    date: f.date, source: f.source, url: f.url, asOf: f.asOf, groups: crossCheck(schedule?.fact, f),
  }));

  // Outages: if the scan failed this time, keep the previous list while it is still current.
  let outages = site.outages ? { at: now, ...site.outages } : null;
  if (!outages && prev?.outages) {
    const items = prev.outages.items.filter((x) => !x.to || new Date(x.to).getTime() > Date.now());
    outages = { ...prev.outages, items, stale: true };
  }

  const live = {
    updated: now,
    schedule,
    changes,
    checks,
    outages,
    posts: tg.posts.length ? tg.posts : (prev?.posts || []),
    sources,
  };
  await fs.mkdir(OUT_DIR, { recursive: true });
  await fs.writeFile(path.join(OUT_DIR, 'live.json'), JSON.stringify(live));

  // Outage history. A scan of only a few streets (--limit) would close every other outage.
  if (LIMIT === Infinity) {
    const readJson = (f) => fs.readFile(f, 'utf8').then(JSON.parse).catch(() => null);
    const before = (await readJson(PREV_HISTORY)) || (await readJson(SEED_HISTORY));
    const history = applyScan(before, site.outages ? outages : null);
    await fs.writeFile(path.join(OUT_DIR, 'outage-history.json'), JSON.stringify(history));
    const open = history.events.filter((e) => e.end == null).reduce((n, e) => n + e.h.length, 0);
    console.log(`Outage history: ${history.scans} scans since ${history.since ? new Date(history.since * 60000).toISOString() : '—'}, `
      + `${history.events.length} entries, ${open} houses with an outage now${before ? '' : ' (new history)'}`);
  }
  const n = outages?.items.reduce((s, x) => s + x.h.length, 0) || 0;
  console.log(`Schedule from ${schedule?.from || '—'} (${schedule?.fact?.update || '—'}), ${fresh.length} new changes, `
    + `${n} houses with an outage now, ${tg.posts.length} posts, forecasts: ${tg.forecasts.map((f) => f.date).join(', ') || '—'}`);
  for (const [k, v] of Object.entries(sources)) console.log(`  ${v.ok ? 'ok ' : 'ERR'} ${k}${v.error ? `: ${v.error}` : ''}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
