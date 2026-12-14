// Outage statistics: how many hours each group was without power on each day, by the schedule.
// Pure functions, tested in test/history.test.mjs; collector/history.mjs fills site/data/history.json.

import { dayOfKey, GROUPS } from './live.mjs';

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

/** A DTEK day { GPV1.1: {...}, ... } -> { "1.1": [off, maybe], ... }. */
export function daySummary(day) {
  const out = {};
  for (const g of GROUPS) if (day?.[`GPV${g}`]) out[g] = dayHours(day[`GPV${g}`]);
  return out;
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
