import { describe, expect, it } from "vitest";
import { generateHeightfield, groundAt, HeightFunction } from "../src/core/heightfield";
import { finalizePiece } from "../src/core/mesh";
import { buildPieces, DEFAULT_MESH, gridPiece, type MeshSettings, type Piece } from "../src/core/lowpoly";
import { rtinErrors, rtinTriangles } from "../src/core/rtin";
import { runJob } from "../src/core/jobs";
import { writeGlb } from "../src/export/glb";
import { writeObj } from "../src/export/obj";
import { gdLiteralToJson } from "../src/core/levels-gd";
import presets from "../src/core/presets.json";

describe("height function", () => {
  it("is deterministic per seed and differs between seeds", () => {
    const a = new HeightFunction({ seed: 7 }).height(123, -456);
    expect(new HeightFunction({ seed: 7 }).height(123, -456)).toBe(a);
    expect(new HeightFunction({ seed: 8 }).height(123, -456)).not.toBe(a);
  });
  it("keeps base noise inside floor .. floor + base + rough", () => {
    const hf = generateHeightfield({ seed: 3, floor: 10, base: 200, rough: 50 }, 4000, 64);
    expect(hf.min).toBeGreaterThanOrEqual(10);
    expect(hf.max).toBeLessThanOrEqual(260.001);
  });
  it("applies features: basin floor, mesa top, peak height", () => {
    const g = { seed: 1, base: 100, rough: 20, features: [
      { type: "basin" as const, centre: [0, 0], radius: 300, floor: -40 },
      { type: "mesa" as const, centre: [2000, 0], radius: 200, top: 400 },
      { type: "peak" as const, centre: [-2000, 0], radius: 600, height: 500 },
    ] };
    const f = new HeightFunction(g);
    expect(f.height(0, 0)).toBeCloseTo(-40, 5);
    expect(f.height(2000, 0)).toBeCloseTo(400, 5);
    expect(f.height(-2000, 0) - f.noiseHeight(-2000, 0)).toBeCloseTo(500, 3);
  });
  it("flatten without a floor levels to the ground at its centre", () => {
    const f = new HeightFunction({ seed: 5, features: [{ type: "flatten", centre: [100, 100], radius: 200 }] });
    const c = f.noiseHeight(100, 100);
    expect(f.height(150, 80)).toBeCloseTo(c, 5);
  });
  it("groundAt matches grid points", () => {
    const hf = generateHeightfield({ seed: 2 }, 1000, 32);
    expect(groundAt(hf, -500, -500)).toBeCloseTo(hf.heights[0], 4);
    const cell = 1000 / 32;
    expect(groundAt(hf, -500 + 5 * cell, -500 + 7 * cell)).toBeCloseTo(hf.heights[7 * 33 + 5], 3);
  });
});

describe("levels.gd import", () => {
  it("converts GDScript literals", () => {
    expect(gdLiteralToJson('{"a": Vector2(1, -2), "b": [3.0, 4.0,], "c": true,}')).toEqual({ a: [1, -2], b: [3, 4], c: true });
  });
  it("read every NULLSTRIKE course", () => {
    expect(presets.length).toBe(30);
    expect(presets[0].name).toBe("RIDGE");
    // ridge passes are spread by 1.6667
    expect((presets[0].gen.features as { passes: number[] }[])[0].passes[0]).toBeCloseTo(-900 * 1.6667, 2);
  });
});

describe("mesh + export", () => {
  const hf = generateHeightfield({ seed: 9 }, 1000, 16);
  it("grid piece faces point up", () => {
    const m = finalizePiece(gridPiece(hf, "t"), { shading: "faceted", barycentric: true, scale: 1 });
    expect(m.triangles).toBe(16 * 16 * 2);
    for (let i = 1; i < m.normals.length; i += 3) expect(m.normals[i]).toBeGreaterThan(0);
  });
  it("writes a valid GLB header and JSON", () => {
    const m = finalizePiece(gridPiece(hf, "t"), { shading: "smooth", barycentric: false, scale: 100 });
    const glb = writeGlb([{ name: "t", mesh: m }], "t", "test");
    const dv = new DataView(glb.buffer);
    expect(dv.getUint32(0, true)).toBe(0x46546c67);
    expect(dv.getUint32(8, true)).toBe(glb.byteLength);
    const jl = dv.getUint32(12, true);
    const json = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jl)));
    expect(json.accessors[0].max[0]).toBeCloseTo(50000, 1);   // 500 m in cm
    expect(json.meshes[0].primitives[0].indices).toBeDefined();
  });
  it("writes OBJ with the right counts", () => {
    const txt = writeObj([gridPiece(hf, "t")], "faceted", 1, "test").join("");
    expect(txt.match(/^v /gm)!.length).toBe(17 * 17);
    expect(txt.match(/^f /gm)!.length).toBe(512);
  });
});

