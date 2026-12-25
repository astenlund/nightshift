'use strict';

// Continuation outside the revisioned state (.nightshift/specs/store-v4-cut.md, commitments 8 to 11). The Stop hook still stops after
// three reminders without progress, but the count lives in a file of its own beside the store, so a reminder never makes a request
// stale. Progress is the set of credits of the steps that restore the reminders: every save of a delivery adds the credits of its state
// to the store's continuation_progress row in the same transaction, and a new credit, or control passing to a resumed, completed or
// transferred run, makes a new token, against which the hook counts afresh. Repeating an identical step adds no credit. The same file
// keeps the controller's recorded waits and the hook events of each session, which say whether the Stop hook protects a run.

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const progress = require('./progress');
const { validReportDelivery } = require('./report-delivery');
const { RUNS, STORES, openReadOnly, runsDirectory } = require('./store-files');
const { VIBE_CHECK_WRITES } = require('./dispatch-writes');
const { isFreshAssessment } = require('./workers');

const FILE = 'continuation-v4.sqlite';
const MAX_REMINDERS = 3;
// The reason with which the Stop hook ends continuation once a run's reminders are spent.
const EXHAUSTED_REASON = 'Nightshift continuation made no recorded progress after three reminders. Work remains incomplete. Reconcile the saved state before resumption.';
const WAIT_MS = 5000;
// The history kinds that a worker's result writes, which a wait recorded before them still covers: they are not controller steps.
const WORKER_RESULTS = new Set(['dispatch-finished', 'operation-completed', 'operation-failed', VIBE_CHECK_WRITES.completed, VIBE_CHECK_WRITES.failed, 'worker-finished']);
const HOOK_EVENTS_SQL = 'CREATE TABLE IF NOT EXISTS hook_events (session TEXT NOT NULL, event TEXT NOT NULL, recorded_at TEXT NOT NULL)';
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS reminders (run_id TEXT PRIMARY KEY, token TEXT NOT NULL, count INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS waits (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, session TEXT NOT NULL, reason TEXT NOT NULL, recorded_at TEXT NOT NULL, revision INTEGER NOT NULL, used_at TEXT)',
  HOOK_EVENTS_SQL,
];

