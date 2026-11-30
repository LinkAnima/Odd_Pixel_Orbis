// three.js viewport: the terrain, feature gizmos, orbit camera, picking and handle dragging.

import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { groundAt } from "../core/heightfield";
import { finalizePiece } from "../core/mesh";
import type { Piece } from "../core/lowpoly";
import type { Feature, Heightfield, Vec2 } from "../core/types";
import { dirToLatLon, latLonToDir, planetHeightAt, slerpPath, surfaceCircle, type PlanetField, type V3 } from "../core/planet";

export interface Handle { feature: number; key: string; point?: number; xz: Vec2 }

export interface ViewportEvents {
  onHover(xz: Vec2 | null, h: number): void;
  onPick(xz: Vec2): void;
  onDragHandle(h: Handle, xz: Vec2, done: boolean): void;
}

function cssColor(name: string): THREE.Color {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return new THREE.Color(v || "#888");
}

export class Viewport {
  readonly el: HTMLElement;
  private renderer: THREE.WebGLRenderer | null;
  private canvas: HTMLCanvasElement;
  /** False when WebGL is unavailable (the 3D view is off). */
  get has3D() { return this.renderer !== null; }
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(45, 1, 1, 100000);
  private controls: OrbitControls;
  private terrain = new THREE.Group();
  private wire: THREE.Group | null = null;
  private collision: THREE.Group | null = null;
  private chunkLines: THREE.Group | null = null;
  private pieces: Piece[] = [];
  private view = { lod: 0, shading: "faceted" as "faceted" | "smooth", collision: false, chunks: 1 };
  private outline: THREE.LineLoop | null = null;
  private gizmos = new THREE.Group();
  private handlesObj: THREE.Points | null = null;
  private hf: Heightfield | null = null;
  private pf: PlanetField | null = null;
  private handles: Handle[] = [];
  private dragging: Handle | null = null;
  private sun: THREE.DirectionalLight;
  private hemi: THREE.HemisphereLight;
  private lastSize = 0;
  picking = false;
  showWire = false;
  showGizmos = true;

  constructor(el: HTMLElement, private ev: ViewportEvents) {
    this.el = el;
    // Without WebGL (very old GPUs, blocked drivers) the 3D view is off but everything else still works.
    try {
      this.renderer = new THREE.WebGLRenderer({ antialias: true });
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      this.canvas = this.renderer.domElement;
    } catch (e) {
      console.warn("WebGL is not available: the 3D view is off.", e);
      this.renderer = null;
      this.canvas = document.createElement("canvas");
      el.append(Object.assign(document.createElement("div"), { className: "nogl",
        textContent: "The 3D view needs WebGL, which this computer's graphics driver has turned off. Generating and exporting still work." }));
    }
    el.prepend(this.canvas);
    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.hemi = new THREE.HemisphereLight(0xffffff, 0x404040, 1.1);
    this.sun = new THREE.DirectionalLight(0xffffff, 2.2);
    this.scene.add(this.hemi, this.sun, this.gizmos, this.terrain);
    new ResizeObserver(() => this.resize()).observe(el);
    this.bindPointer();
    this.applyTheme();
    this.renderer?.setAnimationLoop(() => {
      this.controls.update();
      this.renderer!.render(this.scene, this.camera);
    });
  }

