// Piece -> render / export arrays. Faceted: three unique vertices per triangle with the face
// normal. Smooth: shared vertices with area-weighted normals; walls and the base stay hard.

import type { Piece } from "./lowpoly";

export interface MeshData {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  colors?: Float32Array;     // RGB barycentric (faceted only): drives neon wireframe shaders
  tangents?: Float32Array;   // xyz + w (bitangent sign) per vertex, glTF convention; the normal maps are baked against these
  indices?: Uint32Array;
  triangles: number;
  vertices: number;
}

export interface MeshOptions {
  shading: "faceted" | "smooth";
  barycentric: boolean;
  scale: number;             // 1 = metres, 100 = centimetres
  tangents?: boolean;
}

export function faceNormal(p: Float32Array, a: number, b: number, c: number, out: Float32Array, o: number, normalize = true) {
  const e1x = p[b * 3] - p[a * 3], e1y = p[b * 3 + 1] - p[a * 3 + 1], e1z = p[b * 3 + 2] - p[a * 3 + 2];
  const e2x = p[c * 3] - p[a * 3], e2y = p[c * 3 + 1] - p[a * 3 + 1], e2z = p[c * 3 + 2] - p[a * 3 + 2];
  let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
  if (normalize) { const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l; }
  out[o] = nx; out[o + 1] = ny; out[o + 2] = nz;
}

/** Area-weighted vertex normals over the first `faces` faces. */
export function smoothNormals(p: Float32Array, f: Uint32Array, faces: number, nv: number): Float32Array {
  const n = new Float32Array(nv * 3);
  const fn = new Float32Array(3);
  for (let t = 0; t < faces; t++) {
    const a = f[t * 3], b = f[t * 3 + 1], c = f[t * 3 + 2];
    faceNormal(p, a, b, c, fn, 0, false);
    for (const v of [a, b, c]) { n[v * 3] += fn[0]; n[v * 3 + 1] += fn[1]; n[v * 3 + 2] += fn[2]; }
  }
  // vertices at the same position (UV seams, planet face edges) share one normal
  const groups = new Map<string, number[]>();
  for (let v = 0; v < nv; v++) {
    const k = `${p[v * 3]},${p[v * 3 + 1]},${p[v * 3 + 2]}`;
    const g = groups.get(k);
    if (g) g.push(v); else groups.set(k, [v]);
  }
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    let x = 0, y = 0, z = 0;
    for (const v of g) { x += n[v * 3]; y += n[v * 3 + 1]; z += n[v * 3 + 2]; }
    for (const v of g) { n[v * 3] = x; n[v * 3 + 1] = y; n[v * 3 + 2] = z; }
  }
  for (let v = 0; v < nv; v++) {
    const l = Math.hypot(n[v * 3], n[v * 3 + 1], n[v * 3 + 2]);
    if (l < 1e-12) { n[v * 3 + 1] = 1; continue; }   // only used by walls / base: any unit vector
    n[v * 3] /= l; n[v * 3 + 1] /= l; n[v * 3 + 2] /= l;
  }
  return n;
}

export function finalizePiece(piece: Piece, opt: MeshOptions): MeshData {
  const P = piece.positions, U = piece.uvs, F = piece.faces;
  const nf = F.length / 3;
  const s = opt.scale;
  if (opt.shading === "smooth") {
    // ground: shared vertices; walls / base: appended unwelded so they stay hard
    const nv = P.length / 3;
    const hard = nf - piece.terrainFaces;
    const normals0 = smoothNormals(P, F, piece.terrainFaces, nv);
    const total = nv + hard * 3;
    const positions = new Float32Array(total * 3);
    const normals = new Float32Array(total * 3);
    const uvs = new Float32Array(total * 2);
    for (let i = 0; i < nv * 3; i++) positions[i] = P[i] * s;
    normals.set(normals0);
    uvs.set(U);
    const indices = new Uint32Array(nf * 3);
    indices.set(F.subarray(0, piece.terrainFaces * 3));
    let v = nv;
    for (let t = piece.terrainFaces; t < nf; t++) {
      faceNormal(P, F[t * 3], F[t * 3 + 1], F[t * 3 + 2], normals, v * 3);
      for (let q = 0; q < 3; q++) {
        const g = F[t * 3 + q];
        positions[(v + q) * 3] = P[g * 3] * s; positions[(v + q) * 3 + 1] = P[g * 3 + 1] * s; positions[(v + q) * 3 + 2] = P[g * 3 + 2] * s;
        if (q) normals.copyWithin((v + q) * 3, v * 3, v * 3 + 3);
        uvs[(v + q) * 2] = U[g * 2]; uvs[(v + q) * 2 + 1] = U[g * 2 + 1];
        indices[t * 3 + q] = v + q;
      }
      v += 3;
    }
    const tangents = opt.tangents ? computeTangents(positions, normals, uvs, indices) : undefined;
    return { positions, normals, uvs, indices, tangents, triangles: nf, vertices: total };
  }
  const nv = nf * 3;
  const positions = new Float32Array(nv * 3);
  const normals = new Float32Array(nv * 3);
  const uvs = new Float32Array(nv * 2);
  const colors = opt.barycentric ? new Float32Array(nv * 3) : undefined;
  for (let t = 0; t < nf; t++) {
    const o = t * 3;
    faceNormal(P, F[o], F[o + 1], F[o + 2], normals, o * 3);
    for (let q = 0; q < 3; q++) {
      const g = F[o + q], v = o + q;
      positions[v * 3] = P[g * 3] * s; positions[v * 3 + 1] = P[g * 3 + 1] * s; positions[v * 3 + 2] = P[g * 3 + 2] * s;
      if (q) normals.copyWithin(v * 3, o * 3, o * 3 + 3);
      uvs[v * 2] = U[g * 2]; uvs[v * 2 + 1] = U[g * 2 + 1];
      if (colors) colors[v * 3 + q] = 1;
    }
  }
  const tangents = opt.tangents ? computeTangents(positions, normals, uvs) : undefined;
  return { positions, normals, uvs, colors, tangents, triangles: nf, vertices: nv };
}

