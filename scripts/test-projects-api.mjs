/* Step 5 tests — run:  node scripts/test-projects-api.mjs
 *
 * Covers the user's requirement-5 matrix against a real local mock server:
 * up, down, slow, invalid, unknown category, new pin with all nulls,
 * plus: empty list falls back, no-URL = zero network, pending renders the
 * fallback (replaced only by a valid API response), extra keys stripped,
 * and the pure UI helpers (tabs, selection, count line).
 * Exit code 0 = all passed. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createMockServer } from "./mock-server.mjs";
import {
  DEFAULT_TIMEOUT_MS,
  FALLBACK_PROJECTS,
  buildCategoryTabs,
  effectiveCategory,
  initialState,
  loadProjects,
  projectCountLine,
  projectsReducer,
  validateProjectsPayload,
} from "../src/projects-api.js";
import { PERSONAL_HERO, HERO_OVERRIDES, buildHeroProfiles } from "../src/hero-profiles.js";

const SAMPLE_PATH = fileURLToPath(
  new URL("../../portfolio-engine/contract/sample-projects.json", import.meta.url)
);
const sample = () => JSON.parse(readFileSync(SAMPLE_PATH, "utf8"));

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    process.stdout.write(`PASS  ${name}\n`);
  } catch (e) {
    results.push({ name, ok: false });
    process.stdout.write(`FAIL  ${name}\n      ${String((e && e.message) || e).split("\n")[0]}\n`);
  }
}

const server = createMockServer();
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}`;

/* ------------------------------------------------------------------ */
await check("fallback is contract-shaped (deep-equals approved sample[0..4])", () => {
  const v = validateProjectsPayload({ projects: FALLBACK_PROJECTS });
  assert.equal(v.ok, true, v.error);
  assert.deepEqual(FALLBACK_PROJECTS, sample().projects.slice(0, 5));
});

await check("no API URL => fallback AND zero network requests (fetch spy never called)", async () => {
  let calls = 0;
  const spy = () => {
    calls += 1;
    throw new Error("fetch must not be called");
  };
  const res = await loadProjects({ url: "", fetchImpl: spy });
  assert.equal(res.source, "fallback");
  assert.equal(calls, 0, `fetch called ${calls} times`);
  assert.equal(DEFAULT_TIMEOUT_MS, 8000);
});

await check("CORS: Access-Control-Allow-Origin: * on every mock response, error modes included, no credentials", async () => {
  const modes = ["/ok", "/extra", "/empty", "/garbage", "/invalid", "/unknowncat", "/nulls", "/fail", "/no-such-mode"];
  for (const mode of modes) {
    const r = await fetch(`${BASE}${mode}`);
    assert.equal(
      r.headers.get("access-control-allow-origin"),
      "*",
      `${mode} is missing Access-Control-Allow-Origin: *`
    );
    assert.equal(
      r.headers.get("access-control-allow-credentials"),
      null,
      `${mode} must not allow credentials`
    );
    await r.text(); /* drain */
  }
  /* /slow is skipped for time: it shares the same setHeader line, executed
     before routing, so its header is set by construction. */
});

await check("no preflight: the loader's request is a simple request (GET, Accept only)", async () => {
  /* The browser preflights unless the method is GET/HEAD/POST and every
     header is CORS-safelisted. Capture exactly what the loader sends. */
  let captured = null;
  const spy = async (url, init) => {
    captured = init;
    return { ok: true, status: 200, text: async () => JSON.stringify({ projects: [] }) };
  };
  await loadProjects({ url: "http://api.example.test/v1/projects", fetchImpl: spy });
  assert.ok(captured, "loader must have called fetch");
  const method = (captured.method || "GET").toUpperCase();
  assert.equal(method, "GET");
  const names = Object.keys(captured.headers || {}).map((h) => h.toLowerCase());
  assert.deepEqual(names, ["accept"], `unexpected request headers: ${names.join(", ")}`);
  /* => simple request => no OPTIONS preflight => the mock needs no OPTIONS
     handler (verified by the browser Network tab: no OPTIONS line). */
});

