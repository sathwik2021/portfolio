/* Hero profiles — buttons and panels above the fold.
 *
 * PERSONAL_HERO: the first button/panel, unchanged from the original
 * CHARACTER_PROFILES[0].
 *
 * HERO_OVERRIDES: local curation for the existing five projects, keyed by
 * PROJECT ID (the same id the cards use). Wording is frozen — tests
 * deep-equal it so it cannot drift silently.
 *
 * buildHeroProfiles(projects): one profile per project from the SAME array
 * the cards render. A project with an override shows the override; a new
 * project with no curation shows only what the contract provides —
 * name, description (as summary), stack (as chips) — and hides everything
 * that is null. Nothing is invented: no title, no stats, no watermark.
 */

export const PERSONAL_HERO = {
  id: "sathwik",
  name: "Peechara Sathwik",
  title: "Python Developer — AI & Data Analytics",
  summary:
    "I build AI systems that talk to each other. Chatbots that fail over between model providers, pipelines that turn a prompt into a manga panel, agents that argue about your code until it's right. NLP, computer vision, and the backend plumbing that keeps it all running.",
  stats: [
    { label: "PRIMARY STACK", value: "Python, Flask, PyMuPDF, SQLAlchemy" },
    { label: "AI PIPELINE", value: "Groq + Gemini Failover, SSE Streaming" },
    { label: "FINE-TUNED LORA", value: "15,500 Steps on Kaggle Dual-T4 GPUs" },
    { label: "STATUS", value: "Available for Internships & Full-Time" },
  ],
  bgText: ["PEECHARA", "SATHWIK"],
  stack: null, /* personal panel shows its stats, never chips */
};

export const HERO_OVERRIDES = {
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
};

/* One hero profile per project, in data order. Overrides win; otherwise
   name + description + stack only, everything else null (UI hides it). */
export function buildHeroProfiles(projects) {
  if (!Array.isArray(projects)) return [];
  const out = [];
  for (const p of projects) {
    if (!p || typeof p !== "object") continue;
    const o = HERO_OVERRIDES[p.id];
    if (o) {
      out.push({
        id: p.id,
        name: o.name,
        title: o.title,
        summary: o.summary,
        stats: o.stats,
        bgText: o.bgText,
        stack: null, /* overridden projects show their stats, not chips */
      });
    } else {
      out.push({
        id: p.id,
        name: p.name,
        title: null,
        summary: typeof p.description === "string" ? p.description : null,
        stats: null,
        bgText: null,
        stack: Array.isArray(p.stack) ? p.stack : null,
      });
    }
  }
  return out;
}
