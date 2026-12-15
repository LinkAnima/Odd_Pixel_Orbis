// Orbis (by Odd Pixel) — desktop app (Electron).
// The window shows the same single-file app as the web version (dist/index.html), with the same Chromium on
// every system. Generation and export run in the page's background worker; files are saved through the
// system's save dialog.
const { app, BrowserWindow, Menu, shell, session } = require("electron");
const path = require("path");
const fs = require("fs");

const APP = "Orbis";
const HOME = "https://github.com/LinkAnima/Odd_Pixel_Orbis";
const SMOKE = process.argv.includes("--smoke-test"); // used by the GitHub build: start, check, quit
const IS_MAC = process.platform === "darwin";
const PAGE = path.join(__dirname, "..", "dist", "index.html");

// AppImages can't set up Chromium's sandbox on some Linux systems (they can't install its helper as root), and
// the window only ever shows this app's own local page, so they run without it. The .deb install keeps it.
if (process.platform === "linux" && (process.env.APPIMAGE || process.argv.includes("--no-sandbox"))) {
  app.commandLine.appendSwitch("no-sandbox");
}

// The GitHub build machines have no GPU: the self-test draws with Chromium's software renderer.
if (SMOKE) {
  app.commandLine.appendSwitch("use-angle", "swiftshader");
  app.commandLine.appendSwitch("enable-unsafe-swiftshader");
  app.commandLine.appendSwitch("ignore-gpu-blocklist");
}

// ------------------------------------------------------------------ one copy at a time
if (!SMOKE && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
  });
}

let win = null;

// ------------------------------------------------------------------ the window
const stateFile = () => path.join(app.getPath("userData"), "window.json");
function loadState() { try { return JSON.parse(fs.readFileSync(stateFile(), "utf8")); } catch (e) { return { width: 1600, height: 980 }; } }
function saveState() {
  if (!win || win.isDestroyed()) return;
  const s = Object.assign(win.isMaximized() ? loadState() : win.getBounds(), { maximized: win.isMaximized() });
  try { fs.mkdirSync(path.dirname(stateFile()), { recursive: true }); fs.writeFileSync(stateFile(), JSON.stringify(s)); } catch (e) {}
}

const isOurs = (url) => typeof url === "string" && url.startsWith("file:") && decodeURIComponent(url).includes("index.html");

