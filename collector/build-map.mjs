// Joins DTEK groups (site/data/groups.json) with OSM buildings (data/osm.json)
// and writes the map layer site/data/map.geojson, group zones site/data/zones.geojson and site/data/meta.json.
// The city and each village of the hromada are matched separately: their streets often share names.

import fs from 'node:fs/promises';
import { matchAddresses } from '../lib/match.mjs';
import { buildZones } from '../lib/zones.mjs';
import { VILLAGES, splitStreetKey, CITY } from '../lib/settlements.mjs';

const osm = JSON.parse(await fs.readFile('data/osm.json', 'utf8'));
const groups = JSON.parse(await fs.readFile('site/data/groups.json', 'utf8'));
// Optional: addressed outlines from Wikimapia (collector/fetch-wikimapia.mjs), city only.
let extra = [];
try {
  extra = JSON.parse(await fs.readFile('data/wikimapia.json', 'utf8')).items;
} catch { /* no file */ }

// DTEK streets by settlement ("с. Іванків, вул. Зелена" -> "с. Іванків" / "вул. Зелена").
const bySettlement = new Map();
for (const [key, houses] of Object.entries(groups.streets)) {
  const { dtek, street } = splitStreetKey(key);
  if (!bySettlement.has(dtek)) bySettlement.set(dtek, {});
  bySettlement.get(dtek)[street] = houses;
}
const pick = (list, v) => (list || []).filter((x) => (x.v || '') === v);
const subset = (v) => ({ buildings: pick(osm.buildings, v), addrNodes: pick(osm.addrNodes, v), streets: pick(osm.streets, v) });

const city = matchAddresses({ ...subset(''), extra }, { streets: bySettlement.get(CITY) || {} });
const features = [...city.features];
let zones = buildZones(city.features);
const unplaced = [...city.unplaced];
const villages = {};
for (const v of VILLAGES) {
  const streets = bySettlement.get(v.dtek);
  if (!streets) continue;
  const centre = (osm.places || []).find((p) => p.name === v.name);
  const c = centre ? { c: [Math.round(centre.lon * 1e4) / 1e4, Math.round(centre.lat * 1e4) / 1e4] } : {};
  if (v.merged) {
    // Not drawn, but the site can still show where the hromada's village is.
    villages[v.name] = { addresses: Object.values(streets).reduce((n, h) => n + Object.keys(h).length, 0), onMap: 0, buildings: 0, merged: true, ...c };
    continue;
  }
  const r = matchAddresses(subset(v.name), { streets }, {
    prefix: `${v.dtek}, `,
    spread: true, // few OSM numbers in villages: put houses onto the outlines along their street
    ...(centre ? { center: [centre.lat, centre.lon] } : {}),
  });
  features.push(...r.features);
  zones = zones.concat(buildZones(r.features));
  unplaced.push(...r.unplaced);
  villages[v.name] = {
    addresses: r.stats.addresses,
    onMap: r.stats.exact + r.stats.viaSlash + r.stats.approxBuilding + r.stats.approxPoint + r.stats.spreadBuilding + r.stats.onStreet,
    buildings: r.stats.exact + r.stats.viaSlash + r.stats.approxBuilding + r.stats.spreadBuilding,
    ...c,
  };
}

await fs.writeFile('site/data/map.geojson', JSON.stringify({ type: 'FeatureCollection', features }));
// Soft group areas for the zoomed-out map (see lib/zones.mjs).
await fs.writeFile('site/data/zones.geojson', JSON.stringify({ type: 'FeatureCollection', features: zones }));
await fs.writeFile(
  'site/data/meta.json',
  JSON.stringify({ groupsUpdated: groups.updated, osmUpdated: osm.updated, built: new Date().toISOString(), stats: city.stats, villages }, null, 1),
);
await fs.writeFile('data/unplaced.json', JSON.stringify(unplaced, null, 0).replace(/\],\[/g, '],\n['));
console.log(city.stats);
console.log(villages);
