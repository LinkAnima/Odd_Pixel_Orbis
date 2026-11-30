// Reads NULLSTRIKE's levels.gd and pulls out each course's terrain ("gen") settings,
// spread out the same way Levels.course() does, so the app shows what the game builds.

import type { Feature, GenSettings } from "./types";

export const NULLSTRIKE_SPREAD = 1.6667;
export const NULLSTRIKE_WORLD_SIZE = 11000;
export const NULLSTRIKE_RES = 470;

const FEATURE_LENGTHS = ["z", "width", "pass_width", "curve", "gully_width", "radius", "rim_width",
  "breach_width", "edge", "bank", "summit", "wavelength"];
const FEATURE_FREQS = ["curve_freq"];

export interface Course {
  name: string;
  title?: string;
  gen: GenSettings;
}

/** Index of the brace that closes the one at `open`, skipping strings and comments. */
function matchBrace(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '"') {
      i++;
      while (i < src.length && src[i] !== '"') i += src[i] === "\\" ? 2 : 1;
    } else if (c === "#") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** A GDScript dictionary literal (as used in levels.gd) -> plain JSON value. */
export function gdLiteralToJson(lit: string): unknown {
  let s = lit
    .replace(/#[^\n"]*$/gm, "")                                            // comments
    .replace(/Vector[23]i?\(\s*([^)]*?)\s*\)/g, "[$1]")                   // Vector2(a, b) -> [a, b]
    .replace(/Rect2\(\s*([^)]*?)\s*\)/g, "[$1]")
    .replace(/\bINF\b/g, "1e308")
    .replace(/\bPI\b/g, String(Math.PI))
    .replace(/,(\s*[}\]])/g, "$1");                                       // trailing commas
  // simple arithmetic left in numbers (e.g. -PI * 0.25): evaluate number-only expressions
  s = s.replace(/(-?[\d.e]+(?:\s*[*/+-]\s*-?[\d.e]+)+)/g, (m) => {
    if (!/^[\d.e\s*/+-]+$/.test(m)) return m;
    try {
      const v = Function(`"use strict";return (${m});`)() as number;
      return Number.isFinite(v) ? String(v) : m;
    } catch { return m; }
  });
  return JSON.parse(s);
}

export function spreadFeature(f: Feature, s: number): Feature {
  const out: Feature = { ...f };
  for (const [key, v] of Object.entries(f)) {
    if (FEATURE_LENGTHS.includes(key)) out[key] = Number(v) * s;
    else if (FEATURE_FREQS.includes(key)) out[key] = Number(v) / s;
    else if (key === "centre" || key === "size") out[key] = (v as number[]).map((x) => x * s);
    else if (key === "points") out[key] = (v as number[][]).map((p) => [p[0] * s, p[1] * s]);
    else if (key === "passes" || key === "gullies") out[key] = (v as number[]).map((x) => x * s);
  }
  return out;
}

/** Every course in a levels.gd file, with its features spread (pass spread 1 for as-authored). */
export function parseLevelsGd(src: string, spread = NULLSTRIKE_SPREAD): Course[] {
  const courses: Course[] = [];
  const re = /"gen"\s*:\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const open = m.index + m[0].length - 1;
    const close = matchBrace(src, open);
    if (close < 0) break;
    // the course's own name / title sit above its "gen" entry
    const before = src.slice(Math.max(0, m.index - 3000), m.index);
    const block = before.slice(before.lastIndexOf("\n\t{") + 1);
    const name = [...block.matchAll(/"name"\s*:\s*"([^"]+)"/g)].pop()?.[1] ?? `COURSE ${courses.length + 1}`;
    const title = [...block.matchAll(/"title"\s*:\s*"([^"]+)"/g)].pop()?.[1];
    const spreadM = [...block.matchAll(/"spread"\s*:\s*([\d.]+)/g)].pop();
    const s = spreadM ? Number(spreadM[1]) : spread;
    try {
      const gen = gdLiteralToJson(src.slice(open, close + 1)) as GenSettings;
      gen.features = (gen.features ?? []).map((f) => spreadFeature(f, s));
      courses.push({ name, title, gen });
    } catch (e) {
      console.warn(`levels.gd: could not read the terrain of ${name}:`, e);
    }
    re.lastIndex = close;
  }
  return courses;
}

/** Gen settings -> a GDScript literal for levels.gd. Features are divided by `spread`, so the
 *  game's course() spreads them back to exactly what the app shows. */
export function toGdLiteral(gen: GenSettings, spread = NULLSTRIKE_SPREAD): string {
  const n = (v: number) => {
    const r = Number(v.toPrecision(6));
    return Number.isInteger(r) ? r.toFixed(1) : String(r);
  };
  const vec = (p: number[]) => `Vector2(${Math.round(p[0])}, ${Math.round(p[1])})`;
  const val = (key: string, v: unknown): string => {
    if (typeof v === "number") return key === "seed" || key === "octaves" ? String(Math.trunc(v)) : n(v);
    if (typeof v === "boolean") return String(v);
    if (typeof v === "string") return JSON.stringify(v);
    if (key === "centre" || key === "size") return vec(v as number[]);
    if (key === "points") return "[" + (v as number[][]).map(vec).join(", ") + "]";
    if (Array.isArray(v)) return "[" + v.map((x) => n(Number(x))).join(", ") + "]";
    return JSON.stringify(v);
  };
  const dict = (o: Record<string, unknown>) =>
    "{" + Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => `"${k}": ${val(k, v)}`).join(", ") + "}";
  const { features = [], ...rest } = gen;
  const head = dict(rest as Record<string, unknown>).slice(0, -1);
  const feats = features.map((f) => "\t\t" + dict(spreadFeature(f, 1 / spread) as Record<string, unknown>) + ",").join("\n");
  return `"gen": ${head}${head.length > 1 ? ", " : ""}"features": [\n${feats}\n]},`;
}
