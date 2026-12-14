import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePreview, classify, mentionedGroups, parseForecast, forecastDate, dtekSlots, differences } from '../lib/telegram.mjs';
import { parseDtekTime, pickSchedule, scheduleChanges, trimChanges, outageItems, crossCheck, isEmergency } from '../lib/live.mjs';

const emoji = (e) => `<i class="emoji" style="background-image:url('//telegram.org/img/emoji/40/X.png')"><b>${e}</b></i>`;
const msg = (id, date, body, { edited = false, photo = false } = {}) => `<div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message js-widget_message" data-post="testchan/${id}" data-view="x">
  <div class="tgme_widget_message_bubble">${photo ? `<a class="tgme_widget_message_photo_wrap 1 2" href="https://t.me/testchan/${id}" style="width:800px;background-image:url('https://cdn.example/p${id}.jpg')"><div class="tgme_widget_message_photo"></div></a>` : ''}<div class="tgme_widget_message_text js-message_text" dir="auto">${body}</div><div class="tgme_widget_message_reactions"></div>
  <div class="tgme_widget_message_footer compact js-message_footer"><div class="tgme_widget_message_info short js-message_info"><span class="tgme_widget_message_views">1K</span><span class="copyonly"> views</span><span class="tgme_widget_message_meta">${edited ? 'edited &nbsp;' : ''}<a class="tgme_widget_message_date" href="https://t.me/testchan/${id}"><time datetime="${date}" class="time">19:07</time></a></span></div></div></div></div></div>`;

const FORECAST = '<b><u>Прогноз на 14 грудня, понеділок</u></b><br/><br/>00-02 1,5<br/><br/><u>Розклад відключень за ГПВ станом на 20:40 за інформацією ДТЕК:</u><br/><br/>'
  + `Групи 1.1 і 1.2<br/>${emoji('🟢')}02:30 увімкнення<br/>${emoji('⚫️')}09:00 відключення (1.1)<br/>${emoji('⚫️')}10:00 відключення (1.2)<br/>${emoji('🟢')}13:30 увімкнення<br/><br/>`
  + `Групи 2.1 і 2.2<br/>${emoji('🟢')}00:00 увімкнення (2.1)<br/>${emoji('🟢')}02:30 увімкнення (2.2)<br/>${emoji('⚫️')}10:00 відключення<br/>${emoji('🟢')}24:00 увімкнення<br/><br/>`
  + 'Групи 3.1 і 3.2<br/>…<br/>Групи 4.1 і 4.2<br/>Групи 5.1 і 5.2<br/>Групи 6.1 і 6.2';

const PAGE = `<html><body>${msg(5000, '2026-12-13T21:31:21+00:00', 'У зонах групи 3.2 у Борисполі фіксується аварійне відключення<br/><br/>3.2: Західна &amp; Центральна', { edited: true })}
${msg(4999, '2026-12-13T19:07:32+00:00', FORECAST, { edited: true, photo: true })}</body></html>`;

test('Telegram web preview is parsed into posts', () => {
  const posts = parsePreview(PAGE);
  assert.equal(posts.length, 2);
  assert.deepEqual(posts.map((p) => p.id), [4999, 5000]);
  const [f, e] = posts;
  assert.equal(e.url, 'https://t.me/testchan/5000');
  assert.equal(e.date, '2026-12-13T21:31:21.000Z');
  assert.ok(e.edited);
  assert.match(e.text, /аварійне відключення\n\n3\.2: Західна & Центральна$/);
  assert.deepEqual(f.photos, ['https://cdn.example/p4999.jpg']);
  assert.match(f.text, /🟢02:30 увімкнення/);
});

test('posts are classified and groups found', () => {
  const [f, e] = parsePreview(PAGE);
  assert.equal(classify(e.text), 'emergency');
  assert.equal(classify(f.text), 'forecast');
  assert.equal(classify('З 19 години застосовано 2,5 черги. Вмикається 1.2'), 'change');
  assert.equal(classify('Повітряна тривога'), null);
  assert.deepEqual(mentionedGroups('вимикають 5.1 (як 5.2), з 8:30 6,1 і 6.2, 5.1'), ['5.1', '5.2', '6.1', '6.2']);
  assert.deepEqual(mentionedGroups('рівень 2,5 черги'), []); // 2,5 is not a group
});

test('forecast date and schedule are read from the post', () => {
  const [f] = parsePreview(PAGE);
  assert.equal(forecastDate(f.text, f.date), '2026-12-14');
  assert.equal(forecastDate('Прогноз на 1 січня', '2026-12-31T20:00:00Z'), '2027-01-01');
  const g = parseForecast(f.text);
  const s = (x) => x.map((v) => (v === 'off' ? '#' : '.')).join('');
  assert.equal(s(g['1.1']), '#####.............#########.....................');
  assert.equal(s(g['1.2']), '#####...............#######.....................');
  assert.equal(s(g['2.1']), '....................############################');
  assert.equal(s(g['2.2']), '#####...............############################');
  assert.equal(g['3.1'], undefined); // no events, nothing guessed
});

test('DTEK hours become half-hour slots and differences are found', () => {
  const a = dtekSlots({ 1: 'yes', 2: 'no', 3: 'first', 4: 'second' });
  assert.deepEqual(a.slice(0, 8), ['on', 'on', 'off', 'off', 'off', 'on', 'on', 'off']);
  const b = [...a];
  b[0] = 'off'; b[1] = 'off';
  assert.deepEqual(differences(a, b), [{ from: '00:00', to: '01:00' }]);
});

