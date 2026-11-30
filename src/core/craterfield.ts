// "craters" feature: a seeded scatter of bowl craters with raised rims, sized like real impact
// fields (many small, few large). Heights are relative to the ground they land on. Works on a
// plane (positions inside the map) and on a sphere (positions on the surface). A 3D spatial hash
// keeps it fast with hundreds of craters.

import type { Feature } from "./types";

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(Math.max((x - a) / (b - a), 0), 1);
  return t * t * (3 - 2 * t);
};

interface Crater { x: number; y: number; z: number; r: number }

export class CraterField {
  private craters: Crater[] = [];
  private cells = new Map<string, number[]>();
  private cell: number;
  private rim: number;
  private depth: number;

  /** sphereRadius > 0: scatter over a sphere; else over a square `extent` m across (y = 0). */
  constructor(f: Feature, extent: number, sphereRadius = 0) {
    const n = Math.max(0, Math.min(5000, Math.trunc(Number(f.count ?? 40))));
    const rmin = Math.max(0.01, Number(f.radius_min ?? 20));
    const rmax = Math.max(rmin, Number(f.radius_max ?? 150));
    this.rim = Number(f.rim ?? 0.18);
    this.depth = Number(f.depth ?? 0.35);
    const rnd = mulberry32(Math.trunc(Number(f.seed ?? 1)) * 2654435761);
    for (let k = 0; k < n; k++) {
      const r = rmin * Math.pow(rmax / rmin, Math.pow(rnd(), 2.2));   // skewed small
      if (sphereRadius > 0) {
        const zc = rnd() * 2 - 1, ph = rnd() * Math.PI * 2, s = Math.sqrt(1 - zc * zc);
        this.craters.push({ x: s * Math.cos(ph) * sphereRadius, y: zc * sphereRadius, z: s * Math.sin(ph) * sphereRadius, r });
      } else {
        this.craters.push({ x: (rnd() - 0.5) * extent, y: 0, z: (rnd() - 0.5) * extent, r });
      }
    }
    this.cell = Math.max(rmax * 1.5, 1e-3);
    this.craters.forEach((c, i) => {
      const reach = c.r * 1.5;
      for (let cx = Math.floor((c.x - reach) / this.cell); cx <= Math.floor((c.x + reach) / this.cell); cx++)
        for (let cy = Math.floor((c.y - reach) / this.cell); cy <= Math.floor((c.y + reach) / this.cell); cy++)
          for (let cz = Math.floor((c.z - reach) / this.cell); cz <= Math.floor((c.z + reach) / this.cell); cz++) {
            const key = `${cx},${cy},${cz}`;
            const arr = this.cells.get(key);
            if (arr) arr.push(i); else this.cells.set(key, [i]);
          }
    });
  }

  /** Height change at a point (plane: x, 0, z; sphere: the point on the base sphere). */
  offset(x: number, y: number, z: number): number {
    const list = this.cells.get(`${Math.floor(x / this.cell)},${Math.floor(y / this.cell)},${Math.floor(z / this.cell)}`);
    if (!list) return 0;
    let dh = 0;
    for (const i of list) {
      const c = this.craters[i];
      const d = Math.hypot(x - c.x, y - c.y, z - c.z);
      if (d >= c.r * 1.5) continue;
      const bowl = this.depth * c.r * smooth(c.r, c.r * 0.3, d);       // flat floor inside 0.3 r
      const rim = this.rim * c.r * Math.exp(-Math.pow((d - c.r) / (0.22 * c.r), 2));
      dh += rim - bowl;
    }
    return dh;
  }

  get list(): readonly Crater[] { return this.craters; }
}
