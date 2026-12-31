// evidence-v3.mjs — report the fact-set changes of the v3 extraction
// (Ollama gained, manga OpenCV lost). READ-ONLY.
import { createClient } from '../src/pg.js';

const db = createClient();
try {
  await db.connect();
} catch (err) {
  console.log(`CONNECT FAILED: ${String(err.message || err)}`);
  process.exit(1);
}

try {
  const ollama = await db.query(
    `SELECT f.repo_id, f.source, e.file, e.line, e.snippet
       FROM facts f JOIN fact_evidence e ON e.fact_id = f.id
      WHERE f.value = 'Ollama' AND f.extractor_version = '3'
      ORDER BY e.file, e.line`);
  console.log('OLLAMA evidence (codex, v3):');
  for (const r of ollama.rows) {
    console.log(`  repo ${r.repo_id} [${r.source}] ${r.file}:${r.line} ${JSON.stringify(r.snippet)}`);
  }

  // manga: does OpenCV still exist anywhere in v3?
  const cv = await db.query(
    `SELECT count(*)::int AS n FROM facts
      WHERE repo_id = 1201136119 AND value = 'OpenCV' AND extractor_version = '3'`);
  console.log(`\nmanga OpenCV rows at v3: ${cv.rows[0].n}`);

  // manga FastAPI must survive (owner asked to see it)
  const fa = await db.query(
    `SELECT e.file, e.line FROM facts f JOIN fact_evidence e ON e.fact_id = f.id
      WHERE f.repo_id = 1201136119 AND f.value = 'FastAPI' AND f.extractor_version = '3'
      ORDER BY e.file, e.line`);
  console.log(`manga FastAPI evidence at v3: ${fa.rows.map((r) => `${r.file}:${r.line}`).join(', ')}`);

  // v2 rows are deleted by design (stale=0); the before/after fact-set diff
  // comes from snap-before.log vs snap-after.log (13 -> 12: OpenCV gone).
} finally {
  await db.end().catch(() => {});
}
