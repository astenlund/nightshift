'use strict';

const { workerIsActive } = require('./workers');
const { CLOSING_TARGET } = require('./actions');
const { RunError, requireCondition, text } = require('./errors');
const { safeDirectory } = require('./safe-directory');
const { recordKind } = require('./records');
const { isClosed, isFinished } = require('./statuses');
const { acceptanceInput, replayAcceptance, sameReplayResources } = require('./delivery-acceptance');
const { HISTORY_SQL, HistoryReader, appendRevision, hasHistory, metadata, transitions } = require('./history-store');
const { RUNS, STORES, WRITE_LEASE, runsDirectory } = require('./store-files');

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { isDeepStrictEqual } = require('node:util');

// How long a connection to a project's run store waits for another process's commit before failing with "database is locked".
const RUN_STORE_WAIT_MS = 5000;
// The store format this runtime writes (.nightshift/specs/store-v4-cut.md, commitment 1). A v4 store lives in its own file beside the
// stores of earlier formats, which this runtime only reads through old-stores.js. Version 0 is a fresh file this runtime initializes.
const STORE_VERSION = 4;
const STORE_VERSIONS = Object.freeze([0, STORE_VERSION]);
const ACTIVE_TABLE_SQL = 'CREATE TABLE active (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL REFERENCES runs(id))';
// The progress a worker reports while it runs, kept beside its run rather than in the revisioned state (commitment 9). A read overlays
// it on the saved workers, and the next save of the run takes it into the state and clears it.
const WORKER_PROGRESS_SQL = 'CREATE TABLE worker_progress (run_id TEXT NOT NULL, worker_id TEXT NOT NULL, fields TEXT NOT NULL, PRIMARY KEY(run_id, worker_id))';
// What the reminder cap counts from: for each delivery, the credits of the steps that restore the reminders and the token they make,
// which changes when a new credit appears or control passes to a resumed, completed or transferred run (commitment 8). The Stop hook
// counts its reminders against the token in a file of its own.
const PROGRESS_SQL = 'CREATE TABLE continuation_progress (run_id TEXT PRIMARY KEY, token TEXT NOT NULL, credits TEXT NOT NULL, revision INTEGER NOT NULL)';
// The user's decisions to leave the unfinished work of old stores (commitment 2): each keeps the user's words and the list it covered.
// A decision covers only the list the user was shown, which each refusal that reports old work records.
const DECISIONS_SQL = 'CREATE TABLE old_store_decisions (id TEXT PRIMARY KEY, recorded_at TEXT NOT NULL, authority TEXT NOT NULL, covered TEXT NOT NULL, digest TEXT NOT NULL)';
const SHOWN_SQL = 'CREATE TABLE old_store_reports (shown_at TEXT NOT NULL, keys TEXT NOT NULL, digest TEXT NOT NULL)';

function schemaStatements(kind) {
  return [
    'CREATE TABLE runs (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL)',
    ACTIVE_TABLE_SQL,
    HISTORY_SQL,
    'CREATE TABLE artifacts (id TEXT PRIMARY KEY, body TEXT NOT NULL)',
    WORKER_PROGRESS_SQL,
    ...(kind === 'delivery' ? [PROGRESS_SQL, DECISIONS_SQL, SHOWN_SQL] : []),
    `PRAGMA user_version=${STORE_VERSION}`,
  ];
}

function requireReplaceableDelivery(context) {
  requireCondition(!context.reportPending, 'report-delivery-pending', `${require('./creation-consistency').REPORT_PENDING}${context.blocking ?? ''}`);
  // Named blockers carry their own routes, so the generic advice stands only when the pass named none.
  requireCondition(context.replaceable, 'overlapping-run', `A surviving delivery still has unresolved obligations${context.blocking ? context.blocking : '; reconcile, resume or explicitly finish it'}`);
}

function nextRevision(state) {
  requireCondition(Number.isSafeInteger(state.revision) && state.revision >= 0 && state.revision < Number.MAX_SAFE_INTEGER, 'revision-overflow', 'Run revision cannot be safely advanced');
  return state.revision + 1;
}

// The path of a project's store of the given kind.
function storeFile(root, kind) {
  return path.join(root, RUNS, STORES[kind]);
}

