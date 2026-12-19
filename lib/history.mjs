// Outage statistics: how many hours each group was without power on each day, by the schedule.
// Pure functions, tested in test/history.test.mjs; collector/history.mjs fills site/data/history.json.

import { dayOfKey, GROUPS, parseDtekTime } from './live.mjs';

// Hours with no power for one DTEK hour value; "maybe" hours are counted separately.
const OFF = { no: 1, first: 0.5, second: 0.5 };
const MAYBE = { maybe: 1, mfirst: 0.5, msecond: 0.5 };

/** One group's day { "1": "no", ..., "24": "yes" } -> [hoursOff, hoursMaybe]. */
export function dayHours(hours) {
  let off = 0, maybe = 0;
  for (let h = 1; h <= 24; h++) {
    const v = hours?.[String(h)];
    off += OFF[v] || 0;
    maybe += MAYBE[v] || 0;
  }
  return [off, maybe];
}

// One DTEK hour value -> its two half-hour slots: 0 power on, 1 off, 2 maybe.
const HALVES = { yes: '00', no: '11', first: '10', second: '01', maybe: '22', mfirst: '20', msecond: '02' };

/** One group's day -> 48 characters, one per half hour: "0" power on, "1" off, "2" maybe (unknown = "0"). */
export function daySlotString(hours) {
  let out = '';
  for (let h = 1; h <= 24; h++) out += HALVES[hours?.[String(h)]] || '00';
  return out;
}

/** A DTEK day -> { "1.1": "000111…", ... } (see daySlotString). */
export function daySlots(day) {
  const out = {};
  for (const g of GROUPS) if (day?.[`GPV${g}`]) out[g] = daySlotString(day[`GPV${g}`]);
  return out;
}

/** A DTEK day { GPV1.1: {...}, ... } -> { "1.1": [off, maybe], ... }. */
export function daySummary(day) {
  const out = {};
  for (const g of GROUPS) if (day?.[`GPV${g}`]) out[g] = dayHours(day[`GPV${g}`]);
  return out;
}

/**
 * A day read from a Telegram forecast ({ "1.1": [48 x 'on'|'off'], ... }) -> { "1.1": [off, 0], ... },
 * or null unless every group could be read (a partly read post would undercount).
 */
export function forecastSummary(groups) {
  if (!GROUPS.every((g) => groups?.[g]?.length === 48)) return null;
  const out = {};
  for (const g of GROUPS) out[g] = [groups[g].filter((v) => v === 'off').length / 2, 0];
  return out;
}

/** The half hours of a fully read Telegram forecast in the daySlotString format, or null. */
export function forecastSlots(groups) {
  if (!GROUPS.every((g) => groups?.[g]?.length === 48)) return null;
  const out = {};
  for (const g of GROUPS) out[g] = groups[g].map((v) => (v === 'off' ? '1' : '0')).join('');
  return out;
}

/** Does a forecast post say there will be no hourly outages that day? */
export const saysNoOutages = (text) => /не\s+застосову|без\s+застосування|не\s+заплановані|не\s+передбача|не\s+плану|без\s+відключень\s+відповідно|заходи\s+обмеження[^.]*не\s+план/i.test(text);

/**
 * The best forecast post for each date: the one from which most groups were read, the newest on a tie.
 * posts: [{ date, groups, text, url, posted }] -> { "YYYY-MM-DD": post }
 */
export function bestForecasts(posts) {
  const by = {};
  const n = (p) => Object.keys(p.groups || {}).length;
  for (const p of posts) {
    const b = by[p.date];
    if (!b || n(p) > n(b) || (n(p) === n(b) && p.posted > b.posted)) by[p.date] = p;
  }
  return by;
}

/** Start of a Kyiv date as a Date. */
export function kyivDayStart(date) {
  const [y, m, d] = date.split('-');
  return parseDtekTime(`${d}.${m}.${y} 00:00`);
}

/** The fact entry for a Kyiv date (YYYY-MM-DD), or null. */
export function factDay(fact, date) {
  const key = Object.keys(fact?.data || {}).find((k) => dayOfKey(k) === date);
  return key ? fact.data[key] : null;
}

/** Kyiv calendar date `offset` days from `now`. */
export const kyivDate = (now, offset = 0) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' }).format(new Date(now.getTime() + offset * 86400000));

/** The last moment of a Kyiv date, as a UTC ISO string (23:59:59 Kyiv). */
export function kyivDayEnd(date) {
  const guess = new Date(`${date}T23:59:59Z`);
  const kyivHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Kyiv', hour: '2-digit', hourCycle: 'h23' }).format(guess));
  const offset = (kyivHour - 23 + 24) % 24; // 2 in winter, 3 in summer
  return new Date(guess.getTime() - offset * 3600000).toISOString();
}

/** Totals over the days that have data: { days, off, maybe } for one group. */
export function totals(history, group, dates) {
  let days = 0, off = 0, maybe = 0;
  for (const d of dates) {
    const v = history.days?.[d];
    if (!v || v.missing || v.none) continue;
    days++;
    const [o, m] = v.g?.[group] || [0, 0];
    off += o; maybe += m;
  }
  return { days, off, maybe };
}
