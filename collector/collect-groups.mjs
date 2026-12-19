// Collects the outage group of every house in Boryspil and the villages of its hromada from the DTEK KREM website.
//
// The site is behind an anti-bot challenge (Imperva), so it is opened in headless Chromium
// and the requests are sent from inside the page, exactly like the address form does:
//   POST /ua/ajax  method=getHomeNum, city, street  ->  { data: { house: { sub_type_reason: ["GPV5.2"] } } }
// One request returns all houses of a street. Also saves today's/tomorrow's schedule from the page.
//
// Usage: node collector/collect-groups.mjs [--limit N]

import { chromium } from 'playwright';
import { openPage, readInline, fetchStreetRaw, groupsOfRecord, PAGE_URL, CITY } from '../lib/dtek.mjs';
import { SETTLEMENTS, streetKey } from '../lib/settlements.mjs';
import { mergeSeen } from '../lib/group-seen.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';

const DELAY_MS = Number(process.env.DELAY_MS || 1200);
const OUT_DIR = path.resolve('site/data');
const SEEN_PATH = path.resolve('data/group-seen.json');
const limitArg = process.argv.indexOf('--limit');
const LIMIT = limitArg > 0 ? Number(process.argv[limitArg + 1]) : Infinity;
// The job has 60 minutes; a normal run takes ~35. Past this budget the remaining streets are not
// asked and keep their previous data, so a slow run still finishes and commits.
const BUDGET_MIN = Number(process.env.COLLECT_BUDGET_MIN || 42);

async function main() {
  const started = Date.now();
  const browser = await chromium.launch({ headless: true });
  try {
    let page = await openPage(browser);
    const inline = await readInline(page);
    // [settlement, street] pairs: the city first, then the villages.
    const todo = [];
    const settlements = {};
    for (const st of SETTLEMENTS) {
      const list = inline.streets?.[st.dtek] || [];
      if (!list.length) console.warn(`No streets for ${st.dtek} on the page`);
      settlements[st.dtek] = { name: st.name, streets: list.length };
      for (const s of list) todo.push([st.dtek, s]);
    }
    if (!inline.streets?.[CITY]?.length) throw new Error(`No streets for ${CITY} on the page`);
    const streets = todo.slice(0, LIMIT);
    console.log(`${streets.length} streets`);

    const result = {};
    const failed = [];
    let outOfTime = 0;
    for (let i = 0; i < streets.length; i++) {
      const [city, s] = streets[i];
      const key = streetKey(city, s);
      if (Date.now() - started > BUDGET_MIN * 60000) { failed.push(key); outOfTime++; continue; }
      let ok = false;
      for (let attempt = 1; attempt <= 3 && !ok; attempt++) {
        try {
          const raw = await fetchStreetRaw(page, s, city);
          result[key] = Object.fromEntries(Object.entries(raw).map(([h, v]) => [h, groupsOfRecord(v)]));
          ok = true;
        } catch (e) {
          console.warn(`${key}: ${e.message} (attempt ${attempt})`);
          await page.waitForTimeout(5000 * attempt);
          if (attempt === 2) {
            // The session may have expired. If the page does not open again, keep the old one.
            const fresh = await openPage(browser, { attempts: 2 }).catch(() => null);
            if (fresh) { await page.context().close().catch(() => {}); page = fresh; }
          }
        }
      }
      if (!ok) failed.push(key);
      if ((i + 1) % 50 === 0) console.log(`${i + 1}/${streets.length}`);
      await page.waitForTimeout(DELAY_MS);
    }

    const houses = Object.values(result).reduce((n, h) => n + Object.keys(h).length, 0);
    console.log(`Done: ${Object.keys(result).length} streets, ${houses} houses, ${failed.length} failed`
      + (outOfTime ? ` (${outOfTime} not asked: out of time)` : ''));

    // Do not overwrite good data with a mostly failed run.
    const prevPath = path.join(OUT_DIR, 'groups.json');
    const prev = JSON.parse(await fs.readFile(prevPath, 'utf8').catch(() => 'null'));
    const prevCount = prev ? Object.keys(prev.streets || {}).length : 0;
    if (Object.keys(result).length < Math.max(10, prevCount * 0.8) && LIMIT === Infinity) {
      throw new Error(`Only ${Object.keys(result).length} streets collected (previous run: ${prevCount}); keeping old data`);
    }
    // Houses with several groups: put back a group DTEK left out today but listed in the last week.
    if (LIMIT === Infinity) {
      const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Kyiv' });
      const before = JSON.parse(await fs.readFile(SEEN_PATH, 'utf8').catch(() => 'null'));
      const { seen, restored } = mergeSeen(result, before?.houses || null, today);
      console.log(`Houses with several groups: ${Object.keys(seen).length} tracked, ${restored} got a group back`);
      await fs.mkdir(path.dirname(SEEN_PATH), { recursive: true });
      await fs.writeFile(SEEN_PATH, JSON.stringify({ updated: today, houses: seen }));
    }

    // A street that did not answer this time keeps its houses from the previous run, so its houses
    // do not disappear from the map for a day (DTEK sometimes answers 403 to a few dozen streets).
    let kept = 0;
    for (const key of failed) {
      if (prev?.streets?.[key]) { result[key] = prev.streets[key]; kept++; }
    }
    if (kept) console.log(`${kept} streets that did not answer keep their previous data`);

    await fs.mkdir(OUT_DIR, { recursive: true });
    await fs.writeFile(
      prevPath,
      JSON.stringify({ updated: new Date().toISOString(), source: PAGE_URL, city: CITY, settlements, failed, streets: result }),
    );
    if (inline.fact && inline.preset) {
      await fs.writeFile(
        path.join(OUT_DIR, 'schedule.json'),
        JSON.stringify({ lastUpdated: new Date().toISOString(), fact: inline.fact, preset: inline.preset }),
      );
    }
  } finally {
    await browser.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
