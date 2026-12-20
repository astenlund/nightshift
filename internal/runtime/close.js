'use strict';

// The administrative close of settled records (.nightshift/specs/close-settled-records.md, and .nightshift/specs/store-v4-cut.md
// commitments 7 and 14): close-manifest shows what closing drops and close records the user's approval, moving each member to the final
// status `closed` through its store's ordinary save path. A record whose evidence cannot be read, because it is lost or too large, can
// still be closed, and its closure names that evidence.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { RunError, requireCondition } = require('./errors');
const { workerIsActive } = require('./workers');
const { isClosed, isRecordStatus } = require('./statuses');
const { RUNS, SIDECARS, STORES } = require('./store-files');
const { HistoryReader } = require('./history-store');
const { MAX_TARGET_READ_BYTES, normalizeFollowups } = require('./backlog-targets');
const { MAX_VERIFIED_BODY_BYTES } = require('./artifact-hydration');
const { validReportDelivery } = require('./report-delivery');
const progress = require('./progress');

const MAX_MEMBERS = 20;
const MAX_REASON_BYTES = 1024;
// The user's reply, the closure record and the approval a close keeps are bounded so that one close stays a small write.
const MAX_AUTHORITY_BYTES = 4 * 1024;
const MAX_CLOSURE_BYTES = 64 * 1024;
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const STORE_ORDER = Object.freeze(['delivery', 'review']);

// --- Grammar ------------------------------------------------------------------------------------------------------------------

// One entry check for `members`: exactly {store, id}, store delivery or review, nonempty string id.
function validEntry(entry) {
  return Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry) && Object.keys(entry).sort().join(',') === 'id,store' && Object.hasOwn(STORES, entry.store) && typeof entry.id === 'string' && entry.id.length > 0;
}

const entryKey = entry => `${entry.store}\n${entry.id}`;
const byId = (left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);

function validateMembers(members) {
  requireCondition(Array.isArray(members) && members.length > 0 && members.length <= MAX_MEMBERS && members.every(validEntry) && new Set(members.map(entryKey)).size === members.length, 'migration-manifest-unavailable', `Close needs one to ${MAX_MEMBERS} distinct {store, id} members, store delivery or review`);

  return members.map(member => ({ store: member.store, id: member.id }));
}

// The same rule as executionResources() in internal/releases/entry.js: executionResources when the key is present, even when null.
function releaseIdentity(state) {
  const resources = Object.hasOwn(state, 'executionResources') ? state.executionResources : state.resources ?? null;

  return resources?.identity ?? null;
}

// --- Reading the stores -------------------------------------------------------------------------------------------------------

// The evidence a record's saved state references that cannot be read: each identity that is missing, past the bound of one read, or no
// longer matches its content, with nested references followed through the bodies that can be read. Each entry is {id, reason}.
function lostEvidence(database, state) {
  const lost = new Map();
  const seen = new Set();
  const walk = value => {
    if (value === null || typeof value !== 'object') return;
    if (!Object.hasOwn(value, '$artifact')) {
      for (const item of Array.isArray(value) ? value : Object.values(value)) walk(item);
      return;
    }
    const id = value.$artifact;
    if (typeof id !== 'string' || seen.has(id)) return;
    seen.add(id);
    const size = database.prepare('SELECT length(CAST(body AS BLOB)) AS bytes FROM artifacts WHERE id=?').get(id)?.bytes;
    if (size === undefined) return lost.set(id, { id, reason: 'missing' });
    if (size > MAX_VERIFIED_BODY_BYTES) return lost.set(id, { id, reason: 'too-large', bytes: size });
    const body = database.prepare('SELECT body FROM artifacts WHERE id=?').get(id)?.body;
    if (typeof body !== 'string' || createHash('sha256').update(body).digest('hex') !== id) return lost.set(id, { id, reason: 'changed' });
    try { walk(JSON.parse(body)); } catch { lost.set(id, { id, reason: 'unreadable' }); }
  };
  walk(state);

  return [...lost.values()].sort(byId);
}

