// Headless smoke test of the built app: opens dist/index.html in Chrome, waits for the starter
// planet, switches to plane mode, and saves screenshots to smoke/. Fails on any page error.
//   npm run build && npm run smoke
// Chrome path: set CHROME_PATH, otherwise the usual install locations are tried.
import puppeteer from "puppeteer-core";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const candidates = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
].filter(Boolean);
const executablePath = candidates.find((p) => existsSync(p));
if (!executablePath) { console.error("No Chrome found: set CHROME_PATH"); process.exit(1); }

const page_ = pathToFileURL(resolve("dist/index.html")).href;
mkdirSync("smoke", { recursive: true });
const browser = await puppeteer.launch({ executablePath, headless: true,
  args: ["--no-sandbox", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
const page = await browser.newPage();
await page.setViewport({ width: 1600, height: 960 });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
await page.evaluateOnNewDocument(() => { try { localStorage.clear(); } catch {} });
await page.goto(page_);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const stats = () => page.evaluate(() => document.querySelector(".stats")?.innerText.split("\n").slice(0, 2).join(" "));

await wait(3000);
console.log("planet:", await stats());
console.log("planet textures (128 px cells):", await page.evaluate(async () => {
  const T = window.oddpixel, t = T.project.export.textures, s = t.size; t.size = 128;
  try { return await T.textureBytes(); } finally { t.size = s; }
}), "bytes");
await page.screenshot({ path: "smoke/planet.png" });
await page.evaluate(() => [...document.querySelectorAll("header .seg button")].find((b) => b.textContent === "Plane").click());
await wait(3000);
console.log("plane:", await stats());
await page.screenshot({ path: "smoke/plane.png" });
await browser.close();

if (errors.length) { console.error("Page errors:\n" + errors.join("\n")); process.exit(1); }
console.log("OK: screenshots in smoke/");
