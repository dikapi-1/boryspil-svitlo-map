// Temporary: what DTEK and OSM know about the villages of the Boryspil hromada.
import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import { openPage, readInline, fetchStreetRaw } from '../../lib/dtek.mjs';

const KEYS = ['с. Іванків','с. Глибоке','с. Городище','с. Кучаків','с. Артемівка','с. Лебедин','с. Мала Стариця','с. Сулимівка','с. Любарці','с. Тарасівка','с. Рогозів','с. Кириївщина','с. Сеньківка','с. Андріївка','с. Велика Стариця','с. Горобіївка','с. Григорівка','с. Перегуди'];
await fs.mkdir('data/probe', { recursive: true });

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
const H = 'rel["boundary"="administrative"]["name"="Бориспільська міська громада"]';
osm.hromada = await q(`[out:json][timeout:60];${H};out tags bb;`);
osm.places = await q(`[out:json][timeout:90];${H};map_to_area->.h;(node["place"~"village|hamlet|town|city"](area.h);way["place"](area.h);rel["place"](area.h););out tags center bb;`);
osm.bounds = await q(`[out:json][timeout:90];${H};map_to_area->.h;rel["boundary"="administrative"](area.h);out tags bb;`);
osm.landuse = await q(`[out:json][timeout:90];${H};map_to_area->.h;(way["landuse"="residential"]["name"](area.h);rel["landuse"="residential"]["name"](area.h););out tags bb;`);
const b = await q(`[out:json][timeout:180];${H};map_to_area->.h;way["building"](area.h);out tags center;`);
const counts = {};
for (const e of b.elements || []) { const c = e.tags['addr:city'] || '-'; const k = c + (e.tags['addr:housenumber'] ? ' +addr' : ''); counts[k] = (counts[k] || 0) + 1; }
osm.buildingCounts = counts;
osm.buildingsTotal = (b.elements || []).length;
const st = await q(`[out:json][timeout:120];${H};map_to_area->.h;way["highway"]["name"](area.h);out tags center;`);
osm.streets = (st.elements || []).map((e) => [e.tags.name, e.center?.lat, e.center?.lon]);
await fs.writeFile('data/probe/osm.json', JSON.stringify(osm));
console.log('osm done', osm.buildingsTotal);

const out = { villages: {} };
try {
  const browser = await chromium.launch({ headless: true });
  const page = await openPage(browser);
  const inline = await readInline(page);
  out.html = await page.evaluate(() => {
    const f = document.querySelector('form');
    const t = [...document.scripts].find((s) => s.textContent.includes('DisconSchedule.streets')).textContent;
    return { form: f ? f.outerHTML.slice(0, 4000) : null, vars: [...t.matchAll(/DisconSchedule\.(\w+)\s*=/g)].map((m) => m[1]) };
  });
  for (const k of KEYS) {
    const streets = inline.streets[k] || [];
    const v = (out.villages[k] = {});
    for (const s of streets) {
      try { v[s] = await fetchStreetRaw(page, s, k); } catch (e) { v[s] = { err: e.message }; }
      await page.waitForTimeout(700);
    }
    console.log(k, streets.length);
  }
  await browser.close();
} catch (e) { out.dtekError = String(e); }
await fs.writeFile('data/probe/dtek.json', JSON.stringify(out));
console.log('done');
