-- GENERATED FILE — do not edit. Regenerate with:
--   node scripts/build-setup-sql.mjs
-- Purpose: the single paste for the Supabase SQL editor (step 6a-2, S3).
-- Content: migrations 0001..000N concatenated verbatim, in filename order.
-- Contains NO password: role `engine` gets its password only from
-- supabase/paste-2-role-password.sql, typed by the owner.
-- Built: 2026-12-30T04:41:58.235Z
--
-- ============================================================================
-- SOURCE: migrations/0001_init.sql  (sha256 240e67270bcfc46ab37841788ce8be1157280eaa67e743c34c1db8e8fa1e001c)
-- ============================================================================
-- 0001_init.sql — portfolio-engine core schema (step 4).
-- Applied by scripts/run-migrations.mjs against a throwaway local Postgres (PGlite).
-- Local run proves: SQL executes, constraints/indexes/defaults behave.
-- Local run CANNOT prove: Supabase role grants, RLS behaviour under the anon /
-- authenticated / service_role roles, auth.uid()-gated policies, connection
-- pooling, or that Supabase's Postgres version behaves identically.
-- See 0003_rls.sql and STATUS.md for what stays UNVERIFIED until step 6a.

-- Applied-migration bookkeeping (created by the runner, shown for reference).
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- projects: facts synced from the GitHub API, keyed by NUMERIC repo id.
-- ---------------------------------------------------------------------------
CREATE TABLE projects (
  repo_id            bigint PRIMARY KEY,
  full_name          text NOT NULL UNIQUE,          -- owner/name, e.g. sathwik2021/mangamaker
  repo_name          text NOT NULL,                 -- GitHub "name" (display-name fallback)
  html_url           text NOT NULL,                 -- always present for a published project (repoUrl)
  homepage           text,                          -- GitHub homepage (demoUrl fallback; must be https to be used)
  github_description text,                          -- description chain, layer 3
  default_branch     text,
  head_sha           text,                          -- default-branch HEAD at last successful sync (NULL until step 6a syncs)
  topics             jsonb NOT NULL DEFAULT '[]'::jsonb,
  is_private         boolean NOT NULL DEFAULT false,
  pinned             boolean NOT NULL DEFAULT false,
  pinned_order       integer,                       -- GitHub pin order; seeded from PROJECTS array order, real order unverified until step 6a
  -- Unpublished state: unpin/private/deleted unpublish at once; history and curation kept.
  publish_state      text NOT NULL
                     CHECK (publish_state IN ('published', 'unpublished')),
  unpublish_reason   text
                     CHECK (unpublish_reason IN ('unpinned', 'private', 'deleted')),
  unpublished_at     timestamptz,
  CHECK (publish_state = 'published' OR unpublish_reason IS NOT NULL),
  -- Optional model prose layer (facts and publishing never depend on it).
  model_prose        text,
  model_prose_key    jsonb,                         -- {head_sha, extractor_version, prompt_version} the prose belongs to
  github_created_at  timestamptz,                   -- years fallback derivation
  github_pushed_at   timestamptz,
  first_seen_at      timestamptz NOT NULL DEFAULT now(),
  last_seen_at       timestamptz,
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- facts + evidence: technologies etc. come from code, each with file:line proof.
-- ---------------------------------------------------------------------------
CREATE TABLE facts (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repo_id            bigint NOT NULL REFERENCES projects(repo_id) ON DELETE CASCADE,
  kind               text NOT NULL CHECK (kind IN ('technology')),
  value              text NOT NULL,                 -- one technology per entry
  source             text NOT NULL CHECK (source IN ('dependency', 'import', 'config', 'known_name_scan')),
  head_sha           text NOT NULL,                 -- facts regenerate when this changes
  extractor_version  text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (repo_id, kind, value, head_sha, extractor_version)
);

CREATE TABLE fact_evidence (
  fact_id  bigint NOT NULL REFERENCES facts(id) ON DELETE CASCADE,
  file     text NOT NULL,
  line     integer NOT NULL CHECK (line > 0),
  snippet  text,
  PRIMARY KEY (fact_id, file, line)
);

-- ---------------------------------------------------------------------------
-- curation: the owner's values, never overwritten by the engine.
-- Column names here are SQL snake_case; the API contract renders them camelCase.
-- ---------------------------------------------------------------------------
CREATE TABLE curation (
  repo_id        bigint PRIMARY KEY REFERENCES projects(repo_id) ON DELETE CASCADE,
  slug           text UNIQUE,                       -- former PROJECTS id ("nexus"...)
  display_name   text,                              -- curated name (wins over repo_name)
  category       text,                              -- free string; read path falls back to "Other"
  tagline        text,
  years          text,                              -- curated "2025–2026"
  description    text,                              -- curated description (wins over model prose)
  detail         text,
  stages         jsonb,                             -- array of strings, or NULL = no fallback
  featured       boolean NOT NULL DEFAULT false,
  sort_order     integer,                           -- curated display order (former PROJECTS array order)
  hidden         boolean NOT NULL DEFAULT false,    -- hidden curation: kept, never published
  stack          jsonb,                             -- curated stack, or NULL = fall back to evidenced facts (cap 8)
  demo_url       text,                              -- curated demo link, or NULL = fall back to GitHub homepage (https only)
  show_repo_link boolean,                           -- NULL = show if repoUrl exists
  show_demo_link boolean,                           -- NULL = show if demoUrl exists
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- jobs: retries with attempt counts and next_retry_at. No sleeping anywhere;
-- a later run continues from next_retry_at. At most one model attempt per repo
-- per run; 3 attempts per repo per (head_sha, extractor, prompt) key, then
-- status 'facts_only' until the key changes.
-- ---------------------------------------------------------------------------
CREATE TABLE jobs (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repo_id             bigint NOT NULL REFERENCES projects(repo_id) ON DELETE CASCADE,
  job_kind            text NOT NULL
                      CHECK (job_kind IN ('sync_repo', 'extract_facts', 'generate_prose')),
  status              text NOT NULL
                      CHECK (status IN ('pending', 'running', 'retry_wait', 'succeeded', 'facts_only', 'dead')),
  attempts            integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts        integer NOT NULL DEFAULT 3 CHECK (max_attempts > 0),
  next_retry_at       timestamptz,                  -- Retry-After only ever computes this future time
  last_error          text,
  last_attempt_at     timestamptz,
  key_head_sha        text,                         -- regeneration key (NULL for sync_repo)
  extractor_version   text,
  prompt_version      text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

-- One job per repo per kind per key (partial unique indexes: NULL keys are fine).
CREATE UNIQUE INDEX jobs_one_sync_per_repo ON jobs (repo_id)
  WHERE job_kind = 'sync_repo';
CREATE UNIQUE INDEX jobs_one_extract_key ON jobs (repo_id, key_head_sha, extractor_version, prompt_version)
  WHERE job_kind = 'extract_facts';
CREATE UNIQUE INDEX jobs_one_prose_key ON jobs (repo_id, key_head_sha, extractor_version, prompt_version)
  WHERE job_kind = 'generate_prose';

-- ---------------------------------------------------------------------------
-- leases: random token, NOT NULL expiry with TTL strictly longer than the
-- 300 s function limit, cooldown, one active lease per resource
-- ('run' for the whole run, 'repo:<id>' for one repo's job).
-- The publish transaction rechecks the token so a stale worker cannot overwrite.
-- ---------------------------------------------------------------------------
CREATE TABLE leases (
  resource        text PRIMARY KEY,                 -- 'run' or 'repo:<repo_id>'
  token           uuid NOT NULL,                    -- random lease token, rechecked at publish time
  run_id          uuid,                            -- sync_runs.run_id holding it
  acquired_at     timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  cooldown_until  timestamptz,
  CHECK (expires_at > acquired_at + interval '300 seconds'),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- sync_runs: one row per scheduled or manual run, for /health and debugging.
-- ---------------------------------------------------------------------------
CREATE TABLE sync_runs (
  run_id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trigger         text NOT NULL CHECK (trigger IN ('schedule', 'manual')),
  status          text NOT NULL CHECK (status IN ('running', 'ok', 'failed', 'stopped')),
  started_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  stop_reason     text CHECK (stop_reason IN ('kill_switch', 'budget', 'error')),
  repos_seen      integer NOT NULL DEFAULT 0,
  repos_published integer NOT NULL DEFAULT 0,
  model_calls     integer NOT NULL DEFAULT 0,
  error           text
);

-- ---------------------------------------------------------------------------
-- settings: single row. publish_enabled is the KILL SWITCH: false stops all
-- publishing. Model settings carry the free-model id, fallback list, the hard
-- 30/day cap, the 60 s per-run budget and the 15 s per-call timeout.
-- ---------------------------------------------------------------------------
CREATE TABLE settings (
  singleton                  boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  publish_enabled            boolean NOT NULL DEFAULT true,   -- KILL SWITCH
  model_enabled              boolean NOT NULL DEFAULT true,   -- false = facts only, no model calls
  model_id                   text NOT NULL DEFAULT '',
  model_fallback_ids         jsonb NOT NULL DEFAULT '[]'::jsonb,
  model_daily_cap            integer NOT NULL DEFAULT 30 CHECK (model_daily_cap > 0),
  model_run_budget_seconds   integer NOT NULL DEFAULT 60 CHECK (model_run_budget_seconds > 0),
  model_call_timeout_seconds integer NOT NULL DEFAULT 15 CHECK (model_call_timeout_seconds > 0),
  extractor_version          text NOT NULL DEFAULT '1',
  prompt_version             text NOT NULL DEFAULT '1',
  updated_at                 timestamptz NOT NULL DEFAULT now()
);
INSERT INTO settings (singleton) VALUES (true);

-- ---------------------------------------------------------------------------
-- model_daily_usage: model requests counted per UTC day. Hard cap 30 attempts
-- per day (below the verified 50/day platform limit); when reached, no more
-- model calls that day — facts publish regardless.
-- ---------------------------------------------------------------------------
CREATE TABLE model_daily_usage (
  utc_day    date PRIMARY KEY,
  attempts   integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);


-- ============================================================================
-- SOURCE: migrations/0002_seed_curation.sql  (sha256 97ae7753aacce395888c50160b402ce2863a05b1684fb0da62ad94a1d5410d0b)
-- ============================================================================
-- 0002_seed_curation.sql — lossless migration of the current PROJECTS constant
-- from D:\Documents\Portfolio\portfolio.jsx (read-only; that file is unchanged).
-- Every PROJECTS field is represented: id -> curation.slug, name -> display_name,
-- category -> category, tagline -> tagline, years -> years, featured -> featured,
-- stages -> stages, description -> description, detail -> detail, stack -> stack,
-- link -> split into repoUrl (fact: projects.html_url) + curation.show_repo_link
-- / show_demo_link visibility flags (see contract/v1.projects.schema.json).
-- GitHub fact columns (html_url, homepage, created/pushed dates, default_branch)
-- are the real values from the GitHub API on 2026-12-29.
-- pinned_order seeds from PROJECTS array order; the true GitHub pin order stays
-- unverified until step 6a (no GitHub credential exists right now).
-- Visibility: today's display = repo button only on trtllm-ui, no demo buttons.
-- show_repo_link/show_demo_link are seeded EXPLICITLY (not NULL) so step 5 can
-- reproduce today's display exactly; new pins seed no curation row (NULL = show
-- whatever exists).

INSERT INTO projects
  (repo_id, full_name, repo_name, html_url, homepage, github_description,
   default_branch, pinned, pinned_order, publish_state, unpublish_reason,
   github_created_at, github_pushed_at, last_seen_at)
VALUES
  (1221532936, 'sathwik2021/nlp_chatbot_enhanced', 'nlp_chatbot_enhanced',
   'https://github.com/sathwik2021/nlp_chatbot_enhanced', NULL, NULL,
   'main', true, 1, 'published', NULL,
   '2026-04-26T10:46:13Z', '2026-07-04T13:27:44Z', now()),
  (1201136119, 'sathwik2021/mangamaker', 'mangamaker',
   'https://github.com/sathwik2021/mangamaker', 'https://mangamaker.vercel.app', NULL,
   'main', true, 2, 'published', NULL,
   '2026-04-04T09:01:48Z', '2026-08-01T13:05:46Z', now()),
  (1312728617, 'sathwik2021/codex-council', 'codex-council',
   'https://github.com/sathwik2021/codex-council', NULL, NULL,
   'main', true, 3, 'published', NULL,
   '2026-07-26T11:07:50Z', '2026-07-26T14:25:02Z', now()),
  (1144869684, 'sathwik2021/smart-cctv-tracker', 'smart-cctv-tracker',
   'https://github.com/sathwik2021/smart-cctv-tracker', NULL, NULL,
   'main', true, 4, 'published', NULL,
   '2026-01-29T06:20:23Z', '2026-07-05T17:30:40Z', now()),
  (1330410351, 'sathwik2021/trtllm-ui', 'trtllm-ui',
   'https://github.com/sathwik2021/trtllm-ui', NULL, NULL,
   'main', true, 5, 'published', NULL,
   '2026-08-11T02:12:36Z', '2026-12-23T06:14:06Z', now())
ON CONFLICT (repo_id) DO NOTHING;

INSERT INTO curation
  (repo_id, slug, display_name, category, tagline, years, description, detail,
   stages, featured, sort_order, hidden, stack, demo_url, show_repo_link, show_demo_link)
VALUES
  (1221532936, 'nexus', 'NexusAI', 'AI & NLP',
   'AI chatbot with NLP & multimodal input', '2025–2026',
   'A full-stack chatbot that pairs Groq and Gemini with automatic provider failover, streams responses over SSE, and accepts voice, image, and file uploads through PyMuPDF.',
   'Every conversation and its NLP metadata lands in a normalized MySQL schema via SQLAlchemy. The pipeline was stress-tested against adversarial and malformed input on purpose — it needed to stay up when a provider didn''t.',
   '["Multimodal Input", "Provider Failover", "NLP Logging"]'::jsonb,
   true, 1, false,
   '["Python", "Flask", "Groq API", "Gemini API", "MySQL", "SQLAlchemy", "PyMuPDF"]'::jsonb,
   NULL, false, false),

  (1201136119, 'manga', 'AI Manga Generation Pipeline', 'AI & NLP',
   'Text-to-manga system', '2025–2026',
   'A 3-stage GPU pipeline: Gemini extracts narrative beats from a story, a 20-rule layout engine composes the page, and a LoRA fine-tuned Stable Diffusion 1.5 model renders each panel.',
   'The LoRA was trained on Manga109 across 15,500 steps on a Kaggle dual-T4 setup — including tracking down a symlink cache corruption bug that only showed up mid-run.',
   '["Narrative Beats", "Layout Engine", "LoRA Diffusion"]'::jsonb,
   true, 2, false,
   '["Python", "Flask", "Stable Diffusion 1.5", "LoRA", "Gemini API", "OpenCV", "Pillow", "Hugging Face"]'::jsonb,
   NULL, false, false),

  (1312728617, 'codex', 'Codex Council', 'AI & NLP',
   'Multi-agent LLM code review pipeline', '2026',
   'Routes codebase queries to specialist teams — security, architecture, bugs, optimization — through a Generator → Critic → Verifier debate loop, so no single model gets the final word.',
   'Backed by a 6-provider LLM fallback chain with automatic key rotation. Along the way: a JSON-escaping failure and a provider-naming collision that was silently disabling an entire team without erroring.',
   '["Generator", "Critic", "Verifier"]'::jsonb,
   true, 3, false,
   '["Python", "Ollama", "Groq", "Gemini", "Mistral", "OpenRouter"]'::jsonb,
   NULL, false, false),

  (1144869684, 'cctv', 'Smart CCTV Tracker', 'Computer Vision',
   'Multi-video object tracker', '2026',
   'A continuous object tracker that follows a target across multiple video files, not just one clip — built for surveillance, wildlife footage, and sports analysis.',
   'Combines YOLOv8 detection with OpenCV''s CSRT/KCF/MOSSE trackers, and falls back to YOLO plus histogram matching when a target is lost. Tracking state is saved and resumed automatically between runs.',
   '["YOLOv8 Detect", "CSRT Track", "Recovery"]'::jsonb,
   false, 4, false,
   '["Python", "OpenCV", "YOLOv8", "Ultralytics", "NumPy"]'::jsonb,
   NULL, false, false),

  (1330410351, 'trtllm-ui', 'TensorRT-LLM Control Panel', 'Infra & Tooling',
   'Localhost orchestrator for TensorRT-LLM', '2026',
   'A FastAPI-based localhost control panel for running TensorRT-LLM: model discovery, command generation, Docker deployment lifecycle, GPU polling, and a basic chat/test UI.',
   'Deliberately scoped to v1 — no auth, no HF downloads, no engine building or quantization. Docker publishes ports to 127.0.0.1 only while TensorRT-LLM binds 0.0.0.0 inside the container, kept that way on purpose for the container network.',
   '["Model Discovery", "Docker Deploy", "GPU Monitor"]'::jsonb,
   false, 5, false,
   '["Python", "FastAPI", "Docker", "TensorRT-LLM", "Uvicorn"]'::jsonb,
   NULL, true, false)
ON CONFLICT (repo_id) DO NOTHING;


-- ============================================================================
-- SOURCE: migrations/0003_rls.sql  (sha256 e255f19ca00b136ff339d744def516e3f0641a1cf58881e137d47a247ab9713d)
-- ============================================================================
-- 0003_rls.sql — roles and row level security (MASTER_PROMPT section 5).
--
-- Policy (user decision, 2026-12-29): anon and authenticated get NOTHING —
-- no policies, no grants on any table, view, function or sequence. RLS stays
-- ENABLED on every table as a second layer: with zero policies, RLS is
-- default-deny for anyone who ever gains a grant. Only the server-side engine
-- role (service_role) reads and writes.
--
-- HONESTY NOTE: this file is executed by the local throwaway Postgres (PGlite)
-- to prove the SQL runs, that anon is denied on every object, and that
-- service_role works. It CANNOT reproduce Supabase: Supabase provisions its own
-- roles/grants/default privileges; RLS under Supabase Auth, the service-role
-- KEY path, pooling and Supabase's Postgres version remain UNVERIFIED until
-- step 6a. See STATUS.md and VERIFIED.md.

-- Roles: create only if missing (Supabase already has anon/authenticated/
-- service_role; PGlite has none). Roles existing is harmless: they hold no
-- privileges after the REVOKEs below.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
  END IF;
END
$$;

-- RLS ON for every engine table. No CREATE POLICY anywhere in this project:
-- zero policies = default-deny for every non-bypass role.
ALTER TABLE projects           ENABLE ROW LEVEL SECURITY;
ALTER TABLE curation           ENABLE ROW LEVEL SECURITY;
ALTER TABLE facts              ENABLE ROW LEVEL SECURITY;
ALTER TABLE fact_evidence      ENABLE ROW LEVEL SECURITY;
ALTER TABLE jobs               ENABLE ROW LEVEL SECURITY;
ALTER TABLE leases             ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_runs          ENABLE ROW LEVEL SECURITY;
ALTER TABLE settings           ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_daily_usage  ENABLE ROW LEVEL SECURITY;
ALTER TABLE schema_migrations  ENABLE ROW LEVEL SECURITY;

-- Strip anon and authenticated of every privilege they could hold, now and on
-- future objects created by this role (ALL TABLES includes views).
REVOKE ALL ON ALL TABLES     IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES  IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL FUNCTIONS  IN SCHEMA public FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES    FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;
-- Note: if Supabase's own default privileges were set by a different role,
-- these ALTER DEFAULT PRIVILEGES only cancel this role's defaults; RLS with
-- zero policies still returns zero rows for anon either way (defence in depth).

-- The engine role: the ONLY reader and writer. No DELETE — history is kept.
GRANT SELECT, INSERT, UPDATE ON ALL TABLES    IN SCHEMA public TO service_role;
GRANT USAGE,  SELECT        ON ALL SEQUENCES IN SCHEMA public TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE ON TABLES    TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE,  SELECT        ON SEQUENCES  TO service_role;


-- ============================================================================
-- SOURCE: migrations/0004_step6a.sql  (sha256 7213044ce50bc72d63de082b2749199dfd68d4df8bf1654d010d9604065441fd)
-- ============================================================================
-- 0004_step6a.sql — step 6a-1 (local). Added as a new migration because the
-- local .pglite already recorded 0001-0003 as applied; editing 0001 would be
-- silently skipped there. No real database exists yet.
--
-- 1) Last good version (user change 1): ONLY the publish transaction writes
--    last_valid_payload, AFTER validating the assembled project against the
--    contract. GET /v1/projects serves this stored copy for published projects
--    only. An invalid new assembly never overwrites it; a project that never
--    had a valid payload is simply not served.
-- 2) Facts pointer (user change 1 of round 2): facts_head_sha /
--    facts_extractor_version record the LAST SUCCESSFUL extraction — updated
--    even when the extraction yields zero technologies. The API serves facts
--    for that pair ONLY; a pending or failed extraction leaves the pointer
--    untouched, so the previous stack keeps serving. Replaces "most recently
--    created fact set".
-- 3) Lease release without backdating (user change 3 of round 1): explicit
--    released_at column. Release = UPDATE released_at (token must match).
--    The publish transaction locks the lease row (FOR UPDATE) and requires
--    matching token AND not expired AND not released. acquired_at is never
--    rewritten to satisfy the CHECK.
-- 4) sync_runs.notes (user change 4 of round 1): run-level records — empty or
--    partial pin list, GraphQL errors, HTTP failures, mass-404 flag, kill
--    switch state, per-project validation drops.

