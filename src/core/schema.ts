// Editor schema for every feature type: field kinds, labels and the defaults terrain.gd uses
// when a key is missing. The UI is built from this table.

import type { Feature, FeatureType } from "./types";

export type FieldKind = "num" | "vec2" | "latlon" | "bool" | "list" | "points" | "angle";

export interface FieldDef {
  key: string;
  label: string;
  kind: FieldKind;
  def: unknown;
  /** Key may be left out (terrain.gd then does something else, e.g. auto floor). */
  optional?: boolean;
  step?: number;
  hint?: string;
}

export interface FeatureDef {
  type: FeatureType;
  label: string;
  blurb: string;
  fields: FieldDef[];
}

export const FEATURE_DEFS: FeatureDef[] = [
  {
    type: "peak", label: "Peak", blurb: "A mountain rising from the ground.",
    fields: [
      { key: "centre", label: "Centre", kind: "vec2", def: [0, 0] },
      { key: "radius", label: "Radius", kind: "num", def: 500, step: 10 },
      { key: "height", label: "Height", kind: "num", def: 300, step: 5 },
      { key: "sharp", label: "Sharpness", kind: "num", def: 1.5, step: 0.1, hint: ">1 needle, <1 dome" },
      { key: "summit", label: "Flat summit radius", kind: "num", def: 0, step: 5 },
    ],
  },
  {
    type: "crater", label: "Crater", blurb: "Raised rim, flattened bowl, optional breaches.",
    fields: [
      { key: "centre", label: "Centre", kind: "vec2", def: [0, 0] },
      { key: "radius", label: "Radius", kind: "num", def: 600, step: 10 },
      { key: "rim", label: "Rim height", kind: "num", def: 150, step: 5, hint: "negative digs a moat" },
      { key: "rim_width", label: "Rim width", kind: "num", def: 140, step: 5 },
      { key: "floor", label: "Bowl floor", kind: "num", def: 20, step: 1 },
      { key: "bowl", label: "Flatten bowl", kind: "bool", def: true },
      { key: "breaches", label: "Breaches (deg)", kind: "list", def: [], hint: "90 = south" },
      { key: "breach_width", label: "Breach width", kind: "num", def: 160, step: 5 },
    ],
  },
  {
    type: "ridge", label: "Ridge", blurb: "A long ridge with passes cut through it.",
    fields: [
      { key: "z", label: "Offset (z)", kind: "num", def: 0, step: 10 },
      { key: "angle", label: "Angle", kind: "angle", def: 0 },
      { key: "height", label: "Height", kind: "num", def: 120, step: 5 },
      { key: "width", label: "Width", kind: "num", def: 230, step: 5 },
      { key: "curve", label: "Curve", kind: "num", def: 0, step: 5 },
      { key: "curve_freq", label: "Curve frequency", kind: "num", def: 0.001, step: 0.0001 },
      { key: "passes", label: "Passes (along)", kind: "list", def: [] },
      { key: "pass_width", label: "Pass width", kind: "num", def: 140, step: 5 },
      { key: "pass_depth", label: "Pass depth", kind: "num", def: 0.9, step: 0.05, hint: "0..1" },
    ],
  },
  {
    type: "escarpment", label: "Escarpment", blurb: "A step up to higher ground to the north, with gullies.",
    fields: [
      { key: "z", label: "Edge (z)", kind: "num", def: 0, step: 10 },
      { key: "height", label: "Height", kind: "num", def: 100, step: 5 },
      { key: "width", label: "Face width", kind: "num", def: 90, step: 5 },
      { key: "curve", label: "Curve", kind: "num", def: 0, step: 5 },
      { key: "curve_freq", label: "Curve frequency", kind: "num", def: 0.0015, step: 0.0001 },
      { key: "gullies", label: "Gullies (x)", kind: "list", def: [] },
      { key: "gully_width", label: "Gully width", kind: "num", def: 120, step: 5 },
      { key: "gully_depth", label: "Gully depth", kind: "num", def: 0.75, step: 0.05, hint: "0..1" },
    ],
  },
  {
    type: "canyon", label: "Canyon", blurb: "Carved along a path, with a flat floor.",
    fields: [
      { key: "points", label: "Path", kind: "points", def: [] },
      { key: "floor", label: "Floor height", kind: "num", def: 30, step: 1 },
      { key: "width", label: "Width", kind: "num", def: 180, step: 5 },
      { key: "bank", label: "Bank", kind: "num", def: 120, step: 5 },
    ],
  },
  {
    type: "mesa", label: "Mesa", blurb: "A flat-topped table with a cliff edge.",
    fields: [
      { key: "centre", label: "Centre", kind: "vec2", def: [0, 0] },
      { key: "radius", label: "Radius", kind: "num", def: 200, step: 5 },
      { key: "top", label: "Top height", kind: "num", def: 200, step: 1 },
      { key: "edge", label: "Cliff width", kind: "num", def: 60, step: 5 },
    ],
  },
  {
    type: "basin", label: "Basin", blurb: "A flat floor: lake bed, salt pan.",
    fields: [
      { key: "centre", label: "Centre", kind: "vec2", def: [0, 0] },
      { key: "radius", label: "Radius", kind: "num", def: 400, step: 10 },
      { key: "floor", label: "Floor height", kind: "num", def: 0, step: 1 },
      { key: "edge", label: "Blend", kind: "num", def: 200, step: 5 },
    ],
  },
  {
    type: "flatten", label: "Flatten", blurb: "A level site for a town or base.",
    fields: [
      { key: "centre", label: "Centre", kind: "vec2", def: [0, 0] },
      { key: "radius", label: "Radius", kind: "num", def: 300, step: 10 },
      { key: "size", label: "Rectangle size", kind: "vec2", def: [600, 400], optional: true, hint: "replaces radius" },
      { key: "floor", label: "Floor height", kind: "num", def: 0, step: 1, optional: true, hint: "off = ground at centre" },
      { key: "lift", label: "Lift", kind: "num", def: 0, step: 1 },
      { key: "edge", label: "Blend", kind: "num", def: 250, step: 5 },
    ],
  },
  {
    type: "dunes", label: "Dunes", blurb: "Wind-driven sand waves.",
    fields: [
      { key: "angle", label: "Wind angle", kind: "angle", def: 0 },
      { key: "amp", label: "Height", kind: "num", def: 45, step: 1 },
      { key: "wavelength", label: "Wavelength", kind: "num", def: 260, step: 5 },
      { key: "warp", label: "Warp", kind: "num", def: 0.35, step: 0.05 },
    ],
  },
  {
    type: "craters", label: "Crater field", blurb: "A seeded scatter of impact craters, many small and few large.",
    fields: [
      { key: "count", label: "Count", kind: "num", def: 60, step: 10 },
      { key: "radius_min", label: "Smallest radius", kind: "num", def: 30, step: 5 },
      { key: "radius_max", label: "Largest radius", kind: "num", def: 250, step: 10 },
      { key: "depth", label: "Depth", kind: "num", def: 0.35, step: 0.05, hint: "× radius" },
      { key: "rim", label: "Rim height", kind: "num", def: 0.18, step: 0.02, hint: "× radius" },
      { key: "seed", label: "Seed", kind: "num", def: 1, step: 1 },
    ],
  },
  {
    type: "terraces", label: "Terraces", blurb: "Stepped shelves, optionally a ziggurat.",
    fields: [
      { key: "step", label: "Step height", kind: "num", def: 35, step: 1 },
      { key: "offset", label: "Offset", kind: "num", def: 7, step: 1 },
      { key: "riser", label: "Riser", kind: "num", def: 0.25, step: 0.05, hint: "0..1 of a step" },
      { key: "strength", label: "Strength", kind: "num", def: 0.85, step: 0.05 },
      { key: "centre", label: "Centre", kind: "vec2", def: [0, 0], optional: true, hint: "off = everywhere" },
      { key: "radius", label: "Radius", kind: "num", def: 500, step: 10 },
    ],
  },
];

