// Minimal glTF 2.0 binary writer for one terrain mesh (no dependencies, works in workers).
// UVs are stored OpenGL style (v up) in the app and flipped to glTF's v-down here, so textures
// read the same from GLB and OBJ (row 0 of an image = v 1 in the app).

import type { MeshData } from "../core/mesh";

const FLOAT = 5126;
const UINT = 5125;
const ARRAY_BUFFER = 34962;
const ELEMENT_ARRAY_BUFFER = 34963;

function minMax3(a: Float32Array): { min: number[]; max: number[] } {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < a.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = a[i + k];
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
  }
  return { min, max };
}

function flipV(uv: Float32Array): Float32Array {
  const o = uv.slice();
  for (let i = 1; i < o.length; i += 2) o[i] = 1 - o[i];
  return o;
}

export interface GlbItem { name: string; mesh: MeshData; group?: string; material?: number }
/** Extra materials (index 1, 2, ...; 0 is the plain one) with an optional PNG normal map. */
export interface GlbMaterial { name: string; normalPng?: Uint8Array }

/** One GLB: a root node named `root`, optional group nodes (e.g. LODs), one node per mesh. */
export function writeGlb(items: GlbItem[], root: string, generator: string, extraMaterials: GlbMaterial[] = []): Uint8Array {
  const chunks: Uint8Array[] = [];
  const bufferViews: object[] = [];
  const accessors: object[] = [];
  let offset = 0;

  function add(data: Float32Array | Uint32Array, type: string, count: number, target: number, extra: object = {}): number {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.byteLength, target });
    chunks.push(bytes);
    offset += bytes.byteLength;
    const pad = (4 - (offset % 4)) % 4;
    if (pad) { chunks.push(new Uint8Array(pad)); offset += pad; }
    accessors.push({ bufferView: bufferViews.length - 1, componentType: data instanceof Uint32Array ? UINT : FLOAT,
      count, type, ...extra });
    return accessors.length - 1;
  }

  function addImage(bytes: Uint8Array): number {
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.byteLength });
    chunks.push(bytes);
    offset += bytes.byteLength;
    const pad = (4 - (offset % 4)) % 4;
    if (pad) { chunks.push(new Uint8Array(pad)); offset += pad; }
    return bufferViews.length - 1;
  }

  const meshes: object[] = [];
  const nodes: { name: string; mesh?: number; children?: number[] }[] = [{ name: root, children: [] }];
  const groups = new Map<string, number>();
  for (const it of items) {
    const m = it.mesh;
    const nv = m.positions.length / 3;
    const attributes: Record<string, number> = {
      POSITION: add(m.positions, "VEC3", nv, ARRAY_BUFFER, minMax3(m.positions)),
      NORMAL: add(m.normals, "VEC3", nv, ARRAY_BUFFER),
      TEXCOORD_0: add(flipV(m.uvs), "VEC2", nv, ARRAY_BUFFER),
    };
    if (m.tangents) attributes.TANGENT = add(m.tangents, "VEC4", nv, ARRAY_BUFFER);
    if (m.colors) attributes.COLOR_0 = add(m.colors, "VEC3", nv, ARRAY_BUFFER);
    const primitive: Record<string, unknown> = { attributes, material: it.material ?? 0, mode: 4 };
    if (m.indices) primitive.indices = add(m.indices, "SCALAR", m.indices.length, ELEMENT_ARRAY_BUFFER);
    meshes.push({ name: it.name, primitives: [primitive] });
    let parent = 0;
    if (it.group) {
      let g = groups.get(it.group);
      if (g === undefined) {
        g = nodes.length;
        nodes.push({ name: it.group, children: [] });
        nodes[0].children!.push(g);
        groups.set(it.group, g);
      }
      parent = g;
    }
    nodes.push({ name: it.name, mesh: meshes.length - 1 });
    nodes[parent].children!.push(nodes.length - 1);
  }

  const plain = (name: string) => ({ name, pbrMetallicRoughness: { baseColorFactor: [0.55, 0.55, 0.55, 1], metallicFactor: 0, roughnessFactor: 0.85 } });
  const materials: Record<string, unknown>[] = [plain(root + "_mtl")];
  const images: object[] = [], textures: object[] = [];
  for (const em of extraMaterials) {
    const mat = plain(em.name);
    if (em.normalPng) {
      images.push({ bufferView: addImage(em.normalPng), mimeType: "image/png" });
      textures.push({ source: images.length - 1, sampler: 0 });
      Object.assign(mat, { normalTexture: { index: textures.length - 1 } });
    }
    materials.push(mat);
  }

  const gltf = {
    asset: { version: "2.0", generator },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes,
    meshes,
    materials,
    ...(images.length ? { images, textures, samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }] } : {}),
    buffers: [{ byteLength: offset }],
    bufferViews,
    accessors,
  };
  let json = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPad = (4 - (json.byteLength % 4)) % 4;
  if (jsonPad) {
    const j = new Uint8Array(json.byteLength + jsonPad).fill(0x20);
    j.set(json);
    json = j;
  }
  const total = 12 + 8 + json.byteLength + 8 + offset;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true);   // "glTF"
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, json.byteLength, true);
  dv.setUint32(16, 0x4e4f534a, true);  // "JSON"
  out.set(json, 20);
  let p = 20 + json.byteLength;
  dv.setUint32(p, offset, true);
  dv.setUint32(p + 4, 0x004e4942, true); // "BIN\0"
  p += 8;
  for (const c of chunks) { out.set(c, p); p += c.byteLength; }
  return out;
}
