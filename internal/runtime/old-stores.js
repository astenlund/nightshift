'use strict';

// The stores that releases before v4 left in a project (.nightshift/specs/store-v4-cut.md, commitment 2). A v4 runtime opens them only
// to read them, and only to list the work they left unfinished: runs marked running or stopped, open review contexts, undelivered
// reports and pending follow-ups. A retired or closed record counts as finished, and the judgment by which 3.3.x holds a completed
// delivery back for closing work is not repeated. A store that cannot be read, or whose files show an interrupted compaction, is
// reported as unfinished work of its own. A store that is busy is read again, and one still busy after the retries is reported as busy,
// which asks for a retry rather than for a decision. Nothing here writes, moves, renames or deletes any of these files.

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { RunError } = require('./errors');
const { validReportDelivery } = require('./report-delivery');
const { BACKUP, BUILDING, EARLIER_RUNS, OLD_STORES, RUNS } = require('./store-files');

// How long one read waits for another process's lock, and how often a busy read is tried before the store is reported busy.
const WAIT_MS = 5000;
const ATTEMPTS = 3;
const BUSY_CODES = new Set([5, 6]);
const WAIT_CODE = 'old-store-unfinished';
const UNREADABLE_CODE = 'old-store-unreadable';
const BUSY_CODE = 'old-store-busy';
const LEAVE_ACTION = 'leave-old-work';
const CONTINUE_ON_3X = 'The work in an old store can be continued only on a 3.3.x release';

function relative(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

function present(file) {
  return Boolean(fs.lstatSync(file, { throwIfNoEntry: false }));
}

// The record and its unfinished parts, each an item the report lists and a decision covers by its key.
function itemsOf(storeFile, kind, state, retired) {
  if (!state || typeof state !== 'object' || typeof state.id !== 'string') return [];
  if (retired.has(state.id) || state.status === 'closed') return [];
  const base = { store: storeFile, kind, id: state.id, revision: Number.isSafeInteger(state.revision) ? state.revision : null, objective: typeof state.objective === 'string' ? state.objective.slice(0, 200) : null };
  const items = [];
  if (state.status === 'running' || state.status === 'stopped') items.push({ ...base, reason: kind === 'review' ? `open review context (${state.status})` : `${state.status} delivery` });
  else if (state.status !== 'complete') items.push({ ...base, reason: `record with status ${String(state.status)}` });
  else {
    if (kind === 'delivery' && state.handover && !validReportDelivery(state, state.closing?.reportEvidence?.sha256)) items.push({ ...base, reason: 'morning report not delivered' });
    const pending = Array.isArray(state.followups) ? state.followups.filter(item => item && item.status !== 'resolved').length : 0;
    if (pending > 0) items.push({ ...base, reason: `${pending} pending follow-up${pending === 1 ? '' : 's'}` });
  }

  return items.map(item => ({ ...item, key: `${item.store}|${item.kind}|${item.id}|${item.reason}|${item.revision}` }));
}

function isBusy(error) {
  return BUSY_CODES.has(error?.errcode) || /database is locked|database table is locked/i.test(error?.message ?? '');
}

function sleep(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

// Reads one old store file read-only. Returns {rows, retired} or throws: a busy error after the retries, anything else as unreadable.
function readFile(file) {
  for (let attempt = 1; ; attempt++) {
    let db = null;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      db.exec(`PRAGMA busy_timeout=${WAIT_MS}`);
      db.exec('BEGIN');
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (![1, 2, 3].includes(version)) throw Object.assign(new Error(`It has store version ${version}, which no release before v4 wrote`), { unreadable: true });
      const rows = db.prepare('SELECT id, state FROM runs').all();
      const retired = new Set(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='legacy_retirements'").get() ? db.prepare('SELECT run_id FROM legacy_retirements').all().map(row => row.run_id) : []);
      db.exec('ROLLBACK');

      return { rows, retired };
    } catch (error) {
      if (!isBusy(error) || attempt >= ATTEMPTS) throw error;
      sleep(250 * attempt);
    } finally {
      try { db?.close(); } catch {
        // A connection that failed to open has nothing to close.
      }
    }
  }
}

function parse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function fingerprint(file) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });

  return stat ? `${stat.size}:${Math.trunc(stat.mtimeMs)}` : 'absent';
}

