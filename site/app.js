/* Світло Бориспіль: map of outage groups per building. */
'use strict';

const SCHEDULE_URLS = [
  'https://raw.githubusercontent.com/Baskerville42/outage-data-ua/main/data/kyiv-region.json',
  'data/schedule.json',
];
const GROUPS = ['1.1', '1.2', '2.1', '2.2', '3.1', '3.2', '4.1', '4.2', '5.1', '5.2', '6.1', '6.2'];
const GROUP_COLORS = {
  '1.1': '#c62828', '1.2': '#ef9a9a',
  '2.1': '#e65100', '2.2': '#ffb74d',
  '3.1': '#9e8600', '3.2': '#ffe066',
  '4.1': '#2e7d32', '4.2': '#a5d6a7',
  '5.1': '#1565c0', '5.2': '#90caf9',
  '6.1': '#6a1b9a', '6.2': '#ce93d8',
};
// Hour states used by DTEK.
const STATE = {
  yes: { label: 'Світло є', color: '#2e9e4f', rank: 0 },
  maybe: { label: 'Можливе відключення', color: '#d8c04a', rank: 1 },
  mfirst: { label: 'Можливо немає перші 30 хв', color: '#d8c04a', rank: 1 },
  msecond: { label: 'Можливо немає другі 30 хв', color: '#d8c04a', rank: 1 },
  first: { label: 'Немає перші 30 хв', color: '#f08a24', rank: 2 },
  second: { label: 'Немає другі 30 хв', color: '#f08a24', rank: 2 },
  no: { label: 'Світла немає', color: '#d64545', rank: 3 },
};
const NO_DATA = { label: 'Немає графіка', color: '#9e9e9e', rank: -1 };

const state = { mode: 'groups', hidden: new Set(), schedule: null, groupsData: null, layer: null, marker: null };

const map = L.map('map', { preferCanvas: true }).setView([50.352, 30.955], 14);
L.tileLayer('https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png', {
  maxZoom: 19,
  subdomains: 'abcd',
  attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>, © <a href="https://carto.com/attributions">CARTO</a>',
}).addTo(map);

/* ---------- time & schedule ---------- */

function kyivNow() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(new Date());
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  const wd = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[p.weekday];
  return { hour: Number(p.hour), weekday: wd, date: `${p.year}-${p.month}-${p.day}` };
}

// Kyiv midnight of the current day as a unix timestamp string, matching DTEK fact.data keys.
function todayKey(fact) {
  const now = kyivNow();
  const keys = Object.keys(fact?.data || {});
  return keys.find((k) => {
    const d = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' }).format(new Date(Number(k) * 1000));
    return d === now.date;
  });
}

/** 24 hour states for a group today: fact (actual) if present, otherwise the weekly preset. */
function dayStates(group) {
  const s = state.schedule;
  if (!s) return null;
  const gk = `GPV${group}`;
  const tk = todayKey(s.fact);
  const src = tk && s.fact.data[tk]?.[gk] ? { hours: s.fact.data[tk][gk], kind: 'fact' } : null;
  if (src) return src;
  const preset = s.preset?.data?.[gk]?.[String(kyivNow().weekday)];
  return preset ? { hours: preset, kind: 'preset' } : null;
}

function nowState(groups) {
  const h = kyivNow().hour + 1; // DTEK hours are 1..24
  let worst = NO_DATA;
  for (const g of groups) {
    const d = dayStates(g);
    const st = d && STATE[d.hours[String(h)]];
    if (st && st.rank > worst.rank) worst = st;
  }
  return worst;
}

/* ---------- styling ---------- */

function featureColor(f) {
  const g = f.properties.g;
  if (state.mode === 'now') return nowState(g).color;
  return GROUP_COLORS[g[0]] || '#9e9e9e';
}

function isVisible(f) {
  return f.properties.g.some((g) => !state.hidden.has(g));
}

function styleFor(f) {
  const vis = isVisible(f);
  if (f.properties.q === 'street') {
    return { color: featureColor(f), weight: 6, opacity: vis ? 0.75 : 0.08, dashArray: '8 6', lineCap: 'butt' };
  }
  const approx = f.properties.q !== 'exact';
  return {
    color: approx ? '#555' : '#333',
    weight: approx ? 1 : 0.5,
    dashArray: approx ? '3 2' : null,
    fillColor: featureColor(f),
    fillOpacity: vis ? 0.85 : 0.06,
    opacity: vis ? 0.8 : 0.1,
  };
}

