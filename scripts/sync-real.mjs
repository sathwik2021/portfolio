// sync-real.mjs — step 6a-2, S8: ONE real sync against the real Supabase and
// real GitHub, with the owner's expectations checked and printed.
//
// Safety rules:
//   * pre-checks the GitHub pin list (read-only) BEFORE any write: a failed
//     or partial fetch stops the script with no run and no lease taken
//   * the kill switch (settings.publish_enabled) and curation are never
//     written by this script; curation/settings are fingerprinted before and
//     after to prove it
//   * content fingerprint (projects + facts + jobs + usage, timestamps
//     excluded) before and after, so "second run changes no content" is a
//     measured claim
//   * lease must be RELEASED when the script ends (runSync releases it);
//     the final lease row is printed
//   * GITHUB_TOKEN and the DB URL are never printed
//
// Exit codes: 0 = run ok, expectations met
//             1 = run failed (sync not ok)
//             2 = STOP before running (pin fetch failed/partial — no write)
//             3 = STOP after running: something was UNPUBLISHED (no second run)
//
// Run: node --env-file=.env.local scripts/sync-real.mjs
import { createHash } from 'node:crypto';
import { createClient } from '../src/pg.js';
import { createGitHub } from '../src/github.js';
import { runSync } from '../src/sync-run.js';

const VOLATILE = new Set(['updated_at', 'last_seen_at', 'last_valid_payload_at']);
const TABLES = ['projects', 'curation', 'settings', 'facts', 'fact_evidence',
  'jobs', 'sync_runs', 'model_daily_usage'];

const strip = (rows) => JSON.stringify(rows.map((r) => Object.fromEntries(
  Object.entries(r).filter(([k]) => !VOLATILE.has(k)))));
const hash = (s) => createHash('sha256').update(s).digest('hex');

async function snapshot(db) {
  const out = {};
  for (const t of TABLES) {
    out[t] = (await db.query(`SELECT * FROM public.${t} ORDER BY 1`)).rows;
  }
  return out;
}

const db = createClient();
try {
  await db.connect();
} catch (err) {
  console.log(`CONNECT FAILED: ${String(err.message || err)}`);
  process.exit(1);
}

try {
  // best-effort session timeouts (transaction pooler may reset them between
  // transactions; recorded honestly rather than assumed)
  await db.query("SET statement_timeout = '30000ms'").catch(() => {});
  await db.query("SET lock_timeout = '10000ms'").catch(() => {});

  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    console.log('STOP: GITHUB_TOKEN missing — no run attempted');
    process.exitCode = 2;
  } else {
    const gh = createGitHub({ token });

    // ---- 0. read-only pre-check: pin list must be complete ---------------
    const pre = await gh.pinnedList();
    if (!pre.ok || pre.hasNextPage) {
      console.log(`STOP BEFORE ANY WRITE: pin fetch ${pre.ok ? 'PARTIAL' : 'FAILED'} — reason=${pre.reason} status=${pre.status ?? '?'} hasNextPage=${pre.hasNextPage ?? '?'}`);
      console.log('no lease taken, no sync run created, nothing written');
      process.exitCode = 2;
    } else {
      console.log(`pre-check: pin list complete — ${pre.items.length} pins, hasNextPage=false`);
      const preUnpub = (await db.query(
        `SELECT count(*)::int AS n FROM projects WHERE publish_state = 'unpublished'`)).rows[0].n;
      const before = await snapshot(db);
      const beforeHash = hash(strip(before.projects));
      console.log(`before: ${before.projects.length} projects (${preUnpub} unpublished), content hash ${beforeHash.slice(0, 16)}…`);

      // ---- the real run ---------------------------------------------------
      console.log('\n--- runSync (trigger=manual, real GitHub, real Supabase) ---');
      const res = await runSync({ db, github: gh, trigger: 'manual' });
      console.log(`ok=${res.ok} status=${res.status ?? res.reason ?? '?'} error=${res.error ?? 'null'}`);
      if (res.notes) {
        console.log(`notes: pin=${JSON.stringify(res.notes.pin)} privacy=${JSON.stringify(res.notes.privacy)}`);
        console.log(`       pin_state=${JSON.stringify(res.notes.pin_state)}`);
        console.log(`       content: stored=${JSON.stringify(res.notes.content?.stored ?? [])} invalid=${JSON.stringify(res.notes.content?.invalid ?? [])} frozen=${res.notes.content?.frozen}`);
        console.log(`       extraction=${JSON.stringify(res.notes.extraction ?? null)}`);
      }

      if (!res.ok) {
        console.log('\nRESULT: RUN FAILED — do not run again until diagnosed');
        process.exitCode = 1;
      } else {
        // ---- expected outcomes -------------------------------------------
        const after = await snapshot(db);
        console.log('\n--- sync_runs rows ---');
        for (const r of after.sync_runs) {
          console.log(`  ${r.run_id} trigger=${r.trigger} status=${r.status} started=${r.started_at} finished=${r.finished_at} seen=${r.repos_seen} published=${r.repos_published} error=${r.error ?? 'null'}`);
        }

        const states = (await db.query(`
          SELECT c.slug, p.repo_name, p.publish_state, p.pinned_order, c.sort_order
          FROM projects p LEFT JOIN curation c ON c.repo_id = p.repo_id
          ORDER BY (c.sort_order IS NULL)::int,
                   COALESCE(c.sort_order, p.pinned_order, 999999), p.repo_id`)).rows;
        console.log('\n--- project state + display order ---');
        states.forEach((s, i) => console.log(
          `  ${i + 1}. ${(s.slug ?? s.repo_name).padEnd(16)} state=${s.publish_state} pinned_order=${s.pinned_order} sort_order=${s.sort_order ?? 'NULL'}`));

        const pub = states.filter((s) => s.publish_state === 'published').length;
        const unpub = states.filter((s) => s.publish_state === 'unpublished').length;
        console.log(`\npublished=${pub} unpublished=${unpub} (before: ${states.length - preUnpub} published / ${preUnpub} unpublished)`);

        // curation + settings must be byte-identical (engine cannot write them)
        const curSame = strip(before.curation) === strip(after.curation);
        const setSame = strip(before.settings) === strip(after.settings);
        console.log(`curation unchanged: ${curSame}   settings unchanged: ${setSame}`);

        // content comparison (timestamps excluded)
        const contentChanged = TABLES.filter((t) => t !== 'sync_runs'
          && strip(before[t]) !== strip(after[t]));
        console.log(`content tables changed (timestamps excluded, sync_runs aside): ${contentChanged.length ? contentChanged.join(', ') : 'NONE'}`);

        // lease must be released
        const lease = (await db.query(
          `SELECT resource, token, acquired_at, expires_at, released_at, cooldown_until FROM leases WHERE resource = 'run'`)).rows[0];
        console.log(`\nlease: released_at=${lease?.released_at ?? '(no row)'} cooldown=${lease?.cooldown_until ?? 'null'}`);

        if (unpub > preUnpub) {
          console.log('\nRESULT: SOMETHING WAS UNPUBLISHED — STOP, do not run a second sync');
          process.exitCode = 3;
        } else if (!lease?.released_at) {
          console.log('\nRESULT: LEASE NOT RELEASED — STOP');
          process.exitCode = 1;
        } else {
          console.log('\nRESULT: RUN OK — expectations met (nothing unpublished, lease released)');
          process.exitCode = 0;
        }
      }
    }
  }
} catch (err) {
  console.log(`UNEXPECTED ERROR: ${err.code ?? ''} ${String(err.message || err)}`);
  process.exitCode = 1;
} finally {
  await db.end().catch(() => {});
}
