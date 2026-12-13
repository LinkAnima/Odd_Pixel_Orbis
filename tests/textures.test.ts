import { describe, expect, it } from "vitest";
import { writePng } from "../src/export/png";
import { writeExr } from "../src/export/exr";
import { zlibStored } from "../src/export/zip";
import { buildPieces, buildPlanetPieces, DEFAULT_MESH, PLANET_UV_MARGIN, type MeshSettings } from "../src/core/lowpoly";
import { bakeTextures, DEFAULT_TEXTURES } from "../src/core/textures";
import { FACES, generatePlanet, planetHeightAt, warp } from "../src/core/planet";
import { runJobAsync } from "../src/core/jobs";
import type { Heightfield, TextureSettings } from "../src/core/types";

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const s = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

/** PNG -> { w, h, channels, bits, samples } (enough for the files we write). */
async function readPng(png: Uint8Array) {
  const dv = new DataView(png.buffer, png.byteOffset);
  let o = 8, w = 0, h = 0, bits = 8, ct = 0;
  const idat: Uint8Array[] = [];
  while (o < png.length) {
    const len = dv.getUint32(o), type = String.fromCharCode(...png.subarray(o + 4, o + 8));
    const body = png.subarray(o + 8, o + 8 + len);
    if (type === "IHDR") { w = dv.getUint32(o + 8); h = dv.getUint32(o + 12); bits = png[o + 16]; ct = png[o + 17]; }
    if (type === "IDAT") idat.push(body);
    o += 12 + len;
  }
  const ch = ({ 0: 1, 4: 2, 2: 3, 6: 4 } as Record<number, number>)[ct];
  const raw = await inflate(Uint8Array.from(idat.flatMap((a) => [...a])));
  const bpp = ch * (bits / 8), stride = w * bpp;
  const out = new Uint8Array(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x];
      const a = x >= bpp ? out[y * stride + x - bpp] : 0, b = y ? out[(y - 1) * stride + x] : 0, c = y && x >= bpp ? out[(y - 1) * stride + x - bpp] : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f];
      out[y * stride + x] = (v + pred) & 255;
    }
  }
  const samples = bits === 16 ? Uint16Array.from({ length: out.length / 2 }, (_, i) => (out[i * 2] << 8) | out[i * 2 + 1]) : out;
  return { w, h, ch, bits, samples };
}

/** Single-channel ZIP-compressed EXR as written by writeExr -> floats. */
async function readExr(exr: Uint8Array, w: number, h: number): Promise<Float32Array> {
  const dv = new DataView(exr.buffer, exr.byteOffset);
  expect(dv.getUint32(0, true)).toBe(20000630);
  const nBlocks = Math.ceil(h / 16);
  // the offset table sits right before the first block: find it from the first offset
  let tableAt = 8;
  while (!(Number(dv.getBigUint64(tableAt, true)) === tableAt + 8 * nBlocks)) tableAt++;
  const out = new Float32Array(w * h);
  for (let b = 0; b < nBlocks; b++) {
    const off = Number(dv.getBigUint64(tableAt + 8 * b, true));
    const y0 = dv.getInt32(off, true), size = dv.getInt32(off + 4, true);
    const rows = Math.min(16, h - y0), n = rows * w * 4;
    let raw = exr.slice(off + 8, off + 8 + size);
    if (size < n) {
      const p = await inflate(raw);
      for (let i = 1; i < p.length; i++) p[i] = (p[i - 1] + p[i] - 128) & 255;
      const half = (n + 1) >> 1;
      raw = new Uint8Array(n);
      for (let i = 0; i < n; i++) raw[i] = p[(i & 1) ? half + (i >> 1) : i >> 1];
    }
    out.set(new Float32Array(raw.buffer, 0, rows * w), y0 * w);
  }
  return out;
}