ALTER TABLE projects ADD COLUMN last_valid_payload     jsonb;   -- last contract-valid per-project payload (NULL = never validated)
ALTER TABLE projects ADD COLUMN last_valid_payload_at   timestamptz;
ALTER TABLE projects ADD COLUMN facts_head_sha          text;    -- head_sha of last SUCCESSFUL extraction (NULL = never extracted)
ALTER TABLE projects ADD COLUMN facts_extractor_version text;    -- extractor_version of last SUCCESSFUL extraction

ALTER TABLE leases ADD COLUMN released_at timestamptz;          -- NULL = held; set = released

ALTER TABLE sync_runs ADD COLUMN notes jsonb NOT NULL DEFAULT '{}'::jsonb;


-- ============================================================================
-- SOURCE: migrations/0005_engine_role.sql  (sha256 0ccdc8c4295e957fe7761105316ccf191c2a75ae83ebf6d2ab78e5ed8caf1d97)
-- ============================================================================
-- 0005_engine_role.sql — dedicated least-privilege database role (step 6a-2).
--
-- Runs as `postgres` in the Supabase SQL editor, and locally against the
-- throwaway PGlite. The SAME file runs in both places, so what is verified
-- locally is exactly what executes on the real database.
--
-- WHY BYPASSRLS (documented, not improvised):
--   RLS is ENABLED on every engine table with ZERO policies — the step-4
--   decision that anon and authenticated get nothing. A role without
--   BYPASSRLS would therefore read zero rows and insert nothing, because
--   default-deny applies to every non-owner, non-bypass role. Supabase
--   documents the bypass pattern for system-level access:
--     https://supabase.com/docs/guides/database/postgres/row-level-security
--     (read 2026-12-29): "You can also create new Postgres Roles which can
--     bypass Row Level Security using the 'bypass RLS' privilege:
--     alter role role_name with bypassrls ... Never share login credentials
--     for any Postgres Role with this privilege."
--   The real protection is therefore the GRANT matrix below, proved by
--   scripts/probe-privileges.mjs with real queries against the real database.
--
-- NO PASSWORD IN THIS FILE. The owner sets the role password separately in
-- supabase/paste-2-role-password.sql and keeps it in .env.local; the agent
-- never sees it.

