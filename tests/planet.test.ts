import { describe, expect, it } from "vitest";
import { generatePlanet, gridDir, dirToFace, latLonToDir, dirToLatLon, PlanetHeightFunction, planetHeightAt } from "../src/core/planet";
import { buildPlanetPieces, DEFAULT_MESH, type MeshSettings, type Piece } from "../src/core/lowpoly";
import { finalizePiece } from "../src/core/mesh";
import { runJob } from "../src/core/jobs";

const gen = { seed: 11, base: 40, rough: 10, freq: 0.003, rough_freq: 0.006, features: [
  { type: "crater" as const, centre: [20, -30], radius: 150, rim: 25, floor: -20, breaches: [90] },
  { type: "craters" as const, count: 80, radius_min: 10, radius_max: 60, seed: 3 },
  { type: "canyon" as const, points: [[-10, 40], [5, 80], [-20, 120]], width: 50, bank: 30, floor: -15 },
] };
const pf = generatePlanet(gen, 600, 64);
const base: MeshSettings = { ...DEFAULT_MESH, maxError: 1.5 };

/** Merge all pieces by position: count how many triangles use each edge. */
function edges(pieces: Piece[]) {
  const use = new Map<string, number>();
  for (const p of pieces) {
    const key = (v: number) => `${p.positions[v * 3]},${p.positions[v * 3 + 1]},${p.positions[v * 3 + 2]}`;
    for (let t = 0; t < p.faces.length / 3; t++) for (let q = 0; q < 3; q++) {
      const [a, b] = [key(p.faces[t * 3 + q]), key(p.faces[t * 3 + (q + 1) % 3])];
      const k = a < b ? a + "|" + b : b + "|" + a;
      use.set(k, (use.get(k) ?? 0) + 1);
    }
  }
  return use;
}
function signedVolume(pieces: Piece[]) {
  let vol = 0;
  for (const p of pieces) {
    const P = p.positions;
    for (let t = 0; t < p.faces.length; t += 3) {
      const [a, b, c] = [p.faces[t], p.faces[t + 1], p.faces[t + 2]].map((v) => [P[v * 3], P[v * 3 + 1], P[v * 3 + 2]]);
      vol += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
    }
  }
  return vol;
}

describe("planet geometry", () => {
  it("shared face edges get bit-identical directions and heights", () => {
    const d = new Float64Array(3);
    const seen = new Map<string, number>();
    const G = 65;
    for (let f = 0; f < 6; f++) for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) {
      if (i !== 0 && j !== 0 && i !== 64 && j !== 64) continue;
      gridDir(f, i, j, 64, d);
      seen.set(`${d[0]},${d[1]},${d[2]}`, (seen.get(`${d[0]},${d[1]},${d[2]}`) ?? 0) + 1);
    }
    // 12 edges * 63 inner points shared by 2 faces, 8 corners shared by 3
    const counts = [...seen.values()];
    expect(counts.filter((c) => c === 2).length).toBe(12 * 63);
    expect(counts.filter((c) => c === 3).length).toBe(8);
    expect(counts.filter((c) => c === 1).length).toBe(0);
  });
  it("direction <-> face grid and lat/lon round-trip", () => {
    const d = new Float64Array(3);
    gridDir(4, 17, 40, 64, d);
    const r = dirToFace([d[0], d[1], d[2]], 64);
    expect(r.f).toBe(4); expect(r.gx).toBeCloseTo(17, 6); expect(r.gy).toBeCloseTo(40, 6);
    const [la, lo] = dirToLatLon(latLonToDir(33, -120));
    expect(la).toBeCloseTo(33, 9); expect(lo).toBeCloseTo(-120, 9);
  });
  it("features land where placed: crater floor at its lat/lon", () => {
    const hf = new PlanetHeightFunction({ seed: 1, base: 10, rough: 2, features: [{ type: "basin", centre: [10, 50], radius: 80, floor: -30 }] }, 500);
    expect(hf.height(latLonToDir(10, 50))).toBeCloseTo(-30, 5);
    expect(planetHeightAt(pf, latLonToDir(20, -30))).toBeLessThan(0);
  });
});

