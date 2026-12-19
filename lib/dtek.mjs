// Talking to the DTEK KREM website from headless Chromium (the site is behind an anti-bot challenge).
//   openPage(browser)            -> page with the anti-bot challenge passed
//   readInline(page)             -> { streets, fact, preset } from the page's inline script
//   fetchStreetRaw(page, street, city) -> { house: { sub_type_reason: ["GPV5.2"], type, sub_type, start_date, end_date } }
//     One request returns all houses of a street, including the outage going on there right now
//     (sub_type "Аварійні ремонтні роботи", "Стабілізаційне відключення ..." with start and expected end).

export const PAGE_URL = 'https://www.dtek-krem.com.ua/ua/shutdowns';
export { CITY } from './settlements.mjs';
import { CITY } from './settlements.mjs';

/** DTEK house record -> "5.2" or "5.2,6.2". */
export const groupsOfRecord = (v) => (v.sub_type_reason || []).map((g) => g.replace('GPV', '')).join(',');

/** Opens the DTEK page. `attempts`: how many times to try (each try takes up to ~2 minutes). */
export async function openPage(browser, { attempts = 4 } = {}) {
  const context = await browser.newContext({
    locale: 'uk-UA',
    timezoneId: 'Europe/Kyiv',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await page.goto(PAGE_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForFunction(
        () => [...document.scripts].some((s) => s.textContent.includes('DisconSchedule.streets')),
        null,
        { timeout: 45000 },
      );
      return page;
    } catch (e) {
      console.warn(`Attempt ${attempt} of ${attempts} to open the page failed: ${e.message.split('\n')[0]}`);
      if (attempt < attempts) await page.waitForTimeout(5000 * attempt);
    }
  }
  await context.close().catch(() => {});
  throw new Error('Could not open the DTEK page (anti-bot challenge not passed?)');
}

export function readInline(page) {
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

export async function fetchStreetRaw(page, street, city = CITY) {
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
      return j.data || {};
    },
    { city, street },
  );
}

