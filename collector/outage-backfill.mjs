// Builds the start of the outage history (data/outage-history-seed.json) from earlier copies of
// live.json. The live-data branch is force-pushed on every run, so its git history keeps only the
// latest copy, but GitHub still serves the earlier commits by their id for a while, and the
// repository's recent push events name them. The live collection starts from this file when the
// live-data branch has no outage-history.json yet.
//
// Usage: node collector/outage-backfill.mjs [--out data/outage-history-seed.json] [extra live.json files...]
//        (GITHUB_TOKEN raises the GitHub API limit)

import fs from 'node:fs/promises';
import { applyScan, emptyHistory } from '../lib/outage-history.mjs';

const REPO = process.env.GITHUB_REPOSITORY || 'dikapi-1/boryspil-svitlo-map';
const arg = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; };
const OUT = arg('--out', 'data/outage-history-seed.json');
const files = process.argv.slice(2).filter((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--out');
const headers = { 'User-Agent': 'boryspil-svitlo-map', Accept: 'application/vnd.github+json', ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) };

async function liveAt(ref) {
  const r = await fetch(`https://raw.githubusercontent.com/${REPO}/${ref}/live.json`, { headers: { 'User-Agent': headers['User-Agent'] } });
  return r.ok ? r.json() : null;
}

async function main() {
  const refs = new Set(['live-data']);
  for (let page = 1; page <= 3; page++) {
    const r = await fetch(`https://api.github.com/repos/${REPO}/events?per_page=100&page=${page}`, { headers });
    if (!r.ok) break;
    const list = await r.json();
    if (!Array.isArray(list) || !list.length) break;
    for (const e of list) {
      if (e.type !== 'PushEvent' || e.payload?.ref !== 'refs/heads/live-data') continue;
      for (const sha of [e.payload.head, e.payload.before]) if (sha && !/^0+$/.test(sha)) refs.add(sha);
    }
  }
  const snaps = [];
  for (const ref of refs) { const j = await liveAt(ref).catch(() => null); if (j) snaps.push(j); }
  for (const f of files) snaps.push(JSON.parse(await fs.readFile(f, 'utf8')));
  const seen = new Set();
  const scans = snaps
    .map((j) => j.outages)
    .filter((o) => o?.items && !seen.has(o.at) && seen.add(o.at))
    .sort((a, b) => (a.at < b.at ? -1 : 1));
  // Replaying every copy in order gives the same result as collecting them live.
  let hist = emptyHistory();
  for (const o of scans) hist = applyScan(hist, o);
  await fs.writeFile(OUT, JSON.stringify(hist));
  console.log(`${refs.size} refs, ${scans.length} scans (${scans[0]?.at} … ${scans[scans.length - 1]?.at}), ${hist.events.length} entries`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
