# Orbis: notes for Claude

**Orbis** is the product name; **Odd Pixel** is the team behind it (the owner's games
studio): say "Orbis" for the app, credit Odd Pixel as the maker ("by Odd Pixel").

Terrain and planet generator for games. One TypeScript
codebase that runs in the browser and as an Electron desktop app. It merges three of the owner's
earlier tools (originals in `reference/`):

- **Simply Terrain** (`reference/maya/simply_terrain.py`): Maya script, GeoTIFF / 16-bit PNG ->
  low-poly RTIN mesh + matched normal map, chunks, LODs, skirts, collision, EXR / mask exports.
- **Quad Poly Sphere Generator** (`reference/maya/quadpoly_sphere_generator.py`): cube
  subdivided and projected onto a sphere.
- **NULLSTRIKE's terrain generator** (`reference/nullstrike/terrain.gd`, courses in `levels.gd`):
  the owner's Godot 4.7.2 drone game; noise plus authored gameplay features.

## Why it exists

The owner's next game needs **many hand-made hero micro planets** with believable terrain, built
one by one in this app and exported to Godot. It must also make **flat terrain** for other
projects. Decisions the owner made:

- Separate app (not runtime generation in the game): every planet is a hero planet.
- Exports: **FBX, OBJ or GLB** (FBX not built yet). Godot 4.7.2 is the main target; meshes can
  also go into Maya, where the owner uses their own GLB exporter (Simply GLB).
- Runs in the **browser and as an Electron app**; TypeScript chosen over Python (Pyodide was too
  slow for the per-pixel loops).
