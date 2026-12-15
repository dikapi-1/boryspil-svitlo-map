// Temporary: what DTEK and OSM know about the villages of the Boryspil hromada.
import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import { openPage, readInline, fetchStreetRaw } from '../../lib/dtek.mjs';

const NAMES = ['Іванків','Глибоке','Городище','Кучаків','Артемівка','Лебедин','Мала Стариця','Сулимівка','Любарці','Тарасівка','Рогозів','Кириївщина','Сеньківка','Андріївка','Велика Стариця','Горобіївка','Григорівка','Перегуди','Бориспіль'];
await fs.mkdir('data/probe', { recursive: true });
const out = {};
try {
  const browser = await chromium.launch({ headless: true });
  const page = await openPage(browser);
  const inline = await readInline(page);
  const keys = Object.keys(inline.streets);
  out.totalSettlements = keys.length;
  out.sampleKeys = keys.slice(0, 40);
  out.matches = {};
  for (const n of NAMES) out.matches[n] = keys.filter((k) => k.includes(n)).map((k) => ({ k, streets: inline.streets[k].length }));
  // For each exact-ish match, fetch the first 2 streets to see the house format.
  out.samples = {};
  for (const n of NAMES.slice(0, 18)) {
    for (const { k } of out.matches[n]) {
      const st = inline.streets[k];
      out.samples[k] = { streets: st };
      try {
        const raw = await fetchStreetRaw(page, st[0]);
        out.samples[k].first = { street: st[0], houses: Object.fromEntries(Object.entries(raw).slice(0, 8)) , count: Object.keys(raw).length };
      } catch (e) { out.samples[k].err = e.message; }
      await page.waitForTimeout(800);
    }
  }
  await browser.close();
} catch (e) { out.dtekError = String(e); }
await fs.writeFile('data/probe/dtek.json', JSON.stringify(out, null, 1));

// Overpass part, via a different city object (DTEK uses its own params, city not passed for samples)
async function q(query) {
  for (const url of ['https://lz4.overpass-api.de/api/interpreter','https://z.overpass-api.de/api/interpreter','https://overpass-api.de/api/interpreter','https://overpass.private.coffee/api/interpreter']) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'boryspil-svitlo-map' }, body: 'data=' + encodeURIComponent(query), signal: AbortSignal.timeout(180000) });
      if (r.ok) return await r.json();
      console.warn(url, r.status);
    } catch (e) { console.warn(url, e.message); }
  }
  return { error: 'failed' };
}
const osm = {};
osm.hromada = await q('[out:json][timeout:60];rel(14431445);out tags bb;');
osm.places = await q('[out:json][timeout:90];rel(14431445);map_to_area->.h;(node["place"](area.h);way["place"](area.h);rel["place"](area.h););out tags center bb;');
osm.bounds = await q('[out:json][timeout:90];rel(14431445);map_to_area->.h;rel["boundary"="administrative"](area.h);out tags bb;');
const b = await q('[out:json][timeout:180];rel(14431445);map_to_area->.h;way["building"](area.h);out tags center;');
const counts = {};
for (const e of b.elements || []) { const c = e.tags['addr:city'] || '-'; const k = c + (e.tags['addr:housenumber'] ? ' +addr' : ''); counts[k] = (counts[k] || 0) + 1; }
osm.buildingCounts = counts;
osm.buildingsTotal = (b.elements || []).length;
await fs.writeFile('data/probe/osm.json', JSON.stringify(osm, null, 1));
console.log('done');
