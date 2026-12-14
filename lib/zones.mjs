// Group zones: soft coloured areas showing which outage group covers which part of town,
// drawn under the buildings when the whole town is in view.
//
// Every placed building (its middle) and every street segment (points every SAMPLE_M metres)
// votes for its group. The town is cut into a grid of CELL_M cells; each cell within RADIUS_M
// of a vote takes the group of the nearest vote. Cells of one group are traced into outlines,
// smoothed, and written as GeoJSON. Pure function, tested in test/zones.test.mjs.

const CELL_M = 20;
const RADIUS_M = 80;
const SAMPLE_M = 30;
const MIN_CELLS = 60; // smaller islands (a lone house) are left out
const MIN_HOLE_CELLS = 12; // smaller holes are filled

/** Flat metres around a reference latitude: good enough for a town a few km across. */
function projector(lat0) {
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180), ky = 110540;
  return { fwd: ([lng, lat]) => [lng * kx, lat * ky], inv: ([x, y]) => [x / kx, y / ky] };
}

/** Points (in metres) that stand for a feature: a building's middle, or samples along a street. */
function featurePoints(f, P) {
  const g = f.geometry;
  if (g.type === 'Point') return [P.fwd(g.coordinates)];
  if (g.type === 'Polygon') {
    const ring = g.coordinates[0];
    let x = 0, y = 0;
    for (const c of ring) { const p = P.fwd(c); x += p[0]; y += p[1]; }
    return [[x / ring.length, y / ring.length]];
  }
  const lines = g.type === 'MultiLineString' ? g.coordinates : g.type === 'LineString' ? [g.coordinates] : [];
  const out = [];
  for (const line of lines) {
    for (let i = 1; i < line.length; i++) {
      const a = P.fwd(line[i - 1]), b = P.fwd(line[i]);
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const n = Math.max(1, Math.ceil(len / SAMPLE_M));
      for (let k = i === 1 ? 0 : 1; k <= n; k++) out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
    }
  }
  return out;
}

/** Outlines of the cells where grid[i] === v: closed rings of cell corners [col, row]. */
function traceRings(grid, W, H, v) {
  const at = (c, r) => (c >= 0 && r >= 0 && c < W && r < H ? grid[r * W + c] : -1);
  // Directed edges with the zone on the left; corner (c, r) is the cell's lower-left.
  const next = new Map();
  const key = (c, r) => r * (W + 1) + c;
  const add = (c1, r1, c2, r2) => {
    const k = key(c1, r1);
    if (!next.has(k)) next.set(k, []);
    next.get(k).push([c2, r2]);
  };
  for (let r = 0; r < H; r++) {
    for (let c = 0; c < W; c++) {
      if (at(c, r) !== v) continue;
      if (at(c, r - 1) !== v) add(c, r, c + 1, r); // bottom, going east
      if (at(c + 1, r) !== v) add(c + 1, r, c + 1, r + 1); // right, going north
      if (at(c, r + 1) !== v) add(c + 1, r + 1, c, r + 1); // top, going west
      if (at(c - 1, r) !== v) add(c, r + 1, c, r); // left, going south
    }
  }
  const rings = [];
  for (const [k0, list] of next) {
    while (list.length) {
      const start = [k0 % (W + 1), Math.floor(k0 / (W + 1))];
      const ring = [start];
      let prev = start, cur = list.pop();
      while (cur[0] !== start[0] || cur[1] !== start[1]) {
        ring.push(cur);
        const outs = next.get(key(cur[0], cur[1]));
        // Where two outlines touch at a corner, keep turning left so rings stay simple.
        let pick = 0;
        if (outs.length > 1) {
          const dx = cur[0] - prev[0], dy = cur[1] - prev[1];
          const left = [-dy, dx];
          const i = outs.findIndex((o) => o[0] - cur[0] === left[0] && o[1] - cur[1] === left[1]);
          pick = i >= 0 ? i : 0;
        }
        prev = cur;
        cur = outs.splice(pick, 1)[0];
      }
      rings.push(ring);
    }
  }
  return rings;
}

const area = (ring) => {
  let s = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) s += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]);
  return -s / 2;
};

/** Douglas-Peucker on an open line of points, tolerance in cells. */
function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const [a, b] = [pts[0], pts[pts.length - 1]];
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1e-9;
  let far = 0, at = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const d = Math.abs((b[0] - a[0]) * (a[1] - pts[i][1]) - (a[0] - pts[i][0]) * (b[1] - a[1])) / len;
    if (d > far) { far = d; at = i; }
  }
  if (far <= tol) return [a, b];
  return simplify(pts.slice(0, at + 1), tol).slice(0, -1).concat(simplify(pts.slice(at), tol));
}