// The credits of a delivery's state: each recorded step that restores the reminders gives one, identified by what it achieved, so an
// identical step gives the same credit again.
function credits(state) {
  const facts = new Set();
  const add = (kind, context, proof = null) => facts.add(progress.fingerprint({ kind, context, proof }));
  const identity = value => {
    if (!value || typeof value !== 'object') return null;
    if (Object.hasOwn(value, '$artifact')) return value.$artifact;
    try { return progress.fingerprint(progress.snapshotIdentity(value)); } catch { return progress.fingerprint(value); }
  };
  // A malformed spec snapshot, which spec readiness reports in its own place, must not refuse the save that this derivation runs in, so
  // the task's context then names the task without the snapshot.
  const requirementContext = task => {
    try { return progress.requirementContext(task, value => value); } catch { return { id: task.id, kind: task.kind ?? 'code', specContent: 'unreadable' }; }
  };
  // A closing record counts by the baseline that it reviews against, never by its generated occurrence. Recording identical triage
  // again replaces the record with one on the same baseline, so it adds no credit.
  const closingContext = record => ({ closing: record ? identity(record.baseline) : null });
  // Every credit names what a step established, never an id the runtime generated, so a repeated identical step adds none.
  const targets = state.closing?.docs ? [...state.tasks, state.closing.docs] : state.tasks;
  for (const task of targets) {
    const closing = task.kind === 'closing';
    const context = closing ? closingContext(task) : requirementContext(task);
    if (!closing) add('execution-commitments', context);
    if (task.status === 'active' || task.status === 'complete') add('task-started', context);
    if (!closing) {
      const stages = task.kind === 'lore' ? ['review', 'retrospective', 'complete'] : ['implementation', 'review', 'documentation', 'complete'];
      for (let index = 1; index <= stages.indexOf(task.stage); index++) add('task-stage', context, stages[index]);
    }
    for (const check of task.checks ?? []) {
      if (check.passed !== true || check.inputsUnchanged !== true || check.exitCode !== 0 || check.error || check.pending) continue;
      add('verification', context, { executable: check.executable, args: check.args, resourceMode: check.resourceMode ?? 'inherit', snapshot: identity(check.snapshot) });
    }
    for (const review of task.reviews ?? []) {
      if (!progress.usableReview(review, task)) continue;
      add(isFreshAssessment(review) ? 'fresh-assessment' : 'repair-assessment', context, { kind: review.kind ?? task.kind, dimensions: [...new Set(review.dimensions ?? [])].sort(), coveredTasks: [...new Set(review.coveredTaskIds ?? [task.id])].sort(), snapshot: identity(review.snapshot), surrounding: review.contextSnapshot ? identity(review.contextSnapshot) : null });
    }
    for (const finding of task.findings ?? []) {
      const owner = (task.reviews ?? []).find(review => review.requestId === finding.raisedBy?.requestId);
      if (!owner || (owner.revision ?? -1) < (task.requirementsRevision ?? 0)) continue;
      const subject = { context, finding: progress.findingSubject(finding), assessment: { kind: owner.kind ?? task.kind, snapshot: identity(owner.snapshot) } };
      const validation = finding.validation;
      if (validation?.attributionVerified === true && ['confirmed', 'refuted'].includes(validation.verdict)) {
        add('finding-validated', subject, { verdict: validation.verdict, snapshot: identity(validation.snapshot) });
        if (finding.disposition) add('finding-disposed', subject, { disposition: finding.disposition, classification: finding.obligation?.classification ?? null, verdict: validation.verdict, snapshot: identity(validation.snapshot) });
      }
      if (finding.repaired === true && finding.disposition === 'implement') add('finding-repaired', subject);
      if (finding.repaired === true && !finding.pendingClosure) {
        for (const closure of finding.closures ?? []) {
          const assessment = (task.reviews ?? []).find(review => review.requestId === closure.requestId);
          if (closure.closed === true && closure.revision > (finding.repairRevision ?? -1) && assessment?.continues && progress.usableReview(assessment, task)) add('repair-closed', subject, identity(assessment.snapshot));
        }
      }
    }
  }
  // A closing step counts once for the closing record it belongs to, whatever its text.
  const closing = state.closing;
  const stepContext = closingContext(closing?.docs);
  if (closing?.retrospectiveEvidence) add('retrospective', stepContext);
  if (progress.HASH.test(closing?.reportEvidence?.sha256 ?? '')) add('report', stepContext, closing.reportEvidence.sha256);
  if (progress.HASH.test(closing?.reportEvidence?.sha256 ?? '') && validReportDelivery(state, closing.reportEvidence.sha256)) add('report-delivered', stepContext, closing.reportEvidence.sha256);
  if (closing?.triageEvidence) add('triage', stepContext);
  for (const followup of state.followups ?? []) if (followup.status === 'resolved' && followup.decision) add('followup-resolved', { title: followup.title, context: followup.context }, { decision: followup.decision, route: followup.route ?? null });

  return facts;
}

// Called by every save of a delivery, inside its transaction: adds the state's credits to the run's progress and makes a new token when
// a credit is new or control changed.
function recordProgress(db, previous, state) {
  const row = db.prepare('SELECT token, credits FROM continuation_progress WHERE run_id=?').get(state.id);
  const known = new Set(row ? JSON.parse(row.credits) : []);
  const fresh = [...credits(state)].filter(credit => !known.has(credit));
  const delta = previous ? progress.controlDelta(previous, state) : [{ kind: 'created' }];
  if (row && fresh.length === 0 && delta.length === 0) return;
  const all = [...known, ...fresh].sort();
  const token = progress.fingerprint({ previous: row?.token ?? null, fresh: fresh.sort(), delta, revision: state.revision });
  db.prepare('INSERT INTO continuation_progress VALUES (?, ?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET token=excluded.token, credits=excluded.credits, revision=excluded.revision').run(state.id, token, JSON.stringify(all), state.revision);
}

