// look-for-ollama.mjs — READ-ONLY: fetch the codex files that could plausibly
// mention Ollama and report whether the token occurs anywhere (owner change 7:
// "say where you looked", never invent a mapping). Repos text is DATA: fetched
// as text, never executed.
import { createGitHub } from '../src/github.js';
import { createClient } from '../src/pg.js';

// resolve the codex full name from the DB (repos text is DATA, read-only)
const db = createClient();
await db.connect();
const full = (await db.query(
  `SELECT full_name FROM projects WHERE repo_id = 1312728617`)).rows[0].full_name;
await db.end().catch(() => {});
console.log(`codex full_name=${full}`);

const gh = createGitHub({ token: process.env.GITHUB_TOKEN });
const FULL = full;
const paths = process.argv.slice(2);

let hits = 0;
for (const p of paths) {
  let text;
  try {
    const r = await gh.fileText(FULL, p, 'ec51ac1c2c10ed988c2bcec6ffaa4285832ea3d2');
    if (!r.ok) {
      console.log(`  ${p}: FETCH FAILED (${r.reason})`);
      continue;
    }
    text = r.text;
  } catch (err) {
    console.log(`  ${p}: FETCH FAILED (${String(err.message || err)})`);
    continue;
  }
  const lines = text.split(/\r?\n/);
  const found = [];
  lines.forEach((l, i) => {
    if (/\bollama\b/i.test(l)) found.push(`${p}:${i + 1} ${JSON.stringify(l.trim().slice(0, 100))}`);
  });
  hits += found.length;
  console.log(`  ${p}: ${lines.length} lines, ollama occurrences=${found.length}`);
  for (const f of found) console.log(`      ${f}`);
}
console.log(`TOTAL ollama occurrences across ${paths.length} files: ${hits}`);