// The evidence that the closing judgment refused to read under its evidence allowance. A body that close's own scan reads intact can
// still exceed that allowance, and the judgment names its identity only in its `evidence-bound` cause (artifactBody in
// artifact-hydration.js).
function judgmentLostEvidence(outcome) {
  const ids = (outcome?.causes ?? []).filter(entry => entry.code === 'evidence-bound').map(entry => /^Referenced evidence ([a-f0-9]{64}) /.exec(entry.message)?.[1]).filter(Boolean);

  return [...new Set(ids)].map(id => ({ id, reason: 'over-judgment-allowance' }));
}

// The lost evidence close's own scan finds, with each identity the judgment refused that the scan did not already name.
function mergeLost(scanned, judged) {
  const named = new Set(scanned.map(entry => entry.id));

  return [...scanned, ...judged.filter(entry => !named.has(entry.id))].sort(byId);
}

// A store whose file is absent with no sidecars holds no records; any other state that cannot be read is unreadable, never empty.
function readStore(root, store, memberIds = []) {
  const file = path.join(root, RUNS, STORES[store]);
  const exists = candidate => Boolean(fs.lstatSync(candidate, { throwIfNoEntry: false }));
  if (!exists(file)) return SIDECARS.some(suffix => exists(file + suffix)) ? { store, unreadable: 'A SQLite journal, WAL or shared-memory file survives without its store' } : { store, absent: true, states: [] };
  let database;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return { store, unreadable: 'The store is not an ordinary singly linked file' };
    database = new DatabaseSync(file, { readOnly: true });
    database.exec('PRAGMA busy_timeout=5000');
    // One read transaction holds the records, their closing outcomes and their evidence, so every member is judged at one revision.
    database.exec('BEGIN');
    const version = database.prepare('PRAGMA user_version').get().user_version;
    if (version !== require('./store').STORE_VERSION) return { store, unreadable: `Unsupported store version ${version}` };
    const states = [];
    for (const row of database.prepare('SELECT id, revision, state FROM runs').all()) {
      const state = JSON.parse(row.state);
      const kindMatches = store === 'review' ? state?.kind === 'review' : state?.kind === undefined || state?.kind === 'delivery';
      if (!(state?.schema === 1 && state.id === row.id && state.revision === row.revision && state.root === root && kindMatches && isRecordStatus(state.status) && Array.isArray(state.workers))) return { store, unreadable: `Record ${row.id} fails its state check` };
      states.push(require('./store').overlayWorkerProgress(database, state));
    }
    const members = states.filter(state => memberIds.includes(state.id));
    const outcomes = new Map();
    const complete = store === 'delivery' ? members.filter(state => state.status === 'complete') : [];
    if (complete.length) for (const [id, entry] of require('./delivery-outcome').readOutcomes(database, root, { ids: complete.map(state => state.id), inTransaction: true }).byId) if (entry.judgment) outcomes.set(id, entry.judgment);
    const lost = new Map(members.map(state => [state.id, mergeLost(lostEvidence(database, state), judgmentLostEvidence(outcomes.get(state.id)))]));

    return { store, absent: false, states, file, outcomes, lost };
  } catch (error) {
    return { store, unreadable: error?.message ?? String(error) };
  } finally {
    if (database?.isTransaction) database.exec('ROLLBACK');
    database?.close();
  }
}

function historyState(root, store, id, revision) {
  const database = new DatabaseSync(path.join(root, RUNS, STORES[store]), { readOnly: true });
  try {
    const row = new HistoryReader(database, id).text(revision);
    requireCondition(row, 'migration-store-unavailable', `History of ${id} lacks revision ${revision}`);

    return JSON.parse(row.state);
  } finally { database.close(); }
}

// The member record the approval a closed member's closure names recorded for it.
function approvedRecord(read, state, member) {
  const database = new DatabaseSync(read.file, { readOnly: true });
  try {
    const row = database.prepare('SELECT body FROM artifacts WHERE id=?').get(state.closure.approval ?? '');
    requireCondition(row && createHash('sha256').update(row.body).digest('hex') === state.closure.approval, 'migration-store-unavailable', `The approval recorded by the closure of ${state.id} cannot be read`);
    const record = JSON.parse(row.body).records?.find(entry => entry.store === member.store && entry.id === member.id);
    requireCondition(record, 'migration-store-unavailable', `The approval recorded by the closure of ${state.id} does not name it`);

    return record;
  } finally { database.close(); }
}

// --- Projection ---------------------------------------------------------------------------------------------------------------

