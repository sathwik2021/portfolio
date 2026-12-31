// vocab.js — CONTROLLED VOCABULARY for deterministic technology extraction
// (step 6b). No model, no prose, no free text: a fixed name list, a fixed
// extension->language table, and mechanical matching rules. Everything in
// here is a proposal the owner reviews in the extracted-vs-curated table;
// editing a name or adding an entry is the intended tuning mechanism.
//
// Decisions recorded (step 6b; owner's vocabulary revision 2026-12-31 =>
// extractor_version '3', which re-keys every repo and deletes stale rows):
//   * extractor_version '3' — every matching rule change below bumps it,
//     which re-keys every repo (facts regenerate at the same head, stale
//     rows are deleted, the pointer moves only on a successful run);
//   * one name per thing (owner change 5): canonical names carry no provider
//     suffix — 'Gemini', not 'Gemini API'; 'Groq', not 'Groq API';
//   * import aliases (owner change 1): fitz/pymupdf = PyMuPDF,
//     google.generativeai/google.genai = Gemini, groq = Groq, ollama =
//     Ollama, mistralai = Mistral, pymysql/MySQLdb/mysql.connector/mysql =
//     MySQL — a mysql:// URL proves MySQL too (endpoint evidence below);
//   * provider API hostnames in CODE or CONFIG count as evidence (owner
//     change 2): ENDPOINT_EVIDENCE, matched only AFTER comment stripping
//     (never a comment) and only in selected files (docs/markdown are never
//     selected, README never counts);
//   * Ollama's local endpoint counts too (owner revision 3): localhost:11434
//     and 127.0.0.1:11434 in code/config = Ollama (still stripped-first,
//     never a comment);
//   * tests never count (owner change 3): folders tests/, test/, examples/,
//     test_*.py, *_test.py, *.test.*, *.spec.* files are never selected —
//     their imports cannot qualify;
//   * languages come first and are never cut by the cap (owner change 4):
//     selectFiles reserves one representative file per language BEFORE the
//     50-file cap is applied, and language facts sort first in every list;
//   * languages come ONLY from file extensions (owner-approved table);
//     ambiguous extensions (.m, .pl) are deliberately excluded, never guessed;
//   * an import/require hit qualifies a technology (source 'import');
//   * a manifest entry (package.json / requirements.txt / pyproject.toml)
//     qualifies ONLY vocabulary items with no import surface (CLI/build
//     tools) — "listed as a dependency is not proof of use";
//   * a known-name hit alone qualifies ONLY those same no-import-surface
//     items, ONLY inside code files, ONLY with comments/docstrings stripped
//     first, NEVER in markdown — so a planted technology in a README or in a
//     code comment cannot enter on its own;
//   * config files (Dockerfile, compose) qualify their item directly
//     (source 'config');
//   * comment/string stripping is a line-preserving approximation: comment
//     text is blanked to end-of-line / to the closing delimiter, newlines
//     are kept, so evidence line numbers stay exact. Known limitation:
//     '#' inside a single-quoted Python string, or '//' inside a JS string,
//     truncates that line early — it can only REMOVE matches, never add.

export const EXTRACTOR_VERSION = '3';

// ---- languages: extension -> canonical name (owner-approved table) --------
// Evidence for a language fact = the first selected file carrying the
// extension (file, line 1). source must be 'known_name_scan' (facts CHECK).
export const LANGUAGE_BY_EXT = Object.freeze({
  '.py': 'Python', '.pyi': 'Python',
  '.js': 'JavaScript', '.mjs': 'JavaScript', '.cjs': 'JavaScript',
  '.ts': 'TypeScript', '.tsx': 'TypeScript',
  '.rb': 'Ruby',
  '.go': 'Go',
  '.rs': 'Rust',
  '.java': 'Java',
  '.php': 'PHP',
  '.c': 'C', '.h': 'C',
  '.cpp': 'C++', '.cc': 'C++', '.hpp': 'C++', '.cxx': 'C++',
  '.cs': 'C#',
  '.swift': 'Swift',
  '.kt': 'Kotlin', '.kts': 'Kotlin',
  '.scala': 'Scala',
  '.sh': 'Bash', '.bash': 'Bash',
  '.dart': 'Dart',
  '.ex': 'Elixir', '.exs': 'Elixir',
  '.lua': 'Lua',
  '.r': 'R',
  '.vue': 'Vue',
  // deliberately excluded (ambiguous, no canonical mapping): .m, .pl
});