await check("PENDING: fallback renders immediately; replaced only by a valid API response", async () => {
  /* what the hook renders before anything resolves: */
  const pendingState = initialState();
  assert.equal(pendingState.source, "fallback");
  assert.ok(pendingState.projects.length > 0, "page must never be blank while pending");

  let settle;
  const gate = new Promise((r) => (settle = r));
  const inFlight = loadProjects({ url: `${BASE}/ok`, fetchImpl: () => gate });
  const race = await Promise.race([
    inFlight.then(() => "settled"),
    new Promise((r) => setTimeout(() => r("pending"), 150)),
  ]);
  assert.equal(race, "pending", "request should still be in flight");
  /* still the fallback state — nothing has been reset or blanked: */
  assert.equal(pendingState.source, "fallback");

  /* a valid API response arrives -> the reducer replaces the fallback: */
  settle({ ok: true, status: 200, text: async () => JSON.stringify(sample()) });
  const result = await inFlight;
  const afterOk = projectsReducer(pendingState, { type: "loaded", result });
  assert.equal(afterOk.source, "api");
  assert.equal(afterOk.projects.length, 6);

  /* an invalid/fallback result does NOT touch the state (same reference): */
  const invalid = await loadProjects({ url: `${BASE}/garbage` });
  const afterBad = projectsReducer(afterOk, { type: "loaded", result: invalid });
  assert.equal(afterBad, afterOk, "fallback result must not replace API state");
  const stillPending = projectsReducer(pendingState, { type: "loaded", result: invalid });
  assert.equal(stillPending, pendingState, "fallback result must not replace fallback state");
});

await check("UP: /ok returns the approved sample -> source=api, 6 projects", async () => {
  const res = await loadProjects({ url: `${BASE}/ok` });
  assert.equal(res.source, "api");
  assert.equal(res.error, null);
  assert.equal(res.projects.length, 6);
  assert.equal(res.projects[0].id, "nexus");
});

await check("extra unknown keys are STRIPPED, payload still accepted", async () => {
  const res = await loadProjects({ url: `${BASE}/extra` });
  assert.equal(res.source, "api", res.error);
  assert.equal(res.projects.length, 6);
  assert.ok(!("generated_at" in res), "top-level extra key must be stripped");
  for (const p of res.projects) {
    assert.ok(!("repo_id" in p) && !("attempts" in p), "item extra keys must be stripped");
    assert.deepEqual(Object.keys(p).sort(), Object.keys(FALLBACK_PROJECTS[0]).sort());
  }
});

await check("DOWN: connection refused -> fallback", async () => {
  const dead = createMockServer();
  await new Promise((r) => dead.listen(0, "127.0.0.1", r));
  const deadBase = `http://127.0.0.1:${dead.address().port}`;
  await new Promise((r) => dead.close(r));
  const res = await loadProjects({ url: `${deadBase}/ok` });
  assert.equal(res.source, "fallback");
  assert.equal(res.projects, FALLBACK_PROJECTS);
  assert.ok(res.error, "error should be recorded");
});

await check("HTTP 500 -> fallback; HTTP 404 (unknown mode) -> fallback", async () => {
  const a = await loadProjects({ url: `${BASE}/fail` });
  assert.equal(a.source, "fallback");
  assert.match(a.error, /HTTP 500/);
  const b = await loadProjects({ url: `${BASE}/no-such-mode` });
  assert.equal(b.source, "fallback");
  assert.match(b.error, /HTTP 404/);
});

await check("INVALID: HTML body -> fallback; wrong/missing required fields -> fallback", async () => {
  const html = await loadProjects({ url: `${BASE}/garbage` });
  assert.equal(html.source, "fallback");
  assert.match(html.error, /not JSON/);
  const bad = await loadProjects({ url: `${BASE}/invalid` });
  assert.equal(bad.source, "fallback");
  assert.ok(/missing|invalid|boolean/.test(bad.error), `unexpected error: ${bad.error}`);
  assert.equal(bad.projects, FALLBACK_PROJECTS, "must be the whole fallback, never a mix");
});

await check("EMPTY but valid API list -> falls back (never an empty page)", async () => {
  const res = await loadProjects({ url: `${BASE}/empty` });
  assert.equal(res.source, "fallback");
  assert.equal(res.projects, FALLBACK_PROJECTS);
  assert.match(res.error, /empty/);
});

