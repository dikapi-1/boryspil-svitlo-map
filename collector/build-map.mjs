// Joins DTEK groups (site/data/groups.json) with OSM buildings (data/osm.json)
// and writes the map layer site/data/map.geojson, group zones site/data/zones.geojson and site/data/meta.json.

import fs from 'node:fs/promises';
import { matchAddresses } from '../lib/match.mjs';
import { buildZones } from '../lib/zones.mjs';

const osm = JSON.parse(await fs.readFile('data/osm.json', 'utf8'));
const groups = JSON.parse(await fs.readFile('site/data/groups.json', 'utf8'));
// Optional: addressed outlines from Wikimapia (collector/fetch-wikimapia.mjs).
try {
  osm.extra = JSON.parse(await fs.readFile('data/wikimapia.json', 'utf8')).items;
} catch {
  osm.extra = [];
}

const { features, stats, unplaced } = matchAddresses(osm, groups);
await fs.writeFile('site/data/map.geojson', JSON.stringify({ type: 'FeatureCollection', features }));
// Soft group areas for the zoomed-out map (see lib/zones.mjs).
await fs.writeFile('site/data/zones.geojson', JSON.stringify({ type: 'FeatureCollection', features: buildZones(features) }));
await fs.writeFile(
  'site/data/meta.json',
  JSON.stringify({ groupsUpdated: groups.updated, osmUpdated: osm.updated, built: new Date().toISOString(), stats }, null, 1),
);
await fs.writeFile('data/unplaced.json', JSON.stringify(unplaced, null, 0).replace(/\],\[/g, '],\n['));
console.log(stats);
