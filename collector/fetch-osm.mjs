// Downloads buildings, address points and named street lines of Boryspil and the villages of its
// hromada from OpenStreetMap (Overpass API) and saves a compact file: data/osm.json.
// Everything outside the city's box gets the name of its village in `v` (see settlementOf below).

import fs from 'node:fs/promises';
import { VILLAGES } from '../lib/settlements.mjs';

const BBOX = '50.315,30.890,50.390,31.015'; // south,west,north,east around Boryspil
const HROMADA = 'rel(12341622);map_to_area->.h;'; // Бориспільська міська громада (OSM relation 12341622)
const both = (sel, out) => `(${sel}(${BBOX});${sel}(area.h););${out}`;
// Small queries instead of one big one: public Overpass servers often reject heavy requests.
const QUERIES = {
  places: `[out:json][timeout:90];${HROMADA}(node["place"~"^(town|village)$"](area.h);way["place"="village"](area.h);rel["place"~"^(town|village)$"](area.h););out geom;`,
  buildings: `[out:json][timeout:180];${HROMADA}${both('way["building"]', 'out geom;')}`,
  addrNodes: `[out:json][timeout:90];${HROMADA}${both('node["addr:housenumber"]', 'out;')}`,
  streets: `[out:json][timeout:90];${HROMADA}${both('way["highway"]["name"]', 'out geom;')}`,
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

const results = {};
for (const [name, q] of Object.entries(QUERIES)) {
  results[name] = (await query(q)).elements;
  console.log(`${name}: ${results[name].length} elements`);
}
const data = { elements: [...results.buildings, ...results.addrNodes, ...results.streets] };

// Which settlement a point belongs to: the city inside its box (as before the villages were added) or
// inside the town's boundary; a village inside its OSM outline, else the nearest village centre within
// 3 km. Points of other settlements return undefined and are dropped.
const [S, W, N, E] = BBOX.split(',').map(Number);
const ours = new Set(VILLAGES.map((v) => v.name));
const polys = []; // { name, rings: [[[lat, lon], ...]] }
const centres = [];
for (const e of results.places) {
  const name = e.tags?.name;
  if (e.type === 'node') {
    if (ours.has(name)) centres.push({ name, lat: e.lat, lon: e.lon });
    continue;
  }
  const isTown = e.tags.place === 'town' && name === 'Бориспіль';
  if (!isTown && !ours.has(name)) continue;
  const rings = e.type === 'way'
    ? [e.geometry.map((p) => [p.lat, p.lon])]
    : joinRings((e.members || []).filter((m) => m.type === 'way' && m.role !== 'inner' && m.geometry).map((m) => m.geometry.map((p) => [p.lat, p.lon])));
  polys.push({ name: isTown ? '' : name, rings });
}
function joinRings(parts) {
  const rings = [];
  const left = parts.map((p) => p.slice());
  while (left.length) {
    let ring = left.shift();
    for (let guard = 0; guard < 1000 && left.length; guard++) {
      const end = ring[ring.length - 1];
      if (end[0] === ring[0][0] && end[1] === ring[0][1]) break;
      const i = left.findIndex((p) => (p[0][0] === end[0] && p[0][1] === end[1]) || (p[p.length - 1][0] === end[0] && p[p.length - 1][1] === end[1]));
      if (i < 0) break;
      const p = left.splice(i, 1)[0];
      ring = ring.concat(p[0][0] === end[0] && p[0][1] === end[1] ? p.slice(1) : p.reverse().slice(1));
    }
    if (ring.length >= 4) rings.push(ring);
  }
  return rings;
}
function inRing(lat, lon, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [yi, xi] = ring[i], [yj, xj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
const km = (a, b) => Math.hypot((a.lat - b.lat) * 111.32, (a.lon - b.lon) * 111.32 * Math.cos((a.lat * Math.PI) / 180));
/** '' for the city, the village name, or undefined. */
function settlementOf(lat, lon) {
  if (lat >= S && lat <= N && lon >= W && lon <= E) return '';
  for (const p of polys) if (p.rings.some((r) => inRing(lat, lon, r))) return p.name;
  let best, bestD = 3;
  for (const c of centres) { const d = km({ lat, lon }, c); if (d < bestD) { best = c.name; bestD = d; } }
  return best;
}
const mid = (g) => g[Math.floor(g.length / 2)]; // a point of the way, to place it
const tagV = (v) => (v ? { v } : {});
// Floors for 3D buildings on the site: building:levels, else height in metres / 3.
function levels(t) {
  const l = parseFloat(t['building:levels']);
  if (l > 0 && l < 60) return { l: Math.round(l) };
  const h = parseFloat(t.height);
  if (h > 0 && h < 200) return { l: Math.max(1, Math.round(h / 3)) };
  return {};
}
const out = { updated: new Date().toISOString(), places: centres, buildings: [], addrNodes: [], streets: [] };
const seen = new Set();
for (const e of data.elements) {
  const id = `${e.type}${e.id}`;
  if (seen.has(id)) continue; // the box and the hromada overlap
  seen.add(id);
  const at = e.type === 'node' ? e : e.geometry?.length ? mid(e.geometry) : null;
  if (!at) continue;
  const v = settlementOf(at.lat, at.lon);
  if (v === undefined) continue;
  if (e.type === 'way' && e.tags?.building && e.geometry) {
    out.buildings.push({
      id: e.id,
      ...tagV(v),
      s: e.tags['addr:street'] || null,
      h: e.tags['addr:housenumber'] || null,
      ...levels(e.tags),
      g: e.geometry.map((p) => [r6(p.lat), r6(p.lon)]),
    });
  } else if (e.type === 'way' && e.tags?.highway && e.geometry) {
    out.streets.push({ n: e.tags.name, ...tagV(v), g: e.geometry.map((p) => [r6(p.lat), r6(p.lon)]) });
  } else if (e.type === 'node') {
    out.addrNodes.push({ ...tagV(v), s: e.tags['addr:street'], h: e.tags['addr:housenumber'], lat: e.lat, lon: e.lon });
  }
}
if (out.buildings.length < 1000) throw new Error(`Only ${out.buildings.length} buildings, refusing to save`);
await fs.mkdir('data', { recursive: true });
await fs.writeFile('data/osm.json', JSON.stringify(out));
console.log(`${out.buildings.length} buildings (${out.buildings.filter((b) => b.h).length} with address), ${out.addrNodes.length} address points`);
const perVillage = {};
for (const b of out.buildings) if (b.v) perVillage[b.v] = (perVillage[b.v] || 0) + 1;
console.log('Village buildings:', perVillage, 'village centres found:', centres.length);