await check("UNKNOWN CATEGORY: Robotics project accepted; tabs keep today's order, extras after", async () => {
  const res = await loadProjects({ url: `${BASE}/unknowncat` });
  assert.equal(res.source, "api", res.error);
  assert.equal(res.projects.length, 7);
  assert.deepEqual(
    buildCategoryTabs(res.projects),
    ["All", "AI & NLP", "Computer Vision", "Infra & Tooling", "Other", "Robotics"]
  );
  /* fallback data alone reproduces today's three tabs: */
  assert.deepEqual(
    buildCategoryTabs(FALLBACK_PROJECTS),
    ["All", "AI & NLP", "Computer Vision", "Infra & Tooling"]
  );
});

await check("SELECTION: kept while the category exists; All only while it is gone; restored when back", () => {
  const withRobotics = ["All", "AI & NLP", "Robotics"];
  const withoutRobotics = ["All", "AI & NLP"];
  assert.equal(effectiveCategory("Robotics", withRobotics), "Robotics");
  /* category disappears -> view falls back to All (no blank list), state not touched: */
  assert.equal(effectiveCategory("Robotics", withoutRobotics), "All");
  /* category comes back -> the visitor's selection is honoured again: */
  assert.equal(effectiveCategory("Robotics", withRobotics), "Robotics");
  assert.equal(effectiveCategory("All", withRobotics), "All");
});

await check("NEW PIN with all nulls: accepted; null/empty fields are exactly what the UI hides", async () => {
  const res = await loadProjects({ url: `${BASE}/nulls` });
  assert.equal(res.source, "api", res.error);
  const p = res.projects[0];
  assert.equal(p.id, "brand-new-pin");
  /* every guard the JSX applies, evaluated on the real payload: */
  assert.ok(!p.tagline, "tagline hidden");
  assert.ok(!p.stages || p.stages.length === 0, "pipeline hidden");
  assert.ok(!p.description, "description hidden");
  assert.ok(!p.detail, "detail hidden");
  assert.ok(!p.demoUrl, "demo link hidden");
  assert.ok(!p.stack || p.stack.length === 0, "chips hidden");
  assert.ok(p.repoUrl, "repo link shown (showRepoLink=true)");
  assert.equal(effectiveCategory("Other", buildCategoryTabs(res.projects)), "Other");
});

await check("HERO: the five overrides keep the approved wording exactly (frozen)", () => {
  assert.deepEqual(HERO_OVERRIDES, {
    nexus: {
      name: "NexusAI Bot",
      title: "Multimodal AI Chatbot & Provider Failover",
      summary:
        "A resilient full-stack chatbot featuring automatic fallback between Groq, Gemini, and Ollama APIs. Streams response tokens via Server-Sent Events (SSE) and ingests PDF documents using PyMuPDF.",
      stats: [
        { label: "FAILOVER ENGINE", value: "Groq <-> Gemini <-> Ollama" },
        { label: "STREAMING", value: "Server-Sent Events (SSE)" },
        { label: "DATABASE", value: "Normalized MySQL with SQLAlchemy" },
        { label: "ADVERSARIAL", value: "Stress-tested against model downtime" },
      ],
      bgText: ["NEXUS", "AI BOT"],
    },
    manga: {
      name: "Manga Pipeline",
      title: "3-Stage GPU Text-to-Manga Generator",
      summary:
        "A multi-stage GPU system: Gemini extracts narrative beats from story text, a 20-rule layout engine composes page panels, and a LoRA fine-tuned Stable Diffusion 1.5 renders each panel.",
      stats: [
        { label: "DATASET", value: "Manga109 (15,500 Training Steps)" },
        { label: "HARDWARE", value: "Kaggle Dual-T4 GPUs" },
        { label: "LAYOUT ENGINE", value: "20-Rule Composition Algorithm" },
        { label: "FRAMEWORK", value: "PyTorch, Diffusers, OpenCV" },
      ],
      bgText: ["MANGA", "LORA SD"],
    },
    codex: {
      name: "Codex Council",
      title: "Multi-Agent Code Review & Consensus Engine",
      summary:
        "An autonomous multi-agent system where specialized AI agents debate, critique, and refactor code until reaching consensus on correctness, security, and performance.",
      stats: [
        { label: "ENGINE", value: "Multi-Agent Consensus Loop" },
        { label: "CRITIQUE", value: "Automated Code & Security Review" },
        { label: "ORCHESTRATION", value: "Python & Agent Workflows" },
        { label: "STATUS", value: "Active Autonomous Project" },
      ],
      bgText: ["CODEX", "COUNCIL"],
    },
    cctv: {
      name: "Smart CCTV Tracker",
      title: "Multi-Video Object Tracking with YOLOv8 & CSRT",
      summary:
        "A tracker that follows one target across multiple video files, combining YOLOv8 detection with OpenCV trackers and recovering the target when it is lost.",
      stats: [
        { label: "DETECTION", value: "YOLOv8 (Ultralytics)" },
        { label: "TRACKERS", value: "CSRT / KCF / MOSSE" },
        { label: "RECOVERY", value: "YOLO + Histogram Matching" },
        { label: "PERSISTENCE", value: "State Saved Between Runs" },
      ],
      bgText: ["SMART", "CCTV"],
    },
    "trtllm-ui": {
      name: "TensorRT-LLM Control Panel",
      title: "Localhost GPU Inference Orchestrator",
      summary:
        "A FastAPI control panel for running TensorRT-LLM locally: model discovery, Docker deployment lifecycle, GPU polling, and command generation — no cloud, no auth surface exposed.",
      stats: [
        { label: "BACKEND", value: "FastAPI, Uvicorn" },
        { label: "DEPLOYMENT", value: "Docker Lifecycle Management" },
        { label: "SCOPE", value: "Diagnostics, GPU Polling, Chat/Test UI" },
        { label: "SECURITY", value: "Localhost-Only, No Auth Exposed" },
      ],
      bgText: ["TRT", "LLM"],
    },
  });
});

