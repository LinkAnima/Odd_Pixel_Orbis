// Work that can run in a worker or on the main thread: generation, meshing and export.

import { generateHeightfield } from "./heightfield";
import { buildPieces, buildPlanetPieces, gridPiece, type MeshSettings, type Piece, type PieceSet } from "./lowpoly";
import { finalizePiece } from "./mesh";
import type { ExportSettings, GenSettings, Heightfield } from "./types";
import { generatePlanet, type PlanetField } from "./planet";

export type Field = Heightfield | PlanetField;
export const isPlanet = (f: Field): f is PlanetField => (f as PlanetField).kind === "planet";
import { writeGlb } from "../export/glb";
import { writeObj } from "../export/obj";
import { zipFiles } from "../export/zip";
import { bakeTextures, DEFAULT_TEXTURES } from "./textures";

export const GENERATOR = "Orbis 0.3 (Odd Pixel)";

export type Job =
  | { kind: "generate"; id: number; gen: GenSettings; size: number; res: number; planetRadius?: number }
  | { kind: "mesh"; id: number; hf: Field; mesh: MeshSettings; name: string; key: string }
  | { kind: "export"; id: number; hf: Field; mesh: MeshSettings; settings: ExportSettings; key: string }
  | { kind: "textures"; id: number; hf: Field; mesh: MeshSettings; settings: ExportSettings; key: string };

export type JobResult =
  | { kind: "generate"; id: number; hf: Field }
  | { kind: "mesh"; id: number; set: PieceSet }
  | { kind: "export"; id: number; parts: (string | Uint8Array)[]; mime: string; filename: string;
      triangles: number; pieces: number }
  | { kind: "progress"; id: number; k: number }
  | { kind: "error"; id: number; message: string };

export const safeName = (s: string) => (s || "terrain").replace(/[^\w-]+/g, "_");

export function makePieces(hf: Field, mesh: MeshSettings, name: string, key: string): PieceSet {
  if (isPlanet(hf)) return buildPlanetPieces(hf, mesh, name, key);
  if (mesh.mode === "grid") {
    const t0 = performance.now();
    const p = gridPiece(hf, name);
    return { pieces: [p], lodErrors: [0], lodTriangles: [p.terrainFaces], collisionTriangles: 0, ms: performance.now() - t0 };
  }
  return buildPieces(hf, mesh, name, key);
}

/** Every job; texture baking and GLBs with an embedded normal map are async (PNG compression). */
export async function runJobAsync(job: Job, progress: (k: number) => void = () => {}): Promise<JobResult> {
  if (job.kind === "textures") return texturesJob(job, progress);
  if (job.kind === "export" && job.settings.format === "glb" && job.settings.textures?.embedNormal) return glbJob(job, progress);
  return runJob(job, progress);
}

async function texturesJob(job: Extract<Job, { kind: "textures" }>, progress: (k: number) => void): Promise<JobResult> {
  const s = job.settings;
  const name = safeName(s.name);
  const set = makePieces(job.hf, job.mesh, name, job.key);
  const tex = { ...DEFAULT_TEXTURES, ...s.textures };
  const r = await bakeTextures(job.hf, set.pieces, job.mesh, tex, name, s.shading, false, progress);
  if (!r.files.length) throw new Error("No texture maps selected");
  const zip = new Uint8Array(await (await zipFiles(r.files)).arrayBuffer());
  return { kind: "export", id: job.id, parts: [zip], mime: "application/zip", filename: name + "_textures.zip",
    triangles: 0, pieces: r.files.length - 1 };
}

async function glbJob(job: Extract<Job, { kind: "export" }>, progress: (k: number) => void): Promise<JobResult> {
  const s = job.settings;
  const scale = s.units === "cm" ? 100 : 1;
  const name = safeName(s.name);
  const set = makePieces(job.hf, job.mesh, name, job.key);
  const tex = { ...DEFAULT_TEXTURES, ...s.textures };
  const baked = await bakeTextures(job.hf, set.pieces, job.mesh, tex, name, s.shading, true, progress);
  const lods = set.lodErrors.length;
  const items = set.pieces.map((p: Piece) => {
    const ti = baked.targets.findIndex((t) => t.match(p));
    return {
      name: p.name,
      group: lods > 1 && p.kind === "terrain" && p.name !== `${name}_LOD${p.lod}` ? `${name}_LOD${p.lod}` : undefined,
      material: ti >= 0 ? ti + 1 : 0,
      mesh: finalizePiece(p, { shading: s.shading, barycentric: s.barycentric && s.shading === "faceted" && p.kind === "terrain", scale, tangents: true }),
    };
  });
  const materials = baked.targets.map((t) => ({ name: t.file + "_mtl", normalPng: t.normalPng }));
  const triangles = set.pieces.filter((p) => p.lod === 0 && p.kind === "terrain").reduce((a, p) => a + p.faces.length / 3, 0);
  return { kind: "export", id: job.id, parts: [writeGlb(items, name, GENERATOR, materials)], mime: "model/gltf-binary",
    filename: name + ".glb", triangles, pieces: set.pieces.length };
}

export function runJob(job: Job, progress: (k: number) => void = () => {}): JobResult {
  if (job.kind === "textures") throw new Error("Texture jobs are async: use runJobAsync");
  if (job.kind === "generate") {
    const hf = job.planetRadius ? generatePlanet(job.gen, job.planetRadius, job.res, progress)
      : generateHeightfield(job.gen, job.size, job.res, progress);
    return { kind: "generate", id: job.id, hf };
  }
  if (job.kind === "mesh") {
    return { kind: "mesh", id: job.id, set: makePieces(job.hf, job.mesh, job.name, job.key) };
  }
  const s = job.settings;
  const scale = s.units === "cm" ? 100 : 1;
  const name = safeName(s.name);
  const set = makePieces(job.hf, job.mesh, name, job.key);
  const lods = set.lodErrors.length;
  const triangles = set.pieces.filter((p) => p.lod === 0 && p.kind === "terrain").reduce((a, p) => a + p.faces.length / 3, 0);
  if (s.format === "obj") {
    return { kind: "export", id: job.id, parts: writeObj(set.pieces, s.shading, scale, GENERATOR),
      mime: "text/plain", filename: name + ".obj", triangles, pieces: set.pieces.length };
  }
  const items = set.pieces.map((p: Piece) => ({
    name: p.name,
    // LOD groups only when a LOD has several pieces (chunks / faces)
    group: lods > 1 && p.kind === "terrain" && p.name !== `${name}_LOD${p.lod}` ? `${name}_LOD${p.lod}` : undefined,
    mesh: finalizePiece(p, { shading: s.shading, barycentric: s.barycentric && s.shading === "faceted" && p.kind === "terrain", scale, tangents: true }),
  }));
  return { kind: "export", id: job.id, parts: [writeGlb(items, name, GENERATOR)], mime: "model/gltf-binary",
    filename: name + ".glb", triangles, pieces: set.pieces.length };
}

/** Buffers a result can hand over without copying. */
export function transferables(r: JobResult): Transferable[] {
  const t: Transferable[] = [];
  if (r.kind === "generate") t.push(r.hf.heights.buffer);
  if (r.kind === "export") for (const p of r.parts) if (p instanceof Uint8Array) t.push(p.buffer);
  if (r.kind === "mesh") for (const p of r.set.pieces) t.push(p.positions.buffer, p.uvs.buffer, p.faces.buffer);
  return t;
}