-- ---------------------------------------------------------------------------
-- 1. the role (created only if missing; Supabase has no role named `engine`)
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'engine') THEN
    CREATE ROLE engine LOGIN BYPASSRLS;
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 2. probe BEFORE this file's changes (RAISE NOTICE -> SQL editor log)
--    Supabase gives every NEW public table all privileges to anon,
--    authenticated and service_role (docs, row-level-security, 2026-12-25:
--    "a new table in public starts with every privilege already granted to all
--    three roles", including DELETE). 0003 already revoked anon/authenticated
--    but could only ADD SELECT/INSERT/UPDATE to service_role — grants cannot
--    take DELETE away — so service_role still shows delete=true here, which is
--    exactly what step 4 of this file fixes. The scratch table is created and
--    dropped inside this block.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  r text;
BEGIN
  EXECUTE 'CREATE TABLE public._priv_probe (id int)';
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'engine'] LOOP
    RAISE NOTICE 'BEFORE %: select=% insert=% update=% delete=% truncate=%',
      r,
      has_table_privilege(r, 'public._priv_probe', 'SELECT'),
      has_table_privilege(r, 'public._priv_probe', 'INSERT'),
      has_table_privilege(r, 'public._priv_probe', 'UPDATE'),
      has_table_privilege(r, 'public._priv_probe', 'DELETE'),
      has_table_privilege(r, 'public._priv_probe', 'TRUNCATE');
  END LOOP;
  EXECUTE 'DROP TABLE public._priv_probe';