test('DTEK times are read as Kyiv time', () => {
  assert.equal(parseDtekTime('13.12.2026 20:40').toISOString(), '2026-12-13T18:40:00.000Z');
  assert.equal(parseDtekTime('08:07 14.12.2026').toISOString(), '2026-12-14T06:07:00.000Z');
  assert.equal(parseDtekTime('12:00 14.07.2026').toISOString(), '2026-07-14T09:00:00.000Z'); // summer time
  assert.equal(parseDtekTime(''), null);
});

const DAY = '1797199200'; // 2026-12-14 00:00 Kyiv
const hours = (off) => Object.fromEntries(Array.from({ length: 24 }, (_, i) => [String(i + 1), off.includes(i + 1) ? 'no' : 'yes']));

test('the newest copy of the schedule is used', () => {
  const old = { name: 'mirror', fact: { update: '13.12.2026 20:40', data: {} }, preset: {} };
  const neu = { name: 'site', fact: { update: '14.12.2026 07:05', data: {} }, preset: {} };
  assert.equal(pickSchedule([old, neu, null]).name, 'site');
  assert.equal(pickSchedule([neu, { ...neu, name: 'mirror' }]).name, 'site'); // tie: first wins
  assert.equal(pickSchedule([null, { name: 'x' }]), null);
});

test('schedule changes are listed per group', () => {
  const prev = { data: { [DAY]: { 'GPV1.1': hours([10, 11]), 'GPV1.2': hours([10]) } } };
  const next = { data: { [DAY]: { 'GPV1.1': hours([10, 11, 12]), 'GPV1.2': hours([10]) }, 1797285600: { 'GPV1.1': hours([]) } } };
  const ch = scheduleChanges(prev, next, '2026-12-14T07:00:00Z');
  assert.deepEqual(ch, [{ at: '2026-12-14T07:00:00Z', date: '2026-12-14', group: '1.1', before: '09:00–11:00', after: '09:00–12:00' }]);
  const kept = trimChanges([...ch, { ...ch[0], at: '2026-12-14T05:00:00Z' }, { ...ch[0], group: '2.1', at: '2026-12-12T05:00:00Z' }], Date.parse('2026-12-14T08:00:00Z'));
  assert.equal(kept.length, 1);
  assert.equal(kept[0].at, '2026-12-14T07:00:00Z');
});

test('current outages are grouped by street and reason', () => {
  const raw = {
    'вул. Франка': {
      1: { type: '', sub_type: '', start_date: '', end_date: '' },
      3: { type: '2', sub_type: 'Аварійні ремонтні роботи', start_date: '05:47 14.12.2026', end_date: '09:45 14.12.2026' },
      5: { type: '2', sub_type: 'Аварійні ремонтні роботи', start_date: '05:47 14.12.2026', end_date: '09:45 14.12.2026' },
      7: { type: '2', sub_type: 'Стабілізаційне відключення (Згідно графіку погодинних відключень)', start_date: '08:07 14.12.2026', end_date: '12:30 14.12.2026' },
    },
  };
  const { reasons, items } = outageItems(raw);
  assert.equal(reasons.length, 2);
  assert.deepEqual(items[0], { s: 'вул. Франка', h: ['3', '5'], r: 0, from: '2026-12-14T03:47:00.000Z', to: '2026-12-14T07:45:00.000Z' });
  assert.equal(items[1].h[0], '7');
  assert.ok(isEmergency(reasons[0]));
  assert.ok(!isEmergency(reasons[1]));
});

test('Telegram forecast is compared with the DTEK schedule', () => {
  const fact = { data: { [DAY]: { 'GPV1.1': hours([1, 2, 3, 10, 11, 12, 13]) } } };
  const slots = dtekSlots(hours([1, 2, 3, 10, 11, 12, 13]));
  assert.deepEqual(crossCheck(fact, { date: '2026-12-14', groups: { '1.1': slots } }), []);
  const other = [...slots];
  other[26] = 'off'; // 13:00–13:30
  const diff = crossCheck(fact, { date: '2026-12-14', groups: { '1.1': other } });
  assert.deepEqual(diff[0].ranges, [{ from: '13:00', to: '13:30' }]);
  assert.equal(diff[0].theirs, '00:00–03:00, 09:00–13:30');
  assert.deepEqual(crossCheck(fact, { date: '2026-12-15', groups: { '1.1': other } }), []);
});

test('forecast with short words, "<без відключень>" and 24:00 is read in full', () => {
  const text = ['Прогноз на 11 жовтня, неділя', '',
    'Групи 1.1 і 1.2', '⚫️12:00 відключення', '🟢13:30 увімкнення (1.2)', '🟢14:30 увімкнення (1.1)', '',
    'Групи 2.1 і 2.2', '<без відключень>', '',
    'Групи 3.1 і 3.2', '⚫️17:00 відкл. (3.1)', '🟢19:30 увімк. (3.1)', '',
    'Групи 4.1 і 4.2', '⚫️16:00 відкл.', '🟢17:30 увімк.(4.2)', '🟢19:30 увімк. (4.1)', '',
    'Групи 5.1 і 5.2', '⚫️19:00 відкл (5.1)', '🟢22:00 увімк (5.1)', '',
    'Групи 6.1 і 6.2', '⚫️19:00 відключення (6.2)', '🟢24:00 увімкнення* (6.2)', '', '*за умови аналогічного обсягу'].join('\n');
  const g = parseForecast(text);
  const s = (x) => x.map((v) => (v === 'off' ? '#' : '.')).join('');
  assert.equal(Object.keys(g).length, 12);
  assert.equal(s(g['1.1']), '........................#####...................');
  assert.equal(s(g['2.1']), '.'.repeat(48));
  assert.equal(s(g['3.2']), '.'.repeat(48)); // the pair has events, this group none
  assert.equal(s(g['4.2']), '................................###.............');
  assert.equal(s(g['5.1']), '......................................######....');
  assert.equal(s(g['6.2']), '......................................##########');
});