- UI uses the **Odd Pixel brand** (design system artifact "Odd Pixel" on claude.ai): Void
  (dark) / Bone (light) themes, Space Grotesk + JetBrains Mono, square corners, mono caps labels,
  and exactly one signal-orange (#FF5A1F) "odd pixel" per view: here, the selected feature.
  Never use signal for anything else. The mark is built from the brand spec path
  `M0 28 H80 V48 H100 V128 H0 Z` with the pixel at (108, 0) on a 128 grid.

## Commands

```bash
npm install
npm run dev          # Vite dev server
npm test             # vitest: generator, RTIN, planets, exports, texture maps (39 tests)
npm run build        # tsc + Vite -> dist/index.html (single self-contained file)
npm run smoke        # headless Chrome run of dist/ with screenshots in smoke/ (needs Chrome)
npm run electron     # desktop app
npm run dist         # installer for this system -> dist-app/
npm run presets -- reference/nullstrike/levels.gd   # rebuild src/core/presets.json
npx tsx scripts/sample-exports.ts <dir>              # write sample GLB / OBJ files and texture ZIPs
```

Repository: https://github.com/LinkAnima/Odd_Pixel_Orbis (branch `main`).
Desktop builds (same setup as the owner's Odd Pixel Sound Engine): `.github/workflows/build.yml` builds
Windows (NSIS installer), Mac (arm64 dmg, signed ad hoc) and Linux (AppImage + deb) on every push to `main`,
then launches each packaged app with `--smoke-test` (see `runSmoke` in `electron/main.cjs`: starter planet,
worker, fonts, WebGL, GLB/OBJ export, plane mode, screenshot) before uploading the installers as artifacts.
A release made on GitHub (Releases > Draft a new release > new tag `vX.Y.Z`) gets the installers attached.
Installers are named `Orbis-Windows-Setup.exe`, `Orbis-Mac.dmg`, `Orbis-Linux.AppImage/.deb`.
`pages.yml` deploys the web app to GitHub Pages (skips while Pages is off).

## Architecture

| Path | What |
|---|---|
| `src/core/heightfield.ts` | plane height function: exact port of terrain.gd (noise + 10 features) |
| `src/core/planet.ts` | quad sphere: faces, equi-angular warp, planet height function, lat/lon |
| `src/core/craterfield.ts` | "craters" scatter feature (plane + planet), 3D spatial hash |
| `src/core/schema.ts` | feature field definitions for the editor (plane + planet sets) |
| `src/core/rtin.ts` | RTIN errors (exact, see below), triangle extraction, target search |
| `src/core/lowpoly.ts` | pieces: chunks, LODs, skirts/base, collision; planet meshing + seam sync |
| `src/core/mesh.ts` | piece -> faceted/smooth arrays (hard walls, normals shared across seams), tangents |
| `src/core/textures.ts` | texture bake: normal map (GL/DX) matched to the mesh, height EXR, masks, cavity, flow |
| `src/core/jobs.ts`, `runner.ts`, `gen.worker.ts` | work runs in a Web Worker (inline blob), with a main-thread fallback |
| `src/core/levels-gd.ts` | NULLSTRIKE levels.gd import and "Copy for levels.gd" export |
| `src/export/` | GLB, OBJ, ZIP, PNG, EXR writers (no dependencies) |
| `src/view/viewport.ts` | three.js viewport, gizmos, picking (ray-march), handle dragging |
| `src/main.ts`, `src/ui/`, `src/styles.css` | app, panels, project state, undo |
| `src/ui/help.ts` | user guide (F1 / Help button / Help menu); update its topics when the UI changes |
| `electron/main.cjs` | desktop shell (loads dist/index.html; native save dialogs) |

All runtime libraries are bundled into `dist/index.html`, so `dependencies` is empty on purpose
(keeps node_modules out of the packaged app). Add new libraries as devDependencies.

## Conventions and facts worth knowing

- **Coordinates (plane):** metres, x east, z south (north is -z), y up, centred on the origin.
  Grid layout and diagonal match terrain.gd. Triangles are CCW from outside (glTF convention);
  Godot flips on import, NULLSTRIKE itself builds CW.
- **Planets:** face order +X, -X, +Y, -Y, +Z, -Z (`FACES`); lat/lon in degrees, lon 0 faces +Z,
  lon 90 faces +X; feature sizes are metres along the surface; heights are metres above the base
  radius. Shared face-edge vertices are bit-identical (the warp is exact at +/-1).
- **Gen settings use terrain.gd's keys**, so courses round-trip. NULLSTRIKE courses are spread by
  1.6667 (`Levels.course()`); presets are stored spread, and "Copy for levels.gd" divides back.
- **Max error is exact.** Martini/Simply Terrain only checked the hypotenuse midpoint, which let
  real error exceed the setting (27 m at a 20 m setting). `rtin.ts` checks every grid point in
  each triangle (vertical on planes, 3D distance to the triangle plane on planets). Don't
  "optimise" it back to the midpoint check; tests guard it.
- **Planet seams:** `syncedErrors` gives each seam vertex the max of both faces' errors and
  re-propagates until stable, so faces split seams identically (crack-free) while the error bound
  still holds at the seam. Optional `edgeStep` additionally locks edges so different LODs meet.
- **Low-poly needs a power-of-two grid**: plane res 470 (NULLSTRIKE) samples 512.
- **UVs are OpenGL style (v up)** everywhere in the app and in OBJ; `glb.ts` flips v for glTF. Image row 0 is
  v = 1: north (-z) on planes. GLBs always carry TANGENT (glTF convention, from `computeTangents`); normal maps
  are baked against exactly those frames (interpolated and normalised per texel, as the shader does), so
  faceted and smooth both match in Godot.
- **Planet UVs**: 3x2 atlas (default) or 0..1 per face (`mesh.planetUv = "faces"`, forces one piece per face);
  every face cell keeps a `PLANET_UV_MARGIN` (1/64) gutter. The baker fills gutters from the neighbouring
  face (heights, masks) or by dilation (normals), and computes scalar maps with an extra margin sampled
  across seams so blurs and AO are continuous. Curvature and cavity share one normalisation across all
  images. Flow on planets runs on one graph over all six faces.
- **Texture jobs are async** (`runJobAsync`: PNG/EXR use CompressionStream); `runJob` stays sync for the rest.
- **Collision mesh** is named `<name>_colonly` (Godot import suffix, as in Simply Terrain).
- **Noise**: FastNoiseLite JS port with Godot's defaults (OpenSimplex2S, FBm, lacunarity 2,
  gain 0.5). Matching Godot's output exactly has **not** been verified inside Godot yet.
- **Hosted as a claude.ai artifact**, `<a download>` is blocked; `src/ui/dom.ts` uses the page's
  `downloads` capability when present and zips non-allowlisted types (.glb/.obj). Elsewhere it is
  a normal download (Electron shows a save dialog).
- Projects save as `.opterrain.json` (`Project` in `src/core/types.ts`; `app` is "orbis",
  older files say "terrain-engine" or "odd-pixel-terrain-engine" and still open); the last session is
  restored from localStorage (wrapped in try/catch).

## Status

Done: stage 1 (flat terrain, NULLSTRIKE generator, GLB/OBJ), stage 2 (low-poly RTIN, chunks,
LODs, locked edges, skirts/solid base, collision), stage 3 (planets), stage 4 (texture maps: ZIP export,
normal map optionally embedded in the GLB; planets as a 3x2 atlas or six per-face sets, as the owner chose).

Next, in the owner's agreed order:
4. (done) Texture maps. Not yet checked inside Godot itself: import a normal-mapped GLB and look.
5. GeoTIFF / 16-bit PNG import for flat terrain (use geotiff.js; the Python reader is reference).
6. FBX export (write ASCII FBX 7.4; three.js has no FBX exporter), batch export.

Open questions for the owner: planet size range and triangle budget (starter planets are
150 to 800 m), licence for this repo (third-party notices are in
THIRD_PARTY_NOTICES.md; the owner cares about licences: only add open-source deps that allow
commercial use).

## Testing approach

- `npm test` for logic. Every geometric promise has a test: error bound, crack-free (every
  inner edge shared by exactly two triangles), locked LOD borders, closed outward-facing planet
  and solid-base meshes, seam normals, GLB node names.
- Validate GLB output with the Khronos validator (`npx gltf-validator`-style; the `gltf-validator`
  npm package works from Node) after export changes.
- `npm run smoke` after UI changes, and look at the screenshots.
