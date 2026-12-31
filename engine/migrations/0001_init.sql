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