// The canonical language names (owner change 4: languages sort first and are
// never cut — used by extract.js and payload.js to order fact lists).
export const LANG_NAMES = new Set(Object.values(LANGUAGE_BY_EXT));

// ---- the vocabulary -------------------------------------------------------
// name      = the ONE canonical technology name (what the API may serve)
// imports   = module specifiers that prove use (exact match or prefix at a
//             dot boundary: 'flask', 'google.generativeai')
// aliases   = known-name scan targets for cliOnly items (word-boundary,
//             case-insensitive, comment-stripped code files only)
// cliOnly   = no import surface (CLI/build tool): manifest entries and
//             known-name hits qualify it; import hits also qualify if added
// configFiles = file basenames whose presence qualifies the item
export const VOCAB = Object.freeze([
  // -- import-surface items (qualified by a real import/require) ----------
  { name: 'Flask', imports: ['flask'], aliases: [], cliOnly: false, configFiles: [] },
  { name: 'FastAPI', imports: ['fastapi'], aliases: [], cliOnly: false, configFiles: [] },
  { name: 'Uvicorn', imports: ['uvicorn'], aliases: [], cliOnly: false, configFiles: [] },
  { name: 'SQLAlchemy', imports: ['sqlalchemy'], aliases: [], cliOnly: false, configFiles: [] },
  { name: 'NumPy', imports: ['numpy'], aliases: [], cliOnly: false, configFiles: [] },
  { name: 'OpenCV', imports: ['cv2'], aliases: [], cliOnly: false, configFiles: [] },
  { name: 'Pillow', imports: ['PIL'], aliases: [], cliOnly: false, configFiles: [] },
  { name: 'Ollama', imports: ['ollama'], aliases: [], cliOnly: false, configFiles: [] },
  { name: 'Groq', imports: ['groq'], aliases: [], cliOnly: false, configFiles: [] },
  { name: 'Gemini', imports: ['google.generativeai', 'google.genai'], aliases: [], cliOnly: false, configFiles: [] },
  { name: 'Mistral', imports: ['mistralai'], aliases: [], cliOnly: false, configFiles: [] },
  { name: 'Hugging Face', imports: ['transformers', 'huggingface_hub'], aliases: [], cliOnly: false, configFiles: [] },
  { name: 'Ultralytics', imports: ['ultralytics'], aliases: [], cliOnly: false, configFiles: [] },
  { name: 'MySQL', imports: ['pymysql', 'MySQLdb', 'mysql.connector', 'mysql'], aliases: [], cliOnly: false, configFiles: [] },
  { name: 'PyMuPDF', imports: ['fitz', 'pymupdf'], aliases: [], cliOnly: false, configFiles: [] },
  // -- no-import-surface items (CLI/build tools: manifest + known-name) ----
  { name: 'OpenRouter', imports: [], aliases: ['openrouter', 'openrouter.ai'], cliOnly: true, configFiles: [] },
  { name: 'YOLOv8', imports: [], aliases: ['yolov8', 'yolo'], cliOnly: true, configFiles: [] },
  { name: 'LoRA', imports: [], aliases: ['lora'], cliOnly: true, configFiles: [] },
  { name: 'Stable Diffusion 1.5', imports: [], aliases: ['stable diffusion', 'stable-diffusion', 'sd1.5'], cliOnly: true, configFiles: [] },
  { name: 'TensorRT-LLM', imports: [], aliases: ['tensorrt-llm', 'tensorrt llm', 'trtllm'], cliOnly: true, configFiles: [] },
  { name: 'Docker', imports: [], aliases: ['docker'], cliOnly: true,
    configFiles: ['Dockerfile', 'docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'] },
]);

