// The user guide: a dialog opened with F1 or the Help button in the header.

import { h } from "./dom";

interface Topic { id: string; title: string; body: string }

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = IS_MAC ? "⌘" : "Ctrl";
const k = (...keys: string[]) => keys.map((x) => `<kbd>${x}</kbd>`).join(" + ");

const TOPICS: Topic[] = [
  { id: "start", title: "Getting started", body: `
<p>Orbis builds terrain meshes for games: <b>hero planets</b> and <b>flat terrain</b>. Pick a mode at the top,
shape the ground in the left panel, watch it in the viewport, then set up the mesh and export it from the right panel.</p>
<ol>
  <li>Choose <b>Planet</b> or <b>Plane</b> in the header.</li>
  <li>Load a starter (<i>Source</i>), or start from <b>New</b> and add features.</li>
  <li>Tune <i>Base noise</i>, then add and place <i>Features</i>.</li>
  <li>Pick <i>Grid</i> or <i>Low-poly</i> under <i>Mesh</i> and check the triangle count in <i>Output</i>.</li>
  <li>Press <b>Export</b> for the mesh, and <b>Export textures</b> for the matching maps.</li>
</ol>
<p>Everything regenerates as you type. Your last session is restored when you come back.</p>` },

  { id: "view", title: "Viewport", body: `
<table>
  <tr><td>Orbit</td><td>Left-drag</td></tr>
  <tr><td>Pan</td><td>Right-drag</td></tr>
  <tr><td>Zoom</td><td>Mouse wheel</td></tr>
  <tr><td>Move a feature</td><td>Drag its square handle</td></tr>
</table>
<p>The buttons at the top right of the viewport:</p>
<ul>
  <li><b>LOD n</b>: cycles through the levels of detail (when there is more than one).</li>
  <li><b>Collision</b>: shows the collision mesh instead of the terrain (when collision is on).</li>
  <li><b>Top</b>: looks straight down. <b>Frame</b>: fits the terrain in view.</li>
  <li><b>Wire</b>: shows the triangles. <b>Gizmos</b>: shows feature outlines and handles.</li>
</ul>
<p>The strip at the bottom shows the position under the cursor (X / Z on a plane, latitude / longitude on a planet),
its height, the triangle count and the generation time.</p>` },

  { id: "planet", title: "Planets", body: `
<p>A planet is a cube whose six faces are subdivided and projected onto a sphere.</p>
<ul>
  <li><b>Radius</b> is in metres; heights are metres above it.</li>
  <li><b>Resolution</b> is cells per cube face (six faces in all).</li>
  <li><b>Fit noise to radius</b> sets base noise height and frequency to suit the size.</li>
  <li>Feature positions are <b>latitude / longitude</b> in degrees (longitude 0 faces +Z, 90 faces +X);
  sizes are metres along the surface.</li>
</ul>
<p>The faces always meet without cracks, including between chunks.</p>` },

  { id: "plane", title: "Flat terrain", body: `
<ul>
  <li><b>Size</b> is the width of the square in metres; <b>Resolution</b> is cells per side.</li>
  <li>Metres, x east, z south (north is −z), y up, centred on the origin.</li>
  <li><b>Load a NULLSTRIKE course</b> or <b>Import levels.gd</b> to bring in a course;
  <b>Copy for levels.gd</b> puts the current terrain on the clipboard as a <code>gen</code> entry.</li>
</ul>` },

  { id: "noise", title: "Base noise", body: `
<p>The rolling ground every feature sits on.</p>
<table>
  <tr><td>Seed</td><td>Changes the pattern. <b>Rnd</b> picks one.</td></tr>
  <tr><td>Floor</td><td>Lowest base height (m).</td></tr>
  <tr><td>Base height</td><td>Size of the hills (m).</td></tr>
  <tr><td>Exponent</td><td>Above 1 flattens the lowlands.</td></tr>
  <tr><td>Frequency</td><td>Smaller = broader hills.</td></tr>
  <tr><td>Octaves</td><td>Layers of finer detail.</td></tr>
  <tr><td>Roughness</td><td>Ridged detail on top (m), with its own frequency.</td></tr>
</table>
<p>Hover a setting's name for a short hint.</p>` },

  { id: "features", title: "Features", body: `
<p>Hand-placed shapes applied on top of the noise, <b>top to bottom</b>: a later feature can flatten or cut an earlier one.</p>
<ul>
  <li><b>+ Add</b> creates one at the centre; click a row to select it and open its settings.</li>
  <li>Row buttons: <b>↑ ↓</b> reorder, <b>⧉</b> duplicate, <b>×</b> delete (or ${k("Delete")} on the selected feature).</li>
  <li><b>⌖</b> next to a centre lets you click the terrain to place it. Or drag the square handle in the viewport.</li>
  <li>Canyons and ridges follow a <b>path</b>: press <i>Add points</i>, click the terrain for each point, then <i>Done</i> (or ${k("Esc")}).</li>
  <li>Optional settings have a checkbox: tick to use them.</li>
</ul>
<p>Types: Peak, Crater, Crater field, Ridge, Escarpment (plane), Canyon, Mesa, Basin, Flatten, Dunes, Terraces.</p>` },

  { id: "mesh", title: "Mesh and LODs", body: `
<ul>
  <li><b>Grid</b>: every cell becomes two triangles. Simple and even.</li>
  <li><b>Low-poly</b>: keeps triangles only where the shape needs them.
    <ul>
      <li><b>Max error</b> (m): how far the mesh may stray from the true surface. Exact: it is checked at every grid point.</li>
      <li><b>Target</b>: aim for a triangle count instead.</li>
    </ul></li>
  <li><b>Chunks</b> split the terrain into pieces (per side on a plane, per face on a planet).</li>
  <li><b>LOD levels</b> adds coarser copies; each level multiplies the error by <b>LOD error ×</b>.</li>
  <li><b>Lock edges</b> (e.g. 8) fixes chunk borders so neighbours at different LODs still meet without cracks.</li>
  <li><b>Edges</b> (plane): <i>Skirts</i> hang a wall down from the border; <i>Base</i> closes it into a solid block.</li>
  <li><b>Collision error</b> above 0 adds a simplified <code>_colonly</code> mesh, which Godot turns into collision.</li>
</ul>
<p>Low-poly needs a power-of-two grid, so 470 cells samples 512.</p>` },

  { id: "export", title: "Export", body: `
<ul>
  <li><b>GLB</b> for Godot (and Maya via Simply GLB); <b>OBJ</b> for anything else. FBX comes later.</li>
  <li><b>Units</b>: Metres for Godot, Centimetres for Maya. Y is up.</li>
  <li><b>Shading</b>: <i>Faceted</i> for hard low-poly looks, <i>Smooth</i> for shared normals.</li>
  <li><b>Wire colours</b> (GLB, faceted) writes per-triangle vertex colours for wireframe shaders.</li>
  <li><b>Output</b> lists triangles per LOD, vertices and the estimated file size before you export.</li>
</ul>` },

  { id: "textures", title: "Texture maps", body: `
<p><b>Export textures</b> bakes a ZIP of maps matched to the LOD0 mesh.</p>
<table>
  <tr><td>Normal GL / DX</td><td>OpenGL (Godot, Blender, Maya) or DirectX (Unreal, 3ds Max); optional 16-bit.</td></tr>
  <tr><td>Height EXR</td><td>32-bit float heights in metres.</td></tr>
  <tr><td>Masks</td><td>RGBA: slope, curvature, height, ambient occlusion.</td></tr>
  <tr><td>Cavity / Flow</td><td>Crevices, and where water would run.</td></tr>
  <tr><td>Normal in GLB</td><td>Embeds the normal map in the GLB's material.</td></tr>
</table>
<p>Planets bake a 3 × 2 atlas, or six image sets when <i>UV layout</i> is <i>Per face</i>.
On planes the top of the image is north.</p>` },

  { id: "files", title: "Projects and shortcuts", body: `
<p><b>New</b>, <b>Open</b> and <b>Save</b> work with <code>.opterrain.json</code> project files.
<b>Void</b> / <b>Bone</b> switches the dark and light themes.</p>
<table>
  <tr><td>User guide</td><td>${k("F1")}</td></tr>
  <tr><td>Undo</td><td>${k(MOD, "Z")}</td></tr>
  <tr><td>Redo</td><td>${k(MOD, "Shift", "Z")} or ${k(MOD, "Y")}</td></tr>
  <tr><td>Save project</td><td>${k(MOD, "S")}</td></tr>
  <tr><td>Frame terrain</td><td>${k("F")}</td></tr>
  <tr><td>Delete selected feature</td><td>${k("Delete")}</td></tr>
  <tr><td>Stop placing / close</td><td>${k("Esc")}</td></tr>
</table>` },
];

