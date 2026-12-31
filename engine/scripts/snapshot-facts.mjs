// snapshot-facts.mjs — print the facts table + pointers before/after a sync,
// so stale extractor_version rows visibly disappear (owner change 6).
import { createClient } from '../src/pg.js';
import { EXTRACTOR_VERSION } from '../src/vocab.js';

const db = createClient();
try {
  await db.connect();
} catch (err) {
  console.log(`CONNECT FAILED: ${String(err.message || err)}`);
  process.exit(1);
}

try {
  const facts = await db.query(
    `SELECT repo_id, extractor_version, count(*)::int AS n,
            string_agg(value, ', ' ORDER BY value) AS vals
       FROM facts GROUP BY repo_id, extractor_version
      ORDER BY repo_id, extractor_version`);
  console.log('FACTS rows (repo@version):');
  if (facts.rows.length === 0) console.log('  (none)');
  for (const r of facts.rows) {
    console.log(`  ${r.repo_id}@v${r.extractor_version}: ${r.n} -> ${r.vals}`);
  }

  const stale = await db.query(
    `SELECT count(*)::int AS n FROM facts WHERE extractor_version <> $1`,
    [EXTRACTOR_VERSION]);
  console.log(`STALE rows (version != ${EXTRACTOR_VERSION}): ${stale.rows[0].n}`);

  const ptr = await db.query(
    `SELECT repo_id, facts_head_sha, facts_extractor_version
       FROM projects ORDER BY repo_id`);
  console.log('POINTERS:');
  for (const r of ptr.rows) {
    console.log(`  ${r.repo_id}: v=${r.facts_extractor_version ?? '-'} sha=${(r.facts_head_sha ?? '-').slice(0, 12)}`);
  }
} finally {
  await db.end().catch(() => {});
}