function restyle() {
  if (!state.layer) return;
  state.layer.eachLayer((l) => {
    if (l.setStyle) l.setStyle(styleFor(l.feature));
  });
  renderLegend();
}

/* ---------- UI pieces ---------- */

function hoursBar(group) {
  const d = dayStates(group);
  if (!d) return '<div class="approx">Графіка для цієї черги немає</div>';
  const now = kyivNow().hour + 1;
  let cells = '';
  for (let h = 1; h <= 24; h++) {
    const st = STATE[d.hours[String(h)]] || NO_DATA;
    cells += `<span class="${h === now ? 'now' : ''}" style="background:${st.color}" title="${String(h - 1).padStart(2, '0')}:00 ${st.label}"></span>`;
  }
  return `<div class="hours">${cells}</div><div class="hours-axis"><span>0</span><span>6</span><span>12</span><span>18</span><span>24</span></div>`
    + (d.kind === 'preset' ? '<div class="approx">Тижневий шаблон (фактичного графіка на сьогодні ще немає)</div>' : '');
}

function describe(addr, groups, q, center, src) {
  const ns = nowState(groups);
  const list = String(addr).split('; ');
  const shown = list.length > 4 ? `${list.slice(0, 4).join('; ')} та ще ${list.length - 4}` : addr;
  let html = `<div class="popup-addr">${escapeHtml(shown)}</div>`;
  html += `<div>Черга: <b>${groups.join(', ')}</b></div>`;
  html += `<div>Зараз за графіком: <b style="color:${ns.color}">${ns.label}</b></div>`;
  for (const g of groups) html += `<div style="margin-top:6px">Черга ${g} сьогодні:</div>${hoursBar(g)}`;
  if (q && q !== 'exact') html += '<div class="approx" style="margin-top:6px">Розташування на карті приблизне.</div>';
  if (src === 'wm') html += '<div class="approx" style="margin-top:6px">Адресу будинку взято з <a href="https://wikimapia.org" target="_blank" rel="noopener">Wikimapia</a> (CC BY-SA).</div>';
  if (center) html += osmHelp(center, q !== 'exact');
  return html;
}

/** Link to the OpenStreetMap editor at this spot: residents can add the building's address there. */
function osmHelp(ll, ask) {
  const url = `https://www.openstreetmap.org/edit#map=19/${ll.lat.toFixed(6)}/${ll.lng.toFixed(6)}`;
  const text = ask
    ? 'Знаєте, де саме цей будинок? Додайте йому адресу в OpenStreetMap (з власних знань, не з інших карт), і за добу він стане на карті точно.'
    : 'Помилка в адресі? Виправте її в OpenStreetMap.';
  return `<div class="osm-help"><a href="${url}" target="_blank" rel="noopener">${text}</a></div>`;
}

function streetHouses(f) {
  const h = String(f.properties.h || '');
  return h.split(h.includes('|') ? '|' : ' ').filter(Boolean).map((x) => {
    const i = x.lastIndexOf(':');
    return { house: x.slice(0, i), groups: x.slice(i + 1).split('+') };
  });
}