let open: HTMLDialogElement | null = null;

/** Opens the user guide (or closes it if it is already open). */
export function toggleHelp(topic = "start") {
  if (open) { const d = open; open = null; d.close(); return; }
  const body = h("div", { class: "help-body" });
  const nav = h("nav", { class: "help-nav" });
  const show = (id: string) => {
    const t = TOPICS.find((x) => x.id === id) ?? TOPICS[0];
    body.innerHTML = `<h2>${t.title}</h2>${t.body}`;
    body.scrollTop = 0;
    for (const b of nav.children) b.classList.toggle("on", (b as HTMLElement).dataset.id === t.id);
  };
  for (const t of TOPICS) nav.append(h("button", { "data-id": t.id, onclick: () => show(t.id) }, t.title));

  const dlg = h("dialog", { class: "help" },
    h("div", { class: "help-head" }, h("span", { class: "label" }, "User guide"),
      h("button", { class: "icon", title: "Close (Esc)", onclick: () => dlg.close() }, "×")),
    h("div", { class: "help-main" }, nav, body));
  dlg.addEventListener("close", () => { dlg.remove(); if (open === dlg) open = null; });
  dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); }); // click the backdrop
  document.body.append(dlg);
  open = dlg;
  show(topic);
  dlg.showModal();
}
