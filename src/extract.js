// extract.js — deterministic technology extraction (step 6b).
//
// Pipeline per repo (all mechanical, no model, no prose, no code executed):
//   1. git tree at the pinned HEAD (one read-only GitHub API call);
//   2. SELECT files deterministically: path-segment exclusions first
//      (vendored, docs, tests/test/examples + test_*.py + *_test.py +
//      *.test.* + *.spec.* [owner change 3 / revision 3],
//      secrets, markdown, lockfiles, binaries), then bounds (<= 50 files,
//      <= 200 KB/file, <= 3 MB total); one representative file per language
//      is reserved BEFORE the file cap [owner change 4: languages are never
//      cut], then the cut is FIXED — manifests first (package.json ->
//      requirements.txt -> pyproject.toml -> setup.py -> Dockerfile/compose),
//      then shallowest path, then lexicographic path — so the same tree
//      always yields the same file set and the same stack (no flapping);
//   3. fetch each selected file as raw DATA via the contents API (never
//      executed, never rendered; README/markdown is never even fetched);
//   4. extract: languages from extensions (vocab.js), imports from
//      comment/docstring-stripped code, provider hostnames / mysql:// URLs
//      from stripped code AND config [owner change 2], manifest entries and
//      known-name hits only for no-import-surface (CLI) items, config-file
//      presence; every fact carries file:line evidence rows, languages sort
//      first in every list;
//   5. budget: NO new repo is started after BOUNDS.budgetMs (180 s) of wall
//      clock — remaining repos are 'pending' and are picked up by a later
//      run (the key gate makes that free); every GitHub request carries a
//      timeout (github.js), and a repo that hits a timeout OR the budget
//      MID-REPO counts as a FAILED extraction: the pointer does not move and
//      the previous stack keeps serving. Partial results are never written.
//
// Writes happen only in writeFacts(), called INSIDE the run transaction
// (lease-guarded, same transaction as reconcile + publish).
import {
  EXTRACTOR_VERSION, LANGUAGE_BY_EXT, VOCAB, LANG_NAMES, ENDPOINT_EVIDENCE,
  fileExt, baseName, stripComments, findImports, lineAt,
  matchImport, matchManifestDep, matchConfigFile, knownNameHit,
} from './vocab.js';

export const BOUNDS = Object.freeze({
  maxFiles: 50,
  maxFileBytes: 200 * 1024,          // 200 KB per file
  maxTotalBytes: 3 * 1024 * 1024,    // 3 MB per repo per run
  budgetMs: 180_000,                 // start no new repo after 180 s
  requestTimeoutMs: 20_000,          // timeout on EVERY GitHub request
  maxEvidencePerFact: 5,
});

const SOURCE_RANK = Object.freeze({ import: 0, dependency: 1, config: 2, known_name_scan: 3 });
const rank = (s) => SOURCE_RANK[s] ?? 99;

// ---- path classification (selection happens on the TREE, before any fetch) --

