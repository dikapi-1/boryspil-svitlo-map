import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeSeen } from '../lib/group-seen.mjs';

test('a house listed with two groups keeps both when DTEK later gives only one', () => {
  const day1 = { 'вул. А': { 1: '1.1,3.2', 2: '5.2' } };
  let { seen } = mergeSeen(day1, null, '2026-12-15');
  assert.deepEqual(Object.keys(seen), ['вул. А|1']);
  const day2 = { 'вул. А': { 1: '3.2', 2: '5.2' } };
  const r = mergeSeen(day2, seen, '2026-12-16');
  assert.equal(day2['вул. А'][1], '3.2,1.1');
  assert.equal(day2['вул. А'][2], '5.2');
  assert.equal(r.restored, 1);
});

test('a single-group house moving to another group is shown at once', () => {
  const { seen } = mergeSeen({ 'вул. А': { 1: '1.1' } }, null, '2026-12-15');
  const day2 = { 'вул. А': { 1: '6.1' } };
  mergeSeen(day2, seen, '2026-12-16');
  assert.equal(day2['вул. А'][1], '6.1');
});

test('a group not seen for more than a week is dropped', () => {
  const seen = { 'вул. А|1': { '1.1': '2026-12-01', '3.2': '2026-12-15' } };
  const day = { 'вул. А': { 1: '3.2' } };
  const r = mergeSeen(day, seen, '2026-12-16');
  assert.equal(day['вул. А'][1], '3.2');
  assert.deepEqual(r.seen, {});
});

test('entries of streets that did not answer are kept; empty answers are not filled', () => {
  const seen = { 'вул. Б|7': { '1.1': '2026-12-15', '3.2': '2026-12-15' }, 'вул. А|1': { '1.1': '2026-12-15', '3.2': '2026-12-15' } };
  const day = { 'вул. А': { 1: '' } };
  const r = mergeSeen(day, seen, '2026-12-16');
  assert.equal(day['вул. А'][1], '');
  assert.ok(r.seen['вул. Б|7']);
  assert.ok(r.seen['вул. А|1']);
});