/** Per-vertex tangents from the UVs (OpenGL convention: v up). T follows +u, the bitangent
 *  cross(N, T) * w follows +v, as glTF expects. Faceted meshes (unwelded) get each triangle's
 *  exact frame; smooth ones the area-weighted average. Degenerate UVs (walls) get any frame. */
export function computeTangents(p: Float32Array, n: Float32Array, uv: Float32Array, idx?: Uint32Array): Float32Array {
  const nv = p.length / 3;
  const nf = idx ? idx.length / 3 : nv / 3;
  const tu = new Float64Array(nv * 3), tv = new Float64Array(nv * 3);
  for (let t = 0; t < nf; t++) {
    const a = idx ? idx[t * 3] : t * 3, b = idx ? idx[t * 3 + 1] : t * 3 + 1, c = idx ? idx[t * 3 + 2] : t * 3 + 2;
    const e1x = p[b * 3] - p[a * 3], e1y = p[b * 3 + 1] - p[a * 3 + 1], e1z = p[b * 3 + 2] - p[a * 3 + 2];
    const e2x = p[c * 3] - p[a * 3], e2y = p[c * 3 + 1] - p[a * 3 + 1], e2z = p[c * 3 + 2] - p[a * 3 + 2];
    const du1 = uv[b * 2] - uv[a * 2], dv1 = uv[b * 2 + 1] - uv[a * 2 + 1];
    const du2 = uv[c * 2] - uv[a * 2], dv2 = uv[c * 2 + 1] - uv[a * 2 + 1];
    const r = du1 * dv2 - du2 * dv1;
    if (Math.abs(r) < 1e-14) continue;
    // dP/du and dP/dv, scaled by the triangle's area (weights the smooth average)
    const area = 0.5 * Math.hypot(e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, e1x * e2y - e1y * e2x);
    const ux = (e1x * dv2 - e2x * dv1) / r, uy = (e1y * dv2 - e2y * dv1) / r, uz = (e1z * dv2 - e2z * dv1) / r;
    const vx = (e2x * du1 - e1x * du2) / r, vy = (e2y * du1 - e1y * du2) / r, vz = (e2z * du1 - e1z * du2) / r;
    const lu = area / (Math.hypot(ux, uy, uz) || 1), lv = area / (Math.hypot(vx, vy, vz) || 1);
    for (const v of [a, b, c]) {
      tu[v * 3] += ux * lu; tu[v * 3 + 1] += uy * lu; tu[v * 3 + 2] += uz * lu;
      tv[v * 3] += vx * lv; tv[v * 3 + 1] += vy * lv; tv[v * 3 + 2] += vz * lv;
    }
  }
  const out = new Float32Array(nv * 4);
  for (let v = 0; v < nv; v++) {
    const nx = n[v * 3], ny = n[v * 3 + 1], nz = n[v * 3 + 2];
    let x = tu[v * 3], y = tu[v * 3 + 1], z = tu[v * 3 + 2];
    const d = x * nx + y * ny + z * nz;
    x -= nx * d; y -= ny * d; z -= nz * d;
    let l = Math.hypot(x, y, z);
    if (l < 1e-12) {
      // any unit vector perpendicular to the normal
      if (Math.abs(nx) < 0.9) { x = 0; y = nz; z = -ny; } else { x = -nz; y = 0; z = nx; }
      l = Math.hypot(x, y, z) || 1;
    }
    x /= l; y /= l; z /= l;
    const bx = ny * z - nz * y, by = nz * x - nx * z, bz = nx * y - ny * x;
    const w = bx * tv[v * 3] + by * tv[v * 3 + 1] + bz * tv[v * 3 + 2] < 0 ? -1 : 1;
    out[v * 4] = x; out[v * 4 + 1] = y; out[v * 4 + 2] = z; out[v * 4 + 3] = w;
  }
  return out;
}
