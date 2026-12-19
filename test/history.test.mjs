import test from 'node:test';
import assert from 'node:assert/strict';
import { dayHours, daySummary, factDay, kyivDayEnd, kyivDayStart, totals, forecastSummary, saysNoOutages, bestForecasts } from '../lib/history.mjs';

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

test('start of a Kyiv day, also on the day summer time ends', () => {
  assert.equal(kyivDayStart('2026-12-14').toISOString(), '2026-12-13T22:00:00.000Z');
  assert.equal(kyivDayStart('2026-10-25').toISOString(), '2026-10-24T21:00:00.000Z');
});

test('Telegram forecast days: all groups needed, "no outages" posts recognised, best post chosen', () => {
  const on = Array(48).fill('on'), four = [...Array(8).fill('off'), ...Array(40).fill('on')];
  const all = Object.fromEntries(['1.1', '1.2', '2.1', '2.2', '3.1', '3.2', '4.1', '4.2', '5.1', '5.2', '6.1', '6.2'].map((g) => [g, on]));
  assert.deepEqual(forecastSummary({ ...all, '3.2': four })['3.2'], [4, 0]);
  assert.equal(forecastSummary({ '1.1': four }), null);
  assert.ok(saysNoOutages('Графіки погодинних відключень не застосовуються. Слідкуйте за змінами.'));
  assert.ok(saysNoOutages('Без застосування графіків погодинних відключень'));
  assert.ok(!saysNoOutages('Інформація про заплановані відключення електроенергії поки не надходила'));
  const best = bestForecasts([
    { date: '2026-10-06', groups: all, posted: '2026-10-05T19:03:37Z' },
    { date: '2026-10-06', groups: {}, posted: '2026-10-06T14:50:06Z' }, // a cut repost
  ]);
  assert.equal(best['2026-10-06'].posted, '2026-10-05T19:03:37Z');
});

test('half-hour slots of a day', async () => {
  const { daySlotString, forecastSlots } = await import('../lib/history.mjs');
  const s = daySlotString(hours((h) => (h === 1 ? 'no' : h === 2 ? 'first' : h === 3 ? 'msecond' : 'yes')));
  assert.equal(s.slice(0, 6), '111002');
  assert.equal(s.length, 48);
  const on = Array(48).fill('on');
  const all = Object.fromEntries(['1.1', '1.2', '2.1', '2.2', '3.1', '3.2', '4.1', '4.2', '5.1', '5.2', '6.1', '6.2'].map((g) => [g, on]));
  assert.equal(forecastSlots({ ...all, '1.1': ['off', ...on.slice(1)] })['1.1'].slice(0, 3), '100');
  assert.equal(forecastSlots({ '1.1': on }), null);
});
