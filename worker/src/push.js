// Web Push for "power goes off soon" notifications, without any paid service.
//
// Browsers give the site a push subscription (an address at Google, Mozilla, Apple or Microsoft
// push servers plus two keys). The worker keeps it with the outage groups and the lead time the
// person chose, checks the DTEK schedule every 5 minutes and, 15/30/60 minutes before an outage,
// sends an encrypted message to that address. For a saved house address it also tells about
// emergency (unscheduled) outages that DTEK shows for that house: when one starts, when DTEK moves
// the expected end, and when it is gone (see emergencyDue). The browser wakes the site's service worker, which
// shows the notification, also when the site is closed.
//
// Standards: VAPID (RFC 8292) to identify the sender, message encryption aes128gcm (RFC 8291).
// Everything uses Web Crypto, which Cloudflare Workers and Node have.

export const GROUPS = ['1.1', '1.2', '2.1', '2.2', '3.1', '3.2', '4.1', '4.2', '5.1', '5.2', '6.1', '6.2'];
export const LEADS = [15, 30, 60];
// Push servers of the browsers people use. Other addresses are refused, so the worker can't be
// used to send requests anywhere else.
const PUSH_HOSTS = /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com|push\.api\.chrome\.google\.com|android\.googleapis\.com)$/;

const enc = new TextEncoder();
export const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export function unb64u(s) {
  const b = atob(String(s).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(s).length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Checks a subscription from the site. Returns a clean copy or an error text. */
export function cleanSubscription(body) {
  const sub = body?.subscription || {};
  let url;
  try { url = new URL(String(sub.endpoint || '')); } catch (e) { return { error: 'Некоректна підписка' }; }
  if (url.protocol !== 'https:' || !PUSH_HOSTS.test(url.hostname) || url.href.length > 1000) return { error: 'Невідомий сервер сповіщень' };
  const p256dh = String(sub.keys?.p256dh || ''), auth = String(sub.keys?.auth || '');
  try {
    if (unb64u(p256dh).length !== 65 || unb64u(auth).length !== 16) return { error: 'Некоректна підписка' };
  } catch (e) { return { error: 'Некоректна підписка' }; }
  const groups = [...new Set((Array.isArray(body.groups) ? body.groups : []).map(String))].filter((g) => GROUPS.includes(g));
  if (!groups.length || groups.length > 3) return { error: 'Не вказано чергу' };
  const lead = Number(body.lead);
  if (!LEADS.includes(lead)) return { error: 'Некоректний час попередження' };
  // The house, for emergency outages DTEK reports per address. Optional: a saved group has none.
  const street = String(body.street || '').trim().slice(0, 100);
  const house = String(body.house || '').trim().slice(0, 30);
  const addr = street && house ? { street, house } : { street: null, house: null };
  return { endpoint: url.href, p256dh, auth, groups, lead, ...addr };
}

/* ---------- schedule ---------- */

const HOUR = { yes: ['on', 'on'], no: ['off', 'off'], first: ['off', 'on'], second: ['on', 'off'], maybe: ['maybe', 'maybe'], mfirst: ['maybe', 'on'], msecond: ['on', 'maybe'] };
const SLOT_MS = 30 * 60000;

/**
 * Outages in the published DTEK schedule (fact, not the weekly preset) for one group:
 * [{ start, end }] in ms. Day keys in the schedule are the Unix time of the day's start in Kyiv.
 */
export function outages(schedule, group, now = Date.now()) {
  const data = schedule?.fact?.data || {};
  const days = Object.keys(data).map(Number).filter((k) => k * 1000 > now - 2 * 86400000).sort((a, b) => a - b);
  const slots = []; // [ms, state]
  for (const k of days) {
    const hours = data[k]?.[`GPV${group}`];
    if (!hours) continue;
    for (let h = 1; h <= 24; h++) {
      const [a, b] = HOUR[hours[String(h)]] || [null, null];
      const t = k * 1000 + (h - 1) * 3600000;
      slots.push([t, a], [t + SLOT_MS, b]);
    }
  }
  const out = [];
  for (let i = 0; i < slots.length; i++) {
    const [t, s] = slots[i];
    const prev = slots[i - 1];
    // A new outage starts where the previous half hour was on or is missing (a gap between days).
    if (s !== 'off' || (prev && prev[1] === 'off' && prev[0] === t - SLOT_MS)) continue;
    let j = i;
    while (j + 1 < slots.length && slots[j + 1][1] === 'off' && slots[j + 1][0] === slots[j][0] + SLOT_MS) j++;
    out.push({ start: t, end: slots[j][0] + SLOT_MS, open: j === slots.length - 1 });
  }
  return out;
}

const KYIV_TIME = new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const KYIV_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' });
const hm = (ms) => KYIV_TIME.format(new Date(ms));

/** Text of the notification for an outage of `groups` (one event). */
export function message(ev, groups, now = Date.now()) {
  const mins = Math.max(1, Math.round((ev.start - now) / 60000));
  const endDay = KYIV_DAY.format(new Date(ev.end)) !== KYIV_DAY.format(new Date(ev.start)) && hm(ev.end) !== '00:00' ? 'завтра ' : '';
  const until = ev.open ? '' : ` до ${hm(ev.end) === '00:00' ? '24:00' : endDay + hm(ev.end)}`;
  return {
    title: `Через ${mins} хв вимкнуть світло`,
    body: `${groups.length > 1 ? 'Черги' : 'Черга'} ${groups.join(', ')}: за графіком ДТЕК без світла з ${hm(ev.start)}${until}.`,
    tag: `off-${ev.start}`,
    url: './',
  };
}

/**
 * Which subscriptions need a notification now. `subs`: [{ endpoint, groups, lead, sent: [keys] }].
 * Returns [{ endpoint, key, payload }]. An outage is announced once per subscription (key).
 */
export function due(schedule, subs, now = Date.now()) {
  const byGroup = new Map();
  for (const g of GROUPS) byGroup.set(g, outages(schedule, g, now).filter((e) => e.start > now));
  const out = [];
  for (const s of subs) {
    // The earliest coming outage among the person's groups that is within their lead time.
    let best = null;
    for (const g of s.groups) {
      for (const e of byGroup.get(g) || []) {
        if (e.start - now <= s.lead * 60000 && (!best || e.start < best.start)) best = e;
      }
    }
    if (!best) continue;
    const key = String(best.start);
    if ((s.sent || []).includes(key)) continue;
    const off = s.groups.filter((g) => (byGroup.get(g) || []).some((e) => e.start === best.start));
    out.push({ endpoint: s.endpoint, key, payload: message(best, off, now) });
  }
  return out;
}

/* ---------- emergency outages at an address ---------- */

export const isEmergency = (reason) => /аварі|екстрен/i.test(reason) && !/графік/i.test(reason);
// Live data is collected every 30 minutes. Older data (a missed run) says nothing about "now".
export const LIVE_FRESH_MS = 75 * 60000;

/** "street house" -> { id, reason, from, to } for emergency outages in live.json `outages`. */
export function emergencyIndex(live) {
  const map = new Map();
  for (const it of live?.items || []) {
    const reason = live.reasons?.[it.r] || '';
    if (!isEmergency(reason)) continue;
    for (const h of it.h) map.set(`${it.s} ${h}`, { id: it.from || 'x', reason, from: it.from, to: it.to });
  }
  return map;
}

const dayTime = (iso, now) => {
  const t = new Date(iso).getTime();
  return (KYIV_DAY.format(new Date(t)) === KYIV_DAY.format(new Date(now)) ? '' : KYIV_DAY.format(new Date(t)) > KYIV_DAY.format(new Date(now)) ? 'завтра ' : 'вчора ') + hm(t);
};

/**
 * Notifications about emergency outages at the subscribed house. `live`: live.json `outages`
 * ({ at, reasons, items, stale }). Three kinds, each once per outage (keys kept in `sent`):
 *  - em:<id>          DTEK shows an emergency outage at the house
 *  - et:<id>:<to>     DTEK changed when power should be back
 *  - ee:<id>          the outage is no longer shown (power should be back)
 * Returns [{ endpoint, keys, payload }].
 */
export function emergencyDue(live, subs, now = Date.now()) {
  if (!live?.at || live.stale || now - new Date(live.at).getTime() > LIVE_FRESH_MS) return [];
  const idx = emergencyIndex(live);
  const out = [];
  for (const s of subs) {
    if (!s.street || !s.house) continue;
    const sent = s.sent || [];
    const addr = `${s.street}, ${s.house}`;
    const o = idx.get(`${s.street} ${s.house}`);
    const tag = (id) => `em-${String(id).replace(/[^0-9]/g, '').slice(0, 14)}`;
    if (o && (!o.to || new Date(o.to).getTime() > now)) {
      const toKey = `et:${o.id}:${o.to || ''}`;
      if (!sent.includes(`em:${o.id}`)) {
        out.push({
          endpoint: s.endpoint, keys: [`em:${o.id}`, toKey],
          payload: {
            title: '⚠️ Аварійне вимкнення світла',
            body: `${addr}: ${o.reason.toLowerCase()}${o.from ? ` з ${dayTime(o.from, now)}` : ''}${o.to ? `, орієнтовно до ${dayTime(o.to, now)}` : ''}. Дані ДТЕК.`,
            tag: tag(o.id), url: './',
          },
        });
      } else if (o.to && !sent.includes(toKey)) {
        const prev = sent.find((k) => k.startsWith(`et:${o.id}:`))?.slice(`et:${o.id}:`.length);
        const later = !prev || new Date(o.to) > new Date(prev);
        out.push({
          endpoint: s.endpoint, keys: [toKey],
          payload: {
            title: later ? 'Аварійне вимкнення триватиме довше' : 'Світло можуть увімкнути раніше',
            body: `${addr}: ДТЕК тепер очікує світло до ${dayTime(o.to, now)}${prev ? ` (було до ${dayTime(prev, now)})` : ''}.`,
            tag: tag(o.id), url: './',
          },
        });
      }
      continue;
    }
    if (o) continue; // DTEK's expected end has passed but the outage is still listed: wait
    // Announced earlier (within a day) and now gone from DTEK's data.
    const started = sent.find((k) => k.startsWith('em:'));
    if (!started) continue;
    const id = started.slice(3);
    if (sent.includes(`ee:${id}`) || (id !== 'x' && now - new Date(id).getTime() > 36 * 3600000)) continue;
    out.push({
      endpoint: s.endpoint, keys: [`ee:${id}`],
      payload: {
        title: 'Аварійне вимкнення закінчилося',
        body: `${addr}: ДТЕК більше не показує вимкнення, світло мало повернутися.`,
        tag: tag(id), url: './',
      },
    });
  }
  return out;
}

/* ---------- VAPID and encryption ---------- */

/** New VAPID key pair: { publicKey (base64url, raw 65 bytes), privateJwk }. */
export async function newVapidKeys() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  return {
    publicKey: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)),
    privateJwk: await crypto.subtle.exportKey('jwk', kp.privateKey),
  };
}