/** Straighten the cell stair-steps, then round the corners off (Chaikin, one pass). */
function smooth(ring) {
  // Split the closed ring at its farthest point from the start so both halves simplify well.
  let far = 0;
  ring.forEach((p, i) => { if ((p[0] - ring[0][0]) ** 2 + (p[1] - ring[0][1]) ** 2 > (ring[far][0] - ring[0][0]) ** 2 + (ring[far][1] - ring[0][1]) ** 2) far = i; });
  const closed = ring.concat([ring[0]]);
  let pts = simplify(closed.slice(0, far + 1), 0.75).slice(0, -1).concat(simplify(closed.slice(far), 0.75).slice(0, -1));
  if (pts.length < 3) pts = ring;
  for (let pass = 0; pass < 1; pass++) {
    const out = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      out.push([0.75 * a[0] + 0.25 * b[0], 0.75 * a[1] + 0.25 * b[1]], [0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1]]);
    }
    pts = out;
  }
  return pts;
}

function inside(pt, ring) {
  let ins = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) ins = !ins;
  }
  return ins;
}

/** Map features ({ geometry, properties: { g: ["5.2", ...] } }) -> zone features { properties: { g } }. */
export function buildZones(features) {
  if (!features.length) return [];
  let lat0 = 0, n0 = 0;
  for (const f of features) {
    const c = f.geometry.type === 'Point' ? f.geometry.coordinates : null;
    if (c) { lat0 += c[1]; n0++; }
  }
  const P = projector(n0 ? lat0 / n0 : 50.35);

  // Votes: [x, y, groupIndex]. A building with two groups votes for the first.
  const groups = [];
  const votes = [];
  for (const f of features) {
    const g = f.properties.g?.[0];
    if (!g) continue;
    let gi = groups.indexOf(g);
    if (gi < 0) { groups.push(g); gi = groups.length - 1; }
    for (const p of featurePoints(f, P)) votes.push([p[0], p[1], gi]);
  }
  if (!votes.length) return [];

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of votes) { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); }
  minX -= RADIUS_M * 2; minY -= RADIUS_M * 2; maxX += RADIUS_M * 2; maxY += RADIUS_M * 2;
  const W = Math.ceil((maxX - minX) / CELL_M), H = Math.ceil((maxY - minY) / CELL_M);

  // Bucket votes by RADIUS_M squares for the nearest-vote search.
  const B = RADIUS_M;
  const buckets = new Map();
  for (const v of votes) {
    const k = `${Math.floor((v[0] - minX) / B)},${Math.floor((v[1] - minY) / B)}`;
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(v);
  }
  const grid = new Int16Array(W * H).fill(-1);
  for (let r = 0; r < H; r++) {
    for (let c = 0; c < W; c++) {
      const x = minX + (c + 0.5) * CELL_M, y = minY + (r + 0.5) * CELL_M;
      const bx = Math.floor((x - minX) / B), by = Math.floor((y - minY) / B);
      let best = RADIUS_M * RADIUS_M, who = -1;
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (const v of buckets.get(`${bx + dx},${by + dy}`) || []) {
            const d = (v[0] - x) ** 2 + (v[1] - y) ** 2;
            if (d < best) { best = d; who = v[2]; }
          }
        }
      }
      grid[r * W + c] = who;
    }
  }

  const toLngLat = ([c, r]) => {
    const [lng, lat] = P.inv([minX + c * CELL_M, minY + r * CELL_M]);
    return [Math.round(lng * 2e4) / 2e4, Math.round(lat * 2e4) / 2e4];
  };
  const out = [];
  groups.forEach((g, gi) => {
    const rings = traceRings(grid, W, H, gi);
    const outers = [], holes = [];
    for (const ring of rings) {
      const a = area(ring);
      if (a > 0 && a >= MIN_CELLS) outers.push(ring);
      else if (a < 0 && -a >= MIN_HOLE_CELLS) holes.push(ring);
    }
    const polys = outers.map((o) => [o]);
    for (const h of holes) {
      const p = polys.find(([o]) => inside([h[0][0] + 0.5, h[0][1] + 0.5], o) || inside(h[0], o));
      if (p) p.push(h);
    }
    if (!polys.length) return;
    const coords = polys.map((rs) => rs.map((ring) => {
      const s = smooth(ring).map(toLngLat);
      s.push(s[0]);
      return s;
    }));
    out.push({ type: 'Feature', properties: { g }, geometry: { type: 'MultiPolygon', coordinates: coords } });
  });
  return out.sort((a, b) => (a.properties.g < b.properties.g ? -1 : 1));
}
