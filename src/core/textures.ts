// Texture maps matched to the low-poly mesh: tangent-space normal map (OpenGL Y+ / DirectX Y-),
// 32-bit height EXR, RGBA masks (slope, curvature, height, AO), cavity and flow. Ported from
// Simply Terrain (compute_normal_map, compute_masks, compute_cavity, compute_flow) and extended
// to planets.
//
// Image layout: row 0 is the top of the image, UVs are OpenGL style (v up), so the top of a plane
// texture is north (-z). Planets use the mesh's UV layout: a 3x2 atlas of face cells, or one image
// per face; every cell keeps a PLANET_UV_MARGIN gutter that is filled from the neighbouring face
// (heights, masks) or by dilation (normal maps), so filtering never bleeds across seams.
// Scalar maps are computed with an extra margin sampled from the real surface around each cell,
// so blurs and AO carry on across face seams and chunk borders.

import { FACES, planetHeightAt, warp, type PlanetField } from "./planet";
import { PLANET_UV_MARGIN, type MeshSettings, type Piece } from "./lowpoly";
import { finalizePiece, type MeshData } from "./mesh";
import type { Heightfield, TextureSettings } from "./types";
import { writePng } from "../export/png";
import { writeExr } from "../export/exr";

export const DEFAULT_TEXTURES: TextureSettings = {
  size: 1024, normalGL: true, normalDX: false, normal16: false, strength: 1,
  height: true, masks: true, aoRadius: 0, cavity: true, cavityRadius: 0, flow: true, embedNormal: false,
};

type Field = Heightfield | PlanetField;
const isPlanet = (f: Field): f is PlanetField => (f as PlanetField).kind === "planet";
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

// --- image helpers -------------------------------------------------------------------------------

/** Bilinear sample of a w x h single-channel image at continuous pixel coords (clamped). */
function bil(a: Float32Array, w: number, h: number, x: number, y: number, ch = 1, c = 0): number {
  x = clamp(x, 0, w - 1); y = clamp(y, 0, h - 1);
  const i = Math.min(Math.floor(x), w - 2 < 0 ? 0 : w - 2), j = Math.min(Math.floor(y), h - 2 < 0 ? 0 : h - 2);
  const fx = x - i, fy = y - j;
  const i1 = Math.min(i + 1, w - 1), j1 = Math.min(j + 1, h - 1);
  const v00 = a[(j * w + i) * ch + c], v10 = a[(j * w + i1) * ch + c];
  const v01 = a[(j1 * w + i) * ch + c], v11 = a[(j1 * w + i1) * ch + c];
  return (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
}

/** Gaussian blur, edges clamped: exact kernel for small sigma, three box passes above. */
export function blur(src: Float32Array, w: number, h: number, sigma: number): Float32Array {
  if (sigma < 0.3) return src.slice();
  const a = src.slice(), tmp = new Float32Array(src.length);
  if (sigma <= 3) {
    const r = Math.ceil(sigma * 3);
    const k = new Float32Array(2 * r + 1);
    let s = 0;
    for (let i = -r; i <= r; i++) s += k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma));
    for (let i = 0; i < k.length; i++) k[i] /= s;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let v = 0;
      for (let i = -r; i <= r; i++) v += k[i + r] * a[y * w + clamp(x + i, 0, w - 1)];
      tmp[y * w + x] = v;
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let v = 0;
      for (let i = -r; i <= r; i++) v += k[i + r] * tmp[clamp(y + i, 0, h - 1) * w + x];
      a[y * w + x] = v;
    }
    return a;
  }
  // box sizes for three passes (Kovesi)
  let wl = Math.floor(Math.sqrt((12 * sigma * sigma) / 3 + 1));
  if (wl % 2 === 0) wl--;
  const m = Math.round((12 * sigma * sigma - 3 * wl * wl - 12 * wl - 9) / (-4 * wl - 4));
  for (let pass = 0; pass < 3; pass++) {
    const r = ((pass < m ? wl : wl + 2) - 1) >> 1, inv = 1 / (2 * r + 1);
    for (let y = 0; y < h; y++) {
      const o = y * w;
      let acc = 0;
      for (let i = -r; i <= r; i++) acc += a[o + clamp(i, 0, w - 1)];
      for (let x = 0; x < w; x++) {
        tmp[o + x] = acc * inv;
        acc += a[o + Math.min(x + r + 1, w - 1)] - a[o + Math.max(x - r, 0)];
      }
    }
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let i = -r; i <= r; i++) acc += tmp[clamp(i, 0, h - 1) * w + x];
      for (let y = 0; y < h; y++) {
        a[y * w + x] = acc * inv;
        acc += tmp[Math.min(y + r + 1, h - 1) * w + x] - tmp[Math.max(y - r, 0) * w + x];
      }
    }
  }
  return a;
}

