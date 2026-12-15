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
