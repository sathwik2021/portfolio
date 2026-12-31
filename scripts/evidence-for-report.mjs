// evidence-for-report.mjs — print full evidence rows for the specific facts
// the owner asked to see (FastAPI in manga; codex endpoint lines). READ-ONLY.
import { createClient } from '../src/pg.js';

const db = createClient();
try {
  await db.connect();
} catch (err) {
  console.log(`CONNECT FAILED: ${String(err.message || err)}`);
  process.exit(1);
}

try {
  const fastapi = await db.query(
    `SELECT f.value, f.source, e.file, e.line, e.snippet
       FROM facts f JOIN fact_evidence e ON e.fact_id = f.id
      WHERE f.repo_id = 1201136119 AND f.value = 'FastAPI'
      ORDER BY e.file, e.line`);
  console.log('MANGA FastAPI evidence:');
  for (const r of fastapi.rows) {
    console.log(`  ${r.file}:${r.line} [${r.source}] ${JSON.stringify(r.snippet)}`);
  }

  const endpoints = await db.query(
    `SELECT f.repo_id, f.value, e.file, e.line
       FROM facts f JOIN fact_evidence e ON e.fact_id = f.id
      WHERE f.source = 'config' AND f.extractor_version = '2'
        AND f.value IN ('Gemini', 'Groq', 'Mistral', 'MySQL')
      ORDER BY f.repo_id, f.value, e.file, e.line`);
  console.log('\nEndpoint-evidence facts (source=config, v2):');
  for (const r of endpoints.rows) {
    console.log(`  repo ${r.repo_id} ${r.value} @ ${r.file}:${r.line}`);
  }
} finally {
  await db.end().catch(() => {});
}
