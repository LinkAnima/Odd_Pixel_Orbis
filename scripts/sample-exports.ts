// Writes sample exports for checking:  npx tsx scripts/sample-exports.ts <outdir>
import { writeFileSync } from "node:fs";
import { runJob, runJobAsync } from "../src/core/jobs.ts";
import { DEFAULT_TEXTURES } from "../src/core/textures.ts";
import { PLANET_PRESETS } from "../src/core/planet-presets.ts";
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

// texture maps: plane (2048) and planet atlas (1024 cells), plus GLBs with the normal map embedded
const save = (file: string, parts: (string | Uint8Array)[]) => writeFileSync(file, Buffer.concat(parts.map((p) => Buffer.from(p as any))));
const pp = PLANET_PRESETS[0];
const pg = runJob({ kind: "generate", id: 3, gen: pp.gen, size: 0, res: pp.res, planetRadius: pp.radius });
if (pg.kind !== "generate") throw new Error("planet gen failed");
const texCases = [
  ["volcano", g.hf, { ...DEFAULT_MESH, maxError: 3 }, 2048],
  ["planet", pg.hf, { ...DEFAULT_MESH, maxError: 0.5 }, 1024],
] as const;
for (const [name, hf, mesh, size] of texCases) {
  const settings = { name, format: "glb" as const, units: "m" as const, shading: "faceted" as const, barycentric: false,
    textures: { ...DEFAULT_TEXTURES, size, normalDX: true, embedNormal: true } };
  let t0 = performance.now();
  const z = await runJobAsync({ kind: "textures", id: 4, hf, mesh, settings, key: name });
  if (z.kind !== "export") throw new Error("textures failed");
  save(`${out}/${z.filename}`, z.parts);
  console.log(`${out}/${z.filename}`, z.pieces, "maps", (performance.now() - t0).toFixed(0), "ms");
  t0 = performance.now();
  const r = await runJobAsync({ kind: "export", id: 5, hf, mesh, settings, key: name });
  if (r.kind !== "export") throw new Error("glb failed");
  save(`${out}/${name}_normalmapped.glb`, r.parts);
  console.log(`${out}/${name}_normalmapped.glb`, r.triangles, "tris", (performance.now() - t0).toFixed(0), "ms");
}