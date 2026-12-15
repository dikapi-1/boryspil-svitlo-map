import test from 'node:test';
import assert from 'node:assert/strict';
import { applyScan, addressEvents, summarize, estimateEnd, toMin, emptyHistory } from '../lib/outage-history.mjs';

const R = ['Аварійні ремонтні роботи', 'Стабілізаційне відключення (Згідно графіку погодинних відключень)'];
const scan = (at, items) => ({ at, reasons: R, items });
const T = (hhmm, day = 15) => `2026-12-${day}T${hhmm}:00.000Z`;

test('an outage seen in several scans is one event; its end is DTEK\'s end when that fits', () => {
  let h = emptyHistory();
  h = applyScan(h, scan(T('03:00'), [{ s: 'вул. Київський Шлях', h: ['1', '2'], r: 0, from: T('02:10'), to: T('06:00') }, { s: 'вул. Січова', h: ['5'], r: 1, from: T('02:00'), to: T('04:00') }]));
  h = applyScan(h, scan(T('04:00'), [{ s: 'вул. Київський Шлях', h: ['1', '2'], r: 0, from: T('02:10'), to: T('05:30') }]));
  h = applyScan(h, scan(T('05:00'), [{ s: 'вул. Київський Шлях', h: ['2'], r: 0, from: T('02:10'), to: T('05:30') }]));
  h = applyScan(h, scan(T('06:00'), []));
  assert.equal(h.scans, 4);
  assert.deepEqual(h.reasons, [R[0]], 'outages by the hourly schedule are not kept');
  const one = addressEvents(h, 'вул. Київський Шлях', ['1'], toMin(T('07:00')));
  assert.equal(one.length, 1);
  // House 1 was listed at 04:00 but not at 05:00; DTEK expected 05:30, which is later: middle of the gap.
  assert.equal(one[0].minutes, toMin(T('04:30')) - toMin(T('02:10')));
  const two = addressEvents(h, 'вул. Київський Шлях', ['2'], toMin(T('07:00')));
  assert.equal(two[0].minutes, toMin(T('05:30')) - toMin(T('02:10')), 'DTEK\'s end between the last scan and the next one');
  assert.equal(two[0].ongoing, false);
  assert.deepEqual(addressEvents(h, 'вул. Січова', ['5']), []);
});

test('an outage still listed is ongoing; a stale or repeated scan changes nothing', () => {
  let h = applyScan(null, scan(T('03:00'), [{ s: 'вул. Січова', h: ['5'], r: 0, from: T('02:00'), to: null }]));
  const same = applyScan(h, { ...scan(T('03:00'), []), stale: true });
  assert.equal(same, h);
  assert.equal(applyScan(h, null), h);
  const ev = addressEvents(h, 'вул. Січова', ['5'], toMin(T('04:00')));
  assert.equal(ev[0].ongoing, true);
  assert.equal(ev[0].minutes, 120);
});

test('DTEK moving the start of the same outage does not make a second one', () => {
  let h = applyScan(null, scan(T('03:00'), [{ s: 'вул. Січова', h: ['5'], r: 0, from: T('02:00'), to: T('08:00') }]));
  h = applyScan(h, scan(T('03:30'), [{ s: 'вул. Січова', h: ['5'], r: 0, from: T('02:20'), to: T('09:00') }]));
  h = applyScan(h, scan(T('10:00'), []));
  const ev = addressEvents(h, 'вул. Січова', ['5']);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].start, toMin(T('02:00')));
  assert.equal(ev[0].end, toMin(T('09:00')));
});

test('a new outage after the first one ended is counted again; summary counts and sums', () => {
  let h = applyScan(null, scan(T('03:00', 14), [{ s: 'вул. Січова', h: ['5'], r: 0, from: T('02:00', 14), to: T('03:30', 14) }]));
  h = applyScan(h, scan(T('04:00', 14), []));
  h = applyScan(h, scan(T('10:00', 15), [{ s: 'вул. Січова', h: ['5', '7'], r: 0, from: T('09:00', 15), to: T('12:00', 15) }]));
  const ev = addressEvents(h, 'вул. Січова', ['5'], toMin(T('11:00', 15)));
  assert.equal(ev.length, 2);
  assert.equal(ev[0].ongoing, true);
  const s = summarize(ev);
  assert.equal(s.count, 2);
  assert.equal(s.minutes, 90 + 120);
  assert.equal(s.longest, 120);
  assert.equal(summarize(ev, toMin(T('00:00', 15))).count, 1);
});

test('end estimate never runs far past the last scan that listed the outage', () => {
  const last = toMin(T('03:00'));
  assert.equal(estimateEnd({ last, to: null }, last + 60), last + 30);
  assert.equal(estimateEnd({ last, to: null }, last + 24 * 60), last + 120);
  assert.equal(estimateEnd({ last, to: last + 300 }, last + 600), last + 300);
});

test('an outage missed by one scan and listed again is still one outage', () => {
  const it = (to) => [{ s: 'вул. Київський Шлях', h: ['8'], r: 0, from: T('10:09', 14), to }];
  let h = applyScan(null, scan(T('11:03', 14), it(T('14:04', 14))));
  h = applyScan(h, scan(T('12:03', 14), []));
  h = applyScan(h, scan(T('15:03', 14), it(T('18:04', 14))));
  h = applyScan(h, scan(T('17:03', 14), []));
  const ev = addressEvents(h, 'вул. Київський Шлях', ['8']);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].start, toMin(T('10:09', 14)));
  assert.equal(ev[0].end, toMin(T('16:03', 14)));
});

test('houses on a street the scan could not read stay as they were', () => {
  let h = applyScan(null, scan(T('03:00'), [{ s: 'вул. Січова', h: ['5'], r: 0, from: T('02:00'), to: T('09:00') }]));
  h = applyScan(h, { ...scan(T('04:00'), []), failed: ['вул. Січова'] });
  const ev = addressEvents(h, 'вул. Січова', ['5'], toMin(T('05:00')));
  assert.equal(ev[0].ongoing, true);
});

test('a new start after the last scan that saw the old outage is a new outage, even without a scan in between', () => {
  let h = applyScan(null, scan(T('22:00', 14), [{ s: 'вул. Січова', h: ['5'], r: 0, from: T('19:58', 14), to: T('02:00') }]));
  h = applyScan(h, scan(T('09:00'), [{ s: 'вул. Січова', h: ['5'], r: 0, from: T('03:04'), to: T('13:06') }]));
  const ev = addressEvents(h, 'вул. Січова', ['5'], toMin(T('10:00')));
  assert.equal(ev.length, 2);
  assert.equal(ev[0].start, toMin(T('03:04')));
  assert.equal(ev[0].ongoing, true);
  assert.equal(ev[1].end, toMin(T('02:00')));
});