await check("HERO: personal profile stays first and outside the builder; five projects in card order", () => {
  assert.equal(PERSONAL_HERO.id, "sathwik");
  assert.equal(PERSONAL_HERO.name, "Peechara Sathwik");
  const heroes = buildHeroProfiles(FALLBACK_PROJECTS);
  assert.deepEqual(heroes.map((h) => h.id), ["nexus", "manga", "codex", "cctv", "trtllm-ui"]);
  assert.ok(!heroes.some((h) => h.id === "sathwik"), "personal profile is not built from projects");
  const full = [PERSONAL_HERO, ...heroes];
  assert.equal(full[0].id, "sathwik");
  assert.equal(full.length, 6);
  for (const h of full) {
    assert.ok(h.name && typeof h.name === "string", "every profile has a name");
    for (const k of ["title", "summary", "stats", "bgText", "stack"]) {
      assert.ok(k in h, `${h.id} must carry ${k} (null = hidden)`);
    }
  }
});

await check("HERO: new pin with all nulls -> name only, no title/summary/stats/watermark", () => {
  const pin = {
    id: "brand-new-pin",
    name: "brand-new-pin",
    category: "Other",
    tagline: null,
    years: "2026",
    featured: false,
    stages: null,
    description: null,
    detail: null,
    stack: [],
    repoUrl: "https://github.com/sathwik2021/brand-new-pin",
    demoUrl: null,
    showRepoLink: true,
    showDemoLink: false,
  };
  const [h] = buildHeroProfiles([pin]);
  assert.equal(h.name, "brand-new-pin");
  assert.equal(h.title, null);
  assert.equal(h.summary, null);
  assert.equal(h.stats, null);
  assert.equal(h.bgText, null);
  assert.deepEqual(h.stack, []);
});

await check("HERO: uncured pin uses description + stack only — nothing invented", () => {
  const pin = {
    id: "batch-cleanup",
    name: "Batch Cleanup",
    category: "Other",
    tagline: null,
    years: "2026",
    featured: false,
    stages: null,
    description: "Removes stale artifacts from a build cache.",
    detail: null,
    stack: ["Python", "SQLite"],
    repoUrl: "https://github.com/sathwik2021/batch-cleanup",
    demoUrl: null,
    showRepoLink: true,
    showDemoLink: false,
  };
  const [h] = buildHeroProfiles([pin]);
  assert.equal(h.summary, "Removes stale artifacts from a build cache.");
  assert.deepEqual(h.stack, ["Python", "SQLite"]);
  assert.equal(h.title, null, "no invented title");
  assert.equal(h.stats, null, "no invented stats");
  assert.equal(h.bgText, null, "no invented watermark");
});

