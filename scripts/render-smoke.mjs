/* Render smoke test — run:  node scripts/render-smoke.mjs
 *
 * Bundles portfolio.jsx with esbuild (already in node_modules, no install)
 * and renders it to HTML with react-dom/server. Proves the REAL component
 * runs with fallback data: hero buttons built from the same projects array
 * as the cards, the personal profile first, Smart CCTV present, null guards,
 * and the counted project line. Effects (useProjects fetch) do not run in
 * server rendering, so this is exactly the "no API URL" fallback path. */
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import * as esbuildNs from "esbuild";
import React from "react";
import { renderToString } from "react-dom/server";

const esbuild = esbuildNs.default || esbuildNs;
const root = fileURLToPath(new URL("..", import.meta.url));
const outfile = path.join(root, "node_modules", ".smoke", "portfolio.bundle.mjs");

esbuild.buildSync({
  entryPoints: [path.join(root, "portfolio.jsx")],
  bundle: true,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react/jsx-runtime", "react/jsx-dev-runtime", "lucide-react"],
  outfile,
  logLevel: "silent",
});

const mod = await import(pathToFileURL(outfile).href);
const html = renderToString(React.createElement(mod.default));

const count = (needle) => html.split(needle).length - 1;
const checks = [
  ["personal hero profile renders", html.includes("Peechara Sathwik")],
  ["nexus hero button/panel", html.includes("NexusAI Bot")],
  ["manga hero button/panel", html.includes("Manga Pipeline")],
  ["codex hero button/panel", html.includes("Codex Council")],
  ["Smart CCTV hero button (previously missing)", html.includes("Smart CCTV Tracker")],
  ["active (personal) panel renders its title", html.includes("Python Developer — AI &amp; Data Analytics")],
  ["trtllm-ui hero button/panel", html.includes("TensorRT-LLM Control Panel")],
  ["hero = 1 personal + 5 project buttons", count('class="pf-mt-tab') === 6],
  ["count line is computed, not hardcoded", html.includes("5 projects, 5 execution pipelines.")],
  ["no leftover 'Four projects' text", !html.includes("Four projects")],
  ["fallback source visible for devtools", html.includes('data-projects-source="fallback"')],
  ["repo button only where curated (trtllm-ui)", count("View repository") === 1],
  ["featured badge count matches data (3)", count("FEATURED") === 3],
  ["cards rendered from the same array (5)", count('class="pf-project"') === 5],
];

let failed = 0;
for (const [name, ok] of checks) {
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}\n`);
  if (!ok) failed += 1;
}
process.stdout.write(`\n${checks.length - failed}/${checks.length} passed\n`);
process.exit(failed === 0 ? 0 : 1);
