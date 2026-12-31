// diag-facts-priv.mjs — READ-ONLY: which privileges does `engine` actually
// hold on facts/fact_evidence on the REAL database (after the failed 6b
// extraction run: "permission denied for table facts"). Prints booleans only.
import { createClient } from '../src/pg.js';

const db = createClient();
try {
  await db.connect();
} catch (err) {
  console.log(`CONNECT FAILED: ${String(err.message || err)}`);
  process.exit(1);
}
try {
  const r = (await db.query(`
    SELECT has_table_privilege('engine', 'public.facts', 'SELECT')   AS facts_select,
           has_table_privilege('engine', 'public.facts', 'INSERT')   AS facts_insert,
           has_table_privilege('engine', 'public.facts', 'UPDATE')   AS facts_update,
           has_table_privilege('engine', 'public.facts', 'DELETE')   AS facts_delete,
           has_table_privilege('engine', 'public.fact_evidence', 'SELECT')   AS ev_select,
           has_table_privilege('engine', 'public.fact_evidence', 'INSERT')   AS ev_insert,
           has_table_privilege('engine', 'public.fact_evidence', 'UPDATE')   AS ev_update,
           has_table_privilege('engine', 'public.fact_evidence', 'DELETE')   AS ev_delete,
           has_table_privilege('engine', 'public.projects', 'UPDATE') AS projects_update`)).rows[0];
  console.log('--- engine privileges (real DB) ---');
  console.log(`facts:         select=${r.facts_select} insert=${r.facts_insert} update=${r.facts_update} delete=${r.facts_delete}`);
  console.log(`fact_evidence: select=${r.ev_select} insert=${r.ev_insert} update=${r.ev_update} delete=${r.ev_delete}`);
  console.log(`projects:      update=${r.projects_update}`);
  const missing = [];
  if (!r.facts_insert) missing.push('INSERT facts');
  if (!r.facts_update) missing.push('UPDATE facts');
  if (!r.facts_delete) missing.push('DELETE facts');
  if (!r.ev_insert) missing.push('INSERT fact_evidence');
  console.log(`missing for 6b writes: ${missing.length ? missing.join(', ') : 'NONE'}`);
} catch (err) {
  console.log(`QUERY FAILED: ${String(err.message || err)}`);
  process.exitCode = 1;
} finally {
  await db.end().catch(() => {});
}
