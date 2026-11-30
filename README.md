# Terrain Engine

By **Odd Pixel**.

[![CI](https://github.com/LinkAnima/Odd_Pixel_Terrain_Engine/actions/workflows/ci.yml/badge.svg)](https://github.com/LinkAnima/Odd_Pixel_Terrain_Engine/actions/workflows/ci.yml)
[![Release](https://github.com/LinkAnima/Odd_Pixel_Terrain_Engine/actions/workflows/release.yml/badge.svg)](https://github.com/LinkAnima/Odd_Pixel_Terrain_Engine/actions/workflows/release.yml)

- **Desktop apps** (Windows, macOS, Linux): [Releases](https://github.com/LinkAnima/Odd_Pixel_Terrain_Engine/releases)
- **Web version**: https://linkanima.github.io/Odd_Pixel_Terrain_Engine/ (once GitHub Pages is switched on)

Generates terrain meshes for games. One TypeScript codebase that runs in the browser and as an
Electron desktop app. Stages 1–3 of the plan: flat terrain, low-poly meshes and planets.

## What it does now

### Planets
- **Quad sphere** (six square faces bent into a sphere, like the Maya Quad Poly Sphere script),
  with an equi-angular warp so cells stay evenly sized. Radius in metres, resolution per face.
- **Heights from 3D noise** sampled on the sphere, so neighbouring faces match exactly.
- **Features by latitude / longitude**, sizes in metres along the surface: crater field, crater,
  peak, canyon and ridge (paths over the surface), mesa, basin, flatten, dunes (bands round the
  planet), terraces. Drag them on the globe, pick centres, click to add path points.
- **Low-poly planets**: max error measured in 3D (includes the curvature), faces always meet
  without cracks (seam errors are shared between faces), one closed mesh or one object per face,
  chunks per face, LODs, collision mesh. UVs: a 3×2 layout, one cell per face.
- Four starter planets: cratered moon, canyon rock, mesa planetoid, asteroid.

### Flat terrain

- **NULLSTRIKE's generator, ported.** Same noise (FastNoiseLite, OpenSimplex2S + ridged) and the
  same 10 features: peak, crater, ridge, escarpment, canyon, mesa, basin, flatten, dunes,
  terraces, plus a crater field. Settings use the same keys as a `levels.gd` `"gen"` entry.
- **All 30 NULLSTRIKE courses** are built in as presets, spread exactly as `Levels.course()` does
  (11 km map, 470 cells). **Import levels.gd** reads them from a newer file; **Copy for levels.gd**
  writes the current terrain back as a `"gen"` entry (divided by the 1.6667 spread, so the game
  spreads it back to what you see).
- **Editing in the viewport.** Drag the squares to move features and canyon points, pick centres
  on the ground, add path points by clicking. Undo / redo (Ctrl+Z / Ctrl+Shift+Z), Ctrl+S saves.
- **Low-poly meshes** (Simply Terrain's RTIN, ported): detail by max error or triangle count. The max
  error is exact: no grid height is ever further than that from the mesh (Simply Terrain's
  midpoint-only check could overshoot inside large triangles).
- **Chunks** 1–16 per side (optionally with their own 0–1 UVs), **LODs** (error × multiplier per
  level), **locked edges** so chunks and LODs always meet without cracks, **skirts** or a
  **solid base**, and a coarser **collision mesh** named `<name>_colonly`.
  Low-poly samples a power-of-two grid: 470 becomes 512.
- **Export** GLB or OBJ (chunks, LODs and collision as separate named objects; GLB groups LODs
  under `<name>_LOD<n>`), metres (Godot) or centimetres (Maya), faceted or smooth.
  Optional barycentric vertex colours (COLOR_0) for NULLSTRIKE's neon wireframe shader.
  Y up, x east, -z north, UVs top-down (U east, V north).
- **Projects** save and open as `.opterrain.json`. The last session is restored on start.
- Void (dark) and Bone (light) themes.

## Run it

Needs Node 22 (see `.nvmrc`).

```bash
npm install
npm run dev          # browser, with hot reload
npm test             # generator, low-poly, planet and export tests
npm run build        # dist/index.html: one self-contained file (web + Electron)
npm run smoke        # headless check of the build, screenshots in smoke/ (needs Chrome)
npm run electron     # desktop app
npm run dist:win     # installer for this OS in release/ (also dist:mac, dist:linux)
```

Rebuild the NULLSTRIKE presets after changing courses:

```bash
npm run presets -- reference/nullstrike/levels.gd
```

## GitHub

Three workflows in `.github/workflows/`:

| Workflow | When | What |
|---|---|---|
| `ci.yml` | every push to main and every pull request | tests and builds the web app |
| `release.yml` | pushing a tag `v*`, or by hand | builds macOS (Apple silicon + Intel), Windows and Linux apps |
| `pages.yml` | every push to main | publishes the web app on GitHub Pages |

**Make a release:** bump `version` in package.json, then

```bash
git tag v0.3.0
git push origin v0.3.0
```

The three builds run in parallel (about 10 minutes) and land in a **draft** release on the
Releases page; check it and press Publish. Run by hand (Actions > Release > Run workflow), the
builds are attached to the run as artifacts instead.

| Platform | Files |
|---|---|
| macOS | `.dmg` and `.zip`, arm64 and x64 |
| Windows | `-setup.exe` installer and `-portable.exe` |
| Linux | `.AppImage` and `.tar.gz` |

**GitHub Pages (one-time):** Settings > Pages > Source: GitHub Actions, then re-run the
"Web app (GitHub Pages)" workflow. Until then that workflow skips the deploy with a note.

### Signing

The builds are not code-signed, so the first launch shows a warning:

- **macOS:** "can't be opened because Apple cannot check it". Right-click the app > Open > Open,
  or run `xattr -cr "/Applications/Terrain Engine.app"`.
- **Windows:** SmartScreen "Windows protected your PC". More info > Run anyway.

To sign later, add an Apple Developer ID certificate (`CSC_LINK`, `CSC_KEY_PASSWORD`, plus
`APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` for notarisation) and a Windows
code-signing certificate as repository secrets, pass them to the Package step in `release.yml`,
and remove `CSC_IDENTITY_AUTO_DISCOVERY: "false"`.

## Layout

| Path | What |
|---|---|
| `src/core/heightfield.ts` | the height function (terrain.gd port) and grid sampling |
| `src/core/schema.ts` | feature fields, defaults and editor labels |
| `src/core/levels-gd.ts` | levels.gd import / export |
| `src/core/planet.ts` | quad-sphere geometry, planet height function, lat / lon helpers |
| `src/core/planet-presets.ts` | starter planets |
| `src/core/craterfield.ts` | crater-field scatter (plane and planet) |
| `src/core/rtin.ts` | RTIN errors (exact), triangle extraction, triangle-count search |
| `src/core/lowpoly.ts` | pieces: chunks, LODs, skirts / base, collision, full grid |
| `src/core/mesh.ts` | pieces to render / export arrays (faceted or smooth, hard walls) |
| `src/export/` | GLB, OBJ and ZIP writers (no dependencies) |
| `src/core/jobs.ts`, `runner.ts`, `gen.worker.ts` | background generation and export |
| `src/view/viewport.ts` | three.js viewport, gizmos, picking, dragging |
| `src/main.ts`, `src/ui/`, `src/styles.css` | the app and Odd Pixel styling |
| `electron/main.cjs` | desktop shell |
| `reference/` | the original Maya scripts and NULLSTRIKE terrain files this app was ported from |
| `CLAUDE.md` | project notes for Claude Code |

## Next stages

4. Texture maps: normal (OpenGL / DirectX), height EXR, masks, cavity, flow
5. GeoTIFF / 16-bit PNG import
6. FBX export, batch export

## Third-party

three.js (MIT), FastNoiseLite (MIT), Space Grotesk and JetBrains Mono (SIL Open Font License 1.1),
Electron (MIT). See `THIRD_PARTY_NOTICES.md`.
