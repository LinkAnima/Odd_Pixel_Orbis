// Port of NULLSTRIKE's terrain.gd height function: layered noise plus gameplay features,
// applied in order. Pure: settings in, heights out (no DOM, runs in a worker or in Node).

import FastNoiseLite from "fastnoise-lite";
import type { Feature, GenSettings, Heightfield, Vec2 } from "./types";
import { CraterField } from "./craterfield";

// --- Godot math helpers (same behaviour as GDScript's built-ins) ---------------------------

export const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export function smoothstep(a: number, b: number, x: number): number {
  if (a === b) return x < a ? 0 : 1;
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}
export function wrapf(v: number, lo: number, hi: number): number {
  const r = hi - lo;
  if (r === 0) return lo;
  let res = v - r * Math.floor((v - lo) / r);
  if (res === hi) res = lo;
  return res;
}
const fposmod = (x: number, y: number) => {
  const v = x % y;
  return v < 0 ? v + y : v;
};
const num = (f: Feature, key: string, def: number) => (f[key] === undefined ? def : Number(f[key]));
const vec = (f: Feature, key: string, def: Vec2 = [0, 0]) => (f[key] as Vec2 | undefined) ?? def;
const nums = (f: Feature, key: string) => ((f[key] as number[] | undefined) ?? []);

/** Godot FastNoiseLite defaults: OpenSimplex2S ("Simplex Smooth"), FBM, lacunarity 2, gain 0.5. */
export function makeNoise(seed: number, octaves: number, freq: number, ridged: boolean): FastNoiseLite {
  const n = new FastNoiseLite(seed);
  n.SetNoiseType(FastNoiseLite.NoiseType.OpenSimplex2S);
  n.SetFractalType(ridged ? FastNoiseLite.FractalType.Ridged : FastNoiseLite.FractalType.FBm);
  n.SetFractalOctaves(octaves);
  n.SetFrequency(freq);
  return n;
}

export class HeightFunction {
  readonly gen: GenSettings;
  private noise: FastNoiseLite;
  private ridged: FastNoiseLite;
  private feats: Feature[];
  private flatFloor = new Map<number, number>();
  private floor: number;
  private base: number;
  private exponent: number;
  private rough: number;
  private fields = new Map<number, CraterField>();

  /** extent: map size in metres (used by the crater-field scatter). */
  constructor(gen: GenSettings, extent = 4000) {
    this.gen = gen;
    const seed = Math.trunc(gen.seed ?? 7);
    this.noise = makeNoise(seed, Math.trunc(gen.octaves ?? 5), gen.freq ?? 0.0007, false);
    this.ridged = makeNoise(seed + 1, 3, gen.rough_freq ?? 0.0012, true);
    this.feats = gen.features ?? [];
    this.floor = gen.floor ?? 0;
    this.base = gen.base ?? 200;
    this.exponent = gen.exponent ?? 1.5;
    this.rough = gen.rough ?? 50;
    // "flatten" without a floor levels to the natural ground height at its centre
    this.feats.forEach((f, k) => {
      if (f.type === "craters") this.fields.set(k, new CraterField(f, extent));
      if (f.type === "flatten" && f.floor === undefined) {
        const c = vec(f, "centre");
        this.flatFloor.set(k, this.noiseHeight(c[0], c[1]) + num(f, "lift", 0));
      }
    });
  }

  noiseHeight(x: number, z: number): number {
    const n = this.noise.GetNoise(x, z) * 0.5 + 0.5;
    const r = this.ridged.GetNoise(x, z) * 0.5 + 0.5;
    return this.floor + Math.pow(Math.max(n, 0), this.exponent) * this.base + r * this.rough;
  }

  /** Ground height at (x, z): noise, then each feature in order. */
  height(x: number, z: number): number {
    let h = this.noiseHeight(x, z);
    const feats = this.feats;
    for (let k = 0; k < feats.length; k++) {
      const f = feats[k];
      switch (f.type) {
        case "flatten": h = this.flatten(f, x, z, h, f.floor !== undefined ? Number(f.floor) : this.flatFloor.get(k) ?? 0); break;
        case "ridge": h += ridge(f, x, z); break;
        case "escarpment": h += escarpment(f, x, z); break;
        case "crater": h = this.crater(f, x, z, h); break;
        case "mesa": h = mesa(f, x, z, h); break;
        case "canyon": h = canyon(f, x, z, h); break;
        case "peak": h += peak(f, x, z); break;
        case "basin": h = basin(f, x, z, h); break;
        case "dunes": h += this.dunes(f, x, z); break;
        case "terraces": h = terraces(f, x, z, h); break;
        case "craters": h += this.fields.get(k)!.offset(x, 0, z); break;
      }
    }
    return h;
  }