// The progress token of a run in the store, or null.
function tokenOf(storeDb, runId) {
  return storeDb.prepare('SELECT token FROM continuation_progress WHERE run_id=?').get(runId)?.token ?? null;
}

// The token that the Stop hook counts a run's reminders against, read from the project's delivery store without waiting: the run's
// progress token, or `revision:N` before it has one, and null when the store holds no such run. A busy store throws, so that a caller
// that contention keeps from the store can take the token from an earlier read.
function currentToken(root, runId) {
  const file = path.join(root, RUNS, STORES.delivery);
  if (!fs.existsSync(file)) return null;
  const db = openReadOnly(file, 0);
  try {
    const row = db.prepare('SELECT revision FROM runs WHERE id=?').get(runId);

    return row ? tokenOf(db, runId) ?? `revision:${row.revision}` : null;
  } finally { db.close(); }
}

// The file in a project's Git directory that keeps the SessionStart events of sessions that began before the project had a `.nightshift`
// folder, which the hook never creates. A linked worktree's `.git` file names its own Git directory.
const PENDING_FILE = 'nightshift-session-starts-v4.sqlite';

function pendingFile(root) {
  const dotGit = path.join(root, '.git');
  const stat = fs.statSync(dotGit, { throwIfNoEntry: false });
  if (stat?.isDirectory()) return path.join(dotGit, PENDING_FILE);
  if (!stat?.isFile()) return null;
  const named = /^gitdir:[ \t]*(.+?)[ \t]*$/m.exec(fs.readFileSync(dotGit, 'utf8'));

  return named ? path.join(path.resolve(root, named[1]), PENDING_FILE) : null;
}

