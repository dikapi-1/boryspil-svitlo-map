// Placing house numbers along an OSM street line when the buildings themselves have no address.
// Pure functions, coordinates are [lat, lon].

const M_PER_DEG = 111320;

/** Local planar projection around a reference latitude, in meters. */
function toXY([lat, lon], lat0) {
  return [lon * M_PER_DEG * Math.cos((lat0 * Math.PI) / 180), lat * M_PER_DEG];
}
function fromXY([x, y], lat0) {
  return [y / M_PER_DEG, x / (M_PER_DEG * Math.cos((lat0 * Math.PI) / 180))];
}

/** Joins OSM ways that share end points; returns the longest resulting chain. */
export function longestChain(ways) {
  const key = (p) => `${p[0]},${p[1]}`;
  const pool = ways.filter((w) => w.length >= 2).map((w) => [...w]);
  const chains = [];
  while (pool.length) {
    let chain = pool.shift();
    let grown = true;
    while (grown) {
      grown = false;
      for (let i = 0; i < pool.length; i++) {
        const w = pool[i];
        const [cs, ce, ws, we] = [key(chain[0]), key(chain[chain.length - 1]), key(w[0]), key(w[w.length - 1])];
        if (ce === ws) chain = chain.concat(w.slice(1));
        else if (ce === we) chain = chain.concat([...w].reverse().slice(1));
        else if (cs === we) chain = w.concat(chain.slice(1));
        else if (cs === ws) chain = [...w].reverse().concat(chain.slice(1));
        else continue;
        pool.splice(i, 1);
        grown = true;
        break;
      }
    }
    chains.push(chain);
  }
  let best = null, bestLen = -1;
  for (const c of chains) {
    const len = makeLine(c).length;
    if (len > bestLen) { best = c; bestLen = len; }
  }
  return best;
}

/**
 * Like longestChain, but then keeps adding the other pieces of the street (OSM often splits a street
 * into disconnected ways): the piece whose end is closest to either end of the chain is attached,
 * if the gap is under `maxGap` meters and the piece leads away from the chain.
 */
export function streetChain(ways, maxGap = 150) {
  const key = (p) => `${p[0]},${p[1]}`;
  // All connected chains first.
  const pool = ways.filter((w) => w.length >= 2).map((w) => [...w]);
  const chains = [];
  while (pool.length) {
    let chain = pool.shift();
    let grown = true;
    while (grown) {
      grown = false;
      for (let i = 0; i < pool.length; i++) {
        const w = pool[i];
        const [cs, ce, ws, we] = [key(chain[0]), key(chain[chain.length - 1]), key(w[0]), key(w[w.length - 1])];
        if (ce === ws) chain = chain.concat(w.slice(1));
        else if (ce === we) chain = chain.concat([...w].reverse().slice(1));
        else if (cs === we) chain = w.concat(chain.slice(1));
        else if (cs === ws) chain = [...w].reverse().concat(chain.slice(1));
        else continue;
        pool.splice(i, 1);
        grown = true;
        break;
      }
    }
    chains.push(chain);
  }
  if (!chains.length) return null;
  const lat0 = chains[0][0][0];
  const dist = (a, b) => { const [ax, ay] = toXY(a, lat0), [bx, by] = toXY(b, lat0); return Math.hypot(ax - bx, ay - by); };
  chains.sort((a, b) => makeLine(b).length - makeLine(a).length);
  let chain = chains.shift();
  const gapStarts = new Set(); // first points of pieces attached across a gap (no road in between)
  for (;;) {
    let best = null;
    for (let i = 0; i < chains.length; i++) {
      const c = chains[i];
      const head = chain[0], tail = chain[chain.length - 1];
      const options = [
        { at: 'tail', piece: c, gap: dist(tail, c[0]), far: dist(head, c[c.length - 1]) > dist(head, tail) },
        { at: 'tail', piece: [...c].reverse(), gap: dist(tail, c[c.length - 1]), far: dist(head, c[0]) > dist(head, tail) },
        { at: 'head', piece: c, gap: dist(head, c[c.length - 1]), far: dist(tail, c[0]) > dist(head, tail) },
        { at: 'head', piece: [...c].reverse(), gap: dist(head, c[0]), far: dist(tail, c[c.length - 1]) > dist(head, tail) },
      ];
      for (const o of options) if (o.far && o.gap <= maxGap && (!best || o.gap < best.gap)) best = { ...o, i };
    }
    if (!best) break;
    gapStarts.add(best.at === 'tail' ? best.piece[0] : chain[0]);
    chain = best.at === 'tail' ? chain.concat(best.piece) : best.piece.concat(chain);
    chains.splice(best.i, 1);
  }
  chain.gapStarts = gapStarts;
  return chain;
}

