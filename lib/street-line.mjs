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

/** Prepares a polyline for projection: cumulative distances in meters. */
export function makeLine(coords) {
  const lat0 = coords[0][0];
  const xy = coords.map((p) => toXY(p, lat0));
  const cum = [0];
  for (let i = 1; i < xy.length; i++) cum.push(cum[i - 1] + Math.hypot(xy[i][0] - xy[i - 1][0], xy[i][1] - xy[i - 1][1]));
  return { coords, xy, cum, lat0, length: cum[cum.length - 1] };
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
  return { kind, at: (n) => ({ s: intercept + slope * n, side: sideFor(n) }) };
}
