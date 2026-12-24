'use strict';

const { fixtureContinuation } = require('./fixtures/continuation');
const { leaveHotJournal } = require('./fixtures/hot-journal');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { execute } = require('../internal/runtime/cli');
const { overview } = require('../internal/runtime/run-overview');
const { STORE_VERSION, storeFile } = require('../internal/runtime/store');

const scratch = path.resolve(__dirname, '../.tmp/run-overview-tests');
const owner = { host: 'codex', session: 'original-owner' };
const ownerProcess = { pid: 5101, created: '100', name: 'codex.exe' };
const MIB = 1024 * 1024;

function project(t) {
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(scratch, 'case-')));
  t.after(() => { assert.equal(path.dirname(root), scratch); fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(root, '.nightshift/runs'), { recursive: true });

  return root;
}

async function delivery(t) {
  const root = project(t);
  const live = new Set([ownerProcess.pid]);
  const dependencies = { nativeOwner: () => ownerProcess, ownerAlive: process => live.has(process.pid) };
  const created = await execute(root, { action: 'handover', mechanism: fixtureContinuation(), objective: 'Report open work in Ready', authority: 'User agreed fixture delivery', controller: owner, limits: { maxDispatches: 5 }, tasks: [{ id: 'change', title: 'Change', agreement: { source: 'fixture user', outcome: 'Report open work' } }] }, dependencies);
  const call = request => execute(root, { actor: owner, revision: readState(root, created.id).revision, ...request }, dependencies);

  return { root, id: created.id, live, dependencies, call };
}

function database(root, kind = 'delivery') {
  return new DatabaseSync(storeFile(root, kind));
}

function readState(root, id) {
  const db = database(root);
  try { return JSON.parse(db.prepare('SELECT state FROM runs WHERE id=?').get(id).state); } finally { db.close(); }
}

// Writes a copy of a saved state under a new ID, as a record the overview reads but the runtime never selected.
function copyState(root, id, change = () => {}) {
  const state = { ...readState(root, id), id: randomUUID() };
  change(state);
  const db = database(root);
  try { db.prepare('INSERT INTO runs(id, revision, state) VALUES (?, ?, ?)').run(state.id, state.revision, JSON.stringify(state)); } finally { db.close(); }

  return state.id;
}

function replaceState(root, id, change) {
  const state = readState(root, id);
  change(state);
  const db = database(root);
  try { db.prepare('UPDATE runs SET state=? WHERE id=?').run(JSON.stringify(state), id); } finally { db.close(); }
}

// A review store built by hand at a chosen store version; overview reads only its header, its runs and the progress of their workers.
function reviewStore(root, { version = STORE_VERSION, states = [] } = {}) {
  const db = database(root, 'review');
  try {
    db.exec('CREATE TABLE runs (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL)');
    db.exec('CREATE TABLE worker_progress (run_id TEXT NOT NULL, worker_id TEXT NOT NULL, fields TEXT NOT NULL, PRIMARY KEY(run_id, worker_id))');
    for (const state of states) db.prepare('INSERT INTO runs(id, revision, state) VALUES (?, 0, ?)').run(state.id ?? randomUUID(), typeof state === 'string' ? state : JSON.stringify(state));
    db.exec(`PRAGMA user_version=${version}`);
  } finally { db.close(); }
}

function reviewState(root, overrides = {}) {
  return { schema: 1, kind: 'review', id: randomUUID(), root, revision: 0, updatedAt: '2026-10-19T12:00:00.000Z', objective: 'Assess a fixture change', controller: owner, status: 'running', resourceMode: 'development', workers: [], tasks: [{ id: 'review', status: 'pending' }], ...overrides };
}

const only = (result, store) => result.records.filter(record => record.store === store);

