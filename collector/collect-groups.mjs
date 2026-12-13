// Collects the outage group of every house in Boryspil from the DTEK KREM website.
//
// The site is behind an anti-bot challenge (Imperva), so it is opened in headless Chromium
// and the requests are sent from inside the page, exactly like the address form does:
//   POST /ua/ajax  method=getHomeNum, city, street  ->  { data: { house: { sub_type_reason: ["GPV5.2"] } } }
// One request returns all houses of a street. Also saves today's/tomorrow's schedule from the page.
//
// Usage: node collector/collect-groups.mjs [--limit N]

import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';

const PAGE_URL = 'https://www.dtek-krem.com.ua/ua/shutdowns';
const CITY = 'м. Бориспіль';
const DELAY_MS = Number(process.env.DELAY_MS || 1200);
const OUT_DIR = path.resolve('site/data');
const limitArg = process.argv.indexOf('--limit');
const LIMIT = limitArg > 0 ? Number(process.argv[limitArg + 1]) : Infinity;

async function openPage(browser) {
  const context = await browser.newContext({
    locale: 'uk-UA',
    timezoneId: 'Europe/Kyiv',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      await page.goto(PAGE_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForFunction(
        () => [...document.scripts].some((s) => s.textContent.includes('DisconSchedule.streets')),
        null,
        { timeout: 45000 },
      );
      return page;
    } catch (e) {
      console.warn(`Attempt ${attempt} to open the page failed: ${e.message}`);
      await page.waitForTimeout(5000 * attempt);
    }
  }
  throw new Error('Could not open the DTEK page (anti-bot challenge not passed?)');
}

function readInline(page) {
  return page.evaluate(() => {
    const t = [...document.scripts].find((s) => s.textContent.includes('DisconSchedule.streets')).textContent;
    const grab = (name) => {
      const part = t.split(`DisconSchedule.${name} =`)[1];
      if (!part) return null;
      return JSON.parse(part.split(/\n\s*DisconSchedule\./)[0].trim().replace(/;$/, ''));
    };
    return { streets: grab('streets'), fact: grab('fact'), preset: grab('preset') };
  });
}

async function fetchStreet(page, street) {
  return page.evaluate(
    async ({ city, street }) => {
      const csrf = document.querySelector('meta[name=csrf-token]')?.content;
      const p = new URLSearchParams({ method: 'getHomeNum' });
      [['city', city], ['street', street], ['updateFact', '']].forEach(([n, v], i) => {
        p.append(`data[${i}][name]`, n);
        p.append(`data[${i}][value]`, v);
      });
      const r = await fetch('/ua/ajax', {
        method: 'POST',
        headers: {
          'X-CSRF-Token': csrf,
          'X-Requested-With': 'XMLHttpRequest',
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        },
        body: p,
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      const out = {};
      for (const [h, v] of Object.entries(j.data || {})) {
        out[h] = (v.sub_type_reason || []).map((g) => g.replace('GPV', '')).join(',');
      }
      return out;
    },
    { city: CITY, street },
  );
}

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
          result[s] = await fetchStreet(page, s);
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
