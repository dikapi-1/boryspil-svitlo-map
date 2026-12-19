/* Світло Бориспіль: map of outage groups per building. */
'use strict';

// Live data collected every ~30 minutes (schedule from the newest source, outages by address,
// Telegram posts, schedule changes): see collector/collect-live.mjs. Kept on a separate branch.
const LIVE_URL = 'https://raw.githubusercontent.com/dikapi-1/boryspil-svitlo-map/live-data/live.json';
// Fallbacks when live data is unavailable or old.
const SCHEDULE_URLS = [
  'https://raw.githubusercontent.com/Baskerville42/outage-data-ua/main/data/kyiv-region.json',
  'data/schedule.json',
];
const LIVE_MAX_AGE = 3 * 3600 * 1000;
const GROUPS = ['1.1', '1.2', '2.1', '2.2', '3.1', '3.2', '4.1', '4.2', '5.1', '5.2', '6.1', '6.2'];
// Six hue families (one per main group), .1 deeper and .2 lighter, softened so the map stays calm.
const GROUP_COLORS = {
  '1.1': '#d0505f', '1.2': '#eda3ac',
  '2.1': '#e07b39', '2.2': '#f2b98a',
  '3.1': '#c9a42c', '3.2': '#ead584',
  '4.1': '#3f9a62', '4.2': '#9fd3b0',
  '5.1': '#3c78c9', '5.2': '#a4c4ec',
  '6.1': '#8758b8', '6.2': '#cbb3e6',
};
// Half-hour slot states. DTEK gives one value per hour; first/second mean only that half is off.
const SLOT = {
  on: { label: 'Світло є', color: '#43a86a', bar: '#bfe3c8', rank: 0 },
  maybe: { label: 'Можливе відключення', color: '#e6b530', bar: '#f2cf5b', rank: 1 },
  off: { label: 'Світла немає', color: '#d9534f', bar: '#d64545', rank: 2 },
};
const NO_DATA = { label: 'Немає графіка', color: '#9e9e9e', bar: '#d8d8dc', rank: -1 };
// An outage the DTEK address form reports right now (emergency repairs etc.), beyond the schedule.
const EMERGENCY = { label: 'Аварійне відключення за адресою (дані ДТЕК)', color: '#7a1f6b', bar: '#7a1f6b', rank: 3 };
const HOUR_TO_SLOTS = {
  yes: ['on', 'on'], no: ['off', 'off'], first: ['off', 'on'], second: ['on', 'off'],
  maybe: ['maybe', 'maybe'], mfirst: ['maybe', 'on'], msecond: ['on', 'maybe'],
};
const MY_KEY = 'svitlo.my';
const MOBILE = window.matchMedia('(max-width: 760px)');

const state = {
  mode: 'groups', solo: null, schedule: null, groupsData: null, meta: null, layer: null, live: null, outages: new Map(),
  sel: null, selMarker: null, meMarker: null, my: loadMy(),
};

// The map is MapLibre GL: buildings, streets and zones are drawn on the GPU together with the
// basemap, which keeps zooming smooth on phones and allows tilting the map for 3D buildings.
const THEME_KEY = 'svitlo.theme';
const theme = { pref: (() => { try { return localStorage.getItem(THEME_KEY) || 'auto'; } catch (e) { return 'auto'; } })() };
const DARK_MQ = window.matchMedia('(prefers-color-scheme: dark)');
const isDark = () => (theme.pref === 'auto' ? DARK_MQ.matches : theme.pref === 'dark');
document.documentElement.dataset.theme = isDark() ? 'dark' : 'light';

const BLANK_STYLE = { version: 8, glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf', sources: {}, layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#f2f3f0' } }] };
const map = new maplibregl.Map({
  container: 'map', style: BLANK_STYLE, center: [30.955, 50.352], zoom: 14, minZoom: 10, maxZoom: 19.5,
  maxPitch: 60, dragRotate: false, pitchWithRotate: false, attributionControl: false,
  pixelRatio: Math.min(window.devicePixelRatio || 1, 2), fadeDuration: 0,
});
map.touchZoomRotate.disableRotation();
map.keyboard.disableRotation();
map.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: '<a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> © <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a>, дані © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>' }), 'bottom-right');
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
const mapReady = new Promise((resolve) => map.once('load', resolve));
const baseStyles = {};

/** Positron basemap from OpenFreeMap (free, no key), with Ukrainian names; a dark version is derived from it. */
async function baseStyle(dark) {
  const k = dark ? 'dark' : 'light';
  if (baseStyles[k]) return baseStyles[k];
  let style;
  try {
    style = await (await fetch('https://tiles.openfreemap.org/styles/positron')).json();
    const uk = ['coalesce', ['get', 'name:uk'], ['get', 'name']];
    for (const l of style.layers) if (l.type === 'symbol' && /"name/.test(JSON.stringify(l.layout?.['text-field'] || ''))) l.layout['text-field'] = uk;
  } catch (e) {
    style = JSON.parse(JSON.stringify(BLANK_STYLE)); // offline or blocked: the data still shows
  }
  if (dark) style = darkStyle(style);
  baseStyles[k] = style;
  return style;
}

/* Dark theme: every colour of the light basemap with its lightness turned over, hue kept. */
function parseColor(c) {
  let m = /^#([0-9a-f]{3,8})$/i.exec(c);
  if (m) {
    let h = m[1];
    if (h.length <= 4) h = h.split('').map((x) => x + x).join('');
    const n = (i) => parseInt(h.slice(i, i + 2), 16);
    return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1];
  }
  m = /^rgba?\(([^)]+)\)$/i.exec(c);
  if (m) { const p = m[1].split(',').map((x) => parseFloat(x)); return [p[0], p[1], p[2], p[3] ?? 1]; }
  m = /^hsla?\(([^)]+)\)$/i.exec(c);
  if (m) {
    const [h, sat, l, a = 1] = m[1].split(',').map((x) => parseFloat(x));
    const S = sat / 100, Lh = l / 100, k = (n) => (n + h / 30) % 12, A = S * Math.min(Lh, 1 - Lh);
    const f = (n) => Lh - A * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
    return [f(0) * 255, f(8) * 255, f(4) * 255, a];
  }
  return null;
}
function invertColor(c) {
  const p = parseColor(c);
  if (!p) return c;
  const [r, g, b] = p.map((v, i) => (i < 3 ? v / 255 : v));
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
  // Light greys become dark blue-greys; text stays readable.
  const nl = Math.min(0.92, Math.max(0.08, 1.02 - l * 0.92));
  const sc = l === 0 || l === 1 ? 0 : (max - min) / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (max !== min) h = max === r ? ((g - b) / (max - min)) % 6 : max === g ? (b - r) / (max - min) + 2 : (r - g) / (max - min) + 4;
  const hue = sc < 0.08 ? 220 : Math.round(h * 60 + 360) % 360;
  const sat = sc < 0.08 ? 12 : Math.round(sc * 60);
  return `hsla(${hue}, ${sat}%, ${Math.round(nl * 100)}%, ${p[3]})`;
}
function darkStyle(style) {
  const walk = (v) => (typeof v === 'string' ? (parseColor(v) ? invertColor(v) : v) : Array.isArray(v) ? v.map(walk) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v);
  const out = JSON.parse(JSON.stringify(style));
  for (const l of out.layers) if (l.paint) l.paint = walk(l.paint);
  return out;
}

const $ = (id) => document.getElementById(id);

/* ---------- time & schedule ---------- */

// Creating an Intl formatter is slow, and the map asks for the time for every building when it
// repaints, so the formatters are made once and today's slots are cached for the current minute.
const KYIV_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
});
const KYIV_DAY_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' });

function kyivParts(date = new Date()) {
  const parts = KYIV_FMT.formatToParts(date);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  const wd = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[p.weekday];
  return { hour: Number(p.hour), minute: Number(p.minute), weekday: wd, date: `${p.year}-${p.month}-${p.day}` };
}
// Results that only change once a minute (or when a new schedule arrives).
const minuteCache = { minute: -1, schedule: null, now: null, slots: new Map(), keys: new Map() };
function cached() {
  const m = Math.floor(Date.now() / 60000);
  if (m !== minuteCache.minute || state.schedule !== minuteCache.schedule) {
    minuteCache.minute = m; minuteCache.schedule = state.schedule;
    minuteCache.now = kyivParts(); minuteCache.slots.clear(); minuteCache.keys.clear();
  }
  return minuteCache;
}
const kyivNow = () => cached().now;
const nowSlot = () => { const n = kyivNow(); return n.hour * 2 + (n.minute >= 30 ? 1 : 0); };
const nowMinutes = () => { const n = kyivNow(); return n.hour * 60 + n.minute; };

/** Kyiv calendar date (YYYY-MM-DD) that is `offset` days from today. */
function kyivDate(offset) {
  const c = cached();
  const k = `date${offset}`;
  if (!c.keys.has(k)) c.keys.set(k, KYIV_DAY_FMT.format(new Date(Date.now() + offset * 86400000)));
  return c.keys.get(k);
}

function factKeyFor(date) {
  const keys = Object.keys(state.schedule?.fact?.data || {});
  return keys.find((k) => KYIV_DAY_FMT.format(new Date(Number(k) * 1000)) === date);
}

/** 48 half-hour slots for a group on today (0) or tomorrow (1): the actual schedule if published, else the weekly preset. */
function daySlots(group, offset = 0) {
  const s = state.schedule;
  if (!s) return null;
  const c = cached(), ck = `${group}|${offset}`;
  if (!c.slots.has(ck)) c.slots.set(ck, computeDaySlots(s, group, offset));
  return c.slots.get(ck);
}

function computeDaySlots(s, group, offset) {
  const gk = `GPV${group}`;
  const fk = factKeyFor(kyivDate(offset));
  let hours = fk && s.fact.data[fk]?.[gk];
  let kind = 'fact';
  if (!hours) {
    const wd = ((kyivNow().weekday - 1 + offset) % 7) + 1;
    hours = s.preset?.data?.[gk]?.[String(wd)];
    kind = 'preset';
  }
  if (!hours) return null;
  const slots = [];
  for (let h = 1; h <= 24; h++) slots.push(...(HOUR_TO_SLOTS[hours[String(h)]] || [null, null]));
  return { slots, kind };
}

function slotState(group) {
  const d = daySlots(group, 0);
  const v = d?.slots[nowSlot()];
  return v ? SLOT[v] : NO_DATA;
}

function worstNow(groups) {
  let worst = NO_DATA;
  for (const g of groups) { const st = slotState(g); if (st.rank > worst.rank) worst = st; }
  return worst;
}

const hhmm = (slot) => `${String(Math.floor(slot / 2) % 24).padStart(2, '0')}:${slot % 2 ? '30' : '00'}`;

function inText(mins) {
  if (mins < 1) return 'менше ніж за хвилину';
  const h = Math.floor(mins / 60), m = mins % 60;
  if (!h) return `через ${m} хв`;
  return `через ${h} год${m ? ` ${m} хв` : ''}`;
}

/** Current status of a group and when it next changes, looking through today and tomorrow. */
function groupStatus(group) {
  const today = daySlots(group, 0);
  if (!today) return { st: NO_DATA, key: 'none', main: 'Графіка немає', sub: 'Для цієї черги ДТЕК не публікує графік.' };
  const tomorrow = daySlots(group, 1);
  const all = today.slots.concat(tomorrow ? tomorrow.slots : []);
  const i = nowSlot();
  const cur = all[i];
  if (!cur) return { st: NO_DATA, key: 'none', main: 'Немає даних на цю годину', sub: '' };
  let j = i + 1;
  while (j < all.length && all[j] === cur) j++;
  const horizon = tomorrow ? 'до кінця завтра' : 'до кінця дня';
  const when = (slot) => {
    const day = slot >= 48 ? (slot === 48 ? '' : 'завтра ') : '';
    const t = slot === 48 ? 'опівночі' : `${day}о ${hhmm(slot)}`;
    return `<b>${t}</b>, ${inText(slot * 30 - nowMinutes())}`;
  };
  const next = j < all.length ? all[j] : null;
  let sub;
  if (cur === 'off') {
    sub = next ? `Увімкнуть ${when(j)}` : `Відключення триває ${horizon}`;
    if (next === 'maybe') sub = `Відключення до ${when(j)}, далі можливе`;
  } else if (cur === 'maybe') {
    sub = next ? `Можливе відключення до ${when(j)}` : `Можливе відключення ${horizon}`;
  } else {
    sub = next === 'off' ? `Вимкнуть ${when(j)}`
      : next === 'maybe' ? `Можливе відключення ${when(j)}`
        : `Відключень за графіком ${horizon} немає`;
  }
  const main = cur === 'off' ? 'Світла немає за графіком' : SLOT[cur].label;
  return { st: SLOT[cur], key: cur, main, sub, preset: today.kind === 'preset', next, at: next ? j : null };
}

/** "08:00–12:00, 18:30–20:00" for the off (or maybe) periods of a day. */
function periods(slots, want) {
  const out = [];
  for (let i = 0; i < 48; i++) {
    if (slots[i] !== want || slots[i - 1] === want) continue;
    let j = i; while (j < 48 && slots[j] === want) j++;
    out.push(`${hhmm(i)}–${j === 48 ? '24:00' : hhmm(j)}`);
  }
  return out;
}

/* ---------- live data: outages by address, Telegram, schedule changes ---------- */

const isEmergency = (reason) => /аварі|екстрен/i.test(reason) && !/графік/i.test(reason);

/** Address -> outage the DTEK address form reported at the last collection. Key: "street house". */
function indexOutages() {
  const map = new Map();
  const o = state.live?.outages;
  for (const it of o?.items || []) {
    const reason = o.reasons[it.r] || 'Відключення';
    for (const h of it.h) map.set(`${it.s} ${h}`, { reason, from: it.from, to: it.to, at: o.at });
  }
  state.outages = map;
}

const outageActive = (o) => o && (!o.from || new Date(o.from) <= Date.now()) && (!o.to || new Date(o.to) > Date.now());

function outageAt(street, house) {
  const o = state.outages.get(`${street} ${house}`);
  if (!o) return null;
  if (o.to && new Date(o.to) <= Date.now()) return null; // already over by DTEK's estimate
  return o;
}

/** An active outage at any address of a map feature (building or street segment). */
function featureOutage(f) {
  if (!state.outages.size) return null;
  const p = f.properties;
  const keys = p.q === 'street'
    ? streetHouses(f).filter((x) => !x.house.startsWith(':')).map((x) => `${p.a} ${x.house}`)
    : String(p.a).split('; ');
  for (const k of keys) { const o = state.outages.get(k); if (outageActive(o)) return o; }
  return null;
}