function findingCounts(state) {
  const { settled } = require('./lifecycle');
  const findings = [...state.tasks.flatMap(task => task.findings ?? []), ...(state.closing?.docs?.findings ?? []), ...(state.closing?.carriedFindings ?? [])];
  const counts = { pendingClosure: 0, pendingRepair: 0, pendingRepairRequired: 0, unverified: 0, pendingDisposition: 0 };
  for (const finding of findings.filter(item => !settled(item) || item.pendingClosure)) {
    if (finding.pendingClosure) counts.pendingClosure++;
    else if (finding.disposition === 'implement' && !finding.repaired) {
      counts.pendingRepair++;
      if (finding.obligation?.classification === 'required') counts.pendingRepairRequired++;
    } else if (!finding.validation || finding.validation.verdict === 'unverified') counts.unverified++;
    else counts.pendingDisposition++;
  }

  return counts;
}

function reportFacts(state) {
  if (!state.handover) return { owed: false, recorded: false, delivered: false, path: null, savedHash: null };
  const evidence = state.closing?.reportEvidence ?? null;
  const delivered = Boolean(evidence) && validReportDelivery(state, evidence.sha256);

  return { owed: require('./creation-consistency').reportAwaitsRecipient(state), recorded: Boolean(evidence), delivered, path: evidence?.path ?? null, savedHash: evidence?.sha256 ?? null };
}

// The authoritative member: exactly these keys. A complete delivery also carries `drops`, its closing outcome and the causes the close
// drops, and every member names the evidence it references that cannot be read, which the user's approval binds.
function projectMember(store, state, reconciles, outcome = null, lost = []) {
  const member = {
    store, id: state.id, revision: state.revision, status: state.status, objective: state.objective ?? null, stop: state.stop ?? null, hold: state.hold ?? null,
    identity: releaseIdentity(state),
    workers: state.workers.map(worker => ({ id: worker?.id ?? null, status: worker?.status ?? null, active: workerIsActive(worker), reconciles: reconciles.get(worker?.id) ?? null })),
    incompleteTasks: state.tasks.filter(task => task.status !== 'complete').map(task => ({ id: task.id, title: task.title ?? null, stage: task.stage ?? null })),
    findings: findingCounts(state),
    followups: (state.followups ?? []).filter(item => item.status !== 'resolved'),
    lostEvidence: lost,
  };
  if (store === 'delivery') {
    const report = reportFacts(state);
    member.closing = { stage: require('./lifecycle').closingStage(state), report: { recorded: report.recorded, delivered: report.delivered, path: report.path } };
    if (state.status === 'complete' && outcome) {
      const { UNAUTHENTICATED } = require('./delivery-outcome');
      member.drops = { outcome: outcome.outcome, causes: outcome.causes.map(entry => entry.message), ...(outcome.outcome === UNAUTHENTICATED ? { note: 'Its evidence could not be authenticated; closing drops the completion as recorded' } : {}) };
    }
  }

  return member;
}

// --- Eligibility --------------------------------------------------------------------------------------------------------------

function sameClosure(state, request) {
  return isClosed(state) && state.closure?.manifestHash === request?.manifestHash && state.closure?.authority === request?.authority && state.closure?.reason === request?.reason;
}

// The status and adoption-evidence part of close eligibility, worded for close. close, close-manifest, status and Ready's close offer
// share it. A complete delivery is judged by its closing outcome (`value`, from delivery-outcome.js): one that is held, unauthenticated
// or unavailable closes as a stopped record does, with no owner liveness check. A discharged one needs no close unless its morning
// report still awaits its recipient, which blocks the next handover; the close then waives that report, as status directs.
function closeVerdict(state, dependencies, value = null) {
  if (state.status === 'complete') {
    const { DISCHARGED } = require('./delivery-outcome');
    const reportOwed = value?.outcome === DISCHARGED && require('./creation-consistency').reportAwaitsRecipient(state);
    if (!value || value.outcome === DISCHARGED && !reportOwed) return { code: 'close-not-needed', message: `Record ${state.id} is complete and holds nothing back; nothing is left to close` };
  }
  if (isClosed(state)) return { code: 'run-closed', message: `Record ${state.id} is already closed` };
  // A later release closes a run that its own release cannot close, through the same takeover rule after /clear (commitment 12).
  const verdict = require('./ownership').adoptionEligibility(state, {}, dependencies);
  if (!verdict.eligible) {
    const message = verdict.code === 'worker-activity-unknown' ? `${verdict.message.replace(/; reconcile attributable termination before adoption$/, '')}; reconcile or prove that worker's termination before the close` : verdict.message.replace(/adoption|adopted/g, 'close');

    return { code: verdict.code, message };
  }

  return { eligible: true, workers: verdict.workers };
}