/** |value| at quantile q over several arrays (strided sample). */
function absQuantile(arrays: Float32Array[], q: number): number {
  const total = arrays.reduce((a, b) => a + b.length, 0);
  const step = Math.max(1, Math.floor(total / 500000));
  const vals: number[] = [];
  for (const a of arrays) for (let i = 0; i < a.length; i += step) vals.push(Math.abs(a[i]));
  if (!vals.length) return 1;
  const s = Float64Array.from(vals).sort();
  return s[Math.min(s.length - 1, Math.floor(q * s.length))] || 1;
}

// --- surfaces ------------------------------------------------------------------------------------

/** Unit direction for continuous face coords (0..1 across the face; may run past the edges). */
function planetDir(f: number, u: number, v: number, out: Float64Array, o = 0) {
  const F = FACES[f];
  const s = warp(2 * u - 1), t = warp(2 * v - 1);
  const x = F.n[0] + s * F.a[0] + t * F.b[0], y = F.n[1] + s * F.a[1] + t * F.b[1], z = F.n[2] + s * F.a[2] + t * F.b[2];
  const l = Math.sqrt(x * x + y * y + z * z);
  out[o] = x / l; out[o + 1] = y / l; out[o + 2] = z / l;
}

/** Direction -> face, continuous grid coords (0..res) in out[0], out[1] (as planet.dirToFace). */
function faceOf(x: number, y: number, z: number, res: number, out: Float64Array): number {
  const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);
  const f = ax >= ay && ax >= az ? (x > 0 ? 0 : 1) : ay >= az ? (y > 0 ? 2 : 3) : (z > 0 ? 4 : 5);
  const F = FACES[f];
  const m = Math.abs(x * F.n[0] + y * F.n[1] + z * F.n[2]);
  const s = (x * F.a[0] + y * F.a[1] + z * F.a[2]) / m, t = (x * F.b[0] + y * F.b[1] + z * F.b[2]) / m;
  out[0] = ((Math.atan(s) * 4 / Math.PI + 1) / 2) * res;
  out[1] = ((Math.atan(t) * 4 / Math.PI + 1) / 2) * res;
  return f;
}

/** Plane: heights (blurred when the texture is coarser than the grid) and their gradient. */
class PlaneSurface {
  readonly G: number;
  readonly h: Float32Array;
  readonly gx: Float32Array;
  readonly gz: Float32Array;
  constructor(readonly hf: Heightfield, sigma: number) {
    const G = (this.G = hf.res + 1), cell = hf.size / hf.res;
    const h = (this.h = blur(hf.heights, G, G, sigma));
    this.gx = new Float32Array(G * G); this.gz = new Float32Array(G * G);
    for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) {
      const i0 = Math.max(i - 1, 0), i1 = Math.min(i + 1, G - 1), j0 = Math.max(j - 1, 0), j1 = Math.min(j + 1, G - 1);
      this.gx[j * G + i] = (h[j * G + i1] - h[j * G + i0]) / ((i1 - i0) * cell);
      this.gz[j * G + i] = (h[j1 * G + i] - h[j0 * G + i]) / ((j1 - j0) * cell);
    }
  }
  /** out: h, normal xyz, up xyz at grid coords (x, y). */
  sample(x: number, y: number, out: Float64Array) {
    const G = this.G;
    out[0] = bil(this.h, G, G, x, y);
    const gx = bil(this.gx, G, G, x, y), gz = bil(this.gz, G, G, x, y);
    const l = Math.sqrt(gx * gx + 1 + gz * gz);
    out[1] = -gx / l; out[2] = 1 / l; out[3] = -gz / l;
    out[4] = 0; out[5] = 1; out[6] = 0;
  }
}

/** Planet: per-face heights and grid normals (central differences that reach across seams). */
class PlanetSurface {
  readonly G: number;
  readonly normals: Float32Array;
  private fc = new Float64Array(2);
  constructor(readonly pf: PlanetField) {
    const res = pf.res, G = (this.G = res + 1), R = pf.radius;
    this.normals = new Float32Array(6 * G * G * 3);
    const d = new Float64Array(3);
    const P = (f: number, i: number, j: number, o: number[]) => {
      planetDir(f, i / res, j / res, d);
      const inside = i >= 0 && j >= 0 && i <= res && j <= res;
      const r = R + (inside ? pf.heights[f * G * G + j * G + i] : planetHeightAt(pf, [d[0], d[1], d[2]]));
      o[0] = d[0] * r; o[1] = d[1] * r; o[2] = d[2] * r;
    };
    const a = [0, 0, 0], b = [0, 0, 0], c = [0, 0, 0], e = [0, 0, 0];
    for (let f = 0; f < 6; f++) for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) {
      P(f, i + 1, j, a); P(f, i - 1, j, b); P(f, i, j + 1, c); P(f, i, j - 1, e);
      const ux = a[0] - b[0], uy = a[1] - b[1], uz = a[2] - b[2];
      const vx = c[0] - e[0], vy = c[1] - e[1], vz = c[2] - e[2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      planetDir(f, i / res, j / res, d);
      const l = Math.hypot(nx, ny, nz) * (nx * d[0] + ny * d[1] + nz * d[2] < 0 ? -1 : 1) || 1;
      nx /= l; ny /= l; nz /= l;
      const k = (f * G * G + j * G + i) * 3;
      this.normals[k] = nx; this.normals[k + 1] = ny; this.normals[k + 2] = nz;
    }
  }
  /** out: h, normal xyz, up xyz for unit direction (x, y, z). */
  sample(x: number, y: number, z: number, out: Float64Array) {
    const G = this.G, f = faceOf(x, y, z, this.pf.res, this.fc);
    const hs = this.pf.heights.subarray(f * G * G, (f + 1) * G * G);
    const ns = this.normals.subarray(f * G * G * 3, (f + 1) * G * G * 3);
    out[0] = bil(hs, G, G, this.fc[0], this.fc[1]);
    let nx = bil(ns, G, G, this.fc[0], this.fc[1], 3, 0), ny = bil(ns, G, G, this.fc[0], this.fc[1], 3, 1), nz = bil(ns, G, G, this.fc[0], this.fc[1], 3, 2);
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l; ny /= l; nz /= l;
    out[1] = nx; out[2] = ny; out[3] = nz;
    out[4] = x; out[5] = y; out[6] = z;
  }
}

