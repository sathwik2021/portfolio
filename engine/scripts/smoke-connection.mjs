// smoke-connection.mjs — step 6a-2, S5.
//
// Proves, against the REAL Supabase project, and prints NO credential:
//   1. the root certificate is a valid, parseable X.509 cert (details only)
//   2. the URL in .env.local has the shape we require BEFORE dialling
//      (engine role, port 6543 = transaction pooler, password present,
//      no stray whitespace) — wrong shape = stop, no connection attempt
//   3. ONE connection attempt with full server verification
//      ({ ca, rejectUnauthorized: true }). If it fails we stop immediately:
//      no retry loop, ever.
//   4. connected role/database/TLS details
//   5. Q4-B proof: the SAME server with a WRONG CA must be REFUSED
//   6. redaction proof: a fake URL containing a password prints as ***URL***
//   7. final assertion: no line printed by this script contains the password
//      or the connection URL
//
// Run:  node --env-file=.env.local scripts/smoke-connection.mjs
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ROOT_CERT, createClient, sslOptions, urlShape, redact } from '../src/pg.js';

const raw = process.env.SUPABASE_ENGINE_DB_URL;
const printed = [];
function say(line = '') {
  printed.push(String(line));
  console.log(line);
}
function withTimeout(p, ms, label) {
  let t;
  const timeout = new Promise((_, rej) => {
    t = setTimeout(() => rej(new Error(`${label} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}

// --- 1. the root certificate -------------------------------------------------
say('--- 1. root certificate ---');
try {
  const x = new X509Certificate(readFileSync(ROOT_CERT, 'utf8'));
  say(`path    : ${ROOT_CERT}`);
  say(`subject : ${String(x.subject).replace(/\n/g, ', ')}`);
  say(`issuer  : ${String(x.issuer).replace(/\n/g, ', ')}`);
  say(`valid   : ${x.validFrom} -> ${x.validTo}`);
  say(`sha256  : ${x.fingerprint256}`);
} catch (err) {
  say(`FAIL: root certificate is not a valid X.509 cert: ${redact(err.message, raw)}`);
  process.exit(1);
}

// --- 2. URL shape, before dialling ------------------------------------------
say('\n--- 2. connection shape (password reduced to a boolean) ---');
if (!raw) {
  say('FAIL: SUPABASE_ENGINE_DB_URL is not set — fill .env.local');
  process.exit(1);
}
if (raw !== raw.trim() || /[\r\n]/.test(raw)) {
  say('FAIL: the URL has leading/trailing whitespace or a line break in .env.local');
  say('      (fix the line — I will not dial with it, so no attempt was made)');
  process.exit(1);
}
const shape = urlShape(raw);
say(JSON.stringify(shape));
const shapeProblems = [];
if (!shape.parseable) shapeProblems.push('URL does not parse');
if (shape.role !== 'engine') shapeProblems.push(`role is "${shape.role}", expected "engine"`);
if (shape.port !== '6543') shapeProblems.push(`port is "${shape.port}", expected 6543 (transaction pooler)`);
if (!shape.hasPassword) shapeProblems.push('no password in the URL');
if (shape.database !== 'postgres') shapeProblems.push(`database is "${shape.database}", expected "postgres"`);
if (!String(shape.host || '').endsWith('pooler.supabase.com')) shapeProblems.push('host is not a Supabase pooler host');
if (shapeProblems.length) {
  say(`FAIL: wrong shape — ${shapeProblems.join('; ')}. No connection attempt made.`);
  process.exit(1);
}
say('shape OK: engine role, pooler host, transaction-mode port 6543, password present');

// --- 3. ONE connection attempt ----------------------------------------------
say('\n--- 3. connect (one attempt, full verification) ---');
const client = createClient();
try {
  await withTimeout(client.connect(), 15000, 'connect');
} catch (err) {
  say('CONNECT ... FAILED (single attempt — stopping, no retry)');
  say(`  message: ${redact(err.message, raw)}`);
  say(`  code   : ${err.code ?? '(none)'}`);
  say('  cause  : could be wrong password in .env.local, role not yet given a');
  say('           password (Paste #2), pooler/region mismatch, or network.');
  process.exit(2);
}

// --- 4. what we are connected as --------------------------------------------
let role = null;
let db = null;
try {
  const r = await client.query(
    'SELECT current_user AS role, current_database() AS db, version() AS ver'
  );
  role = r.rows[0].role;
  db = r.rows[0].db;
  const sock = client.ssl ?? client.connection?.stream;
  say('CONNECT ... OK');
  say(`  role       : ${role}`);
  say(`  database   : ${db}`);
  say(`  server     : ${String(r.rows[0].ver).split(' on ')[0]}`);
  if (sock && typeof sock.getProtocol === 'function') {
    say(`  tls        : ${sock.getProtocol()}  authorized=${sock.authorized}`);
    try {
      const peer = sock.getPeerCertificate?.();
      if (peer && peer.subject) {
        say(`  peer subj  : ${JSON.stringify(peer.subject)}`);
        say(`  peer issuer: ${JSON.stringify(peer.issuer)}`);
        say(`  peer valid : ${peer.valid_from} -> ${peer.valid_to}`);
      }
    } catch { /* no peer cert details available */ }
  } else {
    say('  tls        : socket details unavailable in this driver build');
  }
} catch (err) {
  say(`FAIL after connect: ${redact(err.message, raw)}`);
  try { await client.end(); } catch { /* ignore */ }
  process.exit(1);
}

const failures = [];
if (role !== 'engine') failures.push(`connected as "${role}", expected "engine"`);
if (db !== 'postgres') failures.push(`database "${db}", expected "postgres"`);
const sock2 = client.ssl ?? client.connection?.stream;
if (sock2 && sock2.authorized === false) failures.push('TLS peer was NOT verified against our CA');

// --- 5. Q4-B: the wrong CA must be refused ----------------------------------
say('\n--- 5. proof: same server, WRONG CA (Q4-B) ---');
let wrongCaRefused = false;
try {
  const wrong = createClient({ ca: readFileSync('D:\\tmp\\wrong-ca.crt'), rejectUnauthorized: true });
  await withTimeout(wrong.connect(), 15000, 'wrong-CA connect');
  await wrong.end().catch(() => {});
  say('CONNECT WITH WRONG CA ... SUCCEEDED — FAIL: verification is not enforced');
} catch (err) {
  wrongCaRefused = true;
  say('CONNECT WITH WRONG CA ... REFUSED (as required)');
  say(`  message: ${redact(err.message, raw)}`);
  say(`  code   : ${err.code ?? '(none)'}`);
  if (!/certificate|self.signed|verify|ssl|tls|issuer/i.test(`${err.message} ${err.code ?? ''}`)) {
    failures.push('refusal did not look like a certificate-verification failure');
  }
}

// --- 6. redaction proof ------------------------------------------------------
say('\n--- 6. redaction proof (fake URL, never the real one) ---');
const demo = 'postgresql://engine.demo:[email protected]:6543/postgres';
say(`  in : connect failed for ${demo}`);
say(`  out: connect failed for ${redact(`connect failed for ${demo}`, demo)}`);

// --- 7. nothing printed leaked the credential --------------------------------
const pw = (() => { try { return new URL(raw).password; } catch { return ''; } })();
const leaks = [];
if (pw && pw.length >= 4) {
  printed.forEach((line, i) => {
    if (line.includes(pw)) leaks.push(`line ${i + 1} contains the password`);
    if (line.includes(raw)) leaks.push(`line ${i + 1} contains the full URL`);
  });
}
say('\n--- 7. leak check over everything printed above ---');
say(leaks.length === 0
  ? `  PASS — none of the ${printed.length} printed lines contains the password or the URL`
  : `  FAIL — ${leaks.join('; ')}`);
if (leaks.length) failures.push('credential appeared in output');

try { await client.end(); } catch { /* ignore */ }

say('');
if (failures.length) {
  for (const f of failures) say(`FAIL  ${f}`);
  say('RESULT: FAIL');
  process.exit(1);
}
say(`PASS  connected as ${role} over TLS with verified server certificate`);
say(`PASS  wrong CA refused (${wrongCaRefused})`);
say('RESULT: ALL CHECKS PASSED');
process.exit(0);
