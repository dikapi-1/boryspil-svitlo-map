import test from 'node:test';
import assert from 'node:assert/strict';
import { powerState, streetIndex, findAddresses, commentSignal, summarize } from '../lib/comments.mjs';

test('power state is read from resident comments', () => {
  const cases = [
    ['Київський шлях 45 світла немає', 'off'],
    ['3.2 дали', 'on'],
    ['На Франка досі нема', 'off'],
    ['у нас не дали ще', 'off'],
    ['Вимкнули о 9:05', 'off'],
    ['Світло зʼявилось, дякую', 'on'],
    ["з'явилось на Шевченка", 'on'],
    ['Є', 'on'],
    ['+', 'on'],
    ['У кого є світло?', null],
    ['Коли дадуть 4.1', null],
    ['Дякую адміну', null],
    ['Нема 6.1, Глибоке', 'off'],
    ['Без світла з ранку', 'off'],
    ['Увімкнули 1.2 на 5 хв раніше', 'on'],
  ];
  for (const [text, want] of cases) assert.equal(powerState(text), want, text);
});

const STREETS = {
  'вул. Київський Шлях': { 45: '3.2', '2-А': '5.2', 47: '3.2,4.1' },
  'вул. Франка Івана': { 12: '1.1' },
  'пров. Франка Івана': { 3: '6.1' },
  'вул. Шевченка': { 1: '2.2' },
  'вул. П.Верни': { 1: '1.2' },
  'вул. Головатого': { 3: '4.1' },
};
const idx = streetIndex(STREETS);

test('streets and houses are found in free text', () => {
  assert.deepEqual(findAddresses('Київський шлях 45 світла немає', idx), [{ street: 'вул. Київський Шлях', house: '45', groups: ['3.2'] }]);
  assert.deepEqual(findAddresses('на Київському шляху, 2а теж нема', idx), [{ street: 'вул. Київський Шлях', house: '2-А', groups: ['5.2'] }]);
  assert.deepEqual(findAddresses('Франка 12 є', idx), [{ street: 'вул. Франка Івана', house: '12', groups: ['1.1'] }]);
  assert.deepEqual(findAddresses('Шевченка немає', idx), [{ street: 'вул. Шевченка', house: null, groups: [] }]);
  assert.deepEqual(findAddresses('Головатого 99 нема', idx), [{ street: 'вул. Головатого', house: null, groups: [] }]); // no such house
  assert.deepEqual(findAddresses('дякую за інформацію', idx), []);
});

test('a comment becomes a signal only when it says something usable', () => {
  const c = (text) => ({ date: '2026-12-14T10:00:00Z', url: 'https://t.me/x/1?comment=2', text });
  assert.deepEqual(commentSignal(c('Київський шлях 47 нема'), idx).groups, ['3.2', '4.1']);
  assert.deepEqual(commentSignal(c('3.2 дали, Київський шлях 47'), idx).groups, ['3.2']); // explicit group wins
  assert.equal(commentSignal(c('Нема світла'), idx), null); // no place, no group
  assert.equal(commentSignal(c('Шевченка коли дадуть?'), idx), null);
  assert.equal(commentSignal(c('Шевченка нема'), idx).addresses[0].house, null);
});

test('signals are summed like residents’ reports', () => {
  const s = (date, state, groups, addresses = []) => ({ date, state, groups, addresses });
  const a = { street: 'вул. Франка Івана', house: '12', groups: ['1.1'] };
  const sum = summarize([
    s('2026-12-14T09:00:00Z', 'off', ['1.1'], [a]),
    s('2026-12-14T09:30:00Z', 'on', ['1.1'], [a]),
    s('2026-12-14T05:00:00Z', 'off', ['2.1']), // too old
  ], 120, Date.parse('2026-12-14T10:00:00Z'));
  assert.deepEqual(sum.groups, { 1.1: { on: 1, off: 1, last: '2026-12-14T09:30:00Z', lastStatus: 'on' } });
  assert.deepEqual(sum.addresses, [{ s: 'вул. Франка Івана', h: '12', g: ['1.1'], on: 1, off: 1, last: '2026-12-14T09:30:00Z', lastStatus: 'on' }]);
});