  private flatten(f: Feature, x: number, z: number, h: number, floorH: number): number {
    const c = vec(f, "centre");
    const e = num(f, "edge", 250);
    let d: number;
    if (f.size !== undefined) {
      const s = vec(f, "size");
      const qx = Math.abs(x - c[0]) - s[0] * 0.5;
      const qz = Math.abs(z - c[1]) - s[1] * 0.5;
      d = Math.hypot(Math.max(qx, 0), Math.max(qz, 0));
    } else {
      d = Math.max(Math.hypot(x - c[0], z - c[1]) - num(f, "radius", 300), 0);
    }
    return lerp(h, floorH, 1 - smoothstep(0, e, d));
  }

  private crater(f: Feature, x: number, z: number, h: number): number {
    const c = vec(f, "centre");
    const dx = x - c[0];
    const dz = z - c[1];
    const d = Math.sqrt(dx * dx + dz * dz);
    const radius = num(f, "radius", 600);
    let rim = num(f, "rim", 150) * Math.exp(-Math.pow((d - radius) / num(f, "rim_width", 140), 2));
    const ang = Math.atan2(dz, dx);
    const bw = num(f, "breach_width", 160) / radius;
    for (const bd of nums(f, "breaches")) {
      const da = Math.abs(wrapf(ang - (bd * Math.PI) / 180, -Math.PI, Math.PI));
      rim *= 1 - 0.92 * Math.exp(-Math.pow(da / bw, 2));
    }
    if (f.bowl === false) return h + rim;
    const bowl = 1 - smoothstep(radius * 0.55, radius * 0.9, d);
    return lerp(h, num(f, "floor", 20) + (h - this.floor) * 0.15, bowl) + rim;
  }

  private dunes(f: Feature, x: number, z: number): number {
    const a = num(f, "angle", 0);
    const u = x * Math.cos(a) + z * Math.sin(a);
    const warp = this.noise.GetNoise(x * 0.6 + 999, z * 0.6) * num(f, "warp", 0.35);
    const t = fposmod(u / num(f, "wavelength", 260) + warp, 1);
    const prof = t < 0.78 ? smoothstep(0, 0.78, t) : 1 - smoothstep(0.78, 1, t);
    return num(f, "amp", 45) * prof;
  }
}

export function dome(s: number, sharp: number): number {
  return Math.pow(s * s * (3 - 2 * s), sharp);
}

function peak(f: Feature, x: number, z: number): number {
  const c = vec(f, "centre");
  const r = num(f, "radius", 500);
  const d = Math.hypot(x - c[0], z - c[1]);
  if (d >= r) return 0;
  const sharp = num(f, "sharp", 1.5);
  let prof = dome(1 - d / r, sharp);
  const sr = num(f, "summit", 0);
  if (sr > 0) {
    const cap = dome(1 - Math.min(sr / r, 1), sharp);
    prof = Math.min(prof, cap) / Math.max(cap, 0.0001);
  }
  return num(f, "height", 300) * prof;
}

function basin(f: Feature, x: number, z: number, h: number): number {
  const c = vec(f, "centre");
  const r = num(f, "radius", 400);
  const k = 1 - smoothstep(r, r + num(f, "edge", 200), Math.hypot(x - c[0], z - c[1]));
  return lerp(h, num(f, "floor", 0), k);
}

function terraces(f: Feature, x: number, z: number, h: number): number {
  let mask = 1;
  if (f.centre !== undefined) {
    const c = vec(f, "centre");
    const r = num(f, "radius", 500);
    mask = 1 - smoothstep(r * 0.85, r, Math.hypot(x - c[0], z - c[1]));
  }
  const step = num(f, "step", 35);
  const off = num(f, "offset", 7);
  const t = (h - off) / step;
  const base = Math.floor(t);
  const ht = off + (base + smoothstep(1 - num(f, "riser", 0.25), 1, t - base)) * step;
  return lerp(h, ht, num(f, "strength", 0.85) * mask);
}