/** `Authorization` header value for one push server (RFC 8292). */
export async function vapidAuth(endpoint, keys, subject, now = Date.now()) {
  const aud = new URL(endpoint).origin;
  const header = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })));
  const key = await crypto.subtle.importKey('jwk', keys.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${header}.${claims}`));
  return `vapid t=${header}.${claims}.${b64u(sig)}, k=${keys.publicKey}`;
}

async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, len * 8));
}

/** Encrypts `text` for one subscription (RFC 8291, aes128gcm). Returns the request body. */
export async function encrypt(text, p256dh, auth) {
  const uaPub = unb64u(p256dh);
  const secret = unb64u(auth);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const ua = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: ua }, as.privateKey, 256));
  const ikm = await hkdf(secret, shared, concat(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(enc.encode(text), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // record size 4096
  return concat(salt, rs, new Uint8Array([asPub.length]), asPub, data);
}

/**
 * Sends one notification. Returns { ok, gone } where gone means the subscription no longer exists
 * (the person turned notifications off or removed the app) and should be deleted.
 */
export async function send(sub, payload, keys, subject, ttl = 1800) {
  const body = await encrypt(JSON.stringify(payload), sub.p256dh, sub.auth);
  const r = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      authorization: await vapidAuth(sub.endpoint, keys, subject),
      'content-encoding': 'aes128gcm',
      'content-type': 'application/octet-stream',
      ttl: String(ttl),
      urgency: 'high',
      topic: String(payload.tag || 'svitlo').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32),
    },
    body,
  });
  return { ok: r.ok, status: r.status, gone: r.status === 404 || r.status === 410 };
}
