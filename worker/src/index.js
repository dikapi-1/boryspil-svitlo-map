// Residents' "is there power now?" reports for the Boryspil map.
//
// GET  /reports  recent reports (last WINDOW_MIN minutes), per address and per outage group
// POST /report   { street, house, status: "on" | "off", device } from the site's button
//
// No personal data is kept: the visitor's IP and device id are stored only as salted hashes,
// the salt changes every day, and every report is deleted after KEEP_MIN minutes.
// The address must exist in the site's groups.json, so the group is taken from DTEK data, not from the visitor.
//
// Every 30 minutes (cron trigger in wrangler.toml) the worker also checks that the data workflows
// on GitHub ran recently and starts them if not: GitHub's own `schedule` events are often late or
// skipped. Needs the worker secret GH_TOKEN (fine-grained token, this repository, Actions: write);
// without it the check does nothing.
import { DurableObject } from 'cloudflare:workers';
import { kickWorkflows } from './kick.js';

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
    const left = this.sql.exec('SELECT COUNT(*) AS n FROM reports').one().n;
    if (left) await this.ctx.storage.setAlarm(Date.now() + 30 * 60 * 1000);
  }
}