function describeStreet(f) {
  const rows = streetHouses(f).map(({ house, groups }) => {
    const ns = nowState(groups);
    return `<tr><td>${escapeHtml(house)}</td><td><b>${groups.join(', ')}</b></td><td><span class="sw" style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${ns.color}" title="${ns.label}"></span></td></tr>`;
  }).join('');
  return `<div class="popup-addr">${escapeHtml(f.properties.a)}</div>
    <div class="approx">Точне місце цих будинків невідоме, ділянку вулиці визначено за нумерацією ${f.properties.k === 'fit' ? 'сусідніх будинків' : 'від центру міста'} і вона приблизна. Черги за номерами будинків:</div>
    <table class="houses">${rows}</table>
    ${osmHelp(f.__center, true)}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function renderLegend() {
  const el = document.getElementById('legend');
  const feats = state.layer ? state.layer.getLayers().map((l) => l.feature) : [];
  if (state.mode === 'groups') {
    const counts = Object.fromEntries(GROUPS.map((g) => [g, 0]));
    for (const f of feats) for (const g of f.properties.g) if (g in counts) counts[g]++;
    el.innerHTML = '<h2>Черги (натисніть, щоб сховати)</h2>' + GROUPS.map((g) => {
      const ns = nowState([g]);
      return `<div class="item ${state.hidden.has(g) ? 'off' : ''}" data-g="${g}">
        <span class="sw" style="background:${GROUP_COLORS[g]}"></span>Черга ${g}
        <span class="sw" title="${ns.label}" style="background:${ns.color};width:10px;height:10px;border-radius:50%"></span>
        <span class="count">${counts[g]}</span></div>`;
    }).join('');
    el.querySelectorAll('.item').forEach((it) => it.addEventListener('click', () => {
      const g = it.dataset.g;
      state.hidden.has(g) ? state.hidden.delete(g) : state.hidden.add(g);
      restyle();
    }));
  } else {
    const shown = ['yes', 'maybe', 'first', 'no'].map((k) => STATE[k]);
    el.innerHTML = `<h2>Зараз (${String(kyivNow().hour).padStart(2, '0')}:00–${String(kyivNow().hour + 1).padStart(2, '0')}:00) за графіком</h2>`
      + [...shown, NO_DATA].map((s) => `<div class="item"><span class="sw" style="background:${s.color}"></span>${s.label}</div>`).join('');
  }
}

function setMode(mode) {
  state.mode = mode;
  document.getElementById('mode-groups').classList.toggle('active', mode === 'groups');
  document.getElementById('mode-now').classList.toggle('active', mode === 'now');
  restyle();
}
document.getElementById('mode-groups').onclick = () => setMode('groups');
document.getElementById('mode-now').onclick = () => setMode('now');

/* ---------- Visicom geocoding (search only, kept in memory) ---------- */

const VISICOM_KEY = (window.SVITLO_CONFIG || {}).VISICOM_KEY || '';
const geoCache = new Map();
if (VISICOM_KEY) document.getElementById('visicom-credit').hidden = false;

async function geocode(street, house) {
  if (!VISICOM_KEY) return null;
  const text = `Бориспіль, ${street}, ${house}`;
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
      if (!c || f.properties?.settlement !== 'Бориспіль' && !/Борисп/i.test(props)) continue;
      if (f.properties?.name && norm(f.properties.name) !== wantHouse) continue;
      if (f.properties?.street && !sameStreet(street, f.properties.street)) continue;
      result = L.latLng(c[1], c[0]);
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
  state.layer.eachLayer((l) => {
    if (hit || l.feature.geometry.type !== 'Polygon') return;
    const ring = l.feature.geometry.coordinates[0];
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if ((yi > ll.lat) !== (yj > ll.lat) && ll.lng < ((xj - xi) * (ll.lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    if (inside) hit = l;
  });
  return hit;
}

/* ---------- search ---------- */

function norm(s) { return String(s || '').toLowerCase().replace(/[\s\-"'.]/g, '').replace(/a/g, 'а'); }

document.getElementById('search').addEventListener('submit', async (e) => {
  e.preventDefault();
  const street = document.getElementById('street').value.trim();
  const house = document.getElementById('house').value.trim();
  const res = document.getElementById('result');
  res.hidden = false;
  const streets = state.groupsData?.streets || {};
  const sKey = Object.keys(streets).find((s) => s.toLowerCase() === street.toLowerCase())
    || Object.keys(streets).find((s) => s.toLowerCase().includes(street.toLowerCase()));
  if (!sKey) { res.innerHTML = 'Вулицю не знайдено у списку ДТЕК.'; return; }
  const hKey = Object.keys(streets[sKey]).find((h) => norm(h) === norm(house));
  if (!hKey) { res.innerHTML = `Будинок «${escapeHtml(house)}» на ${escapeHtml(sKey)} не знайдено у списку ДТЕК.`; return; }
  const groups = (streets[sKey][hKey] || '').split(',').filter(Boolean);
  if (!groups.length) { res.innerHTML = `${escapeHtml(sKey)} ${escapeHtml(hKey)}: ДТЕК не вказує черги для цієї адреси.`; return; }
  const addr = `${sKey} ${hKey}`;
  res.innerHTML = describe(addr, groups);
  // Find it on the map.
  let found = null;
  const base = `${sKey} ${hKey.split('/')[0]}`;
  state.layer.eachLayer((l) => {
    const p = l.feature.properties;
    if (found || p.q === 'street') return;
    const list = p.a.split('; ');
    if (list.includes(addr) || list.includes(base)) found = l;
  });
  let onStreet = null;
  if (!found) {
    state.layer.eachLayer((l) => {
      const p = l.feature.properties;
      if (!onStreet && p.q === 'street' && p.a === sKey && streetHouses(l.feature).some((x) => x.house === hKey)) onStreet = l;
    });
  }
  if (state.marker) { map.removeLayer(state.marker); state.marker = null; }
  const exact = found && found.feature.properties.q === 'exact';
  const geo = exact ? null : await geocode(sKey, hKey);
  if (geo) {
    map.setView(geo, 18);
    state.marker = L.marker(geo).addTo(map);
    const b = buildingAt(geo);
    const note = b && b !== found
      ? 'Точне місце за даними Visicom. На карті цей будинок поки має іншу або приблизну адресу.'
      : 'Точне місце за даними Visicom.';
    res.innerHTML += `<div class="approx" style="margin-top:6px">${note}</div>`;
  } else if (found) {
    const ll = found.getBounds ? found.getBounds().getCenter() : found.getLatLng();
    map.setView(ll, 18);
    state.marker = L.marker(ll).addTo(map);
    if (!exact) res.innerHTML += '<div class="approx" style="margin-top:6px">Розташування приблизне.</div>';
  } else if (onStreet) {
    map.fitBounds(onStreet.getBounds(), { maxZoom: 17 });
    res.innerHTML += '<div class="approx" style="margin-top:6px">Точного місця будинку на карті немає, підсвічено вулицю.</div>';
  } else {
    res.innerHTML += '<div class="approx" style="margin-top:6px">Цього будинку поки немає на карті.</div>';
  }
});

/* ---------- loading ---------- */

async function loadSchedule() {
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

function renderStatus(meta) {
  const s = state.schedule;
  const fmt = (iso) => iso ? new Date(iso).toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv', dateStyle: 'short', timeStyle: 'short' }) : '—';
  const st = meta?.stats;
  document.getElementById('status').textContent =
    `Черги по адресах оновлено: ${fmt(meta?.groupsUpdated)}\n`
    + `Графік ДТЕК: ${s?.fact?.update || '—'}\n`
    + (s?.attention?.text ? `\n${s.attention.text}\n` : '')
    + (st ? `\nАдрес ДТЕК: ${st.addresses}. Точно на будинку: ${st.exact + st.viaSlash}, приблизно: ${st.approxBuilding + st.approxPoint}, лише на лінії вулиці: ${st.onStreet}.` : '');
}

(async function init() {
  const [geo, groupsData, meta, schedule] = await Promise.all([
    fetch('data/map.geojson').then((r) => r.json()).catch(() => ({ type: 'FeatureCollection', features: [] })),
    fetch('data/groups.json').then((r) => r.json()).catch(() => null),
    fetch('data/meta.json').then((r) => r.json()).catch(() => null),
    loadSchedule(),
  ]);
  state.schedule = schedule;
  state.groupsData = groupsData;
  document.getElementById('streets').innerHTML = Object.keys(groupsData?.streets || {})
    .sort((a, b) => a.localeCompare(b, 'uk')).map((s) => `<option value="${escapeHtml(s)}">`).join('');

  state.layer = L.geoJSON(geo, {
    style: styleFor,
    pointToLayer: (f, ll) => L.circleMarker(ll, { radius: 5 }),
    onEachFeature: (f, l) => {
      f.__center = l.getBounds ? l.getBounds().getCenter() : l.getLatLng();
      l.bindPopup(() => (f.properties.q === 'street' ? describeStreet(f) : describe(f.properties.a, f.properties.g, f.properties.q, f.__center, f.properties.src)), { maxHeight: 320 });
    },
  }).addTo(map);
  restyle();
  renderStatus(meta);
  // Refresh "now" colours every 5 minutes and the schedule every 15.
  setInterval(restyle, 5 * 60 * 1000);
  setInterval(async () => { const s = await loadSchedule(); if (s) { state.schedule = s; restyle(); renderStatus(meta); } }, 15 * 60 * 1000);
})();