test('a running current delivery is reported and offered for adoption only once its former controller has ended', async t => {
  const f = await delivery(t);
  const live = overview(f.root, { dependencies: f.dependencies });
  assert.deepEqual(live.unavailable, []);
  const [record] = only(live, 'delivery');
  assert.deepEqual({ ...record, updatedAt: undefined }, { store: 'delivery', id: f.id, kind: 'delivery', status: 'running', objective: 'Report open work in Ready', updatedAt: undefined, current: true, stop: null, tasks: { complete: 0, total: 1 }, report: null, pickup: { offer: 'none', reason: 'controller-not-inactive', message: 'The exact former controller process is live or its inactivity is unknown' }, close: { offer: 'none', reason: 'controller-not-inactive', message: 'The exact former controller process is live or its inactivity is unknown' } });
  assert.equal(typeof record.updatedAt, 'string');
  f.live.delete(ownerProcess.pid);
  assert.deepEqual(only(overview(f.root, { dependencies: f.dependencies }), 'delivery')[0].pickup, { offer: 'adopt' });
  assert.equal(only(overview(f.root, { dependencies: { ownerAlive: () => null } }), 'delivery')[0].pickup.reason, 'controller-not-inactive');
  replaceState(f.root, f.id, state => { delete state.controllerClaim; });
  assert.deepEqual(only(overview(f.root, { dependencies: f.dependencies }), 'delivery')[0].pickup, { offer: 'none', reason: 'controller-activity-unknown', message: 'The running source has no usable controller claim; stop it through its owner or preserve the blocked run' });
});

test('a requester in the former controller\'s own Claude Code process is offered the running run, and one in another process is not', async t => {
  // Arrange
  const f = await delivery(t);
  const former = { host: 'claude', session: 'before-clear' };
  replaceState(f.root, f.id, state => { state.controller = former; state.resourceMode = 'bound'; state.controllerClaim = { ...state.controllerClaim, controller: former }; });
  const asked = context => only(overview(f.root, { context, dependencies: { ownerAlive: () => true } }), 'delivery')[0];
  const cleared = { host: 'claude', session: 'after-clear' };

  // Act
  const same = asked({ ...cleared, requesterProcess: ownerProcess });
  const refused = [asked(cleared), asked({ ...cleared, requesterProcess: { ...ownerProcess, created: '101' } }), asked({ ...cleared, host: 'codex', requesterProcess: ownerProcess })];

  // Assert
  assert.deepEqual([same.pickup, same.close, same.clearedOwner], [{ offer: 'adopt' }, { offer: 'close' }, true]);
  for (const record of refused) assert.deepEqual([record.pickup.reason, record.close.reason, Object.hasOwn(record, 'clearedOwner')], ['controller-not-inactive', 'controller-not-inactive', false]);
});

test('a worker with active or uncertain work blocks the offer until saved termination evidence accounts for it', async t => {
  const f = await delivery(t);
  await f.call({ action: 'stop', kind: 'user-stop', reason: 'User paused the fixture' });
  const helperProcess = { pid: 7101, created: '300', name: 'node.exe' };
  const terminationPath = '.nightshift/runs/fixture-worker-termination.json';
  replaceState(f.root, f.id, state => { state.workers = [{ id: 'worker', role: 'lead', status: 'running', phase: 'contained', helperProcess, terminationPath }]; state.tasks[0].status = 'complete'; });
  const live = new Set([helperProcess.pid]);
  const dependencies = { ownerAlive: process => live.has(process.pid) };
  const [active] = only(overview(f.root, { dependencies }), 'delivery');
  assert.deepEqual(active.tasks, { complete: 1, total: 1 });
  assert.deepEqual(active.pickup, { offer: 'none', reason: 'worker-activity-unknown', message: 'Worker worker has active or uncertain work; reconcile attributable termination before adoption' });
  live.delete(helperProcess.pid);
  assert.equal(only(overview(f.root, { dependencies }), 'delivery')[0].pickup.reason, 'worker-activity-unknown');
  fs.writeFileSync(path.join(f.root, terminationPath), JSON.stringify({ runId: f.id, workerId: 'worker', helperProcess, descendantsReclaimed: true, exitCode: 0, observedAt: '2026-11-01T12:00:00.000Z' }));
  assert.deepEqual(only(overview(f.root, { dependencies }), 'delivery')[0].pickup, { offer: 'adopt' });
});

test('routing names a record owned by this session and one no bound context can adopt', async t => {
  const f = await delivery(t);
  f.live.delete(ownerProcess.pid);
  const owned = only(overview(f.root, { context: owner, dependencies: f.dependencies }), 'delivery')[0];
  assert.deepEqual(owned.pickup, { offer: 'none', reason: 'owned-by-this-session', message: 'This session already owns the record' });
  const other = only(overview(f.root, { context: { host: 'claude', session: 'another' }, dependencies: f.dependencies }), 'delivery')[0];
  assert.equal(other.pickup.reason, 'no-retained-release');
  replaceState(f.root, f.id, state => { state.resourceMode = 'bound'; });
  assert.equal(only(overview(f.root, { dependencies: f.dependencies }), 'delivery')[0].pickup.reason, 'not-development');
});