// Applies the progress that a run's workers reported since its last save, which a progress write keeps outside the revisioned state.
function overlayWorkerProgress(database, state) {
  for (const row of database.prepare('SELECT worker_id, fields FROM worker_progress WHERE run_id=?').all(state.id)) {
    const worker = state.workers.find(candidate => candidate?.id === row.worker_id);
    if (worker) Object.assign(worker, JSON.parse(row.fields));
  }

  return state;
}

class RunStore {
  constructor(root, options = {}) {
    this.root = fs.realpathSync.native(root);
    this.kind = options.review === true ? 'review' : 'delivery';
    this.contextId = options.review === true ? options.contextId : undefined;
    const database = storeFile(this.root, this.kind);
    requireCondition(options.create || options.open || fs.existsSync(database), 'missing-state', 'No Nightshift run database exists');
    this.directory = options.create || options.open ? runsDirectory(this.root) : safeDirectory(this.root, RUNS);
    const present = new Set();
    for (const candidate of [database, database + '-journal', database + '-wal', database + '-shm']) {
      const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
      if (!stat) continue;
      present.add(candidate);
      requireCondition(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1, 'unsafe-path', 'Run database must be an ordinary unlinked file');
    }
    requireCondition(present.has(database) || !(present.has(database + '-journal') || present.has(database + '-wal') || present.has(database + '-shm')), 'missing-predecessor', 'Run database is missing while SQLite sidecars survive');
    this.db = new DatabaseSync(database);
    this.db.exec(`PRAGMA busy_timeout=${RUN_STORE_WAIT_MS}; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;`);
    const version = this.db.prepare('PRAGMA user_version').get().user_version;
    if (!STORE_VERSIONS.includes(version)) {
      this.db.close();
      requireCondition(false, 'state-version', `Unsupported run database version ${version}`);
    }
    if (version === 0 && present.has(database) && this.db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get()) {
      this.db.close();
      requireCondition(false, 'state-version', 'A pre-existing uninitialized run database requires reconciliation before creation');
    }
    if (version === 0) this.db.exec(`BEGIN IMMEDIATE; ${schemaStatements(this.kind).join('; ')}; COMMIT;`);
  }

  close() { this.db.close(); }

  read(id, options = {}) {
    id ??= this.contextId;
    const row = id === undefined
      ? this.db.prepare('SELECT r.id, r.revision, r.state FROM runs r JOIN active a ON a.id=r.id WHERE a.singleton=1').get()
      : this.db.prepare('SELECT id, revision, state FROM runs WHERE id=?').get(id);
    if (!row) return null;
    const state = JSON.parse(row.state);
    requireCondition(state.id === row.id, 'invalid-state', 'Stored record identity does not match its selection');
    requireCondition(state.schema === 1 && state.root === this.root && recordKind(state) === this.kind, 'wrong-project', 'Runtime state belongs to a different schema, project or record kind');
    requireCondition(Number.isSafeInteger(row.revision) && row.revision >= 0 && state.revision === row.revision, 'invalid-revision', 'Runtime state has an invalid or contradictory revision');
    // Every reader of a worker reads its fields, so an entry that is not an object refuses here rather than failing each of them.
    requireCondition(Array.isArray(state.workers) && state.workers.every(worker => worker && typeof worker === 'object'), 'invalid-state', 'Saved workers are not a list of worker records');
    this.overlayProgress(state);

    return options.hydrate === false ? state : this.hydrate(state);
  }

  overlayProgress(state) {
    overlayWorkerProgress(this.db, state);
  }

  // Records progress that a worker reports, such as its process, session or phase, without a revision. Each call merges its fields into
  // the worker's pending progress. Fields given as a function are computed inside the write's transaction, so a check they make on the
  // current state holds until the write commits.
  recordProgress(runId, workerId, fields) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const change = typeof fields === 'function' ? fields() : fields;
      const row = this.db.prepare('SELECT fields FROM worker_progress WHERE run_id=? AND worker_id=?').get(runId, workerId);
      const merged = { ...(row ? JSON.parse(row.fields) : {}), ...change };
      this.db.prepare('INSERT INTO worker_progress VALUES (?, ?, ?) ON CONFLICT(run_id, worker_id) DO UPDATE SET fields=excluded.fields').run(runId, workerId, JSON.stringify(merged));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  hydrate(value, seen = new Set()) {
    return require('./artifact-hydration').hydrateArtifact(this.db, value, seen);
  }

