import "./odd-pixel-ident.js"; // Odd Pixel startup ident: first, so it covers the page before anything else runs
import "./styles.css";
import sg500 from "@fontsource/space-grotesk/files/space-grotesk-latin-500-normal.woff2?url";
import sg700 from "@fontsource/space-grotesk/files/space-grotesk-latin-700-normal.woff2?url";
import jb400 from "@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2?url";
import jb500 from "@fontsource/jetbrains-mono/files/jetbrains-mono-latin-500-normal.woff2?url";

import presetsJson from "./core/presets.json";
import { FEATURE_DEF, FEATURE_DEFS, NOISE_FIELDS, newFeature, type FieldDef } from "./core/schema";
import type { Course } from "./core/levels-gd";
import { NULLSTRIKE_RES, NULLSTRIKE_WORLD_SIZE, parseLevelsGd, toGdLiteral } from "./core/levels-gd";
import type { Feature, FeatureType, GenSettings, Project, TextureSettings, Vec2 } from "./core/types";
import { DEFAULT_TEXTURES } from "./core/textures";
import { Runner } from "./core/runner";
import { PLANET_PRESETS } from "./core/planet-presets";
import { PLANET_FEATURE_DEF, PLANET_FEATURE_DEFS, newPlanetFeature, planetNoiseFor } from "./core/schema";
import { isPlanet, type Field } from "./core/jobs";
import { DEFAULT_MESH, isPow2, nextPow2, type MeshSettings, type PieceSet } from "./core/lowpoly";
import { safeName } from "./core/jobs";
import { Viewport, type Handle } from "./view/viewport";
import { download, fmt, h, label, pickFile, seg, toast } from "./ui/dom";
import { toggleHelp } from "./ui/help";

// --- fonts (bundled, so the desktop app works offline) -------------------------------------
for (const [family, url, weight] of [["Space Grotesk", sg500, "500"], ["Space Grotesk", sg700, "700"],
  ["Space Grotesk", sg500, "400"], ["JetBrains Mono", jb400, "400"], ["JetBrains Mono", jb500, "500"]]) {
  const f = new FontFace(family, `url(${url})`, { weight });
  document.fonts.add(f);
  f.load().catch(() => {});
}

// --- state ---------------------------------------------------------------------------------
const PRESETS = presetsJson as Course[];
const RESOLUTIONS = [64, 128, 256, 470, 512, 1024, 2048];
const PLANET_RES = [32, 64, 128, 256, 512, 1024];
const defOf = (t: FeatureType) => (isPlanetMode() ? PLANET_FEATURE_DEF[t] : FEATURE_DEF[t]);
const STORE_KEY = "oddpixel.terrain.project";
const THEME_KEY = "oddpixel.terrain.theme";

function defaultProject(): Project {
  return {
    app: "orbis", version: 1, mode: "planet",
    planet: { radius: PLANET_PRESETS[0].radius, res: PLANET_PRESETS[0].res },
    planetGen: structuredClone(PLANET_PRESETS[0].gen),
    plane: { size: 4000, res: 256 },
    gen: {
      name: "untitled", seed: 7, floor: 0, base: 200, exponent: 1.5, freq: 0.0007, octaves: 5,
      rough: 50, rough_freq: 0.0012,
      features: [
        { type: "crater", centre: [-650, 250], radius: 520, rim: 140, rim_width: 120, floor: 30, breaches: [300], breach_width: 160 },
        { type: "peak", centre: [800, -700], radius: 700, height: 420, sharp: 1.6 },
      ],
    },
    export: { name: "terrain", format: "glb", units: "m", shading: "faceted", barycentric: false, textures: { ...DEFAULT_TEXTURES } },
    mesh: { ...DEFAULT_MESH },
  };
}

function load<T>(key: string): T | null {
  try { const s = localStorage.getItem(key); return s ? (JSON.parse(s) as T) : null; } catch { return null; }
}
function save(key: string, v: unknown) {
  try { localStorage.setItem(key, typeof v === "string" ? v : JSON.stringify(v)); } catch { /* storage off */ }
}

let project: Project = sanitize(load<Project>(STORE_KEY)) ?? defaultProject();
let selected = -1;
let hf: Field | null = null;
let undo: string[] = [];
let redo: string[] = [];
let lastSnap = JSON.stringify(project);
let pickMode: null | { kind: "field"; feature: number; key: string } | { kind: "path"; feature: number } = null;

function sanitize(p: Project | null): Project | null {
  if (!p || !["orbis", "terrain-engine", "odd-pixel-terrain-engine"].includes(p.app) || !p.plane || !p.gen) return null;
  const d = defaultProject();
  return { ...d, ...p, app: "orbis", plane: { ...d.plane, ...p.plane }, export: { ...d.export, ...p.export, textures: { ...DEFAULT_TEXTURES, ...p.export?.textures } }, mesh: { ...d.mesh, ...p.mesh },
    gen: { ...p.gen, features: p.gen.features ?? [] }, mode: p.mode === "planet" ? "planet" : "plane",
    planet: { ...d.planet, ...p.planet }, planetGen: p.planetGen ? { ...p.planetGen, features: p.planetGen.features ?? [] } : d.planetGen };
}

const isPlanetMode = () => project.mode === "planet";
/** The settings being edited: the plane's or the planet's. */
const activeGen = (): GenSettings => (isPlanetMode() ? project.planetGen : project.gen);
const feats = () => (activeGen().features ??= []);

function commit() {
  const snap = JSON.stringify(project);
  if (snap === lastSnap) return;
  undo.push(lastSnap);
  if (undo.length > 200) undo.shift();
  redo = [];
  lastSnap = snap;
  save(STORE_KEY, snap);
  renderHeader();
}

function restore(snap: string) {
  project = JSON.parse(snap);
  lastSnap = snap;
  save(STORE_KEY, snap);
  if (selected >= feats().length) selected = feats().length - 1;
  renderAll();
  regen();
}

// --- generation + meshing pipeline ------------------------------------------------------------
const runner = new Runner();
let pieceSet: PieceSet | null = null;
let busy = false;
let needGen = false;
let needMesh = false;
let pumpTimer = 0;
let viewLod = 0;
let viewCollision = false;