// --- flow accumulation (D8) ------------------------------------------------------------------

/** Accumulate along steepest descent; returns log(acc) / max, 0..1. */
function accumulate(h: Float64Array, nb: Int32Array, nbDist: Float32Array, K: number): Float32Array {
  const n = h.length;
  const rec = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    let best = 0;
    for (let k = 0; k < K; k++) {
      const j = nb[i * K + k];
      if (j < 0) continue;
      const s = (h[i] - h[j]) / nbDist[k];
      if (s > best) { best = s; rec[i] = j; }
    }
  }
  const order = new Uint32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  order.sort((a, b) => h[b] - h[a]);
  const acc = new Float64Array(n).fill(1);
  for (const i of order) if (rec[i] >= 0) acc[rec[i]] += acc[i];
  const out = new Float32Array(n);
  let mx = 1e-6;
  for (let i = 0; i < n; i++) { out[i] = Math.log(acc[i]); if (out[i] > mx) mx = out[i]; }
  for (let i = 0; i < n; i++) out[i] /= mx;
  return out;
}

const OFFS = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]];
const OFF_DIST = Float32Array.from(OFFS, ([a, b]) => Math.hypot(a, b));

class PlaneFlow {
  readonly n: number;
  readonly acc: Float32Array;
  constructor(readonly hf: Heightfield) {
    const G = hf.res + 1, n = (this.n = Math.min(G, 1025));
    let h0: Float32Array = new Float32Array(n * n);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) h0[j * n + i] = bil(hf.heights, G, G, (i * (G - 1)) / (n - 1), (j * (G - 1)) / (n - 1));
    h0 = blur(h0, n, n, 1);
    const nb = new Int32Array(n * n * 8).fill(-1);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) OFFS.forEach(([di, dj], k) => {
      const ii = i + di, jj = j + dj;
      if (ii >= 0 && jj >= 0 && ii < n && jj < n) nb[(j * n + i) * 8 + k] = jj * n + ii;
    });
    this.acc = accumulate(Float64Array.from(h0), nb, OFF_DIST, 8);
  }
  sample(x: number, y: number): number {
    const s = (this.n - 1) / this.hf.res;
    return bil(this.acc, this.n, this.n, x * s, y * s);
  }
}

class PlanetFlow {
  readonly n: number;
  readonly acc: Float32Array;
  private fc = new Float64Array(2);
  constructor(pf: PlanetField) {
    const n = (this.n = Math.min(pf.res, 512)), N2 = n * n, total = 6 * N2;
    const d = new Float64Array(3);
    const h = new Float64Array(total);
    for (let f = 0; f < 6; f++) for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      planetDir(f, (i + 0.5) / n, (j + 0.5) / n, d);
      h[f * N2 + j * n + i] = planetHeightAt(pf, [d[0], d[1], d[2]]);
    }
    const nb = new Int32Array(total * 8).fill(-1);
    for (let f = 0; f < 6; f++) for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const me = f * N2 + j * n + i;
      OFFS.forEach(([di, dj], k) => {
        const ii = i + di, jj = j + dj;
        let t: number;
        if (ii >= 0 && jj >= 0 && ii < n && jj < n) t = f * N2 + jj * n + ii;
        else {
          planetDir(f, (ii + 0.5) / n, (jj + 0.5) / n, d);
          const g = faceOf(d[0], d[1], d[2], n, this.fc);
          t = g * N2 + clamp(Math.floor(this.fc[1]), 0, n - 1) * n + clamp(Math.floor(this.fc[0]), 0, n - 1);
        }
        nb[me * 8 + k] = t === me ? -1 : t;
      });
    }
    // light smoothing, as the plane version blurs
    const hs = new Float64Array(total);
    for (let i = 0; i < total; i++) {
      let s = 0, c = 0;
      for (let k = 0; k < 8; k++) { const j = nb[i * 8 + k]; if (j >= 0) { s += h[j]; c++; } }
      hs[i] = c ? 0.5 * h[i] + 0.5 * (s / c) : h[i];
    }
    this.acc = accumulate(hs, nb, OFF_DIST, 8);
  }
  sample(x: number, y: number, z: number): number {
    const n = this.n, f = faceOf(x, y, z, n, this.fc);
    return bil(this.acc.subarray(f * n * n, (f + 1) * n * n), n, n, this.fc[0] - 0.5, this.fc[1] - 0.5);
  }
}

