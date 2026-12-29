// publish.js — the ONLY writer of last_valid_payload, and it writes only
// after the assembled project validates against the contract.
//
// Invalid new assembly => stored copy untouched (last good version keeps
// serving). Valid => stored + timestamped. Called inside runSync's transaction
// (which has already locked and guarded the lease), never on the read path.
import { fetchAssemblyRows, factsForRepo, buildProject, validateProject } from './payload.js';

export async function publishProjectPayloads(db) {
  const rows = await fetchAssemblyRows(db);
  const stored = [];
  const invalid = [];
  for (const r of rows) {
    try {
      const facts = await factsForRepo(db, r);
      const payload = buildProject(r, facts);
      if (validateProject(payload)) {
        await db.query(
          `UPDATE projects
           SET last_valid_payload = $2::jsonb, last_valid_payload_at = now(), updated_at = now()
           WHERE repo_id = $1`,
          [r.repo_id, JSON.stringify(payload)]);
        stored.push({ repo_id: r.repo_id, id: payload.id });
      } else {
        invalid.push({
          repo_id: r.repo_id,
          errors: validateProject.errors.map((e) => `${e.instancePath} ${e.message}`),
        });
      }
    } catch (err) {
      // assembly blew up on corrupt source data => report, never overwrite
      invalid.push({ repo_id: r.repo_id, errors: [String((err && err.message) || err)] });
    }
  }
  return { stored, invalid };
}
