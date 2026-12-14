import test from 'node:test';
import assert from 'node:assert/strict';
import { streetKeys, houseKey } from '../lib/normalize.mjs';
import { matchAddresses } from '../lib/match.mjs';

test('street names in DTEK and OSM style give the same key', () => {
  assert.equal(streetKeys('вул. Камінського Сергія').full, streetKeys('вулиця Сергія Камінського').full);
  assert.equal(streetKeys('вул. Соборна').full, streetKeys('Соборна вулиця').full);
  assert.notEqual(streetKeys('вул. Бабкіна').full, streetKeys('пров. Бабкіна').full);
});

test('house numbers are normalized', () => {
  assert.equal(houseKey('107-А'), houseKey('107а'));
  assert.equal(houseKey('115A'), '115а'); // latin A
  assert.equal(houseKey('47/100'), '47/100');
});

const sq = (lat, lon, d = 0.00005) => [[lat, lon], [lat + d, lon], [lat + d, lon + d], [lat, lon + d], [lat, lon]];

test('exact, slash and interpolated matches', () => {
  const osm = {
    buildings: [
      { id: 1, s: 'Соборна вулиця', h: '2', g: sq(50.35, 30.95) },
      { id: 2, s: 'Соборна вулиця', h: '10', g: sq(50.35, 30.951) },
      { id: 3, s: null, h: null, g: sq(50.35, 30.9505) }, // in the middle, no address
    ],
    addrNodes: [],
    streets: [{ n: 'Соборна вулиця', g: [[50.35, 30.94], [50.35, 30.96]] }],
  };
  const groups = { streets: { 'вул. Соборна': { '2': '5.2', '10': '4.1,4.2', '10/3': '3.1', '6': '1.1', '99': '2.2', '8': '' } } };
  const { features, stats } = matchAddresses(osm, groups);
  assert.equal(stats.exact, 2);
  assert.equal(stats.viaSlash, 1);
  assert.equal(stats.approxBuilding, 1); // "6" snapped to building 3
  assert.equal(stats.onStreet, 1); // "99" is listed on the street line
  assert.equal(stats.noGroup, 1); // "8"
  const b10 = features.find((f) => f.properties.a.includes('вул. Соборна 10'));
  assert.deepEqual(b10.properties.g, ['3.1', '4.1', '4.2']);
  const b6 = features.find((f) => f.properties.a === 'вул. Соборна 6');
  assert.equal(b6.properties.q, 'approx');
});

test('first name may be missing in OSM', () => {
  const osm = { buildings: [{ id: 1, s: 'вулиця Франка', h: '5', g: sq(50.35, 30.95) }], addrNodes: [], streets: [] };
  const { stats } = matchAddresses(osm, { streets: { 'вул. Франка Івана': { '5': '1.1' } } });
  assert.equal(stats.exact, 1);
});

test('Wikimapia outlines give addresses; OSM addresses win', () => {
  const osm = {
    buildings: [
      { id: 1, s: null, h: null, g: sq(50.35, 30.95) }, // a house inside a Wikimapia plot
      { id: 2, s: 'вулиця Гоголя', h: '7', g: sq(50.36, 30.95) },
    ],
    addrNodes: [],
    streets: [],
    extra: [
      { id: 11, s: 'вул. Гоголя', h: '5', g: sq(50.34995, 30.94995, 0.00015) }, // plot around building 1
      { id: 12, s: 'вул. Гоголя', h: '9', g: sq(50.36, 30.95) }, // overlaps OSM "7": ignored
      { id: 13, s: 'вул. Гоголя', h: '11', g: sq(50.37, 30.95) }, // no OSM building: outline used
    ],
  };
  const { features, stats } = matchAddresses(osm, { streets: { 'вул. Гоголя': { '5': '1.1', '7': '2.1', '9': '3.1', '11': '4.1' } } });
  assert.equal(stats.exact, 3);
  assert.equal(stats.viaWikimapia, 2);
  assert.equal(features.find((f) => f.properties.a === 'вул. Гоголя 5').properties.src, 'wm');
  assert.equal(features.find((f) => f.properties.a === 'вул. Гоголя 7').properties.src, undefined);
});

test('street numbers are spread over the stretch where buildings stand, by rank on each side', async () => {
  const { makeLine, rankModel } = await import('../lib/street-line.mjs');
  // A straight 1 km street going east; buildings stand only on its first 400 m.
  const line = makeLine([[50.35, 30.9], [50.35, 30.9 + 1000 / (111320 * Math.cos((50.35 * Math.PI) / 180))]]);
  const spans = { 1: [0, 400], '-1': [0, 400] };
  const m = rankModel(line, [], [1, 3, 5, 7, 9, 2, 4, 6], true, spans);
  assert.ok(Math.abs(m.at(1).s - 0) < 1);
  assert.ok(Math.abs(m.at(9).s - 400) < 1);
  assert.ok(Math.abs(m.at(5).s - 200) < 1);
  assert.ok(Math.abs(m.at(6).s - 400) < 1);
  assert.equal(m.at(1).side, 1); // odd numbers on the left
  assert.equal(m.at(2).side, -1);
  // One known house: numbers before it fill the stretch up to it, the rest go on to the end.
  // It also decides the direction: here numbers must grow eastwards, against the usual rule.
  const one = rankModel(line, [{ n: 3, s: 120, side: 1 }], [1, 3, 5, 7, 9], false, spans);
  assert.ok(Math.abs(one.at(1).s - 0) < 1);
  assert.ok(Math.abs(one.at(5).s - 213.3) < 1);
  assert.ok(Math.abs(one.at(9).s - 400) < 1);
});
