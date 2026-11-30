// Error-driven RTIN triangulation (Martini-style), ported from Simply Terrain.
// The grid is G x G heights with G = 2^k + 1. Triangle ids run 2 .. 2*T*T+1 (T = G-1);
// level = floor(log2(id)), level 1 = the two halves of the square.

/** Corner coordinates of triangle `id`: a, b = hypotenuse, c = right angle. */
function coordsOf(id: number, T: number, out: Int32Array) {
  let ax = 0, ay = 0, bx = 0, by = 0, cx = 0, cy = 0;
  if (id & 1) { bx = by = cx = T; } else { ax = ay = cy = T; }
  while ((id >>= 1) > 1) {
    const mx = (ax + bx) >> 1;
    const my = (ay + by) >> 1;
    if (id & 1) { bx = ax; by = ay; ax = cx; ay = cy; } else { ax = bx; ay = by; bx = cx; by = cy; }
    cx = mx; cy = my;
  }
  out[0] = ax; out[1] = ay; out[2] = bx; out[3] = by; out[4] = cx; out[5] = cy;
}

const levelOf = (id: number) => 31 - Math.clz32(id);

/** 3D version for planets: max distance from the surface points inside the triangle to the plane
 *  through its three 3D corners (includes the curvature of the sphere). */
function triangleError3(P: Float64Array, G: number,
                        ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  const ia = (ay * G + ax) * 3, ib = (by * G + bx) * 3, ic = (cy * G + cx) * 3;
  const e1x = P[ib] - P[ia], e1y = P[ib + 1] - P[ia + 1], e1z = P[ib + 2] - P[ia + 2];
  const e2x = P[ic] - P[ia], e2y = P[ic + 1] - P[ia + 1], e2z = P[ic + 2] - P[ia + 2];
  let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
  const l = Math.hypot(nx, ny, nz);
  if (l === 0) return 0;
  nx /= l; ny /= l; nz /= l;
  const d = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
  const s = d > 0 ? 1 : -1;
  const x0 = Math.min(ax, bx, cx), x1 = Math.max(ax, bx, cx);
  const y0 = Math.min(ay, by, cy), y1 = Math.max(ay, by, cy);
  let worst = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      if (s * ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) < 0) continue;
      if (s * ((cx - bx) * (y - by) - (cy - by) * (x - bx)) < 0) continue;
      if (s * ((ax - cx) * (y - cy) - (ay - cy) * (x - cx)) < 0) continue;
      const k = (y * G + x) * 3;
      const e = Math.abs((P[k] - P[ia]) * nx + (P[k + 1] - P[ia + 1]) * ny + (P[k + 2] - P[ia + 2]) * nz);
      if (e > worst) worst = e;
    }
  }
  return worst;
}

/** Max |height - plane| over the grid points inside triangle a, b, c (integer grid coords). */
function triangleError(h: Float32Array | Float64Array, G: number,
                       ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  const ha = h[ay * G + ax], hb = h[by * G + bx], hc = h[cy * G + cx];
  const d = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
  if (d === 0) return 0;
  // plane h = ha + A (x - ax) + B (y - ay)
  const A = ((hb - ha) * (cy - ay) - (hc - ha) * (by - ay)) / d;
  const B = ((bx - ax) * (hc - ha) - (cx - ax) * (hb - ha)) / d;
  const x0 = Math.min(ax, bx, cx), x1 = Math.max(ax, bx, cx);
  const y0 = Math.min(ay, by, cy), y1 = Math.max(ay, by, cy);
  const s = d > 0 ? 1 : -1;
  let worst = 0;
  for (let y = y0; y <= y1; y++) {
    const row = y * G;
    for (let x = x0; x <= x1; x++) {
      // inside test with edge functions (points on edges count)
      if (s * ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) < 0) continue;
      if (s * ((cx - bx) * (y - by) - (cy - by) * (x - bx)) < 0) continue;
      if (s * ((ax - cx) * (y - cy) - (ay - cy) * (x - cx)) < 0) continue;
      const e = Math.abs(h[row + x] - (ha + A * (x - ax) + B * (y - ay)));
      if (e > worst) worst = e;
    }
  }
  return worst;
}

/** Per-vertex errors. forceLevels: triangles of level <= this always split (keeps triangles
 *  inside chunks). forceHi: vertices that always split; forceLo: vertices that never split
 *  (the restriction is pushed down to every dependent triangle so the mesh stays crack-free). */
