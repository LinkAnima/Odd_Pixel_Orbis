// Shared data types. Generation settings use the same keys as NULLSTRIKE's terrain.gd "gen"
// dictionaries, so courses move between the game and the app unchanged.
// Coordinates: metres, x east, z south (north is -z), y up. Points are [x, z].

export type Vec2 = [number, number];

export type FeatureType =
  | "flatten" | "ridge" | "escarpment" | "crater" | "mesa"
  | "canyon" | "peak" | "basin" | "dunes" | "terraces" | "craters";

/** One feature: "type" plus that type's keys (see FEATURE_SCHEMAS). */
export interface Feature {
  type: FeatureType;
  [key: string]: unknown;
}

export interface GenSettings {
  name?: string;
  seed?: number;
  floor?: number;
  base?: number;
  exponent?: number;
  freq?: number;
  rough?: number;
  rough_freq?: number;
  octaves?: number;
  features?: Feature[];
}

export interface PlaneSettings {
  size: number;  // metres across
  res: number;   // cells per side
}

export interface ExportSettings {
  name: string;
  format: "glb" | "obj";
  units: "m" | "cm";
  shading: "faceted" | "smooth";
  barycentric: boolean;
  textures?: TextureSettings;   // missing in older projects: DEFAULT_TEXTURES
}

export interface TextureSettings {
  size: number;            // plane: image side (px); planet: one face cell (the atlas is 3 x 2 cells)
  normalGL: boolean;       // OpenGL (Y+): Godot, glTF, Blender, Maya
  normalDX: boolean;       // DirectX (Y-)
  normal16: boolean;       // 16-bit PNG normal maps
  strength: number;        // normal map strength
  height: boolean;         // 32-bit EXR, metres
  masks: boolean;          // RGBA: slope, curvature, height, AO
  aoRadius: number;        // metres, 0 = auto
  cavity: boolean;
  cavityRadius: number;    // metres, 0 = auto
  flow: boolean;
  embedNormal: boolean;    // GLB: material with the normal map
}

import type { MeshSettings } from "./lowpoly";

export interface Project {
  app: "orbis" | "terrain-engine" | "odd-pixel-terrain-engine";   // the last two: projects saved under earlier names
  version: 1;
  mode: "plane" | "planet";
  plane: PlaneSettings;
  gen: GenSettings;
  planet: { radius: number; res: number };
  planetGen: GenSettings;
  export: ExportSettings;
  mesh: MeshSettings;
}

export interface Heightfield {
  heights: Float32Array;  // (res+1)^2, row j = z, column i = x
  res: number;
  size: number;
  min: number;
  max: number;
  ms: number;
}
