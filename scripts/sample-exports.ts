// Writes sample exports for checking:  npx tsx scripts/sample-exports.ts <outdir>
import { writeFileSync } from "node:fs";
import { runJob } from "../src/core/jobs.ts";
import { DEFAULT_MESH } from "../src/core/lowpoly.ts";
import presets from "../src/core/presets.json" with { type: "json" };
const out = process.argv[2] ?? ".";
const g = runJob({ kind: "generate", id: 1, gen: presets.find((p: any) => p.name === "VOLCANO")!.gen as any, size: 11000, res: 512 });
if (g.kind !== "generate") throw new Error("gen failed");
const cases = [
  ["glb", "faceted", "skirt", true, 4, 3],
  ["glb", "smooth", "base", false, 2, 1],
  ["obj", "smooth", "base", false, 1, 1],
  ["obj", "faceted", "skirt", false, 2, 2],
] as const;
for (const [format, shading, edges, bary, chunks, lods] of cases) {
  const t0 = performance.now();
  const r = runJob({ kind: "export", id: 2, hf: g.hf, key: "volcano",
    mesh: { ...DEFAULT_MESH, maxError: 3, chunks, lodCount: lods, edgeStep: 8, edges, edgeDepth: 20, collisionError: 10 },
    settings: { name: "volcano", format, units: "m", shading, barycentric: bary } });
  if (r.kind !== "export") throw new Error("export failed");
  const file = `${out}/volcano_${shading}_${edges}_${chunks}x${lods}.${format}`;
  writeFileSync(file, Buffer.concat(r.parts.map((p) => Buffer.from(p as any))));
  console.log(file, r.triangles, "tris", r.pieces, "pieces", (performance.now() - t0).toFixed(0), "ms");
}
