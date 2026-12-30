// show-state.mjs — read-only: sync_runs rows + lease row + now, so the
// aftermath of the failed first sync can be reported honestly.
import { createClient } from '../src/pg.js';

const db = createClient();
await db.connect();
const runs = await db.query(
  'SELECT run_id, trigger, status, error, started_at, finished_at FROM sync_runs ORDER BY started_at');
console.log('sync_runs:');
for (const r of runs.rows) console.log(`  ${r.run_id} ${r.trigger}/${r.status} ${r.started_at} -> ${r.finished_at} error=${r.error ?? 'null'}`);
const lease = await db.query(
  `SELECT acquired_at, expires_at, released_at, cooldown_until FROM leases WHERE resource = 'run'`);
console.log('lease:', JSON.stringify(lease.rows[0] ?? null));
console.log('now   :', new Date().toISOString());
const cd = lease.rows[0]?.cooldown_until;
if (cd) {
  const ms = new Date(cd).getTime() - Date.now();
  console.log(ms > 0 ? `cooldown active for another ${Math.ceil(ms / 1000)} s` : 'cooldown already expired');
}
await db.end();