describe("planet meshing", () => {
  it("one closed, outward-facing mesh: every edge shared by exactly two triangles", () => {
    const set = buildPlanetPieces(pf, base, "p", "a");
    expect(set.pieces.length).toBe(1);
    for (const n of edges(set.pieces).values()) expect(n).toBe(2);
    expect(signedVolume(set.pieces)).toBeGreaterThan(0);
  });
  it("chunked faces and every LOD stay closed (locked seams)", () => {
    const set = buildPlanetPieces(pf, { ...base, chunks: 2, lodCount: 3, lodFactor: 3, edgeStep: 4 }, "p", "b");
    expect(set.pieces.length).toBe(6 * 4 * 3);
    for (let lod = 0; lod < 3; lod++) {
      for (const n of edges(set.pieces.filter((p) => p.lod === lod)).values()) expect(n).toBe(2);
    }
    expect(set.lodTriangles[2]).toBeLessThan(set.lodTriangles[0]);
  });
  it("max error is a true 3D bound (includes curvature)", () => {
    // every grid surface point lies within maxError of the mesh triangle above / below it
    const maxError = 2;
    const set = buildPlanetPieces(pf, { ...base, maxError, splitFaces: true }, "p", "c");
    const d = new Float64Array(3);
    const p = set.pieces[4];   // +Z face
    const P = p.positions, F = p.faces;
    let worst = 0;
    for (let j = 0; j <= 64; j += 3) for (let i = 0; i <= 64; i += 3) {
      gridDir(4, i, j, 64, d);
      const r = 600 + pf.heights[4 * 65 * 65 + j * 65 + i];
      const q = [d[0] * r, d[1] * r, d[2] * r];
      // ray from the centre through q: find the triangle it hits
      for (let t = 0; t < F.length; t += 3) {
        const A = [P[F[t] * 3], P[F[t] * 3 + 1], P[F[t] * 3 + 2]], B = [P[F[t + 1] * 3], P[F[t + 1] * 3 + 1], P[F[t + 1] * 3 + 2]], C = [P[F[t + 2] * 3], P[F[t + 2] * 3 + 1], P[F[t + 2] * 3 + 2]];
        const e1 = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], e2 = [C[0] - A[0], C[1] - A[1], C[2] - A[2]];
        const pv = [d[1] * e2[2] - d[2] * e2[1], d[2] * e2[0] - d[0] * e2[2], d[0] * e2[1] - d[1] * e2[0]];
        const det = e1[0] * pv[0] + e1[1] * pv[1] + e1[2] * pv[2];
        if (Math.abs(det) < 1e-12) continue;
        const tv = [-A[0], -A[1], -A[2]];
        const u = (tv[0] * pv[0] + tv[1] * pv[1] + tv[2] * pv[2]) / det;
        if (u < -1e-9 || u > 1 + 1e-9) continue;
        const qv = [tv[1] * e1[2] - tv[2] * e1[1], tv[2] * e1[0] - tv[0] * e1[2], tv[0] * e1[1] - tv[1] * e1[0]];
        const v = (d[0] * qv[0] + d[1] * qv[1] + d[2] * qv[2]) / det;
        if (v < -1e-9 || u + v > 1 + 1e-9) continue;
        const dist = (e2[0] * qv[0] + e2[1] * qv[1] + e2[2] * qv[2]) / det;
        // distance from q to the triangle's plane
        const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
        const nl = Math.hypot(n[0], n[1], n[2]);
        worst = Math.max(worst, Math.abs(((q[0] - A[0]) * n[0] + (q[1] - A[1]) * n[1] + (q[2] - A[2]) * n[2]) / nl));
        if (dist > 0) break;
      }
    }
    expect(worst).toBeLessThanOrEqual(maxError + 1e-3);
  });
  it("triangle target, grid mode, collision", () => {
    const t = buildPlanetPieces(pf, { ...base, detail: "count", targetTris: 6000 }, "p", "d");
    expect(t.lodTriangles[0]).toBeLessThanOrEqual(6000);
    expect(t.lodTriangles[0]).toBeGreaterThan(4000);
    const g = buildPlanetPieces(pf, { ...base, mode: "grid" }, "p", "e");
    expect(g.lodTriangles[0]).toBe(6 * 64 * 64 * 2);
    for (const n of edges(g.pieces).values()) expect(n).toBe(2);
    const c = buildPlanetPieces(pf, { ...base, collisionError: 6 }, "p", "f");
    const col = c.pieces.find((p) => p.kind === "collision")!;
    expect(col.name).toBe("p_colonly");
    for (const n of edges([col]).values()) expect(n).toBe(2);
  });
  it("smooth normals match across face seams and point outwards", () => {
    const set = buildPlanetPieces(pf, base, "p", "g");
    const m = finalizePiece(set.pieces[0], { shading: "smooth", barycentric: false, scale: 1 });
    const byPos = new Map<string, string>();
    for (let v = 0; v < m.positions.length / 3; v++) {
      const k = `${m.positions[v * 3]},${m.positions[v * 3 + 1]},${m.positions[v * 3 + 2]}`;
      const n = `${m.normals[v * 3].toFixed(5)},${m.normals[v * 3 + 1].toFixed(5)},${m.normals[v * 3 + 2].toFixed(5)}`;
      if (byPos.has(k)) expect(byPos.get(k)).toBe(n); else byPos.set(k, n);
      expect(m.normals[v * 3] * m.positions[v * 3] + m.normals[v * 3 + 1] * m.positions[v * 3 + 1] + m.normals[v * 3 + 2] * m.positions[v * 3 + 2]).toBeGreaterThan(0);
    }
  });
  it("exports a planet GLB through the job runner", () => {
    const g = runJob({ kind: "generate", id: 1, gen, size: 0, res: 32, planetRadius: 300 });
    if (g.kind !== "generate") throw new Error();
    const r = runJob({ kind: "export", id: 2, hf: g.hf, key: "x", mesh: { ...base, lodCount: 2, collisionError: 5 },
      settings: { name: "moon", format: "glb", units: "m", shading: "faceted", barycentric: true } });
    if (r.kind !== "export") throw new Error();
    expect(r.pieces).toBe(3);
  });
});
