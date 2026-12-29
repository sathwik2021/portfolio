/* ---------------------------------------------------------------------- */
/*  projects-api — read path for GET /v1/projects (contract v1)           */
/*                                                                        */
/*  Rules (step 5):                                                       */
/*  - No VITE_PROJECTS_API_URL configured => fallback, ZERO network.      */
/*  - One source only: the UI shows EITHER the API list OR the fallback,  */
/*    never a mix. A valid but empty API list falls back.                 */
/*  - Timeout, HTTP error, non-JSON, missing/wrongly-typed required       */
/*    fields => fallback. Unknown extra keys are STRIPPED, not rejected   */
/*    (frontend is lenient; the engine-side contract test stays strict).  */
/*  - While the request is pending the fallback is already rendered; the  */
/*    fallback is replaced only when a valid, non-empty API response      */
/*    arrives.                                                            */
/* ---------------------------------------------------------------------- */

export const DEFAULT_TIMEOUT_MS = 8000;

/* Today's category order. Tabs are built from the data: these first, any
   other categories after, in order of first appearance in the data. */
export const TAB_ORDER = ["AI & NLP", "Computer Vision", "Infra & Tooling"];

/* Offline fallback = the 5 current PROJECTS entries, converted to the
   approved contract shape (contract/sample-projects.json, entries 0-4).
   Text is identical to the old PROJECTS constant. */
export const FALLBACK_PROJECTS = [
  {
    id: "nexus",
    name: "NexusAI",
    category: "AI & NLP",
    tagline: "AI chatbot with NLP & multimodal input",
    years: "2025–2026",
    featured: true,
    stages: ["Multimodal Input", "Provider Failover", "NLP Logging"],
    description:
      "A full-stack chatbot that pairs Groq and Gemini with automatic provider failover, streams responses over SSE, and accepts voice, image, and file uploads through PyMuPDF.",
    detail:
      "Every conversation and its NLP metadata lands in a normalized MySQL schema via SQLAlchemy. The pipeline was stress-tested against adversarial and malformed input on purpose — it needed to stay up when a provider didn't.",
    stack: ["Python", "Flask", "Groq API", "Gemini API", "MySQL", "SQLAlchemy", "PyMuPDF"],
    repoUrl: "https://github.com/sathwik2021/nlp_chatbot_enhanced",
    demoUrl: null,
    showRepoLink: false,
    showDemoLink: false,
  },
  {
    id: "manga",
    name: "AI Manga Generation Pipeline",
    category: "AI & NLP",
    tagline: "Text-to-manga system",
    years: "2025–2026",
    featured: true,
    stages: ["Narrative Beats", "Layout Engine", "LoRA Diffusion"],
    description:
      "A 3-stage GPU pipeline: Gemini extracts narrative beats from a story, a 20-rule layout engine composes the page, and a LoRA fine-tuned Stable Diffusion 1.5 model renders each panel.",
    detail:
      "The LoRA was trained on Manga109 across 15,500 steps on a Kaggle dual-T4 setup — including tracking down a symlink cache corruption bug that only showed up mid-run.",
    stack: ["Python", "Flask", "Stable Diffusion 1.5", "LoRA", "Gemini API", "OpenCV", "Pillow", "Hugging Face"],
    repoUrl: "https://github.com/sathwik2021/mangamaker",
    demoUrl: "https://mangamaker.vercel.app",
    showRepoLink: false,
    showDemoLink: false,
  },
  {
    id: "codex",
    name: "Codex Council",
    category: "AI & NLP",
    tagline: "Multi-agent LLM code review pipeline",
    years: "2026",
    featured: true,
    stages: ["Generator", "Critic", "Verifier"],
    description:
      "Routes codebase queries to specialist teams — security, architecture, bugs, optimization — through a Generator → Critic → Verifier debate loop, so no single model gets the final word.",
    detail:
      "Backed by a 6-provider LLM fallback chain with automatic key rotation. Along the way: a JSON-escaping failure and a provider-naming collision that was silently disabling an entire team without erroring.",
    stack: ["Python", "Ollama", "Groq", "Gemini", "Mistral", "OpenRouter"],
    repoUrl: "https://github.com/sathwik2021/codex-council",
    demoUrl: null,
    showRepoLink: false,
    showDemoLink: false,
  },
  {
    id: "cctv",
    name: "Smart CCTV Tracker",
    category: "Computer Vision",
    tagline: "Multi-video object tracker",
    years: "2026",
    featured: false,
    stages: ["YOLOv8 Detect", "CSRT Track", "Recovery"],
    description:
      "A continuous object tracker that follows a target across multiple video files, not just one clip — built for surveillance, wildlife footage, and sports analysis.",
    detail:
      "Combines YOLOv8 detection with OpenCV's CSRT/KCF/MOSSE trackers, and falls back to YOLO plus histogram matching when a target is lost. Tracking state is saved and resumed automatically between runs.",
    stack: ["Python", "OpenCV", "YOLOv8", "Ultralytics", "NumPy"],
    repoUrl: "https://github.com/sathwik2021/smart-cctv-tracker",
    demoUrl: null,
    showRepoLink: false,
    showDemoLink: false,
  },
  {
    id: "trtllm-ui",
    name: "TensorRT-LLM Control Panel",
    category: "Infra & Tooling",
    tagline: "Localhost orchestrator for TensorRT-LLM",
    years: "2026",
    featured: false,
    stages: ["Model Discovery", "Docker Deploy", "GPU Monitor"],
    description:
      "A FastAPI-based localhost control panel for running TensorRT-LLM: model discovery, command generation, Docker deployment lifecycle, GPU polling, and a basic chat/test UI.",
    detail:
      "Deliberately scoped to v1 — no auth, no HF downloads, no engine building or quantization. Docker publishes ports to 127.0.0.1 only while TensorRT-LLM binds 0.0.0.0 inside the container, kept that way on purpose for the container network.",
    stack: ["Python", "FastAPI", "Docker", "TensorRT-LLM", "Uvicorn"],
    repoUrl: "https://github.com/sathwik2021/trtllm-ui",
    demoUrl: null,
    showRepoLink: true,
    showDemoLink: false,
  },
];

