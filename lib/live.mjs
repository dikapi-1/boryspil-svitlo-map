// Merging live data from several sources into one file for the site (site reads live.json).
// Pure functions, tested in test/live.test.mjs.

import { dtekSlots, differences } from './telegram.mjs';

export const GROUPS = ['1.1', '1.2', '2.1', '2.2', '3.1', '3.2', '4.1', '4.2', '5.1', '5.2', '6.1', '6.2'];

/** "13.12.2026 20:40" or "20:40 13.12.2026" -> Date (Kyiv time), or null. */
export function parseDtekTime(s) {
  if (!s) return null;
  const d = String(s).match(/(\d{2})\.(\d{2})\.(\d{4})/);
  const t = String(s).match(/(\d{1,2}):(\d{2})/);
  if (!d) return null;
  const [, dd, mm, yyyy] = d;
  const hh = t ? t[1].padStart(2, '0') : '00', mi = t ? t[2] : '00';
  // Kyiv is UTC+2 in winter and UTC+3 in summer; find the offset for that date.
  const guess = new Date(`${yyyy}-${mm}-${dd}T${hh}:${mi}:00Z`);
  const kyivHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Kyiv', hour: '2-digit', hourCycle: 'h23' }).format(guess));
  const offset = (kyivHour - guess.getUTCHours() + 24) % 24;
  return new Date(guess.getTime() - offset * 3600000);
}

/**
 * Several copies of the DTEK schedule (the DTEK page itself, outage-data-ua): take the one
 * DTEK updated last. Each candidate: { name, fact, preset, attention }.
 */
export function pickSchedule(candidates) {
  const ok = candidates.filter((c) => c && c.fact?.data && c.preset);
  if (!ok.length) return null;
  const time = (c) => parseDtekTime(c.fact.update)?.getTime() || 0;
  return ok.reduce((best, c) => (time(c) > time(best) ? c : best));
}

/** Kyiv calendar date of a DTEK day key (unix seconds of local midnight). */
export const dayOfKey = (k) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' }).format(new Date(Number(k) * 1000));

const hhmm = (s) => `${String(Math.floor(s / 2)).padStart(2, '0')}:${s % 2 ? '30' : '00'}`;

/** "08:00–12:00, 18:30–24:00" for the off slots (maybe counted as off). */
export function offPeriods(slots) {
  const out = [];
  const off = (v) => v === 'off' || v === 'maybe';
  for (let i = 0; i < 48; i++) {
    if (!off(slots[i]) || (i > 0 && off(slots[i - 1]))) continue;
    let j = i; while (j < 48 && off(slots[j])) j++;
    out.push(`${hhmm(i)}–${j === 48 ? '24:00' : hhmm(j)}`);
  }
  return out.join(', ') || 'без відключень';
}

/**
 * What changed between two DTEK `fact` objects: [{ at, date, group, before, after }].
 * Only days present in both are compared (a new day appearing is not a "change").
 */
export function scheduleChanges(prevFact, newFact, at) {
  const out = [];
  if (!prevFact?.data || !newFact?.data) return out;
  for (const [k, day] of Object.entries(newFact.data)) {
    const old = prevFact.data[k];
    if (!old) continue;
    for (const g of GROUPS) {
      const a = dtekSlots(old[`GPV${g}`]), b = dtekSlots(day[`GPV${g}`]);
      if (!old[`GPV${g}`] || !day[`GPV${g}`]) continue;
      if (differences(a, b).length) out.push({ at, date: dayOfKey(k), group: g, before: offPeriods(a), after: offPeriods(b) });
    }
  }
  return out;
}

/** Keeps the list short: drops entries older than `hours`, and repeated changes keep only the newest per day+group. */
export function trimChanges(list, now = Date.now(), hours = 36) {
  const recent = list.filter((c) => now - new Date(c.at).getTime() < hours * 3600000);
  const seen = new Set();
  return recent
    .sort((a, b) => (a.at < b.at ? 1 : -1))
    .filter((c) => { const k = `${c.date}|${c.group}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/**
 * Current outages by address from the DTEK street answers.
 * raw: { street: { house: { type, sub_type, start_date, end_date, sub_type_reason } } }
 * -> { reasons: [text], items: [{ s: street, h: [houses], r: reasonIndex, from, to }] }
 * Houses of one street with the same outage are grouped into one item.
 */
export function outageItems(raw) {
  const reasons = [];
  const byKey = new Map();
  for (const [street, houses] of Object.entries(raw)) {
    for (const [house, v] of Object.entries(houses || {})) {
      if (!v || (!v.sub_type && !v.start_date)) continue;
      const reason = v.sub_type || 'Відключення';
      let r = reasons.indexOf(reason);
      if (r < 0) { reasons.push(reason); r = reasons.length - 1; }
      const from = parseDtekTime(v.start_date)?.toISOString() || null;
      const to = parseDtekTime(v.end_date)?.toISOString() || null;
      const key = `${street}|${r}|${from}|${to}`;
      if (!byKey.has(key)) byKey.set(key, { s: street, h: [], r, from, to });
      byKey.get(key).h.push(house);
    }
  }
  return { reasons, items: [...byKey.values()] };
}

/** Is a reason an emergency (unplanned) outage, as opposed to the hourly schedule? */
export const isEmergency = (reason) => /аварі|екстрен/i.test(reason) && !/графік/i.test(reason);

/**
 * Compare the parsed Telegram forecast with the DTEK schedule for the same day.
 * forecast: { date: "YYYY-MM-DD", groups: { "1.1": [48 slots] } }
 * Returns [{ group, ranges: [{from, to}] }] for groups that differ.
 */
export function crossCheck(fact, forecast) {
  if (!fact?.data || !forecast?.date) return [];
  const key = Object.keys(fact.data).find((k) => dayOfKey(k) === forecast.date);
  if (!key) return [];
  const out = [];
  for (const [g, slots] of Object.entries(forecast.groups || {})) {
    const hours = fact.data[key][`GPV${g}`];
    if (!hours) continue;
    const ranges = differences(dtekSlots(hours), slots);
    if (ranges.length) out.push({ group: g, ranges, theirs: offPeriods(slots), dtek: offPeriods(dtekSlots(hours)) });
  }
  return out;
}
