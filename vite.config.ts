import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// One self-contained index.html: the same file runs on the web and inside Electron.
export default defineConfig({
  base: "./",
  plugins: [viteSingleFile()],
  worker: { format: "es" },
  build: { target: "es2022", chunkSizeWarningLimit: 4000 },
});
