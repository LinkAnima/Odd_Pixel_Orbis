// 32-bit float OpenEXR writer (scanline, ZIP compression, 16 lines per block). Ported from
// Simply Terrain's write_exr. One channel: "R" (Godot imports it as a 1-channel RF texture) or
// "Y" (the usual grayscale EXR); "RGB" copies the value into all three.

import { zlib } from "./zip";

export async function writeExr(img: Float32Array, w: number, h: number, channels: "R" | "Y" | "RGB" = "R"): Promise<Uint8Array> {
  const names = channels === "RGB" ? ["B", "G", "R"] : [channels];   // channel list is alphabetical
  const enc = new TextEncoder();
  const head: number[] = [];
  const u8 = (b: Uint8Array | number[]) => { for (const x of b) head.push(x); };
  const i32 = (v: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v, true); u8(b); };
  const f32 = (v: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, v, true); u8(b); };
  const attr = (name: string, type: string, payload: number[]) => {
    u8(enc.encode(name)); head.push(0); u8(enc.encode(type)); head.push(0); i32(payload.length); u8(payload);
  };
  const bytesOf = (fn: () => void) => { const s = head.length; fn(); return head.splice(s); };

  i32(20000630); i32(2);
  attr("channels", "chlist", bytesOf(() => {
    for (const n of names) { u8(enc.encode(n)); head.push(0); i32(2); head.push(0, 0, 0, 0); i32(1); i32(1); }
    head.push(0);
  }));
  attr("compression", "compression", [3]);   // ZIP, 16 scanlines
  attr("dataWindow", "box2i", bytesOf(() => { i32(0); i32(0); i32(w - 1); i32(h - 1); }));
  attr("displayWindow", "box2i", bytesOf(() => { i32(0); i32(0); i32(w - 1); i32(h - 1); }));
  attr("lineOrder", "lineOrder", [0]);
  attr("pixelAspectRatio", "float", bytesOf(() => f32(1)));
  attr("screenWindowCenter", "v2f", bytesOf(() => { f32(0); f32(0); }));
  attr("screenWindowWidth", "float", bytesOf(() => f32(1)));
  head.push(0);

  const nc = names.length;
  const blocks: Uint8Array[] = [];
  for (let y0 = 0; y0 < h; y0 += 16) {
    const rows = Math.min(16, h - y0);
    // per scanline: each channel's pixels in turn
    const line = new Float32Array(rows * w * nc);
    for (let r = 0; r < rows; r++) {
      const src = img.subarray((y0 + r) * w, (y0 + r + 1) * w);
      for (let c = 0; c < nc; c++) line.set(src, (r * nc + c) * w);
    }
    const raw = new Uint8Array(line.buffer);
    const n = raw.length, half = (n + 1) >> 1;
    const inter = new Uint8Array(n);
    for (let i = 0; i < n; i++) inter[(i & 1) ? half + (i >> 1) : i >> 1] = raw[i];
    for (let i = n - 1; i > 0; i--) inter[i] = (inter[i] - inter[i - 1] + 128) & 255;
    const comp = await zlib(inter);
    const data = comp.length < n ? comp : raw;
    const b = new Uint8Array(8 + data.length);
    const dv = new DataView(b.buffer);
    dv.setInt32(0, y0, true); dv.setInt32(4, data.length, true);
    b.set(data, 8);
    blocks.push(b);
  }
  const headLen = head.length + 8 * blocks.length;
  const out = new Uint8Array(headLen + blocks.reduce((a, b) => a + b.length, 0));
  out.set(head);
  const dv = new DataView(out.buffer);
  let pos = headLen, o = head.length;
  for (const b of blocks) { dv.setBigUint64(o, BigInt(pos), true); o += 8; out.set(b, pos); pos += b.length; }
  return out;
}
