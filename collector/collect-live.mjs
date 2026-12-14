// Collects live information every ~30 minutes and writes one file for the site: <out>/live.json
//
//  1. DTEK schedule from two places (the DTEK page and the outage-data-ua mirror); the newer one wins.
//  2. Outages going on right now at each address, from the DTEK address form (emergency repairs,
//     hourly schedule), for every street of Boryspil.
//  3. Posts from public Telegram channels about electricity (t.me/s web preview, no account).
//     The ElectroNews daily forecast is parsed and compared with the DTEK schedule.
//  4. Schedule changes: the new DTEK schedule is compared with the previous live.json.
//
// Each source can fail on its own; the file then says which source failed and keeps the rest.
//
// Usage: node collector/collect-live.mjs [--out DIR] [--prev FILE] [--no-dtek] [--limit N]

import fs from 'node:fs/promises';
import path from 'node:path';
import { TELEGRAM, OUTAGE_DATA_UA } from './sources.mjs';
import { parsePreview, classify, mentionedGroups, parseForecast, forecastDate } from '../lib/telegram.mjs';
import { streetIndex, commentSignal, summarize } from '../lib/comments.mjs';
import { pickSchedule, scheduleChanges, trimChanges, outageItems, crossCheck } from '../lib/live.mjs';

const arg = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; };
const OUT_DIR = path.resolve(arg('--out', 'live'));
const PREV = arg('--prev', path.join(OUT_DIR, 'live.json'));
const NO_DTEK = process.argv.includes('--no-dtek');
const LIMIT = Number(arg('--limit', Infinity));
const DELAY_MS = Number(process.env.DELAY_MS || 800);
const POST_HOURS = 48; // keep Telegram posts this recent
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const sources = {}; // name -> { ok, at, error?, ... } shown on the site
const mark = (name, info) => { sources[name] = { at: new Date().toISOString(), ...info }; };

async function getText(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'uk-UA,uk;q=0.9' } });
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
  let schedule = null, outages = null;
  try {
    let page = await openPage(browser);
    const inline = await readInline(page);
    if (inline.fact && inline.preset) schedule = { name: 'ДТЕК КРЕМ', fact: inline.fact, preset: inline.preset };
    mark('dtek-schedule', { ok: !!schedule, name: 'Сайт ДТЕК КРЕМ', url: PAGE_URL, update: inline.fact?.update || null });

    const streets = (inline.streets?.[CITY] || []).slice(0, LIMIT);
    const raw = {};
    let failed = 0;
    for (const s of streets) {
      let ok = false;
      for (let attempt = 1; attempt <= 2 && !ok; attempt++) {
        try { raw[s] = await fetchStreetRaw(page, s); ok = true; } catch (e) {
          await page.waitForTimeout(4000 * attempt);
          if (attempt === 1) page = await openPage(browser).catch(() => page);
        }
      }
      if (!ok) failed++;
      await page.waitForTimeout(DELAY_MS);
    }
    // A mostly failed scan says nothing reliable about outages.
    if (streets.length && failed < streets.length * 0.2) {
      outages = outageItems(raw);
      mark('dtek-outages', { ok: true, name: 'ДТЕК КРЕМ, відключення за адресами', url: PAGE_URL, streets: streets.length, failed });
    } else {
      mark('dtek-outages', { ok: false, name: 'ДТЕК КРЕМ, відключення за адресами', url: PAGE_URL, error: `не відповіли ${failed} з ${streets.length} вулиць` });
    }
  } catch (e) {
    console.warn(`DTEK: ${e.message}`);
    mark('dtek-schedule', { ok: false, name: 'Сайт ДТЕК КРЕМ', url: PAGE_URL, error: e.message });
  } finally {
    await browser.close();
  }
  return { schedule, outages };
}

/* ---------- residents' comments (Telegram API) ---------- */

const COMMENT_WINDOW_MIN = 120; // same window as residents' reports on the site

async function comments(prev) {
  const { TG_API_ID, TG_API_HASH, TG_SESSION } = process.env;
  const channels = TELEGRAM.filter((t) => t.comments).map((t) => t.channel);
  if (!TG_API_ID || !TG_API_HASH || !TG_SESSION || !channels.length) return null;
  const name = 'Коментарі мешканців у Telegram';
  try {
    const { readComments } = await import('./fetch-comments.mjs');
    const { comments: list, errors } = await readComments({
      apiId: TG_API_ID, apiHash: TG_API_HASH, session: TG_SESSION, channels, hours: 6,
    });
    const groups = JSON.parse(await fs.readFile(path.resolve('site/data/groups.json'), 'utf8'));
    const index = streetIndex(groups.streets || {});
    const items = list.map((c) => commentSignal(c, index)).filter(Boolean);
    const failed = Object.keys(errors);
    mark('telegram-comments', {
      ok: failed.length < channels.length, name, url: `https://t.me/${channels[0]}`,
      comments: list.length, signals: items.length, ...(failed.length ? { error: Object.entries(errors).map(([k, v]) => `${k}: ${v}`).join('; ') } : {}),
    });
    return { updated: new Date().toISOString(), ...summarize(items, COMMENT_WINDOW_MIN), items: items.slice(0, 60) };
  } catch (e) {
    console.warn(`Comments: ${e.message}`);
    mark('telegram-comments', { ok: false, name, url: `https://t.me/${channels[0]}`, error: e.errorMessage || e.message });
    return prev?.comments ? { ...prev.comments, stale: true } : null;
  }
}

/* ---------- main ---------- */

async function main() {
  const now = new Date().toISOString();
  const prev = JSON.parse(await fs.readFile(PREV, 'utf8').catch(() => 'null'));

  const [tg, mirrorSchedule, site, resident] = await Promise.all([telegram(), mirror(), dtek(), comments(prev)]);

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
    // Residents' comments: { updated, windowMin, addresses: [{s, h, g, on, off, last, lastStatus}],
    // groups: { "3.2": {on, off, last, lastStatus} }, items: [{date, url, text, state, groups, addresses}] }.
    // addresses/groups have the same shape as the residents' reports server (worker/ GET /reports).
    comments: resident,
    sources,
  };
  await fs.mkdir(OUT_DIR, { recursive: true });
  await fs.writeFile(path.join(OUT_DIR, 'live.json'), JSON.stringify(live));
  const n = outages?.items.reduce((s, x) => s + x.h.length, 0) || 0;
  console.log(`Schedule from ${schedule?.from || '—'} (${schedule?.fact?.update || '—'}), ${fresh.length} new changes, `
    + `${n} houses with an outage now, ${tg.posts.length} posts, ${resident ? `${resident.items.length} comment signals, ` : ''}forecasts: ${tg.forecasts.map((f) => f.date).join(', ') || '—'}`);
  for (const [k, v] of Object.entries(sources)) console.log(`  ${v.ok ? 'ok ' : 'ERR'} ${k}${v.error ? `: ${v.error}` : ''}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