function ridge(f: Feature, x: number, z: number): number {
  const a = num(f, "angle", 0);
  const u = x * Math.cos(a) + z * Math.sin(a);
  const v = -x * Math.sin(a) + z * Math.cos(a);
  const centre = num(f, "z", 0) + num(f, "curve", 0) * Math.sin(u * num(f, "curve_freq", 0.001));
  let k = num(f, "height", 120) * Math.exp(-Math.pow((v - centre) / num(f, "width", 230), 2));
  const pw = num(f, "pass_width", 140);
  const pd = num(f, "pass_depth", 0.9);
  for (const px of nums(f, "passes")) k *= 1 - pd * Math.exp(-Math.pow((u - px) / pw, 2));
  return k;
}

function escarpment(f: Feature, x: number, z: number): number {
  const zc = num(f, "z", 0) + num(f, "curve", 0) * Math.sin(x * num(f, "curve_freq", 0.0015));
  const w = num(f, "width", 90);
  const t = clamp((zc - z) / (2 * w) + 0.5, 0, 1);
  let step = num(f, "height", 100) * t * t * (3 - 2 * t);
  const gw = num(f, "gully_width", 120);
  const gd = num(f, "gully_depth", 0.75);
  const nearFace = Math.exp(-Math.pow((z - zc) / (w * 3), 2));
  for (const gx of nums(f, "gullies")) step *= 1 - gd * nearFace * Math.exp(-Math.pow((x - gx) / gw, 2));
  return step;
}

function mesa(f: Feature, x: number, z: number, h: number): number {
  const c = vec(f, "centre");
  const r = num(f, "radius", 200);
  const k = 1 - smoothstep(r, r + num(f, "edge", 60), Math.hypot(x - c[0], z - c[1]));
  return lerp(h, Math.max(h, num(f, "top", 200)), k);
}

function segDist(px: number, pz: number, a: Vec2, b: Vec2): number {
  const abx = b[0] - a[0];
  const abz = b[1] - a[1];
  const t = clamp(((px - a[0]) * abx + (pz - a[1]) * abz) / Math.max(abx * abx + abz * abz, 0.001), 0, 1);
  return Math.hypot(px - (a[0] + abx * t), pz - (a[1] + abz * t));
}

function canyon(f: Feature, x: number, z: number, h: number): number {
  const pts = (f.points as Vec2[] | undefined) ?? [];
  if (pts.length < 2) return h;
  let d = Infinity;
  for (let k = 0; k < pts.length - 1; k++) d = Math.min(d, segDist(x, z, pts[k], pts[k + 1]));
  const hw = num(f, "width", 180) * 0.5;
  const t = 1 - smoothstep(hw, hw + num(f, "bank", 120), d);
  return lerp(h, Math.min(h, num(f, "floor", 30)), t);
}

// --- grid ------------------------------------------------------------------------------------

/** Samples the height function on a (res+1)^2 grid centred on the origin, `size` m across
 *  (the same layout as terrain.gd: x = -half + i*cell, z = -half + j*cell). */
export function generateHeightfield(gen: GenSettings, size: number, res: number,
                                    onProgress?: (k: number) => void): Heightfield {
  const t0 = performance.now();
  const hf = new HeightFunction(gen, size);
  const w = res + 1;
  const heights = new Float32Array(w * w);
  const half = size * 0.5;
  const cell = size / res;
  let min = Infinity;
  let max = -Infinity;
  for (let j = 0; j < w; j++) {
    const z = -half + j * cell;
    const row = j * w;
    for (let i = 0; i < w; i++) {
      const h = hf.height(-half + i * cell, z);
      heights[row + i] = h;
      if (h < min) min = h;
      if (h > max) max = h;
    }
    if (onProgress && (j & 31) === 0) onProgress(j / w);
  }
  return { heights, res, size, min, max, ms: performance.now() - t0 };
}

/** Height of the triangulated grid at (x, z), using the same diagonal as the exported mesh. */
export function groundAt(hf: Heightfield, x: number, z: number): number {
  const { res, size, heights } = hf;
  const w = res + 1;
  const cell = size / res;
  const gx = clamp((x + size / 2) / cell, 0, res - 0.001);
  const gz = clamp((z + size / 2) / cell, 0, res - 0.001);
  const i = Math.floor(gx);
  const j = Math.floor(gz);
  const fx = gx - i;
  const fz = gz - j;
  const h00 = heights[j * w + i];
  const h10 = heights[j * w + i + 1];
  const h01 = heights[(j + 1) * w + i];
  const h11 = heights[(j + 1) * w + i + 1];
  if (fx >= fz) return h00 + (h10 - h00) * fx + (h11 - h10) * fz;
  return h00 + (h11 - h01) * fx + (h01 - h00) * fz;
}