function eligibility(read, state, ownerAlive, requester) {
  const outcome = state.status === 'complete' ? read.outcomes?.get(state.id) ?? null : null;
  const verdict = closeVerdict(state, { ownerAlive, requester }, outcome);
  if (!verdict.eligible) return { ...verdict, outcome };

  return { eligible: true, outcome, reconciles: new Map(verdict.workers.filter(evidence => workerIsActive(state.workers.find(worker => worker.id === evidence.workerId) ?? {})).map(evidence => [evidence.workerId, evidence])) };
}

// --- Manifest -----------------------------------------------------------------------------------------------------------------

function normalizeChoice(root, member, state, choice, targetBudget) {
  requireCondition(choice && typeof choice === 'object' && !Array.isArray(choice), 'migration-decision-unavailable', `Close choice for ${member.store} ${member.id} is missing`);
  requireCondition(choice.report && typeof choice.report === 'object' && !Array.isArray(choice.report) && typeof choice.report.kind === 'string', 'migration-decision-unavailable', `Report choice for ${member.id} must be a {kind} object`);
  const report = member.store === 'delivery' ? reportFacts(state) : { owed: false, delivered: false, savedHash: null };
  const valid = member.store === 'review' || !state.handover ? 'none' : report.delivered ? 'already-delivered' : 'waived';
  requireCondition(choice.report.kind === valid, 'migration-decision-unavailable', `Report choice for ${member.id} must be ${valid}`);
  const followups = normalizeFollowups(root, member.id, state.followups, choice.followups, targetBudget);

  return { store: member.store, id: member.id, report: { kind: choice.report.kind, sha256: report.savedHash ?? null }, followups };
}

// Computes the manifest from what the stores hold now. `ownerAlive` answers process liveness; close passes one that replays results
// inspected before the write lock, so nothing is inspected while it is held.
function computeManifest(root, request, ownerAlive, { requireChoices = false, requester = null } = {}) {
  const members = validateMembers(request.members);
  requireCondition(request.acknowledgedRecords === undefined || Array.isArray(request.acknowledgedRecords) && request.acknowledgedRecords.length === 0, 'migration-decision-unavailable', 'Close no longer takes acknowledgedRecords: no release guard names records for it');
  const reads = new Map(STORE_ORDER.map(store => [store, readStore(root, store, members.filter(member => member.store === store).map(member => member.id))]));
  const records = [];
  const ineligible = [];
  const states = new Map();
  for (const member of members) {
    const read = reads.get(member.store);
    if (read.unreadable) {
      ineligible.push({ ...member, code: 'migration-store-unavailable', message: read.unreadable });
      records.push({ store: member.store, id: member.id });
      continue;
    }
    const state = read.states.find(candidate => candidate.id === member.id);
    if (!state) {
      ineligible.push({ ...member, code: 'migration-run-unavailable', message: `No ${member.store} record ${member.id} exists` });
      records.push({ store: member.store, id: member.id });
      continue;
    }
    if (sameClosure(state, request)) {
      // Already closed by this approval: projected from what the approval recorded for it, so an identical retry reproduces the approved
      // manifest. Its choices are still normalized from the revision it was approved at.
      const approved = approvedRecord(read, state, member);
      requireCondition(approved.revision === state.closure.previousRevision, 'migration-manifest-stale', `The closure of ${state.id} names revision ${state.closure.previousRevision} as its predecessor, but its approval records revision ${approved.revision}`);
      states.set(entryKey(member), { state: historyState(root, member.store, state.id, state.closure.previousRevision), closed: state });
      records.push(approved);
      continue;
    }
    const verdict = eligibility(read, state, ownerAlive, requester);
    states.set(entryKey(member), { state, verdict, lost: read.lost.get(state.id) ?? [] });
    if (!verdict.eligible) ineligible.push({ ...member, code: verdict.code, message: verdict.message });
    records.push(projectMember(member.store, state, new Map([...(verdict.reconciles ?? new Map())].map(([id, evidence]) => [id, evidence.kind])), verdict.outcome, read.lost.get(state.id) ?? []));
  }
  let choices = null;
  if (request.choices !== undefined || requireChoices) {
    const supplied = request.choices;
    requireCondition(Array.isArray(supplied) && supplied.length === members.length && supplied.every(choice => validEntry({ store: choice?.store, id: choice?.id })) && new Set(supplied.map(choice => entryKey(choice))).size === members.length && members.every(member => supplied.some(choice => entryKey(choice) === entryKey(member))), 'migration-decision-unavailable', 'Close choices must cover each member exactly once');
    const targetBudget = { bytes: 0, maximum: MAX_TARGET_READ_BYTES, cache: new Map() };
    choices = members.map(member => {
      const held = states.get(entryKey(member));
      if (!held) return { store: member.store, id: member.id, report: null };

      return normalizeChoice(root, member, held.state, supplied.find(choice => entryKey(choice) === entryKey(member)), targetBudget);
    });
  }
  const approval = { schema: 2, members, records, choices };
  requireCondition(Buffer.byteLength(JSON.stringify(progress.canonical(approval))) <= MAX_MANIFEST_BYTES, 'migration-manifest-unavailable', 'The close approval exceeds 8 MiB; close fewer records at a time');
  const hash = choices && ineligible.length === 0 ? progress.fingerprint(approval) : null;

  return { schema: 2, members, records, ineligible, choices, hash, approval, states, reads };
}

