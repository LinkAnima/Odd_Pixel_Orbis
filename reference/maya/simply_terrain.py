"""
simply_terrain.py  -  Simply Terrain: real-world terrain -> low-poly mesh + matching normal map, for Maya.

What it does
------------
1. Reads a heightmap:
     * GeoTIFF (.tif/.tiff) - real-world pixel size from the GeoTIFF tags (projected CRS in
       metres/feet, or lat/lon converted to metres). Float/int, uncompressed / LZW / Deflate /
       PackBits, strips or tiles, predictors 1/2/3. Uses rasterio if it happens to be installed.
     * 16-bit (or 8-bit) PNG - you give the pixel size and the height range in metres.
2. Builds a low-poly mesh DIRECTLY from the heightmap (no dense mesh) with an error-driven
   RTIN triangulation - max error in metres or a target triangle count.
     * Chunks (1-16 per side) that share edges exactly, optional own UVs/textures per chunk
     * LOD levels, optional locked edges so chunks / LODs always meet without cracks
     * Skirts or a solid base, grid snapping (e.g. 1 m), separate collision mesh (<name>_colonly)
3. Texture maps, all aligned to the mesh UVs:
     * Tangent-space normal map MATCHED to the low-poly mesh - OpenGL (Y+) and/or DirectX (Y-)
     * 32-bit float EXR heightmap in metres (= mesh Y)
     * RGBA masks: R slope, G curvature, B height, A ambient occlusion; cavity map
     * Flow map (where water collects), collision grid EXR for Godot's HeightMapShape3D

4. Roads & pads: open NURBS curves flatten a road strip (following the terrain, smoothed, or
   at the curve's height); closed curves flatten everything inside. Blends back smoothly.
5. Workflow: Preview (triangle counts without building), presets, settings stored on the
   terrain group so "Load settings from selected" / "Rebuild selected" work later.

Mesh: Y up, X = east, -Z = north, UVs are a top-down projection (U = east, V = north).
Sizes are real metres (times World scale).

Usage in Maya (Script Editor, Python tab)
----------------------------------------
    import simply_terrain
    simply_terrain.show()             # dockable panel (tabbed next to the Attribute Editor)
    simply_terrain.show(dock=False)   # floating window instead

(put this file in your Maya scripts folder, e.g. Documents/maya/scripts)
or open this file in the Script Editor and run it - the window opens.

Scripting without the UI:
    simply_terrain.build_terrain("C:/dem/alps.tif", name="alps", max_error=2.0)

Requires numpy (bundled with recent Maya versions; otherwise: mayapy -m pip install numpy).
Pillow is used for PNGs if available, otherwise a built-in reader is used (slower).
"""

from __future__ import print_function, division

import math
import os
import struct
import sys
import time
import zlib

import numpy as np

try:
    import maya.cmds as cmds
    import maya.api.OpenMaya as om
    IN_MAYA = True
except ImportError:  # allows the heightmap / normal map part to run outside Maya
    cmds = None
    om = None
    IN_MAYA = False


def _log(msg):
    print("[Simply Terrain] " + msg)


# =============================================================================
#  Heightfield container
# =============================================================================

class Heightfield(object):
    """Heights in metres (float32, rows = north->south, cols = west->east)."""

    def __init__(self, heights, dx, dy, source="", note=""):
        self.h = np.ascontiguousarray(heights, dtype=np.float32)
        self.dx = float(dx)  # metres per pixel, east-west
        self.dy = float(dy)  # metres per pixel, north-south
        self.source = source
        self.note = note

    @property
    def shape(self):
        return self.h.shape

    def cropped(self, crop):
        """crop = (x0, y0, x1, y1) in pixels, end exclusive. None / all zero = full."""
        if not crop or not any(crop):
            return self
        H, W = self.h.shape
        x0, y0, x1, y1 = [int(v) for v in crop]
        if x1 <= 0:
            x1 = W
        if y1 <= 0:
            y1 = H
        x0, x1 = max(0, min(x0, W)), max(0, min(x1, W))
        y0, y1 = max(0, min(y0, H)), max(0, min(y1, H))
        if x1 - x0 < 3 or y1 - y0 < 3:
            raise ValueError("Crop area is too small: %r (image is %dx%d)" % (crop, W, H))
        return Heightfield(self.h[y0:y1, x0:x1], self.dx, self.dy, self.source,
                           self.note + " cropped[%d:%d, %d:%d]" % (x0, x1, y0, y1))


def _meters_per_degree(lat_deg):
    p = math.radians(lat_deg)
    m_lat = 111132.92 - 559.82 * math.cos(2 * p) + 1.175 * math.cos(4 * p) - 0.0023 * math.cos(6 * p)
    m_lon = 111412.84 * math.cos(p) - 93.5 * math.cos(3 * p) + 0.118 * math.cos(5 * p)
    return m_lon, m_lat


def _fill_nodata(a, nodata):
    mask = ~np.isfinite(a)
    if nodata is not None and np.isfinite(nodata):
        mask |= (a == np.float32(nodata))
    mask |= (a <= -32767.0) | (a == -9999.0)  # common void values in files without a no-data tag
    if mask.all():
        raise ValueError("The heightmap contains no valid height values.")
    if mask.any():
        fill = float(a[~mask].min())
        a[mask] = fill
        _log("Filled %d no-data pixels with the lowest valid height (%.2f m)." % (int(mask.sum()), fill))
    return a


# =============================================================================
#  TIFF / GeoTIFF reader (pure Python + numpy)
# =============================================================================

_TIFF_TYPES = {1: ("B", 1), 2: ("s", 1), 3: ("H", 2), 4: ("I", 4), 5: ("II", 8),
               6: ("b", 1), 7: ("B", 1), 8: ("h", 2), 9: ("i", 4), 10: ("ii", 8),
               11: ("f", 4), 12: ("d", 8), 16: ("Q", 8), 17: ("q", 8), 18: ("Q", 8)}


def _tiff_parse(data):
    bo = data[:2]
    if bo == b"II":
        e = "<"
    elif bo == b"MM":
        e = ">"
    else:
        raise ValueError("Not a TIFF file.")
    magic = struct.unpack(e + "H", data[2:4])[0]
    if magic == 42:
        big = False
        ifd = struct.unpack(e + "I", data[4:8])[0]
        n = struct.unpack(e + "H", data[ifd:ifd + 2])[0]
        p, esz, inline, offfmt = ifd + 2, 12, 4, "I"
    elif magic == 43:
        big = True
        ifd = struct.unpack(e + "Q", data[8:16])[0]
        n = struct.unpack(e + "Q", data[ifd:ifd + 8])[0]
        p, esz, inline, offfmt = ifd + 8, 20, 8, "Q"
    else:
        raise ValueError("Not a TIFF file (bad magic number).")

    tags = {}
    for k in range(n):
        ent = data[p + k * esz: p + (k + 1) * esz]
        tag, typ = struct.unpack(e + "HH", ent[:4])
        if big:
            count = struct.unpack(e + "Q", ent[4:12])[0]
            field = ent[12:20]
        else:
            count = struct.unpack(e + "I", ent[4:8])[0]
            field = ent[8:12]
        if typ not in _TIFF_TYPES:
            continue
        fmt, size = _TIFF_TYPES[typ]
        nbytes = size * count
        if nbytes <= inline:
            raw = field[:nbytes]
        else:
            off = struct.unpack(e + offfmt, field[:inline])[0]
            raw = data[off:off + nbytes]
        if typ == 2:
            val = raw.split(b"\0")[0].decode("latin-1")
        elif typ in (5, 10):
            v = struct.unpack(e + fmt[0] * (2 * count), raw)
            val = [v[i] / v[i + 1] if v[i + 1] else 0.0 for i in range(0, len(v), 2)]
        else:
            val = list(struct.unpack(e + fmt * count, raw))
        tags[tag] = val
    return e, tags


def _lzw_decode(src):
    """TIFF flavour LZW (MSB-first codes, 'early change')."""
    out = bytearray()
    base = [bytes((i,)) for i in range(256)] + [b"", b""]
    table = list(base)
    nbits = 9
    buf = 0
    bits = 0
    pos = 0
    n = len(src)
    prev = None
    while True:
        while bits < nbits:
            if pos >= n:
                return bytes(out)
            buf = (buf << 8) | src[pos]
            pos += 1
            bits += 8
        bits -= nbits
        code = (buf >> bits) & ((1 << nbits) - 1)
        buf &= (1 << bits) - 1
        if code == 256:
            table = list(base)
            nbits = 9
            prev = None
            continue
        if code == 257:
            break
        if prev is None:
            entry = table[code]
        elif code < len(table):
            entry = table[code]
            table.append(prev + entry[:1])
        else:
            entry = prev + prev[:1]
            table.append(entry)
        out += entry
        prev = entry
        L = len(table)
        if L >= 2047:
            nbits = 12
        elif L >= 1023:
            nbits = 11
        elif L >= 511:
            nbits = 10
    return bytes(out)


def _packbits_decode(src):
    out = bytearray()
    i, n = 0, len(src)
    while i < n:
        h = src[i]
        i += 1
        if h < 128:
            out += src[i:i + h + 1]
            i += h + 1
        elif h > 128:
            out += src[i:i + 1] * (257 - h)
            i += 1
    return bytes(out)