function bumpField(res = 64, size = 640): Heightfield {
  const G = res + 1, heights = new Float32Array(G * G);
  for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) {
    const x = (i / res - 0.5) * size, z = (j / res - 0.5) * size;
    heights[j * G + i] = 60 * Math.exp(-(x * x + z * z) / (2 * 120 * 120));
  }
  let min = Infinity, max = -Infinity;
  for (const v of heights) { min = Math.min(min, v); max = Math.max(max, v); }
  return { heights, res, size, min, max, ms: 0 };
}
const only = (o: Partial<TextureSettings>): TextureSettings => ({
  ...DEFAULT_TEXTURES, normalGL: false, normalDX: false, height: false, masks: false, cavity: false, flow: false, ...o });

describe("image writers", () => {
  it("PNG round-trips 8-bit RGBA and 16-bit RGB", async () => {
    const a = Uint8Array.from({ length: 7 * 5 * 4 }, (_, i) => (i * 37) & 255);
    const p = await readPng(await writePng(a, 7, 5, 4));
    expect([p.w, p.h, p.ch, p.bits]).toEqual([7, 5, 4, 8]);
    expect([...p.samples]).toEqual([...a]);
    const b = Uint16Array.from({ length: 6 * 3 * 3 }, (_, i) => (i * 4099) & 65535);
    const q = await readPng(await writePng(b, 6, 3, 3));
    expect(q.bits).toBe(16);
    expect([...q.samples]).toEqual([...b]);
  });
  it("stored zlib fallback inflates", async () => {
    const d = Uint8Array.from({ length: 70000 }, (_, i) => (i * 13) & 255);
    expect([...(await inflate(zlibStored(d)))]).toEqual([...d]);
    expect((await inflate(zlibStored(new Uint8Array(0)))).length).toBe(0);
  });
  it("EXR stores exact 32-bit floats", async () => {
    const w = 37, h = 41, img = Float32Array.from({ length: w * h }, (_, i) => Math.sin(i * 0.1) * 123.456);
    expect([...(await readExr(await writeExr(img, w, h), w, h))]).toEqual([...img]);
  });
});

