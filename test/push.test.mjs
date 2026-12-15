import test from 'node:test';
import assert from 'node:assert/strict';
import { b64u, unb64u, cleanSubscription, due, emergencyDue, encrypt, newVapidKeys, outages, vapidAuth } from '../worker/src/push.js';

const enc = new TextEncoder();
async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, len * 8));
}

/** What a browser does with a message: decrypt it with its own private key (RFC 8291). */
async function browserDecrypt(body, ua, uaPub, auth) {
  const salt = body.slice(0, 16);
  const idlen = body[20];
  const asPub = body.slice(21, 21 + idlen);
  const data = body.slice(21 + idlen);
  const as = await crypto.subtle.importKey('raw', asPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: as }, ua.privateKey, 256));
  const info = new Uint8Array([...enc.encode('WebPush: info\0'), ...uaPub, ...asPub]);
  const ikm = await hkdf(auth, shared, info, 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, data));
  assert.equal(plain[plain.length - 1], 2, 'last record delimiter');
  return new TextDecoder().decode(plain.slice(0, -1));
}

async function browserKeys() {
  const ua = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const uaPub = new Uint8Array(await crypto.subtle.exportKey('raw', ua.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return { ua, uaPub, auth, p256dh: b64u(uaPub), authB64: b64u(auth) };
}

test('a message encrypted by the worker is read by the browser', async () => {
  const b = await browserKeys();
  const text = JSON.stringify({ title: 'Через 30 хв вимкнуть світло', body: 'Черга 3.1' });
  const body = await encrypt(text, b.p256dh, b.authB64);
  assert.equal(await browserDecrypt(body, b.ua, b.uaPub, b.auth), text);
});

test('VAPID header is a valid ES256 token for the push server', async () => {
  const keys = await newVapidKeys();
  const h = await vapidAuth('https://fcm.googleapis.com/fcm/send/abc', keys, 'https://example.org/', 1_800_000_000_000);
  const [, t, k] = h.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.equal(k, keys.publicKey);
  const [hd, cl, sig] = t.split('.');
  const claims = JSON.parse(new TextDecoder().decode(unb64u(cl)));
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.equal(claims.sub, 'https://example.org/');
  const pub = await crypto.subtle.importKey('raw', unb64u(keys.publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, unb64u(sig), enc.encode(`${hd}.${cl}`)));
});

test('only real push servers and sane settings are accepted', async () => {
  const b = await browserKeys();
  const sub = (endpoint) => ({ subscription: { endpoint, keys: { p256dh: b.p256dh, auth: b.authB64 } }, groups: ['3.1'], lead: 30 });
  assert.ok(!cleanSubscription(sub('https://fcm.googleapis.com/fcm/send/x')).error);
  assert.ok(!cleanSubscription(sub('https://web.push.apple.com/QK')).error);
  assert.ok(!cleanSubscription(sub('https://wns2-db5p.notify.windows.com/w/?token=1')).error);
  assert.ok(cleanSubscription(sub('https://evil.example/fcm')).error);
  assert.ok(cleanSubscription(sub('http://fcm.googleapis.com/x')).error);
  assert.ok(cleanSubscription({ ...sub('https://fcm.googleapis.com/x'), groups: ['7.1'] }).error);
  assert.ok(cleanSubscription({ ...sub('https://fcm.googleapis.com/x'), lead: 5 }).error);
});

// 15.12.2026 00:00 Kyiv = 14.12 22:00 UTC.
const DAY = Date.UTC(2026, 11, 14, 22) / 1000;
const day = (overrides) => { const h = {}; for (let i = 1; i <= 24; i++) h[i] = 'yes'; return { ...h, ...overrides }; };
const at = (hh, mm = 0, d = 0) => (DAY + d * 86400) * 1000 + (hh * 60 + mm) * 60000;
const schedule = {
  fact: {
    data: {
      [DAY]: { 'GPV3.1': day({ 9: 'second', 10: 'no', 11: 'no' }), 'GPV1.1': day({ 24: 'no' }) },
      [DAY + 86400]: { 'GPV1.1': day({ 1: 'no', 2: 'first' }) },
    },
  },
  // The weekly preset is never used for notifications.
  preset: { data: { 'GPV5.1': { 1: day({ 10: 'no' }), 2: day({ 10: 'no' }), 3: day({ 10: 'no' }) } } },
};

test('outages are read from half-hour slots and joined across midnight', () => {
  assert.deepEqual(outages(schedule, '3.1', at(0)).map((e) => [e.start, e.end]), [[at(8, 30), at(11)]]);
  assert.deepEqual(outages(schedule, '1.1', at(0)).map((e) => [e.start, e.end]), [[at(23), at(1, 30, 1)]]);
  assert.deepEqual(outages(schedule, '5.1', at(0)), []);
});

test('a notification goes out once, inside the chosen lead time', () => {
  const subs = [
    { endpoint: 'a', groups: ['3.1'], lead: 30, sent: [] },
    { endpoint: 'b', groups: ['3.1'], lead: 15, sent: [] },
    { endpoint: 'c', groups: ['5.1'], lead: 60, sent: [] },
  ];
  assert.deepEqual(due(schedule, subs, at(7, 55)), []);
  const d = due(schedule, subs, at(8, 5));
  assert.deepEqual(d.map((x) => x.endpoint), ['a']);
  assert.equal(d[0].payload.title, 'Через 25 хв вимкнуть світло');
  assert.equal(d[0].payload.body, 'Черга 3.1: за графіком ДТЕК без світла з 08:30 до 11:00.');
  subs[0].sent.push(d[0].key);
  assert.deepEqual(due(schedule, subs, at(8, 10)).length, 0);
  assert.deepEqual(due(schedule, subs, at(8, 20)).map((x) => x.endpoint), ['b']);
  assert.deepEqual(due(schedule, subs, at(8, 35)), [], 'nothing once it has started');
});

test('an outage running past midnight says until when, tomorrow', () => {
  const d = due(schedule, [{ endpoint: 'a', groups: ['1.1'], lead: 30, sent: [] }], at(22, 40));
  assert.equal(d[0].payload.body, 'Черга 1.1: за графіком ДТЕК без світла з 23:00 до завтра 01:30.');
});

test('a saved house is kept with the subscription, a group has none', async () => {
  const b = await browserKeys();
  const base = { subscription: { endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: b.p256dh, auth: b.authB64 } }, groups: ['3.1'], lead: 30 };
  const c = cleanSubscription({ ...base, street: ' вул. Коцюбинського ', house: '17А' });
  assert.equal(c.street, 'вул. Коцюбинського');
  assert.equal(c.house, '17А');
  assert.equal(cleanSubscription(base).street, null);
});

test('emergency outage at the house: start, new end time, end', () => {
  const iso = (ms) => new Date(ms).toISOString();
  const live = (items, atMs) => ({
    at: iso(atMs),
    reasons: ['Аварійні ремонтні роботи', 'Стабілізаційне відключення (Згідно графіку погодинних відключень)'],
    items,
  });
  const emerg = (to) => ({ s: 'вул. Коцюбинського', h: ['1', '17А'], r: 0, from: iso(at(14, 5)), to: iso(to) });
  const sub = { endpoint: 'a', groups: ['3.1'], lead: 30, street: 'вул. Коцюбинського', house: '17А', sent: [] };
  const other = { endpoint: 'b', groups: ['3.1'], lead: 30, street: 'вул. Коцюбинського', house: '2', sent: [] };
  const group = { endpoint: 'c', groups: ['3.1'], lead: 30, sent: [] };
  const take = (list) => { for (const d of list) sub.sent.unshift(...d.keys); return list; };

  // Scheduled ("згідно графіку") outages are not emergencies.
  assert.deepEqual(emergencyDue(live([{ ...emerg(at(18)), r: 1 }], at(14, 30)), [sub], at(14, 30)), []);
  // Old data says nothing about now.
  assert.deepEqual(emergencyDue(live([emerg(at(18))], at(12)), [sub], at(14, 30)), []);

  let d = take(emergencyDue(live([emerg(at(18))], at(14, 30)), [sub, other, group], at(14, 31)));
  assert.deepEqual(d.map((x) => x.endpoint), ['a']);
  assert.equal(d[0].payload.title, '⚠️ Аварійне вимкнення світла');
  assert.equal(d[0].payload.body, 'вул. Коцюбинського, 17А: аварійні ремонтні роботи з 14:05, орієнтовно до 18:00. Дані ДТЕК.');
  assert.deepEqual(emergencyDue(live([emerg(at(18))], at(15)), [sub], at(15, 5)), [], 'once');

  d = take(emergencyDue(live([emerg(at(20))], at(15, 30)), [sub], at(15, 35)));
  assert.equal(d[0].payload.title, 'Аварійне вимкнення триватиме довше');
  assert.equal(d[0].payload.body, 'вул. Коцюбинського, 17А: ДТЕК тепер очікує світло до 20:00 (було до 18:00).');
  assert.deepEqual(emergencyDue(live([emerg(at(20))], at(16)), [sub], at(16, 5)), []);

  // Expected end passed but DTEK still lists it: wait.
  assert.deepEqual(emergencyDue(live([emerg(at(20))], at(20)), [sub], at(20, 10)), []);

  d = take(emergencyDue(live([], at(20, 30)), [sub, other, group], at(20, 35)));
  assert.deepEqual(d.map((x) => x.endpoint), ['a']);
  assert.equal(d[0].payload.title, 'Аварійне вимкнення закінчилося');
  assert.deepEqual(emergencyDue(live([], at(21)), [sub], at(21, 5)), [], 'end once');
});
