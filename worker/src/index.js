// Residents' "is there power now?" reports for the Boryspil map.
//
// GET  /reports  recent reports (last WINDOW_MIN minutes), per address and per outage group
// POST /report   { street, house, status: "on" | "off", device } from the site's button
//
// No personal data is kept: the visitor's IP and device id are stored only as salted hashes,
// the salt changes every day, and every report is deleted after KEEP_MIN minutes.
// The address must exist in the site's groups.json, so the group is taken from DTEK data, not from the visitor.
//
// Notifications before an outage (Web Push, see push.js):
// GET  /push/key          the public key browsers need to subscribe
// POST /push/subscribe    { subscription, groups, lead } saves or updates a subscription
// POST /push/unsubscribe  { endpoint }
// POST /push/test         { endpoint } sends a test notification right away
// Every 5 minutes the worker reads the schedule and sends what is due.
//
// Every 30 minutes (cron trigger in wrangler.toml) the worker also checks that the data workflows
// on GitHub ran recently and starts them if not: GitHub's own `schedule` events are often late or
// skipped. Needs the worker secret GH_TOKEN (fine-grained token, this repository, Actions: write);
// without it the check does nothing.
import { DurableObject } from 'cloudflare:workers';
import { kickWorkflows } from './kick.js';
import { cleanSubscription, due, emergencyDue, newVapidKeys, send } from './push.js';

const WINDOW_MIN = 120; // reports shown on the map
const KEEP_MIN = 180; // reports deleted after this
const RECENT_MIN = 45; // the site trusts only these for "power now" (field r)
const MAX_ACTIVE = 3; // addresses one device can have marks on at once (within WINDOW_MIN)
// Mobile networks put many people behind one IP, so the IP limit is looser: it only stops a script
// that clears its device id.
const MAX_ACTIVE_IP = 15;
const MIN_GAP_S = 15; // seconds between two reports from one IP or device
const PER_DAY = 20000; // all reports per day, keeps the free plan's write limit safe
const GROUPS_TTL = 6 * 3600 * 1000;
const CACHE_MS = 20 * 1000;
const MAX_SUBS = 30000; // push subscriptions, far above what one town needs
const PUSH_BATCH = 15; // notifications per run; the rest go in the next run a second later
const SCHEDULE_TTL = 4 * 60 * 1000;
const LIVE_MAX_AGE = 3 * 3600 * 1000;

const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
});

function cors(request, env) {
  const origin = request.headers.get('origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const ok = allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return ok ? {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'access-control-max-age': '86400',
    vary: 'origin',
  } : { vary: 'origin' };
}

