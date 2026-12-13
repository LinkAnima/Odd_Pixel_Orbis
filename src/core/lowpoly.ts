// Low-poly terrain pieces from a heightfield: RTIN triangulation, chunks, LODs, skirts or a
// solid base, and a collision mesh. Ported from Simply Terrain (build_mesh, split_chunks,
// add_walls). Positions are metres; scaling happens at export.

import { errorForTarget, propagateUp, rtinErrors, rtinTriangles } from "./rtin";
import { FACES, gridDir, type PlanetField } from "./planet";
import type { Heightfield } from "./types";

export interface MeshSettings {
  mode: "grid" | "lowpoly";
  detail: "error" | "count";
  maxError: number;          // metres
  targetTris: number;        // used when detail = "count"
  chunks: number;            // per side: 1, 2, 4, 8, 16
  perChunkUv: boolean;       // each chunk gets UV 0..1
  lodCount: number;
  lodFactor: number;         // LOD n uses maxError * lodFactor^n
  edgeStep: number;          // lock chunk / terrain edges to a vertex every N cells (0 = off)
  edges: "none" | "skirt" | "base";
  edgeDepth: number;         // metres
  collisionError: number;    // > 0 adds <name>_colonly
  splitFaces: boolean;       // planets: one object per cube face instead of one mesh
  planetUv: "atlas" | "faces"; // planets: 3x2 atlas UVs, or 0..1 per face (implies split faces)
}

/** Planet UVs keep this gutter (fraction of a face cell) on every side, so filtering and mipmaps
 *  never pick up the next cell. The texture baker fills it from the neighbouring face. */
export const PLANET_UV_MARGIN = 1 / 64;

export const DEFAULT_MESH: MeshSettings = {
  mode: "lowpoly", detail: "error", maxError: 2, targetTris: 20000, chunks: 1, perChunkUv: false,
  lodCount: 1, lodFactor: 2, edgeStep: 0, edges: "none", edgeDepth: 10, collisionError: 0,
  splitFaces: false, planetUv: "atlas",
};

export interface Piece {
  name: string;
  kind: "terrain" | "collision";
  lod: number;
  ij: [number, number];
  positions: Float32Array;   // xyz per vertex
  uvs: Float32Array;
  faces: Uint32Array;        // CCW seen from outside
  terrainFaces: number;      // faces before this index are ground; after are walls / base (always hard)
  face?: number;             // planets: the cube face (when faces are separate pieces)
}

export interface PieceSet {
  pieces: Piece[];
  lodErrors: number[];
  lodTriangles: number[];    // terrain triangles per LOD (all chunks, walls excluded)
  collisionTriangles: number;
  ms: number;
}

interface Base {
  positions: Float64Array; uvs: Float64Array; gx: Int32Array; gy: Int32Array; faces: Uint32Array;
}

export const isPow2 = (n: number) => n > 0 && (n & (n - 1)) === 0;
export const nextPow2 = (n: number) => 1 << Math.ceil(Math.log2(Math.max(2, n)));

// errors depend only on the heights, chunks and edge locking: keep the last few
const errorCache = new Map<string, Float64Array>();
function cachedErrors(key: string, make: () => Float64Array): Float64Array {
  let e = errorCache.get(key);
  if (!e) {
    e = make();
    errorCache.set(key, e);
    if (errorCache.size > 4) errorCache.delete(errorCache.keys().next().value!);
  }
  return e;
}