/* ---------------------------------------------------------------------- */
/*  State while loading: the fallback is rendered immediately.            */
/* ---------------------------------------------------------------------- */

export function initialState() {
  return { projects: FALLBACK_PROJECTS, source: "fallback" };
}

/* The ONLY way the displayed list changes: a loaded result whose source is
   "api". Fallback results (down, slow, invalid, empty, no URL) leave the
   state untouched, so the visitor never sees a blank page and API data
   never mixes with fallback data. */
export function projectsReducer(state, action) {
  if (action && action.type === "loaded" && action.result && action.result.source === "api") {
    return action.result;
  }
  return state;
}

/* ---------------------------------------------------------------------- */
/*  Validator — contract shape, lenient on extras                         */
/*  Rejects: missing required keys, wrongly typed values, bad patterns.   */
/*  Strips: unknown extra keys (never rejects because of them).           */
/* ---------------------------------------------------------------------- */

const ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const YEARS_RE = /^[0-9]{4}(–[0-9]{4})?$/;
const HTTPS_RE = /^https:\/\//;

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function checkNonEmptyString(v) {
  return typeof v === "string" && v.trim().length > 0;
}

function checkStringOrNull(v) {
  return v === null || typeof v === "string";
}

function checkStringArrayOrNull(v) {
  if (v === null) return true;
  if (!Array.isArray(v)) return false;
  return v.every((s) => typeof s === "string" && s.trim().length > 0);
}

/* Returns { ok: true, value } with only the 14 contract keys (extras
   stripped, stack de-duplicated), or { ok: false, error }. */
