// Rebuilds src/core/presets.json from NULLSTRIKE's levels.gd:  node scripts/make-presets.mjs path/to/levels.gd
import { readFileSync, writeFileSync } from "node:fs";
import { parseLevelsGd } from "../src/core/levels-gd.ts";  // run with: npm run presets -- path/to/levels.gd

const src = readFileSync(process.argv[2], "utf8");
const courses = parseLevelsGd(src);
writeFileSync(new URL("../src/core/presets.json", import.meta.url), JSON.stringify(courses, (k, v) => (typeof v === "number" ? Number(v.toPrecision(6)) : v), 1) + "\n");
console.log(`${courses.length} courses:`, courses.map((c) => `${c.name} (${c.gen.features?.length ?? 0})`).join(", "));
