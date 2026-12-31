// precheck-6b.mjs — READ-ONLY precheck for step 6b. Prints settings, curation
// order + stacks, project states, lease, sync_runs history and the live pin
// list. Writes NOTHING, prints NO secrets (token used only inside requests).
// Run: node --env-file=.env.local scripts/precheck-6b.mjs
import { createClient } from '../src/pg.js';
import { createGitHub } from '../src/github.js';

const db = createClient();
try {
  await db.connect();
} catch (err) {
  console.log(`CONNECT FAILED: ${String(err.message || err)}`);
  process.exit(1);
}

try {
  const settings = (await db.query(
    `SELECT publish_enabled, model_enabled, extractor_version, prompt_version
     FROM settings WHERE singleton`)).rows[0];
  console.log('--- settings (singleton) ---');
  console.log(settings
    ? `publish_enabled=${settings.publish_enabled} model_enabled=${settings.model_enabled} extractor_version=${settings.extractor_version} prompt_version=${settings.prompt_version}`
    : 'NO SETTINGS ROW');

  console.log('\n--- curation (display order) ---');
  const cur = (await db.query(`
    SELECT c.slug, c.sort_order, c.hidden, c.stack
    FROM curation c ORDER BY c.sort_order NULLS LAST, c.slug`)).rows;
  for (const c of cur) {
    console.log(`  sort=${c.sort_order ?? 'NULL'} slug=${c.slug} hidden=${c.hidden} stack=${JSON.stringify(c.stack)}`);
  }

  console.log('\n--- projects ---');
  const proj = (await db.query(`
    SELECT p.repo_id, p.repo_name, p.publish_state, p.pinned_order, p.pinned,
           p.facts_head_sha, p.facts_extractor_version, p.head_sha
    FROM projects p ORDER BY p.repo_id`)).rows;
  for (const p of proj) {
    console.log(`  id=${p.repo_id} ${p.repo_name} state=${p.publish_state} pinned=${p.pinned} pin_order=${p.pinned_order} facts_ptr=${p.facts_head_sha ? p.facts_head_sha.slice(0, 8) : 'NULL'}@${p.facts_extractor_version ?? '-'} head=${p.head_sha ? p.head_sha.slice(0, 8) : 'NULL'}`);
  }

  const lease = (await db.query(
    `SELECT resource, acquired_at, expires_at, released_at, cooldown_until
     FROM leases ORDER BY resource`)).rows;
  console.log('\n--- leases ---');
  for (const l of lease) {
    console.log(`  ${l.resource} acquired=${l.acquired_at} expires=${l.expires_at} released=${l.released_at ?? 'NULL'} cooldown=${l.cooldown_until ?? 'NULL'}`);
  }

  const runs = (await db.query(`
    SELECT status, count(*)::int AS n FROM sync_runs GROUP BY status ORDER BY status`)).rows;
  console.log(`\n--- sync_runs: ${runs.map((r) => `${r.status}=${r.n}`).join(' ')} ---`);

  // live pin list (read-only GraphQL; token never printed)
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    console.log('\npin list: GITHUB_TOKEN missing — skipped');
  } else {
    const gh = createGitHub({ token });
    const pre = await gh.pinnedList();
    if (pre.ok) {
      console.log(`\n--- live pins: ${pre.items.length}, hasNextPage=${pre.hasNextPage} ---`);
      pre.items.forEach((it, i) => console.log(
        `  ${i + 1}. id=${it.databaseId} ${it.nameWithOwner} head=${it.headSha.slice(0, 8)}`));
    } else {
      console.log(`\npin list FAILED: reason=${pre.reason} status=${pre.status ?? '?'}`);
    }
  }
  console.log('\nPRECHECK DONE (read-only, nothing written)');
} catch (err) {
  console.log(`UNEXPECTED ERROR: ${String(err.message || err)}`);
  process.exitCode = 1;
} finally {
  await db.end().catch(() => {});
}