  // Stores each evidence body once by its content identity. A reference the state already holds is checked first, unless `keepReferences`
  // is set, as for the close of a record whose evidence is lost or too large, which keeps its references as they stand.
  encode(state, { keepReferences = false } = {}) {
    const copy = structuredClone(state);
    const stash = value => {
      if (value && typeof value === 'object' && Object.hasOwn(value, '$artifact')) {
        if (!keepReferences) this.hydrate(value);
        return value;
      }
      const body = JSON.stringify(value);
      const id = createHash('sha256').update(body).digest('hex');
      this.db.prepare('INSERT OR IGNORE INTO artifacts VALUES (?, ?)').run(id, body);
      return { $artifact: id };
    };
    const stashFindings = findings => {
      for (const finding of findings) if (finding.validation?.snapshot) finding.validation.snapshot = stash(finding.validation.snapshot);
    };
    const closing = copy.closing?.docs;
    for (const target of closing ? [...copy.tasks, closing] : copy.tasks) {
      for (const check of target.checks) {
        if (check.snapshot) check.snapshot = stash(check.snapshot);
        if (typeof check.output === 'string' && check.output.length > 4096) check.output = stash(check.output);
      }
      for (const review of target.reviews) {
        if (review.snapshot) review.snapshot = stash(review.snapshot);
        if (review.contextSnapshot) review.contextSnapshot = stash(review.contextSnapshot);
      }
      stashFindings(target.findings);
      if (target.docsExemption?.snapshot) target.docsExemption.snapshot = stash(target.docsExemption.snapshot);
    }
    stashFindings(copy.closing?.carriedFindings ?? []);
    if (closing?.baseline) closing.baseline = stash(closing.baseline);
    if (copy.closing?.carriedBaseline) copy.closing.carriedBaseline = stash(copy.closing.carriedBaseline);
    if (copy.completionInventory) copy.completionInventory = stash(copy.completionInventory);
    return copy;
  }

  // Each saved transition without its state: every state expands the immutable evidence it references, so a long run's
  // states together can exceed what one response holds.
  transitions(id) {
    return transitions(this.db, id);
  }

  history(id, { fromRevision = 0, toRevision = Number.MAX_SAFE_INTEGER } = {}) {
    const reader = new HistoryReader(this.db, id);

    return metadata(this.db, id, { from: fromRevision, to: toRevision }).map(({ revision, kind, recordedAt }) => ({ revision, kind, recordedAt, state: this.hydrate(JSON.parse(reader.text(revision).state)) }));
  }

  transaction(action) {
    const lock = require('../unwrap-lock').acquireLock(this.directory, { name: WRITE_LEASE, label: 'runtime project', codePrefix: 'runtime-ownership' });
    try {
      this.db.exec('BEGIN IMMEDIATE');
      this.writing = true;
      try {
        const result = action();
        requireCondition(!result?.then, 'invalid-runtime-transaction', 'Runtime transactions cannot cross asynchronous boundaries');
        lock.validate();
        this.db.exec('COMMIT');
        this.writing = false;
        return result;
      } catch (error) {
        // A creation pass refused after it saved verdicts keeps them, so the next handover judges less (commitment 5).
        if (error.keepWrites) {
          try {
            lock.validate();
            this.db.exec('COMMIT');
          } catch {
            this.db.exec('ROLLBACK');
            error.message = error.unkeptMessage ?? error.message;
          }
        } else this.db.exec('ROLLBACK');
        this.writing = false;
        throw error;
      }
    } finally {
      lock.close();
    }
  }

