import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

/**
 * Builds ONE widget into ONE self-contained HTML file.
 *
 * The host shows a widget in a sandboxed iframe whose security policy blocks
 * scripts and styles from anywhere else, so every byte of JavaScript and CSS
 * (React included) must sit inside the HTML. vite-plugin-singlefile does that
 * inlining. It can only inline one entry per build, so
 * scripts/build-widgets.ts runs this config once per widget folder, passing
 * the folder name in WIDGET.
 *
 * This is only for the browser code in widgets/. The Worker itself is built
 * with vite.config.ts.
 */
const widget = process.env.WIDGET;
if (!widget) throw new Error("Set WIDGET to a folder name in widgets/, or run npm run build:widgets.");

export default defineConfig({
  root: resolve(import.meta.dirname, "widgets", widget),
  plugins: [react(), viteSingleFile()],
  // No public folder: a widget can't load files by URL anyway.
  publicDir: false,
  logLevel: "warn",
  build: {
    outDir: resolve(import.meta.dirname, "dist", "widgets", widget),
    emptyOutDir: true,
    // Hosts run current browsers; a modern target keeps the bundle smaller.
    target: "es2022",
    // Keep the build reproducible: the same source gives the same HTML, so
    // the same hash and the same ui:// address (see scripts/build-widgets.ts).
    sourcemap: false,
  },
});