/** Low-poly needs a power-of-two grid: 470 (NULLSTRIKE) samples 512 cells. */
function effectiveRes(): number {
  if (isPlanetMode()) return nextPow2(project.planet.res);
  const r = project.plane.res;
  return project.mesh.mode === "lowpoly" && !isPow2(r) ? nextPow2(r) : r;
}
const heightsKey = () => isPlanetMode()
  ? JSON.stringify(["planet", project.planetGen, project.planet.radius, effectiveRes()])
  : JSON.stringify([project.gen, project.plane.size, effectiveRes()]);

function regen(delay = 0) { needGen = true; schedule(delay); }
function remesh(delay = 0) { needMesh = true; schedule(delay); }
function schedule(delay: number) {
  clearTimeout(pumpTimer);
  pumpTimer = window.setTimeout(pump, delay);
}

async function pump() {
  if (busy) return;
  busy = true;
  try {
    while (needGen || needMesh) {
      if (needGen) {
        needGen = false;
        needMesh = true;
        setProgress(0);
        const planet = isPlanetMode();
        const r = await runner.generate({ gen: structuredClone(activeGen()) as GenSettings, size: project.plane.size, res: effectiveRes(),
          planetRadius: planet ? project.planet.radius : undefined }, (k) => setProgress(k * 0.8));
        if (planet !== isPlanetMode()) { needGen = true; continue; }
        hf = r.hf;
        if (isPlanet(hf)) viewport.setPlanet(hf); else viewport.setHeightfield(hf);
        viewport.setFeatures(feats(), selected);
        if (needGen) continue;
      }
      if (needMesh && hf) {
        needMesh = false;
        setProgress(0.85);
        if (hf.res !== effectiveRes() || isPlanet(hf) !== isPlanetMode()) { needGen = true; continue; }
        const r = await runner.mesh({ hf, mesh: { ...project.mesh }, name: safeName(project.export.name), key: heightsKey() });
        if (needGen) continue;
        pieceSet = r.set;
        viewLod = Math.min(viewLod, pieceSet.lodErrors.length - 1);
        viewport.setPieces(pieceSet.pieces, { shading: project.export.shading, lod: viewLod, collision: viewCollision,
          chunks: project.mesh.mode === "lowpoly" && !isPlanetMode() ? project.mesh.chunks : 1 });
        updateStats();
        renderVtools();
      }
    }
  } catch (e) {
    toast("Failed: " + (e as Error).message);
    console.error(e);
  } finally {
    busy = false;
    setProgress(null);
    if (needGen || needMesh) schedule(0);
  }
}

// --- layout -------------------------------------------------------------------------------------
const MARK = `<svg viewBox="-4 -4 136 136" aria-hidden="true"><path d="M0 28 H80 V48 H100 V128 H0 Z" fill="currentColor"/><rect x="108" y="0" width="20" height="20" fill="#FF5A1F"/></svg>`;

const app = document.getElementById("app")!;
const header = h("header");
const left = h("aside", { class: "left" });
const main = h("main");
const right = h("aside", { class: "right" });
app.append(header, left, main, right);

const bar = h("div", { class: "bar idle" }, h("i"));
const hud = h("div", { class: "hud" });
const banner = h("div", { class: "banner hidden" });
const vtools = h("div", { class: "vtools" });
main.append(bar, hud, banner, vtools);

function setProgress(k: number | null) {
  if (k === null) { bar.classList.add("idle"); return; }
  bar.classList.remove("idle");
  (bar.firstChild as HTMLElement).style.width = `${Math.round(k * 100)}%`;
}

const hover = { xz: null as Vec2 | null, h: 0 };
/** Plane: whole metres. Planet: lat / lon to 0.01 degrees. */
const roundCoord = (c: Vec2): Vec2 => isPlanetMode()
  ? [Math.round(c[0] * 100) / 100, Math.round(c[1] * 100) / 100] : [Math.round(c[0]), Math.round(c[1])];
function renderHud() {
  const parts: string[] = [];
  if (hover.xz && isPlanetMode()) parts.push(`LAT <b>${hover.xz[0].toFixed(1)}</b>`, `LON <b>${hover.xz[1].toFixed(1)}</b>`, `H <b>${hover.h.toFixed(1)}</b> M`);
  else if (hover.xz) parts.push(`X <b>${fmt(hover.xz[0])}</b>`, `Z <b>${fmt(hover.xz[1])}</b>`, `H <b>${hover.h.toFixed(1)}</b> M`);
  else parts.push("DRAG TO ORBIT · RIGHT-DRAG TO PAN · DRAG SQUARES TO MOVE");
  if (hf && pieceSet) parts.push(`TRIS <b>${fmt(pieceSet.lodTriangles[Math.min(viewLod, pieceSet.lodTriangles.length - 1)])}</b>`, `GEN <b>${fmt(hf.ms)}</b> MS`);
  hud.innerHTML = parts.map((p) => `<span>${p}</span>`).join("");
}

const viewport = new Viewport(main, {
  onHover(xz, hh) { hover.xz = xz; hover.h = hh; renderHud(); },
  onPick(xz) {
    if (!pickMode) return;
    const f = feats()[pickMode.feature];
    if (!f) { endPick(); return; }
    const p = roundCoord(xz);
    if (pickMode.kind === "field") {
      f[pickMode.key] = p;
      endPick();
    } else {
      const pts = (f.points as Vec2[] | undefined) ?? [];
      pts.push(p);
      f.points = pts;
    }
    commit();
    renderLeft();
    regen();
  },
  onDragHandle(hd: Handle, xz: Vec2, done: boolean) {
    const f = feats()[hd.feature];
    if (!f) return;
    const p = roundCoord(xz);
    if (hd.point !== undefined) (f.points as Vec2[])[hd.point] = p;
    else f[hd.key] = p;
    if (selected !== hd.feature) { selected = hd.feature; renderLeft(); } else refreshEditorValues();
    regen(done ? 0 : 60);
    if (done) commit();
  },
});

function startPick(mode: NonNullable<typeof pickMode>) {
  pickMode = mode;
  viewport.picking = true;
  main.classList.add("picking");
  banner.replaceChildren(
    h("span", null, mode.kind === "path" ? "Click the terrain to add path points" : "Click the terrain to place"),
    h("button", { onclick: endPick }, mode.kind === "path" ? "Done" : "Cancel"),
  );
  banner.classList.remove("hidden");
}
function endPickSilently() {
  pickMode = null;
  viewport.picking = false;
  main.classList.remove("picking");
  banner.classList.add("hidden");
}
function endPick() {
  pickMode = null;
  viewport.picking = false;
  main.classList.remove("picking");
  banner.classList.add("hidden");
  renderLeft();
}

