// Planet mode: terrain on a quad sphere (a cube with six square faces bent into a sphere, as
// the Maya Quad Poly Sphere script builds it). Heights come from 3D noise sampled at the point on
// the sphere, so neighbouring faces agree exactly along their shared edges.
// Features are placed by latitude / longitude (degrees); distances are metres along the surface.

import { CraterField } from "./craterfield";
import { dome, lerp, makeNoise, smoothstep, wrapf } from "./heightfield";
import type { Feature, GenSettings } from "./types";

export type V3 = [number, number, number];

/** Face order: +X, -X, +Y, -Y, +Z, -Z. Point on the cube = n + s*a + t*b. */
export const FACES: { n: V3; a: V3; b: V3; name: string }[] = [
  { n: [1, 0, 0], a: [0, 0, -1], b: [0, -1, 0], name: "px" },
  { n: [-1, 0, 0], a: [0, 0, 1], b: [0, -1, 0], name: "nx" },
  { n: [0, 1, 0], a: [1, 0, 0], b: [0, 0, 1], name: "py" },
  { n: [0, -1, 0], a: [1, 0, 0], b: [0, 0, -1], name: "ny" },
  { n: [0, 0, 1], a: [1, 0, 0], b: [0, -1, 0], name: "pz" },
  { n: [0, 0, -1], a: [-1, 0, 0], b: [0, -1, 0], name: "nz" },
];

/** Equi-angular warp: evens out the cell sizes across a face (exact at the edges). */
export const warp = (x: number) => (x === 1 || x === -1 ? x : Math.tan((x * Math.PI) / 4));
export const unwarp = (y: number) => (Math.atan(y) * 4) / Math.PI;

export interface PlanetField {
  kind: "planet";
  heights: Float32Array;   // 6 * G * G, face-major, row j then column i
  res: number;             // cells per face side (G = res + 1)
  radius: number;
  min: number;
  max: number;
  ms: number;
}

/** Unit direction for grid point (i, j) on face f. */
export function gridDir(f: number, i: number, j: number, res: number, out: Float64Array | number[], o = 0) {
  const F = FACES[f];
  const s = warp((2 * i - res) / res), t = warp((2 * j - res) / res);
  const x = F.n[0] + s * F.a[0] + t * F.b[0];
  const y = F.n[1] + s * F.a[1] + t * F.b[1];
  const z = F.n[2] + s * F.a[2] + t * F.b[2];
  const l = Math.sqrt(x * x + y * y + z * z);
  out[o] = x / l; out[o + 1] = y / l; out[o + 2] = z / l;
}

/** Direction -> face and continuous grid coordinates (gx, gy in 0..res). */
export function dirToFace(d: V3, res: number): { f: number; gx: number; gy: number } {
  const ax = Math.abs(d[0]), ay = Math.abs(d[1]), az = Math.abs(d[2]);
  const f = ax >= ay && ax >= az ? (d[0] > 0 ? 0 : 1) : ay >= az ? (d[1] > 0 ? 2 : 3) : (d[2] > 0 ? 4 : 5);
  const F = FACES[f];
  const m = Math.abs(d[0] * F.n[0] + d[1] * F.n[1] + d[2] * F.n[2]);
  const s = (d[0] * F.a[0] + d[1] * F.a[1] + d[2] * F.a[2]) / m;
  const t = (d[0] * F.b[0] + d[1] * F.b[1] + d[2] * F.b[2]) / m;
  return { f, gx: ((unwarp(s) + 1) / 2) * res, gy: ((unwarp(t) + 1) / 2) * res };
}

