var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// src/index.js
import { DurableObject } from "cloudflare:workers";
var WINDOW_MIN = 120;
var KEEP_MIN = 180;
var PER_HOUR = 10;
var MIN_GAP_S = 15;
var PER_DAY = 2e4;
var GROUPS_TTL = 6 * 3600 * 1e3;
var CACHE_MS = 20 * 1e3;
var json = /* @__PURE__ */ __name((data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", ...headers }
}), "json");
function cors(request, env) {
  const origin = request.headers.get("origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const ok = allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return ok ? {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    vary: "origin"
  } : { vary: "origin" };
}
__name(cors, "cors");
var src_default = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const h = cors(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
    const stub = env.REPORTS.get(env.REPORTS.idFromName("boryspil"));
    try {
      if (url.pathname === "/reports" && request.method === "GET") {
        return json(await stub.summary(), 200, { ...h, "cache-control": "public, max-age=20" });
      }
      if (url.pathname === "/report" && request.method === "POST") {
        if (!h["access-control-allow-origin"]) return json({ error: "\u041D\u0435\u0434\u043E\u0437\u0432\u043E\u043B\u0435\u043D\u0435 \u0434\u0436\u0435\u0440\u0435\u043B\u043E \u0437\u0430\u043F\u0438\u0442\u0443" }, 403, h);
        let body;
        try {
          body = await request.json();
        } catch (e) {
          return json({ error: "\u041D\u0435\u043A\u043E\u0440\u0435\u043A\u0442\u043D\u0438\u0439 \u0437\u0430\u043F\u0438\u0442" }, 400, h);
        }
        const ip = request.headers.get("cf-connecting-ip") || "";
        const r = await stub.report(body, ip);
        return json(r.body, r.status, h);
      }
      if (url.pathname === "/") return json({ ok: true, service: "svitlo-reports" }, 200, h);
      return json({ error: "Not found" }, 404, h);
    } catch (e) {
      return json({ error: "\u041F\u043E\u043C\u0438\u043B\u043A\u0430 \u0441\u0435\u0440\u0432\u0435\u0440\u0430" }, 500, h);
    }
  }
};
var Reports = class extends DurableObject {
  static {
    __name(this, "Reports");
  }
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS reports (
      ts INTEGER NOT NULL, street TEXT NOT NULL, house TEXT NOT NULL, groups TEXT NOT NULL,
      status TEXT NOT NULL, ip TEXT NOT NULL, dev TEXT NOT NULL)`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS reports_ts ON reports (ts)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS reports_addr ON reports (street, house)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)");
    this.groups = null;
    this.groupsAt = 0;
    this.cache = null;
    this.cacheAt = 0;
  }
  kvGet(k) {
    const r = this.sql.exec("SELECT v FROM kv WHERE k = ?", k).toArray();
    return r.length ? r[0].v : null;
  }
  kvSet(k, v) {
    this.sql.exec("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
  }
  /** Daily random salt, so hashes can't be linked across days or reversed by trying every IP. */
  salt() {
    const day = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
    let s = this.kvGet("salt");
    if (!s || !s.startsWith(`${day}:`)) {
      const b = crypto.getRandomValues(new Uint8Array(24));
      s = `${day}:${[...b].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
      this.kvSet("salt", s);
    }
    return s;
  }
  async hash(v) {
    const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${this.salt()}|${v}`));
    return [...new Uint8Array(d)].slice(0, 12).map((x) => x.toString(16).padStart(2, "0")).join("");
  }
  async loadGroups() {
    if (this.groups && Date.now() - this.groupsAt < GROUPS_TTL) return this.groups;
    try {
      const r = await fetch(this.env.GROUPS_URL, { cf: { cacheTtl: 3600 } });
      if (r.ok) {
        this.groups = (await r.json()).streets || {};
        this.groupsAt = Date.now();
      }
    } catch (e) {
    }
    return this.groups;
  }
  async report(body, ip) {
    const street = String(body?.street || "").slice(0, 120);
    const house = String(body?.house || "").slice(0, 40);
    const status = body?.status;
    const device = String(body?.device || "").slice(0, 64);
    if (!street || !house || !["on", "off"].includes(status) || device.length < 8) {
      return { status: 400, body: { error: "\u041D\u0435\u043A\u043E\u0440\u0435\u043A\u0442\u043D\u0438\u0439 \u0437\u0430\u043F\u0438\u0442" } };
    }
    const streets = await this.loadGroups();
    if (!streets) return { status: 503, body: { error: "\u0421\u0435\u0440\u0432\u0456\u0441 \u0442\u0438\u043C\u0447\u0430\u0441\u043E\u0432\u043E \u043D\u0435\u0434\u043E\u0441\u0442\u0443\u043F\u043D\u0438\u0439, \u0441\u043F\u0440\u043E\u0431\u0443\u0439\u0442\u0435 \u043F\u0456\u0437\u043D\u0456\u0448\u0435" } };
    const g = streets[street]?.[house];
    if (!g) return { status: 400, body: { error: "\u0422\u0430\u043A\u043E\u0457 \u0430\u0434\u0440\u0435\u0441\u0438 \u043D\u0435\u043C\u0430\u0454 \u0432 \u0434\u0430\u043D\u0438\u0445 \u0414\u0422\u0415\u041A" } };
    const now = Date.now();
    const ipH = await this.hash(`ip:${ip}`);
    const devH = await this.hash(`dev:${device}`);
    const dayKey = `count:${new Date(now).toISOString().slice(0, 10)}`;
    const day = Number(this.kvGet(dayKey) || 0);
    if (day >= PER_DAY) return { status: 429, body: { error: "\u0417\u0430\u0431\u0430\u0433\u0430\u0442\u043E \u0432\u0456\u0434\u043C\u0456\u0442\u043E\u043A \u0441\u044C\u043E\u0433\u043E\u0434\u043D\u0456, \u0441\u043F\u0440\u043E\u0431\u0443\u0439\u0442\u0435 \u043F\u0456\u0437\u043D\u0456\u0448\u0435" } };
    const mine = this.sql.exec(`SELECT COUNT(*) AS n, MAX(CASE WHEN street = ? AND house = ? THEN 0 ELSE ts END) AS last
      FROM reports WHERE ts > ? AND (ip = ? OR dev = ?)`, street, house, now - 36e5, ipH, devH).one();
    if (mine.last && now - mine.last < MIN_GAP_S * 1e3) return { status: 429, body: { error: "\u0417\u0430\u0447\u0435\u043A\u0430\u0439\u0442\u0435 \u043A\u0456\u043B\u044C\u043A\u0430 \u0441\u0435\u043A\u0443\u043D\u0434" } };
    if (mine.n >= PER_HOUR) return { status: 429, body: { error: "\u0417\u0430\u0431\u0430\u0433\u0430\u0442\u043E \u0432\u0456\u0434\u043C\u0456\u0442\u043E\u043A \u0437\u0430 \u0433\u043E\u0434\u0438\u043D\u0443 \u0437 \u0446\u044C\u043E\u0433\u043E \u043F\u0440\u0438\u0441\u0442\u0440\u043E\u044E" } };
    this.sql.exec("DELETE FROM reports WHERE street = ? AND house = ? AND (ip = ? OR dev = ?)", street, house, ipH, devH);
    this.sql.exec(
      "INSERT INTO reports (ts, street, house, groups, status, ip, dev) VALUES (?, ?, ?, ?, ?, ?, ?)",
      now,
      street,
      house,
      String(g),
      status,
      ipH,
      devH
    );
    this.sql.exec("DELETE FROM kv WHERE k LIKE 'count:%' AND k != ?", dayKey);
    this.kvSet(dayKey, String(day + 1));
    this.cache = null;
    if (!await this.ctx.storage.getAlarm()) await this.ctx.storage.setAlarm(now + 30 * 60 * 1e3);
    const s = await this.summary();
    return { status: 200, body: { ok: true, address: s.addresses.find((a) => a.s === street && a.h === house) || null } };
  }
  async summary() {
    const now = Date.now();
    if (this.cache && now - this.cacheAt < CACHE_MS) return this.cache;
    const rows = this.sql.exec(
      "SELECT ts, street, house, groups, status FROM reports WHERE ts > ? ORDER BY ts",
      now - WINDOW_MIN * 6e4
    ).toArray();
    const byAddr = /* @__PURE__ */ new Map();
    const byGroup = {};
    for (const r of rows) {
      const k = `${r.street}|${r.house}`;
      const a = byAddr.get(k) || { s: r.street, h: r.house, g: r.groups.split(",").filter(Boolean), on: 0, off: 0 };
      a[r.status] += 1;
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
    this.cache = { updated: new Date(now).toISOString(), windowMin: WINDOW_MIN, addresses: [...byAddr.values()], groups: byGroup };
    this.cacheAt = now;
    return this.cache;
  }
  async alarm() {
    this.sql.exec("DELETE FROM reports WHERE ts < ?", Date.now() - KEEP_MIN * 6e4);
    this.cache = null;
    const left = this.sql.exec("SELECT COUNT(*) AS n FROM reports").one().n;
    if (left) await this.ctx.storage.setAlarm(Date.now() + 30 * 60 * 1e3);
  }
};

// ../../../../tmp/wr/node_modules/wrangler/templates/middleware/middleware-ensure-req-body-drained.ts
var drainBody = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } finally {
    try {
      if (request.body !== null && !request.bodyUsed) {
        const reader = request.body.getReader();
        while (!(await reader.read()).done) {
        }
      }
    } catch (e) {
      console.error("Failed to drain the unused request body.", e);
    }
  }
}, "drainBody");
var middleware_ensure_req_body_drained_default = drainBody;

// ../../../../tmp/wr/node_modules/wrangler/templates/middleware/middleware-miniflare3-json-error.ts
function reduceError(e) {
  return {
    name: e?.name,
    message: e?.message ?? String(e),
    stack: e?.stack,
    cause: e?.cause === void 0 ? void 0 : reduceError(e.cause)
  };
}
__name(reduceError, "reduceError");
var jsonError = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } catch (e) {
    const error = reduceError(e);
    const body = JSON.stringify(error);
    const headers = {
      "Content-Type": "application/json",
      "MF-Experimental-Error-Stack": "true"
    };
    const encoded = encodeURIComponent(body);
    if (encoded.length <= 8192) {
      headers["MF-Experimental-Error-Stack-Payload"] = encoded;
    }
    return new Response(body, { status: 500, headers });
  }
}, "jsonError");
var middleware_miniflare3_json_error_default = jsonError;

// .wrangler/tmp/bundle-BaBhHL/middleware-insertion-facade.js
var __INTERNAL_WRANGLER_MIDDLEWARE__ = [
  middleware_ensure_req_body_drained_default,
  middleware_miniflare3_json_error_default
];
var middleware_insertion_facade_default = src_default;

// ../../../../tmp/wr/node_modules/wrangler/templates/middleware/common.ts
var __facade_middleware__ = [];
function __facade_register__(...args) {
  __facade_middleware__.push(...args.flat());
}
__name(__facade_register__, "__facade_register__");
function __facade_invokeChain__(request, env, ctx, dispatch, middlewareChain) {
  const [head, ...tail] = middlewareChain;
  const middlewareCtx = {
    dispatch,
    next(newRequest, newEnv) {
      return __facade_invokeChain__(newRequest, newEnv, ctx, dispatch, tail);
    }
  };
  return head(request, env, ctx, middlewareCtx);
}
__name(__facade_invokeChain__, "__facade_invokeChain__");
function __facade_invoke__(request, env, ctx, dispatch, finalMiddleware) {
  return __facade_invokeChain__(request, env, ctx, dispatch, [
    ...__facade_middleware__,
    finalMiddleware
  ]);
}
__name(__facade_invoke__, "__facade_invoke__");

// .wrangler/tmp/bundle-BaBhHL/middleware-loader.entry.ts
var __Facade_ScheduledController__ = class ___Facade_ScheduledController__ {
  constructor(scheduledTime, cron, noRetry) {
    this.scheduledTime = scheduledTime;
    this.cron = cron;
    this.#noRetry = noRetry;
  }
  scheduledTime;
  cron;
  static {
    __name(this, "__Facade_ScheduledController__");
  }
  #noRetry;
  noRetry() {
    if (!(this instanceof ___Facade_ScheduledController__)) {
      throw new TypeError("Illegal invocation");
    }
    this.#noRetry();
  }
};
function wrapExportedHandler(worker) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return worker;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  const fetchDispatcher = /* @__PURE__ */ __name(function(request, env, ctx) {
    if (worker.fetch === void 0) {
      throw new Error("Handler does not export a fetch() function.");
    }
    return worker.fetch(request, env, ctx);
  }, "fetchDispatcher");
  return {
    ...worker,
    fetch(request, env, ctx) {
      const dispatcher = /* @__PURE__ */ __name(function(type, init) {
        if (type === "scheduled" && worker.scheduled !== void 0) {
          const controller = new __Facade_ScheduledController__(
            Date.now(),
            init.cron ?? "",
            () => {
            }
          );
          return worker.scheduled(controller, env, ctx);
        }
      }, "dispatcher");
      return __facade_invoke__(request, env, ctx, dispatcher, fetchDispatcher);
    }
  };
}
__name(wrapExportedHandler, "wrapExportedHandler");
function wrapWorkerEntrypoint(klass) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return klass;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  return class extends klass {
    #fetchDispatcher = /* @__PURE__ */ __name((request, env, ctx) => {
      this.env = env;
      this.ctx = ctx;
      if (super.fetch === void 0) {
        throw new Error("Entrypoint class does not define a fetch() function.");
      }
      return super.fetch(request);
    }, "#fetchDispatcher");
    #dispatcher = /* @__PURE__ */ __name((type, init) => {
      if (type === "scheduled" && super.scheduled !== void 0) {
        const controller = new __Facade_ScheduledController__(
          Date.now(),
          init.cron ?? "",
          () => {
          }
        );
        return super.scheduled(controller);
      }
    }, "#dispatcher");
    fetch(request) {
      return __facade_invoke__(
        request,
        this.env,
        this.ctx,
        this.#dispatcher,
        this.#fetchDispatcher
      );
    }
  };
}
__name(wrapWorkerEntrypoint, "wrapWorkerEntrypoint");
var WRAPPED_ENTRY;
if (typeof middleware_insertion_facade_default === "object") {
  WRAPPED_ENTRY = wrapExportedHandler(middleware_insertion_facade_default);
} else if (typeof middleware_insertion_facade_default === "function") {
  WRAPPED_ENTRY = wrapWorkerEntrypoint(middleware_insertion_facade_default);
}
var middleware_loader_entry_default = WRAPPED_ENTRY;
export {
  Reports,
  __INTERNAL_WRANGLER_MIDDLEWARE__,
  middleware_loader_entry_default as default
};
//# sourceMappingURL=index.js.map