await check("HERO: overridden projects show their stats, never stack chips", () => {
  for (const h of buildHeroProfiles(FALLBACK_PROJECTS)) {
    assert.ok(Array.isArray(h.stats) && h.stats.length === 4, `${h.id} must keep 4 stats`);
    assert.equal(h.stack, null, `${h.id} must not show chips`);
  }
});

await check("CSS: hero buttons wrap (flex-wrap + gap) and cap at container width", () => {
  const src = readFileSync(fileURLToPath(new URL("../portfolio.jsx", import.meta.url)), "utf8");
  /* anchored: the rule at line start, not `.pf-animate-start .pf-mt-selector {` */
  const sel = src.match(/^\s*\.pf-mt-selector\s*\{[^}]*\}/m);
  assert.ok(sel, ".pf-mt-selector rule missing");
  assert.match(sel[0], /flex-wrap:\s*wrap/, "selector must wrap rows");
  assert.match(sel[0], /gap:\s*10px/, "selector needs row/column gap");
  const tab = src.match(/^\s*\.pf-mt-tab\s*\{[^}]*\}/m);
  assert.ok(tab, ".pf-mt-tab rule missing");
  assert.match(tab[0], /max-width:\s*100%/, "tabs must not overflow at phone width");
});

await check("MOCK /ten: 10 valid projects -> 10 hero profiles", async () => {
  const res = await loadProjects({ url: `${BASE}/ten` });
  assert.equal(res.source, "api", res.error);
  assert.equal(res.projects.length, 10);
  const heroes = buildHeroProfiles(res.projects);
  assert.equal(heroes.length, 10);
  assert.ok(heroes.some((h) => h.name === "Very Long Project Name For Button Wrap Testing"));
  assert.ok(heroes.some((h) => h.name === "Tiny" && h.summary === null && h.stats === null));
});

await check("COUNT LINE: numerals, pluralisation, pipelines = projects with stages", () => {
  assert.equal(projectCountLine(FALLBACK_PROJECTS), "5 projects, 5 execution pipelines.");
  /* sample has 6 projects but the fictional pin has stages:null -> 5 pipelines */
  assert.equal(projectCountLine(sample().projects), "6 projects, 5 execution pipelines.");
  assert.equal(
    projectCountLine([{ stages: null }, { stages: [] }, { stages: ["A"] }]),
    "3 projects, 1 execution pipeline."
  );
  assert.equal(projectCountLine([]), "0 projects, 0 execution pipelines.");
});

await check("VALIDATOR rejects missing keys, wrong types, bad patterns (strict contract)", () => {
  const good = sample().projects[0];
  const clone = (mut) => {
    const c = JSON.parse(JSON.stringify({ projects: [good] }));
    mut(c.projects[0]);
    return validateProjectsPayload(c);
  };
  assert.equal(validateProjectsPayload("nope").ok, false);
  assert.equal(validateProjectsPayload({}).ok, false);
  assert.equal(validateProjectsPayload({ projects: {} }).ok, false);
  assert.equal(clone((p) => delete p.detail).ok, false, "missing key must reject");
  assert.equal(clone((p) => (p.featured = "yes")).ok, false, "wrong type must reject");
  assert.equal(clone((p) => (p.years = "soon")).ok, false, "bad pattern must reject");
  assert.equal(clone((p) => (p.repoUrl = "http://insecure")).ok, false, "non-https must reject");
  assert.equal(clone((p) => (p.stack = "Python")).ok, false, "wrong stack type must reject");
  assert.equal(clone((p) => (p.tagline = 42)).ok, false, "wrong tagline type must reject");
});

await check("SLOW: 12 s response vs 8 s timeout -> abort -> fallback", async () => {
  const started = Date.now();
  const res = await loadProjects({ url: `${BASE}/slow` });
  const elapsed = Date.now() - started;
  assert.equal(res.source, "fallback");
  assert.match(res.error, /timeout after 8000ms/);
  assert.ok(elapsed >= 7500 && elapsed < 11500, `aborted at ${elapsed}ms, expected ~8000ms`);
  assert.equal(res.projects, FALLBACK_PROJECTS);
});

/* ------------------------------------------------------------------ */
const failed = results.filter((r) => !r.ok);
process.stdout.write(`\n${results.length - failed.length}/${results.length} passed\n`);
server.closeAllConnections();
await new Promise((r) => server.close(r));
process.exit(failed.length === 0 ? 0 : 1);