export function latLonToDir(lat: number, lon: number): V3 {
  const la = (lat * Math.PI) / 180, lo = (lon * Math.PI) / 180;
  // lon 0 faces +Z (the camera's default side), lon 90 faces +X
  return [Math.cos(la) * Math.sin(lo), Math.sin(la), Math.cos(la) * Math.cos(lo)];
}
export function dirToLatLon(d: V3): [number, number] {
  const l = Math.hypot(d[0], d[1], d[2]) || 1;
  return [(Math.asin(Math.max(-1, Math.min(1, d[1] / l))) * 180) / Math.PI, (Math.atan2(d[0], d[2]) * 180) / Math.PI];
}

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const arc = (a: V3, b: V3) => Math.acos(Math.max(-1, Math.min(1, dot(a, b))));
function cross(a: V3, b: V3): V3 { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function norm(a: V3): V3 { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; }

/** East / north unit vectors at a direction (falls back near the poles). */
function tangentFrame(c: V3): [V3, V3] {
  let east = cross([0, 1, 0], c);
  if (Math.hypot(...east) < 1e-6) east = [1, 0, 0];
  east = norm(east);
  return [east, cross(c, east)];
}

const ll = (f: Feature, key: string): V3 => {
  const v = (f[key] as number[] | undefined) ?? [0, 0];
  return latLonToDir(v[0], v[1]);
};
const num = (f: Feature, key: string, def: number) => (f[key] === undefined ? def : Number(f[key]));

/** Arc distance (metres) from p to the great-circle segment a-b, and how far along it (metres). */
function segArc(p: V3, a: V3, b: V3, R: number): [number, number] {
  const n = cross(a, b);
  const nl = Math.hypot(...n);
  const ab = arc(a, b);
  if (nl < 1e-12) return [arc(p, a) * R, 0];
  const nn: V3 = [n[0] / nl, n[1] / nl, n[2] / nl];
  const off = dot(p, nn);
  const q = norm([p[0] - nn[0] * off, p[1] - nn[1] * off, p[2] - nn[2] * off]);   // p projected onto the circle
  const aq = arc(a, q), qb = arc(q, b);
  if (Math.abs(aq + qb - ab) < 1e-9) return [Math.asin(Math.min(1, Math.abs(off))) * R, aq * R];
  const da = arc(p, a), db = arc(p, b);
  return da < db ? [da * R, 0] : [db * R, ab * R];
}

/** Nearest point on a path: [arc distance, distance along the path] in metres. */
function pathArc(p: V3, pts: V3[], R: number): [number, number] {
  let best = Infinity, along = 0, acc = 0;
  for (let k = 0; k < pts.length - 1; k++) {
    const [d, t] = segArc(p, pts[k], pts[k + 1], R);
    if (d < best) { best = d; along = acc + t; }
    acc += arc(pts[k], pts[k + 1]) * R;
  }
  return [best, along];
}

/** Planet height function: radial height (m above the base radius) for a unit direction. */
export class PlanetHeightFunction {
  private noise;
  private ridged;
  private feats: Feature[];
  private cache = new Map<number, unknown>();
  private floor: number;
  private base: number;
  private exponent: number;
  private rough: number;

  constructor(gen: GenSettings, readonly R: number) {
    const seed = Math.trunc(gen.seed ?? 7);
    this.noise = makeNoise(seed, Math.trunc(gen.octaves ?? 5), gen.freq ?? 0.002, false);
    this.ridged = makeNoise(seed + 1, 3, gen.rough_freq ?? 0.004, true);
    this.feats = gen.features ?? [];
    this.floor = gen.floor ?? 0;
    this.base = gen.base ?? R * 0.06;
    this.exponent = gen.exponent ?? 1.5;
    this.rough = gen.rough ?? R * 0.015;
    this.feats.forEach((f, k) => {
      if (f.type === "craters") this.cache.set(k, new CraterField(f, 0, R));
      else if (f.type === "canyon" || f.type === "ridge") {
        this.cache.set(k, ((f.points as number[][] | undefined) ?? []).map((p) => latLonToDir(p[0], p[1])));
      } else if (f.centre !== undefined) {
        const c = ll(f, "centre");
        this.cache.set(k, { c, frame: tangentFrame(c) });
        if (f.type === "flatten" && f.floor === undefined) this.cache.set(-1 - k, this.noiseHeight(c) + num(f, "lift", 0));
      }
    });
  }

  noiseHeight(d: V3): number {
    const R = this.R;
    const n = this.noise.GetNoise(d[0] * R, d[1] * R, d[2] * R) * 0.5 + 0.5;
    const r = this.ridged.GetNoise(d[0] * R, d[1] * R, d[2] * R) * 0.5 + 0.5;
    return this.floor + Math.pow(Math.max(n, 0), this.exponent) * this.base + r * this.rough;
  }

  height(d: V3): number {
    const R = this.R;
    let h = this.noiseHeight(d);
    const feats = this.feats;
    for (let k = 0; k < feats.length; k++) {
      const f = feats[k];
      const cc = this.cache.get(k) as { c: V3; frame: [V3, V3] } | undefined;
      const dist = () => arc(d, cc!.c) * R;
      switch (f.type) {
        case "peak": {
          const r = num(f, "radius", 200), dd = dist();
          if (dd >= r) break;
          const sharp = num(f, "sharp", 1.5);
          let prof = dome(1 - dd / r, sharp);
          const sr = num(f, "summit", 0);
          if (sr > 0) { const cap = dome(1 - Math.min(sr / r, 1), sharp); prof = Math.min(prof, cap) / Math.max(cap, 1e-4); }
          h += num(f, "height", 100) * prof;
          break;
        }
        case "crater": {
          const dd = dist(), radius = num(f, "radius", 150);
          let rim = num(f, "rim", 30) * Math.exp(-Math.pow((dd - radius) / num(f, "rim_width", 40), 2));
          const br = f.breaches as number[] | undefined;
          if (br?.length) {
            const [east, north] = cc!.frame;
            const ang = Math.atan2(-dot(d, north), dot(d, east));       // 90 = south, as on the plane
            const bw = num(f, "breach_width", 40) / radius;
            for (const b of br) rim *= 1 - 0.92 * Math.exp(-Math.pow(Math.abs(wrapf(ang - (b * Math.PI) / 180, -Math.PI, Math.PI)) / bw, 2));
          }
          if (f.bowl === false) { h += rim; break; }
          const bowl = 1 - smoothstep(radius * 0.55, radius * 0.9, dd);
          h = lerp(h, num(f, "floor", -20) + (h - this.floor) * 0.15, bowl) + rim;
          break;
        }
        case "mesa": {
          const r = num(f, "radius", 120);
          const kk = 1 - smoothstep(r, r + num(f, "edge", 25), dist());
          h = lerp(h, Math.max(h, num(f, "top", 60)), kk);
          break;
        }
        case "basin": {
          const r = num(f, "radius", 200);
          h = lerp(h, num(f, "floor", 0), 1 - smoothstep(r, r + num(f, "edge", 80), dist()));
          break;
        }
        case "flatten": {
          const fl = f.floor !== undefined ? Number(f.floor) : (this.cache.get(-1 - k) as number);
          const dd = Math.max(dist() - num(f, "radius", 100), 0);
          h = lerp(h, fl, 1 - smoothstep(0, num(f, "edge", 80), dd));
          break;
        }
        case "terraces": {
          let mask = 1;
          if (cc) { const r = num(f, "radius", 200); mask = 1 - smoothstep(r * 0.85, r, dist()); }
          const step = num(f, "step", 15), off = num(f, "offset", 3);
          const t = (h - off) / step, base = Math.floor(t);
          const ht = off + (base + smoothstep(1 - num(f, "riser", 0.25), 1, t - base)) * step;
          h = lerp(h, ht, num(f, "strength", 0.85) * mask);
          break;
        }
        case "canyon": {
          const pts = this.cache.get(k) as V3[];
          if (pts.length < 2) break;
          const [dd] = pathArc(d, pts, R);
          const hw = num(f, "width", 60) * 0.5;
          h = lerp(h, Math.min(h, num(f, "floor", -10)), 1 - smoothstep(hw, hw + num(f, "bank", 40), dd));
          break;
        }
        case "ridge": {
          const pts = this.cache.get(k) as V3[];
          if (pts.length < 2) break;
          const [dd, along] = pathArc(d, pts, R);
          let kk = num(f, "height", 60) * Math.exp(-Math.pow(dd / num(f, "width", 60), 2));
          const pw = num(f, "pass_width", 40), pd = num(f, "pass_depth", 0.9);
          for (const px of (f.passes as number[] | undefined) ?? []) kk *= 1 - pd * Math.exp(-Math.pow((along - px) / pw, 2));
          h += kk;
          break;
        }
        case "dunes": {
          // parallel bands around an axis tilted by "angle": seam-free on a sphere
          const a = num(f, "angle", 0);
          const u = (d[0] * Math.cos(a) + d[1] * Math.sin(a) * 0.3 + d[2] * Math.sin(a)) * R;
          const warpN = this.noise.GetNoise(d[0] * R * 0.6 + 999, d[1] * R * 0.6, d[2] * R * 0.6) * num(f, "warp", 0.35);
          const t = (((u / num(f, "wavelength", 60) + warpN) % 1) + 1) % 1;
          h += num(f, "amp", 8) * (t < 0.78 ? smoothstep(0, 0.78, t) : 1 - smoothstep(0.78, 1, t));
          break;
        }
        case "craters": {
          const cf = this.cache.get(k) as CraterField;
          h += cf.offset(d[0] * R, d[1] * R, d[2] * R);
          break;
        }
        default: break;   // escarpment: plane only
      }
    }
    return h;
  }
}

export function generatePlanet(gen: GenSettings, radius: number, res: number, onProgress?: (k: number) => void): PlanetField {
  const t0 = performance.now();
  const hfn = new PlanetHeightFunction(gen, radius);
  const G = res + 1;
  const heights = new Float32Array(6 * G * G);
  const d = new Float64Array(3);
  let min = Infinity, max = -Infinity;
  for (let f = 0; f < 6; f++) {
    for (let j = 0; j < G; j++) {
      for (let i = 0; i < G; i++) {
        gridDir(f, i, j, res, d);
        const h = hfn.height([d[0], d[1], d[2]]);
        heights[f * G * G + j * G + i] = h;
        if (h < min) min = h;
        if (h > max) max = h;
      }
      if (onProgress && (j & 31) === 0) onProgress((f + j / G) / 6);
    }
  }
  return { kind: "planet", heights, res, radius, min, max, ms: performance.now() - t0 };
}

/** Height at a direction, bilinear on the face grid. */
export function planetHeightAt(pf: PlanetField, d: V3): number {
  const { res, heights } = pf;
  const G = res + 1;
  const { f, gx, gy } = dirToFace(d, res);
  const x = Math.min(Math.max(gx, 0), res - 1e-6), y = Math.min(Math.max(gy, 0), res - 1e-6);
  const i = Math.floor(x), j = Math.floor(y), fx = x - i, fy = y - j;
  const o = f * G * G;
  const h00 = heights[o + j * G + i], h10 = heights[o + j * G + i + 1];
  const h01 = heights[o + (j + 1) * G + i], h11 = heights[o + (j + 1) * G + i + 1];
  return (h00 * (1 - fx) + h10 * fx) * (1 - fy) + (h01 * (1 - fx) + h11 * fx) * fy;
}

/** Great-circle points between two directions (for gizmos). */
export function slerpPath(a: V3, b: V3, steps: number): V3[] {
  const w = arc(a, b);
  if (w < 1e-9) return [a];
  const out: V3[] = [];
  for (let s = 0; s <= steps; s++) {
    const t = s / steps, k0 = Math.sin((1 - t) * w) / Math.sin(w), k1 = Math.sin(t * w) / Math.sin(w);
    out.push([a[0] * k0 + b[0] * k1, a[1] * k0 + b[1] * k1, a[2] * k0 + b[2] * k1]);
  }
  return out;
}

/** Points on the surface circle `r` metres (along the surface) around direction c. */
export function surfaceCircle(c: V3, r: number, R: number, steps = 96): V3[] {
  const [east, north] = tangentFrame(c);
  const th = r / R;
  const out: V3[] = [];
  for (let k = 0; k < steps; k++) {
    const a = (k / steps) * Math.PI * 2;
    const tx = Math.cos(a), ty = Math.sin(a);
    out.push(norm([
      c[0] * Math.cos(th) + (east[0] * tx + north[0] * ty) * Math.sin(th),
      c[1] * Math.cos(th) + (east[1] * tx + north[1] * ty) * Math.sin(th),
      c[2] * Math.cos(th) + (east[2] * tx + north[2] * ty) * Math.sin(th),
    ]));
  }
  return out;
}