// --- header ---------------------------------------------------------------------------------
function renderHeader() {
  const theme = document.documentElement.dataset.theme ?? "dark";
  header.replaceChildren(
    h("div", { class: "brand", innerHTML: MARK + `<div><div class="word">Orbis</div><div class="label sub">by Odd Pixel</div></div>` }),
    seg<"plane" | "planet">([["plane", "Plane"], ["planet", "Planet"]], project.mode, (m) => {
      if (m === project.mode) return;
      project.mode = m; selected = -1; endPickSilently(); commit(); renderAll(); regen();
    }),
    h("div", { class: "spacer" }),
    h("div", { class: "tools" },
      h("button", { class: "ghost", onclick: newProject }, "New"),
      h("button", { class: "ghost", onclick: openProject }, "Open"),
      h("button", { class: "ghost", onclick: saveProject }, "Save"),
      h("button", { class: "ghost", title: "Undo (Ctrl+Z)", onclick: doUndo, disabled: !undo.length }, "Undo"),
      h("button", { class: "ghost", title: "Redo (Ctrl+Shift+Z)", onclick: doRedo, disabled: !redo.length }, "Redo"),
      h("button", { class: "ghost", title: "User guide (F1)", onclick: () => toggleHelp() }, "Help"),
      h("button", { onclick: () => setTheme(theme === "dark" ? "light" : "dark") }, theme === "dark" ? "Void" : "Bone"),
    ),
  );
}

function setTheme(t: string) {
  document.documentElement.dataset.theme = t;
  save(THEME_KEY, JSON.stringify(t));
  viewport.applyTheme();
  viewport.setFeatures(feats(), selected);
  renderHeader();
}

// --- left panel: source, plane, noise, features ------------------------------------------------
function numInput(value: number, step: number | undefined, onInput: (v: number) => void): HTMLInputElement {
  return h("input", {
    type: "number", value: String(value), step: String(step ?? "any"),
    oninput: (e: Event) => { const v = parseFloat((e.target as HTMLInputElement).value); if (Number.isFinite(v)) onInput(v); },
    onchange: () => { commit(); renderHeader(); },
  });
}

function fieldRow(fd: FieldDef, obj: Record<string, unknown>, featureIndex: number | null): HTMLElement {
  const present = obj[fd.key] !== undefined;
  const value = present ? obj[fd.key] : fd.def;
  const title = h("span", { title: fd.hint ?? "" }, fd.label);
  const changed = () => { regen(40); };

  let control: HTMLElement;
  switch (fd.kind) {
    case "num":
      control = numInput(Number(value), fd.step, (v) => { obj[fd.key] = v; changed(); });
      break;
    case "angle":
      control = numInput(Math.round((Number(value) * 180) / Math.PI * 100) / 100, 1,
        (v) => { obj[fd.key] = (v * Math.PI) / 180; changed(); });
      title.append(h("small", null, "deg"));
      break;
    case "bool":
      control = h("input", { type: "checkbox", checked: value !== false,
        onchange: (e: Event) => { obj[fd.key] = (e.target as HTMLInputElement).checked; commit(); regen(); } });
      break;
    case "list":
      control = h("input", { type: "text", value: ((value as number[]) ?? []).map((x) => Math.round(x * 100) / 100).join(", "),
        placeholder: "e.g. -500, 400",
        oninput: (e: Event) => {
          obj[fd.key] = (e.target as HTMLInputElement).value.split(/[,\s]+/).map(Number).filter(Number.isFinite);
          changed();
        },
        onchange: () => commit() });
      break;
    case "vec2": case "latlon": {
      const v = value as Vec2;
      const ll = fd.kind === "latlon";
      const set = (k: 0 | 1) => (x: number) => { const cur = (obj[fd.key] as Vec2) ?? [...v]; cur[k] = x; obj[fd.key] = cur; changed(); };
      const show = (x: number) => (ll ? Math.round(x * 100) / 100 : Math.round(x));
      const inputs = h("div", { class: "pair", "data-vec": fd.key },
        numInput(show(v[0]), ll ? 1 : 10, set(0)), numInput(show(v[1]), ll ? 1 : 10, set(1)),
        featureIndex !== null && fd.key === "centre"
          ? h("button", { class: "icon", title: "Pick on the terrain", onclick: () => startPick({ kind: "field", feature: featureIndex, key: fd.key }) }, "⌖")
          : h("span"));
      return h("div", null, h("div", { class: "row" }, title, optionalToggle(fd, obj, present)),
        present || !fd.optional ? inputs : h("span"));
    }
    case "points": {
      const pts = (value as Vec2[]) ?? [];
      const list = h("div", { class: "points" });
      pts.forEach((p, k) => {
        list.append(h("div", { class: "pair" },
          numInput(isPlanetMode() ? Math.round(p[0] * 100) / 100 : Math.round(p[0]), isPlanetMode() ? 1 : 10, (x) => { p[0] = x; changed(); }),
          numInput(isPlanetMode() ? Math.round(p[1] * 100) / 100 : Math.round(p[1]), isPlanetMode() ? 1 : 10, (x) => { p[1] = x; changed(); }),
          h("button", { class: "icon", title: "Remove point", onclick: () => { pts.splice(k, 1); commit(); renderLeft(); regen(); } }, "×")));
      });
      return h("div", null,
        h("div", { class: "row" }, h("span", null, fd.label, h("small", null, `${pts.length} pts${isPlanetMode() ? " · lat / lon" : ""}`)),
          h("button", { onclick: () => { obj[fd.key] = pts; startPick({ kind: "path", feature: featureIndex! }); } }, "Add points")),
        list);
    }
  }
  if (fd.optional) {
    return h("div", null, h("div", { class: "row" }, title, optionalToggle(fd, obj, present)),
      present ? h("div", { class: "row" }, h("span"), control) : null);
  }
  return h("div", { class: "row" }, title, control);
}

function optionalToggle(fd: FieldDef, obj: Record<string, unknown>, present: boolean): HTMLElement {
  if (!fd.optional) return h("span");
  return h("input", { type: "checkbox", checked: present, title: "Use this setting",
    onchange: (e: Event) => {
      if ((e.target as HTMLInputElement).checked) obj[fd.key] = structuredClone(fd.def);
      else delete obj[fd.key];
      commit(); renderLeft(); regen();
    } });
}