/** Prepares a polyline for projection: cumulative distances in meters. */
export function makeLine(coords) {
  const lat0 = coords[0][0];
  const xy = coords.map((p) => toXY(p, lat0));
  const cum = [0];
  for (let i = 1; i < xy.length; i++) cum.push(cum[i - 1] + Math.hypot(xy[i][0] - xy[i - 1][0], xy[i][1] - xy[i - 1][1]));
  return { coords, xy, cum, lat0, length: cum[cum.length - 1], gapStarts: coords.gapStarts || new Set() };
}

/** Projects a point onto the line: distance along (s), distance from (d), side (+1 left, -1 right). */
export function project(line, p) {
  const [px, py] = toXY(p, line.lat0);
  let best = { s: 0, d: Infinity, side: 1 };
  for (let i = 1; i < line.xy.length; i++) {
    const [ax, ay] = line.xy[i - 1], [bx, by] = line.xy[i];
    const dx = bx - ax, dy = by - ay;
    const L2 = dx * dx + dy * dy || 1e-9;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L2));
    const qx = ax + t * dx, qy = ay + t * dy;
    const d = Math.hypot(px - qx, py - qy);
    if (d < best.d) {
      const cross = dx * (py - ay) - dy * (px - ax);
      best = { s: line.cum[i - 1] + t * Math.sqrt(L2), d, side: cross >= 0 ? 1 : -1 };
    }
  }
  return best;
}

/** Point at distance s along the line, moved `offset` meters to the given side. */
export function pointAt(line, s, side, offset) {
  s = Math.max(0, Math.min(line.length, s));
  let i = 1;
  while (i < line.cum.length - 1 && line.cum[i] < s) i++;
  const [ax, ay] = line.xy[i - 1], [bx, by] = line.xy[i];
  const seg = line.cum[i] - line.cum[i - 1] || 1e-9;
  const t = (s - line.cum[i - 1]) / seg;
  const nx = -(by - ay) / seg, ny = (bx - ax) / seg; // left normal
  return fromXY([ax + t * (bx - ax) + side * offset * nx, ay + t * (by - ay) + side * offset * ny], line.lat0);
}

/**
 * Builds a function house number -> {s, side} for one street.
 * anchors: [{n, s, side}] from buildings whose address is known.
 * maxN: largest house number on the street (from DTEK).
 * toCenterStart: true when the line's start is the end nearer to the city centre.
 */
export function numberModel(line, anchors, maxN, toCenterStart) {
  const uniq = [];
  const seen = new Set();
  for (const a of anchors) if (!seen.has(a.n)) { seen.add(a.n); uniq.push(a); }

  // Side of odd/even numbers: from anchors if possible, else the Ukrainian convention
  // (odd numbers on the left when walking towards higher numbers).
  const sideVotes = { 1: 0, 0: 0 };
  let slope, intercept, kind;
  if (uniq.length >= 2) {
    const mn = uniq.reduce((a, b) => a + b.n, 0) / uniq.length;
    const ms = uniq.reduce((a, b) => a + b.s, 0) / uniq.length;
    let num = 0, den = 0;
    for (const a of uniq) { num += (a.n - mn) * (a.s - ms); den += (a.n - mn) ** 2; }
    slope = den ? num / den : 0;
    intercept = ms - slope * mn;
    kind = 'fit';
  }
  const fallbackSlope = line.length / Math.max(maxN, 2);
  if (kind !== 'fit' || Math.abs(slope) < 0.5 || Math.abs(slope) > 60) {
    // Not enough anchors (or a nonsense fit): numbers grow away from the centre, evenly spread.
    let dir = toCenterStart ? 1 : -1;
    if (uniq.length === 1) {
      // One anchor decides the direction: pick the one that puts it closer to where it really is.
      const a = uniq[0];
      const fwd = Math.abs(a.n * fallbackSlope - a.s), back = Math.abs(line.length - a.n * fallbackSlope - a.s);
      dir = fwd <= back ? 1 : -1;
    }
    slope = dir * fallbackSlope;
    intercept = dir === 1 ? 0 : line.length;
    kind = uniq.length === 1 ? 'one-anchor' : 'convention';
  }
  const dir = Math.sign(slope) || 1;
  for (const a of uniq) sideVotes[a.n % 2] += a.side * dir; // side relative to the numbering direction
  const sideFor = (n) => {
    const v = sideVotes[n % 2] || -sideVotes[(n + 1) % 2];
    const rel = v ? Math.sign(v) : (n % 2 === 1 ? 1 : -1);
    return rel * dir;
  };
  const linear = (n) => intercept + slope * n;
  // With two or more anchors, interpolate between the neighbouring known numbers (both sides of the
  // street), and continue past the ends with the fitted slope. Leave-one-out test on OSM addresses
  // (14.12.2026): median error 41 m, against 76 m for one straight fit and ~200 m for the convention.
  const pts = [...uniq].sort((a, b) => a.n - b.n);
  const along = (n) => {
    if (pts.length < 2) return linear(n);
    const lo = [...pts].reverse().find((p) => p.n <= n), hi = pts.find((p) => p.n >= n);
    if (lo && hi) return hi.n === lo.n ? lo.s : lo.s + ((hi.s - lo.s) * (n - lo.n)) / (hi.n - lo.n);
    const ref = lo || hi;
    return ref.s + slope * (n - ref.n);
  };
  return { kind, at: (n) => ({ s: along(n), side: sideFor(n) }) };
}

