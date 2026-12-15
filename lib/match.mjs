// Matches DTEK addresses (street -> house -> groups) to OSM buildings.
// Pure function, runs in Node and in the browser.
//
// Input osm: { buildings: [{id, s, h, g:[[lat,lon],...]}], addrNodes: [{s, h, lat, lon}],
//              streets: [{n, g:[[lat,lon],...]}],
//              extra: [{id, s, h, g:[[lat,lon],...]}] }   optional addressed outlines (Wikimapia)
// Input groups: { streets: { "вул. Соборна": { "6": "5.2,4.2", ... } } }
// Output: { features: GeoJSON features, stats, unplaced: [[street, house, groups]] }
//
// Placement, from best to worst:
//   exact     the OSM building has this address
//   approx    position interpolated between numbered neighbours, snapped to an unaddressed building
//   point     interpolated position with no building nearby
//   street    house could not be placed; it is listed on a piece of the street's line instead.
//             The line is cut into pieces by house number (using the placed houses of the same street,
//             or the usual numbering from the centre), one piece per run of houses with the same
//             groups, odd and even sides separately. Positions along the street are rough.

import { streetKeys, houseKey, houseNumber } from './normalize.mjs';
import { streetChain, makeLine, project, pointAt, rankModel } from './street-line.mjs';

const SNAP_METERS = 35;
const EXTRAPOLATE_MAX = 10; // house numbers beyond the last known neighbour
const CENTER = [50.3497, 30.9555]; // Boryspil centre: house numbers usually grow away from it
const SIDE_OFFSET = 2.5;
const FRONT_MIN_AREA = 40; // m²: smaller buildings (sheds, garages) do not mark where houses stand
const FRONT_MAX_DIST = 60; // m from the street line // meters: odd and even sides are drawn as two parallel lines, kept inside the roadway
// Measured by hiding known OSM addresses (13.12.2026): interpolation between neighbours has a
// median error of ~21 m, extrapolation up to 10 numbers ~26 m; spreading numbers along a street
// with no known houses was ~180 m off, so that is not done.

// A building can hold several DTEK addresses (flats, offices) with different groups: count them,
// so the building is coloured by the group most of its addresses have.
function addGroups(b, gl) {
  for (const x of gl) b.groups.set(x, (b.groups.get(x) || 0) + 1);
}
function byCount(m) {
  return [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([g]) => g);
}

function centroid(ring) {
  let la = 0, lo = 0;
  for (const [a, b] of ring) { la += a; lo += b; }
  return [la / ring.length, lo / ring.length];
}

function areaM2(ring) {
  const k = 111320 * 111320 * Math.cos((ring[0][0] * Math.PI) / 180);
  let a = 0;
  for (let i = 1; i < ring.length; i++) a += ring[i - 1][1] * ring[i][0] - ring[i][1] * ring[i - 1][0];
  return (Math.abs(a) / 2) * k;
}

/**
 * For every house-sized building, the OSM street key of the nearest named street line within
 * FRONT_MAX_DIST: the building most likely faces that street.
 */
function nearestStreets(blds, lines) {
  const cell = 0.002;
  const grid = new Map();
  for (const [k, ways] of lines) {
    for (const g of ways) {
      if (g.length < 2) continue;
      const ln = makeLine(g);
      const cells = new Set(g.map(([la, lo]) => `${Math.floor(la / cell)}:${Math.floor(lo / cell)}`));
      for (const c of cells) {
        if (!grid.has(c)) grid.set(c, []);
        grid.get(c).push({ k, ln });
      }
    }
  }
  const out = new Map();
  for (const b of blds) {
    if (areaM2(b.g) < FRONT_MIN_AREA) continue;
    const ci = Math.floor(b.c[0] / cell), cj = Math.floor(b.c[1] / cell);
    const seen = new Set();
    let best = null, bestD = FRONT_MAX_DIST;
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
      for (const w of grid.get(`${ci + di}:${cj + dj}`) || []) {
        if (seen.has(w)) continue;
        seen.add(w);
        const d = project(w.ln, b.c).d;
        if (d < bestD) { best = w.k; bestD = d; }
      }
    }
    if (best) out.set(b, best);
  }
  return out;
}