def _tiff_pixels(data, e, tags):
    W = tags[256][0]
    H = tags[257][0]
    bps = tags.get(258, [1])[0]
    comp = tags.get(259, [1])[0]
    spp = tags.get(277, [1])[0]
    planar = tags.get(284, [1])[0]
    pred = tags.get(317, [1])[0]
    sfmt = tags.get(339, [1])[0]
    if bps not in (8, 16, 32, 64) or sfmt not in (1, 2, 3):
        raise NotImplementedError("TIFF sample format %d / %d bits" % (sfmt, bps))
    kind = {1: "u", 2: "i", 3: "f"}[sfmt]
    nb = bps // 8
    dt = np.dtype(e + kind + str(nb))
    cspp = 1 if planar == 2 else spp

    def decode(chunk, rows, cols):
        if comp == 1:
            raw = chunk
        elif comp in (8, 32946):
            raw = zlib.decompress(chunk)
        elif comp == 5:
            raw = _lzw_decode(chunk)
        elif comp == 32773:
            raw = _packbits_decode(chunk)
        else:
            raise NotImplementedError("TIFF compression type %d" % comp)
        need = rows * cols * cspp * nb
        if len(raw) < need:
            raw = raw + b"\0" * (need - len(raw))
        raw = raw[:need]
        if pred == 3:  # floating point predictor
            b = np.frombuffer(raw, np.uint8).reshape(rows, cols * nb, cspp) if cspp > 1 else \
                np.frombuffer(raw, np.uint8).reshape(rows, cols * nb, 1)
            b = np.cumsum(b, axis=1, dtype=np.uint8).reshape(rows, nb, cols * cspp)
            b = np.ascontiguousarray(b.transpose(0, 2, 1))
            arr = b.view(">" + kind + str(nb)).reshape(rows, cols, cspp)
        else:
            arr = np.frombuffer(raw, dt).reshape(rows, cols, cspp).astype(dt.newbyteorder("="))
            if pred == 2:
                arr = np.cumsum(arr, axis=1, dtype=arr.dtype)
        return arr[:, :, 0].astype(np.float32)

    if 322 in tags:  # tiled
        tw, tl = tags[322][0], tags[323][0]
        offs, cnts = tags[324], tags[325]
        across, down = -(-W // tw), -(-H // tl)
        out = np.zeros((down * tl, across * tw), np.float32)
        for t in range(across * down):
            r, c = divmod(t, across)
            if cnts[t] == 0:
                continue
            out[r * tl:(r + 1) * tl, c * tw:(c + 1) * tw] = decode(data[offs[t]:offs[t] + cnts[t]], tl, tw)
        return out[:H, :W]

    rps = min(tags.get(278, [H])[0], H)
    offs = tags[273]
    nstrips = -(-H // rps)
    cnts = tags.get(279)
    out = np.zeros((H, W), np.float32)
    for s in range(nstrips):
        rows = min(rps, H - s * rps)
        cnt = cnts[s] if cnts else rows * W * cspp * nb
        out[s * rps:s * rps + rows] = decode(data[offs[s]:offs[s] + cnt], rows, W)
    return out


def _geotiff_meta(tags, H):
    """Returns (dx_m, dy_m, nodata, note) - dx/dy None if the file has no georeferencing."""
    keys = {}
    gk = tags.get(34735)
    if gk and len(gk) >= 4:
        for k in range(gk[3]):
            kid, loc, cnt, val = gk[4 + 4 * k: 8 + 4 * k]
            if loc == 0:
                keys[kid] = val
    nodata = None
    if 42113 in tags:
        try:
            nodata = float(str(tags[42113]).strip())
        except ValueError:
            pass

    sx = sy = oy = None
    if 33550 in tags:
        sx, sy = abs(tags[33550][0]), abs(tags[33550][1])
    elif 34264 in tags:
        m = tags[34264]
        sx, sy = math.hypot(m[0], m[4]), math.hypot(m[1], m[5])
        oy = m[7]
    if 33922 in tags:
        tp = tags[33922]
        oy = tp[4] + tp[1] * (sy or 0)  # y at pixel row 0
    if not sx or not sy:
        return None, None, nodata, "no georeferencing", 1.0

    model = keys.get(1024)
    geographic = model == 2 or (model is None and sx < 0.01 and oy is not None and abs(oy) <= 90)
    vert_f = {9002: 0.3048, 9003: 1200.0 / 3937.0}.get(keys.get(4099), 1.0)
    if geographic:
        lat = (oy - sy * H / 2.0) if oy is not None else 0.0
        m_lon, m_lat = _meters_per_degree(lat)
        return sx * m_lon, sy * m_lat, nodata, "geographic (lat %.3f), %.6f x %.6f deg/px" % (lat, sx, sy), vert_f
    unit = keys.get(3076, 9001)
    f = {9001: 1.0, 9002: 0.3048, 9003: 1200.0 / 3937.0, 9036: 1000.0}.get(unit, 1.0)
    note = "projected, units code %d" % unit
    if vert_f != 1.0:
        note += ", vertical feet"
    return sx * f, sy * f, nodata, note, vert_f


def _load_geotiff(path, fallback_px):
    # 1) rasterio, if available (most robust)
    try:
        import rasterio  # noqa
        with rasterio.open(path) as ds:
            a = ds.read(1).astype(np.float32)
            t = ds.transform
            sx, sy = math.hypot(t.a, t.d), math.hypot(t.b, t.e)
            geo = bool(ds.crs and ds.crs.is_geographic)
            if geo:
                lat = ds.xy(ds.height / 2.0, ds.width / 2.0)[1]
                m_lon, m_lat = _meters_per_degree(lat)
                dx, dy = sx * m_lon, sy * m_lat
            elif ds.crs:
                try:
                    f = ds.crs.linear_units_factor[1]
                except Exception:
                    f = 1.0
                dx, dy = sx * f, sy * f
            else:
                dx = dy = fallback_px
            a = _fill_nodata(a, ds.nodata)
            return Heightfield(a, dx, dy, path, "rasterio")
    except ImportError:
        pass

    # 2) built-in reader
    with open(path, "rb") as fh:
        data = fh.read()
    e, tags = _tiff_parse(data)
    H = tags[257][0]
    dx, dy, nodata, note, vert_f = _geotiff_meta(tags, H)
    try:
        a = _tiff_pixels(data, e, tags)
    except NotImplementedError as exc:
        a = None
        for mod in ("tifffile", "PIL"):
            try:
                if mod == "tifffile":
                    import tifffile
                    a = np.asarray(tifffile.imread(path), dtype=np.float32)
                else:
                    from PIL import Image
                    a = np.asarray(Image.open(path), dtype=np.float32)
                if a.ndim == 3:
                    a = a[..., 0]
                break
            except Exception:
                a = None
        if a is None:
            raise RuntimeError("Could not decode this TIFF (%s). Re-save it as an uncompressed, LZW or "
                               "Deflate GeoTIFF, e.g.  gdal_translate -co COMPRESS=DEFLATE in.tif out.tif" % exc)
    a = _fill_nodata(a, nodata) * np.float32(vert_f)
    if dx is None:
        _log("GeoTIFF has no georeferencing - using the fallback pixel size of %g m." % fallback_px)
        dx = dy = fallback_px
    return Heightfield(a, dx, dy, path, note)


# =============================================================================
#  PNG read / write
# =============================================================================

def _png_header(data):
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("Not a PNG file.")
    w, h, bd, ct, _, _, il = struct.unpack(">IIBBBBB", data[16:29])
    return w, h, bd, ct, il


def _png_decode(data):
    """Pure-Python PNG decoder for 8/16-bit gray / gray+alpha / RGB / RGBA (non-interlaced)."""
    w, h, bd, ct, il = _png_header(data)
    if il:
        raise NotImplementedError("Interlaced PNGs are not supported - re-save without interlacing.")
    if ct == 3 or bd not in (8, 16):
        raise NotImplementedError("PNG must be 8 or 16-bit grayscale/RGB (not palette).")
    ch = {0: 1, 2: 3, 4: 2, 6: 4}[ct]
    pos, idat = 8, []
    while pos < len(data):
        ln, typ = struct.unpack(">I4s", data[pos:pos + 8])
        if typ == b"IDAT":
            idat.append(data[pos + 8:pos + 8 + ln])
        elif typ == b"IEND":
            break
        pos += 12 + ln
    bpp = ch * bd // 8
    stride = w * bpp
    raw = np.frombuffer(zlib.decompress(b"".join(idat)), np.uint8)[:h * (stride + 1)].reshape(h, stride + 1)
    out = np.zeros((h, stride), np.uint8)
    prior = np.zeros(stride, np.int32)
    slow_rows = 0
    for y in range(h):
        f = raw[y, 0]
        line = raw[y, 1:].astype(np.int32)
        if f == 0:
            rec = line
        elif f == 1:
            rec = np.cumsum(line.reshape(-1, bpp), axis=0).ravel() & 255
        elif f == 2:
            rec = (line + prior) & 255
        else:
            slow_rows += 1
            l, p = line.tolist(), prior.tolist()
            r = [0] * stride
            for x in range(stride):
                a = r[x - bpp] if x >= bpp else 0
                if f == 3:
                    r[x] = (l[x] + ((a + p[x]) >> 1)) & 255
                else:
                    b = p[x]
                    c = p[x - bpp] if x >= bpp else 0
                    pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                    pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                    r[x] = (l[x] + pr) & 255
            rec = np.array(r, np.int32)
        out[y] = rec
        prior = rec
    if bd == 16:
        img = out.view(">u2").reshape(h, w, ch)
    else:
        img = out.reshape(h, w, ch)
    return img[:, :, 0].astype(np.float32), (1 << bd) - 1


def _load_png(path, px_size, hmin, hmax):
    with open(path, "rb") as fh:
        data = fh.read()
    w, h, bd, ct, il = _png_header(data)
    a = None
    if ct in (0, 4) or bd == 8:  # Pillow keeps 16-bit precision for grayscale only
        try:
            from PIL import Image
            img = Image.open(path)
            a = np.asarray(img)
            if a.ndim == 3:
                a = a[..., 0]
            a = a.astype(np.float32)
        except ImportError:
            a = None
    if a is None:
        if h * w > 4e6:
            _log("Pillow not found - using the built-in PNG reader, this can take a while...")
        a, _ = _png_decode(data)
    maxv = float((1 << bd) - 1)
    a = np.float32(hmin) + a * np.float32((hmax - hmin) / maxv)
    if bd == 8:
        _log("Warning: 8-bit PNG - only 256 height steps, expect terracing. Use 16-bit if possible.")
    return Heightfield(a, px_size, px_size, path, "PNG %d-bit, %g..%g m" % (bd, hmin, hmax))


def _png_chunk(typ, payload):
    return struct.pack(">I", len(payload)) + typ + payload + struct.pack(">I", zlib.crc32(typ + payload) & 0xFFFFFFFF)


def write_png(path, arr):
    """arr: (h,w) or (h,w,3/4), uint8 or uint16."""
    arr = np.asarray(arr)
    h, w = arr.shape[:2]
    ch = 1 if arr.ndim == 2 else arr.shape[2]
    ct = {1: 0, 2: 4, 3: 2, 4: 6}[ch]
    bd = 16 if arr.dtype == np.uint16 else 8
    a = np.ascontiguousarray(arr.astype(">u2" if bd == 16 else np.uint8)).reshape(h, -1).view(np.uint8)
    prev = np.vstack([np.zeros((1, a.shape[1]), np.uint8), a[:-1]])
    filt = (a.astype(np.int16) - prev.astype(np.int16)).astype(np.uint8)  # PNG "Up" filter
    raw = np.hstack([np.full((h, 1), 2, np.uint8), filt]).tobytes()
    with open(path, "wb") as fh:
        fh.write(b"\x89PNG\r\n\x1a\n")
        fh.write(_png_chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, bd, ct, 0, 0, 0)))
        fh.write(_png_chunk(b"IDAT", zlib.compress(raw, 6)))
        fh.write(_png_chunk(b"IEND", b""))


def load_heightmap(path, fallback_pixel_size=1.0, png_height_min=0.0, png_height_max=500.0):
    ext = os.path.splitext(path)[1].lower()
    t0 = time.time()
    if ext in (".tif", ".tiff", ".gtif"):
        hf = _load_geotiff(path, fallback_pixel_size)
    elif ext == ".png":
        hf = _load_png(path, fallback_pixel_size, png_height_min, png_height_max)
    else:
        raise ValueError("Unsupported file type '%s' - use a GeoTIFF or a 16-bit PNG." % ext)
    H, W = hf.shape
    _log("Loaded %s: %d x %d px, pixel %.3f x %.3f m, heights %.1f .. %.1f m (%s) [%.1fs]"
         % (os.path.basename(path), W, H, hf.dx, hf.dy, float(hf.h.min()), float(hf.h.max()),
            hf.note, time.time() - t0))
    return hf


# =============================================================================
#  Image helpers
# =============================================================================

def _gauss_blur(img, sigma):
    if sigma <= 0.3:
        return img
    r = int(math.ceil(3 * sigma))
    x = np.arange(-r, r + 1, dtype=np.float32)
    k = np.exp(-x * x / (2 * sigma * sigma))
    k /= k.sum()
    H, W = img.shape
    p = np.pad(img, ((r, r), (0, 0)), mode="edge")
    tmp = np.zeros_like(img)
    for i in range(2 * r + 1):
        tmp += k[i] * p[i:i + H]
    p = np.pad(tmp, ((0, 0), (r, r)), mode="edge")
    out = np.zeros_like(img)
    for i in range(2 * r + 1):
        out += k[i] * p[:, i:i + W]
    return out


def _bilinear(img, py, px):
    H, W = img.shape[:2]
    py = np.clip(py, 0, H - 1)
    px = np.clip(px, 0, W - 1)
    y0 = np.floor(py).astype(np.int64)
    x0 = np.floor(px).astype(np.int64)
    y1 = np.minimum(y0 + 1, H - 1)
    x1 = np.minimum(x0 + 1, W - 1)
    fy = (py - y0).astype(np.float32)
    fx = (px - x0).astype(np.float32)
    top = img[y0, x0] * (1 - fx) + img[y0, x1] * fx
    bot = img[y1, x0] * (1 - fx) + img[y1, x1] * fx
    return top * (1 - fy) + bot * fy


def _normalize(v):
    n = np.sqrt((v * v).sum(axis=-1, keepdims=True))
    return v / np.maximum(n, 1e-12)


# =============================================================================
#  RTIN (Martini-style) error-driven triangulation
# =============================================================================

def _level_coords(L, T):
    """Corner coordinates (a, b = hypotenuse, c = right angle) of all RTIN triangles of level L."""
    ids = np.arange(1 << L, 1 << (L + 1), dtype=np.int64)
    odd = (ids & 1).astype(bool)
    ax = np.where(odd, 0, T)
    ay = ax.copy()
    bx = np.where(odd, T, 0)
    by = bx.copy()
    cx = np.where(odd, T, 0)
    cy = np.where(odd, 0, T)
    ids = ids >> 1
    for _ in range(L - 1):
        bit = (ids & 1).astype(bool)
        mx = (ax + bx) >> 1
        my = (ay + by) >> 1
        nax = np.where(bit, cx, bx)
        nay = np.where(bit, cy, by)
        nbx = np.where(bit, ax, cx)
        nby = np.where(bit, ay, cy)
        ax, ay, bx, by, cx, cy = nax, nay, nbx, nby, mx, my
        ids = ids >> 1
    return ax, ay, bx, by, cx, cy


def _martini_errors(grid, force_levels=0, force_hi=None, force_lo=None):
    """grid: (G,G) heights with G = 2^k + 1. Returns flat per-vertex errors.
    force_levels: triangles of level <= this are always split (keeps triangles inside chunks).
    force_hi: flat indices that always split. force_lo: flat indices that never split; the
    restriction is pushed down to every dependent triangle so the mesh stays crack-free."""
    G = grid.shape[0]
    T = G - 1
    hflat = grid.ravel().astype(np.float64)
    errors = np.zeros(G * G, np.float64)
    if force_hi is not None:
        errors[force_hi] = np.inf
    max_level = int(round(math.log(T * T, 2)))  # triangle ids 2 .. 2*T*T-1
    for L in range(max_level, 0, -1):
        ax, ay, bx, by, cx, cy = _level_coords(L, T)
        mx = (ax + bx) >> 1
        my = (ay + by) >> 1
        mid = my * G + mx
        interp = (hflat[ay * G + ax] + hflat[by * G + bx]) * 0.5
        np.maximum.at(errors, mid, np.abs(interp - hflat[mid]))
        if L < max_level:
            left = ((ay + cy) >> 1) * G + ((ax + cx) >> 1)
            right = ((by + cy) >> 1) * G + ((bx + cx) >> 1)
            np.maximum.at(errors, mid, np.maximum(errors[left], errors[right]))
        if L <= force_levels:
            errors[mid] = np.inf
    if force_lo is not None and len(force_lo):
        errors[force_lo] = -1.0
        for L in range(1, max_level):  # top-down: a child may never need more than its parents
            ax, ay, bx, by, cx, cy = _level_coords(L, T)
            mid = ((ay + by) >> 1) * G + ((ax + bx) >> 1)
            v = errors[mid]
            np.minimum.at(errors, ((ay + cy) >> 1) * G + ((ax + cx) >> 1), v)
            np.minimum.at(errors, ((by + cy) >> 1) * G + ((bx + cx) >> 1), v)
    return errors