/** Triangles -> compact vertex list, every face turned to point up (+Y). */
function baseMesh(tris: Uint32Array, hf: Heightfield): Base {
  const G = hf.res + 1;
  const half = hf.size / 2;
  const cell = hf.size / hf.res;
  const remap = new Int32Array(G * G).fill(-1);
  const order: number[] = [];
  for (const k of tris) if (remap[k] < 0) { remap[k] = order.length; order.push(k); }
  const n = order.length;
  const positions = new Float64Array(n * 3);
  const uvs = new Float64Array(n * 2);
  const gx = new Int32Array(n);
  const gy = new Int32Array(n);
  order.forEach((k, v) => {
    const x = k % G, y = (k - x) / G;
    gx[v] = x; gy[v] = y;
    positions[v * 3] = -half + x * cell;
    positions[v * 3 + 1] = hf.heights[k];
    positions[v * 3 + 2] = -half + y * cell;
    uvs[v * 2] = x / hf.res;
    uvs[v * 2 + 1] = 1 - y / hf.res;
  });
  const faces = new Uint32Array(tris.length);
  for (let t = 0; t < tris.length; t += 3) {
    let a = remap[tris[t]], b = remap[tris[t + 1]], c = remap[tris[t + 2]];
    // y of (b-a) x (c-a): flip so every face points up
    const ny = (positions[c * 3] - positions[a * 3]) * (positions[b * 3 + 2] - positions[a * 3 + 2]) -
               (positions[b * 3] - positions[a * 3]) * (positions[c * 3 + 2] - positions[a * 3 + 2]);
    if (ny < 0) [b, c] = [c, b];
    faces[t] = a; faces[t + 1] = b; faces[t + 2] = c;
  }
  return { positions, uvs, gx, gy, faces };
}

interface Chunk extends Base { ij: [number, number]; rect: [number, number, number, number] }

function subset(m: Base, faceSel: number[]): Base {
  const remap = new Map<number, number>();
  const faces = new Uint32Array(faceSel.length * 3);
  let o = 0;
  for (const f of faceSel) {
    for (let q = 0; q < 3; q++) {
      const v = m.faces[f * 3 + q];
      let r = remap.get(v);
      if (r === undefined) { r = remap.size; remap.set(v, r); }
      faces[o++] = r;
    }
  }
  const n = remap.size;
  const out: Base = { positions: new Float64Array(n * 3), uvs: new Float64Array(n * 2), gx: new Int32Array(n), gy: new Int32Array(n), faces };
  for (const [v, r] of remap) {
    out.positions.set(m.positions.subarray(v * 3, v * 3 + 3), r * 3);
    out.uvs.set(m.uvs.subarray(v * 2, v * 2 + 2), r * 2);
    out.gx[r] = m.gx[v]; out.gy[r] = m.gy[v];
  }
  return out;
}

/** Split by chunk squares. Triangles never cross chunk borders (forced in rtinErrors). */
function splitChunks(m: Base, n: number, T: number, perChunkUv: boolean): Chunk[] {
  if (n <= 1) return [{ ...m, ij: [0, 0], rect: [0, 0, T, T] }];
  const cs = T / n;
  const buckets: number[][] = Array.from({ length: n * n }, () => []);
  const nf = m.faces.length / 3;
  for (let f = 0; f < nf; f++) {
    const a = m.faces[f * 3], b = m.faces[f * 3 + 1], c = m.faces[f * 3 + 2];
    const cx = (m.gx[a] + m.gx[b] + m.gx[c]) / 3;
    const cy = (m.gy[a] + m.gy[b] + m.gy[c]) / 3;
    const i = Math.min(Math.floor(cx / cs), n - 1);
    const j = Math.min(Math.floor(cy / cs), n - 1);
    buckets[j * n + i].push(f);
  }
  const out: Chunk[] = [];
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const sel = buckets[j * n + i];
      if (!sel.length) continue;
      const c = subset(m, sel) as Chunk;
      c.ij = [i, j];
      c.rect = [i * cs, j * cs, (i + 1) * cs, (j + 1) * cs];
      if (perChunkUv) {
        for (let v = 0; v < c.gx.length; v++) {
          c.uvs[v * 2] = (c.gx[v] - i * cs) / cs;
          c.uvs[v * 2 + 1] = 1 - (c.gy[v] - j * cs) / cs;
        }
      }
      out.push(c);
    }
  }
  return out;
}

/** mode "skirt": walls hanging `depth` m below every chunk border (hides LOD / chunk cracks).
 *  mode "base": walls on the outer terrain edge down to a flat floor plus a bottom cap per chunk,
 *  so the whole terrain is a solid block. Returns positions/uvs/faces with walls appended. */