// --- targets -------------------------------------------------------------------------------------

/** A square block of texels with a mapping from texel centres to the surface. */
interface Cell {
  ox: number; oy: number; c: number;
  px: number;                                    // metres per texel
  gridPx: number;                                // texels per height-grid cell (detail finer than this is interpolation)
  /** lx, ly: texel coords within the cell (centres at +0.5; may run outside it).
   *  out: h, normal xyz, up xyz, flow */
  locate(lx: number, ly: number, out: Float64Array): void;
}
interface Target { file: string; W: number; H: number; cells: Cell[]; margin: number; match(p: Piece): boolean }

function planeTargets(hf: Heightfield, pieces: Piece[], mesh: MeshSettings, C: number, name: string,
                      surf: PlaneSurface, flow: PlaneFlow | null): Target[] {
  const cell = (x0: number, y0: number, span: number): Cell => ({
    ox: 0, oy: 0, c: C, px: (span * hf.size) / hf.res / C, gridPx: C / span,
    locate(lx, ly, out) {
      const x = x0 + (lx / C) * span, y = y0 + (ly / C) * span;
      surf.sample(x, y, out);
      out[7] = flow ? flow.sample(x, y) : 0;
    },
  });
  const perChunk = mesh.mode === "lowpoly" && mesh.perChunkUv && mesh.chunks > 1;
  if (!perChunk) return [{ file: name, W: C, H: C, cells: [cell(0, 0, hf.res)], margin: 0, match: (p) => p.kind === "terrain" }];
  const n = Math.max(1, Math.min(mesh.chunks | 0, hf.res >> 1)), cs = hf.res / n;
  const ijs = new Map<string, [number, number]>();
  for (const p of pieces) if (p.kind === "terrain") ijs.set(p.ij.join(","), p.ij);
  return [...ijs.values()].map(([i, j]) => ({
    file: `${name}_c${i}_${j}`, W: C, H: C, cells: [cell(i * cs, j * cs, cs)], margin: -1,
    match: (p: Piece) => p.kind === "terrain" && p.ij[0] === i && p.ij[1] === j,
  }));
}

function planetTargets(pf: PlanetField, mesh: MeshSettings, C: number, name: string,
                       surf: PlanetSurface, flow: PlanetFlow | null): Target[] {
  const m = PLANET_UV_MARGIN, span = 1 - 2 * m;
  const px = ((Math.PI / 2) * pf.radius) / (C * span);
  const d = new Float64Array(3);
  const cell = (f: number, ox: number, oy: number): Cell => ({
    ox, oy, c: C, px, gridPx: (C * span) / pf.res,
    locate(lx, ly, out) {
      planetDir(f, (lx / C - m) / span, (ly / C - m) / span, d);
      surf.sample(d[0], d[1], d[2], out);
      out[7] = flow ? flow.sample(d[0], d[1], d[2]) : 0;
    },
  });
  if (mesh.planetUv === "faces") {
    return FACES.map((F, f) => ({ file: `${name}_${F.name}`, W: C, H: C, cells: [cell(f, 0, 0)], margin: -1,
      match: (p: Piece) => p.kind === "terrain" && p.face === f }));
  }
  return [{ file: name, W: 3 * C, H: 2 * C, cells: FACES.map((_, f) => cell(f, (f % 3) * C, Math.floor(f / 3) * C)), margin: -1,
    match: (p: Piece) => p.kind === "terrain" }];
}

// --- per-cell maps -------------------------------------------------------------------------------

function ambientOcclusion(H: Float32Array, E: number, px: number, radius: number, sphereR: number): Float32Array {
  const n = E * E, rpx = Math.max(1.5, radius / px);
  const dists: number[] = [];
  for (let k = 0; k < 12; k++) dists.push(Math.round(Math.pow(rpx, k / 11) * 1000) / 1000);
  const occl = new Float32Array(n);
  const best = new Float32Array(n);
  for (let dir = 0; dir < 8; dir++) {
    const a = (2 * Math.PI * dir) / 8, ca = Math.cos(a), sa = Math.sin(a);
    best.fill(0);
    const seen = new Set<string>();
    for (const dd of dists) {
      const ox = Math.round(dd * ca), oy = Math.round(dd * sa);
      if ((ox === 0 && oy === 0) || seen.has(`${ox},${oy}`)) continue;
      seen.add(`${ox},${oy}`);
      const dist = Math.hypot(ox, oy) * px, drop = sphereR > 0 ? (dist * dist) / (2 * sphereR) : 0, d2 = dist * dist;
      for (let y = 0; y < E; y++) {
        const yy = clamp(y + oy, 0, E - 1) * E, row = y * E;
        for (let x = 0; x < E; x++) {
          const dh = H[yy + clamp(x + ox, 0, E - 1)] - H[row + x] - drop;
          const v = dh / Math.sqrt(dh * dh + d2);
          if (v > best[row + x]) best[row + x] = v;
        }
      }
    }
    for (let i = 0; i < n; i++) occl[i] += best[i];
  }
  for (let i = 0; i < n; i++) occl[i] = clamp(1 - occl[i] / 8, 0, 1);
  return occl;
}

