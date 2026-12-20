'use strict';

// The adapter for a v4 build. A v4 build is constructed and injected as a 3.3.x build is: the same release service shape, launcher,
// runtime child, fixture launchers and registry rollback journal, so this adapter wraps adapter-3.cjs and changes only what the cut
// changed (.nightshift/specs/store-v4-cut.md):
// - a Claude Code controller records no continuation outcome (commitment 11), so a handover carries none there;
// - the store, its evidence bodies and its write lease live in v4 files of their own (commitment 1).

const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const adapter3 = require('./adapter-3.cjs');

const STORE = '.nightshift/runs/store-v4.sqlite';
const WRITE_LEASE = '.nightshift/runs/write-ownership-v4.sqlite';

function create(build, work, options = {}) {
  const api = adapter3.create(build, work, { ...options, storeFolder: 'store-v4' });
  const withStore = action => {
    const db = new DatabaseSync(path.join(api.project, STORE));
    try { return action(db); } finally { db.close(); }
  };
  // A Codex controller still attempts and records its native goal; a Claude Code controller records nothing.
  api.continuationMechanism = () => (api.host === 'codex' ? { verified: true, kind: 'goal', evidence: 'Simulated native continuation' } : null);
  api.paths.writeLease = WRITE_LEASE;
  api.evidence = {
    ...api.evidence,
    rows: () => withStore(db => db.prepare('SELECT id, length(CAST(body AS BLOB)) AS size, substr(body, 1, 400) AS head FROM artifacts ORDER BY rowid').all().map(row => ({ ...row }))),
    intact(id) {
      const body = withStore(db => db.prepare('SELECT body FROM artifacts WHERE id=?').get(id)?.body);
      if (typeof body !== 'string' || createHash('sha256').update(body).digest('hex') !== id) return false;
      try { JSON.parse(body); } catch { return false; }

      return true;
    },
    lose: id => withStore(db => db.prepare('DELETE FROM artifacts WHERE id=?').run(id)),
    snapshotsOf: file => withStore(db => db.prepare('SELECT id FROM artifacts WHERE substr(body, 1, length(?)) = ? AND instr(body, ?) > 0 ORDER BY rowid').all('{"digest"', '{"digest"', `"path":"${file}"`).map(row => row.id)),
  };
  // The SQL trace matches evidence reads by the artifacts table, which keeps its name in a v4 store, so its reading needs no change.
  return api;
}

module.exports = { create };