const clock = (iso) => new Date(iso).toLocaleTimeString('uk-UA', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit' });
function dayWord(iso) {
  const d = kyivParts(new Date(iso)).date;
  return d === kyivDate(0) ? '' : d === kyivDate(1) ? 'завтра ' : d === kyivDate(-1) ? 'вчора ' : `${d.slice(8, 10)}.${d.slice(5, 7)} `;
}
const when = (iso) => `${dayWord(iso)}${clock(iso)}`;
function ago(iso) {
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  if (m < 1) return 'щойно';
  if (m < 60) return `${m} хв тому`;
  if (m < 24 * 60) return `${Math.floor(m / 60)} год тому`;
  return when(iso);
}

const clip = (t, n) => (t.length > n ? `${t.slice(0, n).replace(/\s+\S*$/, '')}…` : t);
const POST_KIND = { emergency: 'Аварія', change: 'Зміни', forecast: 'Графік', info: 'Новина' };

/** Changes, cross-checks and Telegram mentions for the groups of the selected place. */
function liveNotes(groups) {
  const L = state.live;
  if (!L) return '';
  const today = kyivDate(0), tomorrow = kyivDate(1);
  const dayName = (d) => (d === today ? 'сьогодні' : 'завтра');
  const out = [];
  for (const c of L.changes || []) {
    if (!groups.includes(c.group) || (c.date !== today && c.date !== tomorrow)) continue;
    out.push(`<div class="live-note change"><b>Графік черги ${c.group} на ${dayName(c.date)} змінено о ${clock(c.at)}.</b> Тепер без світла: ${c.after}. <span class="meta">Було: ${c.before}.</span></div>`);
  }
  const more = [];
  for (const ch of L.checks || []) {
    if (ch.date !== today && ch.date !== tomorrow) continue;
    for (const g of ch.groups) {
      if (!groups.includes(g.group)) continue;
      more.push(`<div class="live-note check">Черга ${g.group}, ${dayName(ch.date)}: у <a href="${escapeHtml(ch.url)}" target="_blank" rel="noopener">${escapeHtml(ch.source)}</a>${ch.asOf ? ` (станом на ${ch.asOf})` : ''} інший графік: без світла ${g.theirs}. У ДТЕК: ${g.dtek}.</div>`);
    }
  }
  const since = Date.now() - 6 * 3600000;
  const posts = (L.posts || []).filter((p) => new Date(p.date) > since && p.kind !== 'forecast' && p.groups.some((g) => groups.includes(g))).slice(0, 3);
  for (const p of posts) {
    more.push(`<div class="live-note post ${p.kind}"><span class="meta">${escapeHtml(p.source)} · ${ago(p.date)}</span> ${escapeHtml(clip(p.text, 220))} <a href="${escapeHtml(p.url)}" target="_blank" rel="noopener">у Telegram</a></div>`);
  }
  if (more.length) {
    out.push(`<details class="fold" data-sec="news"${isOpen('news')}><summary>💬 Пишуть про ${groups.length > 1 ? 'ці черги' : `чергу ${groups[0]}`} <span>${more.length}</span></summary>${more.join('')}</details>`);
  }
  return out.join('');
}

// Posts the visitor expanded stay expanded when the news block is redrawn every minute.
const expandedPosts = new Set();

function newsPost(p) {
  const photo = p.photo ? ' <span class="photo-tag">фото</span>' : '';
  const text = p.text.replace(/\n{2,}/g, '\n');
  const long = text.split('\n').length > 5 || text.length > 260;
  const open = expandedPosts.has(p.url);
  return `<div class="post ${p.kind}" data-url="${escapeHtml(p.url)}">
    <div class="meta"><span class="tag">${POST_KIND[p.kind] || 'Новина'}</span>${escapeHtml(p.source)} · ${ago(p.date)}${p.edited ? ' · змінено' : ''}</div>
    <div class="text${long ? (open ? ' full' : ' clamp') : ''}">${escapeHtml(clip(text, 600)) || '<i>Без тексту</i>'}${photo}</div>
    ${long ? `<button type="button" class="more">${open ? 'Згорнути' : 'Показати повністю'}</button>` : ''}<a href="${escapeHtml(p.url)}" target="_blank" rel="noopener">Відкрити в Telegram</a></div>`;
}

const houseWord = (n) => (n % 10 === 1 && n % 100 !== 11 ? 'будинок' : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? 'будинки' : 'будинків');
const streetWord = (n) => (n % 10 === 1 && n % 100 !== 11 ? 'вулиці' : 'вулицях');

/** "Що відбувається": outages by address, schedule changes, Telegram posts. */
function renderNews() {
  const el = $('news');
  const L = state.live;
  if (!el) return;
  if (!L) {
    // Live data exists but is too old to trust: say so instead of silently showing nothing.
    el.innerHTML = state.liveStale
      ? `<div class="stale">Оперативні дані (аварійні відключення, Telegram) востаннє зібрано ${ago(state.liveStale)}, тому зараз не показуються. Графік черг показано з резервного джерела.</div>`
      : '';
    el.hidden = !state.liveStale;
    return;
  }
  const wasOpen = !!el.querySelector('details.posts[open]');
  const parts = [];

  // Outages reported by DTEK for addresses right now.
  const streets = new Map();
  let houses = 0, emergencyHouses = 0;
  for (const it of L.outages?.items || []) {
    const reason = L.outages.reasons[it.r] || '';
    const o = { from: it.from, to: it.to };
    if (!outageActive(o)) continue;
    houses += it.h.length;
    if (!isEmergency(reason)) continue;
    emergencyHouses += it.h.length;
    const s = streets.get(it.s) || { n: 0, to: null };
    s.n += it.h.length;
    if (it.to && (!s.to || it.to > s.to)) s.to = it.to;
    streets.set(it.s, s);
  }
  if (L.outages) {
    const list = [...streets.entries()].sort((a, b) => b[1].n - a[1].n);
    const li = ([s, v]) => `<li><button type="button" data-street="${escapeHtml(s)}">${escapeHtml(s)}</button> <span>${v.n} буд.${v.to ? `, до ~${when(v.to)}` : ''}</span></li>`;
    const rest = list.slice(5);
    parts.push(emergencyHouses
      ? `<div class="emerg"><b>⚠ Аварійні відключення: ${emergencyHouses} ${houseWord(emergencyHouses)} на ${list.length} ${streetWord(list.length)}</b>
        <div class="small">На карті в режимі «Світло зараз» вони фіолетові. Найбільше:</div>
        <ul>${list.slice(0, 5).map(li).join('')}</ul>
        ${rest.length ? `<details><summary>Усі вулиці (ще ${rest.length})</summary><ul>${rest.map(li).join('')}</ul></details>` : ''}
        <div class="small">Дані сайту ДТЕК на ${clock(L.outages.at)}${L.outages.stale ? ' (останній успішний збір)' : ''}.</div></div>`
      : `<div class="small">ДТЕК не повідомляє про аварійні відключення в Борисполі (перевірено о ${clock(L.outages.at)}).</div>`);
  }

  // Schedule changes.
  const today = kyivDate(0), tomorrow = kyivDate(1);
  const changes = (L.changes || []).filter((c) => c.date === today || c.date === tomorrow);
  if (changes.length) {
    const byTime = new Map();
    for (const c of changes) {
      const k = `${c.at}|${c.date}`;
      if (!byTime.has(k)) byTime.set(k, { at: c.at, date: c.date, groups: [] });
      byTime.get(k).groups.push(c.group);
    }
    parts.push(`<div class="changes"><b>Графік змінено</b><ul>${[...byTime.values()].slice(0, 3).map((x) => `<li>${when(x.at)}: на ${x.date === today ? 'сьогодні' : 'завтра'}, ${x.groups.length > 1 ? 'черги' : 'черга'} ${x.groups.sort().join(', ')}</li>`).join('')}</ul></div>`);
  }

  // Telegram.
  const posts = (L.posts || []).filter((p) => p.kind !== 'info' || p.channel === 'electronewsboryspil');
  if (posts.length) {
    const shown = posts.slice(0, 30);
    parts.push(`<details class="fold posts"${wasOpen ? ' open' : ''}><summary>💬 Новини з Telegram <span>${shown.length}, остання ${ago(shown[0].date)}</span></summary>${shown.map(newsPost).join('')}</details>`);
  }

  el.innerHTML = `<div class="section-head"><h2>Що відбувається</h2><span class="small" style="margin:0">оновлено ${ago(L.updated)}</span></div>${parts.join('')}`;
  el.hidden = !parts.length;
}

$('news').addEventListener('click', (e) => {
  const more = e.target.closest('.more, .text.clamp, .text.full');
  if (more) {
    const post = more.closest('.post'), text = post.querySelector('.text');
    const full = text.classList.toggle('full');
    if (full) expandedPosts.add(post.dataset.url); else expandedPosts.delete(post.dataset.url);
    text.classList.toggle('clamp', !full);
    const btn = post.querySelector('.more');
    if (btn) btn.textContent = full ? 'Згорнути' : 'Показати повністю';
    return;
  }
  const b = e.target.closest('[data-street]');
  if (!b) return;
  const street = b.dataset.street;
  const houses = [...state.outages.entries()].filter(([k, o]) => k.startsWith(`${street} `) && outageActive(o)).map(([k]) => k.slice(street.length + 1));
  const first = houses.sort(houseCmp)[0];
  if (first && groupsOf(street, first).length) { selectAddress(street, first); openSheet(); }
});

function renderSources() {
  const el = $('sources');
  const src = state.live?.sources;
  if (!el || !src) return;
  el.innerHTML = `<b>Оперативні джерела</b> (збір кожні 30 хв):<ul>${Object.values(src).map((v) => `<li class="${v.ok ? 'ok' : 'err'}">${v.ok ? '✓' : '✗'} <a href="${escapeHtml(v.url)}" target="_blank" rel="noopener">${escapeHtml(v.name)}</a>${v.ok ? '' : `: недоступне (${escapeHtml(v.error || 'помилка')})`}</li>`).join('')}</ul>`;
}

/* ---------- map styling ---------- */

// Grey for buildings of other groups while one group is highlighted.
const MUTED = '#c4c4ca';

/**
 * Groups to highlight (others turn grey): the one tapped in the legend, else the group whose card
 * is open, else the saved "my group" while nothing else is selected. "Показати всі" turns it off.
 */
function focusGroups() {
  if (state.solo) return [state.solo];
  if (state.unfocus) return null;
  if (state.sel?.kind === 'group') return [state.sel.group];
  if (!state.sel && state.my?.kind === 'group') return [state.my.group];
  return null;
}

const featById = (id) => state.feats?.[id];

const EMPTY_FC = { type: 'FeatureCollection', features: [] };
// Width and size by zoom: thin and quiet over the whole town, clear up close.
const zoomed = (...stops) => ['interpolate', ['linear'], ['zoom'], ...stops];

/** Colour expression: each distinct set of groups ("3.2,5.1") gets the colour featureColor would give it. */
function colorExpr() {
  const pairs = [];
  for (const gk of state.groupKeys || []) {
    const g = gk.split(',');
    const vis = !state.focus || g.some((x) => state.focus.includes(x));
    const col = !vis ? MUTED : state.mode === 'now' ? nowColor(g) : GROUP_COLORS[g[0]] || '#9e9e9e';
    pairs.push(gk, col);
  }
  const base = pairs.length ? ['match', ['get', 'gk'], ...pairs, '#9e9e9e'] : '#9e9e9e';
  // Outages DTEK reports at the address (only in "power now" mode): feature-state "out" 1 = emergency, 2 = other.
  // 3: residents of the building say the power is on.
  return ['case', ['==', ['feature-state', 'out'], 1], EMERGENCY.color, ['==', ['feature-state', 'out'], 2], SLOT.off.color,
    ['==', ['feature-state', 'out'], 3], SLOT.on.color, base];
}
function focusExpr() {
  if (!state.focus) return true;
  return ['any', ...state.focus.map((g) => ['in', g, ['get', 'gs']])];
}
const ifFocus = (a, b) => ['case', focusExpr(), a, b];

function zoneColorExpr() {
  const pairs = [];
  for (const g of GROUPS) {
    const vis = !state.focus || state.focus.includes(g);
    pairs.push(g, !vis ? MUTED : state.mode === 'now' ? nowColor([g]) : GROUP_COLORS[g]);
  }
  return ['match', ['get', 'g'], ...pairs, '#9e9e9e'];
}

/** Our layers, inserted under the basemap's labels so street names stay readable. */
function addDataLayers() {
  if (map.getSource('data')) return;
  const before = map.getStyle().layers.find((l) => l.type === 'symbol')?.id;
  map.addSource('zones', { type: 'geojson', data: state.zonesData || EMPTY_FC });
  map.addSource('data', { type: 'geojson', data: state.geo || EMPTY_FC });
  map.addSource('sel-line', { type: 'geojson', data: EMPTY_FC });
  const add = (l) => map.addLayer(l, before);
  const zoneFade = zoomed(12, 0.42, 13, 0.34, 14, 0.22, 15, 0.1, 16, 0);
  add({ id: 'zones', type: 'fill', source: 'zones', maxzoom: 16, paint: { 'fill-color': '#999', 'fill-opacity': zoneFade, 'fill-antialias': false } });
  add({ id: 'streets', type: 'line', source: 'data', filter: ['==', ['get', 'q'], 'street'], layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#999', 'line-width': zoomed(12, 1, 13, 1.5, 14, 2.5, 15, 3.5, 16, 5, 18, 7), 'line-opacity': 0.7 } });
  add({ id: 'streets-hit', type: 'line', source: 'data', filter: ['==', ['get', 'q'], 'street'], paint: { 'line-color': '#000', 'line-opacity': 0, 'line-width': 16 } });
  add({ id: 'sel-line', type: 'line', source: 'sel-line', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#1d1d1f', 'line-width': 9, 'line-opacity': 0.28 } });
  const poly = ['==', ['geometry-type'], 'Polygon'];
  add({ id: 'bld', type: 'fill', source: 'data', filter: poly, paint: { 'fill-color': '#999', 'fill-opacity': 0.85 } });
  const outline = { 'line-color': 'rgba(0,0,0,.35)', 'line-width': zoomed(14, 0.3, 17, 1) };
  add({ id: 'bld-line', type: 'line', source: 'data', filter: ['all', poly, ['==', ['get', 'q'], 'exact']], paint: outline });
  // Buildings placed only approximately get a dashed outline up close.
  add({ id: 'bld-line-approx', type: 'line', source: 'data', filter: ['all', poly, ['!=', ['get', 'q'], 'exact']], paint: { ...outline, 'line-dasharray': [3, 2] } });
  add({ id: 'bld-3d', type: 'fill-extrusion', source: 'data', filter: poly, layout: { visibility: 'none' },
    paint: { 'fill-extrusion-color': '#999', 'fill-extrusion-height': ['get', 'ht'], 'fill-extrusion-opacity': 0.92, 'fill-extrusion-vertical-gradient': true } });
  add({ id: 'points', type: 'circle', source: 'data', filter: ['==', ['geometry-type'], 'Point'],
    paint: { 'circle-color': '#999', 'circle-radius': zoomed(12, 1.5, 13, 2, 14, 3, 15, 4, 16, 5, 18, 7), 'circle-stroke-color': '#fff', 'circle-stroke-width': zoomed(13, 0.5, 15, 1) } });
  set3d(state.is3d, false);
}

function restyle() {
  state.focus = focusGroups();
  state.focusKey = String(state.focus);
  if (map.getLayer('bld')) {
    const col = colorExpr();
    const dim = state.focus != null;
    map.setPaintProperty('zones', 'fill-color', zoneColorExpr());
    map.setPaintProperty('streets', 'line-color', col);
    map.setPaintProperty('streets', 'line-opacity', dim ? ifFocus(0.75, 0.45) : 0.7);
    map.setPaintProperty('bld', 'fill-color', col);
    map.setPaintProperty('bld', 'fill-opacity', ifFocus(['case', ['==', ['get', 'q'], 'exact'], 0.85, 0.7], 0.45));
    map.setPaintProperty('bld-3d', 'fill-extrusion-color', col);
    map.setPaintProperty('points', 'circle-color', col);
    map.setPaintProperty('points', 'circle-opacity', ifFocus(0.9, 0.55));
    map.setPaintProperty('points', 'circle-stroke-color', isDark() ? '#1c1f26' : '#fff');
    map.setPaintProperty('sel-line', 'line-color', isDark() ? '#ffffff' : '#1d1d1f');
    map.setPaintProperty('sel-line', 'line-opacity', isDark() ? 0.35 : 0.28);
    applyOutageStates();
  }
  renderLegend();
}

/** In "power now" mode, buildings with an outage DTEK reports at their address, or agreed residents' marks, get their own colour. */
function applyOutageStates() {
  const want = new Map();
  if (state.mode === 'now' && state.outages.size) {
    for (const f of state.feats || []) {
      const o = featureOutage(f);
      if (o) want.set(f.id, isEmergency(o.reason) ? 1 : 2);
    }
  }
  // Residents' agreed marks on a building beat both the schedule and DTEK's address data.
  if (state.mode === 'now') {
    for (const a of reports.byAddr.values()) {
      const hv = houseVerdict(a);
      if (!hv) continue;
      const { found } = findOnMap(a.s, a.h);
      if (found && found.id != null) want.set(found.id, hv === 'off' ? 2 : 3);
    }
  }
  for (const id of state.outageIds || []) if (!want.has(id)) map.setFeatureState({ source: 'data', id }, { out: 0 });
  for (const [id, v] of want) map.setFeatureState({ source: 'data', id }, { out: v });
  state.outageIds = [...want.keys()];
}

/* ---------- 3D ---------- */

function set3d(on, animate = true) {
  on = !!on;
  state.is3d = on;
  if (map.getLayer('bld-3d')) {
    map.setLayoutProperty('bld-3d', 'visibility', on ? 'visible' : 'none');
    map.setLayoutProperty('bld', 'visibility', on ? 'none' : 'visible');
    map.setLayoutProperty('bld-line', 'visibility', on ? 'none' : 'visible');
    map.setLayoutProperty('bld-line-approx', 'visibility', on ? 'none' : 'visible');
  }
  if (on) { map.dragRotate.enable(); map.touchZoomRotate.enableRotation(); map.touchPitch.enable(); } else {
    map.dragRotate.disable(); map.touchZoomRotate.disableRotation();
  }
  if (animate) {
    map.easeTo(on ? { pitch: 55, zoom: Math.max(map.getZoom(), 16), duration: 700 } : { pitch: 0, bearing: 0, duration: 500 });
  }
  const b = $('btn-3d');
  if (b) { b.classList.toggle('active', on); b.setAttribute('aria-pressed', String(on)); }
}

/* ---------- light / dark ---------- */

async function applyTheme() {
  const dark = isDark();
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', dark ? '#16181d' : '#ffffff');
  for (const b of document.querySelectorAll('[data-theme-pick]')) {
    b.classList.toggle('active', b.dataset.themePick === theme.pref);
    b.setAttribute('aria-checked', String(b.dataset.themePick === theme.pref));
  }
  const style = await baseStyle(dark);
  if (state.styleDark === dark) return;
  state.styleDark = dark;
  await new Promise((resolve) => {
    map.once('style.load', () => { addDataLayers(); restyle(); setSelLine(state.selLineFeature); resolve(); });
    map.setStyle(style, { diff: false });
  });
}
DARK_MQ.addEventListener?.('change', () => { if (theme.pref === 'auto') applyTheme(); });
for (const b of document.querySelectorAll('[data-theme-pick]')) {
  b.addEventListener('click', () => {
    theme.pref = b.dataset.themePick;
    try { theme.pref === 'auto' ? localStorage.removeItem(THEME_KEY) : localStorage.setItem(THEME_KEY, theme.pref); } catch (e) { /* private mode */ }
    applyTheme();
  });
}

/* ---------- map helpers ---------- */

/** A marker made of HTML (pins, residents' reports); it never takes clicks unless asked. */
function pin(html, ll, anchor, offset = [0, 0]) {
  const el = document.createElement('div');
  el.innerHTML = html;
  el.style.pointerEvents = 'none';
  return new maplibregl.Marker({ element: el, anchor, offset }).setLngLat([ll.lng, ll.lat]).addTo(map);
}

/** Distance in metres between two {lat, lng}. */
function distM(a, b) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function bboxOf(geom) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  const walk = (c) => {
    if (typeof c[0] === 'number') {
      if (c[0] < b[0]) b[0] = c[0]; if (c[1] < b[1]) b[1] = c[1];
      if (c[0] > b[2]) b[2] = c[0]; if (c[1] > b[3]) b[3] = c[1];
    } else c.forEach(walk);
  };
  walk(geom.coordinates);
  return b;
}

/**
 * Height for 3D: from OpenStreetMap (levels × 3 m) where mappers gave it, otherwise a guess by
 * footprint: small houses are low, big blocks are tall (most of Boryspil has no levels in OSM).
 */
function buildingHeight(f) {
  const l = Number(f.properties.l);
  if (l > 0) return Math.min(l, 40) * 3 + 1;
  const ring = f.geometry.coordinates[0];
  const kx = 111320 * Math.cos((ring[0][1] * Math.PI) / 180), ky = 110540;
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += (ring[j][0] * kx) * (ring[i][1] * ky) - (ring[i][0] * kx) * (ring[j][1] * ky);
  a = Math.abs(a / 2);
  return a < 150 ? 5 : a < 600 ? 8 : a < 1500 ? 15 : 22;
}

const clickLayers = () => ['points', state.is3d ? 'bld-3d' : 'bld', 'streets-hit'].filter((l) => map.getLayer(l));

/** A tap on the map: a building or street opens its card; on the whole-town view a zone opens its group. */
function onMapClick(e) {
  const pad = 4;
  const box = [[e.point.x - pad, e.point.y - pad], [e.point.x + pad, e.point.y + pad]];
  const hit = map.queryRenderedFeatures(box, { layers: clickLayers() });
  // Buildings and dots win over the street lines under them.
  const f = hit.find((h) => h.layer.id !== 'streets-hit') || hit[0];
  if (f && featById(f.id)) { selectFeature(featById(f.id)); return; }
  if (map.getZoom() <= 14 && map.getLayer('zones')) {
    const z = map.queryRenderedFeatures(e.point, { layers: ['zones'] })[0];
    if (z) { select({ kind: 'group', group: z.properties.g, groups: [z.properties.g] }); openSheet(); }
  }
}

/** Button over the map: 3D buildings. */
class ExtraControl {
  onAdd() {
    const c = document.createElement('div');
    c.className = 'maplibregl-ctrl maplibregl-ctrl-group extra-ctrl';
    c.innerHTML = '<button type="button" id="btn-3d" aria-pressed="false" title="Об’ємні будинки (3D)">3D</button>';
    c.querySelector('#btn-3d').addEventListener('click', () => set3d(!state.is3d));
    return c;
  }
  onRemove() {}
}
map.addControl(new ExtraControl(), 'top-right');

/* ---------- small helpers ---------- */

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function norm(s) { return String(s || '').toLowerCase().replace(/[\s\-"'.]/g, '').replace(/a/g, 'а'); }
/** Village streets are stored as "с. Іванків, вул. Зелена"; city streets have no prefix. */
function splitVillage(key) {
  const m = /^с\. ([^,]+), (.+)$/.exec(key);
  return m ? { village: m[1], street: m[2] } : { village: null, street: key };
}
/** DTEK lists some village houses under the street "вул. -": show that as words. */
const streetLabel = (s) => s.replace(/, вул\. -$/, ', без назви вулиці');
/** Village data from meta.json: centre on the map, or merged (DTEK mixes same-named villages). */
const villageInfo = (key) => { const v = splitVillage(key).village; return v ? { name: v, ...(state.meta?.villages?.[v] || {}) } : null; };
const MERGED_NOTE = (v) => `ДТЕК об'єднує всі села з назвою ${v} у Київській області в одне, тож ця вулиця може бути в іншому селі. Тому на карті цих адрес немає. Перевірте, що вулиця ваша.`;
const streetBare = (s) => splitVillage(s).street.replace(/^(вул|пров|просп|бульв|пл|туп|проїзд|мкр|в'їзд|шосе|узвіз|майдан)\.?\s+/i, '');
function houseCmp(a, b) {
  const na = parseInt(a, 10), nb = parseInt(b, 10);
  if (Number.isNaN(na) !== Number.isNaN(nb)) return Number.isNaN(na) ? 1 : -1;
  if (na !== nb) return na - nb;
  return a.localeCompare(b, 'uk');
}
const groupsOf = (street, house) => String(state.groupsData?.streets?.[street]?.[house] || '').split(',').filter(Boolean);

function toast(text) {
  const t = document.createElement('div');
  t.className = 'toast'; t.textContent = text;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 3500);
}

function loadMy() {
  try { return JSON.parse(localStorage.getItem(MY_KEY)) || null; } catch (e) { return null; }
}
function saveMy(v) {
  state.my = v;
  try { v ? localStorage.setItem(MY_KEY, JSON.stringify(v)) : localStorage.removeItem(MY_KEY); } catch (e) { /* private mode */ }
}
const sameAs = (a, b) => a && b && a.kind === b.kind && a.street === b.street && a.house === b.house && a.group === b.group;

/* ---------- cards ---------- */

function badges(groups) {
  return `<div class="badges">${groups.map((g) => `<span class="badge" style="--gc:${GROUP_COLORS[g] || '#999'}"><i></i>Черга ${g}</span>`).join('')}</div>`;
}

/** Short schedule line for the "why" list: "світла немає, увімкнуть о 02:30, через 1 год". */
function planLine(g, many) {
  const s = groupStatus(g);
  const word = { off: 'світла немає', on: 'світло є', maybe: 'можливе відключення', none: 'графіка немає' }[s.key] || s.main.toLowerCase();
  const sub = s.sub ? `, ${s.sub.charAt(0).toLowerCase()}${s.sub.slice(1)}` : '';
  return { color: s.st.color, html: `<b>Графік ДТЕК${many ? `, черга ${g}` : ''}:</b> ${word}${s.key === 'none' ? '' : sub}${s.preset ? ' (орієнтовно)' : ''}` };
}

/**
 * The answer to "is there power now?" for a place: one headline, then where it comes from.
 * Order of trust: DTEK's outage at this address, then residents / Telegram, then the schedule.
 */
function nowBlock(groups, out, rs) {
  const active = outageActive(out);
  const why = [];
  let head = null;
  if (active) {
    const em = isEmergency(out.reason);
    head = {
      cls: em ? 'emergency' : 'off', color: em ? EMERGENCY.color : SLOT.off.color,
      main: em ? 'Аварійне відключення' : 'Світла немає',
      sub: out.to ? `Орієнтовно до <b>${when(out.to)}</b>` : 'Час увімкнення невідомий',
    };
    why.push({ color: head.color, html: `<b>ДТЕК для цієї адреси:</b> ${escapeHtml(out.reason)}${out.from ? `, з ${when(out.from)}` : ''} <span class="meta">(дані на ${clock(out.at)})</span>` });
  }
  if (rs) {
    const r = realInfo(rs);
    if (!head) head = { cls: rs.status, color: SLOT[rs.status].color, main: r.main, sub: '' };
    why.push({ color: SLOT[rs.status].color, html: `<b>${r.who}:</b> ${r.text}` });
  }
  if (!head) {
    // Only the schedule: the usual card, one status per group.
    const planned = out ? `<ul class="why"><li style="--sc:${SLOT.off.color}"><b>ДТЕК для цієї адреси:</b> заплановано ${escapeHtml(out.reason)}${out.from ? `, з ${when(out.from)}` : ''}${out.to ? ` до ${when(out.to)}` : ''}</li></ul>` : '';
    return `<div data-peek-end>${statusBlocks(groups)}</div>${planned}`;
  }
  for (const g of groups) why.push(planLine(g, groups.length > 1));
  return `<div class="status ${head.cls}" style="--sc:${head.color}" data-peek-end><span class="dot"></span><div>
      <div class="who">Зараз</div><div class="status-main">${head.main}</div>${head.sub ? `<div class="status-sub">${head.sub}</div>` : ''}</div></div>
    <ul class="why">${why.map((w) => `<li style="--sc:${w.color}">${w.html}</li>`).join('')}</ul>`;
}

/** What the schedule says for each group right now. */
function statusBlocks(groups) {
  return groups.map((g) => {
    const s = groupStatus(g);
    return `<div class="status ${s.key}" style="--sc:${s.st.color}"><span class="dot"></span><div>
      <div class="who">Зараз за графіком ДТЕК${groups.length > 1 ? `, черга ${g}` : ''}</div>
      <div class="status-main">${s.key === 'off' ? 'Світла немає' : s.main}</div><div class="status-sub">${s.sub}${s.preset ? ' (орієнтовно)' : ''}</div></div></div>`;
  }).join('');
}

function timeline(group, offset) {
  const d = daySlots(group, offset);
  if (!d) return '';
  const cur = offset === 0 ? nowSlot() : -1;
  const cells = d.slots.map((v, i) => {
    const st = v ? SLOT[v] : NO_DATA;
    return `<span class="${i < cur ? 'past' : ''}" style="--c:${st.bar}" title="${hhmm(i)} ${st.label}"></span>`;
  }).join('');
  const nowLine = offset === 0 ? `<i class="now-line" style="--x:${(nowMinutes() / 1440) * 100}%"></i>` : '';
  const off = periods(d.slots, 'off'), maybe = periods(d.slots, 'maybe');
  const label = offset === 0 ? 'Сьогодні' : 'Завтра';
  const kind = d.kind === 'preset' ? 'графіка ще немає, орієнтовно' : 'графік ДТЕК';
  let text = off.length ? `Без світла: ${off.join(', ')}` : (maybe.length ? '' : 'Відключень немає');
  if (maybe.length) text += `${text ? '. ' : ''}Можливі: ${maybe.join(', ')}`;
  return `<div class="day"><div class="day-title"><b>${label}</b><span>${kind}</span></div>
    <div class="timeline">${cells}${nowLine}</div>
    <div class="axis"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div>
    <div class="periods">${text}</div></div>`;
}

/* ---------- statistics: hours without power by the schedule and from outages outside it ---------- */

// Sums are in site/stats.js (SvitloStats). The visitor picks a week or a month; the choice is kept.
const ST = self.SvitloStats;
const fmtH = (h) => String(Math.round(h * 10) / 10).replace('.', ',');
const dayWordN = (n) => (n % 10 === 1 && n % 100 !== 11 ? 'день' : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? 'дні' : 'днів');
const ddmm = (d) => `${d.slice(8, 10)}.${d.slice(5, 7)}`;
state.statsDays = Number(localStorage.getItem('svitlo.statsDays')) === 30 ? 30 : 7;
const nowMin = () => Math.floor(Date.now() / 60000);

/** Outages outside the schedule by address, worked out again only when the data or the minute changes. */
const statsCache = { key: '', houses: null, cmp: new Map() };
function statsData() {
  const key = `${nowMin()}|${outHist.at}|${state.history?.updated}`;
  if (statsCache.key !== key) { statsCache.key = key; statsCache.houses = ST.houseOutages(outHist.data, nowMin()); statsCache.cmp.clear(); }
  return statsCache;
}
function comparison(n) {
  const c = statsData();
  if (!c.cmp.has(n)) c.cmp.set(n, ST.compare(state.history, outHist.data, state.groupsData, GROUPS, kyivDate(0), n, nowMin()));
  return c.cmp.get(n);
}

function rangeSeg() {
  return `<div class="seg stats-range" role="radiogroup" aria-label="Період">${[[7, 'Тиждень'], [30, 'Місяць']].map(([n, t]) => `<button type="button" data-act="stats-days" data-days="${n}" role="radio" aria-checked="${n === state.statsDays}" class="${n === state.statsDays ? 'active' : ''}">${t}</button>`).join('')}</div>`;
}

/** Since when outages outside the schedule are counted, as "дд.мм", if that is inside the period. */
function emergencySince(n) {
  const H = outHist.data;
  if (!H) return null;
  const since = kyivParts(minToDate(H.since)).date;
  return since > kyivDate(-n) ? ddmm(since) : null;
}

/** Bars for the last `n` days and today: scheduled hours off, possible hours, and (for an address) emergency hours outside the schedule. */
function dayBars(group, n, outs) {
  const H = state.history;
  const bars = [];
  for (let i = n - 1; i >= 0; i--) {
    const date = kyivDate(-i);
    const v = H.days[date];
    const d = ST.addressDay(H, outs ? outHist.data : null, outs, group, date, nowMin());
    const ex = d.extra / 60;
    const parts = [];
    if (d.known) parts.push(`за графіком ${fmtH(d.off)} год${d.maybe ? `, можливо ще ${fmtH(d.maybe)}` : ''}`);
    else parts.push(v?.none ? 'графіка відключень не було' : 'графіка немає в даних');
    if (ex > 0) parts.push(`аварійно поза графіком ${fmtDur(d.extra)}`);
    const label = `${ddmm(date)}: ${parts.join(', ')}${i === 0 ? ' (сьогодні)' : v?.src === 'tg' ? ' (графік за прогнозом ElectroNews)' : ''}`;
    bars.push(`<span class="bar${d.known || ex ? '' : ' nodata'}${i === 0 ? ' today' : ''}" title="${label}" aria-label="${label}">
      <i class="m" style="height:${(d.maybe / 24) * 100}%"></i><i class="e" style="height:${(Math.min(ex, 24) / 24) * 100}%"></i><i class="o" style="height:${(d.off / 24) * 100}%"></i></span>`);
  }
  return `<div class="bars" style="--n:${n}">${bars.join('')}</div>
    <div class="axis"><span>${ddmm(kyivDate(-(n - 1)))}</span><span>сьогодні</span></div>`;
}

/** The summary for one address or group: total hours without power, split into schedule and emergencies. */
function totalsBlock(sel, g, n) {
  const H = state.history, cmp = comparison(n);
  const isAddr = sel.kind === 'addr' && !/^с\. /.test(sel.street || '');
  const outs = isAddr ? statsData().houses.get(`${sel.street}|${sel.house}`) || [] : null;
  const t = isAddr ? ST.addressTotals(H, outHist.data, outs, g, kyivDate(0), n, nowMin()) : null;
  const row = cmp.groups.find((r) => r.g === g);
  if (!row || !row.days) return { html: '', head: '' };
  // An address: its own emergencies. A group: the average address of the group.
  const extraMin = isAddr ? t.extra : (cmp.covered ? row.extraPerHouse : 0);
  const haveEmergency = !!outHist.data && (isAddr || cmp.covered);
  const total = row.off + extraMin / 60;
  const perDay = total / row.days;
  const since = emergencySince(n);
  const town = cmp.town;
  const diff = town == null ? '' : Math.abs(perDay - town) < 0.5 ? 'як у середньому по місту' : perDay > town ? `більше, ніж у середньому по місту (${fmtH(town)})` : `менше, ніж у середньому по місту (${fmtH(town)})`;
  const emergencyLine = !outHist.data ? (outHist.loading ? 'аварії поза графіком: завантаження…' : '')
    : isAddr
      ? (t.extra ? `аварії поза графіком: <b>${fmtDur(t.extra)}</b>` : 'аварій поза графіком не було')
      : `аварії поза графіком: <b>${fmtDur(row.extraPerHouse)}</b> на адресу в середньому`;
  const html = `<div class="stat-total">
      <div class="big"><b>${fmtH(total)} год</b> без світла за ${row.days} ${dayWordN(row.days)}${row.days < n ? ` з ${n}` : ''}</div>
      <div class="small">≈ ${fmtH(perDay)} год на добу${diff ? `, ${diff}` : ''}</div>
      <ul class="stat-split">
        <li class="o">за графіком ДТЕК: <b>${fmtH(row.off)} год</b>${row.days ? ` (${fmtH(row.perDay)} на добу)` : ''}</li>
        ${emergencyLine ? `<li class="e">${emergencyLine}${since && haveEmergency ? `, рахуються з ${since}` : ''}</li>` : ''}
      </ul></div>`;
  return { html, head: `${fmtH(total)} год за ${n === 7 ? 'тиждень' : 'місяць'}`, outs };
}

/** All groups side by side: hours per day by the schedule plus the average emergency hours of an address. */
function groupCompare(n, mine) {
  const cmp = comparison(n);
  const rows = cmp.groups.filter((r) => r.days).sort((a, b) => b.total - a.total);
  if (!rows.length) return '';
  const max = Math.max(...rows.map((r) => r.total), 1);
  const list = rows.map((r) => {
    const ex = r.total - r.perDay;
    const tip = `Черга ${r.g}: ${fmtH(r.perDay)} год на добу за графіком${ex >= 0.05 ? ` і ${fmtH(ex)} год аварій поза графіком на адресу` : ''}`;
    return `<li class="${mine.includes(r.g) ? 'mine' : ''}" title="${tip}"><button type="button" data-group="${r.g}" style="--gc:${GROUP_COLORS[r.g]}"><span class="gl"><i></i>${r.g}</span>
      <span class="track"><i class="o" style="width:${(r.perDay / max) * 100}%"></i><i class="e" style="width:${(ex / max) * 100}%"></i></span>
      <span class="v">${fmtH(r.total)}</span></button></li>`;
  }).join('');
  return `<div class="small out-title"><b>Порівняння черг</b>, годин без світла на добу</div>
    <ul class="gcmp">${list}</ul>
    ${cmp.town != null ? `<div class="small">У середньому по місту: <b>${fmtH(cmp.town)} год на добу</b> (з урахуванням кількості адрес у черзі).</div>` : ''}`;
}

/** Streets with the most emergency hours outside the schedule. */
function streetTop(n, count = 6) {
  const cmp = comparison(n);
  if (!outHist.data) return outHist.loading ? '<div class="small">Аварії по вулицях: завантаження…</div>' : '';
  const since = emergencySince(n);
  const top = cmp.streets.slice(0, count);
  const title = `<div class="small out-title"><b>⚠ Найбільше аварій поза графіком</b>${since ? `, з ${since}` : ''}</div>`;
  if (!top.length) return `${title}<div class="small">Аварійних відключень за цей час не було.</div>`;
  return `${title}<ol class="street-top">${top.map((s) => `<li><span>${escapeHtml(s.street)}</span><span class="meta">${s.houses} ${houseWord(s.houses)}, ${fmtDur(s.perHouse)} у кожному в середньому</span></li>`).join('')}</ol>`;
}

const STATS_NOTE = 'За графіком ДТЕК: темне — світла немає, світле — можливе відключення. Фіолетове — аварійні відключення, які ДТЕК показував для адреси поза графіком (години, що збігаються з графіком, рахуються один раз). Дні до 12.12 взято з щоденних прогнозів каналу ElectroNews Бориспіль.';

function statsPart(groups, sel) {
  const H = state.history;
  const n = state.statsDays;
  const isAddr = sel?.kind === 'addr';
  if (isAddr || sel?.kind === 'group') needOutageHistory();
  const parts = !H?.days ? [] : groups.slice(0, 3).map((g) => {
    const t = totalsBlock(sel, g, n);
    if (!t.html) return null;
    return { head: t.head, html: `<div class="stat">
      ${groups.length > 1 ? `<div class="small" style="margin-top:6px"><b>Черга ${g}</b></div>` : ''}
      ${t.html}${dayBars(g, n === 7 ? 14 : 30, t.outs)}</div>` };
  }).filter(Boolean);
  const hist = isAddr ? outageHistoryPart(sel) : null;
  if (!parts.length && !hist) return '';
  const head = parts[0]?.head || hist?.head || '';
  return `<details class="fold stats" data-sec="stats"${isOpen('stats')}><summary>📊 Статистика відключень <span>${head}</span></summary>
    ${parts.length ? `<div class="stats-top">${rangeSeg()}</div>${parts.map((p) => p.html).join('')}` : ''}
    ${parts.length ? groupCompare(n, groups) : ''}
    ${hist?.html || ''}
    ${parts.length ? `<div class="small">${STATS_NOTE}</div>` : ''}</details>`;
}

/** Statistics for the whole town, on the start card. */
function townStats() {
  const H = state.history;
  if (!H?.days) return '';
  const open = state.openSecs.has('town');
  if (open) needOutageHistory();
  const n = state.statsDays;
  const cmp = comparison(n);
  const head = cmp.town != null ? `${fmtH(cmp.town)} год на добу` : '';
  return `<details class="fold stats card-fold" data-sec="town"${isOpen('town')}><summary>📊 Статистика по місту <span>${head}</span></summary>
    ${open ? `<div class="stats-top">${rangeSeg()}</div>
    ${groupCompare(n, state.my?.kind === 'group' ? [state.my.group] : state.my ? groupsOf(state.my.street, state.my.house) : [])}
    ${streetTop(n)}
    <div class="small">Темне — години без світла за графіком ДТЕК, фіолетове — аварійні відключення поза графіком у середньому на одну адресу черги. Натисніть на чергу, щоб побачити її графік. Села громади поки не враховано.</div>` : ''}</details>`;
}

/* ---------- history of outages outside the schedule at one address ---------- */

// Collected with the live data (lib/outage-history.mjs): every outage the DTEK address form listed
// apart from the hourly schedule, with its start and (estimated) end. Times are minutes since 1970.
const OUTAGE_HISTORY_URL = 'https://raw.githubusercontent.com/dikapi-1/boryspil-svitlo-map/live-data/outage-history.json';
const outHist = { data: null, loading: false, at: 0 };

/** Loads the history the first time an address is shown, and again when it is over 15 minutes old. */
function needOutageHistory() {
  if (outHist.loading || Date.now() - outHist.at < 15 * 60000) return;
  outHist.loading = true;
  fetch(`${OUTAGE_HISTORY_URL}?t=${Math.floor(Date.now() / 60000)}`, { cache: 'no-cache' })
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => { if (j?.v === 1) outHist.data = j; })
    .catch(() => {})
    .finally(() => { outHist.loading = false; outHist.at = Date.now(); renderCards(); });
}

const minToDate = (m) => new Date(m * 60000);
function fmtDur(min) {
  const h = Math.floor(min / 60), m = Math.round(min % 60);
  return h ? `${h} год${m ? ` ${m} хв` : ''}` : `${m} хв`;
}
const timesWord = (n) => (n % 10 === 1 && n % 100 !== 11 ? 'раз' : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? 'рази' : 'разів');
const shortDate = (d) => { const k = kyivParts(d).date; return `${k.slice(8, 10)}.${k.slice(5, 7)}`; };

/** The address's outages outside the schedule, newest first (see addressEvents in lib/outage-history.mjs). */
function addressOutages(street, house) {
  const H = outHist.data;
  if (!H) return [];
  const now = Date.now() / 60000;
  const out = [];
  for (const e of H.events) {
    if (e.s !== street || !e.h.includes(house)) continue;
    const start = e.from ?? e.first;
    const ongoing = e.end == null;
    const end = ongoing ? Math.max(now, start) : e.end;
    out.push({ reason: H.reasons[e.r] || 'Відключення', start, end, ongoing, minutes: Math.max(0, end - start), expected: e.to });
  }
  return out.sort((a, b) => b.start - a.start);
}

/** { head, html } for the statistics fold, or null while the history is not loaded. */
function outageHistoryPart(sel) {
  const title = '<div class="small out-title"><b>⚠ Відключення поза графіком за цією адресою</b></div>';
  if (/^с\. /.test(sel.street || '')) {
    return { head: '', html: `<div class="stat">${title}<div class="periods">Для сіл громади аварійні відключення за адресами поки не збираються.</div></div>` };
  }
  needOutageHistory();
  const H = outHist.data;
  if (!H) return outHist.loading ? { head: '', html: `<div class="stat">${title}<div class="periods">Завантаження…</div></div>` } : null;
  const list = addressOutages(sel.street, sel.house);
  const since = minToDate(H.since);
  const sinceText = `${shortDate(since)}.${kyivParts(since).date.slice(0, 4)}`;
  const monthAgo = Date.now() / 60000 - 30 * 1440;
  const recent = list.filter((e) => e.start >= monthAgo);
  const period = H.since > monthAgo ? `З ${sinceText}` : 'За 30 днів';
  const total = recent.reduce((n, e) => n + e.minutes, 0);
  const longest = recent.reduce((n, e) => Math.max(n, e.minutes), 0);
  const summary = recent.length
    ? `${period}: <b>${recent.length} ${timesWord(recent.length)}</b>, разом <b>${fmtDur(total)}</b>${recent.length > 1 ? `, найдовше ${fmtDur(longest)}` : ''}.`
    : `${period} відключень поза графіком за цією адресою не було.`;
  const rows = list.slice(0, 6).map((e) => {
    const a = minToDate(e.start), b = minToDate(e.end);
    const sameDay = kyivParts(a).date === kyivParts(b).date;
    const span = e.ongoing
      ? `${shortDate(a)}, з ${clock(a)} <span class="ongoing">триває${e.expected ? `, до ~${when(minToDate(e.expected).toISOString())}` : ''}</span>`
      : `${shortDate(a)}, ${clock(a)}–${sameDay ? '' : `${shortDate(b)} `}${clock(b)}`;
    const kind = isEmergency(e.reason) ? '' : ` <span class="meta">${escapeHtml(e.reason.toLowerCase())}</span>`;
    return `<li${e.ongoing ? ' class="now"' : ''}><span>${span}${kind}</span><b>${fmtDur(e.minutes)}</b></li>`;
  }).join('');
  const more = list.length > 6 ? `<div class="small">і ще ${list.length - 6} раніше</div>` : '';
  return {
    head: recent.length ? `аварій: ${recent.length}` : '',
    html: `<div class="stat">${title}<div class="periods">${summary}</div>
      ${rows ? `<ul class="out-list">${rows}</ul>${more}` : ''}
      <div class="small">За даними сайту ДТЕК для цієї адреси, які перевіряються кожні ~30 хв з ${sinceText}. ДТЕК не повідомляє, коли світло дали насправді, тож кінець приблизний: коли відключення зникло з сайту ДТЕК (зазвичай ±30 хв).</div></div>`,
  };
}

function schedulePart(groups) {
  if (!state.schedule) return '<div class="small">Графік ще завантажується…</div>';
  let html = '';
  for (const g of groups) {
    if (groups.length > 1) html += `<div class="small"><b>Черга ${g}</b></div>`;
    html += timeline(g, 0) + timeline(g, 1);
  }
  html += `<div class="key"><span><i style="background:${SLOT.on.bar}"></i>світло є</span><span><i style="background:${SLOT.off.bar}"></i>немає</span><span><i style="background:${SLOT.maybe.bar}"></i>можливо</span></div>`;
  return html;
}

/** Link to the OpenStreetMap editor at this spot: residents can add the building's address there. */
function osmHelp(ll, ask) {
  if (!ll) return '';
  const url = `https://www.openstreetmap.org/edit#map=19/${ll.lat.toFixed(6)}/${ll.lng.toFixed(6)}`;
  const text = ask
    ? 'Знаєте, де саме цей будинок? Додайте йому адресу в OpenStreetMap (з власних знань, не з інших карт), і за добу він стане на карті точно.'
    : 'Помилка в адресі? Виправте її в OpenStreetMap.';
  return `<div class="small"><a href="${url}" target="_blank" rel="noopener">${text}</a></div>`;
}

function placeCard(sel) {
  const isMy = sameAs(sel, state.my);
  const groups = sel.groups;
  const title = sel.kind === 'group' ? `Черга ${sel.group}` : escapeHtml(sel.title);
  const label = isMy ? (sel.kind === 'group' ? '★ Моя черга' : '★ Моя адреса') : sel.kind === 'group' ? 'Черга' : 'Адреса';
  const saveable = sel.kind === 'group' || (sel.kind === 'addr' && sel.street);
  let actions = '';
  if (saveable) {
    actions += isMy
      ? '<button type="button" class="btn" data-act="unsave">Прибрати з моїх</button>'
      : `<button type="button" class="btn primary" data-act="save">☆ Зберегти як ${sel.kind === 'group' ? 'мою чергу' : 'мою адресу'}</button>`;
  }
  if (sel.kind === 'addr') actions += '<button type="button" class="btn" data-act="share">Поділитися</button>';
  if (sel.kind === 'addr' && sel.ll) actions += '<button type="button" class="btn" data-act="zoom">На карті</button>';
  const notes = (sel.notes || []).map((n) => `<div class="note">${n}</div>`).join('');
  const out = sel.kind === 'addr' ? outageAt(sel.street, sel.house) : null;
  const rs = groups.length && (sel.kind === 'addr' || sel.kind === 'group') ? realStatus(groups, sel.street, sel.house) : null;
  return `<article class="card place">
    <div class="card-label">${label}${isMy ? '' : '<button type="button" class="close" data-act="close" aria-label="Закрити">×</button>'}</div>
    <h3>${title}</h3>
    ${sel.kind === 'group' ? '' : badges(groups)}
    ${groups.length ? nowBlock(groups, out, rs) : '<div class="status" data-peek-end><div><div class="status-main">ДТЕК не вказує черги для цієї адреси</div></div></div>'}
    ${groups.length ? schedulePart(groups) : ''}
    ${actions ? `<div class="actions">${actions}</div>` : ''}
    ${residentsBlock(sel)}
    ${groups.length ? liveNotes(groups) : ''}
    ${notifyBlock(sel)}
    ${groups.length ? statsPart(groups, sel) : ''}
    ${notes}
    ${sel.osm || ''}
  </article>`;
}

function streetCard(sel) {
  const f = sel.feature;
  const rows = streetHouses(f).filter((x) => !x.house.startsWith(':')).sort((a, b) => houseCmp(a.house, b.house));
  const chips = rows.map(({ house, groups }) => `<button type="button" data-house="${escapeHtml(house)}" style="--gc:${GROUP_COLORS[groups[0]] || '#999'}">${escapeHtml(house)}<small>${groups.join(', ')}</small></button>`).join('');
  return `<article class="card street">
    <div class="card-label">Вулиця<button type="button" class="close" data-act="close" aria-label="Закрити">×</button></div>
    <h3>${escapeHtml(f.properties.a)}</h3>
    ${badges(f.properties.g)}
    <div data-peek-end class="small" style="margin-top:0">Точне місце цих будинків на карті невідоме, ділянку вулиці визначено ${f.properties.k === 'fit' ? 'за нумерацією сусідніх будинків' : 'приблизно'}. Оберіть будинок, щоб побачити графік:</div>
    <div class="street-houses">${chips}</div>
    ${osmHelp(f.__center, true)}
  </article>`;
}

function myMini() {
  const my = state.my;
  const sel = selFromMy(my);
  if (!sel) return '';
  const st = sel.groups.length ? groupStatus(sel.groups[0]) : null;
  return `<button type="button" class="card mini" data-act="open-my" style="--sc:${st ? st.st.color : '#999'}">
    <span class="dot"></span><span class="txt"><div class="t1">★ ${escapeHtml(sel.kind === 'group' ? `Черга ${sel.group}` : sel.title)}</div>
    <div class="t2">${st ? `${st.main}. ${st.sub.replace(/<[^>]+>/g, '')}` : ''}</div></span><span class="chev">›</span></button>`;
}

/** Short "now" line for a group chip: "немає до 12:30", "є до 15:00". */
function chipStatus(g) {
  const s = groupStatus(g);
  if (s.key === 'none') return { key: 'none', text: 'графіка<br>немає' };
  const word = s.key === 'off' ? 'світла немає' : s.key === 'maybe' ? 'можливе відкл.' : 'світло є';
  const at = s.at == null ? '' : s.at === 48 ? ' до 24:00' : ` до ${s.at > 48 ? 'завтра ' : ''}${hhmm(s.at)}`;
  return { key: s.key, text: `${word}<br>${s.at == null ? 'далі без змін' : at.trim()}` };
}

function groupGrid() {
  return `<div class="group-grid">${GROUPS.map((g) => {
    const c = state.schedule ? chipStatus(g) : null;
    return `<button type="button" class="gchip" data-group="${g}" style="--gc:${GROUP_COLORS[g]}">
      <span class="gname"><i></i>${g}</span>${c ? `<small class="${c.key}">${c.text}</small>` : ''}</button>`;
  }).join('')}</div>`;
}

function emptyCard() {
  const offNow = state.schedule ? GROUPS.filter((g) => groupStatus(g).key === 'off') : [];
  const summary = !state.schedule ? ''
    : offNow.length ? `Зараз за графіком без світла ${offNow.length === 1 ? 'черга' : 'черги'} <b>${offNow.join(', ')}</b>.`
      : 'Зараз за графіком світло є в усіх чергах.';
  return `<article class="card empty">
    <h3${summary ? '' : ' data-peek-end'}>Коли вимкнуть світло у вас?</h3>
    ${summary ? `<p class="now-summary" data-peek-end>${summary}</p>` : ''}
    <p>Введіть свою адресу вгорі або натисніть на свій будинок на карті.</p>
    <p style="margin-bottom:6px">Або оберіть свою чергу, якщо знаєте її:</p>
    ${groupGrid()}
  </article>`;
}

function selFromMy(my) {
  if (!my) return null;
  if (my.kind === 'group') return { kind: 'group', group: my.group, groups: [my.group] };
  if (my.kind === 'addr') return { kind: 'addr', street: my.street, house: my.house, title: `${my.street}, ${my.house}`, groups: groupsOf(my.street, my.house) };
  return null;
}

function renderCards() {
  const el = $('cards');
  if (!state.groupsData) return;
  const sel = state.sel;
  let html = '';
  if (sel) {
    html += sel.kind === 'street' ? streetCard(sel) : placeCard(sel);
    if (state.my && !sameAs(sel, state.my)) html += myMini();
  } else {
    html += state.my ? myMini() : emptyCard();
    html += townStats();
  }
  el.innerHTML = html;
  updatePeek();
  renderLegend();
}

// Folded parts of a card (statistics, news, notifications) stay as the visitor left them when the card redraws.
state.openSecs = new Set();
const isOpen = (k) => (state.openSecs.has(k) ? ' open' : '');
$('cards').addEventListener('toggle', (e) => {
  const k = e.target.dataset?.sec;
  if (!k) return;
  if (e.target.open) state.openSecs.add(k); else state.openSecs.delete(k);
  if (k === 'town' && e.target.open && !e.target.querySelector('.stats-top')) renderCards(); // drawn only when opened
}, true);
$('cards').addEventListener('click', (e) => {
  const b = e.target.closest('[data-act],[data-group],[data-house]');
  if (!b) return;
  const sel = state.sel;
  if (b.dataset.group) { select({ kind: 'group', group: b.dataset.group, groups: [b.dataset.group] }); openSheet(); return; }
  if (b.dataset.house) { selectAddress(sel.feature.properties.a, b.dataset.house, { pan: false }); return; }
  switch (b.dataset.act) {
    case 'close': select(null); break;
    case 'save':
      saveMy(sel.kind === 'group' ? { kind: 'group', group: sel.group } : { kind: 'addr', street: sel.street, house: sel.house });
      toast('Збережено. Наступного разу сайт одразу покаже цей графік.');
      renderCards(); renderInstall(); pushSync(); break;
    case 'unsave': saveMy(null); renderCards(); pushSync(); break;
    case 'push-on': case 'push-off': case 'push-test': case 'push-lead': notifyAction(b.dataset.act, b, sel); break;
    case 'open-my': {
      const my = state.my;
      if (my.kind === 'addr') selectAddress(my.street, my.house); else select(selFromMy(my));
      openSheet(); break;
    }
    case 'zoom': if (sel.ll) { if (MOBILE.matches) closeSheet(); showOnMap(sel.ll, 18); } break;
    case 'share': share(sel); break;
    case 'rep-on': sendReport(sel, 'on'); break;
    case 'rep-off': sendReport(sel, 'off'); break;
    case 'stats-days':
      state.statsDays = Number(b.dataset.days);
      try { localStorage.setItem('svitlo.statsDays', String(state.statsDays)); } catch (err) { /* private mode */ }
      renderCards(); break;
    default:
  }
});

async function share(sel) {
  const url = `${location.origin}${location.pathname}#${encodeURIComponent(`${sel.street}|${sel.house}`)}`;
  const text = `${sel.title}: черга ${sel.groups.join(', ')}`;
  try {
    if (navigator.share) { await navigator.share({ title: 'Світло Бориспіль', text, url }); return; }
    await navigator.clipboard.writeText(url);
    toast('Посилання скопійовано');
  } catch (e) { /* cancelled */ }
}

/* ---------- selection ---------- */

/**
 * Centre a place (point or bounds) in the part of the map the user can see: on phones the search
 * bar covers the top and the bottom sheet the lower part. Runs after the caller has opened or
 * closed the sheet, so it uses the sheet's new height.
 */
function showOnMap(target, zoom) {
  setTimeout(() => {
    const b = Array.isArray(target) ? target : [target.lng, target.lat, target.lng, target.lat];
    let top = 20, bottom = 20;
    if (MOBILE.matches) {
      top = Math.max($('top').offsetHeight, $('mode-float').getBoundingClientRect().bottom) + 20;
      const peek = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--peek'), 10) || 190;
      bottom = (sheet.classList.contains('open') ? sheet.offsetHeight : peek) + 20;
      // A very tall sheet leaves too little map: then aim at the strip above it anyway.
      if (window.innerHeight - top - bottom < 80) bottom = window.innerHeight - top - 80;
    }
    map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: { top, bottom, left: 20, right: 20 }, maxZoom: zoom, duration: 600 });
  }, 0);
}

/** Outline the street segment of the selection (a house placed only on its street line). */
function setSelLine(f) {
  state.selLineFeature = f || null;
  map.getSource('sel-line')?.setData(f ? { type: 'Feature', properties: {}, geometry: f.geometry } : EMPTY_FC);
}

function setSelMarker(ll) {
  if (state.selMarker) { state.selMarker.remove(); state.selMarker = null; }
  setSelLine(null);
  if (ll) state.selMarker = pin('<div class="sel-pin"></div>', ll, 'bottom-left', [0, -4]);
}

function select(sel) {
  state.sel = sel;
  if (sel?.kind === 'group') state.unfocus = false;
  if (!sel || sel.kind === 'group') setSelMarker(null);
  if (sel?.kind === 'addr') history.replaceState(null, '', `#${encodeURIComponent(`${sel.street}|${sel.house}`)}`);
  else if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  renderCards();
  if (String(focusGroups()) !== state.focusKey) restyle();
}

function streetHouses(f) {
  if (f.__houses) return f.__houses;
  const h = String(f.properties.h || '');
  f.__houses = h.split(h.includes('|') ? '|' : ' ').filter(Boolean).map((x) => {
    const i = x.lastIndexOf(':');
    return { house: x.slice(0, i), groups: x.slice(i + 1).split('+') };
  });
  return f.__houses;
}

/** Find a DTEK address on the map: its building, or failing that the street segment it is on. */
function findOnMap(street, house) {
  let found = null, onStreet = null;
  const addr = `${street} ${house}`, base = `${street} ${house.split('/')[0]}`;
  for (const f of state.feats || []) {
    const p = f.properties;
    if (p.q === 'street') {
      if (!onStreet && p.a === street && streetHouses(f).some((x) => x.house === house)) onStreet = f;
      continue;
    }
    if (found) continue;
    const list = p.a.split('; ');
    if (list.includes(addr) || list.includes(base)) found = f;
  }
  return { found, onStreet };
}

async function selectAddress(street, house, { feature = null, pan = true } = {}) {
  const groups = groupsOf(street, house);
  const sel = { kind: 'addr', street, house, title: `${streetLabel(street)}, ${house}`, groups, notes: [] };
  const vil = villageInfo(street);
  const { found, onStreet } = feature ? { found: feature, onStreet: null } : findOnMap(street, house);
  const exact = found && found.properties.q === 'exact';
  if (found) {
    sel.ll = found.__center;
    if (found.properties.sp) sel.notes.push('Номери на цій вулиці розставлено по будинках за порядком, тож це може бути сусідній будинок. Черга на вулиці зазвичай та сама.');
    else if (!exact) sel.notes.push('Розташування будинку на карті приблизне.');
    if (found.properties.src === 'wm') sel.notes.push('Адресу будинку взято з <a href="https://wikimapia.org" target="_blank" rel="noopener">Wikimapia</a> (CC BY-SA).');
    sel.osm = osmHelp(sel.ll, !exact);
  } else if (onStreet) {
    sel.notes.push('Точного місця будинку на карті немає, показано ділянку вулиці.');
    sel.osm = osmHelp(onStreet.__center, true);
  } else if (vil?.merged) {
    sel.notes.push(MERGED_NOTE(vil.name));
  } else {
    sel.notes.push(vil?.c ? `Цього будинку поки немає на карті, показано село ${vil.name}.` : 'Цього будинку поки немає на карті.');
  }
  select(sel);
  if (found) setSelMarker(sel.ll);
  else { setSelMarker(null); if (onStreet) setSelLine(onStreet); }
  if (pan) {
    if (found) showOnMap(sel.ll, Math.max(map.getZoom(), 17));
    else if (onStreet) showOnMap(onStreet.__bbox, 17);
    else if (vil?.c) showOnMap({ lng: vil.c[0], lat: vil.c[1] }, 14);
  }
  if (!exact && !feature) {
    const geo = await geocode(street, house);
    if (geo && state.sel === sel) {
      sel.ll = geo;
      sel.notes = sel.notes.filter((n) => !/приблизн|немає на карті|ділянку вулиці|сусідній будинок/.test(n));
      const b = buildingAt(geo);
      sel.notes.push(b && b !== found
        ? 'Точне місце за даними Visicom. На карті цей будинок поки має іншу або приблизну адресу.'
        : 'Точне місце за даними Visicom.');
      setSelMarker(geo);
      if (pan) showOnMap(geo, 18);
      renderCards();
    }
  }
}

function selectFeature(f) {
  const p = f.properties;
  if (p.q === 'street') {
    select({ kind: 'street', feature: f });
    setSelMarker(null);
    setSelLine(f);
  } else {
    const list = String(p.a).split('; ');
    const split = list.length === 1 ? splitAddress(list[0]) : null;
    if (split && groupsOf(split.street, split.house).length) {
      selectAddress(split.street, split.house, { feature: f, pan: false });
    } else {
      const shown = list.length > 4 ? `${list.slice(0, 4).join('; ')} та ще ${list.length - 4}` : p.a;
      const sel = { kind: 'building', title: shown, groups: p.g, notes: [], ll: f.__center };
      if (p.q !== 'exact') sel.notes.push('Розташування будинку на карті приблизне.');
      if (p.src === 'wm') sel.notes.push('Адресу будинку взято з <a href="https://wikimapia.org" target="_blank" rel="noopener">Wikimapia</a> (CC BY-SA).');
      sel.osm = osmHelp(f.__center, p.q !== 'exact');
      select(sel);
      setSelMarker(f.__center);
    }
  }
  openSheet();
}

/** "вул. Франка 12" → { street: "вул. Франка", house: "12" } using the DTEK street list. */
function splitAddress(a) {
  const streets = state.groupsData?.streets || {};
  let best = null;
  for (const s of Object.keys(streets)) {
    if (a.startsWith(`${s} `) && (!best || s.length > best.length)) best = s;
  }
  if (!best) return null;
  const rest = a.slice(best.length + 1);
  const house = Object.keys(streets[best]).find((h) => h === rest) || Object.keys(streets[best]).find((h) => norm(h) === norm(rest));
  return house ? { street: best, house } : null;
}

/* ---------- legend ---------- */

function renderLegend() {
  const el = $('legend');
  const startCard = !state.sel && !state.my;
  if (state.mode === 'groups' && startCard && !state.focus) {
    // The start card already lists all groups with their colours.
    el.innerHTML = '<div class="lhint lead"><span>Колір будинку означає його чергу, як на картках черг вище. Натисніть будинок, щоб побачити графік.</span></div>';
  } else if (state.mode === 'groups') {
    el.innerHTML = `<div class="lgrid">${GROUPS.map((g) => {
      const ns = slotState(g);
      const cls = state.focus ? (state.focus.includes(g) ? 'solo' : 'off') : '';
      return `<div class="litem ${cls}" role="button" tabindex="0" data-g="${g}" style="--gc:${GROUP_COLORS[g]};--sc:${ns.color}" title="Черга ${g}: зараз ${ns.label.toLowerCase()}">
        <span class="sw"></span>${g}<span class="now"></span></div>`;
    }).join('')}</div>
    <div class="lhint"><span>${state.focus ? `Виділено ${state.focus.length > 1 ? 'черги' : 'чергу'} ${state.focus.join(', ')}, інші сірі.` : 'Колір будинку означає його чергу. Натисніть чергу, щоб виділити лише її. Крапка: зелена, якщо світло зараз є.'}</span>
    ${state.focus ? '<button type="button" data-all>Показати всі</button>' : ''}</div>`;
  } else {
    const n = kyivNow();
    const from = hhmm(nowSlot()), to = hhmm(nowSlot() + 1);
    const rows = [[SLOT.on, 'Світло є'], [SLOT.maybe, 'Можливе відключення'], [SLOT.off, 'Світла немає']];
    if (state.outages.size) rows.push([EMERGENCY, 'Аварійне відключення (поза графіком)']);
    rows.push([NO_DATA, 'Немає графіка']);
    el.innerHTML = rows.map(([s, t]) => `<div class="srow" style="--sc:${s.color}"><i></i>${t}</div>`).join('')
      + `<div class="lhint"><span>Стан на ${from}–${to === '00:00' && n.hour === 23 ? '24:00' : to} за графіком ДТЕК. Якщо ДТЕК повідомляє про аварію за адресою або кілька сусідів відмітили інше, показано те, що є насправді.</span></div>`;
  }
  el.insertAdjacentHTML('beforeend', reportsLegend());
}

$('legend').addEventListener('change', (e) => {
  if (!e.target.matches('[data-reports]')) return;
  reports.show = e.target.checked;
  try { localStorage.setItem(SHOW_REPORTS_KEY, reports.show ? '1' : '0'); } catch (err) { /* private mode */ }
  drawReports();
});
$('legend').addEventListener('click', (e) => {
  if (e.target.closest('label')) return;
  if (e.target.closest('[data-all]')) { state.solo = null; state.unfocus = true; restyle(); return; }
  const it = e.target.closest('.litem');
  if (!it) return;
  state.solo = state.solo === it.dataset.g ? null : it.dataset.g;
  restyle();
});
$('legend').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.closest('.litem')) e.target.click(); });

function setMode(mode) {
  state.mode = mode;
  for (const b of document.querySelectorAll('[data-mode]')) {
    b.classList.toggle('active', b.dataset.mode === mode);
    b.setAttribute('aria-selected', String(b.dataset.mode === mode));
  }
  restyle();
}
for (const b of document.querySelectorAll('[data-mode]')) b.addEventListener('click', () => setMode(b.dataset.mode));

/* ---------- Visicom geocoding (search only, kept in memory) ---------- */

const VISICOM_KEY = (window.SVITLO_CONFIG || {}).VISICOM_KEY || '';
const geoCache = new Map();
if (VISICOM_KEY) $('visicom-credit').hidden = false;

async function geocode(street, house) {
  if (!VISICOM_KEY) return null;
  const { village, street: bareStreet } = splitVillage(street);
  const place = village || 'Бориспіль';
  const text = `${village ? 'Бориспільський район, ' : ''}${place}, ${bareStreet}, ${house}`;
  if (geoCache.has(text)) return geoCache.get(text);
  let result = null;
  try {
    // `text` cannot be combined with `near`/`country` (the API answers 401), so the city goes into the text.
    const url = 'https://api.visicom.ua/data-api/5.0/uk/geocode.json?categories=adr_address&limit=5'
      + `&text=${encodeURIComponent(text)}&key=${encodeURIComponent(VISICOM_KEY)}`;
    const j = await (await fetch(url)).json();
    const feats = Array.isArray(j.features) ? j.features : (j.type === 'Feature' ? [j] : []);
    const wantHouse = norm(house);
    for (const f of feats) {
      const props = Object.values(f.properties || {}).filter((v) => typeof v === 'string').join(' ');
      const c = f.geo_centroid?.coordinates || (f.geometry?.type === 'Point' ? f.geometry.coordinates : null);
      if (!c) continue;
      if (village) {
        // Same-named villages exist elsewhere: keep to the hromada's area.
        if (f.properties?.settlement !== village || c[1] < 50.18 || c[1] > 50.48 || c[0] < 30.88 || c[0] > 31.23) continue;
      } else if (f.properties?.settlement !== 'Бориспіль' && !/Борисп/i.test(props)) continue;
      if (f.properties?.name && norm(f.properties.name) !== wantHouse) continue;
      if (f.properties?.street && !sameStreet(bareStreet, f.properties.street)) continue;
      result = { lat: c[1], lng: c[0] };
      break;
    }
  } catch (e) { /* network or key problem: fall back to the map's own data */ }
  geoCache.set(text, result);
  return result;
}

/** "вул. Камінського Сергія" vs Visicom "Сергія Камінського": compare the words, ignoring order and endings. */
function sameStreet(a, b) {
  const words = (x) => x.toLowerCase().replace(/^(вул|пров|просп|бульв|пл)\.?\s+/, '').split(/[\s\-.]+/)
    .filter((w) => w.length > 1).map((w) => w.slice(0, 5));
  const [wa, wb] = [words(a), words(b)];
  const [small, big] = wa.length <= wb.length ? [wa, wb] : [wb, wa];
  return small.length > 0 && small.every((w) => big.includes(w));
}

/** The map feature (building) that contains a point, if any. */
function buildingAt(ll) {
  let hit = null;
  for (const f of state.feats || []) {
    if (hit || f.geometry.type !== 'Polygon') continue;
    const [w, so, e, n] = f.__bbox;
    if (ll.lng < w || ll.lng > e || ll.lat < so || ll.lat > n) continue;
    const ring = f.geometry.coordinates[0];
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if ((yi > ll.lat) !== (yj > ll.lat) && ll.lng < ((xj - xi) * (ll.lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    if (inside) hit = f;
  }
  return hit;
}

/* ---------- search with suggestions ---------- */

const search = { street: null, items: [], active: -1 };
const qEl = $('q'), suggEl = $('sugg');

function parseQuery(text) {
  if (search.street && text.startsWith(`${search.street},`)) {
    return { street: search.street, house: text.slice(search.street.length + 1).trim() };
  }
  search.street = null;
  const tokens = text.toLowerCase().replace(/,/g, ' ').split(/\s+/).filter(Boolean);
  let house = '';
  if (tokens.length > 1 && /^\d/.test(tokens[tokens.length - 1])) house = tokens.pop();
  return { tokens, house };
}

function matchStreets(tokens) {
  if (!tokens.length) return [];
  const streets = Object.keys(state.groupsData?.streets || {});
  const scored = [];
  for (const s of streets) {
    const words = s.toLowerCase().replace(/[.,()]/g, ' ').split(/[\s-]+/).filter(Boolean);
    let score = 0, ok = true;
    for (const t of tokens) {
      const w = words.findIndex((x) => x.startsWith(t));
      if (w < 0) {
        if (s.toLowerCase().includes(t)) score += 1; else { ok = false; break; }
      } else score += w === 0 ? 2 : 3;
    }
    if (ok) scored.push({ s, score });
  }
  // On equal scores city streets go first, then villages.
  const vil = (x) => (splitVillage(x).village ? 1 : 0);
  return scored.sort((a, b) => b.score - a.score || vil(a.s) - vil(b.s) || streetBare(a.s).localeCompare(streetBare(b.s), 'uk')).slice(0, 8).map((x) => x.s);
}

function houseList(street, prefix) {
  const houses = Object.keys(state.groupsData.streets[street] || {}).filter((h) => !h.startsWith(':'));
  const p = norm(prefix);
  return houses.filter((h) => !p || norm(h).startsWith(p)).sort(houseCmp);
}

function showSugg(html, items) {
  search.items = items; search.active = -1;
  suggEl.innerHTML = html;
  suggEl.hidden = !html;
  qEl.setAttribute('aria-expanded', String(!!html));
}

function updateSugg() {
  const text = qEl.value;
  $('q-clear').hidden = !text;
  if (!state.groupsData || !text.trim()) { showSugg('', []); return; }
  const q = parseQuery(text);
  if (q.street) {
    const houses = houseList(q.street, q.house);
    if (!houses.length) { showSugg(`<li class="info">Будинку «${escapeHtml(q.house)}» на ${escapeHtml(q.street)} немає у списку ДТЕК.</li>`, []); return; }
    const shown = houses.slice(0, 60);
    showSugg(`<li class="info">${escapeHtml(q.street)}: оберіть будинок</li><li class="houses-grid">${shown.map((h, i) => {
      const g = groupsOf(q.street, h)[0];
      return `<button type="button" class="house" data-i="${i}" style="--gc:${GROUP_COLORS[g] || '#bbb'}">${escapeHtml(h)}</button>`;
    }).join('')}${houses.length > shown.length ? `<span class="hint" style="align-self:center;color:var(--muted);font-size:13px">ще ${houses.length - shown.length}, введіть номер</span>` : ''}</li>`,
    shown.map((h) => ({ street: q.street, house: h })));
    return;
  }
  const villages = q.house ? [] : matchVillages(q.tokens);
  const streets = matchStreets(q.tokens).filter((s) => houseList(s, '').length);
  if (!streets.length && !villages.length) { showSugg('<li class="info">Вулицю не знайдено у списку ДТЕК. Спробуйте іншу частину назви.</li>', []); return; }
  // "Франка 12" straight to the house when the street is unambiguous.
  if (q.house && streets.length >= 1) {
    const exact = streets.map((s) => ({ s, h: Object.keys(state.groupsData.streets[s]).find((x) => norm(x) === norm(q.house)) })).filter((x) => x.h);
    if (exact.length) {
      showSugg(exact.slice(0, 6).map((x, i) => `<li role="option" data-i="${i}">${escapeHtml(x.s)}, <b>${escapeHtml(x.h)}</b><span class="hint">черга ${groupsOf(x.s, x.h).join(', ') || '—'}</span></li>`).join(''),
        exact.slice(0, 6).map((x) => ({ street: x.s, house: x.h })));
      return;
    }
  }
  const vItems = villages.map((v) => ({ village: v }));
  showSugg(vItems.map((x, i) => {
    const info = state.meta?.villages?.[x.village] || {};
    return `<li role="option" data-i="${i}">с. ${escapeHtml(x.village)}<span class="hint">${info.merged && !info.c ? 'лише пошук вулиць' : info.merged ? 'на карті без будинків' : 'показати на карті'}</span></li>`;
  }).join('') + streets.map((s, i) => `<li role="option" data-i="${i + vItems.length}">${escapeHtml(streetLabel(s))}<span class="hint">${houseList(s, '').length} буд.</span></li>`).join(''),
    [...vItems, ...streets.map((s) => ({ street: s }))]);
}

/** Villages of the hromada whose name matches every word typed ("глиб", "мала ст"). */
function matchVillages(tokens) {
  if (!tokens.length) return [];
  const t = tokens.filter((x) => x !== 'с.' && x !== 'с' && x !== 'село');
  if (!t.length) return [];
  return Object.keys(state.meta?.villages || {}).filter((v) => {
    const words = v.toLowerCase().split(/[\s-]+/);
    return t.every((x) => words.some((w) => w.startsWith(x)));
  }).sort((a, b) => a.localeCompare(b, 'uk')).slice(0, 3);
}

function pickVillage(name) {
  const info = state.meta?.villages?.[name] || {};
  if (info.c) {
    showSugg('', []);
    qEl.blur();
    showOnMap({ lng: info.c[0], lat: info.c[1] }, 14);
    toast(info.merged ? `Село ${name}. Будинків на карті немає: ДТЕК об'єднує однойменні села. Знайдіть свою вулицю в пошуку` : `Село ${name}. Введіть вулицю, щоб знайти свій будинок`);
  } else {
    toast(info.merged ? `${name}: ДТЕК об'єднує однойменні села, тож на карті цих адрес немає. Знайдіть свою вулицю в пошуку` : `Села ${name} поки немає на карті`);
  }
  qEl.value = `${name} `;
  if (!info.c) { qEl.focus(); updateSugg(); }
}

function pick(item) {
  if (!item) return;
  if (item.village) { pickVillage(item.village); return; }
  if (item.house) {
    qEl.value = `${item.street}, ${item.house}`;
    search.street = item.street;
    showSugg('', []);
    qEl.blur();
    selectAddress(item.street, item.house);
    openSheet();
  } else {
    search.street = item.street;
    qEl.value = `${item.street}, `;
    qEl.focus();
    updateSugg();
  }
}

qEl.addEventListener('input', updateSugg);
qEl.addEventListener('focus', () => { if (qEl.value) updateSugg(); });
qEl.addEventListener('keydown', (e) => {
  const n = search.items.length;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!n) return;
    e.preventDefault();
    search.active = (search.active + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
    suggEl.querySelectorAll('[data-i]').forEach((el) => el.classList.toggle('active', Number(el.dataset.i) === search.active));
  } else if (e.key === 'Escape') {
    showSugg('', []);
  }
});
$('search').addEventListener('submit', (e) => {
  e.preventDefault();
  if (search.active >= 0) { pick(search.items[search.active]); return; }
  const q = parseQuery(qEl.value);
  if (q.street) {
    const h = houseList(q.street, q.house);
    const exact = h.find((x) => norm(x) === norm(q.house));
    if (exact) { pick({ street: q.street, house: exact }); return; }
  }
  if (search.items.length === 1) pick(search.items[0]);
});
suggEl.addEventListener('mousedown', (e) => e.preventDefault()); // keep focus in the input
suggEl.addEventListener('click', (e) => {
  e.stopPropagation(); // the clicked element is replaced, so the outside-click handler must not see it
  const el = e.target.closest('[data-i]');
  if (el) pick(search.items[Number(el.dataset.i)]);
});
document.addEventListener('click', (e) => { if (!e.target.closest('#search')) showSugg('', []); });
$('q-clear').addEventListener('click', () => { qEl.value = ''; search.street = null; updateSugg(); qEl.focus(); });

/* ---------- geolocation: "which building am I in" ---------- */

$('locate').addEventListener('click', () => {
  if (!navigator.geolocation) { toast('Браузер не дає визначити місце'); return; }
  $('locate').classList.add('busy');
  navigator.geolocation.getCurrentPosition((pos) => {
    $('locate').classList.remove('busy');
    const ll = { lat: pos.coords.latitude, lng: pos.coords.longitude };
    if (state.meMarker) state.meMarker.remove();
    state.meMarker = pin('<div class="me-pin"></div>', ll, 'center');
    showOnMap(ll, 18);
    let hit = buildingAt(ll);
    if (!hit) {
      let best = 60;
      for (const f of state.feats || []) {
        if (f.properties.q === 'street') continue;
        const d = distM(ll, f.__center);
        if (d < best) { best = d; hit = f; }
      }
    }
    if (hit) selectFeature(hit);
    else toast('Поруч немає будинків з чергою. Знайдіть адресу через пошук.');
  }, () => {
    $('locate').classList.remove('busy');
    toast('Не вдалося визначити місце. Дозвольте доступ до геолокації.');
  }, { enableHighAccuracy: true, timeout: 15000 });
});

/* ---------- bottom sheet (phones) ---------- */

const sheet = $('sheet');
function openSheet() { if (MOBILE.matches) { sheet.classList.add('open'); sheet.classList.remove('peek'); } }
function closeSheet() { sheet.classList.remove('open'); sheet.classList.add('peek'); $('sheet-body').scrollTop = 0; }

// Dragging the sheet: it follows the finger and snaps open or collapsed on release, by where it
// was let go and how fast it was moving. Works from the handle, from the collapsed sheet, and from
// the open sheet when its content is scrolled to the top (pulling down then collapses it).
const drag = { y0: null, active: false, base: 0, ty: 0, v: 0, lastY: 0, lastT: 0, endedAt: 0 };
const peekOffset = () => sheet.offsetHeight - (parseInt(getComputedStyle(document.documentElement).getPropertyValue('--peek'), 10) || 190);

sheet.addEventListener('touchstart', (e) => {
  if (!MOBILE.matches || e.touches.length !== 1) { drag.y0 = null; return; }
  const open = sheet.classList.contains('open');
  const inBody = !!e.target.closest('#sheet-body');
  // Inside the open sheet, a touch on scrolled content just scrolls it.
  if (open && inBody && $('sheet-body').scrollTop > 0) { drag.y0 = null; return; }
  drag.y0 = drag.lastY = e.touches[0].clientY;
  drag.lastT = e.timeStamp;
  drag.v = 0;
  drag.active = false;
  drag.fromOpenBody = open && inBody;
  drag.base = open ? 0 : peekOffset();
}, { passive: true });

sheet.addEventListener('touchmove', (e) => {
  if (drag.y0 == null) return;
  const y = e.touches[0].clientY, dy = y - drag.y0;
  if (!drag.active) {
    if (Math.abs(dy) < 6) return;
    // In the open sheet an upward swipe scrolls the content instead.
    if (drag.fromOpenBody && dy < 0) { drag.y0 = null; return; }
    drag.active = true;
    sheet.classList.add('dragging');
  }
  e.preventDefault();
  const max = peekOffset();
  let ty = drag.base + dy;
  if (ty < 0) ty /= 4; // a little resistance past the ends
  else if (ty > max) ty = max + (ty - max) / 4;
  drag.ty = ty;
  sheet.style.transform = `translateY(${ty}px)`;
  const dt = e.timeStamp - drag.lastT;
  if (dt > 0) drag.v = 0.8 * ((y - drag.lastY) / dt) + 0.2 * drag.v;
  drag.lastY = y; drag.lastT = e.timeStamp;
}, { passive: false });

function endDrag() {
  if (drag.y0 == null) return;
  drag.y0 = null;
  if (!drag.active) return;
  drag.active = false;
  drag.endedAt = Date.now();
  sheet.classList.remove('dragging');
  sheet.style.transform = '';
  // A flick decides by its direction; a slow drag by whether it passed the middle.
  const open = drag.v < -0.35 ? true : drag.v > 0.35 ? false : drag.ty < peekOffset() / 2;
  if (open) openSheet(); else closeSheet();
}
sheet.addEventListener('touchend', endDrag);
sheet.addEventListener('touchcancel', endDrag);
$('handle').addEventListener('click', () => {
  if (Date.now() - drag.endedAt < 400) return;
  if (sheet.classList.contains('open')) closeSheet(); else openSheet();
});
// Tapping the collapsed sheet opens it.
$('sheet-body').addEventListener('click', (e) => {
  if (Date.now() - drag.endedAt < 400) return;
  if (sheet.classList.contains('peek') && MOBILE.matches && !e.target.closest('button,a,[role=button]')) openSheet();
});

/** On phones the collapsed sheet shows the first card up to its status line. */
function updatePeek() {
  const end = $('cards').querySelector('[data-peek-end]') || $('cards').firstElementChild;
  let peek = 150;
  if (end) {
    const top = sheet.getBoundingClientRect().top;
    const h = end.getBoundingClientRect().bottom - top + $('sheet-body').scrollTop + 14;
    peek = Math.round(h);
  }
  peek = Math.max(120, Math.min(peek, Math.round(window.innerHeight * 0.5)));
  document.documentElement.style.setProperty('--peek', `${peek}px`);
}

function layoutTop() {
  document.documentElement.style.setProperty('--top-h', `${$('top').offsetHeight}px`);
}
window.addEventListener('resize', () => { layoutTop(); updatePeek(); });

/* ---------- residents' reports: "is there power now?" ---------- */

// Reports go to a small free Cloudflare Worker (see worker/). No account, no personal data:
// the browser keeps a random device id, the server keeps only salted hashes for 3 hours.
const REPORTS_URL = String((window.SVITLO_CONFIG || {}).REPORTS_URL || '').replace(/\/$/, '');
const DEV_KEY = 'svitlo.dev', VOTES_KEY = 'svitlo.votes', SHOW_REPORTS_KEY = 'svitlo.reports';
const reports = { byAddr: new Map(), groups: {}, windowMin: 120, loaded: false, layer: null, pos: new Map(), busy: false, show: true };
try { reports.show = localStorage.getItem(SHOW_REPORTS_KEY) !== '0'; } catch (e) { /* private mode */ }

function deviceId() {
  const make = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`);
  try {
    let d = localStorage.getItem(DEV_KEY);
    if (!d) { d = make(); localStorage.setItem(DEV_KEY, d); }
    return d;
  } catch (e) {
    reports.dev = reports.dev || make();
    return reports.dev;
  }
}

/** This device's own recent votes, to show which button was pressed. */
function myVotes() {
  try { return JSON.parse(localStorage.getItem(VOTES_KEY)) || {}; } catch (e) { return {}; }
}
function saveVote(key, status) {
  const v = myVotes();
  const old = Date.now() - reports.windowMin * 60000;
  for (const k of Object.keys(v)) if (v[k].t < old) delete v[k];
  v[key] = { s: status, t: Date.now() };
  try { localStorage.setItem(VOTES_KEY, JSON.stringify(v)); } catch (e) { /* private mode */ }
}
function myVote(key) {
  const v = myVotes()[key];
  return v && v.t > Date.now() - reports.windowMin * 60000 ? v.s : null;
}

async function loadReports(fresh = false) {
  if (!REPORTS_URL) return;
  try {
    const r = await fetch(`${REPORTS_URL}/reports`, fresh ? { cache: 'no-cache' } : {});
    if (!r.ok) throw new Error(r.status);
    const j = await r.json();
    reports.byAddr = new Map((j.addresses || []).map((a) => [`${a.s}|${a.h}`, a]));
    reports.groups = j.groups || {};
    reports.windowMin = j.windowMin || 120;
    reports.recentMin = j.recentMin || 45;
    reports.loaded = true;
    reports.error = false;
  } catch (e) {
    reports.error = true;
  }
  drawReports();
  if (state.mode === 'now') restyle(); else renderLegend();
  if (state.sel && (state.sel.kind === 'addr' || state.sel.kind === 'group')) renderCards();
}

/** Where an address's report goes on the map: its building, or the middle of its street segment. */
function reportPos(street, house) {
  const key = `${street}|${house}`;
  if (!reports.pos.has(key)) {
    const { found, onStreet } = findOnMap(street, house);
    reports.pos.set(key, found ? found.__center : onStreet ? onStreet.__center : null);
  }
  return reports.pos.get(key);
}

function drawReports() {
  if (!state.feats) return;
  for (const m of reports.markers || []) m.remove();
  reports.markers = [];
  if (!reports.show || map.getZoom() < 13) return;
  for (const a of reports.byAddr.values()) {
    const ll = reportPos(a.s, a.h);
    if (!ll) continue;
    const n = a.on + a.off;
    const age = (Date.now() - new Date(a.last)) / 60000;
    const html = `<div class="rp ${a.lastStatus}${age > 60 ? ' old' : ''}">${a.lastStatus === 'on' ? '💡' : '✕'}${n > 1 ? `<b>${n}</b>` : ''}</div>`;
    const m = pin(html, ll, 'top', [0, 2]);
    const el = m.getElement();
    el.title = `${a.s}, ${a.h}: ${a.lastStatus === 'on' ? 'є світло' : 'немає світла'}, ${ago(a.last)}`;
    el.style.pointerEvents = 'auto';
    el.addEventListener('click', (e) => { e.stopPropagation(); selectAddress(a.s, a.h, { pan: false }); openSheet(); });
    reports.markers.push(m);
  }
}

const countWord = (n) => (n % 10 === 1 && n % 100 !== 11 ? 'відмітка' : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? 'відмітки' : 'відміток');

function reportLine(x) {
  const n = x.on + x.off;
  return `<b>${x.lastStatus === 'on' ? 'є світло' : 'немає світла'}</b> (${ago(x.last)})${n > 1 ? `; усього ${n} ${countWord(n)}: є ${x.on}, немає ${x.off}` : ''}`;
}

/** Card block: what residents report, and the two buttons. */
function residentsBlock(sel) {
  if (!REPORTS_URL) return '';
  const hours = Math.round(reports.windowMin / 60);
  const a = sel.street ? reports.byAddr.get(`${sel.street}|${sel.house}`) : null;
  // A group line is worth showing only when other houses of the group have reports too.
  const groupLines = sel.groups.filter((g) => reports.groups[g] && (!a || reports.groups[g].on + reports.groups[g].off > a.on + a.off))
    .map((g) => `<div class="res-line">Черга ${g} загалом: ${reportLine(reports.groups[g])}</div>`).join('');
  if (sel.kind === 'group') {
    return `<div class="residents"><div class="res-head">Що кажуть мешканці</div>
      ${groupLines || `<div class="res-line">За ${hours} год відміток від мешканців цієї черги немає.</div>`}</div>`;
  }
  if (sel.kind !== 'addr' || !sel.street || !sel.groups.length) return '';
  const key = `${sel.street}|${sel.house}`;
  const mine = myVote(key);
  const here = a ? `<div class="res-line res-main ${a.lastStatus}">Сусіди з цього будинку: ${reportLine(a)}</div>`
    : reports.error ? '<div class="res-line">Не вдалося завантажити відмітки.</div>' : '';
  return `<div class="residents">
    <div class="res-head">Ви тут живете? Чи є у вас світло?</div>
    <div class="res-btns">
      <button type="button" class="rbtn on${mine === 'on' ? ' mine' : ''}" data-act="rep-on" ${reports.busy ? 'disabled' : ''}>💡 Є світло</button>
      <button type="button" class="rbtn off${mine === 'off' ? ' mine' : ''}" data-act="rep-off" ${reports.busy ? 'disabled' : ''}>✕ Немає світла</button>
    </div>
    ${here}${groupLines}
    <div class="small">${mine ? 'Дякуємо, відмітку враховано. Світло змінилося? Натисніть іншу кнопку. ' : ''}Відмітку побачать сусіди протягом ${hours} год. Анонімно, без реєстрації.</div>
  </div>`;
}

async function sendReport(sel, status) {
  if (reports.busy || !sel?.street) return;
  reports.busy = true;
  renderCards();
  try {
    const r = await fetch(`${REPORTS_URL}/report`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ street: sel.street, house: sel.house, status, device: deviceId() }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) toast(j.error || 'Не вдалося надіслати відмітку');
    else {
      const key = `${sel.street}|${sel.house}`;
      saveVote(key, status);
      if (j.address) reports.byAddr.set(key, j.address);
      toast('Дякуємо! Вашу відмітку видно на карті.');
    }
  } catch (e) {
    toast('Немає зв\'язку із сервером відміток, спробуйте ще раз');
  }
  reports.busy = false;
  drawReports();
  renderCards();
  setTimeout(() => loadReports(true), 1500);
}

function reportsLegend() {
  if (!REPORTS_URL) return '';
  const list = [...reports.byAddr.values()];
  const on = list.filter((a) => a.lastStatus === 'on').length, off = list.length - on;
  const hours = Math.round(reports.windowMin / 60);
  const stat = !reports.loaded ? (reports.error ? 'не вдалося завантажити' : 'завантаження…')
    : list.length ? `${list.length} ${houseWord(list.length)}, 💡 ${on}, ✕ ${off}` : 'поки немає';
  return `<label class="rtoggle"><input type="checkbox" data-reports ${reports.show ? 'checked' : ''}>
    <span>Показувати відмітки сусідів (💡 є світло, ✕ немає) <span class="meta">за ${hours} год: ${stat}</span></span></label>`;
}

/* ---------- real status: residents' reports and Telegram on top of the DTEK schedule ---------- */

// The schedule says what should happen; residents and Telegram say what is happening. A status from them
// needs agreement, so one person can't flip it: 2+ recent marks in one building with a majority, or 3+
// buildings of the group leaning the same way and outnumbering the others.
const GROUP_MIN_HOUSES = 3;
const TG_MIN = 90; // a Telegram emergency post counts for this long

/** Recent marks of one building: 'on' / 'off' when 2+ agree and outnumber the rest. */
function houseVerdict(a) {
  const r = a?.r;
  if (!r) return null;
  if (r.off >= 2 && r.off > r.on) return 'off';
  if (r.on >= 2 && r.on > r.off) return 'on';
  return null;
}

/** Which way one building leans on its recent marks (a single mark counts here). */
function houseLean(a) {
  const r = a.r;
  if (!r || r.on + r.off === 0) return null;
  return r.off > r.on ? 'off' : r.on > r.off ? 'on' : a.lastStatus;
}

function groupVerdicts() {
  const per = {};
  for (const a of reports.byAddr.values()) {
    const lean = houseLean(a);
    if (!lean) continue;
    for (const g of a.g) {
      const x = per[g] || (per[g] = { on: 0, off: 0, at: { on: '', off: '' } });
      x[lean] += 1;
      if (a.last > x.at[lean]) x.at[lean] = a.last;
    }
  }
  const out = {};
  for (const [g, x] of Object.entries(per)) {
    for (const s of ['off', 'on']) {
      const other = s === 'off' ? 'on' : 'off';
      if (x[s] >= GROUP_MIN_HOUSES && x[s] > x[other]) out[g] = { status: s, n: x[s], at: x.at[s] };
    }
  }
  return out;
}

/** Latest Telegram emergency post (last TG_MIN minutes) about one of these groups or this street. */
function tgSignal(groups, street) {
  // Telegram channels write about the city: a village street only counts when the village is named too.
  const village = street ? splitVillage(street).village : null;
  const bare = street ? streetBare(street).toLowerCase() : '';
  const since = Date.now() - TG_MIN * 60000;
  for (const p of state.live?.posts || []) {
    if (p.kind !== 'emergency' || new Date(p.date) < since) continue;
    const text = String(p.text || '').toLowerCase();
    const named = bare.length >= 4 && text.includes(bare) && (!village || text.includes(village.toLowerCase().slice(0, 5)));
    if ((p.groups || []).some((g) => groups.includes(g)) || named) return p;
  }
  return null;
}

/** What residents and Telegram say about a place right now, or null. */
function realStatus(groups, street = null, house = null) {
  const mins = reports.recentMin || 45;
  if (street) {
    const a = reports.byAddr.get(`${street}|${house}`);
    const hv = houseVerdict(a);
    if (hv) {
      const n = a.r[hv];
      return { status: hv, src: 'house', at: a.last, sub: `${n} ${countWord(n)} мешканців цього будинку за ${mins} хв` };
    }
  }
  const cands = [];
  const gv = groupVerdicts();
  for (const g of groups) {
    const v = gv[g];
    if (v) cands.push({ status: v.status, src: 'group', at: v.at, sub: `відмітки мешканців ${v.n} будинків черги ${g} за ${mins} хв` });
  }
  const tg = tgSignal(groups, street);
  if (tg) cands.push({ status: 'off', src: 'tg', at: tg.date, sub: `${escapeHtml(tg.source)}: «${escapeHtml(clip(String(tg.text).replace(/\s+/g, ' '), 110))}»`, url: tg.url });
  cands.sort((x, y) => (y.at > x.at ? 1 : -1));
  return cands[0] || null;
}

/** Colour of a set of groups in "power now" mode: real status if there is one, else the schedule. */
function nowColor(groups) {
  const rs = realStatus(groups);
  return rs ? SLOT[rs.status].color : worstNow(groups).color;
}

/** Headline and source line for what residents or Telegram say right now. */
function realInfo(rs) {
  const likely = rs.src === 'tg' || rs.src === 'group';
  const main = rs.status === 'off' ? (likely ? 'Ймовірно, світла немає' : 'Світла немає') : (likely ? 'Ймовірно, світло є' : 'Світло є');
  const who = rs.src === 'tg' ? 'Telegram' : 'Мешканці';
  const text = `${rs.url ? `<a href="${escapeHtml(rs.url)}" target="_blank" rel="noopener">${rs.sub}</a>` : rs.sub}, ${ago(rs.at)}`;
  return { main, who, text };
}

/* ---------- app on the phone: install, offline, notifications before an outage ---------- */

// The site works as an app: icon on the home screen, opens without internet with the last saved
// data (sw.js), and can warn 15/30/60 minutes before an outage at "my" address, and tell about an
// emergency outage DTEK shows for "my" house. Notifications come
// through the browser's own push service from the reports worker (worker/src/push.js), so they
// arrive also when the site is closed. On iPhone and iPad this works only from the home screen icon.
const PUSH_KEY = 'svitlo.push', INSTALL_KEY = 'svitlo.install';
const ua = navigator.userAgent;
const IOS = /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
const STANDALONE = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const PUSH_OK = !!REPORTS_URL && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const app = { reg: null, prompt: null, push: (() => { try { return JSON.parse(localStorage.getItem(PUSH_KEY)) || null; } catch (e) { return null; } })(), busy: false };

const swReady = ('serviceWorker' in navigator && location.protocol !== 'file:')
  ? navigator.serviceWorker.register('sw.js').then((r) => { app.reg = r; return navigator.serviceWorker.ready; }).catch(() => null)
  : Promise.resolve(null);

function savePush(v) {
  app.push = v;
  try { v ? localStorage.setItem(PUSH_KEY, JSON.stringify(v)) : localStorage.removeItem(PUSH_KEY); } catch (e) { /* private mode */ }
}

async function pushApi(op, body) {
  const r = await fetch(`${REPORTS_URL}/push/${op}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Помилка сервера (${r.status})`);
  return j;
}

/** Groups notifications should follow: the saved address or group. */
const myGroups = () => (selFromMy(state.my)?.groups || []).slice(0, 3);
/** The saved house, for emergency outages. A saved group has none. */
const myHouse = () => (state.my?.kind === 'addr' && state.my.street && state.my.house ? { street: state.my.street, house: state.my.house } : {});
const pushKeyOf = (p) => [p?.groups?.join(), p?.street || '', p?.house || ''].join('|');

async function pushSubscribe(lead) {
  const groups = myGroups();
  if (!groups.length) throw new Error('Спершу збережіть адресу або чергу');
  const reg = await swReady;
  if (!reg) throw new Error('Браузер не дозволив запустити фонову частину сайту');
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    const { key } = await (await fetch(`${REPORTS_URL}/push/key`)).json();
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  }
  const house = myHouse();
  await pushApi('subscribe', { subscription: sub.toJSON(), groups, lead, ...house });
  savePush({ endpoint: sub.endpoint, groups, lead, ...house });
}

async function pushOff() {
  const reg = await swReady;
  const sub = reg && await reg.pushManager.getSubscription();
  const endpoint = sub?.endpoint || app.push?.endpoint;
  savePush(null);
  if (endpoint) pushApi('unsubscribe', { endpoint }).catch(() => {});
  if (sub) await sub.unsubscribe().catch(() => {});
}

/** Keeps the server in step: new "my" address, a group DTEK changed, a new push address. */
async function pushSync() {
  if (!app.push || !PUSH_OK) return;
  if (Notification.permission !== 'granted' || !myGroups().length) { await pushOff(); renderCards(); return; }
  const reg = await swReady;
  const sub = reg && await reg.pushManager.getSubscription();
  if (sub && sub.endpoint === app.push.endpoint && pushKeyOf({ groups: myGroups(), ...myHouse() }) === pushKeyOf(app.push)) return;
  try { await pushSubscribe(app.push.lead); } catch (e) { /* next visit */ }
  renderCards();
}

/** Card block for the shown address or group. */
function notifyBlock(sel) {
  if (!REPORTS_URL || !sel.groups?.length || !['addr', 'group'].includes(sel.kind) || (sel.kind === 'addr' && !sel.street)) return '';
  const isMy = sameAs(sel, state.my);
  const on = app.push && isMy;
  if (app.push && !isMy) return ''; // notifications already follow another address
  const head = '';
  let inner;
  if (IOS && !STANDALONE) {
    inner = `<div class="small">На iPhone сповіщення працюють лише із застосунку. Натисніть «Поділитися» <span class="ios-share" aria-hidden="true"></span> у Safari,
      потім «На початковий екран», відкрийте «Світло» з іконки й увімкніть сповіщення там.</div>`;
  } else if (!PUSH_OK) {
    inner = '<div class="small">Цей браузер не вміє показувати сповіщення від сайтів. Спробуйте Chrome, Edge, Firefox або Safari.</div>';
  } else if (Notification.permission === 'denied') {
    inner = '<div class="small">Сповіщення для цього сайту заборонені в налаштуваннях браузера. Дозвольте їх там і оновіть сторінку.</div>';
  } else {
    const lead = app.push?.lead || app.leadPick || 30;
    const seg = `<div class="seg nt-lead" role="radiogroup" aria-label="За скільки попередити">${[15, 30, 60].map((m) => `<button type="button" data-act="push-lead" data-lead="${m}" role="radio" aria-checked="${m === lead}" class="${m === lead ? 'active' : ''}">${m === 60 ? '1 год' : `${m} хв`}</button>`).join('')}</div>`;
    const emerg = sel.kind === 'addr'
      ? 'Також повідомимо, коли ДТЕК покаже аварійне вимкнення за цією адресою, змінить час увімкнення або вимкнення закінчиться (дані оновлюємо кожні 30 хв).'
      : 'Про аварійні вимкнення повідомляємо лише для збереженої адреси: знайдіть свій будинок і увімкніть сповіщення там.';
    inner = on
      ? `<div class="nt-on">Увімкнено: за ${lead === 60 ? '1 год' : `${lead} хв`} до вимкнення ${sel.groups.length > 1 ? 'черг' : 'черги'} ${sel.groups.join(', ')} за графіком ДТЕК${sel.kind === 'addr' ? ' і про аварійні вимкнення за адресою' : ''}.</div>
        <div class="nt-row">${seg}</div>
        <div class="actions"><button type="button" class="btn" data-act="push-test" ${app.busy ? 'disabled' : ''}>Перевірити</button><button type="button" class="btn" data-act="push-off" ${app.busy ? 'disabled' : ''}>Вимкнути</button></div>`
      : `<div class="nt-row"><span class="small" style="margin:0">За скільки:</span>${seg}</div>
        <div class="actions"><button type="button" class="btn primary" data-act="push-on" ${app.busy ? 'disabled' : ''}>Увімкнути сповіщення</button></div>
        ${isMy ? '' : `<div class="small">${sel.kind === 'group' ? 'Черга' : 'Адреса'} збережеться як «моя».</div>`}`;
    inner += `<div class="small">${emerg}</div>
      <div class="small">Сповіщення приходять, навіть коли сайт закритий${MOBILE.matches ? '' : ' (на комп’ютері, поки браузер запущений)'}.</div>`;
  }
  return `<details class="fold notify${on ? ' is-on' : ''}" data-sec="notify"${on ? '' : isOpen('notify')}${on ? ' open' : ''}><summary>🔔 Попередити перед вимкненням${on ? ' <span>увімкнено</span>' : ''}</summary>${head}${inner}</details>`;
}

async function notifyAction(act, b, sel) {
  if (app.busy) return;
  if (act === 'push-lead') {
    const lead = Number(b.dataset.lead);
    if (!app.push) { app.leadPick = lead; b.parentElement.querySelectorAll('button').forEach((x) => { x.classList.toggle('active', x === b); x.setAttribute('aria-checked', x === b); }); return; }
    if (lead === app.push.lead) return;
  }
  app.busy = true; renderCards();
  try {
    if (act === 'push-on' || act === 'push-lead') {
      if (act === 'push-on' && !sameAs(sel, state.my)) {
        saveMy(sel.kind === 'group' ? { kind: 'group', group: sel.group } : { kind: 'addr', street: sel.street, house: sel.house });
      }
      if (Notification.permission !== 'granted' && await Notification.requestPermission() !== 'granted') {
        throw new Error('Без дозволу на сповіщення попередити не вийде');
      }
      await pushSubscribe(act === 'push-lead' ? Number(b.dataset.lead) : (app.leadPick || 30));
      toast(act === 'push-on' ? 'Готово. Натисніть «Перевірити», щоб отримати пробне сповіщення.' : 'Збережено');
    } else if (act === 'push-off') {
      await pushOff();
      toast('Сповіщення вимкнено');
    } else if (act === 'push-test') {
      await pushApi('test', { endpoint: app.push.endpoint });
      toast('Надіслано. Сповіщення має з’явитися за кілька секунд.');
    }
  } catch (e) {
    toast(e.message && !/fetch/i.test(e.message) ? e.message : 'Немає зв’язку із сервером, спробуйте ще раз');
  }
  app.busy = false; renderCards();
}

/** Card under the address: how to put the site on the home screen. Shown to returning visitors. */
function renderInstall() {
  const el = $('install');
  let dismissed = 0, visits = 0;
  try {
    dismissed = Number(localStorage.getItem(INSTALL_KEY)) || 0;
    visits = Number(localStorage.getItem('svitlo.visits')) || 0;
  } catch (e) { /* private mode */ }
  const can = !STANDALONE && (app.prompt || (IOS && MOBILE.matches));
  const show = can && Date.now() - dismissed > 30 * 86400000 && (state.my || visits >= 2);
  el.hidden = !show;
  if (!show) return;
  el.innerHTML = `<div class="install-card">
    <img src="icons/icon-192.png" alt="" width="44" height="44">
    <div class="txt"><b>Світло на екрані телефона</b>
      <div>${app.prompt ? 'Додайте іконку: сайт відкриватиметься одразу з вашою адресою, навіть без інтернету.'
        : 'Натисніть «Поділитися» <span class="ios-share" aria-hidden="true"></span> у Safari, потім «На початковий екран».'}</div>
      <div class="actions">${app.prompt ? '<button type="button" class="btn primary" data-act="install">Встановити</button>' : ''}
        <button type="button" class="btn" data-act="install-later">Не зараз</button></div>
    </div></div>`;
}

$('install').addEventListener('click', async (e) => {
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'install' && app.prompt) {
    app.prompt.prompt();
    const { outcome } = await app.prompt.userChoice.catch(() => ({}));
    app.prompt = null;
    if (outcome !== 'accepted') try { localStorage.setItem(INSTALL_KEY, String(Date.now())); } catch (err) { /* private mode */ }
    renderInstall();
  } else if (act === 'install-later') {
    try { localStorage.setItem(INSTALL_KEY, String(Date.now())); } catch (err) { /* private mode */ }
    renderInstall();
  }
});
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); app.prompt = e; renderInstall(); });
window.addEventListener('appinstalled', () => { app.prompt = null; renderInstall(); toast('Встановлено. Шукайте «Світло» серед застосунків.'); });

function updateOnline() {
  const off = !navigator.onLine;
  $('offline').hidden = !off;
  if (off) {
    const at = state.live?.updated || state.meta?.groupsUpdated;
    $('offline').textContent = `Немає інтернету. Показано збережені дані${at ? ` (${ago(at)})` : ''}`;
  }
}
window.addEventListener('online', () => { updateOnline(); loadSchedule().then((s) => { if (s) { state.schedule = s; refresh(); renderStatus(); } }); });
window.addEventListener('offline', updateOnline);

// The browser bar follows the site's own light/dark choice, not only the system one.
new MutationObserver(() => {
  const c = document.documentElement.dataset.theme === 'dark' ? '#121419' : '#ffffff';
  document.querySelectorAll('meta[name=theme-color]').forEach((m) => { m.content = c; });
}).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => { if (e.data?.type === 'push-resync' && app.push) { app.push.endpoint = ''; pushSync(); } });
}
try { localStorage.setItem('svitlo.visits', String((Number(localStorage.getItem('svitlo.visits')) || 0) + 1)); } catch (e) { /* private mode */ }

/* ---------- loading ---------- */

/** Live data (see LIVE_URL); sets state.live and the outage index. Returns its schedule, or null. */
async function loadLive() {
  try {
    const r = await fetch(`${LIVE_URL}?t=${Math.floor(Date.now() / 60000)}`, { cache: 'no-cache' });
    if (!r.ok) return null;
    const j = await r.json();
    if (Date.now() - new Date(j.updated).getTime() > LIVE_MAX_AGE) {
      // Too old: outages in it may be long over. Drop it (also an older copy loaded earlier).
      state.live = null; state.liveStale = j.updated; state.outages = new Map();
      renderNews();
      return null;
    }
    state.live = j; state.liveStale = null;
    indexOutages();
    renderNews();
    return j.schedule?.fact && j.schedule?.preset ? { ...j.schedule, from: `live:${j.schedule.from}` } : null;
  } catch (e) {
    return null;
  }
}

async function loadSchedule() {
  const live = await loadLive();
  if (live) return live;
  for (const url of SCHEDULE_URLS) {
    try {
      const r = await fetch(url, { cache: 'no-cache' });
      if (!r.ok) continue;
      const j = await r.json();
      if (j.fact && j.preset) return { ...j, from: url };
    } catch (e) { /* try next */ }
  }
  return null;
}

function villagesLine(v) {
  if (!v) return '';
  const list = Object.values(v);
  const sum = (k) => list.reduce((n, x) => n + (x[k] || 0), 0);
  const merged = Object.entries(v).filter(([, x]) => x.merged).map(([n]) => n);
  return `\nСела громади (${list.length}): адрес ${sum('addresses')}, на карті ${sum('onMap')}, з них на будинку ${sum('buildings')}.`
    + (merged.length ? ` ${merged.join(', ')}: лише в пошуку, бо ДТЕК об'єднує однойменні села.` : '');
}

function renderStatus() {
  const s = state.schedule, meta = state.meta;
  const fmt = (iso) => (iso ? new Date(iso).toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv', dateStyle: 'short', timeStyle: 'short' }) : '—');
  const st = meta?.stats;
  $('status').textContent = `Черги по адресах оновлено: ${fmt(meta?.groupsUpdated)}\n`
    + `Графік ДТЕК оновлено: ${s?.fact?.update || '—'}${s?.from ? ` (джерело: ${s.from.replace('live:', '')})` : ''}\n`
    + (state.live ? `Оперативні дані зібрано: ${fmt(state.live.updated)}\n` : '')
    + (st ? `Адрес ДТЕК у Борисполі: ${st.addresses}. Точно на будинку: ${st.exact + st.viaSlash}, приблизно: ${st.approxBuilding + st.approxPoint}, лише на лінії вулиці: ${st.onStreet}.` : '')
    + villagesLine(meta?.villages);
  renderSources();
  const att = s?.attention?.text;
  $('notice').hidden = !att;
  if (att) $('notice').textContent = att;
}

function refresh() { restyle(); renderCards(); renderNews(); }

(async function init() {
  layoutTop();
  if (MOBILE.matches) closeSheet();
  // Statistics load on their own: the map does not wait for them.
  fetch('data/history.json').then((r) => r.json()).then((h) => { state.history = h; renderCards(); }).catch(() => {});
  const [geo, zones, groupsData, meta, schedule] = await Promise.all([
    fetch('data/map.geojson').then((r) => r.json()).catch(() => ({ type: 'FeatureCollection', features: [] })),
    fetch('data/zones.geojson').then((r) => r.json()).catch(() => null),
    fetch('data/groups.json').then((r) => r.json()).catch(() => null),
    fetch('data/meta.json').then((r) => r.json()).catch(() => null),
    loadSchedule(),
  ]);
  state.schedule = schedule;
  state.groupsData = groupsData || { streets: {} };
  state.meta = meta;

  // Ids for feature states, centres and boxes for search and markers, a key per set of groups for colours.
  const keys = new Set();
  geo.features.forEach((f, i) => {
    f.id = i;
    const p = f.properties;
    f.__bbox = bboxOf(f.geometry);
    f.__center = { lng: (f.__bbox[0] + f.__bbox[2]) / 2, lat: (f.__bbox[1] + f.__bbox[3]) / 2 };
    p.gs = p.g;
    p.gk = p.g.join(',');
    keys.add(p.gk);
    if (f.geometry.type === 'Polygon') p.ht = buildingHeight(f);
  });
  state.feats = geo.features;
  state.geo = geo;
  state.groupKeys = [...keys];
  state.zonesData = zones;
  state.focus = focusGroups();
  await mapReady;
  await applyTheme();
  map.on('click', onMapClick);
  map.on('mousemove', (e) => {
    const hit = map.queryRenderedFeatures(e.point, { layers: clickLayers() }).length;
    map.getCanvas().style.cursor = hit ? 'pointer' : '';
  });
  map.on('zoomend', drawReports);
  // The attribution starts folded on phones (an "i" button) so it doesn't cover the map.
  if (MOBILE.matches) document.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show');
  renderStatus();
  updateOnline();

  // Open a shared link (#street|house), else the saved address.
  let hash = '';
  try { hash = decodeURIComponent(location.hash.slice(1)); } catch (e) { /* broken link */ }
  const [hs, hh] = hash.split('|');
  if (hs && hh && groupsOf(hs, hh).length) selectAddress(hs, hh);
  else if (state.my?.kind === 'addr' && groupsOf(state.my.street, state.my.house).length) selectAddress(state.my.street, state.my.house, { pan: true });
  else if (state.my?.kind === 'group') select(selFromMy(state.my));
  else renderCards();
  renderInstall();
  pushSync();

  // Keep "now" colours and countdowns fresh, and reload the schedule every 15 minutes.
  setInterval(refresh, 60 * 1000);
  loadReports();
  setInterval(() => { if (!document.hidden) loadReports(); else drawReports(); }, 60 * 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadReports(); });
  setInterval(async () => { const s = await loadSchedule(); if (s) { state.schedule = s; refresh(); renderStatus(); } }, 15 * 60 * 1000);
})();
