-- 0003_rls.sql — roles and row level security (MASTER_PROMPT section 5).
--
-- HONESTY NOTE: this file is executed by the local throwaway Postgres (PGlite)
-- to prove the SQL is valid and, if role switching works there, to observe row
-- filtering as the anon role. It CANNOT reproduce Supabase:
--   * Supabase's roles/grants/privileges and its default privileges are set up
--     by Supabase itself, not by this file;
--   * RLS behaviour under Supabase Auth (auth.uid()-based policies) is untested;
--   * the service-role KEY path (engine server env) is untested;
--   * Supabase's Postgres version may differ from PGlite's.
-- Everything here stays UNVERIFIED against real Supabase until step 6a.

-- Roles: create only if missing (Supabase already has anon/authenticated/
-- service_role; PGlite has none).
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

-- RLS ON for every table. Tables without a policy are default-deny for anon:
-- jobs (attempt counts, next_retry_at), leases (tokens), sync_runs, settings
-- (kill switch), model_daily_usage (daily counter) and facts/evidence are
-- never visible to the anon role.
ALTER TABLE projects           ENABLE ROW LEVEL SECURITY;
ALTER TABLE curation           ENABLE ROW LEVEL SECURITY;
ALTER TABLE facts              ENABLE ROW LEVEL SECURITY;
ALTER TABLE fact_evidence      ENABLE ROW LEVEL SECURITY;
ALTER TABLE jobs               ENABLE ROW LEVEL SECURITY;
ALTER TABLE leases             ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_runs          ENABLE ROW LEVEL SECURITY;
ALTER TABLE settings           ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_daily_usage  ENABLE ROW LEVEL SECURITY;

-- anon may read only published projects and their curation rows.
CREATE POLICY projects_published_select ON projects
  FOR SELECT TO anon
  USING (publish_state = 'published');

CREATE POLICY curation_published_select ON curation
  FOR SELECT TO anon
  USING (repo_id IN (SELECT repo_id FROM projects WHERE publish_state = 'published'));

-- Least-privilege grants (idempotent; Supabase may already grant these —
-- RLS row filters above are the real guard either way).
GRANT SELECT ON projects, curation TO anon;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO service_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO service_role;
