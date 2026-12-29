/* Local mock of GET /v1/projects — step 5 test fixture. No dependencies.
 *
 * Run:  node scripts/mock-server.mjs            (listens on 127.0.0.1:8099)
 * Then: $env:VITE_PROJECTS_API_URL='http://127.0.0.1:8099/ok'; npm run dev
 *
 * Modes (by URL path):
 *   /ok          200, approved sample payload (6 projects)
 *   /extra       200, sample + unknown extra keys (must be stripped, not rejected)
 *   /empty       200, {"projects": []}          -> must fall back
 *   /slow        200 after 12 s                  -> must time out (8 s) and fall back
 *   /garbage     200, HTML body                  -> must fall back
 *   /invalid     200, JSON missing/ wrongly typed required fields -> must fall back
 *   /unknowncat  200, sample + a "Robotics" project (unknown category gets a tab)
 *   /ten         200, 10 projects (5 real + 5 synthetic) for wrap checks
 *   /nulls       200, one new pin with every nullable field null
 *   /fail        500                             -> must fall back
 *   anything else 404                            -> must fall back
 *
 * The sample payload is read from the APPROVED contract in portfolio-engine
 * (read-only) so the mock can never drift from it. */
import http from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SAMPLE_PATH = fileURLToPath(
  new URL("../../portfolio-engine/contract/sample-projects.json", import.meta.url)
);

const SLOW_MS = 12000; /* longer than the frontend's 8 s timeout */

/* true when run directly (node scripts/mock-server.mjs) — gates request logging */
const standalone = Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === process.argv[1];