describe("plane texture maps", () => {
  it("a mesh that matches the surface bakes a flat normal map", async () => {
    // a tilted plane is represented exactly by the low-poly mesh
    const res = 32, size = 320, G = res + 1, heights = new Float32Array(G * G);
    for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) heights[j * G + i] = 0.3 * i * 10 + 0.1 * j * 10;
    const hf: Heightfield = { heights, res, size, min: 0, max: heights[G * G - 1], ms: 0 };
    for (const shading of ["faceted", "smooth"] as const) {
      const set = buildPieces(hf, { ...DEFAULT_MESH, maxError: 0.01 }, "t", "ramp");
      const r = await bakeTextures(hf, set.pieces, DEFAULT_MESH, only({ size: 64, normalGL: true }), "t", shading, false);
      const p = await readPng(r.files.find((f) => f.name === "t_normal_gl.png")!.data);
      for (let i = 0; i < 64 * 64; i++) {
        expect(Math.abs(p.samples[i * 3] - 128)).toBeLessThanOrEqual(1);
        expect(Math.abs(p.samples[i * 3 + 1] - 128)).toBeLessThanOrEqual(1);
        expect(p.samples[i * 3 + 2]).toBe(255);
      }
    }
  });
  it("normal map directions: red east, green north (OpenGL), green flipped for DirectX", async () => {
    const hf = bumpField();
    const set = buildPieces(hf, { ...DEFAULT_MESH, maxError: 1000 }, "t", "bump");   // two flat triangles
    expect(set.pieces[0].faces.length / 3).toBe(2);
    const r = await bakeTextures(hf, set.pieces, DEFAULT_MESH, only({ size: 64, normalGL: true, normalDX: true }), "t", "faceted", false);
    const gl = await readPng(r.files.find((f) => f.name === "t_normal_gl.png")!.data);
    const dx = await readPng(r.files.find((f) => f.name === "t_normal_dx.png")!.data);
    const at = (img: { samples: Uint8Array | Uint16Array }, x: number, y: number, c: number) => img.samples[(y * 64 + x) * 3 + c];
    // east flank of the hill faces east: +x in tangent space (T = +u = east)
    expect(at(gl, 44, 32, 0)).toBeGreaterThan(150);
    expect(at(gl, 20, 32, 0)).toBeLessThan(106);
    // north flank (top of the image, -z) faces north: +y (green up) in OpenGL
    expect(at(gl, 32, 20, 1)).toBeGreaterThan(150);
    expect(at(gl, 32, 44, 1)).toBeLessThan(106);
    expect(at(dx, 32, 20, 1)).toBeLessThan(106);
    expect(at(dx, 32, 20, 0)).toBe(at(gl, 32, 20, 0));
  });
  it("height, masks, cavity and flow", async () => {
    const hf = bumpField();
    const set = buildPieces(hf, { ...DEFAULT_MESH, maxError: 0.5 }, "t", "bump2");
    const r = await bakeTextures(hf, set.pieces, DEFAULT_MESH, { ...DEFAULT_TEXTURES, size: 64 }, "t", "faceted", false);
    const names = r.files.map((f) => f.name).sort();
    expect(names).toEqual(["t_cavity.png", "t_flow.png", "t_height.exr", "t_masks.png", "t_normal_gl.png", "t_textures.txt"]);
    const H = await readExr(r.files.find((f) => f.name === "t_height.exr")!.data, 64, 64);
    expect(Math.max(...H)).toBeGreaterThan(58);           // the hill top, metres
    expect(H[0]).toBeLessThan(1);
    const m = await readPng(r.files.find((f) => f.name === "t_masks.png")!.data);
    const px = (x: number, y: number, c: number) => m.samples[(y * 64 + x) * 4 + c];
    expect(px(32, 32, 2)).toBeGreaterThan(245);           // B height: top
    expect(px(32, 32, 0)).toBeLessThan(10);               // R slope: flat summit
    expect(px(32, 32, 1)).toBeGreaterThan(128);           // G curvature: convex
    expect(px(32, 32, 3)).toBeGreaterThan(px(48, 32, 3)); // A AO: summit more open than the flank
  });
  it("per-chunk UVs give one image set per chunk", async () => {
    const hf = bumpField();
    const mesh: MeshSettings = { ...DEFAULT_MESH, maxError: 0.5, chunks: 2, perChunkUv: true };
    const set = buildPieces(hf, mesh, "t", "bump3");
    const r = await bakeTextures(hf, set.pieces, mesh, only({ size: 32, normalGL: true, height: true }), "t", "faceted", false);
    expect(r.files.filter((f) => f.name.endsWith("_height.exr")).map((f) => f.name).sort())
      .toEqual(["t_c0_0_height.exr", "t_c0_1_height.exr", "t_c1_0_height.exr", "t_c1_1_height.exr"]);
    // the hill is in the middle: every chunk's inner corner holds the summit
    const H = await readExr(r.files.find((f) => f.name === "t_c0_0_height.exr")!.data, 32, 32);
    expect(H[31 * 32 + 31]).toBeGreaterThan(55);
  });
});

