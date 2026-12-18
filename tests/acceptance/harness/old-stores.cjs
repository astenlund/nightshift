'use strict';

// Fixture builders that write run stores as 3.3.x left them, through SQLite directly, because they stand in for what an older release
// wrote: version 1 (runs, active and full history), version 2 (adds the artifacts table) and version 3 (compact history rows), in
// .nightshift/runs or in the .claude/runs folder of the earlier layout. They use no module of either build. Each record takes a shape
// that a 3.3.x writer leaves for a record that predates the release's accounting: running or stopped work, or a completed delivery
// whose closing record holds its retrospective, report, report delivery and triage.
//
// Retired and closed records are not written here. Their certificates, approvals, support tables and accounting come from 3.3.58's
// own administrative retirement and close, which the scenario writeFinished3x in scenarios/old-store.cjs runs through the baseline
// build's public operations, so that those records are exactly what 3.3.58 leaves.

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const sha256 = text => createHash('sha256').update(text).digest('hex');
const KINDS = ['running', 'stopped', 'complete'];

// The states of one record, oldest first, as its history keeps them; the last one is its current state.
function recordStates(project, kind, objective) {
  if (!KINDS.includes(kind)) throw new Error(`Unknown old record kind ${kind}; choose one of ${KINDS.join(', ')}`);
  const id = randomUUID();
  const now = new Date().toISOString();
  const finished = kind === 'complete';
  const task = { id: 'old-task', title: 'Old task', kind: 'code', status: finished ? 'complete' : 'active', stage: finished ? 'complete' : 'implementation', agreement: { source: 'User', outcome: 'Old outcome' }, reviews: [], findings: [], checks: [] };
  const base = { schema: 1, kind: 'delivery', id, root: project, revision: 0, status: 'running', objective, authority: 'User agreed on 3.3.x', controller: { host: 'codex', session: 'old-session' }, resourceMode: 'development', tasks: [task], workers: [], followups: [], handover: { authority: 'User agreed on 3.3.x', revision: 0 }, closing: {}, hold: null, createdAt: now, updatedAt: now };
  const states = [{ kind: 'created', state: base }];
  const next = (historyKind, change) => states.push({ kind: historyKind, state: { ...structuredClone(states.at(-1).state), ...change, revision: states.length } });
  if (kind === 'stopped') next('stop', { status: 'stopped', stop: { kind: 'user-stop', reason: 'User: "stop for now"' } });
  if (finished) {
    const report = `.nightshift/runs/reports/old-${id}.md`;
    fs.mkdirSync(path.dirname(path.join(project, report)), { recursive: true });
    const bytes = `# Old report\n\nThe 3.3.x run ${id} finished its work.\n`;
    fs.writeFileSync(path.join(project, report), bytes);
    const digest = sha256(bytes);
    next('complete', { status: 'complete', closing: { retrospectiveEvidence: 'Nothing to change', reportEvidence: { path: report, sha256: digest }, reportDelivery: { authority: 'User: "thanks"', revision: 1, sha256: digest }, triageEvidence: 'No follow-ups' } });
  }

  return { id, states };
}

// A version 3 store keeps its current revision and every 64th revision as full history rows; the records here have revisions 0 and 1
// only, so every row is full.
function insertRecord(db, version, { id, states }) {
  const current = states.at(-1).state;
  db.prepare('INSERT INTO runs VALUES (?, ?, ?)').run(id, current.revision, JSON.stringify(current));
  for (const { kind, state } of states) {
    const body = JSON.stringify(state);
    if (version === 3) db.prepare('INSERT INTO history VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, state.revision, kind, state.updatedAt, 'full', Buffer.byteLength(body), sha256(body), body);
    else db.prepare('INSERT INTO history VALUES (?, ?, ?, ?, ?)').run(id, state.revision, kind, state.updatedAt, body);
  }
}

// Writes an old store whose records have the given kinds; the first record is the selected one.
function oldStore(project, { version, layout = 'nightshift', kinds = ['running'], objective = 'Work started on 3.3.x' } = {}) {
  const directory = path.join(project, layout === 'claude' ? '.claude/runs' : '.nightshift/runs');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'state.sqlite');
  const records = kinds.map(kind => recordStates(project, kind, objective));
  const db = new DatabaseSync(file);
  try {
    const history = version === 3
      ? 'CREATE TABLE history (run_id TEXT NOT NULL REFERENCES runs(id), revision INTEGER NOT NULL, kind TEXT NOT NULL, recorded_at TEXT NOT NULL, encoding TEXT NOT NULL, bytes INTEGER NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(run_id, revision))'
      : 'CREATE TABLE history (run_id TEXT NOT NULL REFERENCES runs(id), revision INTEGER NOT NULL, kind TEXT NOT NULL, recorded_at TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(run_id, revision))';
    db.exec(`PRAGMA foreign_keys=ON; CREATE TABLE runs (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL); CREATE TABLE active (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL REFERENCES runs(id)); ${history};`);
    if (version >= 2) db.exec('CREATE TABLE artifacts (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
    db.exec(`PRAGMA user_version=${version}`);
    for (const record of records) insertRecord(db, version, record);
    db.prepare('INSERT INTO active VALUES (?, ?)').run(1, records[0].id);
  } finally { db.close(); }

  return { file, id: records[0].id, ids: records.map(record => record.id) };
}

// Adds a record to an existing old store without selecting it: work that a 3.3.x session adds after the user's decision, or a record
// that predates accounting and survives in a store that a later 3.3.x release went on writing.
function addRecord(file, project, kind = 'running', objective = 'Work a 3.3.x session added later') {
  const db = new DatabaseSync(file);
  const record = recordStates(project, kind, objective);
  try { insertRecord(db, db.prepare('PRAGMA user_version').get().user_version, record); } finally { db.close(); }

  return record.id;
}

function unreadableStore(project) {
  const directory = path.join(project, '.nightshift/runs');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'state.sqlite');
  fs.writeFileSync(file, Buffer.from('This is not a SQLite database but a damaged store left by 3.3.x\n'));

  return { file };
}

module.exports = { addRecord, oldStore, unreadableStore };
