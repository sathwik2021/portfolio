// pin-order-probe.mjs — S8a (read-only): GitHub's REAL pin order via the
// corrected field names, joined with the database, to compute the resulting
// post-sync order and compare with the owner's expected list.
// Nothing is written anywhere; no token is printed.
import { createClient } from '../src/pg.js';

const EXPECTED = ['nexus', 'manga', 'codex', 'cctv', 'trtllm-ui'];

const FIXED_QUERY = `query($login: String!) {
  user(login: $login) {
    pinnedItems(first: 100, types: [REPOSITORY]) {
      nodes {
        ... on Repository {
          databaseId
          nameWithOwner
          name
          url
          homepageUrl
          description
          defaultBranchRef { name target { oid } }
          createdAt
          pushedAt
          repositoryTopics(first: 20) { nodes { topic { name } } }
        }
      }
      pageInfo { hasNextPage }
    }
  }
}`;

const token = process.env.GITHUB_TOKEN;
if (!token) {
  console.log('GITHUB_TOKEN missing');
  process.exitCode = 2;
} else {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'portfolio-engine',
      'X-GitHub-Api-Version': '2022-11-28',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query: FIXED_QUERY, variables: { login: 'sathwik2021' } }),
  });
  const body = await res.json();
  if (Array.isArray(body.errors) && body.errors.length) {
    console.log('STILL REJECTED:', JSON.stringify(body.errors.map((e) => e.message)));
    process.exitCode = 2;
  } else {
    const items = body?.data?.user?.pinnedItems;
    if (!items || !Array.isArray(items.nodes)) {
      console.log('bad shape:', JSON.stringify(body).slice(0, 300));
      process.exitCode = 2;
    } else {
      console.log('--- GitHub PIN ORDER (real API, corrected fields) ---');
      items.nodes.forEach((n, i) => console.log(`  pin ${i + 1}: ${n.nameWithOwner.padEnd(32)} databaseId=${n.databaseId}`));
      console.log(`  hasNextPage=${items.pageInfo?.hasNextPage} (must be false)`);
      const pinPos = new Map(items.nodes.map((n, i) => [n.databaseId, i + 1]));

      const db = createClient();
      await db.connect();
      try {
        const rows = (await db.query(`
          SELECT p.repo_id, p.repo_name, p.pinned_order, p.publish_state, p.is_private,
                 c.slug, c.sort_order
          FROM projects p LEFT JOIN curation c ON c.repo_id = p.repo_id
          ORDER BY p.repo_id`)).rows;

        console.log('\n--- curation order field vs GitHub pin position ---');
        console.log('  slug            sort_order  pin_pos(new)  pinned_order(now)  state');
        for (const r of rows) {
          console.log(`  ${(r.slug ?? r.repo_name).padEnd(16)} ${String(r.sort_order ?? 'NULL').padEnd(11)} ${
            String(pinPos.get(Number(r.repo_id)) ?? 'NOT PINNED').padEnd(12)} ${String(r.pinned_order ?? 'NULL').padEnd(18)} ${r.publish_state}`);
        }

        // resulting order after a sync: pinned_order := pin_pos (only for
        // pinned repos), sort_order untouched (engine cannot write curation)
        const after = rows.map((r) => {
          const pos = pinPos.get(Number(r.repo_id)) ?? null;
          return {
            slug: r.slug ?? r.repo_name,
            key: [r.sort_order == null ? 1 : 0, r.sort_order ?? pos ?? 999999999, Number(r.repo_id)],
            pos,
            sort: r.sort_order,
          };
        }).sort((x, y) => (x.key[0] - y.key[0]) || (x.key[1] - y.key[1]) || (x.key[2] - y.key[2]));

        console.log('\n--- resulting order AFTER a sync ---');
        after.forEach((r, i) => console.log(`  ${i + 1}. ${r.slug.padEnd(16)} via ${r.sort != null ? `curation.sort_order=${r.sort}` : `pin#${r.pos}`}`));

        const slugs = after.map((r) => r.slug);
        const match = JSON.stringify(slugs) === JSON.stringify(EXPECTED);
        const allPinned = rows.every((r) => pinPos.has(Number(r.repo_id)));
        const extraPins = items.nodes.filter((n) => !rows.some((r) => Number(r.repo_id) === n.databaseId));

        console.log(`\nexpected : ${EXPECTED.join(', ')}`);
        console.log(`resulting: ${slugs.join(', ')}`);
        console.log(`all 5 DB projects pinned: ${allPinned}`);
        console.log(`pins with no DB row (would be new/unpublishable): ${extraPins.length ? extraPins.map((n) => n.nameWithOwner).join(', ') : 'none'}`);
        console.log(`ORDER ${match ? 'MATCHES' : 'DIFFERS'} — ${match ? 'safe to sync' : 'STOP, ask owner'}`);
        process.exitCode = match && allPinned && !extraPins.length && !items.pageInfo?.hasNextPage ? 0 : 3;
      } finally {
        await db.end().catch(() => {});
      }
    }
  }
}