/** After a drag, push the new numbers into the open editor without rebuilding it. */
function refreshEditorValues() {
  const f = feats()[selected];
  if (!f) return;
  const ed = left.querySelector(".editor");
  if (!ed) return;
  const c = ed.querySelector<HTMLElement>('[data-vec="centre"]');
  if (c && f.centre) {
    const ins = c.querySelectorAll("input");
    const r = roundCoord(f.centre as Vec2);
    ins[0].value = String(r[0]);
    ins[1].value = String(r[1]);
  }
  if (f.type === "canyon" || f.type === "ridge") renderLeft();
}

function renderLeft() {
  const scroll = left.scrollTop;
  const p = project;
  const sel = feats()[selected];

  // source
  let source: HTMLElement;
  let plane: HTMLElement;
  if (isPlanetMode()) {
    const presetSel = h("select", {
      onchange: (e: Event) => {
        const v = (e.target as HTMLSelectElement).value;
        (e.target as HTMLSelectElement).value = "";
        if (v) loadPlanetPreset(Number(v));
      } },
      h("option", { value: "" }, "Load a starter planet…"),
      ...PLANET_PRESETS.map((c, i) => h("option", { value: String(i) }, `${c.name} · ${fmt(c.radius)} m`)));
    source = h("section", null, label("Source"), h("div", { class: "row wide" }, presetSel));
    const resSel = h("select", { onchange: (e: Event) => { p.planet.res = Number((e.target as HTMLSelectElement).value); commit(); regen(); } },
      ...PLANET_RES.map((r) => h("option", { value: String(r), selected: r === p.planet.res }, String(r))));
    const R = p.planet.radius;
    const cell = (Math.PI * R) / (2 * p.planet.res);
    plane = h("section", null, label("Planet"),
      h("div", { class: "row" }, h("span", null, "Radius", h("small", null, "m")), numInput(R, 10, (v) => { if (v >= 1) { p.planet.radius = v; regen(150); } })),
      h("div", { class: "row" }, h("span", null, "Resolution", h("small", null, "cells / face")), resSel),
      h("div", { class: "btnrow", style: "margin-top:8px" },
        h("button", { title: "Set base noise height and frequency to suit this radius", onclick: () => {
          Object.assign(p.planetGen, planetNoiseFor(p.planet.radius)); commit(); renderLeft(); regen();
        } }, "Fit noise to radius")),
      h("p", { class: "hint" }, `${fmt(2 * Math.PI * R)} m round · ~${cell < 10 ? cell.toFixed(1) : fmt(cell)} m cells · 6 faces`));
  } else {
    const presetSel = h("select", {
      onchange: (e: Event) => {
        const v = (e.target as HTMLSelectElement).value;
        (e.target as HTMLSelectElement).value = "";
        if (v) loadCourse(PRESETS[Number(v)]);
      } },
      h("option", { value: "" }, "Load a NULLSTRIKE course…"),
      ...PRESETS.map((c, i) => h("option", { value: String(i) }, c.name + (c.title ? ` · ${c.title}` : ""))));
    source = h("section", null, label("Source"),
      h("div", { class: "row wide" }, presetSel),
      h("div", { class: "btnrow", style: "margin-top:8px" },
        h("button", { onclick: importLevels }, "Import levels.gd"),
        h("button", { onclick: copyForGodot, title: "Copy this terrain as a levels.gd \"gen\" entry" }, "Copy for levels.gd")));

    const resSel = h("select", { onchange: (e: Event) => { p.plane.res = Number((e.target as HTMLSelectElement).value); commit(); regen(); renderHeader(); } },
      ...RESOLUTIONS.map((r) => h("option", { value: String(r), selected: r === p.plane.res }, String(r))));
    if (!RESOLUTIONS.includes(p.plane.res)) resSel.append(h("option", { value: String(p.plane.res), selected: true }, String(p.plane.res)));
    plane = h("section", null, label("Plane"),
      h("div", { class: "row" }, h("span", null, "Size", h("small", null, "m")), numInput(p.plane.size, 100, (v) => { if (v >= 10) { p.plane.size = v; regen(150); } })),
      h("div", { class: "row" }, h("span", null, "Resolution", h("small", null, "cells")), resSel),
      h("p", { class: "hint" }, `${(p.plane.size / p.plane.res).toFixed(1)} m triangles · NULLSTRIKE maps are ${fmt(NULLSTRIKE_WORLD_SIZE)} m at ${NULLSTRIKE_RES}`));
  }

  // noise
  const g = activeGen() as Record<string, unknown>;
  const seedRow = h("div", { class: "row" }, h("span", null, "Seed"),
    h("div", { class: "pair", style: "grid-template-columns:1fr auto" },
      numInput(Number(g.seed ?? 7), 1, (v) => { g.seed = Math.trunc(v); regen(40); }),
      h("button", { title: "Random seed", onclick: () => { g.seed = Math.floor(Math.random() * 100000); commit(); renderLeft(); regen(); } }, "Rnd")));
  const noise = h("section", null, label("Base noise"), seedRow,
    ...NOISE_FIELDS.filter((f) => f.key !== "seed").map((fd) => fieldRow(fd, g, null)));

  // features
  const addSel = h("select", { style: "width:auto;height:26px",
    onchange: (e: Event) => {
      const t = (e.target as HTMLSelectElement).value as FeatureType;
      (e.target as HTMLSelectElement).value = "";
      if (!t) return;
      feats().push(isPlanetMode() ? newPlanetFeature(t, [0, 0]) : newFeature(t, [0, 0]));
      selected = feats().length - 1;
      commit(); renderLeft(); regen();
    } },
    h("option", { value: "" }, "+ Add"),
    ...(isPlanetMode() ? PLANET_FEATURE_DEFS : FEATURE_DEFS).map((d) => h("option", { value: d.type }, d.label)));

  const list = h("div", { class: "flist" });
  if (!feats().length) list.append(h("div", { class: "empty" }, "No features yet. Base noise only."));
  feats().forEach((f, i) => {
    const def = defOf(f.type);
    const act = (sym: string, title: string, fn: () => void) =>
      h("button", { title, onclick: (e: Event) => { e.stopPropagation(); fn(); commit(); renderLeft(); regen(); } }, sym);
    list.append(h("div", { class: "fitem" + (i === selected ? " sel" : ""),
      onclick: () => { selected = selected === i ? -1 : i; renderLeft(); viewport.setFeatures(feats(), selected); } },
      h("span", { class: "n" }, String(i + 1).padStart(2, "0")),
      h("span", null, h("i", { class: "sq" }), def?.label ?? f.type),
      h("span", { class: "acts" },
        act("↑", "Move up (applied earlier)", () => { if (i > 0) { [feats()[i - 1], feats()[i]] = [feats()[i], feats()[i - 1]]; selected = i - 1; } }),
        act("↓", "Move down (applied later)", () => { if (i < feats().length - 1) { [feats()[i + 1], feats()[i]] = [feats()[i], feats()[i + 1]]; selected = i + 1; } }),
        act("⧉", "Duplicate", () => { feats().splice(i + 1, 0, structuredClone(f)); selected = i + 1; }),
        act("×", "Delete", () => { feats().splice(i, 1); selected = -1; }))));
  });

  let editor: HTMLElement | null = null;
  if (sel && defOf(sel.type)) {
    const def = defOf(sel.type)!;
    editor = h("div", { class: "editor" },
      h("div", { class: "title" }, h("b", null, def.label), h("span", { class: "label" }, `#${String(selected + 1).padStart(2, "0")}`)),
      h("p", { class: "hint", style: "margin:0 0 10px" }, def.blurb),
      ...def.fields.map((fd) => fieldRow(fd, sel as Record<string, unknown>, selected)));
  }
  const features = h("section", null, label(`Features · ${feats().length}`, addSel), list, editor,
    h("p", { class: "hint" }, isPlanetMode() ? "Applied top to bottom. Positions are latitude / longitude; sizes are metres along the surface." : "Applied top to bottom, as in NULLSTRIKE."));

  left.replaceChildren(source, plane, noise, features);
  left.scrollTop = scroll;
  if (hf) viewport.setFeatures(feats(), selected);
}

