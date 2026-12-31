// compare-stack.mjs — step 6b scope 4 (READ-ONLY): for every project show
// the EXTRACTED stack (facts + file:line evidence at the pointer) beside the
// CURATED stack, and which one the API actually serves (curated wins).
// Also prints the measured extraction timing from the latest sync run.
// Writes NOTHING, prints NO secrets (no token needed at all).
// Run: node --env-file=.env.local scripts/compare-stack.mjs
import { createClient } from '../src/pg.js';
import { readStoredProjects } from '../src/payload.js';
import { EXTRACTOR_VERSION, LANG_NAMES } from '../src/vocab.js';

const db = createClient();
try {
  await db.connect();
} catch (err) {
  console.log(`CONNECT FAILED: ${String(err.message || err)}`);
  process.exit(1);
}

try {
  const settings = (await db.query(
    `SELECT publish_enabled, model_enabled, extractor_version FROM settings WHERE singleton`)).rows[0];
  console.log('--- settings ---');
  console.log(`publish_enabled=${settings?.publish_enabled} model_enabled=${settings?.model_enabled} db_extractor_version=${settings?.extractor_version} (code=${EXTRACTOR_VERSION})`);

  // API view (stored, contract-validated payloads — the TRUTH the site serves)
  const { projects: served, dropped } = await readStoredProjects(db);
  const servedById = new Map(served.map((p) => [p.id, p]));
  console.log(`\n/v1/projects serves ${served.length} projects (dropped: never=${dropped.never.length} invalid=${dropped.invalid.length})`);

  const rows = (await db.query(`
    SELECT p.repo_id, p.repo_name, p.publish_state, p.facts_head_sha, p.facts_extractor_version,
           c.slug, c.sort_order, c.stack
    FROM projects p LEFT JOIN curation c ON c.repo_id = p.repo_id
    WHERE p.publish_state = 'published'
    ORDER BY (c.sort_order IS NULL)::int,
             COALESCE(c.sort_order, p.pinned_order, 999999), p.repo_id`)).rows;

  let mismatches = 0;
  for (const r of rows) {
    const id = r.slug ?? r.repo_name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    const curated = r.stack ?? null;
    const api = servedById.get(id)?.stack ?? '(not served)';

    // extracted facts at the pointer (FULL list, uncapped, with evidence)
    let extracted = [];
    if (r.facts_head_sha && r.facts_extractor_version) {
      const facts = (await db.query(
        `SELECT id, value, source FROM facts
         WHERE repo_id = $1 AND kind = 'technology'
           AND head_sha = $2 AND extractor_version = $3`,
        [r.repo_id, r.facts_head_sha, r.facts_extractor_version])).rows;
      // owner change 4: languages first, then A-Z (same rule as the payload)
      facts.sort((a, b) => (
        (LANG_NAMES.has(b.value) ? 1 : 0) - (LANG_NAMES.has(a.value) ? 1 : 0)
        || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0)
      ));
      for (const f of facts) {
        const ev = (await db.query(
          `SELECT file, line FROM fact_evidence WHERE fact_id = $1 ORDER BY file, line LIMIT 3`,
          [f.id])).rows;
        extracted.push({
          value: f.value, source: f.source,
          evidence: ev.map((e) => `${e.file}:${e.line}`),
        });
      }
    }

    console.log(`\n=== ${id}  (repo_id=${r.repo_id}, pointer=${r.facts_head_sha ? `${r.facts_head_sha.slice(0, 8)}@${r.facts_extractor_version}` : 'NULL'}) ===`);
    console.log(`  curated  : ${curated ? JSON.stringify(curated) : 'NULL (falls back to facts)'}`);
    console.log(`  extracted: ${extracted.length ? '' : '(never extracted)'}`);
    for (const f of extracted) {
      console.log(`    - ${f.value.padEnd(24)} [${f.source}] ${f.evidence.join(', ')}`);
    }
    console.log(`  API serves: ${JSON.stringify(api)}   <- ${curated ? 'CURATED WINS' : 'facts fallback'}`);

    const curSet = new Set(curated ?? []);
    const extSet = new Set(extracted.map((f) => f.value));
    const onlyCur = [...curSet].filter((v) => !extSet.has(v));
    const onlyExt = [...extSet].filter((v) => !curSet.has(v));
    if (onlyCur.length || onlyExt.length) {
      console.log(`  diff     : only-curated=${JSON.stringify(onlyCur)} only-extracted=${JSON.stringify(onlyExt)}`);
      mismatches += 1;
    } else {
      console.log('  diff    : identical sets');
    }

    // the served payload must equal the curated stack when curation exists
    if (curated && JSON.stringify(api) !== JSON.stringify(curated)) {
      console.log('  !! MISMATCH: served stack is not the curated stack');
      mismatches += 1;
    }
  }

  // measured timing from the latest sync run(s)
  const runs = (await db.query(
    `SELECT run_id, status, started_at, finished_at, notes->'extraction' AS extraction
     FROM sync_runs ORDER BY started_at DESC LIMIT 3`)).rows;
  console.log('\n--- recent runs: extraction timing ---');
  for (const r of runs) {
    const x = r.extraction;
    if (!x) { console.log(`  ${String(r.run_id).slice(0, 8)} ${r.status}: no extraction notes`); continue; }
    const perRepo = (x.written ?? []).map((w) => `repo ${w.repo_id}: ${w.facts} facts, ${w.files} files, ${w.ms} ms`).join(' | ');
    console.log(`  ${String(r.run_id).slice(0, 8)} ${r.status}: budget=${x.budget_ms} ms duration=${x.duration_ms} ms up_to_date=${x.up_to_date} pending=${JSON.stringify(x.pending)} failed=${JSON.stringify(x.failed)}`);
    if (perRepo) console.log(`      ${perRepo}`);
  }

  console.log(`\nDONE (read-only). Projects with any curated/extracted difference: ${mismatches}`);
} catch (err) {
  console.log(`UNEXPECTED ERROR: ${String(err.message || err)}`);
  process.exitCode = 1;
} finally {
  await db.end().catch(() => {});
}