interface Maps {
  N?: Float32Array;        // world normal, 3 per texel
  H?: Float32Array;        // height, metres
  slope?: Float32Array; curv?: Float32Array; height?: Float32Array; ao?: Float32Array;   // curv raw until normalised
  cav?: Float32Array;      // raw until normalised
  flow?: Float32Array;
}

export type Progress = (k: number) => void;

// --- normal map bake -----------------------------------------------------------------------------

/** Tangent-space normals for every texel the target's triangles cover, then dilated outwards. */
function bakeNormals(t: Target, Nw: Float32Array, meshes: { md: MeshData; terrainFaces: number }[], strength: number): Float32Array {
  const { W, H } = t;
  const out = new Float32Array(W * H * 3);
  const cov = new Uint8Array(W * H);
  const eps = 1e-6;
  const fr = new Float64Array(9);
  for (const { md, terrainFaces } of meshes) {
    const U = md.uvs, Nv = md.normals, T = md.tangents!, I = md.indices;
    const nv = U.length / 2;
    const B = new Float32Array(nv * 3);
    for (let v = 0; v < nv; v++) {
      const nx = Nv[v * 3], ny = Nv[v * 3 + 1], nz = Nv[v * 3 + 2], tx = T[v * 4], ty = T[v * 4 + 1], tz = T[v * 4 + 2], w = T[v * 4 + 3];
      B[v * 3] = (ny * tz - nz * ty) * w; B[v * 3 + 1] = (nz * tx - nx * tz) * w; B[v * 3 + 2] = (nx * ty - ny * tx) * w;
    }
    for (let f = 0; f < terrainFaces; f++) {
      const vs = I ? [I[f * 3], I[f * 3 + 1], I[f * 3 + 2]] : [f * 3, f * 3 + 1, f * 3 + 2];
      const xs = vs.map((v) => U[v * 2] * W - 0.5), ys = vs.map((v) => (1 - U[v * 2 + 1]) * H - 0.5);
      const d = (ys[1] - ys[2]) * (xs[0] - xs[2]) + (xs[2] - xs[1]) * (ys[0] - ys[2]);
      if (Math.abs(d) < 1e-12) continue;
      const j0 = Math.max(0, Math.ceil(Math.min(...xs) - eps)), j1 = Math.min(W - 1, Math.floor(Math.max(...xs) + eps));
      const i0 = Math.max(0, Math.ceil(Math.min(...ys) - eps)), i1 = Math.min(H - 1, Math.floor(Math.max(...ys) + eps));
      for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) {
        const X = j - xs[2], Y = i - ys[2];
        const w0 = ((ys[1] - ys[2]) * X + (xs[2] - xs[1]) * Y) / d;
        const w1 = ((ys[2] - ys[0]) * X + (xs[0] - xs[2]) * Y) / d;
        const w2 = 1 - w0 - w1;
        if (w0 < -eps || w1 < -eps || w2 < -eps) continue;
        // interpolated frame, each normalised (as the shader does)
        fr.fill(0);
        for (let q = 0; q < 3; q++) {
          const v = vs[q], wq = q === 0 ? w0 : q === 1 ? w1 : w2;
          fr[0] += T[v * 4] * wq; fr[1] += T[v * 4 + 1] * wq; fr[2] += T[v * 4 + 2] * wq;
          fr[3] += B[v * 3] * wq; fr[4] += B[v * 3 + 1] * wq; fr[5] += B[v * 3 + 2] * wq;
          fr[6] += Nv[v * 3] * wq; fr[7] += Nv[v * 3 + 1] * wq; fr[8] += Nv[v * 3 + 2] * wq;
        }
        for (let k = 0; k < 9; k += 3) { const l = Math.hypot(fr[k], fr[k + 1], fr[k + 2]) || 1; fr[k] /= l; fr[k + 1] /= l; fr[k + 2] /= l; }
        const p = i * W + j;
        const hx = Nw[p * 3], hy = Nw[p * 3 + 1], hz = Nw[p * 3 + 2];
        // solve [T B N] x = Nh (Cramer)
        const tx = fr[0], ty = fr[1], tz = fr[2], bx = fr[3], by = fr[4], bz = fr[5], nx = fr[6], ny = fr[7], nz = fr[8];
        const cbx = by * nz - bz * ny, cby = bz * nx - bx * nz, cbz = bx * ny - by * nx;   // B x N
        const det = tx * cbx + ty * cby + tz * cbz;
        let ox = 0, oy = 0, oz = 1;
        if (Math.abs(det) > 1e-9) {
          ox = (hx * cbx + hy * cby + hz * cbz) / det;
          oy = (tx * (hy * nz - hz * ny) + ty * (hz * nx - hx * nz) + tz * (hx * ny - hy * nx)) / det;
          oz = (tx * (by * hz - bz * hy) + ty * (bz * hx - bx * hz) + tz * (bx * hy - by * hx)) / det;
        }
        ox *= strength; oy *= strength; oz = Math.max(oz, 0);
        const l = Math.hypot(ox, oy, oz) || 1;
        out[p * 3] = ox / l; out[p * 3 + 1] = oy / l; out[p * 3 + 2] = oz / l;
        cov[p] = 1;
      }
    }
  }
  dilate(out, cov, W, H);
  return out;
}