// --- right panel: mesh + export ----------------------------------------------------------------
const statsEl = h("div", { class: "stats" });
const warnEl = h("div", { class: "warn" });

/** Totals over the pieces that get exported (all LODs, walls, collision). */
function estimate() {
  const e = project.export;
  let tris = 0, verts = 0, bytes = 0;
  for (const p of pieceSet?.pieces ?? []) {
    const f = p.faces.length / 3, v = p.positions.length / 3, hard = f - p.terrainFaces;
    tris += f;
    const vv = e.format === "obj" ? v : e.shading === "smooth" ? v + hard * 3 : f * 3;
    verts += vv;
    if (e.format === "glb") bytes += vv * (48 + (e.barycentric && e.shading === "faceted" ? 12 : 0)) + (e.shading === "smooth" ? f * 12 : 0);
    else bytes += v * 52 + f * (e.shading === "smooth" ? 44 : 80) + (e.shading === "smooth" ? v * 30 : 0);
  }
  return { tris, verts, bytes };
}

function updateStats() {
  const ps = pieceSet;
  const m = project.mesh;
  const rows: [string, string][] = [];
  if (ps) {
    if (m.mode === "lowpoly") {
      ps.lodErrors.forEach((err, k) => rows.push([ps.lodErrors.length > 1 ? `LOD${k}` : "Triangles",
        `${fmt(ps.lodTriangles[k])} · ${err < 10 ? err.toFixed(2) : err.toFixed(1)} m`]));
    } else rows.push(["Triangles", fmt(ps.lodTriangles[0])]);
    if (ps.collisionTriangles) rows.push(["Collision", fmt(ps.collisionTriangles)]);
    const terrainPieces = ps.pieces.filter((p) => p.kind === "terrain").length;
    rows.push(["Pieces", String(terrainPieces + (ps.collisionTriangles ? 1 : 0))]);
    const { verts, bytes } = estimate();
    rows.push(["Vertices", fmt(verts)]);
    rows.push(["File size", bytes > 1e6 ? `~${(bytes / 1e6).toFixed(1)} MB` : `~${fmt(bytes / 1e3)} KB`]);
    if (m.mode === "lowpoly") rows.push(["Built in", `${fmt(ps.ms)} ms`]);
  }
  if (isPlanetMode()) rows.push(["Radius", `${fmt(project.planet.radius)} m`]);
  else rows.push(["Extent", `${fmt(project.plane.size)} × ${fmt(project.plane.size)} m`]);
  rows.push(["Height", hf ? `${hf.min.toFixed(1)} → ${hf.max.toFixed(1)} m` : "–"]);
  statsEl.replaceChildren(...rows.flatMap(([a, b]) => [h("span", null, a), h("span", null, b)]));
  const total = estimate().tris;
  warnEl.textContent = total > 1_500_000
    ? (m.mode === "grid" ? "Heavy mesh. Switch to Low-poly, or lower the resolution." : "Heavy mesh. Raise the max error or lower the sampling grid.")
    : "";
  renderHud();
}

