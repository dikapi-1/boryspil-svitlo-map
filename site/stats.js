/* Світло Бориспіль: outage statistics.
 *
 * Hours without power over a week or a month, for one address, for each group and for each street:
 * by the DTEK schedule (site/data/history.json) and from outages outside the schedule that the DTEK
 * address form listed (outage-history.json on the live-data branch). An emergency outage during
 * hours the schedule already had off is counted once, as scheduled.
 *
 * Pure functions on the loaded data, used by app.js and tested in test/stats.test.mjs.
 * Times are minutes since 1970 (UTC), dates are Kyiv calendar dates "YYYY-MM-DD".
 */
(function (root) {
  'use strict';

  const KYIV = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });

  /** Kyiv time minus UTC at a moment, in minutes (120 in winter, 180 in summer). */
  function kyivOffset(min) {
    const p = Object.fromEntries(KYIV.formatToParts(new Date(min * 60000)).map((x) => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) / 60000 - min;
  }

  /** Kyiv midnight of a date, in minutes since 1970. */
  function dayStart(date) {
    const [y, m, d] = date.split('-').map(Number);
    const t = Date.UTC(y, m - 1, d) / 60000;
    return t - kyivOffset(t - kyivOffset(t));
  }

  /** The calendar date `n` days after `date`. */
  function addDays(date, n) {
    const [y, m, d] = date.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
  }

  /** Sorted, non-overlapping copy of [[from, to], ...]. */
  function merge(list) {
    const out = [];
    for (const [a, b] of list.filter(([x, y]) => y > x).sort((x, y) => x[0] - y[0])) {
      const last = out[out.length - 1];
      if (last && a <= last[1]) last[1] = Math.max(last[1], b);
      else out.push([a, b]);
    }
    return out;
  }

  const length = (list) => list.reduce((n, [a, b]) => n + b - a, 0);
  const clip = (list, from, to) => list.map(([a, b]) => [Math.max(a, from), Math.min(b, to)]).filter(([a, b]) => b > a);

  /** Minutes that two merged lists have in common. */
  function overlap(x, y) {
    let i = 0, j = 0, n = 0;
    while (i < x.length && j < y.length) {
      n += Math.max(0, Math.min(x[i][1], y[j][1]) - Math.max(x[i][0], y[j][0]));
      if (x[i][1] < y[j][1]) i++; else j++;
    }
    return n;
  }

  /** The half hours a day's slot string ("0" on, "1" off, "2" maybe) has off, as intervals. */
  function offIntervals(slots, start) {
    const out = [];
    for (let i = 0; i < (slots || '').length; i++) if (slots[i] === '1') out.push([start + i * 30, start + i * 30 + 30]);
    return merge(out);
  }

  /** A day of the schedule history that has hours for groups (not missing, not a day without a schedule). */
  const known = (v) => !!(v && v.g && !v.missing && !v.none);

  /**
   * Every address's outages outside the schedule: Map "street|house" -> merged [[from, to], ...].
   * An outage still going on lasts until `now`.
   */
  function houseOutages(outages, now) {
    const by = new Map();
    for (const e of outages?.events || []) {
      const from = e.from ?? e.first;
      const to = e.end == null ? Math.max(now, from) : e.end;
      for (const h of e.h) {
        const k = `${e.s}|${h}`;
        if (!by.has(k)) by.set(k, []);
        by.get(k).push([from, to]);
      }
    }
    for (const [k, v] of by) by.set(k, merge(v));
    return by;
  }

  /** The scheduled off hours of a group on the given dates, as merged intervals (days without half hours left out). */
  function scheduleOff(history, group, dates) {
    const out = [];
    for (const d of dates) {
      const s = history?.days?.[d]?.s?.[group];
      if (s) out.push(...offIntervals(s, dayStart(d)));
    }
    return merge(out);
  }

  /** Minutes of `outs` that fall in [from, to) and not in the scheduled off hours `off`. */
  function extraMinutes(outs, off, from, to) {
    const c = clip(outs || [], from, to);
    return length(c) - overlap(c, off);
  }

  /**
   * One day for an address in group `group`:
   * { date, known, off, maybe (schedule hours), extra (emergency minutes outside the schedule), covered }.
   * covered: the outage history reaches back to the start of that day.
   */
  function addressDay(history, outages, outs, group, date, now) {
    const v = history?.days?.[date];
    const from = dayStart(date), to = Math.min(dayStart(addDays(date, 1)), now);
    const [off, maybe] = known(v) ? v.g[group] || [0, 0] : [0, 0];
    const covered = !!outages && outages.since <= from;
    const extra = outages && outages.since < to ? extraMinutes(outs, offIntervals(v?.s?.[group], from), from, to) : 0;
    return { date, known: known(v), off, maybe, extra, covered };
  }

  /**
   * An address over the `n` full days before `today`:
   * { days (with a schedule), off (h), maybe (h), extra (min), outages (count), covered (days), since (date or null) }.
   */
  function addressTotals(history, outages, outs, group, today, n, now) {
    const t = { days: 0, off: 0, maybe: 0, extra: 0, outages: 0, covered: 0 };
    const from = dayStart(addDays(today, -n)), to = dayStart(today);
    for (let i = n; i >= 1; i--) {
      const d = addressDay(history, outages, outs, group, addDays(today, -i), now);
      if (d.known) { t.days++; t.off += d.off; t.maybe += d.maybe; }
      if (d.covered) t.covered++;
      t.extra += d.extra;
    }
    t.outages = (outs || []).filter(([a, b]) => b > from && a < to).length;
    return t;
  }

  /** Number of addresses in each group (by the first group listed), villages left out. */
  function housesPerGroup(groupsData) {
    const n = {};
    for (const [street, houses] of Object.entries(groupsData?.streets || {})) {
      if (/^с\. /.test(street)) continue;
      for (const g of Object.values(houses)) {
        const first = String(g).split(',')[0].trim();
        if (first) n[first] = (n[first] || 0) + 1;
      }
    }
    return n;
  }

  /**
   * Groups and streets compared over the `n` full days before `today`:
   * { groups: [{ g, days, off, perDay, extraPerHouse (min), total (h per day), houses }],
   *   streets: [{ street, houses (affected), extra (min, all houses), perHouse (min) }],
   *   town (h per day, weighted by addresses), covered (days with outage history) }.
   */
  function compare(history, outages, groupsData, groups, today, n, now) {
    const dates = [];
    for (let i = n; i >= 1; i--) dates.push(addDays(today, -i));
    const from = dayStart(dates[0]), to = dayStart(today);
    // Days the outage history reaches, the first one even if only partly.
    const covered = outages ? dates.filter((d) => outages.since < dayStart(addDays(d, 1))).length : 0;
    const coverFrom = outages ? Math.max(from, outages.since) : to;
    const houses = housesPerGroup(groupsData);
    const off = {}, extra = {}, streets = new Map();
    for (const g of groups) off[g] = scheduleOff(history, g, dates);
    for (const [k, outs] of houseOutages(outages, now)) {
      const [street, house] = k.split('|');
      const g = String(groupsData?.streets?.[street]?.[house] || '').split(',')[0].trim();
      if (!g || !off[g]) continue;
      const m = extraMinutes(outs, off[g], coverFrom, to);
      if (m <= 0) continue;
      extra[g] = (extra[g] || 0) + m;
      const s = streets.get(street) || { street, houses: 0, extra: 0 };
      s.houses++; s.extra += m;
      streets.set(street, s);
    }
    const rows = groups.map((g) => {
      let days = 0, o = 0;
      for (const d of dates) {
        const v = history?.days?.[d];
        if (known(v)) { days++; o += (v.g[g] || [0, 0])[0]; }
      }
      const perDay = days ? o / days : 0;
      const extraPerHouse = houses[g] ? (extra[g] || 0) / houses[g] : 0;
      // Emergencies are only known since the outage history began; they are spread over the whole period
      // so that hours per day times days is the period's total.
      const total = days ? (o + extraPerHouse / 60) / days : 0;
      return { g, days, off: o, perDay, extraPerHouse, total, houses: houses[g] || 0 };
    });
    const weight = rows.reduce((s, r) => s + r.houses, 0);
    const town = weight ? rows.reduce((s, r) => s + r.total * r.houses, 0) / weight : null;
    const streetRows = [...streets.values()].map((s) => ({ ...s, perHouse: s.extra / s.houses })).sort((a, b) => b.extra - a.extra);
    return { groups: rows, streets: streetRows, town, covered };
  }

  root.SvitloStats = { dayStart, addDays, merge, overlap, offIntervals, houseOutages, addressDay, addressTotals, housesPerGroup, compare };
})(typeof self !== 'undefined' ? self : globalThis);
