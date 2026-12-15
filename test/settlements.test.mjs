import test from 'node:test';
import assert from 'node:assert/strict';
import { streetKey, splitStreetKey, CITY, VILLAGES } from '../lib/settlements.mjs';
import { matchAddresses } from '../lib/match.mjs';

test('village streets get the village in front, city streets do not', () => {
  assert.equal(streetKey(CITY, 'вул. Шевченка'), 'вул. Шевченка');
  assert.equal(streetKey('с. Іванків', 'вул. Шевченка'), 'с. Іванків, вул. Шевченка');
  assert.deepEqual(splitStreetKey('с. Велика Стариця, вул. Козацька'), { dtek: 'с. Велика Стариця', street: 'вул. Козацька' });
  assert.deepEqual(splitStreetKey('вул. Київський Шлях, 2'), { dtek: CITY, street: 'вул. Київський Шлях, 2' });
  assert.equal(VILLAGES.length, 18);
});

test('matchAddresses puts the prefix on village addresses', () => {
  const ring = [[50.3, 31.0], [50.3, 31.0002], [50.3002, 31.0002], [50.3002, 31.0], [50.3, 31.0]];
  const osm = { buildings: [{ id: 1, s: 'вулиця Зелена', h: '5', g: ring }], addrNodes: [], streets: [] };
  const { features } = matchAddresses(osm, { streets: { 'вул. Зелена': { 5: '6.1' } } }, { prefix: 'с. Іванків, ' });
  assert.equal(features[0].properties.a, 'с. Іванків, вул. Зелена 5');
});

test('spread puts street-only houses onto unaddressed buildings along the street, in order', () => {
  // A street going east with five houses on its north side, no numbers in OSM.
  const box = (lon) => [[50.30008, lon], [50.30008, lon + 0.0001], [50.30016, lon + 0.0001], [50.30016, lon], [50.30008, lon]];
  const lons = [31.0, 31.0005, 31.001, 31.0015, 31.002];
  const osm = {
    buildings: lons.map((lon, i) => ({ id: i + 1, s: null, h: null, g: box(lon) })),
    addrNodes: [],
    streets: [{ n: 'вулиця Зелена', g: [[50.3, 30.9995], [50.3, 31.0025]] }],
  };
  const houses = { 1: '6.1', 3: '6.1', 5: '6.1', 7: '6.1', 9: '6.1' };
  const off = matchAddresses(osm, { streets: { 'вул. Зелена': houses } }, { center: [50.3, 30.99] });
  assert.equal(off.stats.spreadBuilding, 0);
  const on = matchAddresses(osm, { streets: { 'вул. Зелена': houses } }, { center: [50.3, 30.99], spread: true });
  assert.equal(on.stats.spreadBuilding, 5);
  const blds = on.features.filter((f) => f.geometry.type === 'Polygon');
  assert.equal(blds.length, 5);
  assert.ok(blds.every((f) => f.properties.sp === 1 && f.properties.q === 'approx'));
  // Numbers grow away from the centre (west), so the westmost building is no. 1.
  const west = blds.sort((a, b) => a.geometry.coordinates[0][0][0] - b.geometry.coordinates[0][0][0])[0];
  assert.equal(west.properties.a, 'вул. Зелена 1');
});