function meshSection(): HTMLElement {
  const m = project.mesh;
  const set = <K extends keyof MeshSettings>(k: K, v: MeshSettings[K], rerender = true) => {
    m[k] = v; commit(); if (rerender) renderRight(); remesh();
  };
  const num = (k: keyof MeshSettings, step: number, min = 0) =>
    numInput(Number(m[k]), step, (v) => { if (v >= min) { (m as unknown as Record<string, number>)[k] = v; remesh(150); } });
  const row = (label: string, ctl: HTMLElement, unit?: string) => h("div", { class: "row" }, h("span", null, label, unit ? h("small", null, unit) : null), ctl);

  const kids: (HTMLElement | null)[] = [
    label("Mesh"),
    row("Type", seg<"grid" | "lowpoly">([["grid", "Grid"], ["lowpoly", "Low-poly"]], m.mode, (v) => {
      m.mode = v; commit(); renderRight(); renderLeft(); regen();
    })),
  ];
  if (m.mode === "grid") {
    kids.push(h("p", { class: "hint" }, isPlanetMode() ? "Every cell of all six faces becomes two triangles." : "Every grid cell becomes two triangles: NULLSTRIKE's layout."));
  } else if (isPlanetMode()) {
    const res = effectiveRes();
    kids.push(
      row("Detail by", seg<"error" | "count">([["error", "Error"], ["count", "Count"]], m.detail, (v) => set("detail", v))),
      m.detail === "error" ? row("Max error", num("maxError", 0.1, 0.001), "m") : row("Target", num("targetTris", 1000, 2), "tris"),
      row("Chunks per face", h("select", { onchange: (e: Event) => set("chunks", Number((e.target as HTMLSelectElement).value)) },
        ...[1, 2, 4, 8].filter((n) => n <= res / 4).map((n) => h("option", { value: String(n), selected: n === Math.min(m.chunks, 8) }, String(n))))),
      m.chunks <= 1 && m.planetUv !== "faces" ? row("Split faces", h("input", { type: "checkbox", checked: m.splitFaces,
        onchange: (e: Event) => set("splitFaces", (e.target as HTMLInputElement).checked, false) })) : null,
      row("UV layout", seg<"atlas" | "faces">([["atlas", "Atlas 3×2"], ["faces", "Per face"]], m.planetUv, (v) => set("planetUv", v))),
      row("LOD levels", num("lodCount", 1, 1)),
      m.lodCount > 1 ? row("LOD error ×", num("lodFactor", 0.5, 1)) : null,
      row("Lock edges", num("edgeStep", 1, 0), "cells"),
      row("Collision error", num("collisionError", 0.5, 0), "m"),
      h("p", { class: "hint" }, [
        "Max error is measured in 3D and includes the planet's curvature. Faces always meet without cracks. ",
        m.lodCount > 1 || m.chunks > 1 ? (m.edgeStep > 0 ? "Locked edges: chunks at different LODs meet too. " : "Lock edges (e.g. 8) if chunks at different LODs must meet. ") : "",
        m.collisionError > 0 ? `Adds ${safeName(project.export.name)}_colonly.` : "Collision 0 = off.",
      ].join("")),
    );
  } else {
    const res = effectiveRes();
    kids.push(
      row("Detail by", seg<"error" | "count">([["error", "Error"], ["count", "Count"]], m.detail, (v) => set("detail", v))),
      m.detail === "error" ? row("Max error", num("maxError", 0.1, 0.001), "m") : row("Target", num("targetTris", 1000, 2), "tris"),
      row("Chunks per side", h("select", { onchange: (e: Event) => set("chunks", Number((e.target as HTMLSelectElement).value)) },
        ...[1, 2, 4, 8, 16].filter((n) => n <= res / 2).map((n) => h("option", { value: String(n), selected: n === m.chunks }, String(n))))),
      m.chunks > 1 ? row("UVs per chunk", h("input", { type: "checkbox", checked: m.perChunkUv,
        onchange: (e: Event) => set("perChunkUv", (e.target as HTMLInputElement).checked, false) })) : null,
      row("LOD levels", num("lodCount", 1, 1)),
      m.lodCount > 1 ? row("LOD error ×", num("lodFactor", 0.5, 1)) : null,
      row("Lock edges", num("edgeStep", 1, 0), "cells"),
      row("Edges", seg<"none" | "skirt" | "base">([["none", "None"], ["skirt", "Skirts"], ["base", "Base"]], m.edges, (v) => set("edges", v))),
      m.edges !== "none" ? row(m.edges === "skirt" ? "Skirt depth" : "Base depth", num("edgeDepth", 1, 0.01), "m") : null,
      row("Collision error", num("collisionError", 0.5, 0), "m"),
      h("p", { class: "hint" }, [
        res !== project.plane.res ? `Samples a ${res}-cell grid (power of two). ` : "",
        m.edgeStep > 0 ? "Locked edges: chunks and LODs meet without cracks. " : m.chunks > 1 || m.lodCount > 1 ? "Lock edges (e.g. 8) so chunks and LODs meet without cracks. " : "",
        m.collisionError > 0 ? `Adds ${safeName(project.export.name)}_colonly.` : "Collision 0 = off.",
      ].join("")),
    );
  }
  return h("section", null, ...kids);
}

function renderRight() {
  const e = project.export;
  const set = <K extends keyof typeof e>(k: K, v: (typeof e)[K]) => { e[k] = v; commit(); renderRight(); };
  right.replaceChildren(
    meshSection(),
    h("section", null, label("Export"),
      h("div", { class: "row" }, h("span", null, "Name"),
        h("input", { type: "text", value: e.name, oninput: (ev: Event) => { e.name = (ev.target as HTMLInputElement).value; }, onchange: () => { commit(); remesh(); } })),
      h("div", { class: "row" }, h("span", null, "Format"),
        seg<"glb" | "obj" | "fbx">([["glb", "GLB"], ["obj", "OBJ"], ["fbx", "FBX"]], e.format, (v) => set("format", v as "glb" | "obj"), ["fbx"])),
      h("div", { class: "row" }, h("span", null, "Units"),
        seg<"m" | "cm">([["m", "Metres"], ["cm", "Cm"]], e.units, (v) => set("units", v))),
      h("div", { class: "row" }, h("span", null, "Shading"),
        seg<"faceted" | "smooth">([["faceted", "Faceted"], ["smooth", "Smooth"]], e.shading, (v) => {
          set("shading", v); viewport.setView({ shading: v });
        })),
      e.format === "glb" && e.shading === "faceted"
        ? h("div", { class: "row" }, h("span", { title: "COLOR_0 = (1,0,0) (0,1,0) (0,0,1) per triangle, as NULLSTRIKE's neon_terrain shader reads" }, "Wire colours"),
          h("input", { type: "checkbox", checked: e.barycentric, onchange: (ev: Event) => set("barycentric", (ev.target as HTMLInputElement).checked) }))
        : null,
      h("p", { class: "hint" }, e.units === "m" ? "Metres for Godot. Y up." : "Centimetres for Maya. Y up."),
    ),
    textureSection(),
    h("section", null, label("Output"), statsEl, warnEl),
    h("section", null, h("button", { class: "primary", onclick: doExport }, `Export ${e.format.toUpperCase()}`),
      h("p", { class: "hint" }, "FBX export arrives in a later stage.")),
    h("div", { class: "foot" }, h("span", null, "V 0.3"), h("span", null, "50² + 1")),
  );
  updateStats();
}