  private resize() {
    const w = this.el.clientWidth;
    const h = this.el.clientHeight;
    if (!w || !h) return;
    this.renderer?.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  applyTheme() {
    this.scene.background = cssColor("--ground");
    this.colourTerrain();
    this.rebuildWire();
    this.rebuildCollision();
    this.rebuildChunkLines();
    if (this.outline) (this.outline.material as THREE.LineBasicMaterial).color = cssColor("--ink-muted");
  }

  /** A planet: picking and gizmos work in latitude / longitude. */
  setPlanet(pf: PlanetField) {
    const fresh = !this.pf || Math.abs(pf.radius - this.pf.radius) > 1e-6;
    this.pf = pf;
    this.hf = null;
    if (this.outline) { this.scene.remove(this.outline); this.outline.geometry.dispose(); this.outline = null; }
    this.controls.maxPolarAngle = Math.PI;
    if (fresh) { this.lastSize = -1; this.frame(); }
    const R = pf.radius;
    this.sun.position.set(-R * 2, R * 1.6, R * 2.4);
  }

  /** The dense heightfield: used for picking, gizmos and the outline. */
  setHeightfield(hf: Heightfield) {
    if (this.pf) { this.pf = null; this.lastSize = -1; this.controls.maxPolarAngle = Math.PI * 0.495; }
    this.hf = hf;
    this.rebuildOutline();
    if (Math.abs(hf.size - this.lastSize) > 1e-6) {
      this.lastSize = hf.size;
      this.frame();
    }
    const s = hf.size;
    this.sun.position.set(-s * 0.6, s * 0.7, -s * 0.35);
  }

  /** The meshes to show (all LODs + collision); `view` picks what is visible. */
  setPieces(pieces: Piece[], view: Partial<typeof this.view> = {}) {
    this.pieces = pieces;
    Object.assign(this.view, view);
    this.rebuildTerrain();
  }

  setView(view: Partial<typeof this.view>) {
    Object.assign(this.view, view);
    this.rebuildTerrain();
  }

  private rebuildTerrain() {
    for (const c of [...this.terrain.children]) { this.terrain.remove(c); (c as THREE.Mesh).geometry?.dispose(); }
    const lods = Math.max(0, ...this.pieces.map((p) => p.lod));
    const lod = Math.min(this.view.lod, lods);
    const faceted = this.view.shading === "faceted";
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: faceted, roughness: 0.95, metalness: 0 });
    for (const p of this.pieces) {
      if (p.kind !== "terrain" || p.lod !== lod) continue;
      const g = new THREE.BufferGeometry();
      if (faceted) {
        g.setAttribute("position", new THREE.BufferAttribute(p.positions, 3));
        g.setIndex(new THREE.BufferAttribute(p.faces, 1));
      } else {
        const m = finalizePiece(p, { shading: "smooth", barycentric: false, scale: 1 });
        g.setAttribute("position", new THREE.BufferAttribute(m.positions, 3));
        g.setAttribute("normal", new THREE.BufferAttribute(m.normals, 3));
        g.setIndex(new THREE.BufferAttribute(m.indices!, 1));
      }
      g.setAttribute("color", new THREE.BufferAttribute(new Float32Array(g.getAttribute("position").count * 3), 3));
      this.terrain.add(new THREE.Mesh(g, mat));
    }
    this.colourTerrain();
    this.rebuildWire();
    this.rebuildCollision();
    this.rebuildChunkLines();
  }

  private meshes(): THREE.Mesh[] { return this.terrain.children as THREE.Mesh[]; }

  /** Height-graded greys from the theme. */
  private colourTerrain() {
    const field = this.hf ?? this.pf;
    if (!field) return;
    const R = this.pf?.radius ?? 0;
    const dark = document.documentElement.dataset.theme !== "light";
    const lo = dark ? new THREE.Color("#2e2e33") : new THREE.Color("#8f8d86");
    const hi = dark ? new THREE.Color("#b3b2ab") : new THREE.Color("#f7f6f2");
    const base = dark ? new THREE.Color("#222226") : new THREE.Color("#a9a7a0");
    const { min, max } = field;
    const span = Math.max(max - min, 1e-6);
    const c = new THREE.Color();
    for (const m of this.meshes()) {
      const pos = m.geometry.getAttribute("position") as THREE.BufferAttribute;
      const col = m.geometry.getAttribute("color") as THREE.BufferAttribute;
      const arr = col.array as Float32Array;
      for (let k = 0; k < pos.count; k++) {
        const y = R ? Math.hypot(pos.getX(k), pos.getY(k), pos.getZ(k)) - R : pos.getY(k);
        if (y < min - 1e-3) c.copy(base);                  // skirts and the solid base
        else c.copy(lo).lerp(hi, Math.pow(Math.min((y - min) / span, 1), 0.85));
        arr[k * 3] = c.r; arr[k * 3 + 1] = c.g; arr[k * 3 + 2] = c.b;
      }
      col.needsUpdate = true;
    }
  }

  private rebuildWire() {
    if (this.wire) { this.scene.remove(this.wire); this.wire.traverse((o) => (o as THREE.LineSegments).geometry?.dispose()); this.wire = null; }
    if (!this.showWire || (!this.hf && !this.pf)) return;
    this.wire = new THREE.Group();
    const mat = new THREE.LineBasicMaterial({ color: cssColor("--grid"), transparent: true, opacity: 0.7 });
    for (const m of this.meshes()) this.wire.add(new THREE.LineSegments(new THREE.WireframeGeometry(m.geometry), mat));
    if (this.pf) this.wire.scale.setScalar(1.0004); else this.wire.position.y = this.hf!.size * 0.0002;
    this.scene.add(this.wire);
  }

  private rebuildCollision() {
    if (this.collision) { this.scene.remove(this.collision); this.collision.traverse((o) => (o as THREE.LineSegments).geometry?.dispose()); this.collision = null; }
    const col = this.pieces.find((p) => p.kind === "collision");
    if (!this.view.collision || !col || (!this.hf && !this.pf)) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(col.positions, 3));
    g.setIndex(new THREE.BufferAttribute(col.faces, 1));
    this.collision = new THREE.Group();
    this.collision.add(new THREE.LineSegments(new THREE.WireframeGeometry(g),
      new THREE.LineBasicMaterial({ color: cssColor("--ink"), transparent: true, opacity: 0.85 })));
    if (this.pf) this.collision.scale.setScalar(1.001); else this.collision.position.y = this.hf!.size * 0.0006;
    g.dispose();
    this.scene.add(this.collision);
  }

  /** Chunk borders on the ground. */
  private rebuildChunkLines() {
    if (this.chunkLines) { this.scene.remove(this.chunkLines); this.chunkLines.traverse((o) => (o as THREE.Line).geometry?.dispose()); this.chunkLines = null; }
    const n = this.view.chunks;
    const hf = this.hf;
    if (!hf || this.pf || n <= 1) return;
    this.chunkLines = new THREE.Group();
    const mat = new THREE.LineBasicMaterial({ color: cssColor("--ink-muted"), transparent: true, opacity: 0.9 });
    const half = hf.size / 2, lift = hf.size * 0.003;
    for (let k = 1; k < n; k++) {
      const c = -half + (k / n) * hf.size;
      for (const vertical of [true, false]) {
        const pts: THREE.Vector3[] = [];
        for (let s = 0; s <= 200; s++) {
          const u = -half + (s / 200) * hf.size;
          const [x, z] = vertical ? [c, u] : [u, c];
          pts.push(new THREE.Vector3(x, groundAt(hf, x, z) + lift, z));
        }
        this.chunkLines.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), mat));
      }
    }
    this.scene.add(this.chunkLines);
  }

  private rebuildOutline() {
    if (this.outline) { this.scene.remove(this.outline); this.outline.geometry.dispose(); }
    const hf = this.hf!;
    const half = hf.size / 2;
    const pts: THREE.Vector3[] = [];
    const steps = 64;
    const edge = (ax: number, az: number, bx: number, bz: number) => {
      for (let s = 0; s < steps; s++) {
        const x = ax + ((bx - ax) * s) / steps, z = az + ((bz - az) * s) / steps;
        pts.push(new THREE.Vector3(x, groundAt(hf, x, z), z));
      }
    };
    edge(-half, -half, half, -half); edge(half, -half, half, half);
    edge(half, half, -half, half); edge(-half, half, -half, -half);
    this.outline = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts),
      new THREE.LineBasicMaterial({ color: cssColor("--ink-muted") }));
    this.scene.add(this.outline);
  }

  setWire(on: boolean) { this.showWire = on; this.rebuildWire(); }

  frame() {
    if (this.pf) {
      const R = this.pf.radius + this.pf.max;
      this.camera.near = R * 0.002;
      this.camera.far = R * 60;
      this.camera.updateProjectionMatrix();
      this.controls.target.set(0, 0, 0);
      this.camera.position.set(R * 1.1, R * 1.2, R * 2.9);
      this.controls.maxDistance = R * 20;
      this.controls.minDistance = R * 1.02;
      return;
    }
    if (!this.hf) return;
    const s = this.hf.size;
    const mid = (this.hf.min + this.hf.max) / 2;
    this.camera.near = Math.max(0.5, s * 0.0005);
    this.camera.far = s * 20;
    this.camera.updateProjectionMatrix();
    this.controls.target.set(0, mid, 0);
    this.camera.position.set(s * 0.62, mid + s * 0.62, s * 0.86);
    this.controls.maxDistance = s * 6;
    this.controls.minDistance = s * 0.01;
  }

  topView() {
    if (this.pf) {
      const R = this.pf.radius + this.pf.max;
      this.controls.target.set(0, 0, 0);
      this.camera.position.set(0, R * 3.2, 0.001);
      return;
    }
    if (!this.hf) return;
    const s = this.hf.size;
    this.controls.target.set(0, this.hf.min, 0);
    this.camera.position.set(0, this.hf.max + s * 1.25, 0.001);
  }

  // --- gizmos --------------------------------------------------------------------------------

  /** A point on the surface: plane [x, z] or planet [lat, lon]. */
  surfacePoint(c: Vec2, lift = 0): THREE.Vector3 {
    if (this.pf) {
      const d = latLonToDir(c[0], c[1]);
      const r = this.pf.radius + planetHeightAt(this.pf, d) + lift;
      return new THREE.Vector3(d[0] * r, d[1] * r, d[2] * r);
    }
    const hf = this.hf!;
    return new THREE.Vector3(c[0], groundAt(hf, c[0], c[1]) + lift, c[1]);
  }

  private planetGizmos(features: Feature[], selected: number) {
    const pf = this.pf!;
    const R = pf.radius;
    const lift = (R + pf.max) * 0.004;
    const muted = cssColor("--ink-muted"), ink = cssColor("--ink"), signal = cssColor("--signal");
    const onSurface = (d: V3) => {
      const r = R + planetHeightAt(pf, d) + lift;
      return new THREE.Vector3(d[0] * r, d[1] * r, d[2] * r);
    };
    const line = (pts: THREE.Vector3[], sel: boolean, loop = false) => {
      const g = new THREE.BufferGeometry().setFromPoints(pts);
      const m = new THREE.LineBasicMaterial({ color: sel ? signal : muted, transparent: !sel, opacity: sel ? 1 : 0.8 });
      this.gizmos.add(loop ? new THREE.LineLoop(g, m) : new THREE.Line(g, m));
    };
    const hPos: number[] = [], hCol: number[] = [];
    const addHandle = (h: Handle, sel: boolean) => {
      this.handles.push(h);
      const p = onSurface(latLonToDir(h.xz[0], h.xz[1]));
      hPos.push(p.x, p.y, p.z);
      const c = sel ? signal : ink;
      hCol.push(c.r, c.g, c.b);
    };
    features.forEach((f, i) => {
      const sel = i === selected;
      const c = f.centre as Vec2 | undefined;
      const num = (k: string, d: number) => (f[k] === undefined ? d : Number(f[k]));
      if (c && f.type !== "craters") {
        line(surfaceCircle(latLonToDir(c[0], c[1]), num("radius", 100), R).map(onSurface), sel, true);
        addHandle({ feature: i, key: "centre", xz: c }, sel);
      }
      if (f.type === "canyon" || f.type === "ridge") {
        const pts = ((f.points as Vec2[] | undefined) ?? []);
        const dirs = pts.map((p) => latLonToDir(p[0], p[1]));
        const dense: THREE.Vector3[] = [];
        for (let k = 0; k < dirs.length - 1; k++) dense.push(...slerpPath(dirs[k], dirs[k + 1], 32).slice(k ? 1 : 0).map(onSurface));
        if (dense.length > 1) line(dense, sel);
        pts.forEach((p, k) => addHandle({ feature: i, key: "points", point: k, xz: p }, sel));
      }
    });
    if (hPos.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.Float32BufferAttribute(hPos, 3));
      g.setAttribute("color", new THREE.Float32BufferAttribute(hCol, 3));
      this.handlesObj = new THREE.Points(g, new THREE.PointsMaterial({ size: 9, sizeAttenuation: false, vertexColors: true }));
      this.handlesObj.renderOrder = 5;
      this.gizmos.add(this.handlesObj);
    } else this.handlesObj = null;
  }

  setFeatures(features: Feature[], selected: number) {
    this.gizmos.clear();
    this.handles = [];
    if (this.pf && this.showGizmos) { this.planetGizmos(features, selected); return; }
    if (!this.hf || !this.showGizmos) { this.handlesObj = null; return; }
    const hf = this.hf;
    const lift = hf.size * 0.0015;
    const muted = cssColor("--ink-muted");
    const ink = cssColor("--ink");
    const signal = cssColor("--signal");
    const onGround = (x: number, z: number) => new THREE.Vector3(x, groundAt(hf, x, z) + lift, z);
    const line = (pts: THREE.Vector3[], sel: boolean, loop = false) => {
      const g = new THREE.BufferGeometry().setFromPoints(pts);
      const m = new THREE.LineBasicMaterial({ color: sel ? signal : muted, transparent: !sel, opacity: sel ? 1 : 0.8 });
      const obj = loop ? new THREE.LineLoop(g, m) : new THREE.Line(g, m);
      obj.renderOrder = sel ? 3 : 2;
      this.gizmos.add(obj);
    };
    const circle = (c: Vec2, r: number, sel: boolean) => {
      const pts: THREE.Vector3[] = [];
      for (let k = 0; k < 96; k++) {
        const a = (k / 96) * Math.PI * 2;
        pts.push(onGround(c[0] + Math.cos(a) * r, c[1] + Math.sin(a) * r));
      }
      line(pts, sel, true);
    };
    const half = hf.size / 2;
    const lineAcross = (fn: (u: number) => Vec2, sel: boolean) => {
      const pts: THREE.Vector3[] = [];
      for (let k = 0; k <= 160; k++) {
        const p = fn(-half * 1.5 + (k / 160) * half * 3);
        if (Math.abs(p[0]) <= half && Math.abs(p[1]) <= half) pts.push(onGround(p[0], p[1]));
        else if (pts.length > 1) { line(pts.splice(0), sel); }
        else pts.length = 0;
      }
      if (pts.length > 1) line(pts, sel);
    };

    const hPos: number[] = [];
    const hCol: number[] = [];
    const addHandle = (h: Handle, sel: boolean) => {
      if (Math.abs(h.xz[0]) > half || Math.abs(h.xz[1]) > half) return;
      this.handles.push(h);
      const p = onGround(h.xz[0], h.xz[1]);
      hPos.push(p.x, p.y + lift, p.z);
      const c = sel ? signal : ink;
      hCol.push(c.r, c.g, c.b);
    };

    features.forEach((f, i) => {
      const sel = i === selected;
      const num = (k: string, d: number) => (f[k] === undefined ? d : Number(f[k]));
      const c = f.centre as Vec2 | undefined;
      switch (f.type) {
        case "peak": case "mesa": case "basin": case "crater":
          if (c) { circle(c, num("radius", 300), sel); addHandle({ feature: i, key: "centre", xz: c }, sel); }
          break;
        case "flatten":
          if (c) {
            if (f.size) {
              const s = f.size as Vec2;
              line([onGround(c[0] - s[0] / 2, c[1] - s[1] / 2), onGround(c[0] + s[0] / 2, c[1] - s[1] / 2),
                onGround(c[0] + s[0] / 2, c[1] + s[1] / 2), onGround(c[0] - s[0] / 2, c[1] + s[1] / 2)], sel, true);
            } else circle(c, num("radius", 300), sel);
            addHandle({ feature: i, key: "centre", xz: c }, sel);
          }
          break;
        case "terraces":
          if (c) { circle(c, num("radius", 500), sel); addHandle({ feature: i, key: "centre", xz: c }, sel); }
          break;
        case "ridge": {
          const a = num("angle", 0), zc = num("z", 0), cv = num("curve", 0), cf = num("curve_freq", 0.001);
          const at = (u: number, v: number): Vec2 => [u * Math.cos(a) - v * Math.sin(a), u * Math.sin(a) + v * Math.cos(a)];
          lineAcross((u) => at(u, zc + cv * Math.sin(u * cf)), sel);
          for (const px of (f.passes as number[] | undefined) ?? []) {
            const p = at(px, zc + cv * Math.sin(px * cf));
            if (sel) circle(p, num("pass_width", 140), sel);
          }
          break;
        }
        case "escarpment": {
          const zc = num("z", 0), cv = num("curve", 0), cf = num("curve_freq", 0.0015);
          lineAcross((x) => [x, zc + cv * Math.sin(x * cf)], sel);
          break;
        }
        case "canyon": {
          const pts = (f.points as Vec2[] | undefined) ?? [];
          if (pts.length > 1) {
            const dense: THREE.Vector3[] = [];
            for (let k = 0; k < pts.length - 1; k++) {
              const [a, b] = [pts[k], pts[k + 1]];
              const n = Math.max(2, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / (hf.size / 200)));
              for (let s = 0; s < n; s++) dense.push(onGround(a[0] + ((b[0] - a[0]) * s) / n, a[1] + ((b[1] - a[1]) * s) / n));
            }
            const last = pts[pts.length - 1];
            dense.push(onGround(last[0], last[1]));
            // only the parts over the terrain (NULLSTRIKE canyons run off the map edge)
            let run: THREE.Vector3[] = [];
            for (const q of dense) {
              if (Math.abs(q.x) <= half && Math.abs(q.z) <= half) run.push(q);
              else { if (run.length > 1) line(run, sel); run = []; }
            }
            if (run.length > 1) line(run, sel);
          }
          pts.forEach((p, k) => {
            if (Math.abs(p[0]) <= half && Math.abs(p[1]) <= half) addHandle({ feature: i, key: "points", point: k, xz: p }, sel);
          });
          break;
        }
        default: break;
      }
    });

    if (hPos.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.Float32BufferAttribute(hPos, 3));
      g.setAttribute("color", new THREE.Float32BufferAttribute(hCol, 3));
      this.handlesObj = new THREE.Points(g, new THREE.PointsMaterial({ size: 9, sizeAttenuation: false, vertexColors: true, depthTest: false }));
      this.handlesObj.renderOrder = 5;
      this.gizmos.add(this.handlesObj);
    } else this.handlesObj = null;
  }

  // --- picking -------------------------------------------------------------------------------

  /** Ray-marches the heightfield: the ground point under the mouse, or null. */
  groundUnder(clientX: number, clientY: number): Vec2 | null {
    const r = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, this.camera);
    const o = ray.ray.origin, d = ray.ray.direction;
    if (this.pf) return this.planetUnder(o, d);
    const hf = this.hf;
    if (!hf) return null;
    const half = hf.size / 2;
    // clip the ray to the terrain's bounding box
    let t0 = 0, t1 = hf.size * 30;
    for (const [oc, dc, lo, hi] of [[o.x, d.x, -half, half], [o.y, d.y, hf.min - 1, hf.max + 1], [o.z, d.z, -half, half]]) {
      if (Math.abs(dc) < 1e-9) { if (oc < lo || oc > hi) return null; continue; }
      let a = (lo - oc) / dc, b = (hi - oc) / dc;
      if (a > b) [a, b] = [b, a];
      t0 = Math.max(t0, a); t1 = Math.min(t1, b);
      if (t0 > t1) return null;
    }
    const step = (hf.size / hf.res) * 0.5;
    let prev = t0;
    const above = (t: number) => o.y + d.y * t - groundAt(hf, o.x + d.x * t, o.z + d.z * t);
    if (above(t0) < 0) return [o.x + d.x * t0, o.z + d.z * t0];
    for (let t = t0 + step; t <= t1 + step; t += step) {
      const tt = Math.min(t, t1);
      if (above(tt) < 0) {
        let a = prev, b = tt;
        for (let k = 0; k < 20; k++) { const m = (a + b) / 2; if (above(m) < 0) b = m; else a = m; }
        return [o.x + d.x * b, o.z + d.z * b];
      }
      prev = tt;
      if (tt === t1) break;
    }
    return null;
  }

  /** Ray-marches a planet: [lat, lon] of the surface point under the ray, or null. */
  private planetUnder(o: THREE.Vector3, d: THREE.Vector3): Vec2 | null {
    const pf = this.pf!;
    const Rout = pf.radius + pf.max + 1e-3;
    const b = o.dot(d), c = o.lengthSq() - Rout * Rout;
    const disc = b * b - c;
    if (disc < 0) return null;
    const t0 = Math.max(0, -b - Math.sqrt(disc)), t1 = -b + Math.sqrt(disc);
    const p = new THREE.Vector3();
    const below = (t: number) => {
      p.copy(o).addScaledVector(d, t);
      const l = p.length();
      return l < pf.radius + planetHeightAt(pf, [p.x / l, p.y / l, p.z / l]);
    };
    const step = (pf.radius * Math.PI) / (2 * pf.res) * 0.5;
    let prev = t0;
    for (let t = t0; t <= t1; t += step) {
      if (below(t)) {
        let a = prev, bb = t;
        for (let k = 0; k < 24; k++) { const m = (a + bb) / 2; if (below(m)) bb = m; else a = m; }
        p.copy(o).addScaledVector(d, bb);
        return dirToLatLon([p.x, p.y, p.z]);
      }
      prev = t;
    }
    return null;
  }

  /** Height under a surface coordinate. */
  heightAt(c: Vec2): number {
    if (this.pf) return planetHeightAt(this.pf, latLonToDir(c[0], c[1]));
    return this.hf ? groundAt(this.hf, c[0], c[1]) : 0;
  }

  /** Screen position (client px) of a ground point. */
  screenPos(xz: Vec2): [number, number] | null {
    if (!this.hf && !this.pf) return null;
    const r = this.canvas.getBoundingClientRect();
    const v = this.surfacePoint(xz).project(this.camera);
    if (v.z > 1) return null;
    return [r.left + ((v.x + 1) / 2) * r.width, r.top + ((1 - v.y) / 2) * r.height];
  }

  private handleUnder(clientX: number, clientY: number): Handle | null {
    if ((!this.hf && !this.pf) || !this.handles.length) return null;
    const r = this.canvas.getBoundingClientRect();
    let best: Handle | null = null;
    let bestD = 12;
    const v = new THREE.Vector3();
    for (const h of this.handles) {
      const w = this.surfacePoint(h.xz);
      // planet: skip handles on the far side
      if (this.pf && w.dot(this.camera.position.clone().sub(w)) < 0) continue;
      v.copy(w).project(this.camera);
      if (v.z > 1) continue;
      const sx = r.left + ((v.x + 1) / 2) * r.width;
      const sy = r.top + ((1 - v.y) / 2) * r.height;
      const dd = Math.hypot(sx - clientX, sy - clientY);
      if (dd < bestD) { bestD = dd; best = h; }
    }
    return best;
  }

  private bindPointer() {
    const c = this.canvas;
    let downAt: [number, number] | null = null;
    c.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      downAt = [e.clientX, e.clientY];
      if (this.picking) return;
      const h = this.handleUnder(e.clientX, e.clientY);
      if (h) {
        this.dragging = h;
        this.controls.enabled = false;
        c.setPointerCapture(e.pointerId);
      }
    });
    c.addEventListener("pointermove", (e) => {
      const xz = this.groundUnder(e.clientX, e.clientY);
      this.ev.onHover(xz, xz ? this.heightAt(xz) : 0);
      if (this.dragging && xz) this.ev.onDragHandle(this.dragging, xz, false);
      if (!this.dragging && !this.picking) c.style.cursor = this.handleUnder(e.clientX, e.clientY) ? "grab" : "";
    });
    c.addEventListener("pointerup", (e) => {
      if (this.dragging) {
        const xz = this.groundUnder(e.clientX, e.clientY);
        if (xz) this.ev.onDragHandle(this.dragging, xz, true);
        else this.ev.onDragHandle(this.dragging, this.dragging.xz, true);
        this.dragging = null;
        this.controls.enabled = true;
        return;
      }
      if (this.picking && downAt && Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) < 5) {
        const xz = this.groundUnder(e.clientX, e.clientY);
        if (xz) this.ev.onPick(xz);
      }
      downAt = null;
    });
    c.addEventListener("pointerleave", () => this.ev.onHover(null, 0));
  }
}
