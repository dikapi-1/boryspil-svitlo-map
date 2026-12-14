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
//   street    house could not be placed; it is listed on the street's line instead

import { streetKeys, houseKey, houseNumber } from './normalize.mjs';
import { longestChain, makeLine, project, pointAt } from './street-line.mjs';

const SNAP_METERS = 35;
const EXTRAPOLATE_MAX = 10; // house numbers beyond the last known neighbour
// Measured by hiding known OSM addresses (13.12.2026): interpolation between neighbours has a
// median error of ~21 m, extrapolation up to 10 numbers ~26 m; spreading numbers along a street
// with no known houses was ~180 m off, so that is not done.

function centroid(ring) {
  let la = 0, lo = 0;
  for (const [a, b] of ring) { la += a; lo += b; }
  return [la / ring.length, lo / ring.length];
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
  return (name) => {
    const { full, loose } = streetKeys(name);
    if (fullKeys.has(full)) return full;
    const typeOk = (k) => { const t = k.split('|')[0]; return t === '' || full.startsWith('|') || full.startsWith(`${t}|`); };
    const sameWords = [...(looseToFull.get(loose) || [])].filter(typeOk);
    if (sameWords.length === 1) return sameWords[0]; // "Київський Шлях" without a type
    // "вул. Франка Івана" vs "вулиця Франка": one name is the other plus a first name.
    // Words may differ only in the ending ("Валентина" / "Валентини"); numbers must be equal.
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
    if (cands.length === 1) return cands[0];
    const sameType = cands.filter((k) => k.split('|')[0] === type);
    return sameType.length === 1 ? sameType[0] : null;
  };
}

export function matchAddresses(osm, groups) {
  // 1. Buildings with centroids; give address-less buildings the address of a node inside them.
  const blds = osm.buildings.map((b) => ({ ...b, c: centroid(b.g), groups: new Set(), addrs: [], quality: null }));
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
      blds.push({ id: `wm${w.id}`, s: w.s, h: w.h, g: w.g, c, groups: new Set(), addrs: [], quality: null, src: 'wikimapia' });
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
  const resolve = makeStreetResolver([
    ...blds.filter((b) => b.s).map((b) => b.s),
    ...(osm.streets || []).map((s) => s.n),
  ]);

  const stats = {
    addresses: 0, noGroup: 0, exact: 0, viaWikimapia: 0, viaSlash: 0, approxBuilding: 0, approxPoint: 0, onStreet: 0, unplaced: 0,
    streetsTotal: 0, streetsFound: 0,
  };
  const points = [];
  const streetFeatures = [];
  const unplaced = [];

  for (const [street, houses] of Object.entries(groups.streets)) {
    stats.streetsTotal++;
    const key = resolve(street);
    if (key) stats.streetsFound++;
    const idx = key ? byStreet.get(key) : null;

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
        gl.forEach((x) => b.groups.add(x));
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
    // Extrapolation along the street line from the two nearest same-parity neighbours.
    let line = null;
    const lineFor = () => {
      if (line === null) {
        const ways = key ? lines.get(key) : null;
        line = ways ? makeLine(longestChain(ways)) : false;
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
      const nb = grid.near(pos, SNAP_METERS, (it) => !it.h && it.quality !== 'exact');
      if (nb) {
        gl.forEach((x) => nb.groups.add(x));
        nb.addrs.push(`${street} ${house}`);
        nb.quality = 'approx';
        stats.approxBuilding++;
      } else {
        points.push({ c: pos, a: `${street} ${house}`, g: gl });
        stats.approxPoint++;
      }
    }

    // 4. Whatever is left is listed on the street line, if OSM has one.
    if (!leftovers.length) continue;
    const geom = key ? lines.get(key) : null;
    if (geom) {
      const counts = {};
      for (const { gl } of leftovers) for (const x of gl) counts[x] = (counts[x] || 0) + 1;
      streetFeatures.push({
        street,
        houses: leftovers.map(({ house, gl }) => `${house}:${gl.join('+')}`).join(' '),
        g: Object.keys(counts).sort((a, b) => counts[b] - counts[a]),
        geom,
      });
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
      properties: { a: s.street, g: s.g, q: 'street', h: s.houses },
      geometry: { type: 'MultiLineString', coordinates: s.geom.map(ll) },
    });
  }
  for (const b of blds) {
    if (!b.groups.size) continue;
    features.push({
      type: 'Feature',
      properties: { a: b.addrs.join('; '), g: [...b.groups].sort(), q: b.quality, ...(b.src && b.quality === 'exact' ? { src: 'wm' } : {}) },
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