function textureSection(): HTMLElement {
  const t = (project.export.textures ??= { ...DEFAULT_TEXTURES });
  const planet = isPlanetMode();
  const row = (text: string, ctl: HTMLElement, unit?: string, title?: string) =>
    h("div", { class: "row" }, h("span", { title }, text, unit ? h("small", null, unit) : null), ctl);
  const check = (k: keyof TextureSettings, text: string, title?: string) => row(text, h("input", { type: "checkbox", checked: Boolean(t[k]),
    onchange: (ev: Event) => { (t as unknown as Record<string, boolean>)[k] = (ev.target as HTMLInputElement).checked; commit(); renderRight(); } }), undefined, title);
  const num = (k: keyof TextureSettings, step: number) => numInput(Number(t[k]), step, (v) => { if (v >= 0) (t as unknown as Record<string, number>)[k] = v; });
  const sizes = planet ? [256, 512, 1024, 2048] : [256, 512, 1024, 2048, 4096];
  const C = t.size;
  return h("section", null, label("Textures"),
    row(planet ? "Face size" : "Size", h("select", { onchange: (e: Event) => { t.size = Number((e.target as HTMLSelectElement).value); commit(); renderRight(); } },
      ...sizes.map((n) => h("option", { value: String(n), selected: n === C }, String(n)))), "px"),
    check("normalGL", "Normal GL", "OpenGL (Y+): Godot, glTF, Blender, Maya"),
    check("normalDX", "Normal DX", "DirectX (Y-): Unreal, 3ds Max"),
    t.normalGL || t.normalDX ? check("normal16", "16-bit normals") : null,
    t.normalGL || t.normalDX ? row("Strength", num("strength", 0.1)) : null,
    check("height", "Height EXR", "32-bit float, metres"),
    check("masks", "Masks", "RGBA: slope, curvature, height, ambient occlusion"),
    t.masks ? row("AO radius", num("aoRadius", 5), "m · 0 auto") : null,
    check("cavity", "Cavity"),
    t.cavity ? row("Cavity radius", num("cavityRadius", 0.5), "m · 0 auto") : null,
    check("flow", "Flow"),
    project.export.format === "glb" ? check("embedNormal", "Normal in GLB", "Bakes the normal map into the GLB's material") : null,
    h("button", { class: "tex-export", onclick: doTextures }, "Export textures"),
    h("p", { class: "hint" }, planet
      ? (project.mesh.planetUv === "faces"
        ? `Six image sets of ${C} × ${C} px, one per face, matched to the LOD0 mesh.`
        : `One ${3 * C} × ${2 * C} px atlas per map (3 × 2 face cells), matched to the LOD0 mesh.`) + " Gutters are filled from the neighbouring face."
      : project.mesh.mode === "lowpoly" && project.mesh.chunks > 1 && project.mesh.perChunkUv
        ? `One image set per chunk, ${C} × ${C} px, matched to the LOD0 mesh.`
        : `${C} × ${C} px, matched to the LOD0 mesh. Top of the image is north.`),
  );
}

async function doTextures() {
  if (!hf) return;
  const btn = right.querySelector<HTMLButtonElement>("button.tex-export");
  if (btn) { btn.disabled = true; btn.textContent = "Baking…"; }
  try {
    const r = await runner.textures({ hf, mesh: { ...project.mesh }, settings: structuredClone(project.export), key: heightsKey() },
      (k) => { if (btn) btn.textContent = `Baking… ${Math.round(k * 100)}%`; });
    if (await download(r.parts as BlobPart[], r.mime, r.filename)) toast(`Exported ${r.filename} · ${r.pieces} map${r.pieces > 1 ? "s" : ""}`);
  } catch (e) {
    toast("Texture export failed: " + (e as Error).message);
  } finally {
    renderRight();
  }
}

function renderAll() { renderHeader(); renderLeft(); renderRight(); renderVtools(); }

function renderVtools() {
  const tb = (text: string, title: string, on: boolean, fn: () => void) =>
    h("button", { class: on ? "on" : "", title, onclick: () => { fn(); renderVtools(); } }, text);
  const lods = pieceSet?.lodErrors.length ?? 1;
  const hasCol = !!pieceSet?.collisionTriangles;
  vtools.replaceChildren(
    ...(lods > 1 ? [tb(`LOD ${Math.min(viewLod, lods - 1)}`, "Show the next LOD", false, () => {
      viewLod = (viewLod + 1) % lods; viewport.setView({ lod: viewLod }); renderHud();
    })] : []),
    ...(hasCol ? [tb("Collision", "Show the collision mesh", viewCollision, () => {
      viewCollision = !viewCollision; viewport.setView({ collision: viewCollision });
    })] : []),
    tb("Top", "Top view", false, () => viewport.topView()),
    tb("Frame", "Frame the terrain", false, () => viewport.frame()),
    tb("Wire", "Show triangles", viewport.showWire, () => viewport.setWire(!viewport.showWire)),
    tb("Gizmos", "Show feature outlines and handles", viewport.showGizmos, () => {
      viewport.showGizmos = !viewport.showGizmos; viewport.setFeatures(feats(), selected);
    }),
  );
}

// --- actions --------------------------------------------------------------------------------------
async function doExport() {
  if (!hf) return;
  const btn = right.querySelector<HTMLButtonElement>("button.primary");
  if (btn) { btn.disabled = true; btn.textContent = "Exporting…"; }
  try {
    const r = await runner.export({ hf, mesh: { ...project.mesh }, settings: structuredClone(project.export), key: heightsKey() },
      (k) => { if (btn) btn.textContent = `Baking… ${Math.round(k * 100)}%`; });
    if (await download(r.parts as BlobPart[], r.mime, r.filename)) toast(`Exported ${r.filename} · ${fmt(r.triangles)} triangles · ${r.pieces} piece${r.pieces > 1 ? "s" : ""}`);
  } catch (e) {
    toast("Export failed: " + (e as Error).message);
  } finally {
    renderRight();
  }
}

function loadCourse(c: Course) {
  project.gen = structuredClone(c.gen);
  project.gen.name = c.gen.name ?? c.name.toLowerCase();
  project.plane = { size: NULLSTRIKE_WORLD_SIZE, res: NULLSTRIKE_RES };
  project.export.name = (c.gen.name ?? c.name).toLowerCase().replace(/\s+/g, "_");
  selected = -1;
  commit();
  renderAll();
  regen();
  toast(`Loaded ${c.name}`);
}