test('every stopped record is reported with its stop, and a non-current one without pickup', async t => {
  const f = await delivery(t);
  await f.call({ action: 'stop', kind: 'user-stop', reason: 'User paused the fixture' });
  const stale = copyState(f.root, f.id);
  const records = only(overview(f.root, { dependencies: f.dependencies }), 'delivery');
  assert.deepEqual(records.map(record => record.id).sort(), [f.id, stale].sort());
  const current = records.find(record => record.id === f.id);
  assert.deepEqual(current.stop, { kind: 'user-stop', reason: 'User paused the fixture' });
  assert.deepEqual(current.pickup, { offer: 'adopt' });
  assert.deepEqual(records.find(record => record.id === stale).pickup, { offer: 'none', reason: 'not-current', message: 'Only the project\'s current unfinished delivery run can be adopted' });
});

test('a completed current delivery is reported only while its report awaits its recipient, and is offered that report', async t => {
  const f = await delivery(t);
  const report = '.nightshift/runs/reports/morning-report.md';
  replaceState(f.root, f.id, state => { state.status = 'complete'; state.handover = { authority: 'User handed over' }; state.closing = { ...state.closing, reportEvidence: { path: report, sha256: 'a'.repeat(64) }, reportDelivery: null }; });
  for (const context of [null, owner]) {
    const [record] = only(overview(f.root, { context, dependencies: f.dependencies }), 'delivery');
    assert.equal(record.status, 'complete');
    assert.equal(record.report, report);
    assert.deepEqual(record.pickup, { offer: 'present-report' });
  }
  replaceState(f.root, f.id, state => { delete state.closing.reportEvidence; });
  const [unrecorded] = only(overview(f.root, { dependencies: f.dependencies }), 'delivery');
  assert.equal(unrecorded.report, null);
  assert.deepEqual(unrecorded.pickup, { offer: 'none', reason: 'report-unrecorded', message: 'The delivery owes its morning report, but no saved report is recorded' });
  // This hand-edited completion was never recorded, so its closing outcome is not discharged: without a handover it owes no report
  // and is listed for its outcome alone, with no pickup.
  replaceState(f.root, f.id, state => { delete state.handover; });
  const [owesNoReport] = only(overview(f.root, { dependencies: f.dependencies }), 'delivery');
  assert.equal(owesNoReport.pickup, null);
  assert.notEqual(owesNoReport.outcome.outcome, 'discharged');
});

test('objectives and stop reasons are shortened as excerpts are, every stop kind is reported, and an absent task list counts as empty', async t => {
  const f = await delivery(t);
  for (const kind of ['resource-limit', 'adopted']) {
    replaceState(f.root, f.id, state => { state.objective = 'o'.repeat(201); state.status = 'stopped'; state.stop = { kind, reason: 'r'.repeat(200) }; delete state.tasks; });
    const [record] = only(overview(f.root, { dependencies: f.dependencies }), 'delivery');
    assert.equal(record.objective, 'o'.repeat(197) + '...');
    assert.deepEqual(record.stop, { kind, reason: 'r'.repeat(200) });
    assert.deepEqual(record.tasks, { complete: 0, total: 0 });
  }
  replaceState(f.root, f.id, state => { state.stop.reason = 'r'.repeat(201); });
  assert.equal(only(overview(f.root, { dependencies: f.dependencies }), 'delivery')[0].stop.reason, 'r'.repeat(197) + '...');
});

test('a running review context is reported without a pickup that a session could take', async t => {
  const root = project(t);
  const running = reviewState(root);
  reviewStore(root, { states: [running, reviewState(root, { status: 'complete' })] });
  const result = overview(root);
  assert.deepEqual(only(result, 'review').map(record => [record.id, record.kind, record.current, record.pickup.reason]), [[running.id, 'review', false, 'controller-activity-unknown']]);
  assert.equal(Object.hasOwn(result, 'compaction'), false);
});

test('a store with a surviving sidecar is read, and sidecars that survive without their store are unavailable as busy', async t => {
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const root = project(t);
    const state = reviewState(root);
    reviewStore(root, { states: [state] });
    fs.writeFileSync(storeFile(root, 'review') + suffix, '');
    const beside = overview(root);
    assert.deepEqual([beside.records.map(record => record.id), beside.unavailable], [[state.id], []], suffix);
    fs.rmSync(storeFile(root, 'review'));
    assert.deepEqual(overview(root), { records: [], unavailable: [{ store: 'review', code: 'run-overview-busy', message: 'A SQLite journal, WAL or shared-memory file survives without its store' }], notices: [], oldStore: null }, suffix);
  }
});