  save(state, kind, { keepReferences = false } = {}) {
    requireCondition(this.writing, 'invalid-runtime-transaction', 'Saving a run requires the project transaction');
    requireCondition(state.schema === 1 && state.root === this.root && recordKind(state) === this.kind && Number.isSafeInteger(state.revision) && state.revision >= 0, 'invalid-state', 'Saved state identity or revision is invalid');
    const row = this.db.prepare('SELECT revision, state FROM runs WHERE id=?').get(state.id);
    const previous = row ? JSON.parse(row.state) : null;
    // A closed record is final in this release; the close write itself saves over a running or stopped predecessor.
    requireCondition(!previous || !isClosed(previous), 'run-closed', 'A closed record is read-only');
    if (previous) {
      requireCondition(previous.revision === row.revision && previous.root === this.root && recordKind(previous) === this.kind && previous.id === state.id, 'invalid-state', 'Committed predecessor identity or revision is invalid');
      requireCondition(state.revision === nextRevision(previous), 'stale-state', 'Saved state must immediately follow its committed predecessor');
    } else {
      requireCondition(state.revision === 0 && !hasHistory(this.db, state.id), 'missing-predecessor', 'Missing current state with surviving history is not creation');
      if (this.kind === 'delivery') requireReplaceableDelivery(require('./creation-consistency').creationAssessment(this));
    }
    const encoded = this.encode(state, { keepReferences });
    const bytes = JSON.stringify(encoded);
    this.db.prepare('INSERT INTO runs VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, state=excluded.state').run(state.id, state.revision, bytes);
    appendRevision(this.db, { runId: state.id, revision: state.revision, kind, recordedAt: state.updatedAt, text: bytes, previous: row ? { revision: row.revision, text: row.state } : null });
    // The saved state carries every progress its workers reported, so the pending progress is cleared.
    this.db.prepare('DELETE FROM worker_progress WHERE run_id=?').run(state.id);
    if (this.kind !== 'delivery') return;
    require('./reminders').recordProgress(this.db, previous, state);
    // The write that completes or closes a delivery, or changes a completed one, saves the creation gate's verdict on it (commitment 5).
    if (['complete', 'closed'].includes(state.status)) require('./creation-consistency').saveVerdict(this.db, this.root, state.id);
  }