function loadPlanetPreset(i: number) {
  const pp = PLANET_PRESETS[i];
  project.planetGen = structuredClone(pp.gen);
  project.planet = { radius: pp.radius, res: pp.res };
  project.export.name = pp.gen.name ?? "planet";
  selected = -1;
  commit();
  renderAll();
  regen();
  toast(`Loaded ${pp.name}`);
}

function newProject() {
  const mode = project.mode;
  project = defaultProject();
  project.mode = mode;
  project.gen.features = [];
  project.planetGen.features = [];
  selected = -1;
  commit();
  renderAll();
  regen();
}

function saveProject() {
  const name = (project.export.name || "terrain").replace(/[^\w-]+/g, "_");
  download([JSON.stringify(project, null, 2)], "application/json", `${name}.opterrain.json`);
}

async function openProject() {
  const file = await pickFile(".json,.opterrain.json");
  if (!file) return;
  try {
    const p = sanitize(JSON.parse(await file.text()));
    if (!p) throw new Error("not a Orbis project");
    project = p;
    selected = -1;
    commit();
    renderAll();
    regen();
    toast(`Opened ${file.name}`);
  } catch (e) {
    toast("Could not open: " + (e as Error).message);
  }
}

async function importLevels() {
  const file = await pickFile(".gd");
  if (!file) return;
  const courses = parseLevelsGd(await file.text());
  if (!courses.length) { toast("No courses found in " + file.name); return; }
  const dlg = h("dialog", null,
    h("h3", null, "Import from " + file.name),
    h("p", { class: "hint", style: "margin:0 0 14px" }, `${courses.length} courses. Pick one to load its terrain.`),
    h("div", { class: "flist", style: "max-height:360px;overflow:auto" },
      ...courses.map((c) => h("div", { class: "fitem", onclick: () => { dlg.close(); loadCourse(c); } },
        h("span", { class: "n" }, String(c.gen.features?.length ?? 0).padStart(2, "0")),
        h("span", null, c.name + (c.title ? ` · ${c.title}` : "")), h("span")))),
    h("div", { class: "btnrow", style: "margin-top:14px" }, h("button", { onclick: () => dlg.close() }, "Close")));
  dlg.addEventListener("close", () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

async function copyForGodot() {
  const txt = toGdLiteral(project.gen);
  try {
    await navigator.clipboard.writeText(txt);
    toast("Copied a levels.gd gen entry");
  } catch {
    const dlg = h("dialog", null, h("h3", null, "levels.gd entry"),
      h("p", { class: "hint" }, "Copy this into a course in levels.gd."),
      h("textarea", { rows: 12, value: txt, readOnly: true }),
      h("div", { class: "btnrow", style: "margin-top:12px" }, h("button", { onclick: () => dlg.close() }, "Close")));
    dlg.addEventListener("close", () => dlg.remove());
    document.body.append(dlg);
    dlg.showModal();
  }
}

function doUndo() {
  const s = undo.pop();
  if (!s) return;
  redo.push(lastSnap);
  restore(s);
}
function doRedo() {
  const s = redo.pop();
  if (!s) return;
  undo.push(lastSnap);
  restore(s);
}

window.addEventListener("keydown", (e) => {
  const typing = (e.target as HTMLElement).closest("input, textarea, select");
  const mod = e.ctrlKey || e.metaKey;
  if (e.key === "F1") { e.preventDefault(); toggleHelp(); return; }
  if (document.querySelector("dialog[open]")) return; // the guide or another dialog has the keys
  if (mod && e.key.toLowerCase() === "z" && !typing) { e.preventDefault(); e.shiftKey ? doRedo() : doUndo(); return; }
  if (mod && e.key.toLowerCase() === "y" && !typing) { e.preventDefault(); doRedo(); return; }
  if (mod && e.key.toLowerCase() === "s") { e.preventDefault(); saveProject(); return; }
  if (e.key === "Escape" && pickMode) { endPick(); return; }
  if (e.key.toLowerCase() === "f" && !mod && !e.altKey && !typing) { viewport.frame(); return; }
  if ((e.key === "Delete" || e.key === "Backspace") && !typing && selected >= 0) {
    feats().splice(selected, 1);
    selected = -1;
    commit(); renderLeft(); regen();
  }
});

// --- boot -----------------------------------------------------------------------------------------
document.documentElement.dataset.theme = load<string>(THEME_KEY) === "light" ? "light" : "dark";
viewport.applyTheme();
renderAll();
regen();

document.getElementById("boot")?.remove(); // the startup ident covers the page now

// for debugging from the console
/** The app's commands: used by the desktop menus (electron/main.cjs), its smoke test, and the console. */
Object.assign(window, { oddpixel: {
  get project() { return project; },
  get hf() { return hf; },
  get pieces() { return pieceSet; },
  get busy() { return busy || needGen || needMesh; },
  get usingWorker() { return runner.usingWorker; },
  viewport,
  newProject, openProject, saveProject, importLevels,
  undo: doUndo, redo: doRedo,
  help: toggleHelp,
  exportAs(format: "glb" | "obj") { project.export.format = format; commit(); renderRight(); return doExport(); },
  setMode(m: "plane" | "planet") {
    if (m === project.mode) return;
    project.mode = m; selected = -1; endPickSilently(); commit(); renderAll(); regen();
  },
  setTheme,
  topView: () => viewport.topView(),
  frame: () => viewport.frame(),
  toggleWire: () => { viewport.setWire(!viewport.showWire); renderVtools(); },
  /** Builds the current export in memory (no download) and returns its size in bytes. */
  async exportBytes(format: "glb" | "obj" = "glb") {
    if (!hf) return 0;
    const r = await runner.export({ hf, mesh: { ...project.mesh }, settings: { ...structuredClone(project.export), format }, key: heightsKey() });
    return r.parts.reduce((a, p) => a + (typeof p === "string" ? p.length : p.byteLength), 0);
  },
  /** Bakes the texture ZIP in memory (no download) and returns its size in bytes. */
  async textureBytes() {
    if (!hf) return 0;
    const r = await runner.textures({ hf, mesh: { ...project.mesh }, settings: structuredClone(project.export), key: heightsKey() });
    return r.parts.reduce((a, p) => a + (typeof p === "string" ? p.length : p.byteLength), 0);
  },
} });
export type { Feature };