function rowRevisions(root, kind) {
  const db = new DatabaseSync(storeFile(root, kind), { readOnly: true });
  try { return db.prepare('SELECT id, revision FROM runs ORDER BY id').all().map(row => [row.id, row.revision]); } finally { db.close(); }
}

// A process stopped inside a large write leaves a hot rollback journal, which a read-only connection refuses. The read-only openers of
// the v4 stores let SQLite roll it back, so Ready and the release service's run lookups read the committed state instead of failing.
test('stores that an interrupted write left with a hot journal are read at their committed state', async t => {
  // Arrange
  const f = await delivery(t);
  const review = reviewState(f.root);
  reviewStore(f.root, { states: [review] });
  const committed = { delivery: rowRevisions(f.root, 'delivery'), review: rowRevisions(f.root, 'review') };
  for (const kind of ['delivery', 'review']) await leaveHotJournal(storeFile(f.root, kind));

  // Act
  const result = overview(f.root, { dependencies: f.dependencies });

  // Assert
  assert.deepEqual([result.unavailable, result.records.map(record => [record.store, record.id])], [[], [['delivery', f.id], ['review', review.id]]]);
  for (const kind of ['delivery', 'review']) {
    assert.equal(fs.existsSync(storeFile(f.root, kind) + '-journal'), false, kind);
    assert.deepEqual(rowRevisions(f.root, kind), committed[kind], kind);
  }

  // Act
  for (const kind of ['delivery', 'review']) await leaveHotJournal(storeFile(f.root, kind));
  const { readRun, readRunStore } = require('../internal/releases/service');
  const current = readRun(f.root);
  const records = readRunStore(f.root);

  // Assert
  assert.equal(current.id, f.id);
  assert.deepEqual(records.map(record => record.id), [f.id, review.id]);
  for (const kind of ['delivery', 'review']) assert.deepEqual(rowRevisions(f.root, kind), committed[kind], kind);
});

test('a missing store is left out, and unreadable stores are unavailable with their cause, never empty', async t => {
  const empty = project(t);
  assert.deepEqual(overview(empty), { records: [], unavailable: [], notices: [], oldStore: null });
  const future = project(t);
  reviewStore(future, { version: 99, states: [reviewState(future)] });
  assert.deepEqual(overview(future).unavailable.map(item => [item.code, item.message]), [['review-resource-state-unavailable', 'Unsupported review database version 99']]);
  for (const bad of [() => 'not json', root => JSON.stringify(reviewState(root, { status: 'paused' }))]) {
    const corrupt = project(t);
    reviewStore(corrupt, { states: [reviewState(corrupt), bad(corrupt)] });
    const result = overview(corrupt);
    assert.deepEqual([result.records, result.unavailable.map(item => item.code)], [[], ['run-overview-unavailable']]);
  }
});

test('current states over the read bound leave the store unavailable', async t => {
  const root = project(t);
  reviewStore(root, { states: ['x'.repeat(65 * MIB)] });
  const result = overview(root);
  assert.deepEqual(result.records, []);
  assert.deepEqual(result.unavailable, [{ store: 'review', code: 'run-overview-bound', message: 'Current run states exceed the 64 MiB overview bound' }]);
});

// A process that stops between creating a store file and committing its schema leaves a version-0 file with no tables. It holds no
// records, so Ready, the release service's run lookup and a retried handover read it as absent, as the store itself does.
test('store files that an interrupted first open left read as absent, and a handover then initializes the delivery store', async t => {
  // Arrange
  const root = project(t);
  for (const kind of ['delivery', 'review']) new DatabaseSync(storeFile(root, kind)).close();

  // Act
  const result = overview(root);
  const lookup = require('../internal/releases/service').readRun(root);
  const created = await execute(root, { action: 'handover', mechanism: fixtureContinuation(), objective: 'Work after an interrupted first open', authority: 'User agreed fixture delivery', controller: owner, tasks: [{ id: 'change', title: 'Change', agreement: { source: 'fixture user', outcome: 'Work' } }] }, { nativeOwner: () => ownerProcess, ownerAlive: () => true });

  // Assert
  assert.deepEqual(result.unavailable, [], 'Ready lists neither store as unavailable');
  assert.deepEqual(result.records, []);
  assert.equal(lookup, null, 'the release service finds no run');
  assert.equal(created.status, 'running');
});