function addWalls(c: Chunk, hf: Heightfield, mode: "skirt" | "base", depth: number, floorY: number,
                  perChunkUv: boolean): { positions: Float64Array; uvs: Float64Array; faces: Uint32Array } {
  const T = hf.res;
  const half = hf.size / 2;
  const P = c.positions, F = c.faces;
  const nv = c.gx.length;
  const nf = F.length / 3;
  // boundary edges: used by exactly one face
  const edgeCount = new Map<number, number>();
  const edgeInfo: [number, number, number][] = [];
  const key = (a: number, b: number) => (a < b ? a * (nv + 1) + b : b * (nv + 1) + a);
  for (let f = 0; f < nf; f++) {
    for (let q = 0; q < 3; q++) {
      const a = F[f * 3 + q], b = F[f * 3 + ((q + 1) % 3)];
      const k = key(a, b);
      edgeCount.set(k, (edgeCount.get(k) ?? 0) + 1);
      edgeInfo.push([a, b, f]);
    }
  }
  let border = edgeInfo.filter(([a, b]) => edgeCount.get(key(a, b)) === 1);
  if (mode === "base") {
    const gx = c.gx, gy = c.gy;
    border = border.filter(([a, b]) =>
      (gx[a] === 0 && gx[b] === 0) || (gx[a] === T && gx[b] === T) || (gy[a] === 0 && gy[b] === 0) || (gy[a] === T && gy[b] === T));
  }
  const pos: number[] = Array.from(P);
  const uv: number[] = Array.from(c.uvs);
  const faces: number[] = Array.from(F);
  const low = new Map<number, number>();
  let n = nv;
  const lowOf = (v: number) => {
    let l = low.get(v);
    if (l === undefined) {
      l = n++;
      low.set(v, l);
      pos.push(P[v * 3], mode === "skirt" ? P[v * 3 + 1] - depth : floorY, P[v * 3 + 2]);
      uv.push(c.uvs[v * 2], c.uvs[v * 2 + 1]);
    }
    return l;
  };
  for (const [a, b, f] of border) {
    const la = lowOf(a), lb = lowOf(b);
    // outward = edge midpoint minus face centroid (in xz)
    const fa = F[f * 3], fb = F[f * 3 + 1], fc = F[f * 3 + 2];
    const cxw = (P[fa * 3] + P[fb * 3] + P[fc * 3]) / 3, czw = (P[fa * 3 + 2] + P[fb * 3 + 2] + P[fc * 3 + 2]) / 3;
    const ox = (P[a * 3] + P[b * 3]) / 2 - cxw, oz = (P[a * 3 + 2] + P[b * 3 + 2]) / 2 - czw;
    let t1 = [a, b, lb], t2 = [a, lb, la];
    const nrm = (t: number[]) => {
      const e1 = [pos[t[1] * 3] - pos[t[0] * 3], pos[t[1] * 3 + 1] - pos[t[0] * 3 + 1], pos[t[1] * 3 + 2] - pos[t[0] * 3 + 2]];
      const e2 = [pos[t[2] * 3] - pos[t[0] * 3], pos[t[2] * 3 + 1] - pos[t[0] * 3 + 1], pos[t[2] * 3 + 2] - pos[t[0] * 3 + 2]];
      return [e1[1] * e2[2] - e1[2] * e2[1], e1[0] * e2[1] - e1[1] * e2[0]];   // x, z of the normal
    };
    const nn = nrm(t1);
    if (nn[0] * ox + nn[1] * oz < 0) { t1 = [a, lb, b]; t2 = [a, la, lb]; }
    faces.push(...t1, ...t2);
  }

  if (mode === "base") {
    // bottom cap: fan from the chunk centre through the perimeter points
    const [x0, y0, x1, y1] = c.rect;
    const ring: { g: [number, number]; v: number }[] = [];
    const have = new Set<string>();
    for (const [v, l] of low) { ring.push({ g: [c.gx[v], c.gy[v]], v: l }); have.add(`${c.gx[v]},${c.gy[v]}`); }
    const addPt = (gxp: number, gyp: number) => {
      const v = n++;
      pos.push(-half + (gxp / T) * hf.size, floorY, -half + (gyp / T) * hf.size);
      if (perChunkUv) uv.push((gxp - x0) / (x1 - x0), 1 - (gyp - y0) / (y1 - y0));
      else uv.push(gxp / T, 1 - gyp / T);
      return v;
    };
    for (const [gxp, gyp] of [[x0, y0], [x1, y0], [x1, y1], [x0, y1]] as [number, number][]) {
      if (!have.has(`${gxp},${gyp}`)) ring.push({ g: [gxp, gyp], v: addPt(gxp, gyp) });
    }
    const cxg = (x0 + x1) / 2, cyg = (y0 + y1) / 2;
    const centre = addPt(cxg, cyg);
    ring.sort((p, q) => Math.atan2(p.g[1] - cyg, p.g[0] - cxg) - Math.atan2(q.g[1] - cyg, q.g[0] - cxg));
    for (let k = 0; k < ring.length; k++) {
      let a = centre, b = ring[k].v, cc = ring[(k + 1) % ring.length].v;
      // bottom faces point down: y of (b-a) x (c-a) must be negative
      const ny = (pos[cc * 3] - pos[a * 3]) * (pos[b * 3 + 2] - pos[a * 3 + 2]) - (pos[b * 3] - pos[a * 3]) * (pos[cc * 3 + 2] - pos[a * 3 + 2]);
      if (ny > 0) [b, cc] = [cc, b];
      faces.push(a, b, cc);
    }
  }
  return { positions: Float64Array.from(pos), uvs: Float64Array.from(uv), faces: Uint32Array.from(faces) };
}