/** Fill uncovered texels from covered neighbours, ring by ring; leftovers point straight up. */
function dilate(img: Float32Array, cov: Uint8Array, W: number, H: number) {
  let todo: number[] = [];
  for (let p = 0; p < W * H; p++) if (!cov[p]) todo.push(p);
  for (let pass = 0; pass < 256 && todo.length; pass++) {
    const next: number[] = [], filled: number[] = [];
    for (const p of todo) {
      const x = p % W, y = (p - x) / W;
      let sx = 0, sy = 0, sz = 0, c = 0;
      for (const [dx, dy] of OFFS) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        const q = yy * W + xx;
        if (cov[q] !== 1) continue;
        sx += img[q * 3]; sy += img[q * 3 + 1]; sz += img[q * 3 + 2]; c++;
      }
      if (!c) { next.push(p); continue; }
      const l = Math.hypot(sx, sy, sz) || 1;
      img[p * 3] = sx / l; img[p * 3 + 1] = sy / l; img[p * 3 + 2] = sz / l;
      filled.push(p);
    }
    if (!filled.length) break;
    for (const p of filled) cov[p] = 1;
    todo = next;
  }
  for (const p of todo) { img[p * 3] = 0; img[p * 3 + 1] = 0; img[p * 3 + 2] = 1; }
}

// --- main entry ----------------------------------------------------------------------------------

export interface BakeTarget { file: string; match(p: Piece): boolean; normalPng?: Uint8Array }
export interface BakeResult { files: { name: string; data: Uint8Array }[]; targets: BakeTarget[] }

/** Bakes the maps for the LOD0 terrain pieces. `embedOnly`: just an 8-bit OpenGL normal map per
 *  target (for the GLB material), no files. */
