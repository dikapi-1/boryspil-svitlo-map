// Downloads Boryspil buildings, address points and named street lines from OpenStreetMap (Overpass API)
// and saves a compact file: data/osm.json. OSM changes slowly, so this runs once a week.

import fs from 'node:fs/promises';

const BBOX = '50.315,30.890,50.390,31.015'; // south,west,north,east around Boryspil
// Three small queries instead of one big one: public Overpass servers often reject heavy requests.
const QUERIES = {
  buildings: `[out:json][timeout:120];way["building"](${BBOX});out geom;`,
  addrNodes: `[out:json][timeout:60];node["addr:housenumber"](${BBOX});out;`,
  streets: `[out:json][timeout:60];way["highway"]["name"](${BBOX});out geom;`,
};
const MIRRORS = [
  'https://lz4.overpass-api.de/api/interpreter',
  'https://z.overpass-api.de/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

const r6 = (x) => Math.round(x * 1e6) / 1e6;
const sleep = (ms) => new Promise((z) => setTimeout(z, ms));

async function query(q) {
  for (let round = 1; round <= 3; round++) {
    for (const url of MIRRORS) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'boryspil-svitlo-map' },
          body: 'data=' + encodeURIComponent(q),
          signal: AbortSignal.timeout(180000),
        });
        const text = await res.text();
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return JSON.parse(text);
      } catch (e) {
        console.warn(`round ${round} ${url}: ${e.message.slice(0, 100)}`);
        await sleep(5000);
      }
    }
    await sleep(30000 * round);
  }
  throw new Error('All Overpass mirrors failed');
}

const elements = [];
for (const [name, q] of Object.entries(QUERIES)) {
  const data = await query(q);
  console.log(`${name}: ${data.elements.length} elements`);
  elements.push(...data.elements);
}
const data = { elements };
// Floors for 3D buildings on the site: building:levels, else height in metres / 3.
function levels(t) {
  const l = parseFloat(t['building:levels']);
  if (l > 0 && l < 60) return { l: Math.round(l) };
  const h = parseFloat(t.height);
  if (h > 0 && h < 200) return { l: Math.max(1, Math.round(h / 3)) };
  return {};
}
const out = { updated: new Date().toISOString(), buildings: [], addrNodes: [], streets: [] };
for (const e of data.elements) {
  if (e.type === 'way' && e.tags?.building && e.geometry) {
    out.buildings.push({
      id: e.id,
      s: e.tags['addr:street'] || null,
      h: e.tags['addr:housenumber'] || null,
      ...levels(e.tags),
      g: e.geometry.map((p) => [r6(p.lat), r6(p.lon)]),
    });
  } else if (e.type === 'way' && e.tags?.highway && e.geometry) {
    out.streets.push({ n: e.tags.name, g: e.geometry.map((p) => [r6(p.lat), r6(p.lon)]) });
  } else if (e.type === 'node') {
    out.addrNodes.push({ s: e.tags['addr:street'], h: e.tags['addr:housenumber'], lat: e.lat, lon: e.lon });
  }
}
if (out.buildings.length < 1000) throw new Error(`Only ${out.buildings.length} buildings, refusing to save`);
await fs.mkdir('data', { recursive: true });
await fs.writeFile('data/osm.json', JSON.stringify(out));
console.log(`${out.buildings.length} buildings (${out.buildings.filter((b) => b.h).length} with address), ${out.addrNodes.length} address points`);