function chunkName(name: string, chunks: number, ij: [number, number], lods: number, lod: number) {
  let nm = chunks === 1 ? name : `${name}_c${ij[0]}_${ij[1]}`;
  if (lods > 1) nm += `_LOD${lod}`;
  return nm;
}

/** All pieces for a heightfield. `key` identifies the heights (for the error cache). */
export function buildPieces(hf: Heightfield, s: MeshSettings, name: string, key: string): PieceSet {
  const t0 = performance.now();
  const G = hf.res + 1;
  if (!isPow2(hf.res)) throw new Error(`Low-poly needs a power-of-two grid (got ${hf.res} cells)`);
  const chunks = Math.max(1, Math.min(s.chunks | 0, hf.res >> 1));
  const grid = hf.heights;
  const errors = cachedErrors(`${key}|${chunks}|${s.edgeStep}`, () => rtinErrors(grid, G, chunks, s.edgeStep));
  let e0 = Math.max(s.maxError, 1e-4);
  if (s.detail === "count" && s.targetTris > 0) e0 = errorForTarget(errors, G, s.targetTris);
  const lods = Math.max(1, Math.min(8, s.lodCount | 0));
  const lodErrors = Array.from({ length: lods }, (_, k) => e0 * Math.pow(s.lodFactor, k));
  const floorY = hf.min - s.edgeDepth;
  const pieces: Piece[] = [];
  const lodTriangles: number[] = [];

  lodErrors.forEach((err, lod) => {
    const base = baseMesh(rtinTriangles(errors, G, err), hf);
    lodTriangles.push(base.faces.length / 3);
    for (const c of splitChunks(base, chunks, hf.res, s.perChunkUv)) {
      const terrainFaces = c.faces.length / 3;
      const geo = s.edges === "none" ? c : addWalls(c, hf, s.edges, s.edgeDepth, floorY, s.perChunkUv);
      pieces.push({
        name: chunkName(name, chunks, c.ij, lods, lod), kind: "terrain", lod, ij: c.ij,
        positions: Float32Array.from(geo.positions), uvs: Float32Array.from(geo.uvs),
        faces: Uint32Array.from(geo.faces), terrainFaces,
      });
    }
  });

  let collisionTriangles = 0;
  if (s.collisionError > 0) {
    const cerr = cachedErrors(`${key}|col`, () => rtinErrors(grid, G, 1, 0));
    const m = baseMesh(rtinTriangles(cerr, G, s.collisionError), hf);
    collisionTriangles = m.faces.length / 3;
    pieces.push({ name: name + "_colonly", kind: "collision", lod: 0, ij: [0, 0],
      positions: Float32Array.from(m.positions), uvs: Float32Array.from(m.uvs), faces: m.faces,
      terrainFaces: collisionTriangles });
  }
  return { pieces, lodErrors, lodTriangles, collisionTriangles, ms: performance.now() - t0 };
}