function FEATURE_DEF_PLANE(t: FeatureType): FeatureDef { return FEATURE_DEFS.find((d) => d.type === t)!; }

export const FEATURE_DEF: Record<FeatureType, FeatureDef> =
  Object.fromEntries(FEATURE_DEFS.map((d) => [d.type, d])) as Record<FeatureType, FeatureDef>;

/** A new feature with every non-optional field at its default, centred on `at`. */
export function newFeature(type: FeatureType, at: [number, number] = [0, 0]): Feature {
  const f: Feature = { type };
  for (const fd of FEATURE_DEF[type].fields) {
    if (fd.optional) continue;
    f[fd.key] = structuredClone(fd.def);
  }
  if ("centre" in f) f.centre = [at[0], at[1]];
  if (type === "ridge" || type === "escarpment") f.z = at[1];
  if (type === "canyon") f.points = [[at[0] - 400, at[1]], [at[0], at[1] - 150], [at[0] + 400, at[1]]];
  return f;
}

/** Base noise settings and their terrain.gd defaults. */
export const NOISE_FIELDS: FieldDef[] = [
  { key: "seed", label: "Seed", kind: "num", def: 7, step: 1 },
  { key: "floor", label: "Floor", kind: "num", def: 0, step: 1, hint: "lowest base height (m)" },
  { key: "base", label: "Base height", kind: "num", def: 200, step: 5, hint: "rolling hills (m)" },
  { key: "exponent", label: "Exponent", kind: "num", def: 1.5, step: 0.05, hint: ">1 flatter lowlands" },
  { key: "freq", label: "Frequency", kind: "num", def: 0.0007, step: 0.0001 },
  { key: "octaves", label: "Octaves", kind: "num", def: 5, step: 1 },
  { key: "rough", label: "Roughness", kind: "num", def: 50, step: 1, hint: "ridged detail (m)" },
  { key: "rough_freq", label: "Rough frequency", kind: "num", def: 0.0012, step: 0.0001 },
];

