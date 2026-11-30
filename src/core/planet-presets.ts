// Starter planets. Radius in metres; heights in metres above the base radius.

import type { GenSettings } from "./types";
import { planetNoiseFor } from "./schema";

export interface PlanetPreset { name: string; blurb: string; radius: number; res: number; gen: GenSettings }

export const PLANET_PRESETS: PlanetPreset[] = [
  {
    name: "Cratered moon", blurb: "Grey rock, heavy cratering, two big impact basins.", radius: 600, res: 128,
    gen: { name: "moon", seed: 11, ...planetNoiseFor(600), features: [
      { type: "craters", count: 160, radius_min: 6, radius_max: 80, depth: 0.35, rim: 0.18, seed: 3 },
      { type: "crater", centre: [25, -20], radius: 170, rim: 26, rim_width: 45, floor: -22, bowl: true, breaches: [], breach_width: 40 },
      { type: "crater", centre: [-38, 115], radius: 120, rim: 18, rim_width: 35, floor: -15, bowl: true, breaches: [200], breach_width: 40 },
    ] },
  },
  {
    name: "Canyon rock", blurb: "A ridge chain cut by a long winding canyon.", radius: 420, res: 128,
    gen: { name: "canyon_rock", seed: 23, ...planetNoiseFor(420), base: 36, rough: 12, features: [
      { type: "ridge", points: [[30, -80], [45, -10], [35, 60], [50, 130]], height: 45, width: 40, passes: [260], pass_width: 40, pass_depth: 0.9 },
      { type: "canyon", points: [[-10, -150], [-5, -90], [-20, -30], [0, 30], [-12, 90], [5, 150]], floor: -18, width: 38, bank: 30 },
      { type: "craters", count: 40, radius_min: 6, radius_max: 45, depth: 0.3, rim: 0.15, seed: 8 },
    ] },
  },
  {
    name: "Mesa planetoid", blurb: "Stepped plateaus and sand seas.", radius: 800, res: 128,
    gen: { name: "mesa_planetoid", seed: 31, ...planetNoiseFor(800), features: [
      { type: "mesa", centre: [15, 20], radius: 130, top: 75, edge: 25 },
      { type: "mesa", centre: [-10, 70], radius: 90, top: 62, edge: 20 },
      { type: "mesa", centre: [40, -60], radius: 110, top: 70, edge: 22 },
      { type: "dunes", angle: 0.4, amp: 6, wavelength: 45, warp: 0.35 },
      { type: "terraces", step: 12, offset: 3, riser: 0.25, strength: 0.7 },
    ] },
  },
  {
    name: "Asteroid", blurb: "Small, lumpy and battered.", radius: 150, res: 64,
    gen: { name: "asteroid", seed: 7, floor: 0, base: 40, exponent: 1.2, freq: 0.006, octaves: 4, rough: 9, rough_freq: 0.02, features: [
      { type: "craters", count: 70, radius_min: 3, radius_max: 30, depth: 0.4, rim: 0.12, seed: 5 },
    ] },
  },
];