/** Whole-grid pieces (no reduction) in the same Piece format: the NULLSTRIKE layout. */
export function gridPiece(hf: Heightfield, name: string): Piece {
  const res = hf.res, w = res + 1, half = hf.size / 2, cell = hf.size / res;
  const positions = new Float32Array(w * w * 3);
  const uvs = new Float32Array(w * w * 2);
  for (let k = 0; k < w * w; k++) {
    const i = k % w, j = (k - i) / w;
    positions[k * 3] = -half + i * cell; positions[k * 3 + 1] = hf.heights[k]; positions[k * 3 + 2] = -half + j * cell;
    uvs[k * 2] = i / res; uvs[k * 2 + 1] = 1 - j / res;
  }
  const faces = new Uint32Array(res * res * 6);
  let o = 0;
  for (let j = 0; j < res; j++) {
    for (let i = 0; i < res; i++) {
      const v00 = j * w + i, v10 = v00 + 1, v01 = v00 + w, v11 = v01 + 1;
      faces[o++] = v00; faces[o++] = v11; faces[o++] = v10;
      faces[o++] = v00; faces[o++] = v01; faces[o++] = v11;
    }
  }
  return { name, kind: "terrain", lod: 0, ij: [0, 0], positions, uvs, faces, terrainFaces: res * res * 2 };
}

// --- planets ------------------------------------------------------------------------------------


/** Surface positions (x, y, z per grid point) of one face: direction * (radius + height). */
function facePositions(pf: PlanetField, f: number): Float64Array {
  const G = pf.res + 1;
  const pos = new Float64Array(G * G * 3);
  const d = new Float64Array(3);
  const o = f * G * G;
  for (let j = 0; j < G; j++) {
    for (let i = 0; i < G; i++) {
      gridDir(f, i, j, pf.res, d);
      const r = pf.radius + pf.heights[o + j * G + i];
      const k = (j * G + i) * 3;
      pos[k] = d[0] * r; pos[k + 1] = d[1] * r; pos[k + 2] = d[2] * r;
    }
  }
  return pos;
}

/** One face's triangles -> compact mesh with atlas (3x2 cells) or per-face UVs, each inset by
 *  PLANET_UV_MARGIN, faces turned outwards. */
function faceMesh(tris: Uint32Array, pos3: Float64Array, f: number, res: number, atlas: boolean): Base {
  const G = res + 1;
  const remap = new Int32Array(G * G).fill(-1);
  const order: number[] = [];
  for (const k of tris) if (remap[k] < 0) { remap[k] = order.length; order.push(k); }
  const n = order.length;
  const positions = new Float64Array(n * 3), uvs = new Float64Array(n * 2);
  const gx = new Int32Array(n), gy = new Int32Array(n);
  const col = atlas ? f % 3 : 0, row = atlas ? Math.floor(f / 3) : 0;
  const cw = atlas ? 3 : 1, ch = atlas ? 2 : 1;
  const m = PLANET_UV_MARGIN, span = 1 - 2 * m;
  order.forEach((k, v) => {
    const x = k % G, y = (k - x) / G;
    gx[v] = x; gy[v] = y;
    positions.set(pos3.subarray(k * 3, k * 3 + 3), v * 3);
    uvs[v * 2] = (col + m + (x / res) * span) / cw;
    uvs[v * 2 + 1] = 1 - (row + m + (y / res) * span) / ch;
  });
  const faces = new Uint32Array(tris.length);
  for (let t = 0; t < tris.length; t += 3) {
    let a = remap[tris[t]], b = remap[tris[t + 1]], c = remap[tris[t + 2]];
    const P = positions;
    const e1 = [P[b * 3] - P[a * 3], P[b * 3 + 1] - P[a * 3 + 1], P[b * 3 + 2] - P[a * 3 + 2]];
    const e2 = [P[c * 3] - P[a * 3], P[c * 3 + 1] - P[a * 3 + 1], P[c * 3 + 2] - P[a * 3 + 2]];
    const nrm = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const cen = [P[a * 3] + P[b * 3] + P[c * 3], P[a * 3 + 1] + P[b * 3 + 1] + P[c * 3 + 1], P[a * 3 + 2] + P[b * 3 + 2] + P[c * 3 + 2]];
    if (nrm[0] * cen[0] + nrm[1] * cen[1] + nrm[2] * cen[2] < 0) [b, c] = [c, b];
    faces[t] = a; faces[t + 1] = b; faces[t + 2] = c;
  }
  return { positions, uvs, gx, gy, faces };
}