function createWindow() {
  const s = loadState();
  win = new BrowserWindow({
    x: s.x, y: s.y, width: s.width || 1600, height: s.height || 980, minWidth: 1100, minHeight: 700,
    title: APP, backgroundColor: "#0E0E10", show: false,
    icon: process.platform === "linux" ? path.join(__dirname, "icon.png") : undefined,
    autoHideMenuBar: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  if (s.maximized) win.maximize();
  win.loadFile(PAGE);
  // the self-test shows the window without focus: a hidden window captures as a blank image on Windows / Linux
  win.once("ready-to-show", () => { if (SMOKE) win.showInactive(); else win.show(); });
  win.webContents.once("did-finish-load", () => { if (SMOKE) runSmoke(); });
  if (SMOKE) {
    // collect page errors for the report
    win.webContents.on("dom-ready", () => win.webContents.executeJavaScript(
      "window.__errors = []; addEventListener('error', (e) => __errors.push(String(e.message))); addEventListener('unhandledrejection', (e) => __errors.push(String(e.reason))); true").catch(() => {}));
    win.webContents.on("console-message", (e) => { if (e.level === "error") console.log("[page] " + e.message); });
  }

  // exports and project saves open the system's save dialog
  win.webContents.session.on("will-download", (_e, item) => {
    item.setSaveDialogOptions({ title: "Save " + item.getFilename(), defaultPath: item.getFilename() });
  });
  // links to other sites open in the person's browser; the window itself never leaves the app
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//.test(url)) shell.openExternal(url); return { action: "deny" }; });
  win.webContents.on("will-navigate", (e, url) => { if (!isOurs(url)) { e.preventDefault(); if (/^https?:\/\//.test(url)) shell.openExternal(url); } });
  win.on("close", saveState);
  win.on("closed", () => { win = null; });
}

// ------------------------------------------------------------------ menus
function page(js) { if (win && isOurs(win.webContents.getURL())) win.webContents.executeJavaScript(js).catch(() => {}); }
const T = "window.oddpixel";

function buildMenu() {
  // Undo / Redo and Save are also the page's own shortcuts: the menu shows them but lets the keys through
  // (registerAccelerator: false), so they behave exactly as in the browser version.
  const template = [
    ...(IS_MAC ? [{ label: APP, submenu: [{ role: "about" }, { type: "separator" }, { role: "services" }, { type: "separator" },
      { role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" }, { role: "quit" }] }] : []),
    { label: "File", submenu: [
      { label: "New project", accelerator: "CmdOrCtrl+N", click: () => page(`${T}.newProject()`) },
      { label: "Open project…", accelerator: "CmdOrCtrl+O", click: () => page(`${T}.openProject()`) },
      { label: "Save project…", accelerator: "CmdOrCtrl+S", registerAccelerator: false, click: () => page(`${T}.saveProject()`) },
      { type: "separator" },
      { label: "Export GLB…", accelerator: "CmdOrCtrl+E", click: () => page(`${T}.exportAs("glb")`) },
      { label: "Export OBJ…", accelerator: "CmdOrCtrl+Shift+E", click: () => page(`${T}.exportAs("obj")`) },
      { type: "separator" },
      { label: "Import NULLSTRIKE levels.gd…", click: () => page(`${T}.setMode("plane"); ${T}.importLevels()`) },
      { type: "separator" },
      IS_MAC ? { role: "close" } : { role: "quit", label: "Exit" },
    ] },
    { label: "Edit", submenu: [
      { label: "Undo", accelerator: "CmdOrCtrl+Z", registerAccelerator: false, click: () => page(`${T}.undo()`) },
      { label: "Redo", accelerator: IS_MAC ? "Shift+Cmd+Z" : "Ctrl+Y", registerAccelerator: false, click: () => page(`${T}.redo()`) },
      { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" },
    ] },
    { label: "View", submenu: [
      { label: "Planet", accelerator: "CmdOrCtrl+1", click: () => page(`${T}.setMode("planet")`) },
      { label: "Plane", accelerator: "CmdOrCtrl+2", click: () => page(`${T}.setMode("plane")`) },
      { type: "separator" },
      { label: "Frame terrain", accelerator: "F", registerAccelerator: false, click: () => page(`${T}.frame()`) },
      { label: "Top view", click: () => page(`${T}.topView()`) },
      { label: "Show triangles", click: () => page(`${T}.toggleWire()`) },
      { type: "separator" },
      { label: "Void (dark)", click: () => page(`${T}.setTheme("dark")`) },
      { label: "Bone (light)", click: () => page(`${T}.setTheme("light")`) },
      { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" }, { role: "togglefullscreen" },
    ] },
    { role: "windowMenu" },
    { role: "help", submenu: [
      { label: "User guide", accelerator: "F1", registerAccelerator: false, click: () => page(`${T}.help()`) },
      { type: "separator" },
      { label: "Downloads and updates", click: () => shell.openExternal(HOME + "/releases") },
      { label: "Project page", click: () => shell.openExternal(HOME) },
      { type: "separator" },
      { label: "Developer tools", accelerator: IS_MAC ? "Alt+Cmd+I" : "Ctrl+Shift+I", click: () => win && win.webContents.toggleDevTools() },
    ] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ------------------------------------------------------------------ smoke test (GitHub build)
function finishSmoke(result) {
  const out = process.env.TE_SMOKE_OUT || path.join(app.getPath("userData"), "smoke-test.json");
  try { fs.writeFileSync(out, JSON.stringify(result, null, 2)); } catch (e) {}
  try { console.log(JSON.stringify(result)); } catch (e) {}
  app.exit(result.ok ? 0 : 1);
}

async function runSmoke() {
  const js = (code) => win.webContents.executeJavaScript(code);
  const until = async (code, seconds) => {
    for (let t = 0; t < seconds * 2; t++) { if (await js(code).catch(() => false)) return true; await new Promise((r) => setTimeout(r, 500)); }
    return false;
  };
  const ready = `!!(${T} && ${T}.pieces && !${T}.busy && ${T}.pieces.lodTriangles[0] > 0)`;
  const r = { ok: false, platform: process.platform, arch: process.arch, electron: process.versions.electron };
  try {
    // a clean start: the starter planet
    await js("try { localStorage.clear(); } catch (e) {} true");
    await win.webContents.reload();
    await new Promise((res) => win.webContents.once("did-finish-load", res));
    r.planet_ready = await until(`${ready} && ${T}.project.mode === "planet"`, 120);
    if (!r.planet_ready) throw new Error("the starter planet was not ready after 120 s");
    r.planet = await js(`({ triangles: ${T}.pieces.lodTriangles[0], radius: ${T}.project.planet.radius })`);
    r.worker = await js(`${T}.usingWorker`);
    r.webgl = await js(`${T}.viewport.has3D`);
    r.fonts = await js(`document.fonts.ready.then(() => { const n = (fam) => [...document.fonts].filter((f) => f.family.replace(/['"]/g, "") === fam && f.status === "loaded").length;
      return { grotesk: n("Space Grotesk") > 0, mono: n("JetBrains Mono") > 0 }; })`);
    r.export_glb_bytes = await js(`${T}.exportBytes("glb")`);
    r.export_obj_bytes = await js(`${T}.exportBytes("obj")`);
    // texture maps (PNG / EXR writers, compression in the worker), at a small size to stay quick
    r.texture_zip_bytes = await js(`(() => { const t = ${T}.project.export.textures, s = t.size; t.size = 128;
      return ${T}.textureBytes().finally(() => { t.size = s; }); })()`);
    if (process.env.TE_SMOKE_SHOT) {
      win.setSize(1600, 980);
      await new Promise((res) => setTimeout(res, 1500));
      fs.writeFileSync(process.env.TE_SMOKE_SHOT, (await win.webContents.capturePage()).toPNG());
    }
    await js(`${T}.setMode("plane"); true`);
    r.plane_ready = await until(`${ready} && ${T}.project.mode === "plane"`, 120);
    if (!r.plane_ready) throw new Error("the flat terrain was not ready after 120 s");
    r.plane = await js(`({ triangles: ${T}.pieces.lodTriangles[0], size: ${T}.project.plane.size })`);
    // WebGL is reported, not required: some build machines (VMs without a GPU) can't provide it, and the app
    // keeps working without it (the 3D view shows a message instead)
    r.ok = !!(r.planet_ready && r.planet.triangles > 0 && r.worker && r.fonts.grotesk && r.fonts.mono &&
      r.export_glb_bytes > 0 && r.export_obj_bytes > 0 && r.texture_zip_bytes > 0 && r.plane_ready && r.plane.triangles > 0);
  } catch (e) { r.error = String(e && e.message || e); }
  // page errors help explain a failure
  try { r.page_errors = await js("(window.__errors || []).slice(0, 5)"); } catch (e) {}
  finishSmoke(r);
}

// ------------------------------------------------------------------ start
app.whenReady().then(() => {
  // the page needs nothing beyond clipboard writes ("Copy for levels.gd") and fullscreen
  const allowed = new Set(["clipboard-sanitized-write", "fullscreen"]);
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(allowed.has(perm) && isOurs(wc.getURL())));
  session.defaultSession.setPermissionCheckHandler((wc, perm) => allowed.has(perm));
  if (SMOKE) {
    Menu.setApplicationMenu(null);
    setTimeout(() => finishSmoke({ ok: false, error: "timed out after 5 minutes" }), 5 * 60 * 1000);
  } else buildMenu();
  createWindow();
});

app.on("window-all-closed", () => { app.quit(); });
app.on("activate", () => { if (!win) createWindow(); });