// --- planets: lat / lon placement, distances in metres along the surface --------------------------

const LL: FieldDef = { key: "centre", label: "Lat / Lon", kind: "latlon", def: [0, 0] };
const PATH: FieldDef = { key: "points", label: "Path", kind: "points", def: [] };

export const PLANET_FEATURE_DEFS: FeatureDef[] = [
  { type: "craters", label: "Crater field", blurb: "A seeded scatter of impact craters over the whole planet.",
    fields: FEATURE_DEF_PLANE("craters").fields.map((f) => ({ ...f, def: ({ count: 120, radius_min: 8, radius_max: 70 } as Record<string, unknown>)[f.key] ?? f.def })) },
  { type: "crater", label: "Crater", blurb: "One large crater: raised rim, flattened bowl, optional breaches.",
    fields: [LL, { key: "radius", label: "Radius", kind: "num", def: 150, step: 5 }, { key: "rim", label: "Rim height", kind: "num", def: 25, step: 1 },
      { key: "rim_width", label: "Rim width", kind: "num", def: 40, step: 2 }, { key: "floor", label: "Bowl floor", kind: "num", def: -20, step: 1, hint: "m from the base radius" },
      { key: "bowl", label: "Flatten bowl", kind: "bool", def: true }, { key: "breaches", label: "Breaches (deg)", kind: "list", def: [], hint: "90 = south" },
      { key: "breach_width", label: "Breach width", kind: "num", def: 40, step: 2 }] },
  { type: "peak", label: "Peak", blurb: "A mountain.",
    fields: [LL, { key: "radius", label: "Radius", kind: "num", def: 180, step: 5 }, { key: "height", label: "Height", kind: "num", def: 90, step: 2 },
      { key: "sharp", label: "Sharpness", kind: "num", def: 1.5, step: 0.1, hint: ">1 needle, <1 dome" }, { key: "summit", label: "Flat summit radius", kind: "num", def: 0, step: 2 }] },
  { type: "canyon", label: "Canyon", blurb: "Carved along a path over the surface.",
    fields: [PATH, { key: "floor", label: "Floor height", kind: "num", def: -15, step: 1 }, { key: "width", label: "Width", kind: "num", def: 50, step: 2 },
      { key: "bank", label: "Bank", kind: "num", def: 35, step: 2 }] },
  { type: "ridge", label: "Ridge", blurb: "A mountain chain along a path, with passes.",
    fields: [PATH, { key: "height", label: "Height", kind: "num", def: 50, step: 2 }, { key: "width", label: "Width", kind: "num", def: 50, step: 2 },
      { key: "passes", label: "Passes (m along)", kind: "list", def: [] }, { key: "pass_width", label: "Pass width", kind: "num", def: 40, step: 2 },
      { key: "pass_depth", label: "Pass depth", kind: "num", def: 0.9, step: 0.05 }] },
  { type: "mesa", label: "Mesa", blurb: "A flat-topped table.",
    fields: [LL, { key: "radius", label: "Radius", kind: "num", def: 90, step: 5 }, { key: "top", label: "Top height", kind: "num", def: 60, step: 1 },
      { key: "edge", label: "Cliff width", kind: "num", def: 25, step: 2 }] },
  { type: "basin", label: "Basin", blurb: "A flat floor: a sea bed, a dry lake.",
    fields: [LL, { key: "radius", label: "Radius", kind: "num", def: 200, step: 5 }, { key: "floor", label: "Floor height", kind: "num", def: -10, step: 1 },
      { key: "edge", label: "Blend", kind: "num", def: 80, step: 5 }] },
  { type: "flatten", label: "Flatten", blurb: "A level site for a base or landing pad.",
    fields: [LL, { key: "radius", label: "Radius", kind: "num", def: 60, step: 5 },
      { key: "floor", label: "Floor height", kind: "num", def: 0, step: 1, optional: true, hint: "off = ground at centre" },
      { key: "lift", label: "Lift", kind: "num", def: 0, step: 1 }, { key: "edge", label: "Blend", kind: "num", def: 60, step: 5 }] },
  { type: "dunes", label: "Dunes", blurb: "Bands of dunes wrapping round the planet.",
    fields: [{ key: "angle", label: "Band tilt", kind: "angle", def: 0 }, { key: "amp", label: "Height", kind: "num", def: 6, step: 1 },
      { key: "wavelength", label: "Wavelength", kind: "num", def: 45, step: 2 }, { key: "warp", label: "Warp", kind: "num", def: 0.35, step: 0.05 }] },
  { type: "terraces", label: "Terraces", blurb: "Stepped shelves, optionally in a circle.",
    fields: [{ key: "step", label: "Step height", kind: "num", def: 12, step: 1 }, { key: "offset", label: "Offset", kind: "num", def: 3, step: 1 },
      { key: "riser", label: "Riser", kind: "num", def: 0.25, step: 0.05 }, { key: "strength", label: "Strength", kind: "num", def: 0.85, step: 0.05 },
      { ...LL, optional: true, hint: "off = everywhere" }, { key: "radius", label: "Radius", kind: "num", def: 200, step: 5 }] },
];

export const PLANET_FEATURE_DEF: Partial<Record<FeatureType, FeatureDef>> =
  Object.fromEntries(PLANET_FEATURE_DEFS.map((d) => [d.type, d]));

/** A new planet feature at lat / lon `at`. */
export function newPlanetFeature(type: FeatureType, at: [number, number] = [0, 0]): Feature {
  const def = PLANET_FEATURE_DEF[type]!;
  const f: Feature = { type };
  for (const fd of def.fields) if (!fd.optional) f[fd.key] = structuredClone(fd.def);
  if ("centre" in f) f.centre = [at[0], at[1]];
  if (type === "canyon" || type === "ridge") f.points = [[at[0], at[1] - 20], [at[0] + 8, at[1]], [at[0], at[1] + 20]];
  return f;
}

/** Noise settings that suit a planet of radius R (metres). */
export function planetNoiseFor(R: number) {
  const r = (x: number) => Number(x.toPrecision(3));
  return { floor: 0, base: r(R * 0.07), exponent: 1.4, freq: r(1.6 / R), octaves: 5, rough: r(R * 0.018), rough_freq: r(4 / R) };
}