// ---- provider endpoint evidence (owner change 2) ---------------------------
// A hostname or DB URL scheme that proves the SERVICE is called, found in
// selected CODE or CONFIG files AFTER comment stripping — never a comment,
// never a doc (markdown is never selected). Maps to the SAME canonical name
// as everything else (owner change 5: one name per thing, no ' API' suffix;
// every name below is checked against VOCAB by the test suite). source is
// 'config': the facts CHECK allows only dependency/import/config/
// known_name_scan, and an endpoint is configuration of the service call.
// Regexes are non-global (stateless .exec), case-insensitive.
export const ENDPOINT_EVIDENCE = Object.freeze([
  { re: /\bapi\.groq\.com\b/i, name: 'Groq' },
  { re: /\bgenerativelanguage\.googleapis\.com\b/i, name: 'Gemini' },
  { re: /\baistudio\.googleapis\.com\b/i, name: 'Gemini' },
  { re: /\bapi\.mistral\.ai\b/i, name: 'Mistral' },
  { re: /\bopenrouter\.ai\b/i, name: 'OpenRouter' },
  { re: /\bhuggingface\.co\b/i, name: 'Hugging Face' },
  { re: /\bmysql(?:\+[a-z0-9]+)?:\/\//i, name: 'MySQL' }, // mysql:// and mysql+pymysql://
  // Ollama's local inference endpoint (owner revision 3) — the port is the
  // discriminator: localhost/127.0.0.1 alone proves nothing.
  { re: /\blocalhost:11434\b/i, name: 'Ollama' },
  { re: /\b127\.0\.0\.1:11434\b/i, name: 'Ollama' },
]);

// ---- matching helpers -----------------------------------------------------

const extOf = (p) => {
  const i = p.lastIndexOf('.');
  return i < 0 ? '' : p.slice(i).toLowerCase();
};
export const fileExt = extOf;

export const baseName = (p) => p.split('/').pop() ?? p;

// Import/dependency specifier -> vocabulary entry, or null.
// Exact match, or specifier under the entry's module root at a dot boundary.
export function matchImport(spec) {
  const s = String(spec).toLowerCase();
  for (const e of VOCAB) {
    for (const imp of e.imports) {
      const m = imp.toLowerCase();
      if (s === m || s.startsWith(`${m}.`) || m.startsWith(`${s}.`)) return e;
    }
  }
  return null;
}

// Known-name scan: word-boundary, case-insensitive, whole alias present.
// Returns { entry, index } of the FIRST alias hit in `lowerText`.
export function matchKnownName(lowerText) {
  let best = null;
  for (const e of VOCAB) {
    if (!e.cliOnly) continue; // known-name alone qualifies ONLY cliOnly items
    const idx = knownNameHit(e, lowerText);
    if (idx !== null && (best === null || idx < best.index)) best = { entry: e, index: idx };
  }
  return best;
}

// First word-boundary hit of any alias of ONE entry in `text`, or null.
// Lookbehind/lookahead keep 'flora' from matching 'lora'.
export function knownNameHit(entry, text) {
  let best = null;
  for (const a of entry.aliases) {
    const re = new RegExp(`(?<![a-z0-9])${a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i');
    const m = re.exec(text);
    if (m && (best === null || m.index < best)) best = m.index;
  }
  return best;
}

// Manifest dependency name (version spec already stripped) -> cliOnly entry.
export function matchManifestDep(depName) {
  const s = String(depName).trim().toLowerCase();
  for (const e of VOCAB) {
    if (!e.cliOnly) continue;
    if (e.name.toLowerCase() === s || e.aliases.some((a) => a.toLowerCase() === s)) return e;
  }
  return null;
}

// Config-file presence -> entry.
export function matchConfigFile(basename) {
  const b = String(basename);
  for (const e of VOCAB) {
    if (e.configFiles.some((f) => f.toLowerCase() === b.toLowerCase())) return e;
  }
  return null;
}

// ---- comment / docstring stripping (line-preserving) ----------------------

function blank(matched) {
  // keep newlines so evidence line numbers stay exact
  return matched.replace(/[^\n]/g, ' ');
}

// Python: triple-quoted strings (docstrings incl.) first, then # comments.
function stripPython(text) {
  let out = text.replace(/(?:[rRbBuUfF]{0,2})?("""|''')[\s\S]*?\1/g, blank);
  out = out.replace(/#[^\n]*/g, blank);
  return out;
}

// C-family: /* ... */ blocks first, then // line comments.
// .vue additionally strips <!-- ... --> (template comments).
function stripCStyle(text) {
  let out = text.replace(/\/\*[\s\S]*?\*\//g, blank);
  out = out.replace(/\/\/[^\n]*/g, blank);
  return out;
}

function stripVue(text) {
  return stripCStyle(text).replace(/<!--[\s\S]*?-->/g, blank);
}

// Shell/YAML/R/Ruby and friends: # line comments.
function stripHash(text) {
  return text.replace(/#[^\n]*/g, blank);
}

// Strip comments/docstrings of a file before ANY text matching (imports,
// known names, endpoints). Only selected files reach this: code (LANGUAGE_BY_EXT)
// and config/manifests. json/config/manifests are parsed as data for
// dependencies; the hash/cstyle/xml/sql rules below exist so endpoint
// evidence (owner change 2) can never come from a comment in those files
// either ('.txt' only ever reaches here as requirements.txt — every other
// .txt is a document and is never selected).
export function stripComments(path, text) {
  const ext = extOf(path);
  if (ext === '.py' || ext === '.pyi') return stripPython(text);
  if (ext === '.vue') return stripVue(text);
  if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.java', '.c', '.h', '.cpp', '.cc',
    '.hpp', '.cxx', '.cs', '.go', '.rs', '.swift', '.kt', '.kts', '.scala',
    '.php', '.dart', '.ex', '.exs', '.gradle'].includes(ext)) return stripCStyle(text);
  if (['.sh', '.bash', '.yml', '.yaml', '.rb', '.r', '.toml', '.lua',
    '.ini', '.cfg', '.conf', '.txt'].includes(ext)) return stripHash(text);
  if (ext === '.xml') return stripVue(text); // <!-- ... --> plus block comments
  if (ext === '.sql') return stripCStyle(text).replace(/#[^\n]*/g, blank).replace(/--[^\n]*/g, blank);
  // extensionless config files (Dockerfile, Makefile, Procfile): '#' comments
  if (!ext && /^(dockerfile|makefile|procfile)/i.test(baseName(path))) return stripHash(text);
  return text; // unknown ext: no stripping rules — do not guess
}

// ---- import statement matching (on STRIPPED text) -------------------------

// -> [{ spec, index }] — index into the stripped text (== raw text offset).
export function findImports(path, stripped) {
  const ext = extOf(path);
  const out = [];
  if (ext === '.py' || ext === '.pyi') {
    const re = /(?:^[ \t]*(?:import|from)[ \t]+[A-Za-z_][\w.]*)/gm;
    let m;
    while ((m = re.exec(stripped)) !== null) {
      const seg = m[0].trim().split(/[\s]+/);
      // 'import a.b.c' -> a.b.c ; 'from a.b import x' -> a.b
      const spec = seg[1];
      if (spec) out.push({ spec, index: m.index + m[0].indexOf(seg[1]) });
    }
    return out;
  }
  // JS/TS family + others: from 'x', require('x'), import('x')
  const re = /(?:from\s*['"]([^'"]+)['"])|(?:require\s*\(\s*['"]([^'"]+)['"]\s*\))|(?:import\s*\(\s*['"]([^'"]+)['"]\s*\))/g;
  let m;
  while ((m = re.exec(stripped)) !== null) {
    const spec = m[1] ?? m[2] ?? m[3];
    if (spec) out.push({ spec, index: m.index });
  }
  return out;
}

// line number (1-based) of a character offset
export function lineAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text[i] === '\n') line += 1;
  return line;
}