/**
 * Numbering model that also uses where the street's buildings are and which numbers DTEK lists.
 * Each side of the street (odd / even) is handled on its own: houses are spread by their rank in the
 * DTEK list of that side, over the stretch of the street where buildings stand on that side, and
 * between known houses (anchors) when there are any.
 * spans: {1: [from, to], -1: [from, to]} by side of the line (+1 left), or missing for the whole line.
 * numbers: all house numbers DTEK has on this street.
 */
export function rankModel(line, anchors, numbers, toCenterStart, spans = {}) {
  const maxN = Math.max(2, ...numbers, ...anchors.map((a) => a.n));
  const base = numberModel(line, anchors, maxN, toCenterStart);
  let dir = Math.sign(base.at(maxN).s - base.at(1).s) || (toCenterStart ? 1 : -1);
  const uniq = [];
  const seen = new Set();
  for (const a of anchors) if (!seen.has(a.n)) { seen.add(a.n); uniq.push(a); }
  if (uniq.length === 1) {
    // One known house decides the direction: the one that puts it closer to where it is,
    // with numbers spread over the stretch where buildings stand.
    const a = uniq[0];
    const all = [...new Set(numbers)].sort((x, y) => x - y);
    const f = all.length > 1 ? Math.max(0, all.filter((n) => n < a.n).length) / (all.length - 1) : 0.5;
    const [lo, hi] = spans[a.side] || [0, line.length];
    const fwd = Math.abs(lo + f * (hi - lo) - a.s), back = Math.abs(hi - f * (hi - lo) - a.s);
    if (fwd !== back) dir = fwd < back ? 1 : -1;
  }
  const models = {};
  for (const par of [0, 1]) {
    const list = [...new Set(numbers.filter((n) => n % 2 === par))].sort((a, b) => a - b);
    if (list.length < 2) continue;
    // Fractional rank of any number among this side's numbers (also for anchors of the other side).
    const rank = (n) => {
      if (n <= list[0]) return (n - list[0]) / 2;
      if (n >= list[list.length - 1]) return list.length - 1 + (n - list[list.length - 1]) / 2;
      let i = 0;
      while (list[i + 1] < n) i++;
      return i + (n - list[i]) / (list[i + 1] - list[i]);
    };
    const side = base.at(list[0]).side;
    const [a, b] = spans[side] || [0, line.length];
    const startS = dir > 0 ? a : b, endS = dir > 0 ? b : a;
    // Knots: (rank, s), monotone along the numbering direction.
    let knots = uniq.map((k) => ({ r: rank(k.n), s: k.s })).sort((x, y) => x.r - y.r);
    knots = knots.filter((k, i) => i === 0 || (k.s - knots[i - 1].s) * dir > 0); // drop anchors that go backwards
    const first = { r: 0, s: startS }, last = { r: list.length - 1, s: endS };
    if (!knots.length || (knots[0].r > 0 && (knots[0].s - startS) * dir > 0)) knots.unshift(first);
    const lk = knots[knots.length - 1];
    if (lk.r < list.length - 1 && (endS - lk.s) * dir > 0) knots.push(last);
    models[par] = { rank, knots, side };
  }
  return {
    kind: base.kind,
    at(n) {
      const m = models[n % 2];
      if (!m) return base.at(n);
      const r = m.rank(n), k = m.knots;
      if (k.length < 2) return base.at(n);
      let i = 0;
      while (i < k.length - 2 && k[i + 1].r < r) i++;
      const [p, q] = [k[i], k[i + 1]];
      let s = p.s + ((q.s - p.s) * (r - p.r)) / (q.r - p.r || 1);
      s = Math.max(0, Math.min(line.length, s));
      return { s, side: m.side };
    },
  };
}
