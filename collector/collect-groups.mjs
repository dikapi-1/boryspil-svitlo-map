// Collects the outage group of every house in Boryspil from the DTEK KREM website.
//
// The site is behind an anti-bot challenge (Imperva), so it is opened in headless Chromium
// and the requests are sent from inside the page, exactly like the address form does:
//   POST /ua/ajax  method=getHomeNum, city, street  ->  { data: { house: { sub_type_reason: ["GPV5.2"] } } }
// One request returns all houses of a street. Also saves today's/tomorrow's schedule from the page.
//
// Usage: node collector/collect-groups.mjs [--limit N]

import { chromium } from 'playwright';
import { openPage, readInline, fetchStreetRaw, groupsOfRecord, PAGE_URL, CITY } from '../lib/dtek.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';

const DELAY_MS = Number(process.env.DELAY_MS || 1200);
const OUT_DIR = path.resolve('site/data');
const limitArg = process.argv.indexOf('--limit');
const LIMIT = limitArg > 0 ? Number(process.argv[limitArg + 1]) : Infinity;

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    let page = await openPage(browser);
    const inline = await readInline(page);
    const streets = (inline.streets?.[CITY] || []).slice(0, LIMIT);
    if (!streets.length) throw new Error(`No streets for ${CITY} on the page`);
    console.log(`${streets.length} streets`);

    const result = {};
    const failed = [];
    for (let i = 0; i < streets.length; i++) {
      const s = streets[i];
      let ok = false;
      for (let attempt = 1; attempt <= 3 && !ok; attempt++) {
        try {
          const raw = await fetchStreetRaw(page, s);
          result[s] = Object.fromEntries(Object.entries(raw).map(([h, v]) => [h, groupsOfRecord(v)]));
          ok = true;
        } catch (e) {
          console.warn(`${s}: ${e.message} (attempt ${attempt})`);
          await page.waitForTimeout(5000 * attempt);
          if (attempt === 2) page = await openPage(browser); // session may have expired
        }
      }
      if (!ok) failed.push(s);
      if ((i + 1) % 50 === 0) console.log(`${i + 1}/${streets.length}`);
      await page.waitForTimeout(DELAY_MS);
    }

    const houses = Object.values(result).reduce((n, h) => n + Object.keys(h).length, 0);
    console.log(`Done: ${Object.keys(result).length} streets, ${houses} houses, ${failed.length} failed`);

    // Do not overwrite good data with a mostly failed run.
    const prevPath = path.join(OUT_DIR, 'groups.json');
    const prev = JSON.parse(await fs.readFile(prevPath, 'utf8').catch(() => 'null'));
    const prevCount = prev ? Object.keys(prev.streets || {}).length : 0;
    if (Object.keys(result).length < Math.max(10, prevCount * 0.8) && LIMIT === Infinity) {
      throw new Error(`Only ${Object.keys(result).length} streets collected (previous run: ${prevCount}); keeping old data`);
    }

    await fs.mkdir(OUT_DIR, { recursive: true });
    await fs.writeFile(
      prevPath,
      JSON.stringify({ updated: new Date().toISOString(), source: PAGE_URL, city: CITY, failed, streets: result }),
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