export function martiniErrors(grid: Float32Array | Float64Array, G: number, forceLevels = 0,
                              forceHi?: Int32Array, forceLo?: Int32Array, pos3?: Float64Array): Float64Array {
  const T = G - 1;
  const numTriangles = T * T * 2 - 2;   // ids 2 .. 2T²-1: down to hypotenuse 2 (midpoint on the grid)
  const numParents = numTriangles - T * T;
  const errors = new Float64Array(G * G);
  if (forceHi) for (const k of forceHi) errors[k] = Infinity;
  const c = new Int32Array(6);
  for (let i = numTriangles - 1; i >= 0; i--) {
    const id = i + 2;
    coordsOf(id, T, c);
    const [ax, ay, bx, by, cx, cy] = c;
    const mx = (ax + bx) >> 1;
    const my = (ay + by) >> 1;
    const mid = my * G + mx;
    // exact: the largest height difference between this triangle's plane and any grid point in it
    // (Martini's midpoint error alone can be exceeded inside big triangles)
    let e = Math.max(errors[mid], pos3 ? triangleError3(pos3, G, ax, ay, bx, by, cx, cy) : triangleError(grid, G, ax, ay, bx, by, cx, cy));
    if (i < numParents) {
      const left = ((ay + cy) >> 1) * G + ((ax + cx) >> 1);
      const right = ((by + cy) >> 1) * G + ((bx + cx) >> 1);
      e = Math.max(e, errors[left], errors[right]);
    }
    if (levelOf(id) <= forceLevels) e = Infinity;
    errors[mid] = e;
  }
  if (forceLo && forceLo.length) {
    for (const k of forceLo) errors[k] = -1;
    // top-down: a child may never need more than its parent
    for (let i = 0; i < numParents; i++) {
      coordsOf(i + 2, T, c);
      const [ax, ay, bx, by, cx, cy] = c;
      const v = errors[((ay + by) >> 1) * G + ((ax + bx) >> 1)];
      const left = ((ay + cy) >> 1) * G + ((ax + cx) >> 1);
      const right = ((by + cy) >> 1) * G + ((bx + cx) >> 1);
      if (errors[left] > v) errors[left] = v;
      if (errors[right] > v) errors[right] = v;
    }
  }
  return errors;
}

/** Errors with chunk forcing and optional edge locking. edgeStep > 0: along chunk borders and
 *  the terrain edge, vertices sit exactly every edgeStep cells at EVERY detail level, so chunks
 *  and LODs always meet without cracks. */
export function rtinErrors(grid: Float32Array | Float64Array, G: number, chunks = 1, edgeStep = 0,
                           pos3?: Float64Array): Float64Array {
  const T = G - 1;
  const m = chunks > 1 ? Math.round(Math.log2(chunks)) : 0;
  const cs = Math.floor(T / Math.max(chunks, 1));
  let hi: Int32Array | undefined;
  let lo: Int32Array | undefined;
  if (edgeStep > 0) {
    let s = 1 << Math.round(Math.log2(Math.max(2, edgeStep)));
    s = Math.max(2, Math.min(s, chunks > 1 ? cs >> 1 : cs));
    const hiSet = new Set<number>();
    const loSet = new Set<number>();
    for (let X = 0; X <= T; X += cs) {
      for (let p = 0; p < G; p += s) { hiSet.add(p * G + X); hiSet.add(X * G + p); }
      for (let q = s >> 1; q < T; q += s) { loSet.add(q * G + X); loSet.add(X * G + q); }
    }
    for (const k of hiSet) loSet.delete(k);
    hi = Int32Array.from(hiSet);
    lo = Int32Array.from(loSet);
  }
  return martiniErrors(grid, G, 2 * m, hi, lo, pos3);
}

/** Triangles (grid vertex indices, a/b/c) for a max error. countOnly: just count, stopping
 *  early once past `limit`. */
export function rtinTriangles(errors: Float64Array, G: number, maxError: number): Uint32Array;
export function rtinTriangles(errors: Float64Array, G: number, maxError: number, countOnly: true, limit?: number): number;
export function rtinTriangles(errors: Float64Array, G: number, maxError: number, countOnly = false,
                              limit = 0): Uint32Array | number {
  const T = G - 1;
  const stack: number[] = [0, 0, T, T, T, 0, T, T, 0, 0, 0, T];
  const out: number[] = [];
  let count = 0;
  while (stack.length) {
    const cy = stack.pop()!, cx = stack.pop()!, by = stack.pop()!, bx = stack.pop()!, ay = stack.pop()!, ax = stack.pop()!;
    const mx = (ax + bx) >> 1;
    const my = (ay + by) >> 1;
    if (Math.abs(ax - cx) + Math.abs(ay - cy) > 1 && errors[my * G + mx] > maxError) {
      stack.push(cx, cy, ax, ay, mx, my);
      stack.push(bx, by, cx, cy, mx, my);
    } else {
      count++;
      if (limit && count > limit) return count;
      if (!countOnly) out.push(ay * G + ax, by * G + bx, cy * G + cx);
    }
  }
  return countOnly ? count : Uint32Array.from(out);
}

/** The smallest max error that stays within `target` triangles (binary search). */
export function errorForTarget(errors: Float64Array, G: number, target: number): number {
  let maxFinite = 0;
  for (const e of errors) if (Number.isFinite(e) && e > maxFinite) maxFinite = e;
  let lo = 0, hi = maxFinite || 1, best = hi;
  for (let it = 0; it < 24; it++) {
    const mid = 0.5 * (lo + hi);
    if (rtinTriangles(errors, G, mid, true, target) > target) lo = mid;
    else { best = mid; hi = mid; }
  }
  return best;
}

/** Restores "a parent needs at least what its children need" after errors were raised
 *  (used when planet faces share their seam errors). Returns true if anything changed. */
export function propagateUp(errors: Float64Array, G: number): boolean {
  const T = G - 1;
  const numParents = T * T - 2;
  const c = new Int32Array(6);
  let changed = false;
  for (let i = numParents - 1; i >= 0; i--) {
    coordsOf(i + 2, T, c);
    const [ax, ay, bx, by, cx, cy] = c;
    const mid = ((ay + by) >> 1) * G + ((ax + bx) >> 1);
    const e = Math.max(errors[((ay + cy) >> 1) * G + ((ax + cx) >> 1)], errors[((by + cy) >> 1) * G + ((bx + cx) >> 1)]);
    if (e > errors[mid]) { errors[mid] = e; changed = true; }
  }
  return changed;
}