export default {
  async scheduled(event, env, ctx) {
    if (event.cron === '*/5 * * * *') {
      const stub = env.REPORTS.get(env.REPORTS.idFromName('boryspil'));
      ctx.waitUntil(stub.pushTick().then((log) => console.log(log)).catch((e) => console.error(e)));
      return;
    }
    ctx.waitUntil(kickWorkflows(env).then((log) => console.log(log.join('; '))).catch((e) => console.error(e)));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const h = cors(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
    const stub = env.REPORTS.get(env.REPORTS.idFromName('boryspil'));
    try {
      if (url.pathname === '/reports' && request.method === 'GET') {
        return json(await stub.summary(), 200, { ...h, 'cache-control': 'public, max-age=20' });
      }
      if (url.pathname === '/report' && request.method === 'POST') {
        if (!h['access-control-allow-origin']) return json({ error: 'Недозволене джерело запиту' }, 403, h);
        let body;
        try { body = await request.json(); } catch (e) { return json({ error: 'Некоректний запит' }, 400, h); }
        const ip = request.headers.get('cf-connecting-ip') || '';
        const r = await stub.report(body, ip);
        return json(r.body, r.status, h);
      }
      if (url.pathname === '/push/key' && request.method === 'GET') {
        return json({ key: await stub.pushKey() }, 200, { ...h, 'cache-control': 'public, max-age=3600' });
      }
      if (url.pathname.startsWith('/push/') && request.method === 'POST') {
        if (!h['access-control-allow-origin']) return json({ error: 'Недозволене джерело запиту' }, 403, h);
        let body;
        try { body = await request.json(); } catch (e) { return json({ error: 'Некоректний запит' }, 400, h); }
        const op = url.pathname.slice(6);
        if (!['subscribe', 'unsubscribe', 'test'].includes(op)) return json({ error: 'Not found' }, 404, h);
        const r = await stub.push(op, body);
        return json(r.body, r.status, h);
      }
      if (url.pathname === '/') return json({ ok: true, service: 'svitlo-reports' }, 200, h);
      return json({ error: 'Not found' }, 404, h);
    } catch (e) {
      return json({ error: 'Помилка сервера' }, 500, h);
    }
  },
};

export class Reports extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS reports (
      ts INTEGER NOT NULL, street TEXT NOT NULL, house TEXT NOT NULL, groups TEXT NOT NULL,
      status TEXT NOT NULL, ip TEXT NOT NULL, dev TEXT NOT NULL)`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS reports_ts ON reports (ts)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS reports_addr ON reports (street, house)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)');
    // Push subscriptions: only the push address, its keys, the groups, the lead time and, for a saved
    // house, its street and number (for emergency outages). Nothing about the person.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS subs (
      endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, groups TEXT NOT NULL,
      lead INTEGER NOT NULL, created INTEGER NOT NULL, sent TEXT NOT NULL DEFAULT '[]', tested INTEGER NOT NULL DEFAULT 0)`);
    for (const col of ['street', 'house']) {
      try { this.sql.exec(`ALTER TABLE subs ADD COLUMN ${col} TEXT`); } catch (e) { /* already there */ }
    }
    this.sql.exec('CREATE TABLE IF NOT EXISTS push_queue (id INTEGER PRIMARY KEY, endpoint TEXT NOT NULL, payload TEXT NOT NULL)');
    this.schedule = null;
    this.scheduleAt = 0;
    this.outages = null;
    this.groups = null;
    this.groupsAt = 0;
    this.cache = null;
    this.cacheAt = 0;
  }

  kvGet(k) { const r = this.sql.exec('SELECT v FROM kv WHERE k = ?', k).toArray(); return r.length ? r[0].v : null; }
  kvSet(k, v) { this.sql.exec('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v); }

  /** Daily random salt, so hashes can't be linked across days or reversed by trying every IP. */
  salt() {
    const day = new Date().toISOString().slice(0, 10);
    let s = this.kvGet('salt');
    if (!s || !s.startsWith(`${day}:`)) {
      const b = crypto.getRandomValues(new Uint8Array(24));
      s = `${day}:${[...b].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
      this.kvSet('salt', s);
    }
    return s;
  }

  async hash(v) {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${this.salt()}|${v}`));
    return [...new Uint8Array(d)].slice(0, 12).map((x) => x.toString(16).padStart(2, '0')).join('');
  }

  async loadGroups() {
    if (this.groups && Date.now() - this.groupsAt < GROUPS_TTL) return this.groups;
    try {
      const r = await fetch(this.env.GROUPS_URL, { cf: { cacheTtl: 3600 } });
      if (r.ok) { this.groups = (await r.json()).streets || {}; this.groupsAt = Date.now(); }
    } catch (e) { /* keep the old copy */ }
    return this.groups;
  }

  async report(body, ip) {
    const street = String(body?.street || '').slice(0, 120);
    const house = String(body?.house || '').slice(0, 40);
    const status = body?.status;
    const device = String(body?.device || '').slice(0, 64);
    if (!street || !house || !['on', 'off'].includes(status) || device.length < 8) {
      return { status: 400, body: { error: 'Некоректний запит' } };
    }
    const streets = await this.loadGroups();
    if (!streets) return { status: 503, body: { error: 'Сервіс тимчасово недоступний, спробуйте пізніше' } };
    const g = streets[street]?.[house];
    if (!g) return { status: 400, body: { error: 'Такої адреси немає в даних ДТЕК' } };

    const now = Date.now();
    const ipH = await this.hash(`ip:${ip}`);
    const devH = await this.hash(`dev:${device}`);
    const dayKey = `count:${new Date(now).toISOString().slice(0, 10)}`;
    const day = Number(this.kvGet(dayKey) || 0);
    if (day >= PER_DAY) return { status: 429, body: { error: 'Забагато відміток сьогодні, спробуйте пізніше' } };
    // Marks this IP or device already has on the map. Changing the vote for the same address is always allowed.
    const active = (col, val) => this.sql.exec(`SELECT COUNT(DISTINCT street || '|' || house) AS n,
      MAX(CASE WHEN street = ? AND house = ? THEN 0 ELSE ts END) AS last
      FROM reports WHERE ts > ? AND ${col} = ? AND NOT (street = ? AND house = ?)`,
    street, house, now - WINDOW_MIN * 60000, val, street, house).one();
    const byDev = active('dev', devH), byIp = active('ip', ipH);
    const last = byDev.last || 0; // not by IP: neighbours on one mobile IP should not wait for each other
    if (last && now - last < MIN_GAP_S * 1000) return { status: 429, body: { error: 'Зачекайте кілька секунд' } };
    if (byDev.n >= MAX_ACTIVE || byIp.n >= MAX_ACTIVE_IP) {
      return { status: 429, body: { error: `Можна мати не більше ${MAX_ACTIVE} відміток одночасно. Нові можна буде поставити, коли старі зникнуть (за ${WINDOW_MIN / 60} год після відмітки).` } };
    }

    // One vote per address per device and per IP: a new one replaces the old.
    this.sql.exec('DELETE FROM reports WHERE street = ? AND house = ? AND (ip = ? OR dev = ?)', street, house, ipH, devH);
    this.sql.exec('INSERT INTO reports (ts, street, house, groups, status, ip, dev) VALUES (?, ?, ?, ?, ?, ?, ?)',
      now, street, house, String(g), status, ipH, devH);
    this.sql.exec("DELETE FROM kv WHERE k LIKE 'count:%' AND k != ?", dayKey);
    this.kvSet(dayKey, String(day + 1));
    this.cache = null;
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(now + 30 * 60 * 1000);
    const s = await this.summary();
    return { status: 200, body: { ok: true, address: s.addresses.find((a) => a.s === street && a.h === house) || null } };
  }

  async summary() {
    const now = Date.now();
    if (this.cache && now - this.cacheAt < CACHE_MS) return this.cache;
    const rows = this.sql.exec('SELECT ts, street, house, groups, status FROM reports WHERE ts > ? ORDER BY ts',
      now - WINDOW_MIN * 60000).toArray();
    const byAddr = new Map();
    const byGroup = {};
    for (const r of rows) {
      const k = `${r.street}|${r.house}`;
      const a = byAddr.get(k) || { s: r.street, h: r.house, g: r.groups.split(',').filter(Boolean), on: 0, off: 0, r: { on: 0, off: 0 } };
      a[r.status] += 1;
      if (r.ts > now - RECENT_MIN * 60000) a.r[r.status] += 1;
      a.last = new Date(r.ts).toISOString();
      a.lastStatus = r.status;
      byAddr.set(k, a);
      for (const g of a.g) {
        const x = byGroup[g] || (byGroup[g] = { on: 0, off: 0 });
        x[r.status] += 1;
        x.last = a.last;
        x.lastStatus = r.status;
      }
    }
    this.cache = { updated: new Date(now).toISOString(), windowMin: WINDOW_MIN, recentMin: RECENT_MIN, addresses: [...byAddr.values()], groups: byGroup };
    this.cacheAt = now;
    return this.cache;
  }

  async alarm() {
    this.sql.exec('DELETE FROM reports WHERE ts < ?', Date.now() - KEEP_MIN * 60000);
    this.cache = null;
    const queued = await this.drainPush();
    const left = this.sql.exec('SELECT COUNT(*) AS n FROM reports').one().n;
    if (queued) await this.ctx.storage.setAlarm(Date.now() + 1000);
    else if (left) await this.ctx.storage.setAlarm(Date.now() + 30 * 60 * 1000);
  }

  /* ---------- push notifications ---------- */

  /** VAPID keys, made once on first use and kept in this object's storage. */
  async vapid() {
    let v = this.kvGet('vapid');
    if (!v) {
      v = JSON.stringify(await newVapidKeys());
      this.kvSet('vapid', v);
    }
    return JSON.parse(v);
  }

  async pushKey() { return (await this.vapid()).publicKey; }

  async push(op, body) {
    if (op === 'unsubscribe') {
      this.sql.exec('DELETE FROM subs WHERE endpoint = ?', String(body?.endpoint || ''));
      return { status: 200, body: { ok: true } };
    }
    if (op === 'test') {
      const sub = this.sql.exec('SELECT * FROM subs WHERE endpoint = ?', String(body?.endpoint || '')).toArray()[0];
      if (!sub) return { status: 404, body: { error: 'Підписку не знайдено, увімкніть сповіщення ще раз' } };
      if (Date.now() - sub.tested < 30000) return { status: 429, body: { error: 'Зачекайте пів хвилини' } };
      this.sql.exec('UPDATE subs SET tested = ? WHERE endpoint = ?', Date.now(), sub.endpoint);
      const r = await send(sub, {
        title: 'Сповіщення працюють',
        body: `Попередимо за ${sub.lead} хв до вимкнення світла в черзі ${JSON.parse(sub.groups).join(', ')}${sub.street ? ' і повідомимо про аварійне вимкнення за адресою' : ''}.`,
        tag: 'test', url: './',
      }, await this.vapid(), this.env.PUSH_SUBJECT, 300);
      if (r.gone) this.sql.exec('DELETE FROM subs WHERE endpoint = ?', sub.endpoint);
      return r.ok ? { status: 200, body: { ok: true } } : { status: 502, body: { error: `Сервер сповіщень браузера відповів ${r.status}` } };
    }
    const c = cleanSubscription(body);
    if (c.error) return { status: 400, body: { error: c.error } };
    const exists = this.sql.exec('SELECT 1 FROM subs WHERE endpoint = ?', c.endpoint).toArray().length;
    if (!exists && this.sql.exec('SELECT COUNT(*) AS n FROM subs').one().n >= MAX_SUBS) {
      return { status: 503, body: { error: 'Забагато підписок, спробуйте пізніше' } };
    }
    this.sql.exec(`INSERT INTO subs (endpoint, p256dh, auth, groups, lead, created, street, house) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, groups = excluded.groups, lead = excluded.lead,
        street = excluded.street, house = excluded.house`,
    c.endpoint, c.p256dh, c.auth, JSON.stringify(c.groups), c.lead, Date.now(), c.street, c.house);
    return { status: 200, body: { ok: true } };
  }

  /** The newest DTEK schedule: the site's live data, or outage-data-ua when that is old. */
  async loadSchedule() {
    if (this.schedule && Date.now() - this.scheduleAt < SCHEDULE_TTL) return this.schedule;
    try {
      const r = await fetch(`${this.env.LIVE_URL}?t=${Math.floor(Date.now() / 60000)}`);
      if (r.ok) {
        const j = await r.json();
        this.outages = j.outages || null; // emergency outages by address; emergencyDue checks its age
        if (Date.now() - new Date(j.updated).getTime() < LIVE_MAX_AGE && j.schedule?.fact) {
          this.schedule = j.schedule; this.scheduleAt = Date.now();
          return this.schedule;
        }
      }
    } catch (e) { /* try the other source */ }
    try {
      const r = await fetch(this.env.SCHEDULE_URL);
      if (r.ok) { const j = await r.json(); if (j.fact) { this.schedule = j; this.scheduleAt = Date.now(); } }
    } catch (e) { /* keep the old copy */ }
    return this.schedule;
  }

  /** Every 5 minutes: queue the notifications that are due and send the first batch. */
  async pushTick(now = Date.now()) {
    const subs = this.sql.exec('SELECT endpoint, groups, lead, sent, street, house FROM subs').toArray()
      .map((s) => ({ ...s, groups: JSON.parse(s.groups), sent: JSON.parse(s.sent) }));
    if (!subs.length) return 'push: no subscriptions';
    const schedule = await this.loadSchedule();
    const planned = schedule ? due(schedule, subs, now).map((d) => ({ ...d, keys: [d.key] })) : [];
    const emergency = emergencyDue(this.outages, subs, now);
    const sentBy = new Map(subs.map((s) => [s.endpoint, s.sent]));
    for (const d of [...planned, ...emergency]) {
      this.sql.exec('INSERT INTO push_queue (endpoint, payload) VALUES (?, ?)', d.endpoint, JSON.stringify(d.payload));
      // Newest first; room for a few days of planned outages and the emergency ones among them.
      sentBy.set(d.endpoint, [...d.keys, ...sentBy.get(d.endpoint)].slice(0, 24));
      this.sql.exec('UPDATE subs SET sent = ? WHERE endpoint = ?', JSON.stringify(sentBy.get(d.endpoint)), d.endpoint);
    }
    const left = await this.drainPush();
    if (left) await this.ctx.storage.setAlarm(Date.now() + 1000);
    return `push: ${subs.length} subscriptions, ${planned.length} planned${schedule ? '' : ' (no schedule)'}, ${emergency.length} emergency, ${left} left in queue`;
  }

  /** Sends up to PUSH_BATCH queued notifications. Returns how many are still queued. */
  async drainPush() {
    const rows = this.sql.exec('SELECT q.id, q.payload, s.endpoint, s.p256dh, s.auth FROM push_queue q LEFT JOIN subs s ON s.endpoint = q.endpoint ORDER BY q.id LIMIT ?', PUSH_BATCH).toArray();
    if (!rows.length) return 0;
    const keys = await this.vapid();
    await Promise.all(rows.map(async (r) => {
      this.sql.exec('DELETE FROM push_queue WHERE id = ?', r.id);
      if (!r.endpoint) return; // unsubscribed meanwhile
      try {
        const res = await send(r, JSON.parse(r.payload), keys, this.env.PUSH_SUBJECT);
        if (res.gone) this.sql.exec('DELETE FROM subs WHERE endpoint = ?', r.endpoint);
      } catch (e) { /* one failed message must not stop the others */ }
    }));
    return this.sql.exec('SELECT COUNT(*) AS n FROM push_queue').one().n;
  }
}