function publicManifest(manifest) {
  const { approval, states, reads, ...visible } = manifest;

  return visible;
}

// --- Close --------------------------------------------------------------------------------------------------------------------

function requireCloseRequest(request, context) {
  requireCondition(typeof request.authority === 'string' && request.authority.trim() && Buffer.byteLength(request.authority) <= MAX_AUTHORITY_BYTES, 'migration-authority-required', 'Close needs the user\'s exact final reply, at most 4 KiB');
  requireCondition(typeof request.reason === 'string' && request.reason.trim() && Buffer.byteLength(request.reason) <= MAX_REASON_BYTES, 'close-reason-required', 'Close needs the user\'s reason in their own words, at most 1 KiB');
  requireCondition(progress.HASH.test(request.manifestHash ?? ''), 'migration-manifest-unavailable', 'Close needs the approved manifest hash');
  requireCondition(context, 'migration-admission-required', 'Close requires current administrative admission');
  requireCondition(request.actor?.host === context.host && request.actor?.session === context.session, 'migration-authority-required', 'Close actor differs from the admitted session');
}

// Liveness inspected once before any store transaction, then replayed inside it: an identity not inspected is uncertain (null).
function recordingLiveness(base) {
  const results = new Map();
  const key = owner => JSON.stringify(owner ?? null);

  return {
    inspect: (owner, cwd) => {
      const value = base(owner, cwd);
      results.set(key(owner), value);
      return value;
    },
    replay: owner => (results.has(key(owner)) ? results.get(key(owner)) : null),
  };
}

function storeHandle(root, store) {
  const { RunStore } = require('./store');

  return new RunStore(root, store === 'review' ? { review: true } : {});
}

function closeState(state, closure, reconciles) {
  const closed = structuredClone(state);
  closed.status = 'closed';
  closed.closure = closure;
  for (const worker of closed.workers) if (reconciles.has(worker.id)) worker.status = 'stopped';
  closed.revision = state.revision + 1;
  closed.updatedAt = closure.recordedAt;

  return closed;
}

