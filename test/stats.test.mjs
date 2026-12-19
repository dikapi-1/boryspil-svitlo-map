import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// site/stats.js is a plain browser script: run it and take what it defines on the global object.
vm.runInThisContext(fs.readFileSync(new URL('../site/stats.js', import.meta.url), 'utf8'));
const S = globalThis.SvitloStats;

const min = (iso) => Date.parse(iso) / 60000;
const slots = (from, to) => Array.from({ length: 48 }, (_, i) => (i >= from && i < to ? '1' : '0')).join('');

test('Kyiv midnight in winter and summer, adding days', () => {
  assert.equal(S.dayStart('2026-12-14'), min('2026-12-13T22:00:00Z'));
  assert.equal(S.dayStart('2026-07-01'), min('2026-06-30T21:00:00Z'));
  assert.equal(S.addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(S.addDays('2026-12-01', -1), '2026-11-30');
});

test('intervals merge and overlap', () => {
  assert.deepEqual(S.merge([[5, 8], [1, 3], [2, 4], [8, 9]]), [[1, 4], [5, 9]]);
  assert.equal(S.overlap([[0, 10], [20, 30]], [[5, 25]]), 10);
  assert.deepEqual(S.offIntervals(slots(2, 6), 1000), [[1060, 1180]]);
});

const history = {
  days: {
    '2026-12-14': { g: { '1.1': [2, 0], '2.1': [0, 0] }, s: { '1.1': slots(0, 4), '2.1': slots(0, 0) } }, // 1.1 off 00:00–02:00
    '2026-12-15': { g: { '1.1': [3, 1], '2.1': [1, 0] } }, // no half hours stored
    '2026-12-16': { missing: true },
  },
};
const day14 = S.dayStart('2026-12-14');
const outages = {
  since: day14,
  events: [
    // 01:00–04:00 on 14.12 at two houses: 1 h falls in 1.1's scheduled outage.
    { s: 'вул. А', h: ['1', '2'], r: 0, from: day14 + 60, first: day14 + 60, end: day14 + 240 },
    // 15.12 10:00–11:30, ongoing outage at another street.
    { s: 'вул. Б', h: ['5'], r: 0, first: day14 + 1440 + 600 },
  ],
};
const groupsData = { streets: { 'вул. А': { 1: '1.1', 2: '1.1', 3: '1.1' }, 'вул. Б': { 5: '2.1,1.1' }, 'с. Село, вул. В': { 1: '1.1' } } };
const now = day14 + 1440 + 690;

test('an address day: emergency hours during the schedule are counted once', () => {
  const outs = S.houseOutages(outages, now).get('вул. А|1');
  const d = S.addressDay(history, outages, outs, '1.1', '2026-12-14', now);
  assert.deepEqual(d, { date: '2026-12-14', known: true, off: 2, maybe: 0, extra: 120, covered: true });
  // Ongoing outage runs to now; without half hours nothing is subtracted.
  const b = S.addressDay(history, outages, S.houseOutages(outages, now).get('вул. Б|5'), '2.1', '2026-12-15', now);
  assert.equal(b.extra, 90);
  assert.equal(S.addressDay(history, outages, [], '1.1', '2026-12-16', now).known, false);
});

test('address totals over a period', () => {
  const outs = S.houseOutages(outages, now).get('вул. А|1');
  const t = S.addressTotals(history, outages, outs, '1.1', '2026-12-16', 3, now);
  assert.deepEqual(t, { days: 2, off: 5, maybe: 1, extra: 120, outages: 1, covered: 2 });
});

test('groups and streets compared, villages and empty groups left out', () => {
  assert.deepEqual(S.housesPerGroup(groupsData), { 1.1: 3, 2.1: 1 });
  const c = S.compare(history, outages, groupsData, ['1.1', '2.1'], '2026-12-16', 2, now);
  const g11 = c.groups.find((r) => r.g === '1.1'), g21 = c.groups.find((r) => r.g === '2.1');
  assert.equal(c.covered, 2);
  assert.equal(g11.perDay, 2.5);
  assert.equal(g11.extraPerHouse, 80); // 2 houses × 120 min over 3 addresses
  assert.equal(g21.extraPerHouse, 90);
  assert.equal(c.streets[0].street, 'вул. А');
  assert.equal(c.streets[0].perHouse, 120);
  assert.ok(Math.abs(c.town - (3 * g11.total + g21.total) / 4) < 1e-9);
});