  create(input) {
    return this.transaction(() => {
      requireCondition(this.kind === 'delivery' || input.tasks?.length === 1 && input.tasks[0].id === '#review' && input.handoverId === undefined && input.mechanism === undefined, 'invalid-runtime-target', 'Delivery acceptance cannot create a standalone review record');
      requireCondition(!Object.hasOwn(input, 'mode'), 'invalid-mode', 'Delivery has no attended or unattended mode');
      let context = null;
      try { context = this.kind === 'delivery' ? require('./creation-consistency').creationAssessment(this) : null; }
      catch (error) {
        const replay = error.replayRefusal;
        let exactReplay = false;
        try { exactReplay = Boolean(replay) && replayAcceptance(replay.selected, input); }
        catch {
          // A request that conflicts with the selection's acceptance is no exact replay: the gate's named refusal stands.
        }
        if (exactReplay) Object.assign(error, { code: replay.code, message: replay.message });
        throw error;
      }
      let previous = context ? context.current : this.read();
      if (this.kind === 'delivery' && input.handoverId !== undefined) {
        const identities = this.db.prepare("SELECT id FROM runs WHERE json_extract(state, '$.acceptance.handoverId')=? LIMIT 2").all(input.handoverId);
        requireCondition(identities.length <= 1 && (!identities.length || identities[0].id === previous?.id), 'handover-identity-conflict', 'Known historical acceptance cannot create or mutate another active delivery');
      }
      if (this.kind === 'delivery' && replayAcceptance(previous, input)) {
        previous = this.read();
        requireCondition(isDeepStrictEqual(previous.controller, input.controller), 'wrong-owner', 'Only the current owner can reconcile an existing handover');
        requireCondition(sameReplayResources(previous, previous.executionResources ?? previous.resources, input.resources), 'bound-runtime-required', 'Acceptance replay requires the current execution resource binding');
        if (isFinished(previous)) return previous;
        const changedProcess = input.controllerClaim && !isDeepStrictEqual(previous.controllerClaim?.process, input.controllerClaim.process);
        if (previous.status === 'running') require('./project-ownership').assertCanonicalWriteScope(previous);
        if (changedProcess) {
          const revision = nextRevision(previous);
          previous.controllerClaim = input.controllerClaim;
          if (previous.controller.host === 'codex') require('./continuation-health').invalidateContinuation(previous, 'The controller process changed during acceptance recovery; observe native continuation');
          previous.revision = revision;
          previous.updatedAt = new Date().toISOString();
          this.save(previous, 'acceptance-reconciled');
        }
        return previous;
      }
      // The old stores' unfinished work waits for the user's decision before any new record is created (commitment 2).
      require('./old-store-gate').requireOldStoresSettled(this);
      text(input.controller?.host, 'controller.host');
      requireCondition(['claude', 'codex'].includes(input.controller.host), 'unsupported-host', 'Use a supported Windows host');
      text(input.controller.session, 'controller.session');
      text(input.authority, 'authority');
      text(input.objective, 'objective');
      require('./limits').validateLimits(input.limits ?? {});
      requireCondition(Array.isArray(input.tasks) && input.tasks.length > 0, 'empty-queue', 'An authorized finite queue is required');
      const ids = input.tasks.map(task => text(task.id, 'task.id'));
      requireCondition(new Set(ids).size === ids.length, 'invalid-queue', 'Task identities must be unique');
      requireCondition(!ids.includes(CLOSING_TARGET), 'invalid-queue', `The task identity ${CLOSING_TARGET} is reserved for the closing record`);
      const tasks = input.tasks.map(task => {
        text(task.title, 'task.title');
        text(task.agreement?.source, 'task.agreement.source');
        text(task.agreement?.outcome, 'task.agreement.outcome');
        const requires = task.requires ?? [];
        requireCondition(Array.isArray(requires) && requires.every(id => ids.includes(id) && id !== task.id), 'invalid-queue', 'Dependency is absent or self-referential');
        // Handover accepts a governing spec link only inside the agreement; one beside it would otherwise be dropped silently.
        requireCondition(this.kind !== 'delivery' || !Object.hasOwn(task, 'specReviewTaskId'), 'invalid-queue', `Task ${task.id} places specReviewTaskId outside its agreement; a governing spec link belongs in agreement.specReviewTaskId`);
        const kind = task.kind ?? 'code';
        requireCondition(['code', 'spec', 'docs', 'lore'].includes(kind), 'invalid-queue', 'Unknown task kind');
        const agreement = structuredClone(task.agreement);
        require('./review-model').reviewModelOverride(agreement);
        if (Object.hasOwn(agreement, 'spec')) require('./evidence').projectFile(this.root, text(agreement.spec, 'agreement.spec'));
        if (kind === 'code' && agreement.spec && agreement.specReviewed === true) {
          agreement.specReviewModelSha256 ??= null;
          requireCondition(agreement.specReviewModelSha256 === null || typeof agreement.specReviewModelSha256 === 'string' && /^[a-f0-9]{64}$/.test(agreement.specReviewModelSha256), 'invalid-request', 'A pre-reviewed spec model identity must be a SHA-256 digest');
          agreement.specSnapshot = require('./evidence').snapshot(this.root, [agreement.spec]);
          requireCondition(agreement.specSnapshot.files.every(file => file.sha256 !== null), 'missing-spec', 'A previously reviewed governing spec must exist');
        }
        return { id: task.id, title: task.title, agreement, requires, kind, status: 'pending', stage: kind === 'docs' ? 'documentation' : kind === 'lore' ? 'retrospective' : 'implementation', checks: [], reviews: [], findings: [], blocker: null };
      });
      const remaining = new Map(tasks.map(task => [task.id, task.requires.length]));
      const dependents = new Map(tasks.map(task => [task.id, []]));
      tasks.forEach(task => task.requires.forEach(dependency => dependents.get(dependency).push(task.id)));
      const available = tasks.filter(task => task.requires.length === 0).map(task => task.id);
      for (let index = 0; index < available.length; index++) {
        for (const dependent of dependents.get(available[index])) {
          remaining.set(dependent, remaining.get(dependent) - 1);
          if (remaining.get(dependent) === 0) available.push(dependent);
        }
      }
      requireCondition(available.length === tasks.length, 'invalid-queue', 'Queue contains a dependency cycle');
      if (this.kind === 'delivery') require('./spec-readiness').assertHandoverGovernance(this.root, tasks);
      if (context) requireReplaceableDelivery(context);
      else requireCondition(!previous || previous.status === 'complete' && previous.workers.every(worker => !workerIsActive(worker)), 'overlapping-run', 'An unfinished review context cannot be replaced');
      const now = new Date().toISOString();
      // Nothing in this release reads minorClosureAtFreshGate. Releases 4.0.0 to 4.0.2 judge a record without it by an earlier repair rule.
      const state = { schema: 1, kind: this.kind, id: this.contextId ?? randomUUID(), root: this.root, revision: 0, createdAt: now, updatedAt: now, objective: input.objective, authority: input.authority, controller: input.controller, publication: input.publication ?? { authorized: false }, limits: input.limits ?? {}, resourceMode: input.resourceMode ?? 'development', resources: input.resources ?? null, executionResources: input.resources ?? null, controllerClaim: input.controllerClaim ?? null, operationReservations: 1, dispatches: 0, status: 'running', docsGate: this.kind === 'delivery' && input.docsGate !== false, minorClosureAtFreshGate: true, tasks, workers: [], followups: [], continuation: null };
      if (this.kind === 'delivery') {
        require('./project-ownership').assertCanonicalWriteScope(state);
        state.handover = { authority: input.authority, revision: state.revision };
        state.acceptance = structuredClone(acceptanceInput(input));
      }
      else {
        delete state.controllerClaim;
        delete state.continuation;
        state.ownerObservation = input.ownerObservation;
        state.opening = { authority: input.authority, objective: input.objective, kind: input.tasks[0].kind, agreement: structuredClone(input.tasks[0].agreement), limits: structuredClone(input.limits ?? {}), resources: structuredClone(input.resources ?? null) };
      }
      // A Codex controller records its native goal as before; a Claude Code controller records no continuation outcome (commitment 11).
      if (this.kind === 'delivery' && input.mechanism !== undefined && input.controller.host === 'codex') state.continuation = require('./continuation-health').continuationForRequest(state, input.mechanism);
      this.save(state, 'created');
      this.db.prepare('INSERT INTO active VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET id=excluded.id').run(state.id);
      return state;
    });
  }