export async function bakeTextures(field: Field, pieces: Piece[], mesh: MeshSettings, tex: TextureSettings,
                                   name: string, shading: "faceted" | "smooth", embedOnly: boolean,
                                   progress: Progress = () => {}): Promise<BakeResult> {
  const planet = isPlanet(field);
  const want = embedOnly
    ? { normal: true, height: false, masks: false, cavity: false, flow: false }
    : { normal: tex.normalGL || tex.normalDX, height: tex.height, masks: tex.masks, cavity: tex.cavity, flow: tex.flow };
  const C = Math.max(16, Math.round(tex.size));
  const lod0 = pieces.filter((p) => p.kind === "terrain" && p.lod === 0);

  progress(0.02);
  let targets: Target[];
  let sphereR = 0;
  if (planet) {
    const surf = new PlanetSurface(field);
    const flow = want.flow ? new PlanetFlow(field) : null;
    targets = planetTargets(field, mesh, C, name, surf, flow);
    sphereR = field.radius;
  } else {
    const span = mesh.mode === "lowpoly" && mesh.perChunkUv && mesh.chunks > 1 ? Math.max(1, Math.min(mesh.chunks | 0, field.res >> 1)) : 1;
    const factor = field.res / span / C;   // grid cells per texel
    const surf = new PlaneSurface(field, factor > 1.5 ? 0.5 * factor : 0);
    const flow = want.flow ? new PlaneFlow(field) : null;
    targets = planeTargets(field, lod0, mesh, C, name, surf, flow);
  }
  progress(0.1);

  const aoR = tex.aoRadius > 0 ? tex.aoRadius : planet ? field.radius * 0.15 : (field as Heightfield).size * 0.025;
  const scalar = want.height || want.masks || want.cavity || want.flow;
  const allMaps: Maps[] = [];
  const nCells = targets.reduce((a, t) => a + t.cells.length, 0);
  let done = 0;
  const s = new Float64Array(8);
  for (const t of targets) {
    const WH = t.W * t.H;
    const maps: Maps = {};
    if (want.normal) maps.N = new Float32Array(WH * 3);
    if (want.height || want.masks) maps.H = new Float32Array(WH);
    if (want.masks) { maps.slope = new Float32Array(WH); maps.curv = new Float32Array(WH); maps.height = new Float32Array(WH); maps.ao = new Float32Array(WH); }
    if (want.cavity) maps.cav = new Float32Array(WH);
    if (want.flow) maps.flow = new Float32Array(WH);
    for (const cell of t.cells) {
      const c = cell.c, px = cell.px;
      // auto: 2.5 texels, but never below the height grid, whose bilinear cells would show as a pattern
      const cavR = tex.cavityRadius > 0 ? tex.cavityRadius : Math.max(2.5, 1.5 * cell.gridPx) * px;
      const curvSigma = Math.max(1.5, 0.75 * cell.gridPx);
      const cavS = Math.max(0.7, cavR / px);
      const need = want.masks || want.cavity ? Math.ceil(Math.max(aoR / px, 6 * cavS, 3 * curvSigma)) + 2 : 0;
      const M = t.margin === 0 ? 0 : Math.min(need, Math.floor(c / 4));
      const E = c + 2 * M, n = E * E;
      const Hx = new Float32Array(n), Nx = new Float32Array(n * 3), Ux = new Float32Array(n * 3), Fx = want.flow ? new Float32Array(n) : null;
      for (let ey = 0; ey < E; ey++) for (let ex = 0; ex < E; ex++) {
        const inside = ex >= M && ey >= M && ex < M + c && ey < M + c;
        if (!scalar && !inside) continue;
        cell.locate(ex - M + 0.5, ey - M + 0.5, s);
        const k = ey * E + ex;
        Hx[k] = s[0];
        Nx[k * 3] = s[1]; Nx[k * 3 + 1] = s[2]; Nx[k * 3 + 2] = s[3];
        Ux[k * 3] = s[4]; Ux[k * 3 + 1] = s[5]; Ux[k * 3 + 2] = s[6];
        if (Fx) Fx[k] = s[7];
      }
      let curv: Float32Array | null = null, ao: Float32Array | null = null, cav: Float32Array | null = null;
      if (want.masks) {
        const hs = blur(Hx, E, E, curvSigma);
        curv = new Float32Array(n);
        for (let y = 0; y < E; y++) for (let x = 0; x < E; x++) {
          const k = y * E + x;
          const lap = hs[y * E + clamp(x - 1, 0, E - 1)] + hs[y * E + clamp(x + 1, 0, E - 1)] +
                      hs[clamp(y - 1, 0, E - 1) * E + x] + hs[clamp(y + 1, 0, E - 1) * E + x] - 4 * hs[k];
          curv[k] = -lap / (px * px);
        }
        ao = ambientOcclusion(Hx, E, px, aoR, sphereR);
      }
      if (want.cavity) {
        const b1 = blur(Hx, E, E, cavS), b2 = blur(Hx, E, E, 2 * cavS);
        cav = new Float32Array(n);
        for (let k = 0; k < n; k++) cav[k] = Hx[k] - b1[k] + 0.5 * (Hx[k] - b2[k]);
      }
      const lo = field.min, span = Math.max(field.max - field.min, 1e-6);
      for (let y = 0; y < c; y++) for (let x = 0; x < c; x++) {
        const k = (y + M) * E + x + M, p = (cell.oy + y) * t.W + cell.ox + x;
        if (maps.N) { maps.N[p * 3] = Nx[k * 3]; maps.N[p * 3 + 1] = Nx[k * 3 + 1]; maps.N[p * 3 + 2] = Nx[k * 3 + 2]; }
        if (maps.H) maps.H[p] = Hx[k];
        if (maps.slope) {
          const dot = Nx[k * 3] * Ux[k * 3] + Nx[k * 3 + 1] * Ux[k * 3 + 1] + Nx[k * 3 + 2] * Ux[k * 3 + 2];
          maps.slope[p] = Math.acos(clamp(dot, -1, 1)) / (Math.PI / 2);
          maps.curv![p] = curv![k];
          maps.height![p] = (Hx[k] - lo) / span;
          maps.ao![p] = ao![k];
        }
        if (maps.cav) maps.cav[p] = cav![k];
        if (maps.flow) maps.flow[p] = Fx![k];
      }
      progress(0.1 + 0.6 * (++done / nCells));
    }
    allMaps.push(maps);
  }

  // curvature and cavity: one scale for every target, so seams and chunk borders match
  if (want.masks) {
    const sc = absQuantile(allMaps.map((m) => m.curv!), 0.98);
    for (const m of allMaps) for (let i = 0; i < m.curv!.length; i++) m.curv![i] = Math.tanh((m.curv![i] / sc) * 1.5) * 0.5 + 0.5;
  }
  if (want.cavity) {
    const sc = absQuantile(allMaps.map((m) => m.cav!), 0.99);
    for (const m of allMaps) for (let i = 0; i < m.cav!.length; i++) m.cav![i] = 0.5 + 0.5 * Math.tanh((m.cav![i] / sc) * 1.5);
  }

  const files: { name: string; data: Uint8Array }[] = [];
  const out: BakeTarget[] = [];
  const to8 = (v: number) => Math.round(clamp(v, 0, 1) * 255);
  for (let ti = 0; ti < targets.length; ti++) {
    const t = targets[ti], maps = allMaps[ti], WH = t.W * t.H;
    const bt: BakeTarget = { file: t.file, match: t.match };
    if (maps.N) {
      const meshes = lod0.filter(t.match).map((p) => ({
        md: finalizePiece(p, { shading, barycentric: false, scale: 1, tangents: true }), terrainFaces: p.terrainFaces }));
      const tn = bakeNormals(t, maps.N, meshes, embedOnly ? 1 : tex.strength);
      const enc = async (dx: boolean, bits16: boolean) => {
        const mx = bits16 ? 65535 : 255;
        const a = bits16 ? new Uint16Array(WH * 3) : new Uint8Array(WH * 3);
        for (let i = 0; i < WH; i++) {
          a[i * 3] = Math.round((tn[i * 3] * 0.5 + 0.5) * mx);
          a[i * 3 + 1] = Math.round(((dx ? -tn[i * 3 + 1] : tn[i * 3 + 1]) * 0.5 + 0.5) * mx);
          a[i * 3 + 2] = Math.round((tn[i * 3 + 2] * 0.5 + 0.5) * mx);
        }
        return writePng(a, t.W, t.H, 3);
      };
      if (embedOnly) bt.normalPng = await enc(false, false);
      else {
        if (tex.normalGL) files.push({ name: `${t.file}_normal_gl.png`, data: await enc(false, tex.normal16) });
        if (tex.normalDX) files.push({ name: `${t.file}_normal_dx.png`, data: await enc(true, tex.normal16) });
      }
    }
    if (want.height) files.push({ name: `${t.file}_height.exr`, data: await writeExr(maps.H!, t.W, t.H, "R") });
    if (want.masks) {
      const a = new Uint8Array(WH * 4);
      for (let i = 0; i < WH; i++) {
        a[i * 4] = to8(maps.slope![i]); a[i * 4 + 1] = to8(maps.curv![i]); a[i * 4 + 2] = to8(maps.height![i]); a[i * 4 + 3] = to8(maps.ao![i]);
      }
      files.push({ name: `${t.file}_masks.png`, data: await writePng(a, t.W, t.H, 4) });
    }
    if (want.cavity) files.push({ name: `${t.file}_cavity.png`, data: await writePng(Uint8Array.from(maps.cav!, to8), t.W, t.H, 1) });
    if (want.flow) files.push({ name: `${t.file}_flow.png`, data: await writePng(Uint8Array.from(maps.flow!, to8), t.W, t.H, 1) });
    out.push(bt);
    progress(0.7 + 0.3 * ((ti + 1) / targets.length));
  }
  if (!embedOnly && files.length) files.push({ name: `${name}_textures.txt`, data: new TextEncoder().encode(readme(planet, mesh, tex, C, aoR, field)) });
  return { files, targets: out };
}