function writeStore(root, store, request, context, liveness, dependencies, requester) {
  const handle = storeHandle(root, store);
  try {
    return handle.transaction(() => {
      const manifest = computeManifest(root, request, liveness.replay, { requireChoices: true, requester });
      requireCondition(manifest.ineligible.length === 0, manifest.ineligible[0]?.code, manifest.ineligible.map(item => `${item.store} ${item.id}: ${item.message}`).join('. '));
      requireCondition(manifest.hash === request.manifestHash, 'migration-manifest-stale', 'The approved manifest differs from the current stores or choices');
      dependencies.afterRecompute?.(store);
      const body = JSON.stringify(progress.canonical(manifest.approval));
      const approval = createHash('sha256').update(body).digest('hex');
      handle.db.prepare('INSERT OR IGNORE INTO artifacts VALUES (?, ?)').run(approval, body);
      const closed = [];
      for (const member of manifest.members.filter(entry => entry.store === store).sort(byId)) {
        const held = manifest.states.get(entryKey(member));
        if (held.closed) {
          closed.push({ store, id: member.id, closure: held.closed.closure, written: false });
          continue;
        }
        // The record is read as it is stored, without its evidence bodies, so lost or oversized evidence cannot refuse the close.
        const state = handle.read(member.id, { hydrate: false });
        requireCondition(state && state.revision === held.state.revision, 'migration-manifest-stale', `Record ${member.id} changed after the manifest was computed`);
        const reconciledWorkers = [...held.verdict.reconciles].map(([id, evidence]) => ({ id, previousStatus: state.workers.find(worker => worker.id === id).status, evidence: { kind: evidence.kind } })).sort(byId);
        const closure = { authority: request.authority, reason: request.reason, manifestHash: request.manifestHash, approval, reconciledWorkers, previousStatus: state.status, previousRevision: state.revision, recordedAt: new Date().toISOString(), actor: { host: context.host, session: context.session }, lostEvidence: held.lost };
        requireCondition(Buffer.byteLength(JSON.stringify(progress.canonical(closure))) <= MAX_CLOSURE_BYTES, 'migration-closure-bound', `The closure for ${member.id} exceeds 64 KiB; give a shorter reply or reason`);
        handle.save(closeState(state, closure, held.verdict.reconciles), 'close', { keepReferences: true });
        closed.push({ store, id: member.id, closure, written: true });
      }
      // Close never commits a closed record the creation gate could not count discharged: the gate's own judgment of each written member
      // runs inside this transaction, which a refusal rolls back.
      const written = closed.filter(entry => entry.written).map(entry => entry.id);
      if (store === 'delivery' && written.length > 0) {
        const judgments = require('./creation-consistency').judgeRecords(handle, written);
        for (const id of written) {
          const judged = judgments.get(id);
          requireCondition(judged.discharged, 'close-judgment-unavailable', `The creation gate would not count the closed record ${id} discharged${judged.failure ? ` (${judged.failure.message})` : ''}; nothing was closed in this store`);
        }
      }
      // Fixtures probe a write that passed every check without committing it.
      dependencies.beforeCommit?.(store);

      return closed;
    });
  } finally { handle.close(); }
}

function close(root, request, context, dependencies = {}) {
  requireCloseRequest(request, context);
  root = fs.realpathSync.native(root);
  const liveness = recordingLiveness(dependencies.ownerAlive ?? require('../releases/processes').ownerAlive);
  const requester = requesterOf(root, context, dependencies);
  // Inspection pass outside the lock; its manifest is not trusted, only the liveness it recorded.
  computeManifest(root, request, liveness.inspect, { requireChoices: true, requester });
  const stores = STORE_ORDER.filter(store => request.members.some(member => member?.store === store));
  const results = [];
  const committed = [];
  for (const store of stores) {
    try {
      results.push(...writeStore(root, store, request, context, liveness, dependencies, requester));
      committed.push(store);
    } catch (error) {
      if (committed.length && error instanceof RunError) throw new RunError(error.code, `${error.message}. Already committed: ${committed.join(', ')} store members; retry the identical request, or read each member's status and present a new manifest for the members not yet closed`);
      throw error;
    }
  }

  return { state: 'closed', manifestHash: request.manifestHash, members: results.map(({ written, ...entry }) => entry) };
}

// The requesting session with its own process, which the takeover rule after /clear compares with a former controller's claim.
function requesterOf(root, context, dependencies) {
  if (!context?.host || !context.session) return null;
  // The release service observed the requester's process when it admitted the operation.
  if (context.requesterProcess) return { host: context.host, session: context.session, process: context.requesterProcess };
  const observed = require('./ownership').observeController(root, { host: context.host, session: context.session }, dependencies);

  return observed.process ? { host: context.host, session: context.session, process: observed.process } : null;
}

function closeManifest(root, request, context, dependencies = {}) {
  root = fs.realpathSync.native(root);

  return publicManifest(computeManifest(root, request, dependencies.ownerAlive ?? require('../releases/processes').ownerAlive, { requester: requesterOf(root, context, dependencies) }));
}

module.exports = { close, closeManifest, closeVerdict, lostEvidence, releaseIdentity };