function mergeBases(parts: Base[]): Base {
  const nv = parts.reduce((a, p) => a + p.gx.length, 0);
  const nf = parts.reduce((a, p) => a + p.faces.length, 0);
  const out: Base = { positions: new Float64Array(nv * 3), uvs: new Float64Array(nv * 2), gx: new Int32Array(nv), gy: new Int32Array(nv), faces: new Uint32Array(nf) };
  let vo = 0, fo = 0;
  for (const p of parts) {
    out.positions.set(p.positions, vo * 3);
    out.uvs.set(p.uvs, vo * 2);
    out.gx.set(p.gx, vo); out.gy.set(p.gy, vo);
    for (let i = 0; i < p.faces.length; i++) out.faces[fo + i] = p.faces[i] + vo;
    vo += p.gx.length; fo += p.faces.length;
  }
  return out;
}

const toPiece = (b: Base, name: string, kind: Piece["kind"], lod: number, ij: [number, number], face?: number): Piece => ({
  name, kind, lod, ij, positions: Float32Array.from(b.positions), uvs: Float32Array.from(b.uvs),
  faces: b.faces, terrainFaces: b.faces.length / 3, ...(face === undefined ? {} : { face }),
});

/** Per-face errors with the seams shared: a vertex on an edge between faces gets the larger of
 *  the two faces' errors (then each face re-propagates up its hierarchy), repeated until stable.
 *  Both faces then split every seam the same way, so they meet without cracks while the max
 *  error still holds right up to the seam. */
const planetErrorCache = new Map<string, Float64Array[]>();
function syncedErrors(key: string, pf: PlanetField, pos: Float64Array[], make: (f: number) => Float64Array): Float64Array[] {
  const hit = planetErrorCache.get(key);
  if (hit) return hit;
  const G = pf.res + 1;
  const errs = Array.from({ length: 6 }, (_, f) => make(f));
  // seam groups: the same 3D point on two faces (corners are never split points, so skip them)
  const groups = new Map<string, number[]>();
  for (let f = 0; f < 6; f++) {
    for (let k = 0; k < G * G; k++) {
      const i = k % G, j = (k - i) / G;
      if (i !== 0 && j !== 0 && i !== G - 1 && j !== G - 1) continue;
      const key3 = `${pos[f][k * 3]},${pos[f][k * 3 + 1]},${pos[f][k * 3 + 2]}`;
      const g = groups.get(key3);
      if (g) g.push(f * G * G + k); else groups.set(key3, [f * G * G + k]);
    }
  }
  const pairs = [...groups.values()].filter((g) => g.length === 2);
  for (let it = 0; it < 64; it++) {
    const dirty = new Set<number>();
    for (const [a, b] of pairs) {
      const fa = Math.floor(a / (G * G)), ka = a % (G * G), fb = Math.floor(b / (G * G)), kb = b % (G * G);
      const ea = errs[fa][ka], eb = errs[fb][kb];
      if (ea === eb) continue;
      if (ea < eb) { errs[fa][ka] = eb; dirty.add(fa); } else { errs[fb][kb] = ea; dirty.add(fb); }
    }
    if (!dirty.size) break;
    for (const f of dirty) propagateUp(errs[f], G);
  }
  planetErrorCache.set(key, errs);
  if (planetErrorCache.size > 3) planetErrorCache.delete(planetErrorCache.keys().next().value!);
  return errs;
}

