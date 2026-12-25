'use strict';

const { createHash } = require('node:crypto');
const { HistoryReader, latestRevision } = require('./history-store');

// Settled-record verdicts (specs/settled-record-verdicts.md, and .nightshift/specs/store-v4-cut.md commitment 5): the write that
// completes or closes a delivery, and any later closing work on a completed one, saves the creation gate's verdict on the revision it
// wrote, and a later gate reads that verdict instead of judging the record again. Freeze triggers refuse rewriting or deleting a
// verdicted revision's rows in place, so a matching verdict still describes what was judged.

// `rule` changes whenever a check whose result a verdict vouches for accepts or refuses differently: the record's identity and shape,
// the agreement of its state with its latest history row and its closing outcome. A verdict saved under any other identity, earlier or
// later, counts as missing: the gate judges the record again and saves its own verdict (commitment 5). Verdicts are keyed by record and
// rule, and a save replaces only the record's verdict under its own rule, so releases that two hosts run by different rules each keep
// their progress; a read counts only this rule's rows, so the others cost nothing.
// `earlier` lists the identities that earlier releases wrote, which the verdict tripwire checks.
// Read at call time so fixtures can stand in for a release that changes the identity. Identity 4, from 4.0.0, is the first in a v4
// store: it saves the outcome and its causes, and it no longer reads reminder accounting or provenance. A v4 store holds no verdict of
// the 3.3.x identities, which stay listed as earlier ones. Identity 5 counts a repair as seen only by a complete fresh closing review,
// because a resumed reviewer's report no longer stands for one, and it holds a delivery whose closing record waits for a report or whose
// latest closing review was outdated when closing work was recorded.
const IDENTITY = { rule: 'settled-record-verdict-5', earlier: ['settled-record-verdict-4', 'settled-record-verdict-3', 'settled-record-verdict-2', 'settled-record-verdict-1'] };
const TABLE = 'settled_verdicts';
const TABLE_SQL = 'CREATE TABLE settled_verdicts (run_id TEXT NOT NULL, revision INTEGER NOT NULL, state_bytes INTEGER NOT NULL, state_digest TEXT NOT NULL, latest_revision INTEGER NOT NULL, latest_bytes INTEGER NOT NULL, acceptance TEXT, outcome TEXT NOT NULL, causes TEXT NOT NULL, rule TEXT NOT NULL, PRIMARY KEY(run_id, rule))';
const PREFIX = 'verdict_guard_';
const HASH = /^[a-f0-9]{64}$/;
const OUTCOMES = new Set(['discharged', 'held', 'unauthenticated', 'unavailable']);

function trigger(table, event, when) {
  const name = `${PREFIX}${table}_${event.toLowerCase()}`;

  return { name, sql: `CREATE TRIGGER ${name} BEFORE ${event} ON ${table} WHEN ${when} BEGIN SELECT RAISE(ABORT, 'verdicted-run'); END` };
}

// A run's rows are frozen while its verdict names the revision the run is at. A save first moves the run to its next revision, which
// the runs guard admits, and only then rewrites the previous history row on a compact store, which the verdict no longer covers.
const CURRENT_VERDICT = 'EXISTS(SELECT 1 FROM settled_verdicts verdict JOIN runs saved ON saved.id=verdict.run_id WHERE verdict.run_id=OLD.run_id AND verdict.revision=saved.revision)';
// A run row under an id that has a verdict only ever moves to a higher revision under the same id, as a save moves it.
const hasVerdict = id => `EXISTS(SELECT 1 FROM settled_verdicts verdict WHERE verdict.run_id=${id})`;
const TRIGGERS = Object.freeze([
  trigger('runs', 'UPDATE', `${hasVerdict('OLD.id')} AND NOT (NEW.id IS OLD.id AND NEW.revision>OLD.revision) OR NEW.id IS NOT OLD.id AND ${hasVerdict('NEW.id')}`),
  trigger('runs', 'DELETE', hasVerdict('OLD.id')),
  trigger('runs', 'INSERT', `${hasVerdict('NEW.id')} AND (EXISTS(SELECT 1 FROM settled_verdicts verdict WHERE verdict.run_id=NEW.id AND NEW.revision<=verdict.revision) OR EXISTS(SELECT 1 FROM runs saved WHERE saved.id=NEW.id AND NEW.revision<=saved.revision))`),
  trigger('history', 'UPDATE', `${CURRENT_VERDICT} OR ${CURRENT_VERDICT.split('OLD.').join('NEW.')}`),
  trigger('history', 'DELETE', CURRENT_VERDICT),
  trigger('history', 'INSERT', `${CURRENT_VERDICT.split('OLD.').join('NEW.')} AND EXISTS(SELECT 1 FROM history existing WHERE existing.run_id=NEW.run_id AND existing.revision=NEW.revision)`),
]);

