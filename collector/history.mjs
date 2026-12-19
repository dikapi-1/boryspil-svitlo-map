// Keeps site/data/history.json: hours without power per group per day, by the DTEK schedule,
// and the day's half hours ("s": 48 characters per group, see daySlotString in lib/history.mjs),
// which the site needs to tell emergency outages outside the schedule from scheduled ones.
//
// Today and tomorrow come from the current schedule (site/data/schedule.json, written by the nightly
// collection) and are marked partial: the schedule can still change. Past days are taken from the
// git history of the outage-data-ua mirror: its last version of each day is that day's final schedule.
// The mirror squashes its history from time to time (on 12.12.2026 everything before was lost), so
// a day the mirror no longer has is read from the ElectroNews Бориспіль daily forecast post instead
// (its last edit carries DTEK's final schedule as text); such days are marked src: "tg".
// Days already stored as final are not fetched again; a run fills at most MAX_FETCH missing days.
//
// Usage: node collector/history.mjs [--days 100]   (GITHUB_TOKEN raises the GitHub API limit)

import fs from 'node:fs/promises';
import { daySummary, daySlots, forecastSlots, factDay, kyivDate, kyivDayEnd, kyivDayStart, forecastSummary, saysNoOutages, bestForecasts } from '../lib/history.mjs';
import { parsePreview, parseForecast, forecastDate } from '../lib/telegram.mjs';

const FILE = 'site/data/history.json';
const MIRROR_REPO = 'Baskerville42/outage-data-ua';
const MIRROR_PATH = 'data/kyiv-region.json';
const arg = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; };
const DAYS = Number(arg('--days', 100));
const MAX_FETCH = 110;
const TG_CHANNEL = 'electronewsboryspil';
const TG_MAX_PAGES = 150; // about 20 posts a page
const RETRY_MISSING_DAYS = 14; // days without data are looked up again for this long
const SLOTS_DAYS = 40; // how far back days without half-hour slots are fetched again
const headers = { 'User-Agent': 'boryspil-svitlo-map', Accept: 'application/vnd.github+json', ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) };

async function json(url, h = headers) {
  const r = await fetch(url, { headers: h });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}

/**
 * The mirror's schedule as it was at the end of a Kyiv day: { schedule, at } (time of that version),
 * or null if the mirror has no version from before the day's end.
 */
async function scheduleAtEndOf(date) {
  const commits = await json(`https://api.github.com/repos/${MIRROR_REPO}/commits?path=${MIRROR_PATH}&until=${kyivDayEnd(date)}&per_page=1`);
  if (!commits.length) return null;
  const schedule = await json(`https://raw.githubusercontent.com/${MIRROR_REPO}/${commits[0].sha}/${MIRROR_PATH}`, { 'User-Agent': headers['User-Agent'] });
  return { schedule, at: new Date(commits[0].commit?.committer?.date || 0) };
}

let tgCache = null;
/** ElectroNews forecast posts back to `oldest` (YYYY-MM-DD): { date: { groups, text, url, posted } }. */
async function telegramForecasts(oldest) {
  if (tgCache) return tgCache;
  const posts = [];
  let before = '';
  const stop = kyivDayStart(oldest).getTime() - 3 * 86400000; // the forecast is posted the evening before
  for (let p = 0; p < TG_MAX_PAGES; p++) {
    const r = await fetch(`https://t.me/s/${TG_CHANNEL}${before}`, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' } });
    if (!r.ok) throw new Error(`t.me: HTTP ${r.status}`);
    const page = parsePreview(await r.text());
    if (!page.length) break;
    for (const post of page) {
      if (!/^\s*Прогноз на/i.test(post.text)) continue;
      const date = forecastDate(post.text, post.date);
      if (date) posts.push({ date, groups: parseForecast(post.text), text: post.text, url: post.url, posted: post.date });
    }
    if (new Date(page[0].date).getTime() < stop) break;
    before = `?before=${page[0].id}`;
    await new Promise((ok) => setTimeout(ok, 500));
  }
  tgCache = bestForecasts(posts);
  return tgCache;
}

/** A past day from the ElectroNews forecast, or { missing: true }. */
function fromTelegram(post) {
  if (!post) return { missing: true };
  const g = forecastSummary(post.groups);
  if (g) return { g, s: forecastSlots(post.groups), src: 'tg', url: post.url };
  if (!Object.keys(post.groups).length && saysNoOutages(post.text)) return { g: {}, none: true, src: 'tg', url: post.url };
  return { missing: true };
}

async function main() {
  const history = JSON.parse(await fs.readFile(FILE, 'utf8').catch(() => 'null')) || { days: {} };
  const now = new Date();

  // Today and tomorrow, from the schedule just collected.
  const current = JSON.parse(await fs.readFile('site/data/schedule.json', 'utf8').catch(() => 'null'));
  for (const offset of [0, 1]) {
    const date = kyivDate(now, offset);
    const day = factDay(current?.fact, date);
    if (day) history.days[date] = { g: daySummary(day), s: daySlots(day), partial: true };
  }

  // Past days, newest first.
  let fetched = 0;
  const needTelegram = [];
  for (let i = 1; i <= DAYS && fetched < MAX_FETCH; i++) {
    const date = kyivDate(now, -i);
    const have = history.days[date];
    // Days stored before the half-hour slots were kept get them once, from the mirror or else from
    // the ElectroNews forecast; the totals already stored are kept.
    const noSlots = have?.g && !have.none && !have.s && have.src !== 'tg' && !have.noSlots && i <= SLOTS_DAYS;
    if (have && !have.partial && !(have.missing && i <= RETRY_MISSING_DAYS) && !noSlots) continue;
    fetched++;
    try {
      const s = await scheduleAtEndOf(date);
      const day = s && factDay(s.schedule.fact, date);
      if (day) history.days[date] = { g: daySummary(day), s: daySlots(day) };
      // The mirror's last version before that day's end is from an earlier day: the mirror lost that day.
      else if (!s || s.at < kyivDayStart(date)) needTelegram.push(date);
      // The mirror had a version that day but no schedule for it: no hourly outages were planned.
      else history.days[date] = noSlots ? { ...have, noSlots: true } : { g: {}, none: true };
    } catch (e) {
      console.warn(`${date}: ${e.message}`); // try again next run
      if (/HTTP 403|HTTP 429/.test(e.message)) break; // rate limited
    }
  }

  if (needTelegram.length) {
    try {
      const forecasts = await telegramForecasts(needTelegram[needTelegram.length - 1]);
      for (const date of needTelegram) {
        const t = fromTelegram(forecasts[date]), have = history.days[date];
        history.days[date] = have?.g && !have.none && !have.missing ? { ...have, ...(t.s ? { s: t.s } : { noSlots: true }) } : t;
      }
    } catch (e) {
      console.warn(`Telegram: ${e.message}`);
    }
  }

  // Keep a year at most.
  const oldest = kyivDate(now, -366);
  for (const d of Object.keys(history.days)) if (d < oldest) delete history.days[d];
  history.days = Object.fromEntries(Object.entries(history.days).sort(([a], [b]) => (a < b ? -1 : 1)));
  history.updated = now.toISOString();
  await fs.writeFile(FILE, JSON.stringify(history));
  const final = Object.values(history.days).filter((v) => v.g && !v.partial).length;
  const tg = Object.values(history.days).filter((v) => v.src === 'tg').length;
  console.log(`history: ${Object.keys(history.days).length} days (${final} final, ${tg} from Telegram), fetched ${fetched}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
