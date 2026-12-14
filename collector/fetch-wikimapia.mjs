// Downloads Wikimapia objects in Boryspil whose name is an address ("вул. Гришинська, 47")
// and saves their outlines to data/wikimapia.json. Wikimapia data is CC BY-SA; the site credits it.
// Needs a free API key in the WIKIMAPIA_KEY environment variable (a repository secret in Actions).

import fs from 'node:fs/promises';

const KEY = process.env.WIKIMAPIA_KEY;
if (!KEY) { console.log('WIKIMAPIA_KEY is not set, skipping'); process.exit(0); }

const BOX = { lon_min: 30.890, lat_min: 50.315, lon_max: 31.015, lat_max: 50.390 };
const STREET = /^(вул\.?|вулиця|пров\.?|провулок|просп\.?|бульв\.?|пл\.?|туп\.?|проїзд)\s|\s(вул|пров|пл)\.?$|шлях$/iu;
const r6 = (x) => Math.round(x * 1e6) / 1e6;
const sleep = (ms) => new Promise((z) => setTimeout(z, ms));

async function page(n) {
  const q = new URLSearchParams({ key: KEY, format: 'json', language: 'uk', function: 'box', count: '100', page: String(n), ...BOX });
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(`https://api.wikimapia.org/?${q}`);
      const j = await res.json();
      if (j.debug) throw new Error(JSON.stringify(j.debug));
      return j;
    } catch (e) {
      console.log(`page ${n} attempt ${attempt}: ${String(e).replace(KEY, '***')}`);
      await sleep(5000 * attempt);
    }
  }
  throw new Error(`page ${n} failed`);
}

const items = [];
let found = Infinity, all = 0;
for (let n = 1; (n - 1) * 100 < found && n <= 100; n++) {
  const j = await page(n);
  found = Number(j.found) || 0;
  for (const o of j.folder || []) {
    all++;
    const m = String(o.name || '').trim().match(/^(.+?),\s*(\d+[^,\s]*)$/u);
    if (!m || !STREET.test(m[1].trim()) || !o.polygon?.length) continue;
    items.push({ id: o.id, s: m[1].trim(), h: m[2].replace(/a/g, 'а'), g: o.polygon.map((p) => [r6(p.y), r6(p.x)]) });
  }
  await sleep(2000);
}
if (items.length < 200) throw new Error(`Only ${items.length} addressed objects of ${all}, refusing to save`);
await fs.mkdir('data', { recursive: true });
await fs.writeFile('data/wikimapia.json', JSON.stringify({ updated: new Date().toISOString(), source: 'wikimapia.org, CC BY-SA', items }));
console.log(`${all} objects, ${items.length} with an address`);