// The report of every old store in the project: `items` lists unfinished records, `problems` stores that cannot be read or whose
// compaction was interrupted, and `busy` the stores still busy after the retries. Each item and problem has a `key` that a decision
// to leave the work records.
function report(root) {
  const result = { items: [], problems: [], busy: [] };
  for (const folder of [RUNS, EARLIER_RUNS]) {
    for (const [kind, name] of Object.entries(OLD_STORES)) {
      const file = path.join(root, folder, name);
      const backup = file + BACKUP;
      const building = file + BUILDING;
      const storeFile = relative(root, file);
      // A store missing under its own name while a compaction's backup or build survives is a swap that 3.3.x did not finish: the
      // backup holds the records, and the interruption is reported beside them.
      let source = file;
      // A compaction that stopped before its first rename leaves the original store readable beside the store it was building. One that
      // stopped after it leaves its backup and build, and a later 3.3.x run can create a fresh store beside them, so the backup still holds
      // the records the swap did not bring back; it is read beside the store.
      if (present(file) && present(building)) {
        const left = [backup, building].filter(present).map(entry => relative(root, entry));
        result.problems.push({ store: storeFile, kind: 'interrupted-compaction', message: `An interrupted compaction left ${left.join(' and ')} beside ${storeFile}`, key: `${storeFile}|interrupted|${left.map(entry => `${entry}:${fingerprint(path.join(root, entry))}`).join(',')}` });
        if (present(backup)) {
          try {
            const read = readFile(backup);
            for (const row of read.rows) result.items.push(...itemsOf(relative(root, backup), kind, parse(row.state), read.retired));
          } catch (error) {
            if (isBusy(error)) result.busy.push({ store: storeFile, message: `${relative(root, backup)} is busy: ${error.message}` });
            else result.problems.push({ store: relative(root, backup), kind: 'unreadable', message: `${relative(root, backup)} could not be read: ${error.message}`, key: `${relative(root, backup)}|unreadable|${fingerprint(backup)}` });
          }
        }
      }
      if (!present(file)) {
        if (!present(backup) && !present(building)) continue;
        const left = [backup, building].filter(present).map(entry => relative(root, entry));
        result.problems.push({ store: storeFile, kind: 'interrupted-compaction', message: `An interrupted compaction left ${left.join(' and ')} in place of ${storeFile}`, key: `${storeFile}|interrupted|${left.map(entry => `${entry}:${fingerprint(path.join(root, entry))}`).join(',')}` });
        if (!present(backup)) continue;
        source = backup;
      }
      let read;
      try { read = readFile(source); } catch (error) {
        if (isBusy(error)) {
          result.busy.push({ store: storeFile, message: `${relative(root, source)} is busy: ${error.message}` });
          continue;
        }
        result.problems.push({ store: relative(root, source), kind: 'unreadable', message: `${relative(root, source)} could not be read: ${error.message}`, key: `${relative(root, source)}|unreadable|${fingerprint(source)}` });
        continue;
      }
      for (const row of read.rows) result.items.push(...itemsOf(storeFile, kind, parse(row.state), read.retired));
    }
  }

  return result;
}

// The entries of a report that no earlier decision covers.
function uncovered(found, covered) {
  return { items: found.items.filter(item => !covered.has(item.key)), problems: found.problems.filter(problem => !covered.has(problem.key)), busy: found.busy };
}

function describe(found) {
  const records = found.items.map(item => `${item.id} in ${item.store} (${item.reason})`);
  const stores = found.problems.map(problem => problem.message);

  return [...records, ...stores].join('; ');
}

// The refusal of a handover or a new review context while old stores hold work that no decision covers, or are still busy.
function refusal(found) {
  if (found.busy.length > 0) {
    return Object.assign(new RunError(BUSY_CODE, `An old run store stayed busy while Nightshift read it, so its unfinished work cannot be listed yet: ${found.busy.map(entry => entry.message).join('; ')}. Retry once the other process has finished`), {
      conditions: found.busy.map(entry => ({ code: BUSY_CODE, subject: entry.store, holds: 'the next handover', cause: entry.message, ways: [{ operation: null, outside: true, step: 'Retry the request once the other process has finished with the old store' }] })),
    });
  }
  if (found.items.length === 0 && found.problems.length === 0) return null;
  const leave = { operation: LEAVE_ACTION, fields: { authority: null } };
  const finish = { operation: null, outside: true, step: 'Finish the work on 3.3.x before upgrading' };
  const message = `Old run stores hold work that no decision covers: ${describe(found)}. ${CONTINUE_ON_3X}; finish it there, or record the user's decision to leave it with ${LEAVE_ACTION}`;

  return Object.assign(new RunError(WAIT_CODE, message), {
    conditions: [
      ...(found.items.length ? [{ code: WAIT_CODE, subject: 'project', holds: 'the next handover', cause: message, ways: [leave, finish] }] : []),
      ...found.problems.map(problem => ({ code: problem.kind === 'unreadable' ? UNREADABLE_CODE : WAIT_CODE, subject: problem.store, holds: 'the next handover', cause: problem.message, ways: [leave] })),
    ],
  });
}

// The digest of the keys a decision covers, which the decision's record keeps beside the keys themselves.
function digest(keys) {
  return createHash('sha256').update(JSON.stringify([...keys].sort())).digest('hex');
}

module.exports = { BUSY_CODE, CONTINUE_ON_3X, LEAVE_ACTION, UNREADABLE_CODE, WAIT_CODE, describe, digest, refusal, report, uncovered };
