// History of outages outside the hourly schedule (emergency repairs, planned works) at each address.
//
// Every live collection (~30 min) gives the outages the DTEK address form reports right now. Each
// scan is laid over the history: an outage seen again stays open, a new one opens, and one that is
// no longer listed is closed. DTEK only says when an outage started and when it should end, not
// when power actually came back, so the end is estimated: DTEK's own end time if it falls between
// the last scan that still listed the outage and the first that did not, else the middle of that gap.
//
// File (outage-history.json on the live-data branch), times in minutes since 1970 (UTC):
//   { v: 1, since, updated, scans, reasons: [text],
//     events: [{ s: street, h: [houses], r: reason index, from, to, first, last, end }] }
// from/to: DTEK's start and estimated end (null if not given); first/last: first and last scan
// that listed it; end: estimated end, null while it is still going on. Houses of one street with
// exactly the same outage share one entry.
//
// Pure functions, tested in test/outage-history.test.mjs.

export const KEEP_DAYS = 366;
const MAX_GUESS_MIN = 120; // an unknown end is never put more than this after the last scan

export const toMin = (iso) => (iso ? Math.round(new Date(iso).getTime() / 60000) : null);
export const fromMin = (m) => new Date(m * 60000).toISOString();

/** Outages that follow the hourly schedule are already in the schedule statistics. */
export const isScheduled = (reason) => /графік/i.test(reason);

export const emptyHistory = () => ({ v: 1, since: null, updated: null, scans: 0, reasons: [], events: [] });

/** The estimated end of an outage last listed at `last` and gone at the scan at `gone` (minutes). */
export function estimateEnd(ev, gone) {
  if (ev.to != null && ev.to > ev.last && ev.to <= gone) return ev.to;
  return Math.min(Math.round((ev.last + gone) / 2), ev.last + MAX_GUESS_MIN);
}

function group(list) {
  const by = new Map();
  for (const e of list) {
    const k = [e.s, e.r, e.from, e.to, e.first, e.last, e.end].join('|');
    if (!by.has(k)) by.set(k, { s: e.s, h: [], r: e.r, from: e.from, to: e.to, first: e.first, last: e.last, end: e.end });
    by.get(k).h.push(e.h);
  }
  return [...by.values()];
}

/**
 * Lays one scan over the history and returns the new history (the old one is not changed).
 * outages: live.json `outages` ({ at, reasons, items: [{ s, h, r, from, to }] }); a missing scan
 * changes nothing. A copy kept from an earlier scan ("stale") carries that scan's time, so it is
 * skipped when that scan was already applied.
 */
export function applyScan(history, outages, at = outages?.at) {
  const hist = history?.v === 1 ? history : emptyHistory();
  if (!outages?.items || !at) return hist;
  const now = toMin(at);
  if (hist.updated != null && now <= hist.updated) return hist; // same or older scan

  const reasons = [...hist.reasons];
  const reasonIndex = (text) => {
    let i = reasons.indexOf(text);
    if (i < 0) { reasons.push(text); i = reasons.length - 1; }
    return i;
  };

  // What this scan lists, per house: "street|house|reason" -> { from, to }.
  const seen = new Map();
  for (const it of outages.items) {
    const text = outages.reasons?.[it.r] || 'Відключення';
    if (isScheduled(text)) continue;
    const r = reasonIndex(text);
    for (const h of it.h) seen.set(`${it.s}|${h}|${r}`, { s: it.s, h, r, from: toMin(it.from), to: toMin(it.to) });
  }

  // Streets the scan could not read say nothing about their outages: those stay as they were.
  const unread = new Set(outages.failed || []);
  const closed = [];
  const open = [];
  for (const ev of hist.events) {
    if (ev.end != null) { closed.push(...perHouse(ev)); continue; }
    for (const one of perHouse(ev)) {
      const k = `${one.s}|${one.h}|${one.r}`;
      const again = seen.get(k);
      if (again && again.from != null && again.from > one.last) {
        // Listed again, but starting after the last scan that saw the old one: a new outage.
        closed.push({ ...one, end: Math.max(estimateEnd(one, again.from), one.from ?? one.first) });
      } else if (again) {
        seen.delete(k);
        open.push(stillOn(one, again, now));
      } else if (unread.has(one.s)) {
        open.push(one);
      } else {
        closed.push({ ...one, end: Math.max(estimateEnd(one, now), one.from ?? one.first) });
      }
    }
  }
  // An outage listed again that started before the end we guessed for a closed one is the same
  // outage: one scan missed it (DTEK did not answer for that street, or listed it a while later).
  const latest = new Map(); // "street|house|reason" -> the closed outage that ended last
  for (const c of closed) {
    const k = `${c.s}|${c.h}|${c.r}`;
    if (!latest.has(k) || latest.get(k).end < c.end) latest.set(k, c);
  }
  const reopened = new Set();
  for (const [k, x] of seen) {
    const c = latest.get(k);
    if (c && ((c.from != null && c.from === x.from) || (x.from ?? now) < c.end)) {
      reopened.add(c);
      open.push(stillOn({ ...c, end: null }, x, now));
    } else {
      open.push({ ...x, first: now, last: now, end: null });
    }
  }
  const kept = reopened.size ? closed.filter((c) => !reopened.has(c)) : closed;

  const oldest = now - KEEP_DAYS * 1440;
  const events = [...group(kept), ...group(open)].filter((e) => e.end == null || e.end >= oldest);
  return { v: 1, since: hist.since ?? now, updated: now, scans: hist.scans + 1, reasons, events };
}

const perHouse = (e) => e.h.map((h) => ({ ...e, h }));

/** An outage listed again: DTEK may move the start or the expected end; the earliest start is kept. */
function stillOn(ev, again, now) {
  const from = ev.from == null ? again.from : again.from == null ? ev.from : Math.min(ev.from, again.from);
  return { ...ev, from, to: again.to ?? ev.to, last: now };
}

/** Start of an outage (minutes): DTEK's start, or the first scan that listed it. */
export const startOf = (e) => e.from ?? e.first;

/**
 * Outages at one address, newest first: [{ reason, start, end, ongoing, minutes, approx }].
 * `houses` are the spellings of the house number to look for (e.g. "17-В" and "17В").
 */
export function addressEvents(history, street, houses, nowMin = toMin(new Date())) {
  if (!history?.events) return [];
  const want = new Set(houses);
  const out = [];
  for (const e of history.events) {
    if (e.s !== street || !e.h.some((h) => want.has(h))) continue;
    const start = startOf(e);
    const ongoing = e.end == null;
    const end = ongoing ? Math.max(nowMin, start) : e.end;
    out.push({ reason: history.reasons[e.r] || 'Відключення', start, end, ongoing, minutes: Math.max(0, end - start), expected: e.to });
  }
  return out.sort((a, b) => b.start - a.start);
}

/** Count, total and longest duration (minutes) of the outages that started after `sinceMin`. */
export function summarize(events, sinceMin = -Infinity) {
  const list = events.filter((e) => e.start >= sinceMin);
  return {
    count: list.length,
    minutes: list.reduce((n, e) => n + e.minutes, 0),
    longest: list.reduce((n, e) => Math.max(n, e.minutes), 0),
  };
}