def rtin_errors(grid, chunks=1, edge_step=0):
    """Errors with chunk forcing and optional edge locking.
    edge_step > 0: along chunk borders and the terrain edge, vertices sit exactly every
    edge_step grid cells at EVERY detail level, so chunks / LODs always meet without cracks."""
    G = grid.shape[0]
    T = G - 1
    m = int(round(math.log(chunks, 2))) if chunks > 1 else 0
    cs = T // max(chunks, 1)
    hi = lo = None
    if edge_step and edge_step > 0:
        s = 1 << int(round(math.log(max(2, edge_step), 2)))
        s = max(2, min(s, cs // 2 if chunks > 1 else cs))
        lines = np.arange(0, T + 1, cs)
        p = np.arange(0, G, s)
        q = np.arange(s // 2, T, s)  # centres of the length-s edge pieces: never split
        hi_list, lo_list = [], []
        for X in lines:
            hi_list += [p * G + X, X * G + p]
            lo_list += [q * G + X, X * G + q]
        hi = np.unique(np.concatenate(hi_list))
        lo = np.setdiff1d(np.unique(np.concatenate(lo_list)), hi)
    return _martini_errors(grid, 2 * m, hi, lo)


def _martini_triangles(errors, G, max_error, count_only=False, limit=None):
    T = G - 1
    err = errors
    stack = [(0, 0, T, T, T, 0), (T, T, 0, 0, 0, T)]
    tris = []
    count = 0
    while stack:
        ax, ay, bx, by, cx, cy = stack.pop()
        mx = (ax + bx) >> 1
        my = (ay + by) >> 1
        if abs(ax - cx) + abs(ay - cy) > 1 and err[my * G + mx] > max_error:
            stack.append((cx, cy, ax, ay, mx, my))
            stack.append((bx, by, cx, cy, mx, my))
        else:
            count += 1
            if limit and count > limit:
                return count
            if not count_only:
                tris.append((ay * G + ax, by * G + bx, cy * G + cx))
    return count if count_only else tris


def _error_for_target(errors, G, target):
    finite = errors[np.isfinite(errors)]
    lo, hi = 0.0, float(finite.max()) if finite.size else 1.0
    best = hi
    for _ in range(24):
        midv = 0.5 * (lo + hi)
        c = _martini_triangles(errors, G, midv, count_only=True, limit=target)
        if c > target:
            lo = midv
        else:
            best = midv
            hi = midv
    return best


# =============================================================================
#  Frame (world placement) and height sampling
# =============================================================================

def make_frame(hf, mesh_grid=513, world_scale=1.0, height_exaggeration=1.0,
               base_at_zero=True, center=True, snap=0.0):
    G = int(mesh_grid)
    if G < 3 or ((G - 1) & (G - 2)) != 0:
        raise ValueError("Mesh grid must be 2^n + 1 (129, 257, 513, 1025, 2049).")
    H, W = hf.shape
    ext_x = (W - 1) * hf.dx * world_scale
    ext_z = (H - 1) * hf.dy * world_scale
    if snap and snap > 0:
        cx = max(snap, round(ext_x / (G - 1) / snap) * snap)
        cz = max(snap, round(ext_z / (G - 1) / snap) * snap)
        _log("Grid snap %.3g m: cell %.3f x %.3f m -> %.3f x %.3f m (horizontal scale %.2f%% / %.2f%%)"
             % (snap, ext_x / (G - 1), ext_z / (G - 1), cx, cz,
                100.0 * cx * (G - 1) / ext_x, 100.0 * cz * (G - 1) / ext_z))
        ext_x, ext_z = cx * (G - 1), cz * (G - 1)
    hmul = world_scale * height_exaggeration
    base = float(hf.h.min()) * hmul if base_at_zero else 0.0
    return {"G": G, "ext_x": ext_x, "ext_z": ext_z, "hmul": hmul, "base": base,
            "x0": -ext_x / 2.0 if center else 0.0, "z0": -ext_z / 2.0 if center else 0.0,
            "dxw": ext_x / (W - 1), "dzw": ext_z / (H - 1)}


def scaled_heights(hf, fr):
    """Heights exactly as they end up on the mesh (metres, Y)."""
    return hf.h * np.float32(fr["hmul"]) - np.float32(fr["base"])


def sample_grid(hf, fr):
    G = fr["G"]
    H, W = hf.shape
    h = scaled_heights(hf, fr)
    factor = max((W - 1) / (G - 1.0), (H - 1) / (G - 1.0))
    src = _gauss_blur(h, 0.5 * factor) if factor > 1.5 else h
    gy = np.linspace(0, H - 1, G)
    gx = np.linspace(0, W - 1, G)
    return _bilinear(src, gy[:, None], gx[None, :]).astype(np.float64)


def texture_size(shape, out_size, multiple=1):
    H, W = shape
    if out_size and out_size > 0:
        if W >= H:
            OW, OH = int(out_size), max(1, int(round(out_size * H / float(W))))
        else:
            OW, OH = max(1, int(round(out_size * W / float(H)))), int(out_size)
    else:
        OW, OH = W, H
    m = max(1, int(multiple))
    return -(-OW // m) * m, -(-OH // m) * m


def _texel_sample(img, size_wh):
    """Sample a DEM-resolution image at texture texel centres (matches the mesh UVs)."""
    H, W = img.shape
    OW, OH = size_wh
    factor = max(W / float(OW), H / float(OH))
    if factor > 1.5:
        img = _gauss_blur(img, 0.5 * factor)
    py = (np.arange(OH, dtype=np.float64) + 0.5) / OH * (H - 1)
    px = (np.arange(OW, dtype=np.float64) + 0.5) / OW * (W - 1)
    return _bilinear(img, py[:, None], px[None, :]).astype(np.float32)


def compute_height_texture(hf, fr, size_wh):
    """Heights in metres (= mesh Y) at the texel centres of the normal map."""
    return _texel_sample(scaled_heights(hf, fr), size_wh)


# =============================================================================
#  Meshes: build, chunk, skirts / base
# =============================================================================

def build_mesh(tris, grid, fr):
    G = fr["G"]
    tris = np.asarray(tris, np.int64).reshape(-1, 3)
    uniq, inv = np.unique(tris.ravel(), return_inverse=True)
    vy, vx = uniq // G, uniq % G
    X = fr["x0"] + vx / (G - 1.0) * fr["ext_x"]
    Z = fr["z0"] + vy / (G - 1.0) * fr["ext_z"]
    Y = grid.ravel()[uniq]
    P = np.stack([X, Y, Z], axis=1)
    UV = np.stack([vx / (G - 1.0), 1.0 - vy / (G - 1.0)], axis=1)
    F = inv.reshape(-1, 3).copy()
    n = np.cross(P[F[:, 1]] - P[F[:, 0]], P[F[:, 2]] - P[F[:, 0]])
    flip = n[:, 1] < 0  # every face points up (+Y)
    F[flip, 1], F[flip, 2] = F[flip, 2].copy(), F[flip, 1].copy()
    return {"positions": P, "uvs": UV, "faces": F,
            "gx": vx.astype(np.float64), "gy": vy.astype(np.float64)}


def _subset(mesh, face_sel):
    F = mesh["faces"][face_sel]
    u, inv = np.unique(F.ravel(), return_inverse=True)
    out = {k: mesh[k][u] for k in ("positions", "uvs", "gx", "gy")}
    out["faces"] = inv.reshape(-1, 3)
    return out


def split_chunks(mesh, n, G, per_chunk_uv=False):
    """Split by chunk squares. Triangles never cross chunk borders (forced in rtin_errors)."""
    if n <= 1:
        m = dict(mesh)
        m["ij"] = (0, 0)
        m["rect"] = (0.0, 0.0, G - 1.0, G - 1.0)
        return [m]
    cs = (G - 1.0) / n
    F = mesh["faces"]
    cxg = mesh["gx"][F].mean(axis=1)
    cyg = mesh["gy"][F].mean(axis=1)
    ci = np.minimum((cxg // cs).astype(int), n - 1)
    cj = np.minimum((cyg // cs).astype(int), n - 1)
    chunks = []
    for j in range(n):
        for i in range(n):
            sel = (ci == i) & (cj == j)
            if not sel.any():
                continue
            c = _subset(mesh, sel)
            c["ij"] = (i, j)
            c["rect"] = (i * cs, j * cs, (i + 1) * cs, (j + 1) * cs)
            if per_chunk_uv:
                c["uvs"] = np.stack([(c["gx"] - i * cs) / cs, 1.0 - (c["gy"] - j * cs) / cs], axis=1)
            chunks.append(c)
    return chunks


def _uv_for(mesh, gx, gy, G):
    """UV of new vertices at grid coords, consistent with the mesh's UV mode."""
    x0, y0, x1, y1 = mesh.get("rect", (0.0, 0.0, G - 1.0, G - 1.0))
    if mesh.get("per_chunk_uv"):
        return np.stack([(gx - x0) / (x1 - x0), 1.0 - (gy - y0) / (y1 - y0)], axis=1)
    return np.stack([gx / (G - 1.0), 1.0 - gy / (G - 1.0)], axis=1)


def add_walls(mesh, G, fr, mode="skirt", depth=10.0):
    """mode 'skirt': walls hanging `depth` m below every chunk border (hides LOD / chunk cracks).
       mode 'base' : walls on the outer terrain edge down to a flat floor (lowest point - depth)
                     plus a bottom cap, so the whole terrain is a solid block."""
    P, F = mesh["positions"], mesh["faces"]
    nF = len(F)
    e = np.concatenate([F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]])
    tri = np.concatenate([np.arange(nF)] * 3)
    key = np.sort(e, axis=1)
    _, first, counts = np.unique(key[:, 0] * (len(P) + 1) + key[:, 1], return_index=True, return_counts=True)
    bsel = first[counts == 1]
    a, b, t = e[bsel, 0], e[bsel, 1], tri[bsel]
    gx, gy = mesh["gx"], mesh["gy"]
    T = G - 1.0
    if mode == "base":
        outer = (((gx[a] == 0) & (gx[b] == 0)) | ((gx[a] == T) & (gx[b] == T)) |
                 ((gy[a] == 0) & (gy[b] == 0)) | ((gy[a] == T) & (gy[b] == T)))
        a, b, t = a[outer], b[outer], t[outer]
    floor_y = fr.get("floor_y", -depth)
    newP = [P]
    newUV = [mesh["uvs"]]
    newgx, newgy = [gx], [gy]
    faces = [F]
    nv = len(P)
    low = {}
    if len(a):
        bv = np.unique(np.concatenate([a, b]))
        lowP = P[bv].copy()
        lowP[:, 1] = (lowP[:, 1] - depth) if mode == "skirt" else floor_y
        lidx = nv + np.arange(len(bv))
        lut = np.full(nv, -1, np.int64)
        lut[bv] = lidx
        la, lb = lut[a], lut[b]
        t1 = np.stack([a, b, lb], axis=1)
        t2 = np.stack([a, lb, la], axis=1)
        allP = np.vstack([P, lowP])
        cen = P[F[t]].mean(axis=1)
        outward = (P[a] + P[b]) * 0.5 - cen
        nrm = np.cross(allP[t1[:, 1]] - allP[t1[:, 0]], allP[t1[:, 2]] - allP[t1[:, 0]])
        flip = (nrm[:, 0] * outward[:, 0] + nrm[:, 2] * outward[:, 2]) < 0
        for tt in (t1, t2):
            tt[flip, 1], tt[flip, 2] = tt[flip, 2].copy(), tt[flip, 1].copy()
        newP.append(lowP)
        newUV.append(mesh["uvs"][bv])
        newgx.append(gx[bv])
        newgy.append(gy[bv])
        faces += [t1, t2]
        low = dict(zip(bv.tolist(), lidx.tolist()))
        nv += len(bv)

    if mode == "base":
        # bottom cap: fan from the chunk centre through the perimeter points
        x0, y0, x1, y1 = mesh.get("rect", (0.0, 0.0, T, T))
        pts_g = [(gx[v], gy[v], li) for v, li in low.items()]
        have = set((round(p[0], 6), round(p[1], 6)) for p in pts_g)
        extra = [(cx_, cy_) for cx_, cy_ in ((x0, y0), (x1, y0), (x1, y1), (x0, y1))
                 if (round(cx_, 6), round(cy_, 6)) not in have]
        allpts = [(p[0], p[1]) for p in pts_g] + extra + [((x0 + x1) / 2.0, (y0 + y1) / 2.0)]
        add_g = np.array(extra + [((x0 + x1) / 2.0, (y0 + y1) / 2.0)], np.float64).reshape(-1, 2)
        addP = np.stack([fr["x0"] + add_g[:, 0] / T * fr["ext_x"], np.full(len(add_g), floor_y),
                         fr["z0"] + add_g[:, 1] / T * fr["ext_z"]], axis=1)
        add_idx = list(range(nv, nv + len(add_g)))
        newP.append(addP)
        newUV.append(_uv_for(mesh, add_g[:, 0], add_g[:, 1], G))
        newgx.append(add_g[:, 0])
        newgy.append(add_g[:, 1])
        idx = [p[2] for p in pts_g] + add_idx[:-1]
        center_i = add_idx[-1]
        cxm, cym = (x0 + x1) / 2.0, (y0 + y1) / 2.0
        ang = [math.atan2(p[1] - cym, p[0] - cxm) for p in allpts[:-1]]
        order = np.argsort(ang)
        ring = [idx[k] for k in order]
        cap = np.array([(center_i, ring[k], ring[(k + 1) % len(ring)]) for k in range(len(ring))], np.int64)
        allP = np.vstack(newP)
        nrm = np.cross(allP[cap[:, 1]] - allP[cap[:, 0]], allP[cap[:, 2]] - allP[cap[:, 0]])
        flip = nrm[:, 1] > 0  # bottom faces point down
        cap[flip, 1], cap[flip, 2] = cap[flip, 2].copy(), cap[flip, 1].copy()
        faces.append(cap)

    out = dict(mesh)
    out["positions"] = np.vstack(newP)
    out["uvs"] = np.vstack(newUV)
    out["gx"] = np.concatenate(newgx)
    out["gy"] = np.concatenate(newgy)
    out["faces"] = np.vstack(faces)
    return out


# =============================================================================
#  Texture maps
# =============================================================================

def compute_normal_map(hf, fr, mesh, size_wh, strength=1.0, blur=0.0, faceted=True):
    """Tangent-space normal map (OpenGL / Y+), matched to the low-poly `mesh` (global UVs)."""
    t0 = time.time()
    H, W = hf.shape
    OW, OH = size_wh
    h = scaled_heights(hf, fr)
    factor = max(W / float(OW), H / float(OH))
    sigma = math.sqrt(blur ** 2 + ((0.5 * factor) ** 2 if factor > 1.5 else 0.0))
    hb = _gauss_blur(h, sigma)
    dhdz, dhdx = np.gradient(hb, fr["dzw"], fr["dxw"])
    py = (np.arange(OH, dtype=np.float64) + 0.5) / OH * (H - 1)
    px = (np.arange(OW, dtype=np.float64) + 0.5) / OW * (W - 1)
    sx = _bilinear(dhdx, py[:, None], px[None, :])
    sz = _bilinear(dhdz, py[:, None], px[None, :])
    del hb, dhdx, dhdz
    Nh = _normalize(np.stack([-sx, np.ones_like(sx), -sz], axis=-1).astype(np.float32))
    del sx, sz

    P, UV, F = mesh["positions"], mesh["uvs"], mesh["faces"]
    fnr = np.cross(P[F[:, 1]] - P[F[:, 0]], P[F[:, 2]] - P[F[:, 0]])
    fn = _normalize(fnr).astype(np.float32)
    if not faceted:
        vn = np.zeros_like(P)
        for k in range(3):
            np.add.at(vn, F[:, k], fnr)
        vn = _normalize(vn).astype(np.float32)

    face = np.zeros((OH, OW, 3), np.float32)
    face[..., 1] = 1.0
    base = face if faceted else face.copy()
    tx = (UV[:, 0] * OW - 0.5).tolist()
    ty = ((1.0 - UV[:, 1]) * OH - 0.5).tolist()
    colf = np.arange(OW, dtype=np.float64)
    rowf = np.arange(OH, dtype=np.float64)
    eps = 1e-6
    for t, (a, b, c) in enumerate(F.tolist()):
        x0, y0, x1, y1, x2, y2 = tx[a], ty[a], tx[b], ty[b], tx[c], ty[c]
        j0 = max(0, int(math.ceil(min(x0, x1, x2) - eps)))
        j1 = min(OW - 1, int(math.floor(max(x0, x1, x2) + eps)))
        i0 = max(0, int(math.ceil(min(y0, y1, y2) - eps)))
        i1 = min(OH - 1, int(math.floor(max(y0, y1, y2) + eps)))
        if j0 > j1 or i0 > i1:
            continue
        d = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2)
        if abs(d) < 1e-12:
            continue
        X = colf[None, j0:j1 + 1] - x2
        Y = rowf[i0:i1 + 1, None] - y2
        w0 = ((y1 - y2) * X + (x2 - x1) * Y) / d
        w1 = ((y2 - y0) * X + (x0 - x2) * Y) / d
        w2 = 1.0 - w0 - w1
        ins = (w0 >= -eps) & (w1 >= -eps) & (w2 >= -eps)
        if not ins.any():
            continue
        face[i0:i1 + 1, j0:j1 + 1][ins] = fn[t]
        if not faceted:
            base[i0:i1 + 1, j0:j1 + 1][ins] = (w0[ins][:, None] * vn[a] + w1[ins][:, None] * vn[b]
                                               + w2[ins][:, None] * vn[c])
    N = _normalize(base)

    fy = np.maximum(face[..., 1], 1e-4)
    Tu = np.stack([np.ones_like(fy), -face[..., 0] / fy, np.zeros_like(fy)], axis=-1)  # dP/du
    T = _normalize(Tu - N * (N * Tu).sum(-1, keepdims=True))
    C = np.cross(N, T)
    dPdv = np.stack([np.zeros_like(fy), face[..., 2] / fy, -np.ones_like(fy)], axis=-1)
    sign = np.where((C * dPdv).sum(-1, keepdims=True) >= 0, 1.0, -1.0).astype(np.float32)
    B = C * sign
    nt = np.stack([(Nh * T).sum(-1), (Nh * B).sum(-1), (Nh * N).sum(-1)], axis=-1)
    if strength != 1.0:
        nt[..., 0] *= strength
        nt[..., 1] *= strength
    nt[..., 2] = np.maximum(nt[..., 2], 0.0)
    nt = _normalize(nt)
    _log("Normal map %d x %d [%.1fs]" % (OW, OH, time.time() - t0))
    return nt


def _shifted(img, oy, ox):
    H, W = img.shape
    rows = np.clip(np.arange(H) + oy, 0, H - 1)
    cols = np.clip(np.arange(W) + ox, 0, W - 1)
    return img[rows][:, cols]


def compute_ao(htex, px_x, px_z, radius=100.0, directions=8, steps=12):
    """Horizon-based ambient occlusion from the height texture. 1 = open sky, 0 = fully occluded."""
    H, W = htex.shape
    rpx = max(1.5, radius / min(px_x, px_z))
    dists = np.unique(np.round(np.geomspace(1.0, rpx, steps), 3))
    occl = np.zeros_like(htex)
    for k in range(directions):
        a = 2 * math.pi * k / directions
        ca, sa = math.cos(a), math.sin(a)
        best = np.zeros_like(htex)
        seen = set()
        for d in dists:
            ox, oy = int(round(d * ca)), int(round(d * sa))
            if (ox, oy) in seen or (ox == 0 and oy == 0):
                continue
            seen.add((ox, oy))
            dh = _shifted(htex, oy, ox) - htex
            dist = math.hypot(ox * px_x, oy * px_z)
            best = np.maximum(best, dh / np.sqrt(dh * dh + dist * dist))
        occl += best
    return np.clip(1.0 - occl / directions, 0.0, 1.0)


def compute_masks(htex, fr, ao_radius=100.0):
    """RGBA mask: R = slope (0 flat .. 1 vertical), G = curvature (0.5 flat, >0.5 ridges,
    <0.5 valleys), B = height (0 lowest .. 1 highest), A = ambient occlusion."""
    t0 = time.time()
    OH, OW = htex.shape
    px_x, px_z = fr["ext_x"] / OW, fr["ext_z"] / OH
    gz, gx = np.gradient(htex, px_z, px_x)
    slope = np.arctan(np.hypot(gx, gz)) / (math.pi / 2)
    hs = _gauss_blur(htex, 1.5)
    lap = (np.gradient(np.gradient(hs, px_x, axis=1), px_x, axis=1) +
           np.gradient(np.gradient(hs, px_z, axis=0), px_z, axis=0))
    conv = -lap
    s = float(np.percentile(np.abs(conv), 98)) or 1.0
    curv = np.tanh(conv / s * 1.5) * 0.5 + 0.5
    lo, hi = float(htex.min()), float(htex.max())
    height = (htex - lo) / max(hi - lo, 1e-6)
    ao = compute_ao(htex, px_x, px_z, ao_radius)
    _log("Masks (slope, curvature, height, AO r=%.0f m) [%.1fs]" % (ao_radius, time.time() - t0))
    return np.stack([slope, curv, height, ao], axis=-1).astype(np.float32)


def compute_cavity(htex, fr, radius=5.0, contrast=1.0):
    """Cavity map: 0.5 = neutral, darker in cracks / crevices / gullies, brighter on edges,
    ridges and rock tops. `radius` (metres) sets the size of features it picks up."""
    t0 = time.time()
    OH, OW = htex.shape
    px = min(fr["ext_x"] / OW, fr["ext_z"] / OH)  # metres per texel
    s = max(0.7, radius / px)
    h = htex.astype(np.float32)
    c = (h - _gauss_blur(h, s)) + 0.5 * (h - _gauss_blur(h, 2.0 * s))  # two scales: fine + broader
    scale = float(np.percentile(np.abs(c), 99)) or 1.0
    out = 0.5 + 0.5 * np.tanh(c / scale * 1.5 * contrast)
    if radius / px < 0.7:
        _log("Note: cavity radius %.2f m is smaller than a texel (%.2f m) - raise the radius or "
             "the texture size." % (radius, px))
    _log("Cavity map (radius %.1f m) [%.1fs]" % (radius, time.time() - t0))
    return out.astype(np.float32)


def compute_flow(htex, max_res=1024):
    """Flow accumulation (D8) - bright where water would collect (rivers, gullies). 0..1, log scaled."""
    t0 = time.time()
    OH, OW = htex.shape
    f = min(1.0, max_res / float(max(OH, OW)))
    sw, sh = max(8, int(OW * f)), max(8, int(OH * f))
    h = _texel_sample(htex, (sw, sh)) if f < 1.0 else htex.copy()
    h = _gauss_blur(h, 1.0).astype(np.float64)
    H, W = h.shape
    pad = np.pad(h, 1, mode="constant", constant_values=np.inf)
    best = np.zeros_like(h)
    rec = np.full(h.shape, -1, np.int64)
    rr, cc = np.mgrid[0:H, 0:W]
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            if dy == 0 and dx == 0:
                continue
            nb = pad[1 + dy:1 + dy + H, 1 + dx:1 + dx + W]
            s = (h - nb) / math.hypot(dx, dy)
            better = s > best
            best = np.where(better, s, best)
            rec = np.where(better, (rr + dy) * W + (cc + dx), rec)
    order = np.argsort(-h.ravel(), kind="stable").tolist()
    recl = rec.ravel().tolist()
    acc = [1.0] * (H * W)
    for i in order:
        r = recl[i]
        if r >= 0:
            acc[r] += acc[i]
    acc = np.log(np.array(acc).reshape(H, W))
    acc /= max(acc.max(), 1e-6)
    out = acc.astype(np.float32)
    if (W, H) != (OW, OH):
        py = (np.arange(OH) + 0.5) / OH * H - 0.5
        px = (np.arange(OW) + 0.5) / OW * W - 0.5
        out = _bilinear(out, py[:, None], px[None, :])
    _log("Flow map [%.1fs]" % (time.time() - t0))
    return np.clip(out, 0, 1)


def _to8(img):
    return np.round(np.clip(img, 0, 1) * 255).astype(np.uint8)


def encode_normal_map(nt, directx=False, bits=8):
    v = nt.copy()
    if directx:
        v[..., 1] *= -1.0  # DirectX = green flipped (Y-)
    v = np.clip(v * 0.5 + 0.5, 0.0, 1.0)
    if bits == 16:
        return np.round(v * 65535).astype(np.uint16)
    return np.round(v * 255).astype(np.uint8)

def write_exr(path, img, channels="R"):
    """32-bit float OpenEXR (scanline, ZIP compression). img: (h, w) float.
    channels: "R"   - single R channel (Godot imports it as a 1-channel RF float texture)
              "Y"   - single luminance channel (the standard grayscale EXR; Nuke, Photoshop...)
              "RGB" - height copied into R, G and B for apps that expect colour."""
    img = np.ascontiguousarray(img, dtype="<f4")
    h, w = img.shape
    names = {"R": ["R"], "Y": ["Y"], "RGB": ["B", "G", "R"]}[channels]  # must be alphabetical
    rgb = len(names) > 1

    def attr(name, typ, payload):
        return name.encode() + b"\0" + typ.encode() + b"\0" + struct.pack("<i", len(payload)) + payload

    chlist = b"".join(n.encode() + b"\0" + struct.pack("<iB3xii", 2, 0, 1, 1) for n in names) + b"\0"
    header = (struct.pack("<ii", 20000630, 2)
              + attr("channels", "chlist", chlist)
              + attr("compression", "compression", b"\x03")  # ZIP, 16 scanlines per block
              + attr("dataWindow", "box2i", struct.pack("<iiii", 0, 0, w - 1, h - 1))
              + attr("displayWindow", "box2i", struct.pack("<iiii", 0, 0, w - 1, h - 1))
              + attr("lineOrder", "lineOrder", b"\x00")
              + attr("pixelAspectRatio", "float", struct.pack("<f", 1.0))
              + attr("screenWindowCenter", "v2f", struct.pack("<ff", 0.0, 0.0))
              + attr("screenWindowWidth", "float", struct.pack("<f", 1.0))
              + b"\0")
    blocks = []
    for y0 in range(0, h, 16):
        rows = img[y0:y0 + 16]
        # per scanline: each channel's pixels in turn
        per_line = np.concatenate([rows] * len(names), axis=1) if rgb else rows
        raw = np.ascontiguousarray(per_line).view(np.uint8).ravel()
        inter = np.concatenate([raw[0::2], raw[1::2]])  # byte interleave
        pred = inter.astype(np.int16)
        pred[1:] = (inter[1:].astype(np.int16) - inter[:-1].astype(np.int16) + 128) & 255
        comp = zlib.compress(pred.astype(np.uint8).tobytes(), 6)
        data = comp if len(comp) < raw.size else raw.tobytes()
        blocks.append(struct.pack("<ii", y0, len(data)) + data)
    pos = len(header) + 8 * len(blocks)
    table = []
    for b in blocks:
        table.append(struct.pack("<Q", pos))
        pos += len(b)
    with open(path, "wb") as fh:
        fh.write(header)
        fh.write(b"".join(table))
        fh.write(b"".join(blocks))



def write_obj(path, pieces):
    """pieces: list of (name, mesh). Writes one OBJ (metres) with an object per piece."""
    with open(path, "w") as fh:
        fh.write("# Simply Terrain\n")
        off = 0
        for name, mesh in pieces:
            P, UV, F = mesh["positions"], mesh["uvs"], mesh["faces"] + 1 + off
            fh.write("o %s\n" % name)
            fh.write("".join("v %.4f %.4f %.4f\n" % tuple(p) for p in P))
            fh.write("".join("vt %.6f %.6f\n" % tuple(u) for u in UV))
            fh.write("".join("f %d/%d %d/%d %d/%d\n" % (a, a, b, b, c, c) for a, b, c in F))
            off += len(P)


# =============================================================================
#  Flattening along curves (roads, tracks) and inside closed curves (pads, plots)
# =============================================================================

def _smoothstep(x):
    x = np.clip(x, 0.0, 1.0)
    return x * x * (3.0 - 2.0 * x)


def _smooth1d(a, sigma):
    if sigma <= 0.3 or len(a) < 3:
        return a
    r = int(math.ceil(3 * sigma))
    x = np.arange(-r, r + 1, dtype=np.float64)
    k = np.exp(-x * x / (2 * sigma * sigma))
    k /= k.sum()
    return np.convolve(np.pad(a, r, mode="edge"), k, mode="valid")


def apply_flatten(hf, fr, curves, width=8.0, falloff=15.0, height_mode="terrain", smooth=60.0):
    """Returns a new Heightfield with the terrain flattened along / inside the curves.

    curves: list of {"name", "points": [(x, y, z) metres, in terrain space], "closed": bool}
      open curve   -> road: a flat strip `width` m wide, blending back over `falloff` m.
                      height_mode "terrain": follows the terrain, smoothed over `smooth` m
                      along the curve (no bumps, no side tilt); "curve": uses the curve's Y.
      closed curve -> pad: everything inside is flat (average terrain height inside, or the
                      curve's average Y), blending back over `falloff` m outside.
    Everything downstream (mesh, normal map, EXR, masks) is built from the flattened heights."""
    if not curves:
        return hf
    t0 = time.time()
    h = scaled_heights(hf, fr).astype(np.float64)
    H, W = h.shape
    mx, mz = fr["dxw"], fr["dzw"]  # metres per pixel
    falloff = max(float(falloff), 1e-3)
    half = max(float(width), 0.0) / 2.0
    if 0 < width < 2.5 * max(mx, mz):
        _log("Note: road width %.1f m is under ~2.5 heightmap pixels (%.1f m) - the flat strip will be "
             "soft. Use a finer heightmap/crop or a wider road." % (width, max(mx, mz)))
    done = 0
    for c in curves:
        P = np.asarray(c.get("points", []), np.float64).reshape(-1, 3)
        if len(P) < 2:
            continue
        u = (P[:, 0] - fr["x0"]) / mx  # pixel coordinates
        v = (P[:, 2] - fr["z0"]) / mz
        closed = bool(c.get("closed")) and len(P) >= 3
        reach = (falloff if closed else half + falloff)
        j0 = max(0, int(math.floor(u.min() - reach / mx)))
        j1 = min(W - 1, int(math.ceil(u.max() + reach / mx)))
        i0 = max(0, int(math.floor(v.min() - reach / mz)))
        i1 = min(H - 1, int(math.ceil(v.max() + reach / mz)))
        if j0 > j1 or i0 > i1:
            _log("Curve %s is outside the terrain - skipped." % c.get("name", "?"))
            continue
        X = np.arange(j0, j1 + 1, dtype=np.float64)[None, :] * mx  # metres, pixel grid
        Z = np.arange(i0, i1 + 1, dtype=np.float64)[:, None] * mz
        sub = h[i0:i1 + 1, j0:j1 + 1]
        pu, pv = u * mx, v * mz
        if closed:
            if np.hypot(pu[0] - pu[-1], pv[0] - pv[-1]) > 1e-6:
                pu, pv, P = np.append(pu, pu[0]), np.append(pv, pv[0]), np.vstack([P, P[:1]])
            inside = np.zeros(sub.shape, bool)
            dist = np.full(sub.shape, np.inf)
            for k in range(len(pu) - 1):
                ax, az, bx, bz = pu[k], pv[k], pu[k + 1], pv[k + 1]
                cond = (az > Z) != (bz > Z)
                xi = ax + (Z - az) * (bx - ax) / ((bz - az) if bz != az else 1e-12)
                inside ^= cond & (X < xi)
                dx, dz = bx - ax, bz - az
                L2 = dx * dx + dz * dz or 1e-12
                t = np.clip(((X - ax) * dx + (Z - az) * dz) / L2, 0, 1)
                dist = np.minimum(dist, np.hypot(X - (ax + t * dx), Z - (az + t * dz)))
            if height_mode == "curve":
                target = float(P[:, 1].mean())
            elif inside.any():
                target = float(sub[inside].mean())
            else:
                target = float(_bilinear(h, v, u).mean())
            w = np.where(inside, 1.0, _smoothstep(1.0 - dist / falloff))
            sub += (target - sub) * w
            _log("Pad %s flattened at %.2f m" % (c.get("name", "?"), target))
        else:
            if height_mode == "curve":
                hs = P[:, 1].copy()
            else:
                hs = _bilinear(h, v, u).astype(np.float64)
                seg = np.hypot(np.diff(pu), np.diff(pv))
                step = float(seg.mean()) if len(seg) else 1.0
                hs = _smooth1d(hs, smooth / max(step, 1e-6))
            best_d = np.full(sub.shape, np.inf)
            best_h = np.zeros(sub.shape)
            for k in range(len(pu) - 1):
                ax, az, bx, bz = pu[k], pv[k], pu[k + 1], pv[k + 1]
                ja = max(0, int(math.floor((min(ax, bx) - reach) / mx)) - j0)
                jb = min(j1 - j0, int(math.ceil((max(ax, bx) + reach) / mx)) - j0)
                ia = max(0, int(math.floor((min(az, bz) - reach) / mz)) - i0)
                ib = min(i1 - i0, int(math.ceil((max(az, bz) + reach) / mz)) - i0)
                if ja > jb or ia > ib:
                    continue
                Xs, Zs = X[:, ja:jb + 1], Z[ia:ib + 1, :]
                dx, dz = bx - ax, bz - az
                L2 = dx * dx + dz * dz or 1e-12
                t = np.clip(((Xs - ax) * dx + (Zs - az) * dz) / L2, 0, 1)
                d = np.hypot(Xs - (ax + t * dx), Zs - (az + t * dz))
                bd = best_d[ia:ib + 1, ja:jb + 1]
                bh = best_h[ia:ib + 1, ja:jb + 1]
                upd = d < bd
                bd[upd] = d[upd]
                bh[upd] = (hs[k] + t * (hs[k + 1] - hs[k]))[upd]
            w = np.where(best_d <= half, 1.0, _smoothstep(1.0 - (best_d - half) / falloff))
            w[~np.isfinite(best_d)] = 0.0
            sub += (best_h - sub) * w
            _log("Road %s flattened (%.1f m wide, %d points)" % (c.get("name", "?"), width, len(P)))
        done += 1
    if not done:
        return hf
    raw = ((h + fr["base"]) / fr["hmul"]).astype(np.float32)
    _log("Flattened %d curve(s) [%.1fs]" % (done, time.time() - t0))
    return Heightfield(raw, hf.dx, hf.dy, hf.source, hf.note + " flattened")


# =============================================================================
#  Options, caching, preview
# =============================================================================

DEFAULTS = dict(
    name="terrain", out_dir="", crop=(0, 0, 0, 0),
    fallback_pixel_size=1.0, png_height_min=0.0, png_height_max=500.0,
    world_scale=1.0, height_exaggeration=1.0, base_at_zero=True, center=True, snap=0.0,
    mesh_grid=513, max_error=2.0, target_triangles=0, faceted=True,
    chunks=1, per_chunk_uv=False, lod_count=1, lod_factor=2.0, edge_step=0,
    edge_mode="none", edge_depth=10.0,
    road_width=8.0, road_falloff=15.0, road_height_mode="terrain", road_smooth=60.0,
    normal_opengl=True, normal_directx=False, normal_size=2048,
    normal_strength=1.0, normal_blur=0.0, normal_16bit=False,
    export_height_exr=True, exr_channels="R", export_height_png=False,
    export_masks=False, ao_radius=100.0, export_flow=False,
    export_cavity=False, cavity_radius=5.0, cavity_contrast=1.0,
    collision_error=0.0, collision_grid_exr=False,
    preview_material=True, export_obj=False,
)

# Settings that describe "how", not "what" - these go into presets.
_PRESET_EXCLUDE = ("name", "out_dir", "crop")

_CACHE = {"load": None, "prep": None}


def _options(kw):
    unknown = set(kw) - set(DEFAULTS)
    if unknown:
        raise TypeError("Unknown option(s): %s" % ", ".join(sorted(unknown)))
    o = dict(DEFAULTS)
    o.update(kw)
    o["crop"] = tuple(int(v) for v in (o["crop"] or (0, 0, 0, 0)))
    return o


def _curves_key(curves):
    if not curves:
        return ()
    return tuple((c.get("name", ""), bool(c.get("closed")),
                  hash(np.asarray(c["points"], np.float64).round(4).tobytes())) for c in curves)


def _prepare(path, o, curves=None):
    """Load (cached), crop, place, flatten, sample, triangulate errors. Cached between calls,
    so Preview followed by Build does the heavy work only once."""
    lkey = (os.path.abspath(path), os.path.getmtime(path), o["fallback_pixel_size"],
            o["png_height_min"], o["png_height_max"])
    if _CACHE["load"] and _CACHE["load"][0] == lkey:
        hf_full = _CACHE["load"][1]
    else:
        hf_full = load_heightmap(path, o["fallback_pixel_size"], o["png_height_min"], o["png_height_max"])
        _CACHE["load"] = (lkey, hf_full)
        _CACHE["prep"] = None
    pkey = (lkey, o["crop"], o["world_scale"], o["height_exaggeration"], o["base_at_zero"], o["center"],
            o["snap"], o["mesh_grid"], o["chunks"], o["edge_step"], o["road_width"], o["road_falloff"],
            o["road_height_mode"], o["road_smooth"], _curves_key(curves))
    if _CACHE["prep"] and _CACHE["prep"][0] == pkey:
        return _CACHE["prep"][1]
    hf = hf_full.cropped(o["crop"])
    fr = make_frame(hf, o["mesh_grid"], o["world_scale"], o["height_exaggeration"],
                    o["base_at_zero"], o["center"], o["snap"])
    G = fr["G"]
    chunks = int(o["chunks"] or 1)
    if chunks & (chunks - 1) or chunks > (G - 1) // 2:
        raise ValueError("Chunks per side must be a power of two and at most %d for this grid." % ((G - 1) // 2))
    if curves:
        hf = apply_flatten(hf, fr, curves, o["road_width"], o["road_falloff"],
                           o["road_height_mode"], o["road_smooth"])
    grid = sample_grid(hf, fr)
    errors = rtin_errors(grid, chunks, o["edge_step"])
    prep = {"hf": hf, "fr": fr, "grid": grid, "errors": errors}
    _CACHE["prep"] = (pkey, prep)
    return prep


def _frame_only(path, o):
    """Placement frame without the heavy steps (used to choose the curve sampling step)."""
    lkey = (os.path.abspath(path), os.path.getmtime(path), o["fallback_pixel_size"],
            o["png_height_min"], o["png_height_max"])
    if not (_CACHE["load"] and _CACHE["load"][0] == lkey):
        _CACHE["load"] = (lkey, load_heightmap(path, o["fallback_pixel_size"], o["png_height_min"],
                                               o["png_height_max"]))
        _CACHE["prep"] = None
    hf = _CACHE["load"][1].cropped(o["crop"])
    return make_frame(hf, o["mesh_grid"], o["world_scale"], o["height_exaggeration"],
                      o["base_at_zero"], o["center"], o["snap"])


def _lod_errors(o, prep):
    max_error = o["max_error"]
    if o["target_triangles"] and o["target_triangles"] > 0:
        max_error = _error_for_target(prep["errors"], prep["fr"]["G"], int(o["target_triangles"]))
    return [max_error * (o["lod_factor"] ** k) for k in range(max(1, int(o["lod_count"])))]


def preview_terrain(path, curves=None, **kw):
    """Triangle counts per LOD, size and texture info - nothing is created or written."""
    o = _options(kw)
    t0 = time.time()
    prep = _prepare(path, o, curves)
    fr, G = prep["fr"], prep["fr"]["G"]
    lods = []
    for e in _lod_errors(o, prep):
        lods.append((e, _martini_triangles(prep["errors"], G, e, count_only=True)))
    chunks = int(o["chunks"] or 1)
    split = o["per_chunk_uv"] and chunks > 1
    tw, th = texture_size(prep["hf"].shape, o["normal_size"], chunks if split else 1)
    info = {"lods": lods, "size_m": (fr["ext_x"], fr["ext_z"]),
            "height_m": float(prep["grid"].max() - prep["grid"].min()),
            "pieces": chunks * chunks * len(lods), "texture": (tw, th),
            "texture_sets": chunks * chunks if split else 1}
    lines = ["LOD%d: %d triangles (max error %.2f m)" % (k, n, e) for k, (e, n) in enumerate(lods)]
    lines.append("Size %.0f x %.0f m, height %.0f m" % (info["size_m"] + (info["height_m"],)))
    lines.append("%d mesh piece(s); textures %d x %d%s" % (info["pieces"], tw, th,
                 (" in %d sets" % info["texture_sets"]) if split else ""))
    info["text"] = "\n".join(lines)
    _log("Preview [%.1fs]:\n  %s" % (time.time() - t0, "\n  ".join(lines)))
    return info


# =============================================================================
#  Maya side
# =============================================================================

_SETTINGS_ATTR = "simplyTerrainSettings"
_NODES_ATTR = "simplyTerrainNodes"


def create_maya_mesh(mesh, name="terrain", faceted=True, parent=None, has_walls=False):
    s = 100.0  # metres -> Maya internal units (always centimetres in the API)
    P = mesh["positions"] * s
    F = mesh["faces"]
    UV = mesh["uvs"]
    pts = om.MPointArray([om.MPoint(float(x), float(y), float(z)) for x, y, z in P.tolist()])
    counts = om.MIntArray([3] * len(F))
    conn = om.MIntArray(F.ravel().tolist())
    us = om.MFloatArray(UV[:, 0].tolist())
    vs = om.MFloatArray(UV[:, 1].tolist())
    fn = om.MFnMesh()
    xform_obj = fn.create(pts, counts, conn, us, vs)
    fn.assignUVs(counts, conn)
    xf = cmds.rename(om.MFnDagNode(xform_obj).fullPathName(), name)
    shapes = cmds.listRelatives(xf, shapes=True, fullPath=True) or []
    if shapes:
        cmds.rename(shapes[0], xf.split("|")[-1] + "Shape")
    # smooth shading still keeps skirt / base walls hard
    angle = 0 if faceted else (60 if has_walls else 180)
    cmds.polySoftEdge(xf, angle=angle, constructionHistory=False)
    cmds.sets(xf, edit=True, forceElement="initialShadingGroup")
    if parent:
        xf = cmds.parent(xf, parent)[0]
    return xf


def create_preview_material(nodes, normal_path, name):
    """Returns the list of created shading nodes (so a rebuild can clean them up)."""
    sh = cmds.shadingNode("standardSurface", asShader=True, name=name + "_mtl")
    sg = cmds.sets(renderable=True, noSurfaceShader=True, empty=True, name=name + "_SG")
    cmds.connectAttr(sh + ".outColor", sg + ".surfaceShader", force=True)
    cmds.setAttr(sh + ".baseColor", 0.55, 0.55, 0.55, type="double3")
    cmds.setAttr(sh + ".specularRoughness", 0.8)
    fnode = cmds.shadingNode("file", asTexture=True, isColorManaged=True, name=name + "_normal_file")
    p2d = cmds.shadingNode("place2dTexture", asUtility=True, name=name + "_place2d")
    for a in ("coverage", "translateFrame", "rotateFrame", "mirrorU", "mirrorV", "stagger", "wrapU",
              "wrapV", "repeatUV", "offset", "rotateUV", "noiseUV", "vertexUvOne", "vertexUvTwo",
              "vertexUvThree", "vertexCameraOne"):
        cmds.connectAttr(p2d + "." + a, fnode + "." + a, force=True)
    cmds.connectAttr(p2d + ".outUV", fnode + ".uvCoord", force=True)
    cmds.connectAttr(p2d + ".outUvFilterSize", fnode + ".uvFilterSize", force=True)
    cmds.setAttr(fnode + ".fileTextureName", normal_path, type="string")
    try:
        cmds.setAttr(fnode + ".ignoreColorSpaceFileRules", 1)
        cmds.setAttr(fnode + ".colorSpace", "Raw", type="string")
    except Exception:
        pass
    bump = cmds.shadingNode("bump2d", asUtility=True, name=name + "_normal")
    cmds.setAttr(bump + ".bumpInterp", 1)  # tangent space normals
    cmds.connectAttr(fnode + ".outAlpha", bump + ".bumpValue", force=True)
    cmds.connectAttr(bump + ".outNormal", sh + ".normalCamera", force=True)
    cmds.sets(nodes, edit=True, forceElement=sg)
    return [sh, sg, fnode, p2d, bump]


def sample_maya_curves(names, spacing=1.0, origin=(0.0, 0.0, 0.0)):
    """NURBS curves (transforms or shapes) -> polylines in metres, relative to `origin` (metres)."""
    out = []
    step_cm = max(spacing, 0.05) * 100.0
    for n in names:
        if not cmds.objExists(n):
            _log("Curve %s no longer exists - skipped." % n)
            continue
        if cmds.nodeType(n) == "nurbsCurve":
            shapes = [n]
        else:
            shapes = cmds.listRelatives(n, shapes=True, type="nurbsCurve", fullPath=True, noIntermediate=True) or []
        for s in shapes:
            sel = om.MSelectionList()
            sel.add(s)
            fn = om.MFnNurbsCurve(sel.getDagPath(0))
            L = fn.length()
            count = int(min(20000, max(2, L / step_cm + 1)))
            pts = []
            for k in range(count):
                prm = fn.findParamFromLength(min(L * k / (count - 1.0), L * 0.999999))
                p = fn.getPointAtParam(prm, om.MSpace.kWorld)
                pts.append((p.x / 100.0 - origin[0], p.y / 100.0 - origin[1], p.z / 100.0 - origin[2]))
            closed = fn.form != om.MFnNurbsCurve.kOpen
            out.append({"name": n.split("|")[-1], "points": pts, "closed": closed})
    return out


def _json_options(o):
    d = dict(o)
    d["crop"] = list(d["crop"])
    return d


# =============================================================================
#  Full pipeline
# =============================================================================

def build_terrain(path, curves=None, curve_names=None, origin=None, **kw):
    """Full pipeline. Options: see DEFAULTS. Returns a dict with the Maya root node, files, stats.

    curves       polylines to flatten (list of {"name", "points": [(x,y,z) m], "closed"}).
    curve_names  Maya NURBS curves to flatten (sampled in Maya, overrides `curves`).
    origin       (x, y, z) metres where the terrain root sits in Maya (used by rebuild so a
                 moved terrain stays where it is and its road curves still line up).

    Key options:
    chunks         1/2/4/8/16 per side. Triangles never cross chunk borders.
    per_chunk_uv   each chunk gets UV 0..1 and its own set of textures (else one shared set).
    lod_count      LOD n uses max_error * lod_factor^n.
    edge_step      lock chunk/terrain edges to a vertex every N grid cells at all LODs (0 = off).
    edge_mode      "none", "skirt" or "base"; edge_depth in metres.
    snap           round the grid cell size to a multiple of this many metres (0 = off).
    road_*         flattening settings for curves (see apply_flatten).
    collision_error  > 0 adds a coarser collision mesh named <name>_colonly.
    """
    o = _options(kw)
    t0 = time.time()
    origin = tuple(origin) if origin else (0.0, 0.0, 0.0)
    name = o["name"]
    if curve_names and IN_MAYA:
        # sample at roughly half a DEM pixel (cheap, accurate enough)
        fr0 = _frame_only(path, o)
        curves = sample_maya_curves(curve_names, 0.5 * min(fr0["dxw"], fr0["dzw"]), origin)
    prep = _prepare(path, o, curves)
    hf, fr, grid, errors = prep["hf"], prep["fr"], prep["grid"], prep["errors"]
    G = fr["G"]
    chunks = int(o["chunks"] or 1)
    out_dir = o["out_dir"] or os.path.dirname(os.path.abspath(path))
    if not os.path.isdir(out_dir):
        os.makedirs(out_dir)
    files = []

    # ---- meshes -------------------------------------------------------------------
    lod_errs = _lod_errors(o, prep)
    max_error = lod_errs[0]
    if o["target_triangles"] and o["target_triangles"] > 0:
        _log("Target %d triangles -> max error %.3f m" % (o["target_triangles"], max_error))
    fr = dict(fr)
    fr["floor_y"] = float(grid.min()) - o["edge_depth"]
    lods = []
    for lod, err in enumerate(lod_errs):
        mesh = build_mesh(_martini_triangles(errors, G, err), grid, fr)
        _log("LOD%d: %d triangles, %d vertices (max error %.3f m)"
             % (lod, len(mesh["faces"]), len(mesh["positions"]), err))
        if lod == 0 and len(mesh["faces"]) > 500000:
            _log("Warning: very many triangles - raise the max error for a low-poly result.")
        lods.append((err, mesh))
    _log("Terrain size %.1f x %.1f m, height %.1f m" % (fr["ext_x"], fr["ext_z"], float(grid.max() - grid.min())))
    mesh0 = lods[0][1]
    split_uv = o["per_chunk_uv"] and chunks > 1

    # ---- textures -----------------------------------------------------------------
    size_wh = texture_size(hf.shape, o["normal_size"], chunks if split_uv else 1)
    maps = []  # (suffix, kind, array)
    if o["normal_opengl"] or o["normal_directx"]:
        nt = compute_normal_map(hf, fr, mesh0, size_wh, o["normal_strength"], o["normal_blur"], o["faceted"])
        bits = 16 if o["normal_16bit"] else 8
        if o["normal_opengl"]:
            maps.append(("normal_gl", "png", encode_normal_map(nt, False, bits)))
        if o["normal_directx"]:
            maps.append(("normal_dx", "png", encode_normal_map(nt, True, bits)))
        del nt
    htex = None
    if o["export_height_exr"] or o["export_masks"] or o["export_flow"] or o["export_cavity"]:
        htex = compute_height_texture(hf, fr, size_wh)
    if o["export_height_exr"]:
        maps.append(("height", "exr", htex))
        _log("Height EXR: metres (= mesh Y), %.2f .. %.2f" % (float(htex.min()), float(htex.max())))
    if o["export_masks"]:
        maps.append(("masks", "png", _to8(compute_masks(htex, fr, o["ao_radius"]))))
    if o["export_flow"]:
        maps.append(("flow", "png", _to8(compute_flow(htex))))
    if o["export_cavity"]:
        maps.append(("cavity", "png", _to8(compute_cavity(htex, fr, o["cavity_radius"], o["cavity_contrast"]))))

    tex_paths = {}  # (i, j) or None -> {suffix: path}

    def _write(arr, kind, p):
        if kind == "exr":
            write_exr(p, arr, o["exr_channels"])
        else:
            write_png(p, arr)
        files.append(p)

    if split_uv:
        OW, OH = size_wh
        tw, th = OW // chunks, OH // chunks
        for j in range(chunks):
            for i in range(chunks):
                d = tex_paths.setdefault((i, j), {})
                for suffix, kind, arr in maps:
                    p = os.path.join(out_dir, "%s_c%d_%d_%s.%s" % (name, i, j, suffix, kind))
                    _write(arr[j * th:(j + 1) * th, i * tw:(i + 1) * tw], kind, p)
                    d[suffix] = p
    else:
        d = tex_paths.setdefault(None, {})
        for suffix, kind, arr in maps:
            p = os.path.join(out_dir, "%s_%s.%s" % (name, suffix, kind))
            _write(arr, kind, p)
            d[suffix] = p
    del maps

    if o["export_height_png"]:
        h = scaled_heights(hf, fr)
        lo, hi = float(h.min()), float(h.max())
        p = os.path.join(out_dir, name + "_height16.png")
        write_png(p, np.round((h - lo) / max(hi - lo, 1e-6) * 65535).astype(np.uint16))
        files.append(p)
        _log("Height PNG: 0 = %.2f m, 65535 = %.2f m" % (lo, hi))

    # ---- pieces: chunks x LODs + walls ----------------------------------------------
    walls = o["edge_mode"] in ("skirt", "base")
    pieces = []  # (lod, (i, j), piece name, mesh)
    for lod, (err, mesh) in enumerate(lods):
        for c in split_chunks(mesh, chunks, G, split_uv):
            c["per_chunk_uv"] = split_uv
            if walls:
                c = add_walls(c, G, fr, o["edge_mode"], o["edge_depth"])
            nm = name if chunks == 1 else "%s_c%d_%d" % (name, c["ij"][0], c["ij"][1])
            if len(lods) > 1:
                nm += "_LOD%d" % lod
            pieces.append((lod, c["ij"], nm, c))

    collision = None
    if o["collision_error"] and o["collision_error"] > 0:
        cerr = rtin_errors(grid, 1, 0)
        collision = build_mesh(_martini_triangles(cerr, G, o["collision_error"]), grid, fr)
        _log("Collision mesh: %d triangles (max error %.2f m)" % (len(collision["faces"]), o["collision_error"]))
    if o["collision_grid_exr"]:
        p = os.path.join(out_dir, name + "_collision_grid.exr")
        write_exr(p, grid.astype(np.float32), "R")
        files.append(p)
        _log("Collision grid EXR %d x %d, spacing %.3f x %.3f m (HeightMapShape3D: scale X/Z by these)"
             % (G, G, fr["ext_x"] / (G - 1), fr["ext_z"] / (G - 1)))

    if o["export_obj"]:
        p = os.path.join(out_dir, name + ".obj")
        write_obj(p, [(nm, m) for _, _, nm, m in pieces] +
                  ([(name + "_colonly", collision)] if collision is not None else []))
        files.append(p)

    # ---- Maya ---------------------------------------------------------------------
    root = None
    if IN_MAYA:
        root = cmds.group(empty=True, name=name + "_grp")
        made = []
        lod_groups = {}
        for lod in range(len(lods)):
            if len(lods) > 1:
                g = cmds.group(empty=True, name="%s_LOD%d" % (name, lod), parent=root)
                if lod > 0:
                    cmds.setAttr(g + ".visibility", 0)
                lod_groups[lod] = g
            else:
                lod_groups[lod] = root
        nodes_by_tex = {}
        for lod, ij, nm, m in pieces:
            node = create_maya_mesh(m, nm, o["faceted"], lod_groups[lod], walls)
            nodes_by_tex.setdefault(ij if split_uv else None, []).append(node)
        if o["preview_material"]:
            for key, nodes in nodes_by_tex.items():
                gl = tex_paths.get(key, {}).get("normal_gl")
                if gl:
                    mname = name if key is None else "%s_c%d_%d" % (name, key[0], key[1])
                    made += create_preview_material(nodes, gl, mname)
        if collision is not None:
            cn = create_maya_mesh(collision, name + "_colonly", True, root)
            try:
                cmds.setAttr(cn + ".overrideEnabled", 1)
                cmds.setAttr(cn + ".overrideDisplayType", 1)  # template: visible but out of the way
            except Exception:
                pass
        # remember everything needed to rebuild this terrain
        import json
        settings = {"version": 3, "path": os.path.abspath(path), "options": _json_options(o),
                    "curve_names": list(curve_names or [])}
        cmds.addAttr(root, longName=_SETTINGS_ATTR, dataType="string")
        cmds.setAttr(root + "." + _SETTINGS_ATTR, json.dumps(settings), type="string")
        cmds.addAttr(root, longName=_NODES_ATTR, dataType="string")
        cmds.setAttr(root + "." + _NODES_ATTR, json.dumps(made), type="string")
        if any(origin):
            cmds.xform(root, worldSpace=True, translation=[v * 100.0 for v in origin])
        ext = max(fr["ext_x"], fr["ext_z"]) * 100.0
        try:
            if cmds.getAttr("perspShape.farClipPlane") < ext * 3:
                cmds.setAttr("perspShape.farClipPlane", ext * 3)
        except Exception:
            pass
        cmds.select(root)

    for f in files:
        _log("Wrote " + f)
    _log("Done in %.1fs." % (time.time() - t0))
    return {"node": root, "files": files, "triangles": len(mesh0["faces"]), "max_error": max_error,
            "pieces": len(pieces), "frame": fr}


# =============================================================================
#  Rebuild support (Maya)
# =============================================================================

def find_terrain_root(node):
    """Walk up from any node of a built terrain to its root group."""
    cur = node
    while cur:
        if cmds.attributeQuery(_SETTINGS_ATTR, node=cur, exists=True):
            return cur
        par = cmds.listRelatives(cur, parent=True, fullPath=True)
        cur = par[0] if par else None
    return None


def read_terrain_settings(root):
    import json
    return json.loads(cmds.getAttr(root + "." + _SETTINGS_ATTR) or "{}")


def delete_terrain(root):
    import json
    try:
        made = json.loads(cmds.getAttr(root + "." + _NODES_ATTR) or "[]")
    except Exception:
        made = []
    cmds.delete(root)
    left = [n for n in made if cmds.objExists(n)]
    if left:
        cmds.delete(left)


def rebuild_terrain(root, path=None, curve_names=None, **kw):
    """Rebuild a terrain in place. Options not given are taken from the stored settings."""
    data = read_terrain_settings(root)
    o = dict(DEFAULTS)
    o.update({k: v for k, v in data.get("options", {}).items() if k in DEFAULTS})
    o.update(kw)
    path = path or data.get("path")
    if curve_names is None:
        curve_names = data.get("curve_names", [])
    t = cmds.xform(root, query=True, worldSpace=True, translation=True)
    origin = (t[0] / 100.0, t[1] / 100.0, t[2] / 100.0)
    delete_terrain(root)
    return build_terrain(path, curve_names=curve_names, origin=origin, **o)


# =============================================================================
#  Presets
# =============================================================================

def _preset_dir():
    if IN_MAYA:
        base = cmds.internalVar(userPrefDir=True)
    else:
        base = os.path.expanduser("~")
    d = os.path.join(base, "simplyTerrain_presets")
    if not os.path.isdir(d):
        os.makedirs(d)
    return d


def list_presets():
    return sorted(os.path.splitext(f)[0] for f in os.listdir(_preset_dir()) if f.endswith(".json"))


def save_preset(preset_name, options):
    import json
    data = {k: v for k, v in _json_options(_options(options)).items() if k not in _PRESET_EXCLUDE}
    p = os.path.join(_preset_dir(), preset_name + ".json")
    with open(p, "w") as fh:
        json.dump(data, fh, indent=2, sort_keys=True)
    return p


def load_preset(preset_name):
    import json
    with open(os.path.join(_preset_dir(), preset_name + ".json")) as fh:
        data = json.load(fh)
    return {k: v for k, v in data.items() if k in DEFAULTS and k not in _PRESET_EXCLUDE}


def delete_preset(preset_name):
    p = os.path.join(_preset_dir(), preset_name + ".json")
    if os.path.isfile(p):
        os.remove(p)


# =============================================================================
#  UI
# =============================================================================

_WIN = "simplyTerrainWin"
_WS = "simplyTerrainWorkspaceControl"   # dockable panel
_ROOT = "simplyTerrainRootLayout"
_BUILT_BY_THIS_MODULE = False  # False after a reload -> the panel is rebuilt with the new code
_UI = {}

# option key -> (control key, kind, index / choices)
_FIELDS = [
    ("fallback_pixel_size", "px", "float", 1), ("png_height_min", "pngh", "float", 1),
    ("png_height_max", "pngh", "float", 2),
    ("world_scale", "scale", "float", 1), ("height_exaggeration", "scale", "float", 2),
    ("base_at_zero", "place", "check", 1), ("center", "place", "check", 2), ("snap", "snap", "float", 1),
    ("mesh_grid", "grid", "menu", None), ("max_error", "err", "float", 1),
    ("faceted", "shade", "radio", (True, False)),
    ("chunks", "chunks", "menu", None), ("per_chunk_uv", "chunkopt", "check", 1),
    ("lod_count", "lod", "int", 1), ("lod_factor", "lodf", "float", 1), ("edge_step", "estep", "int", 1),
    ("edge_mode", "emode", "radio", ("none", "skirt", "base")), ("edge_depth", "edepth", "float", 1),
    ("road_width", "rw", "float", 1), ("road_falloff", "rw", "float", 2),
    ("road_height_mode", "rmode", "radio", ("terrain", "curve")), ("road_smooth", "rsmooth", "float", 1),
    ("normal_opengl", "nfmt", "check", 1), ("normal_directx", "nfmt", "check", 2),
    ("normal_size", "nsize", "int", 1), ("normal_strength", "nstr", "float", 1),
    ("normal_blur", "nstr", "float", 2), ("normal_16bit", "nopt", "check", 1),
    ("export_height_png", "nopt", "check", 2), ("preview_material", "nopt", "check", 3),
    ("export_height_exr", "exr", "check", 1), ("exr_channels", "exrch", "radio", ("R", "Y", "RGB")),
    ("export_masks", "extra", "check", 1), ("export_flow", "extra", "check", 2), ("ao_radius", "ao", "float", 1),
    ("export_cavity", "extra", "check", 3), ("cavity_radius", "cav", "float", 1),
    ("cavity_contrast", "cav", "float", 2),
    ("collision_error", "colerr", "float", 1), ("collision_grid_exr", "colgrid", "check", 1),
]


def _get_field(ctrl, kind, idx):
    c = _UI[ctrl]
    if kind == "float":
        return cmds.floatFieldGrp(c, q=True, **{"value%d" % idx: True})
    if kind == "int":
        return cmds.intFieldGrp(c, q=True, **{"value%d" % idx: True})
    if kind == "check":
        return cmds.checkBoxGrp(c, q=True, **{"value%d" % idx: True})
    if kind == "menu":
        return int(cmds.optionMenuGrp(c, q=True, value=True))
    if kind == "radio":
        return idx[cmds.radioButtonGrp(c, q=True, select=True) - 1]


def _set_field(ctrl, kind, idx, value):
    c = _UI[ctrl]
    try:
        if kind == "float":
            cmds.floatFieldGrp(c, e=True, **{"value%d" % idx: float(value)})
        elif kind == "int":
            cmds.intFieldGrp(c, e=True, **{"value%d" % idx: int(value)})
        elif kind == "check":
            cmds.checkBoxGrp(c, e=True, **{"value%d" % idx: bool(value)})
        elif kind == "menu":
            cmds.optionMenuGrp(c, e=True, value=str(int(value)))
        elif kind == "radio":
            cmds.radioButtonGrp(c, e=True, select=list(idx).index(value) + 1)
    except Exception as exc:
        _log("Could not set %s = %r (%s)" % (ctrl, value, exc))


def _gather_options():
    o = {k: _get_field(c, kind, idx) for k, c, kind, idx in _FIELDS}
    target = cmds.radioButtonGrp(_UI["mode"], q=True, select=True) == 2
    o["target_triangles"] = cmds.intFieldGrp(_UI["tris"], q=True, value1=True) if target else 0
    o["max_error"] = max(o["max_error"], 0.001)
    o["name"] = cmds.textFieldGrp(_UI["name"], q=True, text=True).strip() or "terrain"
    o["out_dir"] = cmds.textFieldButtonGrp(_UI["out"], q=True, text=True).strip()
    o["crop"] = tuple(cmds.intFieldGrp(_UI["crop"], q=True, **{"value%d" % i: True}) for i in range(1, 5))
    return o


def _apply_options(o):
    for k, c, kind, idx in _FIELDS:
        if k in o:
            _set_field(c, kind, idx, o[k])
    if "target_triangles" in o:
        tgt = int(o["target_triangles"] or 0)
        cmds.radioButtonGrp(_UI["mode"], e=True, select=2 if tgt > 0 else 1)
        if tgt > 0:
            cmds.intFieldGrp(_UI["tris"], e=True, value1=tgt)
        _toggle_mode()
    if "name" in o:
        cmds.textFieldGrp(_UI["name"], e=True, text=o["name"])
    if "out_dir" in o:
        cmds.textFieldButtonGrp(_UI["out"], e=True, text=o["out_dir"])
    if "crop" in o:
        for i, v in enumerate(o["crop"]):
            cmds.intFieldGrp(_UI["crop"], e=True, **{"value%d" % (i + 1): int(v)})


def _ui_path():
    return cmds.textFieldButtonGrp(_UI["file"], q=True, text=True).strip()


def _ui_curves():
    return cmds.textScrollList(_UI["curves"], q=True, allItems=True) or []


def _message(text, title="Simply Terrain"):
    cmds.confirmDialog(title=title, message=text, button=["OK"])


def _browse_file(*_):
    r = cmds.fileDialog2(fileMode=1, caption="Choose heightmap",
                         fileFilter="Heightmaps (*.tif *.tiff *.png);;GeoTIFF (*.tif *.tiff);;PNG (*.png)")
    if r:
        cmds.textFieldButtonGrp(_UI["file"], edit=True, text=r[0])
        if not cmds.textFieldButtonGrp(_UI["out"], q=True, text=True):
            cmds.textFieldButtonGrp(_UI["out"], edit=True, text=os.path.dirname(r[0]))
        nm = os.path.splitext(os.path.basename(r[0]))[0]
        cmds.textFieldGrp(_UI["name"], edit=True, text="".join(c if c.isalnum() else "_" for c in nm))


def _browse_dir(*_):
    r = cmds.fileDialog2(fileMode=3, caption="Output folder for maps")
    if r:
        cmds.textFieldButtonGrp(_UI["out"], edit=True, text=r[0])


def _toggle_mode(*_):
    target = cmds.radioButtonGrp(_UI["mode"], q=True, select=True) == 2
    cmds.floatFieldGrp(_UI["err"], edit=True, enable=not target)
    cmds.intFieldGrp(_UI["tris"], edit=True, enable=target)


def _add_curves(*_):
    sel = cmds.ls(selection=True, long=True) or []
    found = []
    for n in sel:
        if cmds.nodeType(n) == "nurbsCurve":
            n = cmds.listRelatives(n, parent=True, fullPath=True)[0]
        if cmds.listRelatives(n, shapes=True, type="nurbsCurve"):
            found.append(cmds.ls(n)[0])  # shortest unique name
    have = set(_ui_curves())
    for n in found:
        if n not in have:
            cmds.textScrollList(_UI["curves"], e=True, append=n)
    if not found:
        _message("Select one or more NURBS curves first.\nOpen curves = roads, closed curves = flat pads.")


def _remove_curves(*_):
    for n in cmds.textScrollList(_UI["curves"], q=True, selectItem=True) or []:
        cmds.textScrollList(_UI["curves"], e=True, removeItem=n)


def _clear_curves(*_):
    cmds.textScrollList(_UI["curves"], e=True, removeAll=True)


def _ui_curve_polylines(path, o):
    names = _ui_curves()
    if not names:
        return None
    fr = _frame_only(path, o)
    return sample_maya_curves(names, 0.5 * min(fr["dxw"], fr["dzw"]))


def _check_path():
    path = _ui_path()
    if not path or not os.path.isfile(path):
        _message("Choose a heightmap file first.")
        return None
    return path


def _with_wait(fn):
    cmds.waitCursor(state=True)
    try:
        return fn()
    except Exception as exc:
        import traceback
        traceback.print_exc()
        _message("Failed:\n%s" % exc)
        return None
    finally:
        cmds.waitCursor(state=False)


def _run(*_):
    path = _check_path()
    if not path:
        return
    o = _gather_options()
    res = _with_wait(lambda: build_terrain(path, curve_names=_ui_curves(), **o))
    if res:
        msg = "%s: %d triangles (max error %.2f m), %d pieces" % (res["node"], res["triangles"],
                                                                  res["max_error"], res["pieces"])
        try:
            cmds.inViewMessage(amg="<hl>Terrain built</hl> - " + msg, pos="topCenter", fade=True)
        except Exception:
            pass


def _preview(*_):
    path = _check_path()
    if not path:
        return
    o = _gather_options()
    info = _with_wait(lambda: preview_terrain(path, _ui_curve_polylines(path, o), **o))
    if info:
        _message(info["text"], "Preview")


def _selected_root():
    sel = cmds.ls(selection=True, long=True) or []
    root = find_terrain_root(sel[0]) if sel else None
    if not root:
        _message("Select a terrain built with this tool (any part of it).")
    return root


def _load_from_selected(*_):
    root = _selected_root()
    if not root:
        return
    data = read_terrain_settings(root)
    _apply_options(data.get("options", {}))
    if data.get("path"):
        cmds.textFieldButtonGrp(_UI["file"], e=True, text=data["path"])
    _clear_curves()
    for n in data.get("curve_names", []):
        cmds.textScrollList(_UI["curves"], e=True, append=n)
    _log("Loaded settings from %s" % root)


def _rebuild_selected(*_):
    root = _selected_root()
    if not root:
        return
    path = _check_path()
    if not path:
        return
    o = _gather_options()
    res = _with_wait(lambda: rebuild_terrain(root, path=path, curve_names=_ui_curves(), **o))
    if res:
        try:
            cmds.inViewMessage(amg="<hl>Terrain rebuilt</hl> - %d triangles" % res["triangles"],
                               pos="topCenter", fade=True)
        except Exception:
            pass


def _refresh_presets(select=None):
    menu = _UI["preset"]
    for item in cmds.optionMenu(menu, q=True, itemListLong=True) or []:
        cmds.deleteUI(item)
    cmds.menuItem(label="(choose)", parent=menu)
    for p in list_presets():
        cmds.menuItem(label=p, parent=menu)
    if select:
        cmds.optionMenu(menu, e=True, value=select)


def _preset_load(*_):
    p = cmds.optionMenu(_UI["preset"], q=True, value=True)
    if p and p != "(choose)":
        _apply_options(load_preset(p))
        _log("Preset '%s' loaded" % p)


def _preset_save(*_):
    r = cmds.promptDialog(title="Save preset", message="Preset name:", button=["Save", "Cancel"],
                          defaultButton="Save", cancelButton="Cancel", dismissString="Cancel")
    if r != "Save":
        return
    nm = "".join(c if (c.isalnum() or c in "-_ ") else "_" for c in cmds.promptDialog(q=True, text=True)).strip()
    if not nm:
        return
    save_preset(nm, _gather_options())
    _refresh_presets(nm)
    _log("Preset '%s' saved" % nm)


def _preset_delete(*_):
    p = cmds.optionMenu(_UI["preset"], q=True, value=True)
    if p and p != "(choose)":
        if cmds.confirmDialog(title="Delete preset", message="Delete preset '%s'?" % p,
                              button=["Delete", "Cancel"], cancelButton="Cancel") == "Delete":
            delete_preset(p)
            _refresh_presets()


def show(dock=True, area="right"):
    """Open Simply Terrain. dock=True: a dockable Maya panel (tabbed next to the Attribute
    Editor by default; drag its tab anywhere). dock=False: a plain floating window."""
    if not IN_MAYA:
        raise RuntimeError("show() needs Maya. Use build_terrain() outside Maya.")
    if cmds.window(_WIN, exists=True):
        cmds.deleteUI(_WIN)
    if not dock:
        if cmds.workspaceControl(_WS, exists=True):
            cmds.deleteUI(_WS)
        cmds.window(_WIN, title="Simply Terrain", widthHeight=(560, 880))
        _build_ui()
        cmds.showWindow(_WIN)
        return _WIN
    if cmds.workspaceControl(_WS, exists=True):
        if cmds.layout(_ROOT, exists=True) and _BUILT_BY_THIS_MODULE:  # just bring it back / to front
            cmds.workspaceControl(_WS, edit=True, restore=True)
            return _WS
        cmds.deleteUI(_WS)
    # uiScript rebuilds the panel when Maya restores the layout at the next start-up
    # (needs simply_terrain.py in a scripts folder so it can be imported).
    cmds.workspaceControl(_WS, label="Simply Terrain", retain=False, floating=False,
                          dockToMainWindow=(area, True), initialWidth=520, minimumWidth=420,
                          uiScript="import simply_terrain\nsimply_terrain._build_ui()")
    if not cmds.layout(_ROOT, exists=True):  # some Maya versions don't run uiScript on creation
        _build_ui(_WS)
    cmds.workspaceControl(_WS, edit=True, restore=True)
    return _WS


def _build_ui(parent=None):
    global _BUILT_BY_THIS_MODULE
    _BUILT_BY_THIS_MODULE = True
    if cmds.layout(_ROOT, exists=True):
        cmds.deleteUI(_ROOT)
    if parent:
        cmds.setParent(parent)
    cmds.scrollLayout(_ROOT, childResizable=True)
    cmds.columnLayout(adjustableColumn=True, rowSpacing=6)
    cw2 = (190, 120)
    cw3 = (190, 90, 90)

    cmds.rowLayout(numberOfColumns=5, adjustableColumn=2, columnWidth5=(60, 200, 60, 80, 60),
                   columnAttach5=("left", "both", "both", "both", "both"))
    cmds.text(label="  Preset")
    _UI["preset"] = cmds.optionMenu()
    cmds.button(label="Load", command=_preset_load)
    cmds.button(label="Save as...", command=_preset_save)
    cmds.button(label="Delete", command=_preset_delete)
    cmds.setParent("..")
    _refresh_presets()

    cmds.frameLayout(label="Heightmap", marginWidth=6, marginHeight=6, collapsable=True)
    _UI["file"] = cmds.textFieldButtonGrp(label="File (GeoTIFF / PNG)", buttonLabel="Browse",
                                          buttonCommand=_browse_file, adjustableColumn=2,
                                          columnWidth3=(190, 240, 60))
    _UI["px"] = cmds.floatFieldGrp(label="Pixel size (m) - PNG/no geo", value1=1.0, columnWidth2=cw2,
                                   annotation="Used for PNGs, and for TIFFs without georeferencing.")
    _UI["pngh"] = cmds.floatFieldGrp(numberOfFields=2, label="PNG height min / max (m)", value1=0.0,
                                     value2=500.0, columnWidth3=cw3,
                                     annotation="PNG value 0 = min, 65535 = max. Ignored for GeoTIFF.")
    _UI["crop"] = cmds.intFieldGrp(numberOfFields=4, label="Crop x0 y0 x1 y1 (px)",
                                   columnWidth5=(190, 60, 60, 60, 60),
                                   annotation="All zero = whole image. x1/y1 = 0 means right/bottom edge.")
    cmds.setParent("..")

    cmds.frameLayout(label="Scale & placement", marginWidth=6, marginHeight=6, collapsable=True)
    _UI["scale"] = cmds.floatFieldGrp(numberOfFields=2, label="World scale / height exaggeration",
                                      value1=1.0, value2=1.0, columnWidth3=cw3,
                                      annotation="World scale shrinks/grows everything (1 = real metres). "
                                                 "Exaggeration multiplies heights only.")
    _UI["place"] = cmds.checkBoxGrp(numberOfCheckBoxes=2, label="", labelArray2=("Lowest point at Y=0",
                                    "Centre at origin"), value1=True, value2=True,
                                    columnWidth3=(190, 140, 140))
    _UI["snap"] = cmds.floatFieldGrp(label="Snap grid to (m, 0 = off)", value1=0.0, columnWidth2=cw2,
                                     annotation="Rounds the cell size so every vertex lands on this grid "
                                                "(e.g. 1 for a 1 m level-editor grid). Rescales slightly.")
    cmds.setParent("..")

    cmds.frameLayout(label="Low-poly mesh", marginWidth=6, marginHeight=6, collapsable=True)
    _UI["grid"] = cmds.optionMenuGrp(label="Sampling grid", columnWidth2=cw2,
                                     annotation="Finest possible vertex spacing. Higher = more accurate, slower.")
    for g in ("129", "257", "513", "1025", "2049"):
        cmds.menuItem(label=g)
    cmds.optionMenuGrp(_UI["grid"], edit=True, value="513")
    _UI["mode"] = cmds.radioButtonGrp(numberOfRadioButtons=2, label="Detail by",
                                      labelArray2=("Max error", "Triangle count"), select=1,
                                      changeCommand=_toggle_mode, columnWidth3=(190, 120, 120))
    _UI["err"] = cmds.floatFieldGrp(label="Max error (m)", value1=2.0, columnWidth2=cw2,
                                    annotation="Largest allowed height difference between mesh and terrain.")
    _UI["tris"] = cmds.intFieldGrp(label="Target triangles", value1=20000, columnWidth2=cw2, enable=False)
    _UI["shade"] = cmds.radioButtonGrp(numberOfRadioButtons=2, label="Shading",
                                       labelArray2=("Faceted (hard)", "Smooth"), select=1,
                                       columnWidth3=(190, 120, 120))
    cmds.setParent("..")

    cmds.frameLayout(label="Roads & flat pads (curves)", marginWidth=6, marginHeight=6, collapsable=True)
    cmds.text(label="  Open curves flatten a road strip; closed curves flatten everything inside.\n"
                    "  Draw them over a built terrain (top view), then Rebuild.", align="left")
    cmds.rowLayout(numberOfColumns=2, adjustableColumn=1, columnWidth2=(380, 130))
    _UI["curves"] = cmds.textScrollList(allowMultiSelection=True, height=70)
    cmds.columnLayout(adjustableColumn=True, rowSpacing=2)
    cmds.button(label="Add selected", command=_add_curves)
    cmds.button(label="Remove", command=_remove_curves)
    cmds.button(label="Clear", command=_clear_curves)
    cmds.setParent("..")
    cmds.setParent("..")
    _UI["rw"] = cmds.floatFieldGrp(numberOfFields=2, label="Road width / blend (m)", value1=8.0, value2=15.0,
                                   columnWidth3=cw3, annotation="Blend = distance over which the cut/fill "
                                                                "fades back into the terrain (also used for pads).")
    _UI["rmode"] = cmds.radioButtonGrp(numberOfRadioButtons=2, label="Road height",
                                       labelArray2=("Follow terrain", "Curve height"), select=1,
                                       columnWidth3=(190, 120, 120))
    _UI["rsmooth"] = cmds.floatFieldGrp(label="Smooth along road (m)", value1=60.0, columnWidth2=cw2,
                                        annotation="Follow terrain mode: how far bumps are smoothed out along the road.")
    cmds.setParent("..")

    cmds.frameLayout(label="Chunks, LODs & edges", marginWidth=6, marginHeight=6, collapsable=True)
    _UI["chunks"] = cmds.optionMenuGrp(label="Chunks per side", columnWidth2=cw2)
    for c in ("1", "2", "4", "8", "16"):
        cmds.menuItem(label=c)
    _UI["chunkopt"] = cmds.checkBoxGrp(numberOfCheckBoxes=1, label="", label1="Own UVs + textures per chunk",
                                       value1=False, columnWidth2=(190, 250))
    _UI["lod"] = cmds.intFieldGrp(label="LOD levels", value1=1, columnWidth2=cw2,
                                  annotation="1 = no extra LODs. Hidden groups name_LOD1, LOD2... are added.")
    _UI["lodf"] = cmds.floatFieldGrp(label="LOD error multiplier", value1=2.0, columnWidth2=cw2)
    _UI["estep"] = cmds.intFieldGrp(label="Lock edges every N cells (0=off)", value1=0, columnWidth2=cw2,
                                    annotation="Chunk and terrain edges get a vertex exactly every N grid cells "
                                               "at every LOD, so pieces always meet without cracks.")
    _UI["emode"] = cmds.radioButtonGrp(numberOfRadioButtons=3, label="Edge geometry",
                                       labelArray3=("None", "Skirts", "Solid base"), select=1,
                                       columnWidth4=(190, 80, 80, 100))
    _UI["edepth"] = cmds.floatFieldGrp(label="Skirt / base depth (m)", value1=10.0, columnWidth2=cw2)
    cmds.setParent("..")

    cmds.frameLayout(label="Texture maps", marginWidth=6, marginHeight=6, collapsable=True)
    _UI["nfmt"] = cmds.checkBoxGrp(numberOfCheckBoxes=2, label="Normal map",
                                   labelArray2=("OpenGL Y+ (Godot/Maya)", "DirectX Y- (Unreal)"),
                                   value1=True, value2=False, columnWidth3=(190, 170, 150))
    _UI["nsize"] = cmds.intFieldGrp(label="Size, long side (0 = DEM res)", value1=2048, columnWidth2=cw2)
    _UI["nstr"] = cmds.floatFieldGrp(numberOfFields=2, label="Normal strength / blur (px)", value1=1.0,
                                     value2=0.0, columnWidth3=cw3,
                                     annotation="Lower strength or add blur to keep the faceted look.")
    _UI["nopt"] = cmds.checkBoxGrp(numberOfCheckBoxes=3, label="",
                                   labelArray3=("16-bit normals", "16-bit height PNG", "Preview material"),
                                   value1=False, value2=False, value3=True,
                                   columnWidth4=(190, 110, 130, 120))
    _UI["exr"] = cmds.checkBoxGrp(numberOfCheckBoxes=1, label="Height EXR (32-bit float)",
                                  label1="Export", value1=True, columnWidth2=(190, 110),
                                  annotation="Heights in metres (same as mesh Y), same size as the normal map.")
    _UI["exrch"] = cmds.radioButtonGrp(numberOfRadioButtons=3, label="EXR channels",
                                       labelArray3=("R (Godot)", "Y (gray)", "RGB"), select=1,
                                       columnWidth4=(190, 90, 90, 70))
    _UI["extra"] = cmds.checkBoxGrp(numberOfCheckBoxes=3, label="Extra maps",
                                    labelArray3=("Masks RGBA", "Flow", "Cavity"), value1=True, value2=False,
                                    value3=False, columnWidth4=(190, 110, 70, 80),
                                    annotation="Masks: R slope, G curvature, B height, A ambient occlusion. "
                                               "Flow: where water collects. Cavity: dark crevices, light edges.")
    _UI["ao"] = cmds.floatFieldGrp(label="AO radius (m)", value1=100.0, columnWidth2=cw2)
    _UI["cav"] = cmds.floatFieldGrp(numberOfFields=2, label="Cavity radius (m) / contrast", value1=5.0,
                                    value2=1.0, columnWidth3=cw3,
                                    annotation="Radius = size of the cracks and edges it picks up. "
                                               "Small (1-5 m) for rock detail, larger for gullies and ridges.")
    cmds.setParent("..")

    cmds.frameLayout(label="Collision", marginWidth=6, marginHeight=6, collapsable=True)
    _UI["colerr"] = cmds.floatFieldGrp(label="Collision mesh error (m, 0=off)", value1=0.0, columnWidth2=cw2,
                                       annotation="Separate coarser mesh named <name>_colonly - Godot makes it "
                                                  "a collision shape on import.")
    _UI["colgrid"] = cmds.checkBoxGrp(numberOfCheckBoxes=1, label="", label1="Collision grid EXR (HeightMapShape3D)",
                                      value1=False, columnWidth2=(190, 280))
    cmds.setParent("..")

    cmds.frameLayout(label="Output", marginWidth=6, marginHeight=6, collapsable=True)
    _UI["out"] = cmds.textFieldButtonGrp(label="Map folder (empty = next to file)", buttonLabel="Browse",
                                         buttonCommand=_browse_dir, adjustableColumn=2,
                                         columnWidth3=(190, 240, 60))
    _UI["name"] = cmds.textFieldGrp(label="Name", text="terrain", columnWidth2=(190, 200))
    cmds.setParent("..")

    cmds.rowLayout(numberOfColumns=2, adjustableColumn=2, columnWidth2=(130, 380),
                   columnAttach2=("both", "both"))
    cmds.button(label="Preview", height=40, command=_preview,
                annotation="Triangle counts and sizes without building anything.")
    cmds.button(label="Build Terrain", height=40, command=_run)
    cmds.setParent("..")
    cmds.rowLayout(numberOfColumns=2, adjustableColumn=2, columnWidth2=(255, 255),
                   columnAttach2=("both", "both"))
    cmds.button(label="Load settings from selected", command=_load_from_selected,
                annotation="Fill this window with the settings stored on a built terrain.")
    cmds.button(label="Rebuild selected (current settings)", command=_rebuild_selected,
                annotation="Replace the selected terrain in place, re-reading its road curves.")
    cmds.setParent("..")


# =============================================================================
#  Command line (outside Maya): maps + OBJ, useful for batch work / testing
# =============================================================================

def _cli(argv):
    import argparse
    import json
    ap = argparse.ArgumentParser(description="Heightmap -> low-poly OBJ + texture maps")
    ap.add_argument("path")
    ap.add_argument("--preset", help="JSON preset file")
    ap.add_argument("--roads", help="JSON file: list of {name, points: [[x,y,z]...], closed}")
    ap.add_argument("--preview", action="store_true", help="only print triangle counts")
    ap.add_argument("--set", nargs="*", default=[], metavar="KEY=VALUE", help="any option, e.g. chunks=4")
    a = ap.parse_args(argv)
    o = {}
    if a.preset:
        with open(a.preset) as fh:
            o.update(json.load(fh))
    for kv in a.set:
        k, v = kv.split("=", 1)
        d = DEFAULTS.get(k)
        if isinstance(d, bool):
            v = v.lower() in ("1", "true", "yes", "on")
        elif isinstance(d, int):
            v = int(v)
        elif isinstance(d, float):
            v = float(v)
        elif isinstance(d, tuple):
            v = tuple(int(x) for x in v.split(","))
        o[k] = v
    curves = None
    if a.roads:
        with open(a.roads) as fh:
            curves = json.load(fh)
    if a.preview:
        preview_terrain(a.path, curves, **o)
    else:
        o.setdefault("export_obj", True)
        build_terrain(a.path, curves=curves, **o)


if __name__ == "__main__":
    if IN_MAYA:
        show()
    else:
        _cli(sys.argv[1:])