/* A newly pinned repo where every nullable display field is null. */
export const NULL_PIN = {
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

export const UNKNOWN_CAT_PIN = {
  id: "robot-arm-driver",
  name: "Robot Arm Driver",
  category: "Robotics",
  tagline: "Serial driver for a 6-axis arm",
  years: "2026",
  featured: false,
  stages: ["Serial Link", "Kinematics", "Safety Stop"],
  description: "A small driver service for a 6-axis robot arm.",
  detail: null,
  stack: ["Python", "pyserial"],
  repoUrl: "https://github.com/sathwik2021/robot-arm-driver",
  demoUrl: null,
  showRepoLink: true,
  showDemoLink: false,
};

/* /ten = the 5 real projects + 5 synthetic ones, for checking that hero
   buttons and cards wrap cleanly with 10 projects at phone width. */
export const TEN_EXTRA = [
  {
    id: "wrap-test-long-name",
    name: "Very Long Project Name For Button Wrap Testing",
    category: "Infra & Tooling",
    tagline: null,
    years: "2026",
    featured: false,
    stages: null,
    description: "A synthetic project used only to check that hero buttons wrap at phone width.",
    detail: null,
    stack: ["Python", "Docker", "Kubernetes", "Terraform", "Prometheus", "Grafana", "Nginx", "PostgreSQL"],
    repoUrl: "https://github.com/sathwik2021/wrap-test-long-name",
    demoUrl: null,
    showRepoLink: true,
    showDemoLink: false,
  },
  {
    id: "tiny",
    name: "Tiny",
    category: "Other",
    tagline: null,
    years: "2026",
    featured: false,
    stages: null,
    description: null,
    detail: null,
    stack: [],
    repoUrl: "https://github.com/sathwik2021/tiny",
    demoUrl: null,
    showRepoLink: true,
    showDemoLink: false,
  },
  {
    id: "pin-with-no-curation",
    name: "pin-with-no-curation",
    category: "Other",
    tagline: null,
    years: "2026",
    featured: false,
    stages: null,
    description: null,
    detail: null,
    stack: ["Go"],
    repoUrl: "https://github.com/sathwik2021/pin-with-no-curation",
    demoUrl: null,
    showRepoLink: true,
    showDemoLink: false,
  },
  {
    id: "vision-sandbox",
    name: "Vision Sandbox",
    category: "Computer Vision",
    tagline: null,
    years: "2026",
    featured: false,
    stages: ["Capture", "Annotate", "Train"],
    description: "Synthetic vision experiments for layout testing.",
    detail: null,
    stack: ["Python", "OpenCV", "PyTorch"],
    repoUrl: "https://github.com/sathwik2021/vision-sandbox",
    demoUrl: null,
    showRepoLink: true,
    showDemoLink: false,
  },
  {
    id: "data-cruncher",
    name: "Data Cruncher",
    category: "AI & NLP",
    tagline: null,
    years: "2025–2026",
    featured: false,
    stages: ["Ingest", "Clean", "Report"],
    description: "Synthetic batch pipeline for layout testing.",
    detail: null,
    stack: ["Python", "Pandas"],
    repoUrl: "https://github.com/sathwik2021/data-cruncher",
    demoUrl: null,
    showRepoLink: true,
    showDemoLink: false,
  },
];

function sample() {
  return JSON.parse(readFileSync(SAMPLE_PATH, "utf8"));
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(text);
}

export function createMockServer() {
  return http.createServer((req, res) => {
    const path = (req.url || "/").split("?")[0];

    /* CORS for every response — error modes included (set before routing, so
       all paths inherit it). Value is "*", no credentials: matches the rule
       planned for GET /v1/projects. The frontend loader sends a SIMPLE
       request (GET + Accept only), so browsers do NOT preflight it and no
       OPTIONS handler is needed; the method log (standalone mode only) will
       show it if one ever arrives. */
    res.setHeader("Access-Control-Allow-Origin", "*");

    if (standalone) process.stdout.write(`${req.method} ${path}\n`);

    if (path === "/ok") return sendJson(res, 200, sample());

    if (path === "/extra") {
      const s = sample();
      s.generated_at = "2026-12-29T00:00:00Z"; /* unknown top-level key */
      s.projects = s.projects.map((p) => ({ ...p, repo_id: 123456, attempts: 3 })); /* unknown item keys */
      return sendJson(res, 200, s);
    }

    if (path === "/empty") return sendJson(res, 200, { projects: [] });

    if (path === "/slow") {
      setTimeout(() => sendJson(res, 200, sample()), SLOW_MS);
      return;
    }

    if (path === "/garbage") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<html><body><h1>502 Bad Gateway</h1><p>upstream proxy error</p></body></html>");
      return;
    }

    if (path === "/invalid") {
      /* missing `detail`, `years` breaks the pattern, `featured` wrong type,
         plus an internal key — all must reject the payload. */
      return sendJson(res, 200, {
        projects: [
          {
            id: "broken-pin",
            name: "Broken Pin",
            category: "Other",
            tagline: null,
            years: "soon",
            featured: "yes",
            stages: null,
            description: null,
            stack: [],
            repoUrl: "https://github.com/sathwik2021/broken-pin",
            demoUrl: null,
            showRepoLink: true,
            showDemoLink: false,
            attempts: 3,
          },
        ],
      });
    }

    if (path === "/unknowncat") {
      const s = sample();
      s.projects = s.projects.concat([UNKNOWN_CAT_PIN]);
      return sendJson(res, 200, s);
    }

    if (path === "/ten") {
      const s = sample();
      return sendJson(res, 200, { projects: s.projects.slice(0, 5).concat(TEN_EXTRA) });
    }

    if (path === "/nulls") return sendJson(res, 200, { projects: [NULL_PIN] });

    if (path === "/fail") return sendJson(res, 500, { error: "internal error" });

    return sendJson(res, 404, { error: "unknown mock mode" });
  });
}

/* Standalone: node scripts/mock-server.mjs */
if (standalone) {
  const PORT = 8099;
  createMockServer().listen(PORT, "127.0.0.1", () => {
    process.stdout.write(`mock projects API on http://127.0.0.1:${PORT}/ok  (modes: /ok /extra /empty /slow /garbage /invalid /unknowncat /ten /nulls /fail)\n`);
    process.stdout.write(`every response carries Access-Control-Allow-Origin: *; each request is logged as "METHOD /path" below\n`);
  });
}