function openFile(file, schema) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=${WAIT_MS};`);
  for (const statement of schema) db.exec(statement);

  return db;
}

function open(root) {
  return openFile(path.join(runsDirectory(root), FILE), SCHEMA);
}

function write(root, action) {
  const db = open(root);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action(db);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally { db.close(); }
}

// Reads the file for status and briefs, which run after the run's own transaction has committed: a file that cannot be opened or read,
// such as one another writer holds past the busy timeout, gives `unavailable` instead of failing the committed operation (commitment 11).
function read(root, action, unavailable) {
  const file = path.join(root, RUNS, FILE);
  if (!fs.existsSync(file)) return action(null);
  try {
    const db = open(root);
    try { return action(db); } finally { db.close(); }
  } catch {
    return unavailable;
  }
}

// Counts one reminder for the run's current progress token: {issued: true} for the first three since the token last changed, or
// {issued: false, reason: 'exhausted'} after them.
function remind(root, runId, token) {
  return write(root, db => {
    const row = db.prepare('SELECT token, count FROM reminders WHERE run_id=?').get(runId);
    const count = row?.token === token ? row.count : 0;
    if (count >= MAX_REMINDERS) return { issued: false, reason: 'exhausted' };
    db.prepare('INSERT INTO reminders VALUES (?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET token=excluded.token, count=excluded.count').run(runId, token, count + 1);

    return { issued: true, count: count + 1 };
  });
}

// Records the controller's wait on the run as it stands at `revision`.
function recordWait(root, state, session, reason) {
  return write(root, db => {
    const wait = { id: randomUUID(), runId: state.id, session, reason, recordedAt: new Date().toISOString(), revision: state.revision };
    db.prepare('INSERT INTO waits VALUES (?, ?, ?, ?, ?, ?, NULL)').run(wait.id, wait.runId, wait.session, wait.reason, wait.recordedAt, wait.revision);

    return wait;
  });
}

// The wait that the controller recorded last. The recording order decides, never the wall-clock time, which a clock correction can move
// back: nothing deletes waits or vacuums the file, so the rowid grows with each recording. `recorded_at` is only the displayed time.
function latestWaitRow(db, runId) {
  return db?.prepare('SELECT * FROM waits WHERE run_id=? ORDER BY rowid DESC LIMIT 1').get(runId) ?? null;
}

// The latest wait of a run for status: {reason, recordedAt, used}, or null when the run has none or the file cannot be read.
function latestWait(root, runId) {
  return read(root, db => {
    const row = latestWaitRow(db, runId);

    return row ? { reason: row.reason, recordedAt: row.recorded_at, used: row.used_at !== null } : null;
  }, null);
}

// Uses the run's latest wait for this Stop event when it covers it: unused, recorded by the owning session, and the last thing the
// controller recorded, so the only revisions after it are worker results. Returns true when the wait silences this turn's end.
function useWait(root, state, session, kindsAfter) {
  return write(root, db => {
    const row = latestWaitRow(db, state.id);
    if (!row || row.used_at !== null || row.session !== session) return false;
    if (!kindsAfter(row.revision).every(kind => WORKER_RESULTS.has(kind))) return false;
    db.prepare('UPDATE waits SET used_at=? WHERE id=?').run(new Date().toISOString(), row.id);

    return true;
  });
}

// Uses up the session's latest unused wait for a Stop event that contention kept from the delivery store: that Stop was the one the
// wait covered, so no later Stop may end a turn on it (commitment 10). Nothing checks that the wait was the controller's last step.
function spendWait(root, runId, session) {
  write(root, db => {
    const row = latestWaitRow(db, runId);
    if (row && row.used_at === null && row.session === session) db.prepare('UPDATE waits SET used_at=? WHERE id=?').run(new Date().toISOString(), row.id);
  });
}

// Records a hook event of a session. Failures are not the hook's to report, so they are swallowed by the caller.
function recordHookEvent(root, session, event) {
  return write(root, db => db.prepare('INSERT INTO hook_events VALUES (?, ?, ?)').run(session, event, new Date().toISOString()));
}

// Records the SessionStart event of a session in a Git project that has no `.nightshift` folder yet, so that a run the session creates
// after setup still finds it. A project outside Git has no such file, and its session stays without the evidence.
function recordPendingSessionStart(root, session) {
  const file = pendingFile(root);
  if (!file) return;
  const db = openFile(file, [HOOK_EVENTS_SQL]);
  try { db.prepare('INSERT INTO hook_events VALUES (?, ?, ?)').run(session, 'SessionStart', new Date().toISOString()); } finally { db.close(); }
}

// Whether the session's SessionStart event waits in the Git directory. A file that cannot be read gives no evidence, which leaves the
// session unconfirmed and never refuses work.
function pendingSessionStart(root, session) {
  try {
    const file = pendingFile(root);
    if (!file || !fs.existsSync(file)) return false;
    const db = openFile(file, [HOOK_EVENTS_SQL]);
    try { return Boolean(db.prepare("SELECT 1 FROM hook_events WHERE session=? AND event='SessionStart' LIMIT 1").get(session)); } finally { db.close(); }
  } catch {
    return false;
  }
}

// Whether the Stop hook protects the run of `state`: "confirmed" once its owning session has recorded a Stop event since it took the
// run, "unavailable" when the file cannot be read, otherwise "unconfirmed" with the reason. `since` is when the session took the run.
function hookEvidence(root, state) {
  const session = state.controller?.session;
  // A controller claim refreshes every turn without changing who owns the run, so only creation and adoption move the start.
  const since = state.adoption?.observedAt ?? state.createdAt;
  return read(root, db => {
    const events = db ? db.prepare('SELECT event, recorded_at FROM hook_events WHERE session=?').all(session) : [];
    if (events.some(entry => entry.event === 'Stop' && entry.recorded_at >= since)) return { state: 'confirmed' };
    if (!events.some(entry => entry.event === 'SessionStart') && !pendingSessionStart(root, session)) return { state: 'unconfirmed', reason: 'no-session-start', next: 'No SessionStart event shows that the registered hooks run in this session; restart the session or check that Nightshift\'s hooks are registered and trusted' };

    return { state: 'unconfirmed', reason: 'no-stop-yet' };
  }, { state: 'unavailable', reason: 'continuation-unreadable' });
}

module.exports = { EXHAUSTED_REASON, FILE, MAX_REMINDERS, PENDING_FILE, WORKER_RESULTS, credits, currentToken, hookEvidence, latestWait, recordHookEvent, recordPendingSessionStart, recordProgress, recordWait, remind, spendWait, tokenOf, useWait };