function pointInRing(lat, lon, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [yi, xi] = ring[i], [yj, xj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function meters(a, b) {
  const dLat = (a[0] - b[0]) * 111320;
  const dLon = (a[1] - b[1]) * 111320 * Math.cos((a[0] * Math.PI) / 180);
  return Math.hypot(dLat, dLon);
}

// Simple grid index of building centroids for nearest-neighbour lookups.
function makeGrid(items, cell = 0.0005) {
  const grid = new Map();
  const key = (la, lo) => `${Math.floor(la / cell)}:${Math.floor(lo / cell)}`;
  for (const it of items) {
    const k = key(it.c[0], it.c[1]);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(it);
  }
  const around = function* (p) {
    const ci = Math.floor(p[0] / cell), cj = Math.floor(p[1] / cell);
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) yield* grid.get(`${ci + di}:${cj + dj}`) || [];
  };
  return {
    near(p, maxM, filter) {
      let best = null, bestD = maxM;
      for (const it of around(p)) {
        if (filter && !filter(it)) continue;
        const d = meters(p, it.c);
        if (d <= bestD) { best = it; bestD = d; }
      }
      return best;
    },
    inside(p) {
      for (const it of around(p)) if (pointInRing(p[0], p[1], it.g)) return it;
      return null;
    },
  };
}

function commonPrefix(a, b) {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return i;
}

/** Finds the OSM street key for a DTEK street name among the given OSM full keys. */
export function makeStreetResolver(osmNames) {
  const fullKeys = new Set();
  const looseToFull = new Map();
  for (const n of osmNames) {
    const { full, loose } = streetKeys(n);
    fullKeys.add(full);
    if (!looseToFull.has(loose)) looseToFull.set(loose, new Set());
    looseToFull.get(loose).add(full);
  }
  const resolve = (name) => {
    const { full, loose } = streetKeys(name);
    if (fullKeys.has(full)) return full;
    const typeOk = (k) => { const t = k.split('|')[0]; return t === '' || full.startsWith('|') || full.startsWith(`${t}|`); };
    const sameWords = [...(looseToFull.get(loose) || [])].filter(typeOk);
    if (sameWords.length === 1) return sameWords[0]; // "Київський Шлях" without a type
    // "вул. Франка Івана" vs "вулиця Франка": one name is the other plus a first name.
    // Words may differ only in the ending ("Валентина" / "Валентини"); numbers must be equal.
    const cands = subsetCandidates(full);
    if (cands.length === 1) return cands[0];
    const [type] = full.split('|');
    const sameType = cands.filter((k) => k.split('|')[0] === type);
    return sameType.length === 1 ? sameType[0] : null;
  };
  function subsetCandidates(full) {
    const [type, words] = full.split('|');
    const mine = words.split(' ');
    const same = (a, b) => a === b
      || (!/\d/.test(a) && Math.abs(a.length - b.length) <= 1 && Math.min(a.length, b.length) >= 5
        && commonPrefix(a, b) >= Math.max(a.length, b.length) - 2);
    const digits = (ws) => ws.filter((w) => /\d/.test(w)).sort().join(' ');
    const cands = [...fullKeys].filter((k) => {
      const [t, w] = k.split('|');
      if (t !== type && t !== '' && type !== '') return false;
      const other = w.split(' ');
      if (digits(other) !== digits(mine)) return false;
      const [small, big] = other.length <= mine.length ? [other, mine] : [mine, other];
      return small.every((x) => big.some((y) => same(x, y))) && small.some((x) => x.length > 3);
    });
    return cands;
  }
  /** Other OSM names of the same street with the same type ("вулиця Франка" / "вулиця Івана Франка"). */
  resolve.related = (key) => {
    const type = key.split('|')[0];
    return subsetCandidates(key).filter((k) => k !== key && k.split('|')[0] === type);
  };
  return resolve;
}

/**
 * Options: center [lat, lon] of the settlement (house numbers usually grow away from it),
 * prefix put in front of street names on the map ("с. Іванків, " for village streets),
 * spread: put houses that are only on the street line onto unaddressed buildings along that street
 *   (see spreadOnBuildings; used for the villages, where OSM has outlines but almost no numbers).
 */
export function matchAddresses(osm, groups, { center = CENTER, prefix = '', spread = false } = {}) {
  // 1. Buildings with centroids; give address-less buildings the address of a node inside them.
  const blds = osm.buildings.map((b) => ({ ...b, c: centroid(b.g), groups: new Map(), addrs: [], quality: null }));
  let grid = makeGrid(blds);
  for (const n of osm.addrNodes || []) {
    const b = grid.inside([n.lat, n.lon]);
    if (b && !b.h) { b.s = n.s; b.h = n.h; }
  }
  // Extra addressed outlines (Wikimapia "вул. X, N"): the address goes to the OSM building that
  // contains the outline's centre, or to an unaddressed OSM building inside the outline (outlines
  // are often whole plots). OSM's own address always wins. With no OSM building, the outline is used.
  let added = 0;
  for (const w of osm.extra || []) {
    if (!w.g || w.g.length < 3 || !w.s || !w.h) continue;
    const c = centroid(w.g);
    let b = grid.inside(c) || grid.near(c, 40, (it) => !it.h && pointInRing(it.c[0], it.c[1], w.g));
    if (b) {
      if (!b.h) { b.s = w.s; b.h = w.h; b.src = 'wikimapia'; }
    } else {
      blds.push({ id: `wm${w.id}`, s: w.s, h: w.h, g: w.g, c, groups: new Map(), addrs: [], quality: null, src: 'wikimapia' });
      added++;
    }
  }
  if (added) grid = makeGrid(blds);

  // 2. Indexes by OSM street key: houses -> building, and street lines.
  const byStreet = new Map();
  for (const b of blds) {
    if (!b.s || !b.h) continue;
    const { full } = streetKeys(b.s);
    if (!byStreet.has(full)) byStreet.set(full, new Map());
    for (const part of String(b.h).split(/[;,]/)) {
      const hk = houseKey(part);
      if (!byStreet.get(full).has(hk)) byStreet.get(full).set(hk, b);
    }
  }
  const lines = new Map();
  for (const s of osm.streets || []) {
    const { full } = streetKeys(s.n);
    if (!lines.has(full)) lines.set(full, []);
    lines.get(full).push(s.g);
  }
  let fronts = null; // building -> street key, computed when first needed
  const resolve = makeStreetResolver([
    ...blds.filter((b) => b.s).map((b) => b.s),
    ...(osm.streets || []).map((s) => s.n),
  ]);

  const stats = {
    addresses: 0, noGroup: 0, exact: 0, viaWikimapia: 0, viaSlash: 0, approxBuilding: 0, approxPoint: 0, spreadBuilding: 0, onStreet: 0, unplaced: 0,
    streetsTotal: 0, streetsFound: 0,
  };
  const points = [];
  const streetFeatures = [];
  const unplaced = [];

  const claimed = new Set(Object.keys(groups.streets).map(resolve).filter(Boolean));
  for (const [dtekStreet, houses] of Object.entries(groups.streets)) {
    const street = prefix + dtekStreet;
    stats.streetsTotal++;
    const key = resolve(dtekStreet);
    if (key) stats.streetsFound++;
    // OSM sometimes names parts of one street differently ("вулиця Франка" and "вулиця Івана Франка"):
    // houses of the other names count too, after the main one; lines are joined only where they touch.
    // Only names that contain all words of the main one exactly, and that no other DTEK street uses
    // ("вулиця Літописна" is not "вулиця Нестора-Літописця", "Карпенка" is not "Карпенка-Карого").
    const words = key ? key.split('|')[1].split(' ') : [];
    const keys = key
      ? [key, ...resolve.related(key).filter((k) => !claimed.has(k) && words.every((w) => k.split('|')[1].split(' ').includes(w)))]
      : [];
    let idx = null;
    if (keys.length) {
      idx = new Map();
      for (const k of keys) for (const [h, b] of byStreet.get(k) || []) if (!idx.has(h)) idx.set(h, b);
    }

    // Known positions on this street by house number, for interpolation.
    const known = [];
    const pending = [];
    for (const [house, g] of Object.entries(houses)) {
      stats.addresses++;
      const gl = g ? g.split(',').filter(Boolean) : [];
      if (!gl.length) { stats.noGroup++; continue; }
      const hk = houseKey(house);
      let b = idx?.get(hk);
      let via = 'exact';
      if (!b && hk.includes('/')) { b = idx?.get(hk.split('/')[0]); via = 'slash'; }
      if (b) {
        addGroups(b, gl);
        b.addrs.push(`${street} ${house}`);
        b.quality = 'exact';
        stats[via === 'exact' ? 'exact' : 'viaSlash']++;
        if (b.src === 'wikimapia') stats.viaWikimapia++;
        const n = houseNumber(house);
        if (n != null && via === 'exact') known.push({ n, c: b.c });
      } else {
        pending.push({ house, gl });
      }
    }

    // 3. Interpolate the rest between neighbours with the same parity, then snap to a nearby
    //    building that has no address of its own.
    known.sort((a, b) => a.n - b.n);
    const leftovers = [];
    const placedPos = [];
    // Extrapolation along the street line from the two nearest same-parity neighbours.
    let line = null;
    const lineFor = () => {
      if (line === null) {
        const ways = keys.flatMap((k) => lines.get(k) || []);
        const chain = ways.length ? streetChain(ways) : null;
        line = chain ? makeLine(chain) : false;
      }
      return line;
    };
    const extrapolate = (n) => {
      const same = known.filter((k) => k.n % 2 === n % 2);
      if (same.length < 2) return null;
      const below = same.filter((k) => k.n < n), above = same.filter((k) => k.n > n);
      const two = above.length === 0 ? same.slice(-2) : below.length === 0 ? same.slice(0, 2) : null;
      if (!two || two[0].n === two[1].n) return null;
      const near = above.length === 0 ? two[1] : two[0];
      if (Math.abs(near.n - n) > EXTRAPOLATE_MAX) return null;
      const ln = lineFor();
      if (!ln) return null;
      const [p0, p1] = two.map((k) => project(ln, k.c));
      if (p0.d > 80 || p1.d > 80) return null;
      let slope = (p1.s - p0.s) / (two[1].n - two[0].n);
      slope = Math.sign(slope) * Math.min(Math.abs(slope), 25);
      const pn = near === two[0] ? p0 : p1;
      return pointAt(ln, pn.s + slope * (n - near.n), pn.side, Math.min(pn.d, 25));
    };
    for (const { house, gl } of pending) {
      const n = houseNumber(house);
      let pos = null;
      if (n != null && known.length) {
        const exactBase = known.find((k) => k.n === n);
        const same = known.filter((k) => k.n % 2 === n % 2);
        const lo = [...same].reverse().find((k) => k.n < n);
        const hi = same.find((k) => k.n > n);
        if (exactBase) pos = exactBase.c; // "12а" next to "12"
        else if (lo && hi && hi.n - lo.n <= 40 && meters(lo.c, hi.c) < 600) {
          const t = (n - lo.n) / (hi.n - lo.n);
          pos = [lo.c[0] + (hi.c[0] - lo.c[0]) * t, lo.c[1] + (hi.c[1] - lo.c[1]) * t];
        }
      }
      if (!pos && n != null) pos = extrapolate(n);
      if (!pos) { leftovers.push({ house, gl }); continue; }
      if (n != null) placedPos.push({ n, c: pos });
      const nb = grid.near(pos, SNAP_METERS, (it) => !it.h && it.quality !== 'exact');
      if (nb) {
        addGroups(nb, gl);
        nb.addrs.push(`${street} ${house}`);
        nb.quality = 'approx';
        stats.approxBuilding++;
      } else {
        points.push({ c: pos, a: `${street} ${house}`, g: gl });
        stats.approxPoint++;
      }
    }

    // 4. Whatever is left is listed on pieces of the street line, if OSM has one.
    if (!leftovers.length) continue;
    const ln = lineFor();
    if (ln && ln.length > 0) {
      const anchors = [];
      for (const k of [...known, ...placedPos]) {
        const p = project(ln, k.c);
        if (p.d <= 80) anchors.push({ n: k.n, s: p.s, side: p.side });
      }
      const nums = Object.keys(houses).map(houseNumber).filter((n) => n != null);
      const startNearer = meters(ln.coords[0], center) <= meters(ln.coords[ln.coords.length - 1], center);
      // Where buildings stand along each side of the street: houses are spread over that stretch,
      // not over the whole line (streets often run on past the last house).
      if (!fronts) fronts = nearestStreets(blds, lines);
      const along = { 1: [], '-1': [] };
      for (const [b, k] of fronts) {
        if (!keys.includes(k)) continue;
        const p = project(ln, b.c);
        if (p.d <= FRONT_MAX_DIST) along[p.side].push(p.s);
      }
      const spans = {};
      for (const side of [1, -1]) {
        const list = along[side];
        if (list.length >= 2) spans[side] = [Math.min(...list), Math.max(...list)];
      }
      const model = rankModel(ln, anchors, nums, startNearer, spans);
      if (spread) {
        const before = leftovers.length;
        const rest = spreadOnBuildings(ln, leftovers, model, fronts, keys, (b, { house, gl }) => {
          addGroups(b, gl);
          b.addrs.push(`${street} ${house}`);
          b.quality = 'approx';
          b.spread = true;
        });
        stats.spreadBuilding += before - rest.length;
        leftovers.length = 0;
        leftovers.push(...rest);
        if (!leftovers.length) continue;
      }
      for (const piece of streetPieces(ln, leftovers, model)) {
        streetFeatures.push({ street, ...piece, guess: model.kind });
      }
      stats.onStreet += leftovers.length;
    } else {
      for (const { house, gl } of leftovers) unplaced.push([street, house, gl.join(',')]);
      stats.unplaced += leftovers.length;
    }
  }

  const r5 = (x) => Math.round(x * 1e5) / 1e5;
  const ll = (ring) => ring.map(([la, lo]) => [r5(lo), r5(la)]);
  const features = [];
  for (const s of streetFeatures) {
    features.push({
      type: 'Feature',
      properties: { a: s.street, g: s.g, q: 'street', h: s.houses, k: s.guess },
      geometry: { type: 'MultiLineString', coordinates: s.geom.map(ll) },
    });
  }
  for (const b of blds) {
    if (!b.groups.size) continue;
    features.push({
      type: 'Feature',
      properties: { a: b.addrs.join('; '), g: byCount(b.groups), q: b.quality, ...(b.src && b.quality === 'exact' ? { src: 'wm' } : {}), ...(b.l ? { l: b.l } : {}), ...(b.spread && b.quality === 'approx' ? { sp: 1 } : {}) },
      geometry: { type: 'Polygon', coordinates: [ll(b.g)] },
    });
  }
  for (const p of points) {
    features.push({
      type: 'Feature',
      properties: { a: p.a, g: [...new Set(p.g)].sort(), q: 'point' },
      geometry: { type: 'Point', coordinates: [r5(p.c[1]), r5(p.c[0])] },
    });
  }
  return { features, stats, unplaced };
}

const SPREAD_MAX = 45; // m between a house's estimated place along the street and the building it gets

/**
 * Houses with no known place go onto the street's unaddressed buildings, in order: on each side, the
 * houses sorted by their estimated place along the street (numbering model) take the free buildings
 * facing that street in the same order, each the nearest one not past SPREAD_MAX. A building gets one
 * number; "12а" goes with "12". Returns the houses that got no building.
 */
function spreadOnBuildings(ln, leftovers, model, fronts, keys, put) {
  const free = { 1: [], '-1': [] };
  for (const [b, k] of fronts) {
    if (!keys.includes(k) || b.h || b.groups.size) continue;
    const p = project(ln, b.c);
    if (p.d <= FRONT_MAX_DIST) free[p.side].push({ b, s: p.s });
  }
  for (const side of [1, -1]) free[side].sort((x, y) => x.s - y.s);
  const byNumber = new Map();
  const rest = [];
  const items = leftovers.map((x) => {
    const n = houseNumber(x.house);
    return n == null ? { x, n } : { x, n, ...model.at(n) };
  });
  for (const side of [1, -1]) {
    const list = items.filter((it) => it.n != null && it.side === side).sort((a, b) => a.s - b.s || a.n - b.n);
    const bl = free[side];
    let j = 0;
    for (const it of list) {
      const same = byNumber.get(it.n);
      if (same) { put(same, it.x); continue; }
      let best = -1, bestD = SPREAD_MAX;
      for (let i = j; i < bl.length; i++) {
        const d = Math.abs(bl[i].s - it.s);
        if (d <= bestD) { best = i; bestD = d; }
        else if (bl[i].s > it.s) break;
      }
      if (best < 0) { rest.push(it.x); continue; }
      put(bl[best].b, it.x);
      byNumber.set(it.n, bl[best].b);
      j = best + 1;
    }
  }
  for (const it of items) if (it.n == null || (it.side !== 1 && it.side !== -1)) rest.push(it.x);
  return rest;
}

/**
 * Cuts the street line into pieces for houses that could not be placed: each house gets a rough
 * position from the numbering model, then neighbouring houses on the same side with the same
 * groups form one piece. A piece reaches 40 m past its outer houses, or halfway to the next piece.
 */
function streetPieces(ln, leftovers, model) {
  const PAD = 40;
  const items = leftovers.map(({ house, gl }) => {
    const n = houseNumber(house);
    if (n == null) return { house, gl, s: null, side: 0 };
    const at = model.at(n);
    return { house, gl, s: Math.max(0, Math.min(ln.length, at.s)), side: at.side };
  });
  const key = (gl) => [...new Set(gl)].sort().join('+');
  const pieces = [];
  for (const side of [1, -1]) {
    const list = items.filter((x) => x.side === side).sort((a, b) => a.s - b.s);
    const runs = [];
    for (const x of list) {
      const last = runs[runs.length - 1];
      if (last && last.key === key(x.gl)) last.items.push(x);
      else runs.push({ key: key(x.gl), items: [x] });
    }
    runs.forEach((r, i) => {
      const first = r.items[0].s, end = r.items[r.items.length - 1].s;
      const prevEnd = i === 0 ? -Infinity : runs[i - 1].items[runs[i - 1].items.length - 1].s;
      const nextStart = i === runs.length - 1 ? Infinity : runs[i + 1].items[0].s;
      const from = Math.max(0, first - PAD, (prevEnd + first) / 2);
      const to = Math.min(ln.length, end + PAD, (end + nextStart) / 2);
      pieces.push({ side, from, to, items: r.items });
    });
  }
  // Houses without a number go to the piece with the same groups (or the biggest one).
  for (const x of items.filter((y) => y.s === null)) {
    const same = pieces.find((p) => key(p.items[0].gl) === key(x.gl));
    const target = same || pieces.reduce((a, b) => (b.items.length > (a?.items.length || 0) ? b : a), null);
    if (target) target.items.push(x);
    else pieces.push({ side: 0, from: 0, to: ln.length, items: [x] });
  }
  return pieces.map((p) => {
    const counts = {};
    for (const x of p.items) for (const g of x.gl) counts[g] = (counts[g] || 0) + 1;
    return {
      houses: p.items.map((x) => `${x.house}:${x.gl.join('+')}`).join('|'),
      g: Object.keys(counts).sort((a, b) => counts[b] - counts[a]),
      geom: subLine(ln, p.from, p.to, p.side * SIDE_OFFSET),
    };
  });
}

/**
 * The part of the line between distances `from` and `to`, moved sideways by `offset` meters.
 * Returns a list of polylines: the line is broken where two OSM pieces of the street were joined
 * across a gap, so nothing is drawn where there is no road.
 */
function subLine(ln, from, to, offset) {
  if (to - from < 10) { const mid = (from + to) / 2; from = Math.max(0, mid - 5); to = Math.min(ln.length, mid + 5); }
  const side = offset >= 0 ? 1 : -1, d = Math.abs(offset);
  const parts = [[pointAt(ln, from, side, d)]];
  for (let i = 1; i < ln.cum.length - 1; i++) {
    if (ln.cum[i] <= from || ln.cum[i] >= to) continue;
    if (ln.gapStarts.has(ln.coords[i])) {
      parts[parts.length - 1].push(pointAt(ln, ln.cum[i - 1], side, d));
      parts.push([]);
    }
    parts[parts.length - 1].push(pointAt(ln, ln.cum[i], side, d));
  }
  parts[parts.length - 1].push(pointAt(ln, to, side, d));
  return parts.filter((p) => p.length >= 2);
}
