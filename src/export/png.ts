// Minimal PNG writer: grey, RGB or RGBA, 8 or 16 bits (Uint8Array / Uint16Array), Paeth filter.
// Pixels are row-major from the top row; no dependencies, works in workers.

import { crc32, zlib } from "./zip";

const COLOR_TYPE: Record<number, number> = { 1: 0, 2: 4, 3: 2, 4: 6 };

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

export async function writePng(px: Uint8Array | Uint16Array, w: number, h: number, channels: 1 | 2 | 3 | 4): Promise<Uint8Array> {
  const bytes = px instanceof Uint16Array ? 2 : 1;
  const bpp = channels * bytes;
  const stride = w * bpp;
  // raw bytes, big-endian samples
  const raw = new Uint8Array(stride * h);
  if (bytes === 1) raw.set(px as Uint8Array);
  else for (let i = 0; i < px.length; i++) { raw[i * 2] = px[i] >> 8; raw[i * 2 + 1] = px[i] & 255; }
  // Paeth filter on every row
  const filtered = new Uint8Array((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    const o = y * (stride + 1), r = y * stride, p = r - stride;
    filtered[o] = 4;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? raw[r + x - bpp] : 0;
      const b = y > 0 ? raw[p + x] : 0;
      const c = y > 0 && x >= bpp ? raw[p + x - bpp] : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      filtered[o + 1 + x] = (raw[r + x] - pred) & 255;
    }
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w); dv.setUint32(4, h);
  ihdr[8] = bytes * 8; ihdr[9] = COLOR_TYPE[channels]; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", await zlib(filtered)),
    chunk("IEND", new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