// --- low-poly ----------------------------------------------------------------------------------
const edgeKey = (p: Float32Array, a: number, b: number) => {
  const k = (v: number) => `${Math.round(p[v * 3] * 1000)},${Math.round(p[v * 3 + 2] * 1000)}`;
  const [x, y] = [k(a), k(b)];
  return x < y ? `${x}|${y}` : `${y}|${x}`;
};
/** Edges of the given faces (merged across pieces by x/z position) and how often each is used. */
function edgeUse(pieces: Piece[], terrainOnly = true) {
  const use = new Map<string, number>();
  for (const p of pieces) {
    const nf = terrainOnly ? p.terrainFaces : p.faces.length / 3;
    for (let t = 0; t < nf; t++) {
      for (let q = 0; q < 3; q++) {
        const k = edgeKey(p.positions, p.faces[t * 3 + q], p.faces[t * 3 + (q + 1) % 3]);
        use.set(k, (use.get(k) ?? 0) + 1);
      }
    }
  }
  return use;
}
const onBorder = (k: string, half: number) => k.split("|").every((v) => {
  const [x, z] = v.split(",").map((n) => Number(n) / 1000);
  return Math.abs(Math.abs(x) - half) < 1e-3 || Math.abs(Math.abs(z) - half) < 1e-3;
}) && (() => {
  const [[ax, az], [bx, bz]] = k.split("|").map((v) => v.split(",").map((n) => Number(n) / 1000));
  return (Math.abs(ax - bx) < 1e-3 && Math.abs(Math.abs(ax) - half) < 1e-3) || (Math.abs(az - bz) < 1e-3 && Math.abs(Math.abs(az) - half) < 1e-3);
})();

