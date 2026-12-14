// Residents' comments under Telegram posts ("Київський шлях 45, світла немає", "3.2 дали"):
// what they say about power, which outage group, street and house. Rule-based, no AI.
// Pure functions, tested in test/comments.test.mjs.

import { mentionedGroups } from './telegram.mjs';

const low = (s) => String(s).toLowerCase().replace(/[’'ʼ`]/g, 'ʼ').replace(/ё/g, 'е');

// JavaScript's \b only knows Latin letters, so word edges are written with Unicode lookarounds:
// "<" marks the start of a word and ">" its end in the patterns below.
const W = (src) => new RegExp(src.replace(/</g, '(?<![\\p{L}\\d])').replace(/>/g, '(?![\\p{L}])'), 'u');

// Order matters: negations ("не дали") are checked before the plain words ("дали").
const OFF = [
  W('<не\\s+(дали|давали|ввімкн|увімкн|включ|вмика|зʼявил|зявил|повернул)'),
  W('<(досі|ще|поки|до сих пір)\\s+(нема|не)'),
  W('<нема(є|э)?>'),
  W('<відсутн'),
  W('<(вимкн|ввимкн|вирубил|відключил|вимикают|виключил)'),
  W('<(зникл|пропал|знеструм)|<без світла>|<темно>'),
];
const ON = [
  W('<(дали|дають|дав)>'),
  W('<(ввімкн|увімкн|включил|вмикают)'),
  W('<(зʼявил|зявил|повернул|появил)'),
  W('<світло\\s+(є|дали|прийшло)>|<є\\s+світло>'),
  /^\s*(\+|є!*|так,? є)\s*$/u,
];

/**
 * 'on' | 'off' | null: what the comment says about power. Questions without an answer
 * ("у кого є світло?", "коли дадуть?") give null.
 */
export function powerState(text) {
  const t = low(text).replace(/\s+/g, ' ').trim();
  if (!t) return null;
  const question = /\?\s*$/.test(t) || W('^(а\\s+)?(у кого|в кого|коли|чи|хтось|хто|де|скажіть|підкажіть)>').test(t);
  if (question) return null;
  if (OFF.some((r) => r.test(t))) return 'off';
  if (ON.some((r) => r.test(t))) return 'on';
  return null;
}

const STREET_TYPES = /^(вул|пров|просп|бульв|пл|туп|проїзд|мкр|в[ʼ']?їзд|шосе|узвіз|майдан|масив)\.?\s+/i;

/**
 * Index of DTEK street names for finding them in free text.
 * streets: groups.json `streets` object { "вул. Київський Шлях": { "45": "3.2", ... } }.
 * Each name gives a stem of its first meaningful word ("Київський Шлях" -> "київськ"),
 * so inflected forms match ("на Київському шляху"). Stems shared by several streets
 * prefer the "вул." one.
 */
export function streetIndex(streets) {
  const byStem = new Map();
  for (const name of Object.keys(streets)) {
    const bare = name.replace(STREET_TYPES, '');
    const words = low(bare).split(/[\s.\-]+/).filter((w) => w.length >= 4 && /^[а-яіїєґʼ]+$/.test(w));
    if (!words.length) continue;
    const w = words[0];
    const stem = w.slice(0, Math.max(5, w.length - 2));
    if (stem.length < 5) continue;
    const second = words[1] ? words[1].slice(0, Math.max(4, words[1].length - 2)) : null;
    const list = byStem.get(stem) || [];
    list.push({ name, second, main: /^вул\./.test(name) });
    byStem.set(stem, list);
  }
  const stems = [...byStem.keys()].sort((a, b) => b.length - a.length);
  return { byStem, stems, streets };
}

/**
 * Addresses mentioned in a comment: [{ street, house|null, groups }] (groups from DTEK data
 * when the house is known). House numbers come right after the street name ("Франка 12", "Франка, 12-А").
 */
export function findAddresses(text, index) {
  const t = low(text);
  const out = [];
  const taken = [];
  for (const stem of index.stems) {
    const re = new RegExp(`(^|[^а-яіїєґʼ])(${stem}[а-яіїєґʼ]*)([^\\n]{0,40})`, 'g');
    let m;
    while ((m = re.exec(t))) {
      const at = m.index + m[1].length;
      if (taken.some(([a, b]) => at >= a && at < b)) continue;
      taken.push([at, at + m[2].length]);
      const cands = index.byStem.get(stem);
      const rest = m[3];
      let pick = cands.find((c) => c.second && rest.includes(c.second))
        || cands.find((c) => c.main) || cands[0];
      const houses = index.streets[pick.name] || {};
      let house = null;
      const hm = rest.match(/^[\s,.]*(?:[а-яіїєґ]{3,}[\s,.]+)?(?:буд\.?\s*|будинок\s*|№\s*)?(\d{1,3}(?:\s*-?\s*[а-яa-z](?![а-яa-z]))?(?:\/\d{1,3})?)/);
      if (hm) {
        const raw = hm[1].replace(/\s+/g, '').toUpperCase().replace(/^(\d+)-?([А-ЯA-Z])$/, '$1-$2');
        house = [raw, raw.replace('-', ''), hm[1].replace(/\D.*$/, '')].find((h) => houses[h] != null) || null;
      }
      const groups = house ? String(houses[house]).split(',').filter(Boolean) : [];
      if (!out.some((a) => a.street === pick.name && a.house === house)) out.push({ street: pick.name, house, groups });
    }
  }
  return out;
}

/**
 * One comment -> signal for the site, or null if it says nothing usable.
 * { date, url, text, state: 'on'|'off', groups: [...], addresses: [{street, house, groups}] }
 * Groups: mentioned explicitly ("3.2 дали") or, failing that, of the houses mentioned.
 */
export function commentSignal(c, index) {
  const state = powerState(c.text);
  if (!state) return null;
  const addresses = findAddresses(c.text, index);
  let groups = mentionedGroups(c.text);
  if (!groups.length) groups = [...new Set(addresses.flatMap((a) => a.groups))];
  if (!groups.length && !addresses.length) return null;
  return { date: c.date, url: c.url, text: c.text.slice(0, 300), state, groups, addresses };
}

/**
 * Totals in the same shape as the residents' reports server (worker/): per address and per group,
 * { on, off, last, lastStatus }, so the site can merge both.
 */
export function summarize(signals, windowMin, now = Date.now()) {
  const recent = signals.filter((s) => now - new Date(s.date).getTime() < windowMin * 60000)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  const byAddr = new Map();
  const groups = {};
  for (const s of recent) {
    for (const a of s.addresses) {
      if (!a.house) continue;
      const k = `${a.street}|${a.house}`;
      const x = byAddr.get(k) || { s: a.street, h: a.house, g: a.groups, on: 0, off: 0 };
      x[s.state] += 1; x.last = s.date; x.lastStatus = s.state;
      byAddr.set(k, x);
    }
    for (const g of s.groups) {
      const x = groups[g] || (groups[g] = { on: 0, off: 0 });
      x[s.state] += 1; x.last = s.date; x.lastStatus = s.state;
    }
  }
  return { windowMin, addresses: [...byAddr.values()], groups };
}