END
$$;

-- ---------------------------------------------------------------------------
-- 3. the engine role: the ONLY role the engine ever logs in as.
--    SELECT-only on curation (MASTER_PROMPT 4: the engine never overwrites
--    curation) and on settings (the kill switch is human-only).
--    Nothing on schema_migrations (the engine does not manage migrations).
-- ---------------------------------------------------------------------------
GRANT USAGE ON SCHEMA public TO engine;

GRANT SELECT ON public.curation, public.settings TO engine;

GRANT SELECT, INSERT, UPDATE ON
  public.projects,
  public.jobs,
  public.leases,
  public.sync_runs,
  public.facts,
  public.fact_evidence,
  public.model_daily_usage
TO engine;

-- identity sequences (facts.id, jobs.id) + any future one
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO engine;

-- tables/sequences created by LATER migrations as postgres inherit these
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE ON TABLES TO engine;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO engine;

-- ---------------------------------------------------------------------------
-- 4. reduce the Supabase default roles on OUR tables (Q3, user 2026-12-29):
--    service_role keeps SELECT/INSERT/UPDATE only — no DELETE/TRUNCATE — and
--    anon/authenticated keep nothing. Nothing in this engine uses PostgREST,
--    so service_role is retained only as a documented Supabase-shaped
--    fallback with the minimum useful grant set.
-- ---------------------------------------------------------------------------
REVOKE ALL ON ALL TABLES     IN SCHEMA public FROM service_role;
REVOKE ALL ON ALL SEQUENCES  IN SCHEMA public FROM service_role;
REVOKE ALL ON ALL FUNCTIONS  IN SCHEMA public FROM service_role;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES    IN SCHEMA public TO service_role;
GRANT USAGE,  SELECT        ON ALL SEQUENCES IN SCHEMA public TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES    FROM service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE ON TABLES    TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE,  SELECT        ON SEQUENCES  TO service_role;