describe("low-poly (RTIN)", () => {
  const hf = generateHeightfield({ seed: 4, base: 300, rough: 80, features: [{ type: "peak", centre: [100, -50], radius: 300, height: 200 }] }, 2000, 64);
  const base: MeshSettings = { ...DEFAULT_MESH };

  it("keeps every grid height within the max error", () => {
    for (const maxError of [0.5, 3, 20]) {
      const tris = rtinTriangles(rtinErrors(hf.heights, 65, 1, 0), 65, maxError);
      const H = hf.heights, G = 65;
      let worst = 0;
      for (let t = 0; t < tris.length; t += 3) {
        const v = [tris[t], tris[t + 1], tris[t + 2]].map((k) => [k % G, Math.floor(k / G), H[k]]);
        const xs = v.map((p) => p[0]), ys = v.map((p) => p[1]);
        for (let y = Math.min(...ys); y <= Math.max(...ys); y++) {
          for (let x = Math.min(...xs); x <= Math.max(...xs); x++) {
            const d = (v[1][1] - v[2][1]) * (v[0][0] - v[2][0]) + (v[2][0] - v[1][0]) * (v[0][1] - v[2][1]);
            const w0 = ((v[1][1] - v[2][1]) * (x - v[2][0]) + (v[2][0] - v[1][0]) * (y - v[2][1])) / d;
            const w1 = ((v[2][1] - v[0][1]) * (x - v[2][0]) + (v[0][0] - v[2][0]) * (y - v[2][1])) / d;
            const w2 = 1 - w0 - w1;
            if (w0 < -1e-9 || w1 < -1e-9 || w2 < -1e-9) continue;
            worst = Math.max(worst, Math.abs(w0 * v[0][2] + w1 * v[1][2] + w2 * v[2][2] - H[y * G + x]));
          }
        }
      }
      expect(worst).toBeLessThanOrEqual(maxError + 1e-4);
    }
  });

  it("is crack-free: every inner edge is shared by exactly two triangles", () => {
    const set = buildPieces(hf, { ...base, maxError: 4 }, "t", "a");
    for (const [k, n] of edgeUse(set.pieces)) expect(n === 2 || (n === 1 && onBorder(k, 1000))).toBe(true);
  });

  it("chunks stay crack-free and inside their squares", () => {
    const set = buildPieces(hf, { ...base, maxError: 4, chunks: 4 }, "t", "b");
    expect(set.pieces.length).toBe(16);
    for (const [k, n] of edgeUse(set.pieces)) expect(n === 2 || (n === 1 && onBorder(k, 1000))).toBe(true);
  });

  it("locked edges: every LOD has the same vertices on chunk borders", () => {
    const set = buildPieces(hf, { ...base, maxError: 1, chunks: 4, lodCount: 3, lodFactor: 4, edgeStep: 4 }, "t", "c");
    const borderVerts = (lod: number) => {
      const s = new Set<string>();
      for (const p of set.pieces.filter((q) => q.lod === lod)) {
        for (let v = 0; v < p.positions.length / 3; v++) {
          const gx = (p.positions[v * 3] + 1000) / (2000 / 64), gz = (p.positions[v * 3 + 2] + 1000) / (2000 / 64);
          if (Math.abs(gx % 16) < 1e-6 || Math.abs(gz % 16) < 1e-6) s.add(`${Math.round(gx)},${Math.round(gz)}`);
        }
      }
      return [...s].sort().join(";");
    };
    expect(set.lodTriangles[2]).toBeLessThan(set.lodTriangles[0]);
    expect(borderVerts(1)).toBe(borderVerts(0));
    expect(borderVerts(2)).toBe(borderVerts(0));
  });

  it("hits a triangle target", () => {
    const set = buildPieces(hf, { ...base, detail: "count", targetTris: 1500 }, "t", "d");
    expect(set.lodTriangles[0]).toBeLessThanOrEqual(1500);
    expect(set.lodTriangles[0]).toBeGreaterThan(1000);
  });

  it("solid base is watertight, faces point outwards", () => {
    for (const chunks of [1, 2]) {
      const set = buildPieces(hf, { ...base, maxError: 4, chunks, edges: "base", edgeDepth: 15 }, "t", "e" + chunks);
      if (chunks === 1) {
        const p = set.pieces[0];
        const use = new Map<string, number>();
        const key3 = (v: number) => `${Math.round(p.positions[v * 3] * 1000)},${Math.round(p.positions[v * 3 + 1] * 1000)},${Math.round(p.positions[v * 3 + 2] * 1000)}`;
        for (let t = 0; t < p.faces.length / 3; t++) for (let q = 0; q < 3; q++) {
          const [a, b] = [key3(p.faces[t * 3 + q]), key3(p.faces[t * 3 + (q + 1) % 3])];
          const k = a < b ? a + "|" + b : b + "|" + a;
          use.set(k, (use.get(k) ?? 0) + 1);
        }
        for (const n of use.values()) expect(n).toBe(2);
        // signed volume > 0 means outward-facing triangles
        let vol = 0;
        const P = p.positions;
        for (let t = 0; t < p.faces.length; t += 3) {
          const [a, b, c] = [p.faces[t], p.faces[t + 1], p.faces[t + 2]].map((v) => [P[v * 3], P[v * 3 + 1], P[v * 3 + 2]]);
          vol += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
        }
        expect(vol).toBeGreaterThan(0);
        const fl = finalizePiece(p, { shading: "faceted", barycentric: false, scale: 1 });
        let minY = Infinity;
        for (let i = 1; i < fl.positions.length; i += 3) minY = Math.min(minY, fl.positions[i]);
        expect(minY).toBeCloseTo(hf.min - 15, 3);
      }
      expect(set.pieces.length).toBe(chunks * chunks);
    }
  });

  it("collision mesh is coarser and named _colonly", () => {
    const set = buildPieces(hf, { ...base, maxError: 1, collisionError: 8 }, "t", "f");
    const col = set.pieces.find((p) => p.kind === "collision")!;
    expect(col.name).toBe("t_colonly");
    expect(set.collisionTriangles).toBeLessThan(set.lodTriangles[0]);
  });

  it("exports chunks, LODs and collision as separate GLB nodes", () => {
    const r = runJob({ kind: "export", id: 1, hf, key: "g", mesh: { ...base, maxError: 2, chunks: 2, lodCount: 2, edgeStep: 4, edges: "skirt", collisionError: 6 },
      settings: { name: "alps", format: "glb", units: "m", shading: "smooth", barycentric: false } });
    if (r.kind !== "export") throw new Error("export failed");
    const glb = r.parts[0] as Uint8Array;
    const dv = new DataView(glb.buffer, glb.byteOffset);
    const json = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + dv.getUint32(12, true))));
    const names = json.nodes.map((n: { name: string }) => n.name);
    expect(names).toContain("alps_LOD0");
    expect(names).toContain("alps_c1_1_LOD1");
    expect(names).toContain("alps_colonly");
    expect(json.meshes.length).toBe(2 * 4 + 1);
  });
});

describe("levels.gd round trip", () => {
  it("toGdLiteral reads back to the same terrain", async () => {
    const { toGdLiteral, parseLevelsGd } = await import("../src/core/levels-gd");
    const src = presets.find((c) => c.name === "CANYON")!.gen;
    const gd = toGdLiteral(src as never);
    const back = parseLevelsGd(`\n\t{\n\t\t"name": "X",\n\t\t${gd}\n\t},`)[0].gen;
    const a = generateHeightfield(src as never, 11000, 32);
    const b = generateHeightfield(back, 11000, 32);
    let maxDiff = 0;
    for (let i = 0; i < a.heights.length; i++) maxDiff = Math.max(maxDiff, Math.abs(a.heights[i] - b.heights[i]));
    expect(maxDiff).toBeLessThan(1.5);   // points are rounded to whole metres in levels.gd
  });
});
