// inspect-order.mjs — step 6a-2, S8a: READ-ONLY order inspection before any
// write. Prints the three competing orders and computes which one WINS after
// a sync, then compares against the owner's expected list.
//
// Ordering rule (src/payload.js, the real read path):
//   ORDER BY COALESCE(c.sort_order, p.pinned_order, 999999), p.repo_id
//   => curation.sort_order WINS when set; otherwise GitHub pin order
//      (pinned_order, rewritten by every sync); otherwise repo_id.
// The sync may rewrite pinned_order but can NEVER write curation (S6 proved
// engine has SELECT-only on curation), so sort_order is immutable to us.
//
// Exit codes: 0 = resulting order matches the expected list (safe to sync)
//             3 = differs -> STOP, do not sync, ask the owner
//             2 = could not determine (GitHub pin fetch failed/partial)
//
// Run: node --env-file=.env.local scripts/inspect-order.mjs
import { createClient } from '../src/pg.js';
import { createGitHub } from '../src/github.js';

const EXPECTED = ['nexus', 'manga', 'codex', 'cctv', 'trtllm-ui'];

const db = createClient();
try {
  await db.connect();
} catch (err) {
  console.log(`CONNECT FAILED: ${String(err.message || err)}`);
  process.exit(2);
}

async function main() {
try {
  // ---- 1. current order from the database --------------------------------
  console.log('--- 1. current order FROM THE DATABASE (rule: curated group first by sort_order, then uncurated by pin order) ---');
  const cur = await db.query(`
    SELECT p.repo_id, p.repo_name, p.pinned_order, p.publish_state, p.pinned,
           c.slug, c.display_name, c.sort_order
    FROM projects p LEFT JOIN curation c ON c.repo_id = p.repo_id
    ORDER BY (c.sort_order IS NULL)::int,
             COALESCE(c.sort_order, p.pinned_order, 999999), p.repo_id`);
  console.log('#  slug            repo_name            sort_order pinned_order state');
  cur.rows.forEach((r, i) => {
    console.log(
      `${i + 1}  ${(r.slug ?? '(none)').padEnd(15)} ${r.repo_name.padEnd(20)} ${
        String(r.sort_order ?? 'NULL').padEnd(10)} ${String(r.pinned_order ?? 'NULL').padEnd(12)} ${r.publish_state}`);
  });

  // ---- 2. GitHub pin order (REAL API, read-only) --------------------------
  console.log('\n--- 2. GitHub PIN ORDER (real API call with GITHUB_TOKEN) ---');
  const gh = createGitHub({ token: process.env.GITHUB_TOKEN || null });
  const pins = await gh.pinnedList();
  if (!pins.ok) {
    console.log(`pin fetch FAILED: reason=${pins.reason} status=${pins.status ?? '?'} — cannot determine resulting order`);
    return 2;
  }
  pins.items.forEach((it, i) => {
    console.log(`pin ${i + 1}: ${it.nameWithOwner.padEnd(32)} databaseId=${it.databaseId}`);
  });
  console.log(`hasNextPage=${pins.hasNextPage} (must be false for a complete list)`);
  if (pins.hasNextPage) {
    console.log('PARTIAL PIN LIST — cannot determine resulting order');
    return 2;
  }
  const pinPos = new Map(pins.items.map((it, i) => [it.databaseId, i + 1]));

  // ---- 3. curation order field -------------------------------------------
  console.log('\n--- 3. curation.sort_order (engine is SELECT-only here: this value CANNOT change) ---');
  const cur2 = await db.query(`
    SELECT c.slug, c.sort_order FROM curation c ORDER BY c.sort_order NULLS LAST, c.slug`);
  for (const r of cur2.rows) console.log(`  ${(r.slug ?? '(none)').padEnd(16)} sort_order=${r.sort_order ?? 'NULL'}`);

  // ---- 4. which rule wins, per project -----------------------------------
  console.log('\n--- 4. which rule WINS per project ---');
  const full = await db.query(`
    SELECT p.repo_id, p.repo_name, p.pinned_order, p.publish_state,
           c.slug, c.sort_order
    FROM projects p LEFT JOIN curation c ON c.repo_id = p.repo_id
    ORDER BY p.repo_id`);
  for (const r of full.rows) {
    const winner = r.sort_order != null ? `curation.sort_order=${r.sort_order} (WINS — sync cannot change it)`
      : r.pinned_order != null ? `pinned_order=${r.pinned_order} (GitHub pin order — sync REWRITES this)`
      : 'repo_id fallback';
    console.log(`  ${(r.slug ?? r.repo_name).padEnd(16)} ${winner}`);
  }

  // ---- 5. resulting order AFTER a sync ------------------------------------
  // sync sets pinned_order = GitHub pin position (reconcile.js upsert);
  // sort_order stays (read-only for the engine).
  console.log('\n--- 5. resulting order AFTER a sync (curated group first by sort_order, then uncurated by NEW pin position) ---');
  const after = full.rows.map((r) => {
    const repoId = Number(r.repo_id);
    const newPinned = pinPos.has(repoId) ? pinPos.get(repoId) : null;
    return {
      slug: r.slug ?? r.repo_name,
      sort_order: r.sort_order,
      newPinned,
      key: [r.sort_order == null ? 1 : 0, r.sort_order ?? newPinned ?? 999999999, repoId],
      state: r.publish_state,
    };
  }).sort((x, y) => (x.key[0] - y.key[0]) || (x.key[1] - y.key[1]) || (x.key[2] - y.key[2]));
  after.forEach((r, i) => {
    const via = r.sort_order != null ? `sort_order=${r.sort_order}` : `pin#${r.newPinned ?? 'none'}`;
    const grp = r.sort_order != null ? 'curated' : 'uncurated';
    console.log(`  ${i + 1}. ${r.slug.padEnd(16)} [${grp}] via ${via.padEnd(14)} state=${r.state}`);
  });

  const resultingSlugs = after.map((r) => r.slug);
  console.log(`\nexpected: ${EXPECTED.join(', ')}`);
  console.log(`resulting: ${resultingSlugs.join(', ')}`);
  const match = JSON.stringify(resultingSlugs) === JSON.stringify(EXPECTED);

  const unpinned = after.filter((r) => r.newPinned == null && r.sort_order == null);
  if (unpinned.length) {
    console.log(`WARNING: not pinned and no sort_order: ${unpinned.map((r) => r.slug).join(', ')}`);
  }

  if (match) {
    console.log('\nORDER MATCHES — safe to run the sync');
    return 0;
  }
  console.log('\nORDER DIFFERS — stopping without any write; ask the owner before syncing');
  return 3;
} finally {
  await db.end().catch(() => {});
}
}

process.exitCode = await main();
