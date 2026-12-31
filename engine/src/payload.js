// payload.js — contract payload assembly, validation, and the READ path.
//
// Fallback rule (step-4 decision): curated value if present, else automatic
// fallback, else null and the UI hides it.
//
// Stack fallback (user change 1, round 2): facts are served for the pair
// recorded on the project by the LAST SUCCESSFUL extraction
// (facts_head_sha + facts_extractor_version) — nothing else. A pending or
// failed extraction never moves the pointer, so the previous stack keeps
// serving. Pointer set with zero matching rows => stack [] (removing every
// technology really removes it). Never-extracted => [].
//
// READ path (user change 2, round 2): GET /v1/projects serves ONLY the stored
// published payload (last_valid_payload), for published + non-hidden projects.
// Only the publish transaction writes that copy, after validation. Nothing on
// the read path writes.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import { LANG_NAMES } from './vocab.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schema = JSON.parse(await readFile(path.join(root, 'contract', 'v1.projects.schema.json'), 'utf8'));

const ajv = new Ajv({ allErrors: true });
export const validatePayload = ajv.compile(schema);
// Per-project validator compiled from the same contract (items -> $ref project),
// so one bad project can be judged — and dropped — on its own.
export const validateProject = ajv.compile({ $ref: '#/definitions/project', definitions: schema.definitions });

// jsonb columns may come back as a parsed value OR as raw text; an
// unparseable string is kept as-is so the contract validator rejects it
// (one bad value must fail THAT project, never the whole run).
const asJson = (v) => {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return v; }
};
export const slugify = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
export function deriveYears(created, pushed) {
  if (!created) return null;
  // PGlite returns timestamptz as a JS Date; normalise both shapes.
  const iso = (v) => (v instanceof Date ? v.toISOString() : String(v));
  const cy = iso(created).slice(0, 4);
  if (!pushed) return cy;
  const py = iso(pushed).slice(0, 4);
  return cy === py ? cy : `${cy}–${py}`;
}

const ASSEMBLY_SELECT = `
  SELECT p.repo_id, p.repo_name, p.html_url, p.homepage, p.github_description,
         p.github_created_at, p.github_pushed_at, p.model_prose, p.pinned_order,
         p.facts_head_sha, p.facts_extractor_version,
         c.slug, c.display_name, c.category, c.tagline, c.years, c.description,
         c.detail, c.stages, c.featured, c.sort_order, c.hidden, c.stack,
         c.demo_url, c.show_repo_link, c.show_demo_link
  FROM projects p
  LEFT JOIN curation c ON c.repo_id = p.repo_id
  WHERE p.publish_state = 'published'
    AND (c.hidden IS NULL OR c.hidden = false)
  ORDER BY (c.sort_order IS NULL)::int,
           COALESCE(c.sort_order, p.pinned_order, 999999), p.repo_id`;

// Published + non-hidden rows, ready for assembly.
export async function fetchAssemblyRows(db) {
  return (await db.query(ASSEMBLY_SELECT)).rows;
}

// Facts for the recorded extraction pair only (cap 8), or [] when the pointer
// was never set (never extracted). Owner change 4: languages ALWAYS come
// first and are never cut by the cap — fetch all rows (bounded by the
// vocabulary, never more than a few dozen), order languages first then A-Z
// in JS, slice to 8 after the sort.
export async function factsForRepo(db, row) {
  if (!row.facts_head_sha || !row.facts_extractor_version) return [];
  const r = await db.query(
    `SELECT value FROM facts
     WHERE repo_id = $1 AND kind = 'technology'
       AND head_sha = $2 AND extractor_version = $3`,
    [row.repo_id, row.facts_head_sha, row.facts_extractor_version]);
  const values = r.rows.map((x) => x.value);
  values.sort((a, b) => (
    (LANG_NAMES.has(b) ? 1 : 0) - (LANG_NAMES.has(a) ? 1 : 0)
    || (a < b ? -1 : a > b ? 1 : 0)
  ));
  return values.slice(0, 8);
}

// One contract project object from an assembly row + its fact values.
export function buildProject(r, factValues) {
  const repoUrl = r.html_url;
  const demoUrl = r.demo_url ?? (r.homepage && r.homepage.startsWith('https://') ? r.homepage : null);
  return {
    id: r.slug ?? slugify(r.repo_name),
    name: r.display_name ?? r.repo_name,
    category: r.category ?? 'Other',
    tagline: r.tagline ?? null,
    years: r.years ?? deriveYears(r.github_created_at, r.github_pushed_at),
    featured: r.featured ?? false,
    stages: asJson(r.stages) ?? null,
    description: r.description ?? r.model_prose ?? r.github_description ?? null,
    detail: r.detail ?? null,
    stack: asJson(r.stack) ?? factValues,
    repoUrl,
    demoUrl,
    showRepoLink: r.show_repo_link ?? !!repoUrl,
    showDemoLink: r.show_demo_link ?? !!demoUrl,
  };
}

// READ path: stored payloads of published, non-hidden projects only.
// Per-project validation here means one corrupt/never-valid project is
// dropped (recorded) while every other project still serves — the response
// as a whole always validates.
export async function readStoredProjects(db) {
  const rows = (await db.query(`
    SELECT p.repo_id, p.last_valid_payload
    FROM projects p
    LEFT JOIN curation c ON c.repo_id = p.repo_id
    WHERE p.publish_state = 'published'
      AND (c.hidden IS NULL OR c.hidden = false)
    ORDER BY (c.sort_order IS NULL)::int,
             COALESCE(c.sort_order, p.pinned_order, 999999), p.repo_id`)).rows;
  const projects = [];
  const dropped = { never: [], invalid: [] };
  for (const r of rows) {
    if (r.last_valid_payload == null) { dropped.never.push(r.repo_id); continue; }
    const payload = asJson(r.last_valid_payload);
    if (!validateProject(payload)) {
      dropped.invalid.push({ repo_id: r.repo_id, errors: validateProject.errors.map((e) => `${e.instancePath} ${e.message}`) });
      continue;
    }
    projects.push(payload);
  }
  return { projects, dropped };
}