export function validateProjectsPayload(data) {
  if (!isPlainObject(data)) return { ok: false, error: "payload is not an object" };
  if (!Array.isArray(data.projects)) return { ok: false, error: "missing or non-array 'projects'" };

  const projects = [];
  for (let i = 0; i < data.projects.length; i++) {
    const p = data.projects[i];
    const at = `projects[${i}]`;
    if (!isPlainObject(p)) return { ok: false, error: `${at} is not an object` };

    const missing = [
      "id", "name", "category", "tagline", "years", "featured", "stages",
      "description", "detail", "stack", "repoUrl", "demoUrl",
      "showRepoLink", "showDemoLink",
    ].filter((k) => !(k in p));
    if (missing.length > 0) return { ok: false, error: `${at} missing: ${missing.join(", ")}` };

    if (!checkNonEmptyString(p.id) || !ID_RE.test(p.id)) return { ok: false, error: `${at}.id invalid` };
    if (!checkNonEmptyString(p.name)) return { ok: false, error: `${at}.name invalid` };
    if (!checkNonEmptyString(p.category)) return { ok: false, error: `${at}.category invalid` };
    if (!checkStringOrNull(p.tagline)) return { ok: false, error: `${at}.tagline must be string/null` };
    if (!checkNonEmptyString(p.years) || !YEARS_RE.test(p.years)) return { ok: false, error: `${at}.years invalid` };
    if (typeof p.featured !== "boolean") return { ok: false, error: `${at}.featured must be boolean` };
    if (!checkStringArrayOrNull(p.stages)) return { ok: false, error: `${at}.stages invalid` };
    if (!checkStringOrNull(p.description)) return { ok: false, error: `${at}.description must be string/null` };
    if (!checkStringOrNull(p.detail)) return { ok: false, error: `${at}.detail must be string/null` };
    if (!Array.isArray(p.stack) || !p.stack.every((s) => typeof s === "string" && s.trim().length > 0)) {
      return { ok: false, error: `${at}.stack must be an array of non-empty strings` };
    }
    if (!checkNonEmptyString(p.repoUrl) || !HTTPS_RE.test(p.repoUrl)) return { ok: false, error: `${at}.repoUrl must be https://` };
    if (p.demoUrl !== null && (!checkNonEmptyString(p.demoUrl) || !HTTPS_RE.test(p.demoUrl))) {
      return { ok: false, error: `${at}.demoUrl must be https:// or null` };
    }
    if (typeof p.showRepoLink !== "boolean") return { ok: false, error: `${at}.showRepoLink must be boolean` };
    if (typeof p.showDemoLink !== "boolean") return { ok: false, error: `${at}.showDemoLink must be boolean` };

    /* Normalize: keep only contract keys; de-duplicate stack (React keys). */
    projects.push({
      id: p.id,
      name: p.name,
      category: p.category,
      tagline: p.tagline,
      years: p.years,
      featured: p.featured,
      stages: p.stages === null ? null : p.stages.slice(),
      description: p.description,
      detail: p.detail,
      stack: Array.from(new Set(p.stack)),
      repoUrl: p.repoUrl,
      demoUrl: p.demoUrl,
      showRepoLink: p.showRepoLink,
      showDemoLink: p.showDemoLink,
    });
  }
  return { ok: true, value: { projects } };
}

/* ---------------------------------------------------------------------- */
/*  Loader                                                                */
/* ---------------------------------------------------------------------- */

function fallback(error) {
  return { projects: FALLBACK_PROJECTS, source: "fallback", error: error || null };
}

/* Never throws, never mixes sources.
   url falsy => fallback WITHOUT calling fetch (zero network). */
export async function loadProjects(options) {
  const opts = options || {};
  const url = opts.url;
  const timeoutMs = typeof opts.timeoutMs === "number" ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const fetchImpl = opts.fetchImpl || (typeof fetch === "function" ? fetch : null);

  if (!url) return fallback(null); /* no API configured => no request */
  if (!fetchImpl) return fallback("no fetch available");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!res || !res.ok) return fallback(`HTTP ${res ? res.status : "no response"}`);
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      return fallback("response is not JSON");
    }
    const check = validateProjectsPayload(data);
    if (!check.ok) return fallback(check.error);
    if (check.value.projects.length === 0) return fallback("empty project list");
    return { projects: check.value.projects, source: "api", error: null };
  } catch (e) {
    const aborted = e && (e.name === "AbortError" || e.name === "TimeoutError");
    return fallback(aborted ? `timeout after ${timeoutMs}ms` : String((e && e.message) || e));
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------------------------------------------------------------- */
/*  UI helpers (pure — unit-tested)                                       */
/* ---------------------------------------------------------------------- */

/* Tabs from the data: "All", then today's order for the categories present,
   then every other category in order of first appearance in the data. */
export function buildCategoryTabs(projects) {
  const seen = new Set();
  for (const p of projects || []) {
    if (p && typeof p.category === "string" && p.category.length > 0) seen.add(p.category);
  }
  const tabs = ["All"];
  for (const cat of TAB_ORDER) {
    if (seen.has(cat)) {
      tabs.push(cat);
      seen.delete(cat);
    }
  }
  for (const cat of seen) tabs.push(cat);
  return tabs;
}

/* Keep the visitor's selection while the category exists; only when it
   disappears does the view fall back to "All" (no blank list). Nothing is
   reset: if the category returns, the selection is honoured again. */
export function effectiveCategory(active, tabs) {
  return (tabs || []).indexOf(active) !== -1 ? active : "All";
}

/* "5 projects, 5 execution pipelines." — counted, never hardcoded. */
export function projectCountLine(projects) {
  const list = projects || [];
  const n = list.length;
  const m = list.filter((p) => Array.isArray(p.stages) && p.stages.length > 0).length;
  return (
    `${n} project${n === 1 ? "" : "s"}, ` +
    `${m} execution pipeline${m === 1 ? "" : "s"}.`
  );
}