  // The kinds of the writes a run recorded between two revisions, both included.
  kindsBetween(id, from, to) {
    return metadata(this.db, id, { from, to }).map(entry => entry.kind);
  }

  update(actor, revision, kind, change, { recipientConfirmation = false } = {}) {
    return this.transaction(() => {
      const state = this.read();
      requireCondition(state !== null, 'missing-state', 'No active run');
      requireCondition(!isClosed(state), 'run-closed', 'A closed record is read-only');
      requireCondition(state.revision === revision, 'stale-state', 'Run changed; read current obligations before retrying');
      const owner = state.controller.session === actor?.session && state.controller.host === actor?.host;
      // Only the recipient's confirmation of a completed delivery's morning report may come from another admitted session.
      const confirming = recipientConfirmation && this.kind === 'delivery' && state.status === 'complete' && kind === 'report-delivered';
      requireCondition(owner || confirming, 'wrong-owner', 'Only the owning controller can change this run');
      const next = nextRevision(state);
      change(state);
      state.revision = next;
      state.updatedAt = new Date().toISOString();
      this.save(state, kind);
      return state;
    });
  }

  adopt(request, resources, dependencies) {
    return this.transaction(() => {
      const state = this.read();
      requireCondition(state, 'missing-state', 'No current run is available to adopt');
      requireCondition(!isClosed(state), 'run-closed', 'A closed record cannot be adopted');
      const last = state.adoption;
      if (state.id === request.runId && state.controller.host === request.actor?.host && state.controller.session === request.actor?.session && last?.observedRevision === request.revision && last.previousController.host === request.previousController?.host && last.previousController.session === request.previousController?.session && last.authority === request.authority) return state;
      const revision = nextRevision(state);
      require('./ownership').adoptState(state, request, resources, dependencies);
      state.revision = revision;
      state.updatedAt = new Date().toISOString();
      this.save(state, 'adopt');

      return state;
    });
  }
}

module.exports = { RUN_STORE_WAIT_MS, STORE_VERSION, STORE_VERSIONS, RunStore, RunError, overlayWorkerProgress, requireCondition, safeDirectory, storeFile, text };
