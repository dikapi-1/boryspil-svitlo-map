import test from 'node:test';
import assert from 'node:assert/strict';
import { buildZones } from '../lib/zones.mjs';

// Two clusters of buildings 600 m apart, each of its own group.
const pt = (lng, lat, g) => ({ type: 'Feature', properties: { g: [g] }, geometry: { type: 'Point', coordinates: [lng, lat] } });
const cluster = (lng, lat, g) => Array.from({ length: 9 }, (_, i) => pt(lng + (i % 3) * 0.0004, lat + Math.floor(i / 3) * 0.0003, g));

test('one zone per group, around its own buildings only', () => {
  const zones = buildZones([...cluster(30.95, 50.35, '1.1'), ...cluster(30.96, 50.35, '2.2')]);
  assert.deepEqual(zones.map((z) => z.properties.g), ['1.1', '2.2']);
  const xs = (z) => z.geometry.coordinates.flat(2).map((c) => c[0]);
  assert.ok(Math.max(...xs(zones[0])) < 30.955, 'zone 1.1 stays near its cluster');
  assert.ok(Math.min(...xs(zones[1])) > 30.955, 'zone 2.2 stays near its cluster');
  for (const z of zones) for (const poly of z.geometry.coordinates) for (const ring of poly) assert.deepEqual(ring[0], ring[ring.length - 1]);
});

test('a lone building far from others makes no zone', () => {
  assert.deepEqual(buildZones([pt(30.95, 50.35, '3.1')]).length, 0);
});

test('street lines vote along their length', () => {
  const line = { type: 'Feature', properties: { g: ['4.2'], q: 'street' }, geometry: { type: 'MultiLineString', coordinates: [[[30.95, 50.35], [30.96, 50.35]]] } };
  const [z] = buildZones([line]);
  const xs = z.geometry.coordinates.flat(2).map((c) => c[0]);
  assert.ok(Math.min(...xs) < 30.9505 && Math.max(...xs) > 30.9595);
});
