import test from 'node:test';
import assert from 'node:assert/strict';
import { dayHours, daySummary, factDay, kyivDayEnd, totals } from '../lib/history.mjs';

const hours = (v) => Object.fromEntries(Array.from({ length: 24 }, (_, i) => [String(i + 1), v(i + 1)]));

test('hours off and maybe, half hours counted as 0.5', () => {
  assert.deepEqual(dayHours(hours((h) => (h <= 4 ? 'no' : h === 5 ? 'first' : h === 6 ? 'msecond' : h <= 8 ? 'maybe' : 'yes'))), [4.5, 2.5]);
  assert.deepEqual(dayHours(undefined), [0, 0]);
});

test('day summary per group, fact day by Kyiv date', () => {
  const fact = { data: { 1797199200: { 'GPV1.1': hours(() => 'no'), 'GPV2.2': hours(() => 'yes') } } };
  const day = factDay(fact, '2026-12-14');
  assert.ok(day);
  assert.deepEqual(daySummary(day), { 1.1: [24, 0], 2.2: [0, 0] });
  assert.equal(factDay(fact, '2026-12-15'), null);
});

test('end of a Kyiv day in UTC, winter and summer', () => {
  assert.equal(kyivDayEnd('2026-12-14'), '2026-12-14T21:59:59.000Z');
  assert.equal(kyivDayEnd('2026-07-01'), '2026-07-01T20:59:59.000Z');
});

test('totals skip days without data or without a schedule', () => {
  const h = { days: { '2026-12-12': { g: { '1.1': [6, 1] } }, '2026-12-13': { missing: true }, '2026-12-14': { g: {}, none: true } } };
  assert.deepEqual(totals(h, '1.1', ['2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14']), { days: 1, off: 6, maybe: 1 });
});