describe("planet texture maps", () => {
  const pf = generatePlanet({ seed: 5, base: 30, rough: 8, freq: 0.004, rough_freq: 0.008, features: [] }, 300, 32);

  it("UVs keep the gutter, atlas and per-face layouts", () => {
    const m = PLANET_UV_MARGIN;
    const atlas = buildPlanetPieces(pf, { ...DEFAULT_MESH, maxError: 0.5 }, "p", "a");
    for (const v of atlas.pieces[0].uvs) expect(v).toBeGreaterThanOrEqual(m / 3 - 1e-6);
    const faces = buildPlanetPieces(pf, { ...DEFAULT_MESH, maxError: 0.5, planetUv: "faces" }, "p", "a");
    expect(faces.pieces.filter((p) => p.kind === "terrain").map((p) => p.face)).toEqual([0, 1, 2, 3, 4, 5]);
    for (const p of faces.pieces) for (const v of p.uvs) { expect(v).toBeGreaterThanOrEqual(m - 1e-6); expect(v).toBeLessThanOrEqual(1 - m + 1e-6); }
  });
  it("a round planet bakes a flat normal map everywhere, gutters included", async () => {
    const round = generatePlanet({ seed: 1, base: 0, rough: 0, features: [] }, 200, 32);
    const set = buildPlanetPieces(round, { ...DEFAULT_MESH, mode: "grid" }, "p", "round");
    const r = await bakeTextures(round, set.pieces, DEFAULT_MESH, only({ size: 64, normalGL: true }), "p", "smooth", false);
    const n = await readPng(r.files[0].data);
    expect([n.w, n.h]).toEqual([192, 128]);
    let worst = 255;
    for (let i = 0; i < n.w * n.h; i++) worst = Math.min(worst, n.samples[i * 3 + 2]);
    expect(worst).toBeGreaterThan(250);   // within ~10 degrees of straight up, nowhere garbage
  });
  it("gutters hold the neighbouring face's heights", async () => {
    const set = buildPlanetPieces(pf, { ...DEFAULT_MESH, maxError: 0.5 }, "p", "g");
    const C = 128;
    const r = await bakeTextures(pf, set.pieces, DEFAULT_MESH, only({ size: C, height: true }), "p", "faceted", false);
    const H = await readExr(r.files.find((f) => f.name === "p_height.exr")!.data, 3 * C, 2 * C);
    const m = PLANET_UV_MARGIN, span = 1 - 2 * m;
    for (const f of [0, 4]) for (const [lx, ly] of [[0, 60], [1, 10], [C - 1, 70], [50, C - 1]]) {
      const u = ((lx + 0.5) / C - m) / span, v = ((ly + 0.5) / C - m) / span;
      const F = FACES[f], s = warp(2 * u - 1), t = warp(2 * v - 1);
      const d = [0, 1, 2].map((k) => F.n[k] + s * F.a[k] + t * F.b[k]);
      const l = Math.hypot(...d);
      const want = planetHeightAt(pf, [d[0] / l, d[1] / l, d[2] / l]);
      const got = H[(Math.floor(f / 3) * C + ly) * 3 * C + (f % 3) * C + lx];
      expect(got).toBeCloseTo(want, 3);
    }
  });
  it("texture job: per-face files in a zip, GLB with an embedded normal map", async () => {
    const settings = { name: "moon", format: "glb" as const, units: "m" as const, shading: "faceted" as const, barycentric: false,
      textures: { ...DEFAULT_TEXTURES, size: 32, embedNormal: true } };
    const mesh = { ...DEFAULT_MESH, maxError: 1, planetUv: "faces" as const };
    const z = await runJobAsync({ kind: "textures", id: 1, hf: pf, mesh, settings, key: "j" });
    if (z.kind !== "export") throw new Error(z.kind);
    const zip = new TextDecoder("latin1").decode(z.parts[0] as Uint8Array);
    for (const f of FACES) for (const k of ["normal_gl.png", "height.exr", "masks.png", "cavity.png", "flow.png"]) expect(zip).toContain(`moon_${f.name}_${k}`);
    const g = await runJobAsync({ kind: "export", id: 2, hf: pf, mesh, settings, key: "j" });
    if (g.kind !== "export") throw new Error(g.kind);
    const glb = g.parts[0] as Uint8Array;
    const json = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + new DataView(glb.buffer, glb.byteOffset).getUint32(12, true))));
    expect(json.images.length).toBe(6);
    expect(json.materials.length).toBe(7);
    expect(json.meshes.every((m: { primitives: { attributes: Record<string, number>; material: number }[] }) =>
      m.primitives[0].attributes.TANGENT !== undefined && m.primitives[0].material > 0)).toBe(true);
  });
});