REVOKE ALL ON ALL TABLES     IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES  IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL FUNCTIONS  IN SCHEMA public FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES    FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. final state as one result row — the owner pastes this grid back.
--    Expected: engine_* true where it must work, FALSE where it must not,
--    service_select_projects = true, service_delete_projects = false,
--    anon/auth select = false, public_policies = 0.
-- ---------------------------------------------------------------------------
SELECT
  has_database_privilege('engine', current_database(), 'CONNECT')      AS engine_connect,
  has_schema_privilege('engine', 'public', 'USAGE')                    AS engine_schema_usage,
  has_table_privilege('engine', 'public.projects', 'SELECT')           AS engine_select_projects,
  has_table_privilege('engine', 'public.projects', 'INSERT')           AS engine_insert_projects,
  has_table_privilege('engine', 'public.projects', 'UPDATE')           AS engine_update_projects,
  has_table_privilege('engine', 'public.projects', 'DELETE')           AS engine_delete_projects,
  has_table_privilege('engine', 'public.curation', 'SELECT')           AS engine_select_curation,
  has_table_privilege('engine', 'public.curation', 'UPDATE')           AS engine_update_curation,
  has_table_privilege('engine', 'public.settings', 'SELECT')           AS engine_select_settings,
  has_table_privilege('engine', 'public.settings', 'UPDATE')           AS engine_update_settings,
  has_table_privilege('engine', 'public.schema_migrations', 'SELECT')  AS engine_read_migrations,
  has_table_privilege('service_role', 'public.projects', 'SELECT')     AS service_select_projects,
  has_table_privilege('service_role', 'public.projects', 'DELETE')     AS service_delete_projects,
  has_table_privilege('anon', 'public.projects', 'SELECT')             AS anon_select_projects,
  has_table_privilege('authenticated', 'public.projects', 'SELECT')    AS auth_select_projects,
  (SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public')  AS public_policies,
  CASE
    WHEN EXISTS (SELECT 1 FROM pg_class c
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'auth' AND c.relname = 'users')
      THEN has_table_privilege('engine', 'auth.users', 'SELECT')
    ELSE NULL  -- auth schema does not exist in the local throwaway DB
  END                                                                  AS engine_select_auth_users;