const sha256 = text => createHash('sha256').update(text).digest('hex');
const integer = value => Number.isSafeInteger(value) && value >= 0;

function parseCauses(text) {
  try {
    const causes = JSON.parse(text);

    return Array.isArray(causes) && causes.every(entry => entry && typeof entry === 'object' && typeof entry.kind === 'string' && typeof entry.message === 'string') ? causes : null;
  } catch {
    return null;
  }
}

function wellFormed(row) {
  return typeof row.run_id === 'string' && row.run_id.length > 0 && integer(row.revision) && integer(row.state_bytes) && HASH.test(row.state_digest ?? '') && integer(row.latest_revision) && integer(row.latest_bytes) && (row.acceptance === null || typeof row.acceptance === 'string') && OUTCOMES.has(row.outcome) && parseCauses(row.causes) !== null && typeof row.rule === 'string' && row.rule.length > 0;
}

// Every verdict row saved under this runtime's rule, and a lookup by run, or null when the rule has more rows than the store can hold
// records. Rows of another rule belong to another release and are neither read nor replaced.
function readVerdicts(db, maximum) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(TABLE)) return { rows: [], byRun: new Map() };
  if (db.prepare('SELECT count(*) AS count FROM settled_verdicts WHERE rule=?').get(IDENTITY.rule).count > maximum) return null;
  const statement = db.prepare('SELECT rowid, * FROM settled_verdicts WHERE rule=?');
  statement.setReadBigInts(true);
  const decoded = row => Object.fromEntries(Object.entries(row).map(([column, value]) => [column, typeof value === 'bigint' && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value]));
  const rows = statement.all(IDENTITY.rule).map(decoded).map(row => ({ ...row, wellFormed: wellFormed(row), current: row.rule === IDENTITY.rule }));

  return { rows, byRun: new Map(rows.filter(row => typeof row.run_id === 'string').map(row => [row.run_id, row])) };
}

// What a verdict binds, read from metadata alone: the run's revision and state length and its latest history row.
function metadataOf(db, id) {
  const run = db.prepare('SELECT revision, length(CAST(state AS BLOB)) AS stateBytes FROM runs WHERE id=?').get(id);
  if (!run) return null;
  const latest = latestRevision(db, id);
  const latestBytes = latest === undefined ? undefined : new HistoryReader(db, id).meta(latest)?.bytes;

  return { revision: run.revision, stateBytes: run.stateBytes, latestRevision: latest, latestBytes };
}

function matches(verdict, metadata) {
  return Boolean(metadata) && verdict.revision === metadata.revision && verdict.state_bytes === metadata.stateBytes && verdict.latest_revision === metadata.latestRevision && verdict.latest_bytes === metadata.latestBytes;
}

// The saved judgment a usable verdict carries, or null: a well-formed verdict under this runtime's rule whose metadata still matches.
function usable(verdict, metadata) {
  if (!verdict?.wellFormed || !verdict.current || !matches(verdict, metadata)) return null;

  return { outcome: verdict.outcome, causes: parseCauses(verdict.causes) };
}

function verdictFor(state, stateText, metadata, judgment) {
  const causes = judgment.causes.map(({ kind, concern, subject, message, needs, code }) => ({ kind, concern: concern ?? kind, subject: subject ?? null, message, needs: needs ?? [], ...(code ? { code } : {}) }));

  return { run_id: state.id, revision: metadata.revision, state_bytes: metadata.stateBytes, state_digest: sha256(stateText), latest_revision: metadata.latestRevision, latest_bytes: metadata.latestBytes, acceptance: state.acceptance?.handoverId ?? null, outcome: judgment.outcome, causes: JSON.stringify(causes), rule: IDENTITY.rule };
}

function install(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(TABLE)) db.exec(TABLE_SQL);
  for (const guard of TRIGGERS) if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?").get(guard.name)) db.exec(guard.sql);
}

// Saves one verdict, replacing any earlier one of the run under the same rule. The verdict is written only while the record still
// carries the metadata it was judged at.
function save(db, verdict) {
  install(db);
  if (!matches(verdict, metadataOf(db, verdict.run_id))) return false;
  db.prepare('INSERT OR REPLACE INTO settled_verdicts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(verdict.run_id, verdict.revision, verdict.state_bytes, verdict.state_digest, verdict.latest_revision, verdict.latest_bytes, verdict.acceptance, verdict.outcome, verdict.causes, verdict.rule);

  return true;
}

function remove(db, runId) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(TABLE)) db.prepare('DELETE FROM settled_verdicts WHERE run_id=?').run(runId);
}

module.exports = { IDENTITY, TABLE, TABLE_SQL, TRIGGERS, install, matches, metadataOf, readVerdicts, remove, save, usable, verdictFor };