/** Planet pieces. The six faces always meet without cracks (shared seam errors); with
 *  edgeStep > 0 the face and chunk edges are also locked, so different LODs meet too. Faces are merged into one mesh per LOD
 *  unless splitFaces is set or the faces are chunked. */
export function buildPlanetPieces(pf: PlanetField, s: MeshSettings, name: string, key: string): PieceSet {
  const t0 = performance.now();
  const res = pf.res, G = res + 1;
  if (!isPow2(res)) throw new Error(`Planet faces need a power-of-two grid (got ${res} cells)`);
  const chunks = Math.max(1, Math.min(s.chunks | 0, res >> 2));
  const step = Math.max(0, s.edgeStep | 0);
  const grid = s.mode === "grid";
  const atlas = s.planetUv !== "faces";
  const pos = Array.from({ length: 6 }, (_, f) => facePositions(pf, f));
  const heightsOf = (f: number) => pf.heights.subarray(f * G * G, (f + 1) * G * G);
  const errs = grid ? [] : syncedErrors(`${key}|p|${chunks}|${step}`, pf, pos, (f) => rtinErrors(heightsOf(f), G, chunks, step, pos[f]));

  // detail: max error, or the error that keeps all six faces within the triangle target
  let e0 = Math.max(s.maxError, 1e-4);
  if (!grid && s.detail === "count" && s.targetTris > 0) {
    let lo = 0, hi = 0;
    for (const e of errs) for (const v of e) if (Number.isFinite(v) && v > hi) hi = v;
    let best = hi || 1;
    for (let it = 0; it < 24; it++) {
      const mid = (lo + hi) / 2;
      let c = 0;
      for (const e of errs) { c += rtinTriangles(e, G, mid, true, s.targetTris + 1); if (c > s.targetTris) break; }
      if (c > s.targetTris) lo = mid; else { best = mid; hi = mid; }
    }
    e0 = best;
  }
  const lods = grid ? 1 : Math.max(1, Math.min(8, s.lodCount | 0));
  const lodErrors = grid ? [0] : Array.from({ length: lods }, (_, k) => e0 * Math.pow(s.lodFactor, k));
  const full = new Float64Array(G * G);   // all zeros: split everything (grid mode)
  const pieces: Piece[] = [];
  const lodTriangles: number[] = [];

  lodErrors.forEach((err, lod) => {
    const faces = pos.map((p3, f) => faceMesh(rtinTriangles(grid ? full : errs[f], G, grid ? -1 : err), p3, f, res, atlas));
    lodTriangles.push(faces.reduce((a, b) => a + b.faces.length / 3, 0));
    const suffix = lods > 1 ? `_LOD${lod}` : "";
    if (chunks > 1) {
      faces.forEach((fm, f) => {
        for (const c of splitChunks(fm, chunks, res, false)) {
          pieces.push(toPiece(c, `${name}_${FACES[f].name}_c${c.ij[0]}_${c.ij[1]}${suffix}`, "terrain", lod, c.ij, f));
        }
      });
    } else if (s.splitFaces || !atlas) {
      faces.forEach((fm, f) => pieces.push(toPiece(fm, `${name}_${FACES[f].name}${suffix}`, "terrain", lod, [f, 0], f)));
    } else {
      pieces.push(toPiece(mergeBases(faces), name + suffix, "terrain", lod, [0, 0]));
    }
  });

  let collisionTriangles = 0;
  if (s.collisionError > 0) {
    const ces = syncedErrors(`${key}|pc`, pf, pos, (f) => rtinErrors(heightsOf(f), G, 1, 0, pos[f]));
    const cfaces = pos.map((p3, f) => faceMesh(rtinTriangles(ces[f], G, s.collisionError), p3, f, res, true));
    const m = mergeBases(cfaces);
    collisionTriangles = m.faces.length / 3;
    pieces.push(toPiece(m, name + "_colonly", "collision", 0, [0, 0]));
  }
  return { pieces, lodErrors, lodTriangles, collisionTriangles, ms: performance.now() - t0 };
}
