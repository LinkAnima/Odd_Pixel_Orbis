// Wavefront OBJ writer: one object per piece, vertices written once. Faceted pieces get one
// normal per triangle; smooth pieces one per vertex, with walls / base kept hard.

import type { Piece } from "../core/lowpoly";
import { faceNormal, smoothNormals } from "../core/mesh";

export function writeObj(pieces: Piece[], shading: "faceted" | "smooth", scale: number, generator: string): string[] {
  const out: string[] = [`# ${generator}\n# units: ${scale === 1 ? "metres" : "centimetres"}, Y up\n`];
  const f4 = (x: number) => String(Math.round(x * 10000) / 10000);
  const f5 = (x: number) => x.toFixed(5);
  let vOff = 0, vnOff = 0;
  let buf: string[] = [];
  const flush = () => { if (buf.length) { out.push(buf.join("")); buf = []; } };
  const fn = new Float32Array(3);
  for (const p of pieces) {
    const P = p.positions, U = p.uvs, F = p.faces;
    const nv = P.length / 3, nf = F.length / 3;
    buf.push(`o ${p.name}\n`);
    for (let v = 0; v < nv; v++) {
      buf.push(`v ${f4(P[v * 3] * scale)} ${f4(P[v * 3 + 1] * scale)} ${f4(P[v * 3 + 2] * scale)}\n`);
      if (buf.length > 20000) flush();
    }
    for (let v = 0; v < nv; v++) {
      buf.push(`vt ${U[v * 2].toFixed(6)} ${U[v * 2 + 1].toFixed(6)}\n`);
      if (buf.length > 20000) flush();
    }
    const smooth = shading === "smooth";
    if (smooth) {
      const N = smoothNormals(P, F, p.terrainFaces, nv);
      for (let v = 0; v < nv; v++) buf.push(`vn ${f5(N[v * 3])} ${f5(N[v * 3 + 1])} ${f5(N[v * 3 + 2])}\n`);
    }
    let extraN = 0;
    for (let t = 0; t < nf; t++) {
      const a = F[t * 3], b = F[t * 3 + 1], c = F[t * 3 + 2];
      if (smooth && t < p.terrainFaces) {
        buf.push(`f ${a + 1 + vOff}/${a + 1 + vOff}/${a + 1 + vnOff} ${b + 1 + vOff}/${b + 1 + vOff}/${b + 1 + vnOff} ${c + 1 + vOff}/${c + 1 + vOff}/${c + 1 + vnOff}\n`);
      } else {
        faceNormal(P, a, b, c, fn, 0);
        extraN++;
        const n = vnOff + (smooth ? nv : 0) + extraN;
        buf.push(`vn ${f5(fn[0])} ${f5(fn[1])} ${f5(fn[2])}\nf ${a + 1 + vOff}/${a + 1 + vOff}/${n} ${b + 1 + vOff}/${b + 1 + vOff}/${n} ${c + 1 + vOff}/${c + 1 + vOff}/${n}\n`);
      }
      if (buf.length > 20000) flush();
    }
    vOff += nv;
    vnOff += (smooth ? nv : 0) + extraN;
  }
  flush();
  return out;
}
