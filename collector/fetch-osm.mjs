// Downloads Boryspil buildings, address points and named street lines from OpenStreetMap (Overpass API)
// and saves a compact file: data/osm.json. OSM changes slowly, so this runs once a week.

import fs from 'node:fs/promises';

const BBOX = '50.315,30.890,50.390,31.015'; // south,west,north,east around Boryspil
const QUERY = `[out:json][timeout:180];(way["building"](${BBOX});node["addr:housenumber"](${BBOX});way["highway"]["name"](${BBOX}););out geom;`;
const MIRRORS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

const r6 = (x) => Math.round(x * 1e6) / 1e6;

async function query() {
  for (const url of MIRRORS) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'boryspil-svitlo-map' },
          body: 'data=' + encodeURIComponent(QUERY),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
      } catch (e) {
        console.warn(`${url}: ${e.message}`);
        await new Promise((z) => setTimeout(z, 10000));
      }
    }
  }
  throw new Error('All Overpass mirrors failed');
}

const data = await query();
const out = { updated: new Date().toISOString(), buildings: [], addrNodes: [], streets: [] };
for (const e of data.elements) {
  if (e.type === 'way' && e.tags?.building && e.geometry) {
    out.buildings.push({
      id: e.id,
      s: e.tags['addr:street'] || null,
      h: e.tags['addr:housenumber'] || null,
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