function readme(planet: boolean, mesh: MeshSettings, tex: TextureSettings, C: number, aoR: number, field: Field): string {
  const lines = [
    "Orbis texture maps (by Odd Pixel)",
    "",
    "Matched to the LOD0 mesh exported with the same settings (UV channel 0). Row 0 of every image is",
    planet ? (mesh.planetUv === "faces"
      ? `the top of the face's UV square. One image per cube face (px, nx, py, ny, pz, nz), ${C} x ${C} px.`
      : `the top of the atlas: 3 x 2 cells of ${C} px, faces px nx py / ny pz nz.`)
      : "north (-z).",
    planet ? `Each face cell keeps a ${Math.round(C * PLANET_UV_MARGIN)} px gutter filled from the neighbouring face.` : "",
    "",
    "*_normal_gl.png  tangent-space normal map, OpenGL (Y+): Godot, glTF, Blender, Maya.",
    "*_normal_dx.png  the same with green flipped, DirectX (Y-): Unreal, 3ds Max.",
    "                 Baked against the tangents in the GLB (glTF convention); other apps that",
    "                 compute MikkTSpace get a very close match on faceted meshes.",
    planet ? "*_height.exr     32-bit float, R: height in metres above the base radius."
           : "*_height.exr     32-bit float, R: height in metres (= mesh Y).",
    "*_masks.png      R slope (0 flat .. 1 vertical), G curvature (0.5 flat, brighter ridges,",
    "                 darker valleys), B height (0 lowest .. 1 highest), A ambient occlusion",
    `                 (1 = open sky, radius ${aoR.toFixed(1)} m).`,
    "*_cavity.png     0.5 neutral, darker in cracks and gullies, brighter on edges and ridges.",
    "*_flow.png       flow accumulation (D8, log scaled): bright where water would collect.",
    "",
    `Height range: ${field.min.toFixed(2)} to ${field.max.toFixed(2)} m. Normal strength ${tex.strength}.`,
  ];
  return lines.filter((l, i) => l !== "" || lines[i - 1] !== "").join("\n") + "\n";
}
