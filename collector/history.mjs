// Keeps site/data/history.json: hours without power per group per day, by the DTEK schedule.
//
// Today and tomorrow come from the current schedule (site/data/schedule.json, written by the nightly
// collection) and are marked partial: the schedule can still change. Past days are taken from the
// git history of the outage-data-ua mirror: its last version of each day is that day's final schedule.
// Days already stored as final are not fetched again; a run fills at most MAX_FETCH missing days.
//
// Usage: node collector/history.mjs [--days 62]   (GITHUB_TOKEN raises the GitHub API limit)

import fs from 'node:fs/promises';
import { daySummary, factDay, kyivDate, kyivDayEnd } from '../lib/history.mjs';

const FILE = 'site/data/history.json';
const MIRROR_REPO = 'Baskerville42/outage-data-ua';
const MIRROR_PATH = 'data/kyiv-region.json';
const arg = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; };
const DAYS = Number(arg('--days', 62));
const MAX_FETCH = 70;
const headers = { 'User-Agent': 'boryspil-svitlo-map', Accept: 'application/vnd.github+json', ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) };

async function json(url, h = headers) {
  const r = await fetch(url, { headers: h });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}

/** The mirror's schedule as it was at the end of a Kyiv day, or null if the mirror did not exist yet. */
async function scheduleAtEndOf(date) {
  const commits = await json(`https://api.github.com/repos/${MIRROR_REPO}/commits?path=${MIRROR_PATH}&until=${kyivDayEnd(date)}&per_page=1`);
  if (!commits.length) return null;
  return json(`https://raw.githubusercontent.com/${MIRROR_REPO}/${commits[0].sha}/${MIRROR_PATH}`, { 'User-Agent': headers['User-Agent'] });
}

async function main() {
  const history = JSON.parse(await fs.readFile(FILE, 'utf8').catch(() => 'null')) || { days: {} };
  const now = new Date();

  // Today and tomorrow, from the schedule just collected.
  const current = JSON.parse(await fs.readFile('site/data/schedule.json', 'utf8').catch(() => 'null'));
  for (const offset of [0, 1]) {
    const date = kyivDate(now, offset);
    const day = factDay(current?.fact, date);
    if (day) history.days[date] = { g: daySummary(day), partial: true };
  }

  // Past days, newest first, until the mirror's history runs out.
  let fetched = 0;
  for (let i = 1; i <= DAYS && fetched < MAX_FETCH; i++) {
    const date = kyivDate(now, -i);
    const have = history.days[date];
    if (have?.missing) break; // the mirror's history starts after this day
    if (have && !have.partial) continue;
    fetched++;
    try {
      const s = await scheduleAtEndOf(date);
      if (!s) { history.days[date] = { missing: true }; break; }
      const day = factDay(s.fact, date);
      // No schedule for that day in the final version: no hourly outages were planned.
      history.days[date] = day ? { g: daySummary(day) } : { g: {}, none: true };
    } catch (e) {
      console.warn(`${date}: ${e.message}`); // try again next run
      if (/HTTP 403|HTTP 429/.test(e.message)) break; // rate limited
    }
  }

  // Keep a year at most.
  const oldest = kyivDate(now, -366);
  for (const d of Object.keys(history.days)) if (d < oldest) delete history.days[d];
  history.days = Object.fromEntries(Object.entries(history.days).sort(([a], [b]) => (a < b ? -1 : 1)));
  history.updated = now.toISOString();
  await fs.writeFile(FILE, JSON.stringify(history));
  const final = Object.values(history.days).filter((v) => v.g && !v.partial).length;
  console.log(`history: ${Object.keys(history.days).length} days (${final} final), fetched ${fetched}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