const VENDORED_DIRS = new Set(['node_modules', 'venv', '.venv', 'vendor', 'third_party']);
const DOC_DIRS = new Set(['docs', 'doc', 'documentation']);
const TEST_DIRS = new Set(['tests', 'test', 'examples']); // owner change 3
const LOCKFILES = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml',
  'bun.lockb', 'cargo.lock', 'poetry.lock', 'pipfile.lock', 'uv.lock',
  'composer.lock', 'go.sum', 'gemfile.lock', 'packages.lock.json', 'flake.lock',
]);
const DOC_FILES = /^(readme|license|copying|changelog|contributing|authors|notice|security)(\.|$)/i;
const SECRET_FILES = /^(\.env|secrets?\.|credentials?\.|id_rsa)/i;
const SECRET_EXT = /\.(pem|key|p12|pfx|crt|cer)$/i;
const MEDIA_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico', '.webp', '.avif', '.bmp', '.tif', '.tiff',
  '.mp4', '.mov', '.avi', '.webm', '.mp3', '.wav', '.ogg', '.flac',
  '.pdf', '.zip', '.tar', '.gz', '.tgz', '.7z', '.rar', '.jar', '.war', '.class',
  '.exe', '.dll', '.so', '.dylib', '.o', '.a', '.bin', '.dat',
  '.otf', '.ttf', '.woff', '.woff2', '.eot', '.ttc',
  '.db', '.sqlite', '.sqlite3', '.parquet', '.pkl', '.npy', '.npz', '.pt', '.onnx', '.wasm',
]);
const NON_CODE_EXT = new Set(['.md', '.mdx', '.rst', '.adoc', '.txt', '.csv', '.tsv']);
const CONFIG_EXT = new Set(['.json', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf', '.xml', '.sql', '.gradle']);
const CONFIG_FILE = /^(dockerfile|makefile|procfile)(\.|$)/i;

// -> { skip: reason } | { candidate: true, priority, depth }
export function classifyPath(path, size) {
  const segs = path.split('/');
  const file = segs[segs.length - 1];
  const dirs = segs.slice(0, -1);
  const lower = file.toLowerCase();

  for (const d of dirs) {
    const dl = d.toLowerCase();
    if (VENDORED_DIRS.has(dl)) return { skip: 'vendored' };
    if (DOC_DIRS.has(dl)) return { skip: 'docs' };
    if (TEST_DIRS.has(dl)) return { skip: 'test' }; // owner change 3
    if (dl === '.git') return { skip: 'vendored' };
  }
  if (SECRET_FILES.test(lower) || SECRET_EXT.test(lower)) return { skip: 'secret' };
  if (DOC_FILES.test(lower)) return { skip: 'doc_file' };
  if (LOCKFILES.has(lower)) return { skip: 'lockfile' };
  if (/^test_.*\.py$/i.test(file)) return { skip: 'test' }; // owner change 3
  if (/_test\.py$/i.test(file)) return { skip: 'test' }; // owner rev 3: *_test.py
  if (/\.(test|spec)\./i.test(file)) return { skip: 'test' }; // owner rev 3: *.test.*, *.spec.*

  const ext = fileExt(file);
  if (lower === 'requirements.txt') { /* manifest: always a candidate */ }
  else if (MEDIA_EXT.has(ext)) return { skip: 'media' };
  else if (NON_CODE_EXT.has(ext)) return { skip: 'document' };
  else if (!LANGUAGE_BY_EXT[ext] && !CONFIG_EXT.has(ext) && !CONFIG_FILE.test(lower)) {
    return { skip: 'unknown' }; // bounded surface: only code/config is ever fetched
  }
  if (size > BOUNDS.maxFileBytes) return { skip: 'oversize' };

  return { candidate: true, priority: selectionPriority(lower), depth: segs.length };
}

function selectionPriority(lowerName) {
  if (lowerName === 'package.json') return 0;
  if (lowerName === 'requirements.txt') return 1;
  if (lowerName === 'pyproject.toml') return 2;
  if (lowerName === 'setup.py') return 3;
  if (/^(dockerfile|docker-compose|compose\.)/.test(lowerName)) return 4;
  return 9;
}

// Deterministic selection from tree entries. Never flaps: same tree => same set.
export function selectFiles(entries) {
  const skipped = {};
  const bump = (why) => { skipped[why] = (skipped[why] ?? 0) + 1; };
  const cands = [];
  for (const e of entries) {
    if (!e || e.type !== 'blob') continue;
    const c = classifyPath(e.path, e.size ?? 0);
    if (c.skip) { bump(c.skip); continue; }
    cands.push({ path: e.path, size: e.size ?? 0, priority: c.priority, depth: c.depth });
  }
  cands.sort((a, b) => (
    a.priority - b.priority
    || a.depth - b.depth
    || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  ));

  // Tier A (owner change 4): one representative per language, chosen as the
  // FIRST candidate carrying that extension in the deterministic order.
  // Reserved BEFORE the file cap, so a language is never cut by the cap;
  // the byte bounds still apply (a language whose files are all over the
  // safety bound is lost to that bound, never to the count cap).
  const selected = [];
  const isRep = new Set();
  const langSeen = new Set();
  let bytes = 0;
  let cutByFileCount = false;
  let cutByBytes = false;

  for (let i = 0; i < cands.length; i += 1) {
    const c = cands[i];
    const lang = LANGUAGE_BY_EXT[fileExt(c.path)];
    if (!lang || langSeen.has(lang)) continue;
    if (bytes + c.size > BOUNDS.maxTotalBytes) continue; // a smaller file of this language may fit later
    langSeen.add(lang);
    isRep.add(i);
    selected.push(c);
    bytes += c.size;
  }

  // Tier B: everything else, same deterministic order, up to the file cap.
  for (let i = 0; i < cands.length; i += 1) {
    if (isRep.has(i)) continue;
    if (selected.length >= BOUNDS.maxFiles) { cutByFileCount = true; break; }
    const c = cands[i];
    if (bytes + c.size > BOUNDS.maxTotalBytes) { cutByBytes = true; break; }
    selected.push(c);
    bytes += c.size;
  }
  return {
    selected,
    skipped,
    cutByFileCount,
    cutByBytes,
    candidateCount: cands.length,
  };
}

// ---- extraction (pure: selected files in -> facts out) --------------------

const rawLine = (text, line) => {
  const l = text.split('\n')[line - 1] ?? '';
  const t = l.trim();
  return t ? t.slice(0, 160) : null;
};

function addFact(map, name, source, ev) {
  let f = map.get(name);
  if (!f) { f = { value: name, source, evidence: [] }; map.set(name, f); }
  if (rank(source) < rank(f.source)) f.source = source;
  if (!f.evidence.some((e) => e.file === ev.file && e.line === ev.line)) f.evidence.push(ev);
}

// files: [{ path, text }] in SELECTION order. Returns sorted, deduped facts.
export function extractFromFiles(files) {
  const map = new Map();

  // 1) languages: extension presence; evidence = first selected file, line 1.
  const langsSeen = new Set();
  for (const f of files) {
    const lang = LANGUAGE_BY_EXT[fileExt(f.path)];
    if (!lang || langsSeen.has(lang)) continue;
    langsSeen.add(lang);
    addFact(map, lang, 'known_name_scan', {
      file: f.path, line: 1, snippet: rawLine(f.text, 1),
    });
  }

  for (const f of files) {
    const ext = fileExt(f.path);
    const isCode = !!LANGUAGE_BY_EXT[ext];
    // ONE comment-stripped view per file (line-preserving): used by the
    // import/known-name scans AND by endpoint evidence (owner change 2),
    // so a hostname in a comment never counts. Every selected file is
    // code or config — classifyPath guarantees it.
    const stripped = stripComments(f.path, f.text);

    // 2) imports, from comment/docstring-stripped code only.
    if (isCode) {
      for (const { spec, index } of findImports(f.path, stripped)) {
        const entry = matchImport(spec);
        if (!entry) continue;
        const line = lineAt(stripped, index);
        addFact(map, entry.name, 'import', { file: f.path, line, snippet: rawLine(f.text, line) });
      }

      // 3) known-name scan: cliOnly items only, stripped text, code only.
      for (const e of VOCAB) {
        if (!e.cliOnly) continue;
        const idx = knownNameHit(e, stripped);
        if (idx === null) continue;
        const line = lineAt(stripped, idx);
        addFact(map, e.name, 'known_name_scan', { file: f.path, line, snippet: rawLine(f.text, line) });
      }
    }

    // 2b) provider endpoints in code OR config (owner change 2): matched on
    // the STRIPPED text, so comments never qualify; docs are never selected.
    for (const { re, name } of ENDPOINT_EVIDENCE) {
      const m = re.exec(stripped);
      if (m) {
        const line = lineAt(stripped, m.index);
        addFact(map, name, 'config', { file: f.path, line, snippet: rawLine(f.text, line) });
      }
    }

    // 4) config-file presence (Dockerfile, compose).
    const cfg = matchConfigFile(baseName(f.path));
    if (cfg) addFact(map, cfg.name, 'config', { file: f.path, line: 1, snippet: rawLine(f.text, 1) });
  }

  // 5) manifest dependencies — cliOnly items only ("listed is not proof").
  for (const f of files) addManifestFacts(map, f);

  const facts = [...map.values()];
  for (const f of facts) f.evidence = f.evidence.slice(0, BOUNDS.maxEvidencePerFact);
  // owner change 4: languages FIRST in every list, then source rank, then A-Z.
  facts.sort((a, b) => (
    (LANG_NAMES.has(b.value) ? 1 : 0) - (LANG_NAMES.has(a.value) ? 1 : 0)
    || rank(a.source) - rank(b.source)
    || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0)
  ));
  return facts;
}

function depNameFromLine(line) {
  const s = line.replace(/#.*$/, '').trim();
  if (!s || s.startsWith('-') || s.startsWith('[')) return null;
  const name = s.split(/[[\s<>=!~;,]/)[0].trim();
  return name || null;
}

function addManifestFacts(map, f) {
  const name = baseName(f.path).toLowerCase();
  const lineOf = (needle, from = 0) => {
    const i = f.text.indexOf(needle, from);
    return i < 0 ? 1 : lineAt(f.text, i);
  };

  if (name === 'package.json') {
    let json = null;
    try { json = JSON.parse(f.text); } catch { json = null; } // bad JSON = no facts, recorded by absence
    if (json && typeof json === 'object') {
      for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
        const deps = json[section];
        if (!deps || typeof deps !== 'object') continue;
        for (const key of Object.keys(deps)) {
          const entry = matchManifestDep(key);
          if (entry) addFact(map, entry.name, 'dependency', {
            file: f.path, line: lineOf(`"${key}"`), snippet: rawLine(f.text, lineOf(`"${key}"`)),
          });
        }
      }
    }
    return;
  }

  if (name === 'requirements.txt') {
    const lines = f.text.split('\n');
    lines.forEach((l, i) => {
      const dep = depNameFromLine(l);
      if (!dep) return;
      const entry = matchManifestDep(dep);
      if (entry) addFact(map, entry.name, 'dependency', {
        file: f.path, line: i + 1, snippet: rawLine(f.text, i + 1),
      });
    });
    return;
  }

  if (name === 'pyproject.toml') {
    // shape 1: PEP 621  dependencies = [ "flask>=3", ... ]
    const arrRe = /dependencies\s*=\s*\[([\s\S]*?)\]/g;
    let m;
    while ((m = arrRe.exec(f.text)) !== null) {
      const blockStart = m.index;
      const strRe = /["']([^"']+)["']/g;
      let s;
      while ((s = strRe.exec(m[1])) !== null) {
        const dep = depNameFromLine(s[1]);
        if (!dep) continue;
        const entry = matchManifestDep(dep);
        if (entry) {
          const idx = blockStart + s.index;
          const line = lineAt(f.text, idx);
          addFact(map, entry.name, 'dependency', { file: f.path, line, snippet: rawLine(f.text, line) });
        }
      }
    }
    // shape 2: Poetry  [tool.poetry.dependencies]  flask = "^3"
    const lines = f.text.split('\n');
    let inSection = false;
    lines.forEach((l, i) => {
      const hdr = l.trim();
      if (hdr.startsWith('[')) { inSection = /dependencies\]$/.test(hdr); return; }
      if (!inSection) return;
      const kv = hdr.match(/^([A-Za-z0-9._-]+)\s*=/);
      if (!kv || kv[1].toLowerCase() === 'python') return;
      const entry = matchManifestDep(kv[1]);
      if (entry) addFact(map, entry.name, 'dependency', { file: f.path, line: i + 1, snippet: rawLine(f.text, i + 1) });
    });
  }
}

// ---- one repo's extraction (network I/O) ----------------------------------

async function extractOne(github, item, { started, budgetMs, now }) {
  const repoId = item.databaseId;
  const fullName = item.nameWithOwner;
  const ref = item.headSha;
  const t0 = now();

  const tree = await github.gitTree(fullName, ref);
  if (!tree.ok) return { ok: false, repoId, reason: `tree_${tree.reason}` };

  const sel = selectFiles(tree.entries);
  const files = [];
  let bytes = 0;
  for (const s of sel.selected) {
    if (now() - started >= budgetMs) {
      // budget hit MID-REPO: failed extraction, previous stack keeps serving
      return { ok: false, repoId, reason: 'budget_mid_repo' };
    }
    const c = await github.fileText(fullName, s.path, ref);
    if (!c.ok) return { ok: false, repoId, reason: `file_${c.reason}`, path: s.path };
    files.push({ path: s.path, text: c.text });
    bytes += Buffer.byteLength(c.text, 'utf8');
  }

  const facts = extractFromFiles(files);
  return {
    ok: true,
    repoId,
    headSha: ref,
    facts,
    filesRead: files.length,
    read: files.map((f) => f.path), // owner change 7: "where you looked"
    bytes,
    treeTruncated: !!tree.truncated,
    selTruncated: !!(sel.cutByFileCount || sel.cutByBytes),
    skipped: sel.skipped,
    ms: now() - t0,
  };
}

// I/O phase: which repos need extraction this run (key gate), then extract
// in pin-list order under the time budget. NEVER writes — writeFacts does,
// inside the run transaction.
export async function runExtraction({ db, github, pins, budgetMs = BOUNDS.budgetMs, now = () => Date.now() }) {
  const started = now();
  const out = {
    budgetMs, durationMs: 0,
    upToDate: [], written: [], failed: [], pending: [], skipped: [],
  };

  const ptr = (await db.query(
    `SELECT repo_id, facts_head_sha, facts_extractor_version FROM projects`)).rows;
  const byId = new Map(ptr.map((r) => [Number(r.repo_id), r]));

  const todo = [];
  for (const it of pins) {
    const row = byId.get(it.databaseId);
    if (!it.headSha) { out.skipped.push({ repo_id: it.databaseId, why: 'no_head_sha' }); continue; }
    if (row && row.facts_head_sha === it.headSha
        && row.facts_extractor_version === EXTRACTOR_VERSION) {
      out.upToDate.push(it.databaseId);
    } else {
      todo.push(it);
    }
  }

  for (let i = 0; i < todo.length; i += 1) {
    if (now() - started >= budgetMs) {
      // start no new repo after the budget: the rest wait for a later run
      out.pending.push(...todo.slice(i).map((t) => t.databaseId));
      break;
    }
    const r = await extractOne(github, todo[i], { started, budgetMs, now });
    if (r.ok) out.written.push(r);
    else out.failed.push({ repo_id: r.repoId, reason: r.reason, path: r.path ?? null });
  }

  out.durationMs = now() - started;
  return out;
}

// ---- the ONLY write path (inside the run transaction) ---------------------

// Successful extraction => old facts (and cascaded evidence) replaced, pointer
// moved — even with zero facts. Failed/pending extraction => nothing here.
export async function writeFacts(db, extraction) {
  const written = [];
  const skipped = [...extraction.skipped];

  for (const r of extraction.written) {
    const exists = (await db.query(
      `SELECT 1 FROM projects WHERE repo_id = $1`, [r.repoId])).rows[0];
    if (!exists) { skipped.push({ repo_id: r.repoId, why: 'no_project_row' }); continue; }

    await db.query(`DELETE FROM facts WHERE repo_id = $1`, [r.repoId]);
    for (const f of r.facts) {
      const id = (await db.query(
        `INSERT INTO facts (repo_id, kind, value, source, head_sha, extractor_version)
         VALUES ($1, 'technology', $2, $3, $4, $5) RETURNING id`,
        [r.repoId, f.value, f.source, r.headSha, EXTRACTOR_VERSION])).rows[0].id;
      for (const e of f.evidence) {
        await db.query(
          `INSERT INTO fact_evidence (fact_id, file, line, snippet) VALUES ($1, $2, $3, $4)`,
          [id, e.file, e.line, e.snippet]);
      }
    }
    await db.query(
      `UPDATE projects SET facts_head_sha = $2, facts_extractor_version = $3 WHERE repo_id = $1`,
      [r.repoId, r.headSha, EXTRACTOR_VERSION]);

    written.push({
      repo_id: r.repoId, head_sha: r.headSha, facts: r.facts.length,
      files: r.filesRead, read: r.read ?? [], bytes: r.bytes, ms: r.ms,
      tree_truncated: r.treeTruncated, sel_truncated: r.selTruncated,
      skipped: r.skipped,
    });
  }

  return {
    extractor_version: EXTRACTOR_VERSION,
    budget_ms: extraction.budgetMs,
    duration_ms: extraction.durationMs,
    up_to_date: extraction.upToDate.length,
    written,
    failed: extraction.failed,
    pending: extraction.pending,
    skipped,
  };
}
