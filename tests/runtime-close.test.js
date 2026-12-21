'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { execute } = require('../internal/runtime/cli');
const { RunStore, storeFile } = require('../internal/runtime/store');
const { close, closeManifest } = require('../internal/runtime/close');
const { overview } = require('../internal/runtime/run-overview');
const { reportNotice } = require('../internal/runtime/lifecycle');
const { BOUNDS, creationAssessment } = require('../internal/runtime/creation-consistency');
const { IDENTITY } = require('../internal/runtime/settled-verdicts');
const { Registry } = require('../internal/releases/registry');
const { assertAction } = require('../internal/runtime/lifecycle');
const { handleHook } = require('../internal/runtime/hook');
const { awaitWorker } = require('../internal/runtime/wait');
const { assertQuiescent } = require('../internal/setup');
const { fixtureContinuation } = require('./fixtures/continuation');
const { leaveHotJournal } = require('./fixtures/hot-journal');
const { completeReflection } = require('./fixtures/completion');

const scratch = path.resolve(__dirname, '../.tmp/runtime-close');
const owner = { host: 'codex', session: 'former-owner' };
const ownerProcess = { pid: 7101, created: '100', name: 'codex.exe' };
const closer = { host: 'claude', session: 'closing-session' };

function fixture(t) {
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(scratch, 'case-')));
  t.after(() => { assert.equal(path.dirname(root), scratch); fs.rmSync(root, { recursive: true, force: true }); });
  const live = new Set([ownerProcess.pid]);
  const dependencies = { nativeOwner: () => ownerProcess, ownerAlive: process => live.has(process?.pid) };
  const registryRoot = path.join(root, 'registry');
  new Registry(registryRoot, { create: true }).close();
  const context = { store: registryRoot, host: closer.host, session: closer.session };
  const call = async (request, selector = {}) => {
    const store = new RunStore(root, selector.reviewContextId ? { review: true } : {});
    try {
      const state = store.read(selector.reviewContextId);
      return await execute(root, { actor: state.controller, revision: state.revision, ...selector, ...request }, dependencies);
    } finally { store.close(); }
  };

  return { root, live, dependencies, context, call };
}

async function delivery(f, overrides = {}) {
  return execute(f.root, { action: 'handover', mechanism: fixtureContinuation(), objective: 'Fixture delivery to close', authority: 'User agreed fixture delivery', controller: owner, tasks: [{ id: 'change', title: 'Change', agreement: { source: 'fixture user', outcome: 'Fixture outcome' } }], ...overrides }, f.dependencies);
}

async function review(f) {
  return execute(f.root, { action: 'open-review', reviewContextId: randomUUID(), controller: owner, kind: 'code', authority: 'Explicit standalone revision', objective: 'Fixture review to close', agreement: { source: 'fixture user', outcome: 'Fixture outcome' } }, f.dependencies);
}

function readState(root, store, id) {
  const handle = new RunStore(root, store === 'review' ? { review: true } : {});
  try { return handle.read(id, { hydrate: false }); } finally { handle.close(); }
}

function historyOf(root, store, id) {
  const handle = new RunStore(root, store === 'review' ? { review: true } : {});
  try { return handle.history(id); } finally { handle.close(); }
}

// Every member's single valid choice: the report kind its record allows and every pending follow-up dismissed.
function choicesFor(manifest) {
  return manifest.records.map(record => ({ store: record.store, id: record.id, report: { kind: record.store === 'review' ? 'none' : record.closing.report.delivered ? 'already-delivered' : 'waived' }, followups: record.followups.map(item => ({ id: item.id, disposition: 'dismissed' })) }));
}

function approve(f, members, extra = {}) {
  const proposal = closeManifest(f.root, { members, ...extra }, f.context, f.dependencies);
  const choices = choicesFor(proposal);
  const manifest = closeManifest(f.root, { members, choices, ...extra }, f.context, f.dependencies);

  return { manifest, request: { members, choices, ...extra, manifestHash: manifest.hash, authority: 'Yes, close them as shown', reason: 'The work is settled', actor: closer } };
}

const without = (state, keys) => Object.fromEntries(Object.entries(state).filter(([key]) => !keys.includes(key)));

// A store write through the ordinary update path, so the current row and its history stay consistent.
function update(f, change, store = 'delivery', id = undefined) {
  const handle = new RunStore(f.root, store === 'review' ? { review: true } : {});
  try {
    const state = handle.read(id);
    return handle.update(state.controller, state.revision, 'fixture', change);
  } finally { handle.close(); }
}

// A copy of RunStore as a runtime without the closed guard would load it: its statuses module treats nothing as closed.
function olderRunStore() {
  const storePath = require.resolve('../internal/runtime/store');
  const statusesPath = require.resolve('../internal/runtime/statuses');
  const saved = { store: require.cache[storePath], statuses: require.cache[statusesPath] };
  delete require.cache[storePath];
  require.cache[statusesPath] = { id: statusesPath, filename: statusesPath, loaded: true, exports: { ...require(statusesPath), isClosed: () => false, isFinished: state => state?.status === 'complete' } };
  try { return require(storePath).RunStore; } finally {
    require.cache[storePath] = saved.store;
    require.cache[statusesPath] = saved.statuses;
  }
}

function olderUpdate(f, change) {
  const OlderStore = olderRunStore();
  const older = new OlderStore(f.root);
  try {
    const state = older.read();
    older.update(owner, state.revision, 'followup', change);
  } finally { older.close(); }
}

function assess(f) {
  const handle = new RunStore(f.root);
  try { return handle.transaction(() => creationAssessment(handle)); } finally { handle.close(); }
}

// The keys a close changes on its member; every other key of the record stays as it was.
const CLOSE_KEYS = ['status', 'closure', 'revision', 'updatedAt'];

test('a stopped delivery closes with one close revision, an approval artifact and unchanged content; an identical retry writes nothing', async t => {
  const f = fixture(t);
  const created = await delivery(f);
  await f.call({ action: 'followup', item: { id: 'later', context: 'Pending decision', recommendation: 'Ask later' } });
  await f.call({ action: 'stop', kind: 'user-stop', reason: 'User paused' });
  update(f, state => { state.userDecisions = [{ id: 'decision', condition: { kind: 'closing-hold' }, inputs: { files: [{ path: 'src.js', sha256: null }], digest: 'recorded' }, authority: 'User accepted it', reason: 'Fixture', revision: state.revision + 1 }]; });
  const before = readState(f.root, 'delivery', created.id);
  const { manifest, request } = approve(f, [{ store: 'delivery', id: created.id }]);
  assert.equal(manifest.ineligible.length, 0);
  assert.ok(manifest.hash);
  assert.deepEqual(Object.keys(manifest.records[0]).sort(), ['closing', 'findings', 'followups', 'hold', 'id', 'identity', 'incompleteTasks', 'lostEvidence', 'objective', 'revision', 'status', 'stop', 'store', 'workers']);
  assert.deepEqual(manifest.records[0].lostEvidence, []);
  const result = close(f.root, request, f.context, f.dependencies);
  assert.equal(result.state, 'closed');
  const after = readState(f.root, 'delivery', created.id);
  assert.equal(after.status, 'closed');
  assert.equal(after.revision, before.revision + 1);
  assert.equal(after.updatedAt, after.closure.recordedAt);
  assert.equal(after.closure.previousStatus, 'stopped');
  assert.equal(after.closure.previousRevision, before.revision);
  assert.deepEqual(after.closure.actor, closer);
  assert.deepEqual(after.closure.lostEvidence, []);
  assert.deepEqual(without(after, CLOSE_KEYS), without(before, CLOSE_KEYS));
  assert.deepEqual(after.userDecisions, before.userDecisions);
  assert.equal(after.userDecisions.length, 1);
  const entries = historyOf(f.root, 'delivery', created.id);
  assert.equal(entries.filter(entry => entry.kind === 'close').length, 1);
  const db = new DatabaseSync(storeFile(f.root, 'delivery'), { readOnly: true });
  try { assert.ok(db.prepare('SELECT 1 FROM artifacts WHERE id=?').get(after.closure.approval)); } finally { db.close(); }
  const again = close(f.root, request, f.context, f.dependencies);
  assert.equal(again.state, 'closed');
  assert.equal(readState(f.root, 'delivery', created.id).revision, after.revision);
});

test('the close write saves the gate\'s verdict on the closed record, which freezes its close row', async t => {
  // Arrange: a delivery closed by the user.
  const f = fixture(t);
  const closed = await delivery(f);
  await f.call({ action: 'stop', kind: 'user-stop', reason: 'User paused' });
  const { request } = approve(f, [{ store: 'delivery', id: closed.id }]);
  close(f.root, request, f.context, f.dependencies);
  const db = new DatabaseSync(storeFile(f.root, 'delivery'));
  try {
    const closeRow = db.prepare("SELECT revision FROM history WHERE run_id=? AND kind='close'").get(closed.id).revision;
    assert.deepEqual({ ...db.prepare('SELECT revision, outcome FROM settled_verdicts WHERE run_id=?').get(closed.id) }, { revision: closeRow, outcome: 'discharged' });

    // Act and assert
    assert.throws(() => db.prepare('UPDATE history SET kind=kind WHERE run_id=? AND revision=?').run(closed.id, closeRow), /verdicted-run/, 'rewrite');
    assert.throws(() => db.prepare('DELETE FROM history WHERE run_id=? AND revision=?').run(closed.id, closeRow), /verdicted-run/, 'deletion');
  } finally { db.close(); }
});

test('a running review context with an ended owner closes', async t => {
  const f = fixture(t);
  const opened = await review(f);
  f.live.delete(ownerProcess.pid);
  const { request } = approve(f, [{ store: 'review', id: opened.id }]);
  close(f.root, request, f.context, f.dependencies);
  const after = readState(f.root, 'review', opened.id);
  assert.equal(after.status, 'closed');
  assert.equal(after.closure.previousStatus, 'running');
});

test('a manifest spanning both stores closes in one call, and resumes by identical retry after a failed review transaction', async t => {
  const f = fixture(t);
  const created = await delivery(f);
  await f.call({ action: 'stop', kind: 'user-stop', reason: 'User paused' });
  const opened = await review(f);
  f.live.delete(ownerProcess.pid);
  const members = [{ store: 'delivery', id: created.id }, { store: 'review', id: opened.id }];
  const { request } = approve(f, members);
  let fail = true;
  const failing = { ...f.dependencies, afterRecompute: store => { if (store === 'review' && fail) { fail = false; throw new (require('../internal/runtime/errors').RunError)('fixture-failure', 'Simulated review transaction failure'); } } };
  assert.throws(() => close(f.root, request, f.context, failing), error => error.code === 'fixture-failure' && /Already committed: delivery/.test(error.message));
  assert.equal(readState(f.root, 'delivery', created.id).status, 'closed');
  assert.equal(readState(f.root, 'review', opened.id).status, 'running');
  const resumed = close(f.root, request, f.context, f.dependencies);
  assert.equal(resumed.members.length, 2);
  assert.equal(readState(f.root, 'review', opened.id).status, 'closed');
  const spanning = closeManifest(f.root, { members, choices: request.choices }, f.context, f.dependencies);
  assert.equal(spanning.ineligible.length, 2);
});

test('close refuses complete, closed, absent and malformed members with their codes', async t => {
  const f = fixture(t);
  const created = await delivery(f);
  await f.call({ action: 'stop', kind: 'user-stop', reason: 'User paused' });
  const absent = closeManifest(f.root, { members: [{ store: 'delivery', id: 'no-such-record' }, { store: 'review', id: created.id }] }, f.context, f.dependencies);
  assert.deepEqual(absent.ineligible.map(item => item.code), ['migration-run-unavailable', 'migration-run-unavailable']);
  assert.equal(absent.hash, null);
  for (const members of [[], [{ store: 'other', id: 'x' }], [{ store: 'delivery', id: '' }], [{ store: 'delivery', id: created.id }, { store: 'delivery', id: created.id }], [{ store: 'delivery', id: created.id, extra: 1 }]]) {
    assert.throws(() => closeManifest(f.root, { members }, f.context, f.dependencies), { code: 'migration-manifest-unavailable' });
  }
  const { request } = approve(f, [{ store: 'delivery', id: created.id }]);
  assert.throws(() => close(f.root, { ...request, reason: '' }, f.context, f.dependencies), { code: 'close-reason-required' });
  assert.throws(() => close(f.root, { ...request, reason: 'x'.repeat(1025) }, f.context, f.dependencies), { code: 'close-reason-required' });
  assert.throws(() => close(f.root, { ...request, authority: '' }, f.context, f.dependencies), { code: 'migration-authority-required' });
  assert.throws(() => close(f.root, { ...request, authority: 'x'.repeat(4097) }, f.context, f.dependencies), { code: 'migration-authority-required' });
  assert.throws(() => close(f.root, request, null, f.dependencies), { code: 'migration-admission-required' });
  assert.equal(readState(f.root, 'delivery', created.id).status, 'stopped');
  assert.throws(() => closeManifest(f.root, { members: request.members, choices: [{ ...request.choices[0], report: 'waived' }] }, f.context, f.dependencies), { code: 'migration-decision-unavailable' });
  assert.throws(() => closeManifest(f.root, { members: request.members, choices: [{ ...request.choices[0], report: { kind: 'none' } }] }, f.context, f.dependencies), { code: 'migration-decision-unavailable' });
  assert.throws(() => closeManifest(f.root, { members: request.members, choices: [] }, f.context, f.dependencies), { code: 'migration-decision-unavailable' });
  close(f.root, request, f.context, f.dependencies);
  const closed = closeManifest(f.root, { members: request.members }, f.context, f.dependencies);
  assert.equal(closed.ineligible[0].code, 'run-closed');
  assert.throws(() => close(f.root, { ...request, reason: 'A different reason' }, f.context, f.dependencies), { code: 'run-closed' });
});

test('a member of an unreadable store and an oversized approval are refused with their own codes', async t => {
  const f = fixture(t);
  const opened = await review(f);
  const large = await execute(f.root, { action: 'open-review', reviewContextId: randomUUID(), controller: owner, kind: 'code', authority: 'Explicit standalone revision', objective: 'x'.repeat(8 * 1024 * 1024 + 1), agreement: { source: 'fixture user', outcome: 'Fixture outcome' } }, f.dependencies);
  assert.throws(() => closeManifest(f.root, { members: [{ store: 'review', id: large.id }] }, f.context, f.dependencies), error => error.code === 'migration-manifest-unavailable' && /exceeds 8 MiB/.test(error.message));
  // A review store deleted by hand while its journal survives is unreadable, never empty.
  const file = storeFile(f.root, 'review');
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
  fs.writeFileSync(file + '-journal', '');
  const blocked = closeManifest(f.root, { members: [{ store: 'review', id: opened.id }] }, f.context, f.dependencies);
  assert.deepEqual([blocked.ineligible[0].code, blocked.ineligible[0].message], ['migration-store-unavailable', 'A SQLite journal, WAL or shared-memory file survives without its store']);
});

// A process stopped inside a large write leaves a hot rollback journal, which a read-only connection refuses. The close manifest and
// setup's quiescence check let SQLite roll it back, so they judge the committed records instead of reporting the store unavailable.
test('stores that an interrupted write left with a hot journal still yield a close manifest and pass setup quiescence', async t => {
  // Arrange
  const f = fixture(t);
  const created = await delivery(f);
  await f.call({ action: 'stop', kind: 'user-stop', reason: 'User paused' });
  const opened = await review(f);
  const members = [{ store: 'delivery', id: created.id }, { store: 'review', id: opened.id }];
  const before = closeManifest(f.root, { members }, f.context, f.dependencies);
  for (const store of ['delivery', 'review']) await leaveHotJournal(storeFile(f.root, store));

  // Act
  const manifest = closeManifest(f.root, { members }, f.context, f.dependencies);

  // Assert
  assert.deepEqual([manifest.records.map(record => record.id), manifest.ineligible.map(item => item.code)], [[created.id, opened.id], ['controller-not-inactive']]);
  assert.deepEqual([manifest.records, manifest.ineligible], [before.records, before.ineligible]);
  for (const store of ['delivery', 'review']) assert.equal(fs.existsSync(storeFile(f.root, store) + '-journal'), false, store);

  // Act and Assert
  await leaveHotJournal(storeFile(f.root, 'delivery'));
  assert.doesNotThrow(() => assertQuiescent(f.root));
  assert.equal(readState(f.root, 'delivery', created.id).status, 'stopped');
});

test('close takes no acknowledged records, since no release guard names any', async t => {
  const f = fixture(t);
  const created = await delivery(f);
  await f.call({ action: 'stop', kind: 'user-stop', reason: 'User paused' });
  const opened = await review(f);
  const members = [{ store: 'delivery', id: created.id }];
  assert.throws(() => closeManifest(f.root, { members, acknowledgedRecords: [{ store: 'review', id: opened.id }] }, f.context, f.dependencies), error => error.code === 'migration-decision-unavailable' && /acknowledgedRecords/.test(error.message));
  // An empty list, which an earlier caller may still send, changes nothing.
  assert.ok(closeManifest(f.root, { members, choices: choicesFor(closeManifest(f.root, { members }, f.context, f.dependencies)), acknowledgedRecords: [] }, f.context, f.dependencies).hash);
});

test('a changed member revision stales the approval', async t => {
  const f = fixture(t);
  const created = await delivery(f);
  await f.call({ action: 'stop', kind: 'user-stop', reason: 'User paused' });
  const { request } = approve(f, [{ store: 'delivery', id: created.id }]);
  await f.call({ action: 'followup', item: { id: 'new', context: 'Arrived after approval', recommendation: 'Decide' } });
  assert.throws(() => close(f.root, request, f.context, f.dependencies), { code: 'migration-decision-unavailable' });
  const refreshed = approve(f, [{ store: 'delivery', id: created.id }]).request;
  await f.call({ action: 'hold', authority: 'User holds', reason: 'Hold' });
  assert.throws(() => close(f.root, refreshed, f.context, f.dependencies), { code: 'migration-manifest-stale' });
});

// Saves a morning report file and records it on the active delivery, optionally with the recipient's delivery.
function savedReport(f, { delivered = false } = {}) {
  const report = '.nightshift/runs/reports/fixture.md';
  fs.mkdirSync(path.join(f.root, '.nightshift/runs/reports'), { recursive: true });
  fs.writeFileSync(path.join(f.root, report), '# Fixture report\n');
  update(f, current => { for (const task of current.tasks) task.status = 'complete'; });
  return (async () => {
    await f.call({ action: 'retrospective', evidence: 'Fixture retrospective' });
    await f.call({ action: 'report', path: report });
    if (delivered) await f.call({ action: 'report-delivered', authority: 'User read it' });
  })();
}

const hook = (f, event) => handleHook({ cwd: f.root, session_id: owner.session, hook_event_name: event });

test('a closed delivery with a saved report owes no notice, and SessionStart, Stop and Interrupt write nothing', async t => {
  for (const delivered of [false, true]) {
    const f = fixture(t);
    const created = await delivery(f);
    await f.call({ action: 'followup', item: { id: 'later', context: 'Pending decision', recommendation: 'Ask later' } });
    await savedReport(f, { delivered });
    await f.call({ action: 'stop', kind: 'user-stop', reason: 'User paused' });
    const stopped = readState(f.root, 'delivery', created.id);
    assert.notEqual(reportNotice(stopped), null);
    const { manifest, request } = approve(f, [{ store: 'delivery', id: created.id }]);
    assert.equal(manifest.choices[0].report.kind, delivered ? 'already-delivered' : 'waived');
    close(f.root, request, f.context, f.dependencies);
    const closed = readState(f.root, 'delivery', created.id);
    assert.equal(reportNotice(closed), null);
    const start = hook(f, 'SessionStart');
    assert.doesNotMatch(start.hookSpecificOutput.additionalContext, /morning report/);
    assert.deepEqual(hook(f, 'Stop'), {});
    assert.deepEqual(hook(f, 'Interrupt'), {});
    assert.equal(readState(f.root, 'delivery', created.id).revision, closed.revision);
  }
});

test('a closing-record import on a closed delivery with triage evidence is refused by the lifecycle check, and wait returns on a closed run', async t => {
  const f = fixture(t);
  const created = await delivery(f);
  await f.call({ action: 'stop', kind: 'user-stop', reason: 'User paused' });
  close(f.root, approve(f, [{ store: 'delivery', id: created.id }]).request, f.context, f.dependencies);
  const state = readState(f.root, 'delivery', created.id);
  state.closing = { ...state.closing, triageEvidence: 'Fixture triage' };
  for (const action of ['review', 'validate']) assert.throws(() => assertAction(state, { action, taskId: '#closing' }), { code: 'run-closed' });
  const polling = { ...state, workers: [{ id: 'polling', role: 'lead', status: 'running', taskId: 'change' }] };
  const observed = await awaitWorker({ root: f.root, read: () => polling }, { workerId: 'polling', timeoutMs: 0 });
  assert.equal(observed.reason, 'run-stopped');
});

test('a closed record refuses every lifecycle action and store write, reports a closed brief and owes no notice or checkpoint', async t => {
  const f = fixture(t);
  const created = await delivery(f);
  await f.call({ action: 'followup', item: { id: 'later', context: 'Pending decision', recommendation: 'Ask later' } });
  await f.call({ action: 'stop', kind: 'user-stop', reason: 'User paused' });
  const { request } = approve(f, [{ store: 'delivery', id: created.id }]);
  close(f.root, request, f.context, f.dependencies);
  await assert.rejects(f.call({ action: 'adopt', authority: 'a', previousController: owner, actor: closer }), { code: 'run-closed' });
  for (const action of [{ action: 'followup', item: { id: 'x', context: 'c', recommendation: 'r' } }, { action: 'resolve-followup', followupId: 'later', evidence: 'done' }, { action: 'hold', authority: 'a', reason: 'r' }, { action: 'stop', kind: 'user-stop', reason: 'r' }, { action: 'resume', authority: 'a' }, { action: 'retrospective', evidence: 'e' }]) {
    await assert.rejects(f.call(action), { code: 'run-closed' });
  }
  const state = readState(f.root, 'delivery', created.id);
  assert.equal(reportNotice(state), null);
  const handle = new RunStore(f.root);
  try { assert.throws(() => handle.update(owner, state.revision, 'probe', () => {}), { code: 'run-closed' }); } finally { handle.close(); }
  const status = await execute(f.root, { action: 'status', actor: owner }, f.dependencies);
  assert.equal(status.status, 'closed');
  assert.deepEqual(status.next, []);
  assert.equal(status.closure.reason, 'The work is settled');
  assert.equal(Object.hasOwn(status, 'acceptanceCheckpoint'), false);
  assert.throws(() => require('../internal/runtime/ownership').adoptState(state, { actor: closer, previousController: owner, authority: 'Adopt it', runId: state.id, revision: state.revision }, null), { code: 'run-closed' });
});

test('the creation gate counts a closed selection discharged and replaceable, also after a later status-preserving revision', async t => {
  const f = fixture(t);
  const created = await delivery(f);
  await f.call({ action: 'stop', kind: 'user-stop', reason: 'User paused' });
  close(f.root, approve(f, [{ store: 'delivery', id: created.id }]).request, f.context, f.dependencies);
  const handle = new RunStore(f.root);
  try {
    const gate = handle.transaction(() => creationAssessment(handle));
    assert.equal(gate.replaceable, true);
    assert.equal(gate.reportPending, false);
  } finally { handle.close(); }
  // An older runtime has no closed guard: it appends a status-preserving follow-up revision after the close row.
  olderUpdate(f, current => { current.followups.push({ id: 'older', context: 'Older runtime write', recommendation: 'None', status: 'pending' }); });
  const reread = readState(f.root, 'delivery', created.id);
  assert.equal(reread.status, 'closed');
  assert.notEqual(historyOf(f.root, 'delivery', created.id).at(-1).kind, 'close');
  assert.equal(assess(f).replaceable, true);
  const next = await delivery(f, { objective: 'A new delivery after the close' });
  assert.equal(next.status, 'running');
  // The closed delivery is now a nonselected record, and the gate still counts it discharged.
  await f.call({ action: 'stop', kind: 'user-stop', reason: 'User paused the new delivery' });
  assert.equal(assess(f).current.id, next.id);
});

test('the creation gate does not count a closed status discharged without its matching close row', async t => {
  // A closed status written by an ordinary consistent revision, with no close row at closure.previousRevision + 1.
  const f = fixture(t);
  await delivery(f);
  await f.call({ action: 'stop', kind: 'user-stop', reason: 'User paused' });
  olderUpdate(f, current => {
    current.closure = { authority: 'Hand-written', reason: 'No close row', manifestHash: 'e'.repeat(64), approval: 'f'.repeat(64), reconciledWorkers: [], previousStatus: 'stopped', previousRevision: current.revision - 1, recordedAt: current.updatedAt, actor: closer };
    current.status = 'closed';
  });
  // The closed selection is named, and the verdict its write saved gives the cause.
  const id = readState(f.root, 'delivery').id;
  const refusal = error => error.code === 'delivery-consistency-unavailable' && error.message.includes(`Delivery ${id} is unauthenticated.`);
  const cause = root => withVerdict(root, id).causes.map(entry => entry.message);
  assert.throws(() => assess(f), refusal);
  assert.deepEqual(cause(f.root), ['Its close row does not count it discharged']);

  // A close row whose closure differs from the current one.
  const g = fixture(t);
  const second = await delivery(g);
  await g.call({ action: 'stop', kind: 'user-stop', reason: 'User paused' });
  close(g.root, approve(g, [{ store: 'delivery', id: second.id }]).request, g.context, g.dependencies);
  assert.equal(assess(g).replaceable, true);
  olderUpdate(g, current => { current.closure = { ...current.closure, reason: 'Changed after the close row' }; });
  assert.equal(readState(g.root, 'delivery', second.id).status, 'closed');
  assert.throws(() => assess(g), error => error.code === 'delivery-consistency-unavailable' && error.message.includes(`Delivery ${second.id} is unauthenticated.`));
  assert.deepEqual(withVerdict(g.root, second.id).causes.map(entry => entry.message), ['Its close row does not count it discharged']);
});

// The outcome and causes of the verdict saved on a record.
function withVerdict(root, id) {
  const db = new DatabaseSync(storeFile(root, 'delivery'), { readOnly: true });
  try {
    const row = db.prepare('SELECT outcome, causes FROM settled_verdicts WHERE run_id=?').get(id);
    return { outcome: row.outcome, causes: JSON.parse(row.causes) };
  } finally { db.close(); }
}

test('Ready omits closed records and offers close beside a pickup refusal', async t => {
  const f = fixture(t);
  const opened = await review(f);
  f.live.delete(ownerProcess.pid);
  const before = overview(f.root, { dependencies: f.dependencies });
  const record = before.records.find(item => item.id === opened.id);
  assert.deepEqual(record.close, { offer: 'close' });
  close(f.root, approve(f, [{ store: 'review', id: opened.id }]).request, f.context, f.dependencies);
  const after = overview(f.root, { dependencies: f.dependencies });
  assert.equal(after.records.some(item => item.id === opened.id), false);
});

test('a contained worker with a valid termination file is reconciled by close, after which the delivery is replaceable and setup is quiescent', async t => {
  const f = fixture(t);
  const created = await delivery(f);
  await f.call({ action: 'stop', kind: 'user-stop', reason: 'User paused' });
  const helperProcess = { pid: 7201, created: '300', name: 'node.exe' };
  const terminationPath = '.nightshift/runs/fixture-worker-termination.json';
  update(f, current => { current.workers.push({ id: 'worker', role: 'lead', status: 'running', phase: 'contained', helperProcess, terminationPath }); });
  const members = [{ store: 'delivery', id: created.id }];
  f.live.add(helperProcess.pid);
  const active = closeManifest(f.root, { members }, f.context, f.dependencies);
  assert.equal(active.ineligible[0].code, 'worker-activity-unknown');
  assert.equal(active.ineligible[0].message, 'Worker worker has active or uncertain work; reconcile or prove that worker\'s termination before the close');
  assert.doesNotMatch(active.ineligible[0].message, /adoption/);
  const offered = overview(f.root, { dependencies: f.dependencies }).records.find(item => item.id === created.id);
  assert.equal(offered.close.reason, 'worker-activity-unknown');
  assert.equal(offered.close.message, active.ineligible[0].message);
  assert.throws(() => assertQuiescent(f.root), { code: 'active-writer' });
  f.live.delete(helperProcess.pid);
  fs.writeFileSync(path.join(f.root, terminationPath), JSON.stringify({ runId: created.id, workerId: 'worker', helperProcess, descendantsReclaimed: true, exitCode: 0, observedAt: '2026-11-01T12:00:00.000Z' }));
  const { manifest, request } = approve(f, members);
  assert.equal(manifest.records[0].workers[0].reconciles, 'contained-termination');
  const before = readState(f.root, 'delivery', created.id);
  close(f.root, request, f.context, f.dependencies);
  const after = readState(f.root, 'delivery', created.id);
  assert.deepEqual(after.closure.reconciledWorkers, [{ id: 'worker', previousStatus: 'running', evidence: { kind: 'contained-termination' } }]);
  assert.equal(after.workers[0].status, 'stopped');
  assert.deepEqual(without({ ...after, workers: after.workers.map(worker => ({ ...worker, status: undefined })) }, CLOSE_KEYS), without({ ...before, workers: before.workers.map(worker => ({ ...worker, status: undefined })) }, CLOSE_KEYS));
  assert.equal(assess(f).replaceable, true);
  assert.doesNotThrow(() => assertQuiescent(f.root));
  // An identical retry projects the closed member from its approved revision with reconciles from its closure, inspecting nothing.
  const noInspection = { ...f.dependencies, ownerAlive: () => { throw new Error('No liveness inspection on a retry'); } };
  const { actor, ...retryRequest } = request;
  const retry = closeManifest(f.root, retryRequest, f.context, noInspection);
  assert.equal(retry.hash, request.manifestHash);
  assert.deepEqual(retry.records, manifest.records);
  assert.equal(retry.records[0].workers[0].reconciles, 'contained-termination');
  assert.equal(close(f.root, request, f.context, noInspection).state, 'closed');
  assert.equal(readState(f.root, 'delivery', created.id).revision, after.revision);
});

test('close and Ready judge a reserved worker on the phase it reported since, so a dead helper past its reservation refuses the close', async t => {
  const f = fixture(t);
  const created = await delivery(f);
  await f.call({ action: 'stop', kind: 'user-stop', reason: 'User paused' });
  const helperProcess = { pid: 7301, created: '400', name: 'node.exe' };
  update(f, current => { current.workers.push({ id: 'operation', role: 'operation', status: 'starting', phase: 'reserved', helperProcess, terminationPath: '.nightshift/runs/operations/operation/termination.json' }); });
  const members = [{ store: 'delivery', id: created.id }];
  // Control: a helper that ended while its run still reads reserved never launched, so close reconciles the worker.
  const { manifest, request } = approve(f, members);
  assert.equal(manifest.records[0].workers[0].reconciles, 'pre-launch-helper-ended');
  // The helper then reported preparation, which writes only the worker's progress and no revision, before it ended.
  const handle = new RunStore(f.root);
  try { handle.recordProgress(created.id, 'operation', { phase: 'preparing' }); } finally { handle.close(); }
  const message = 'Worker operation has active or uncertain work; reconcile or prove that worker\'s termination before the close';
  const refused = closeManifest(f.root, { members }, f.context, f.dependencies);
  assert.deepEqual([refused.ineligible[0]?.code, refused.ineligible[0]?.message], ['worker-activity-unknown', message]);
  const offered = overview(f.root, { dependencies: f.dependencies }).records.find(item => item.id === created.id);
  assert.deepEqual([offered.close.reason, offered.close.message], ['worker-activity-unknown', message]);
  assert.equal(offered.pickup.reason, 'worker-activity-unknown');
  // The approval given before that progress cannot close the record either: the write judges the same worker.
  assert.throws(() => close(f.root, request, f.context, f.dependencies), error => error.code === 'worker-activity-unknown' && error.message.includes(message));
  assert.equal(readState(f.root, 'delivery', created.id).status, 'stopped');
});

test('a discharged complete delivery whose lost report still awaits its recipient closes with the report waived, freeing the next handover', async t => {
  const f = fixture(t);
  const withholdReply = (root, request, dependencies) => (request.action === 'report-delivered' ? execute(root, { action: 'inspect' }, dependencies) : execute(root, request, dependencies));
  await execute(f.root, { action: 'handover', handoverId: randomUUID(), controller: owner, authority: 'Explicit fixture handover', objective: 'Reflect without proposals', mechanism: fixtureContinuation(), tasks: [{ id: 'reflection', title: 'Reflection', kind: 'lore', agreement: { source: 'Fixture user', outcome: 'Reflect without instruction proposals' } }] }, f.dependencies);
  const completed = await completeReflection(f.root, owner, withholdReply, f.dependencies);
  assert.equal(completed.status, 'complete');
  fs.rmSync(path.join(f.root, completed.closing.reportEvidence.path));
  assert.deepEqual([assess(f).reportPending, assess(f).replaceable], [true, false]);
  const members = [{ store: 'delivery', id: completed.id }];
  const proposal = closeManifest(f.root, { members }, f.context, f.dependencies);
  assert.deepEqual(proposal.ineligible, []);
  assert.equal(proposal.records[0].drops.outcome, 'discharged');
  // The record allows only the waiver of its report.
  assert.throws(() => closeManifest(f.root, { members, choices: [{ store: 'delivery', id: completed.id, report: { kind: 'already-delivered' }, followups: [] }] }, f.context, f.dependencies), { code: 'migration-decision-unavailable' });
  const { manifest, request } = approve(f, members);
  assert.equal(manifest.choices[0].report.kind, 'waived');
  close(f.root, request, f.context, f.dependencies);
  assert.equal(readState(f.root, 'delivery', completed.id).closure.previousStatus, 'complete');
  assert.deepEqual([assess(f).reportPending, assess(f).replaceable], [false, true]);
});

test('a complete delivery whose current state is past the input bound closes, and the next handover does not judge it again', async t => {
  // Arrange: a completed delivery whose verdict an earlier rule saved, under an input bound narrower than its current state, as a long
  // delivery's state can outgrow the 64 MiB bound. Its judgment cannot read its latest history row, so it is unavailable.
  const f = fixture(t);
  const saved = BOUNDS.input;
  t.after(() => { BOUNDS.input = saved; });
  await execute(f.root, { action: 'handover', handoverId: randomUUID(), controller: owner, authority: 'Explicit fixture handover', objective: 'Reflect without proposals', mechanism: fixtureContinuation(), tasks: [{ id: 'reflection', title: 'Reflection', kind: 'lore', agreement: { source: 'Fixture user', outcome: 'Reflect without instruction proposals' } }] }, f.dependencies);
  const completed = await completeReflection(f.root, owner, execute, f.dependencies);
  const db = new DatabaseSync(storeFile(f.root, 'delivery'));
  try { db.prepare("UPDATE settled_verdicts SET rule='settled-record-verdict-3'").run(); } finally { db.close(); }
  BOUNDS.input = 1;
  const members = [{ store: 'delivery', id: completed.id }];
  const { manifest, request } = approve(f, members);
  assert.equal(manifest.records[0].drops.outcome, 'unavailable');

  // Act
  const result = close(f.root, request, f.context, f.dependencies);

  // Assert: the close saved a discharged verdict on its close row, so the next handover reads that verdict and starts new work.
  assert.equal(result.state, 'closed');
  const closeRow = historyOf(f.root, 'delivery', completed.id).at(-1);
  assert.equal(closeRow.kind, 'close');
  assert.deepEqual(currentVerdict(f.root, completed.id), { outcome: 'discharged', revision: closeRow.revision });
  const next = await delivery(f, { objective: 'A new delivery after the close' });
  assert.equal(next.status, 'running');
  assert.notEqual(next.id, completed.id);
});

// The outcome and revision of the verdict this runtime's rule saved on a record.
function currentVerdict(root, id) {
  const db = new DatabaseSync(storeFile(root, 'delivery'), { readOnly: true });
  try { return { ...db.prepare('SELECT outcome, revision FROM settled_verdicts WHERE run_id=? AND rule=?').get(id, IDENTITY.rule) }; } finally { db.close(); }
}

test('the closure names intact evidence that the closing judgment refused to read under its evidence allowance', async t => {
  const f = fixture(t);
  await execute(f.root, { action: 'handover', handoverId: randomUUID(), controller: owner, authority: 'Explicit fixture handover', objective: 'Reflect without proposals', mechanism: fixtureContinuation(), tasks: [{ id: 'reflection', title: 'Reflection', kind: 'lore', agreement: { source: 'Fixture user', outcome: 'Reflect without instruction proposals' } }] }, f.dependencies);
  const completed = await completeReflection(f.root, owner, execute, f.dependencies);
  // A closing check of a project large enough that its snapshot exceeds the judgment's 8 MiB allowance, though not the 64 MiB bound of
  // one read: its further declared paths name no file, so the snapshot records them as missing, as it records any missing path.
  const name = 'd'.repeat(5000);
  const paths = ['README.md', ...Array.from({ length: Math.ceil(9 * 1024 * 1024 / name.length) }, (_, index) => `inventory/${name}-${index}.txt`)];
  const checking = { ...f.dependencies, information: pid => ({ found: true, pid, created: 'fixture-helper', name: 'node.exe' }), runContained: async (_executable, _args, options) => {
    options.onFinished({ code: 0, descendantsReclaimed: true });
    return { code: 0, stdout: '', stderr: '', descendantsReclaimed: true };
  } };
  await execute(f.root, { action: 'check', taskId: '#closing', actor: owner, revision: completed.revision, check: { name: 'large project', executable: process.execPath, args: ['--version'], paths, timeoutMs: 5000 } }, checking);
  const db = new DatabaseSync(storeFile(f.root, 'delivery'), { readOnly: true });
  let large;
  try { large = db.prepare('SELECT id, length(CAST(body AS BLOB)) AS bytes FROM artifacts ORDER BY bytes DESC LIMIT 1').get(); } finally { db.close(); }
  assert.ok(large.bytes > 8 * 1024 * 1024 && large.bytes < 64 * 1024 * 1024, `The snapshot body is ${large.bytes} bytes`);
  const members = [{ store: 'delivery', id: completed.id }];
  const { manifest, request } = approve(f, members);
  assert.equal(manifest.records[0].drops.outcome, 'unavailable');
  assert.deepEqual(manifest.records[0].drops.causes, [`Referenced evidence ${large.id} exceeds the judgment's read allowance`]);
  const lost = [{ id: large.id, reason: 'over-judgment-allowance' }];
  assert.deepEqual(manifest.records[0].lostEvidence, lost);
  close(f.root, request, f.context, f.dependencies);
  assert.deepEqual(readState(f.root, 'delivery', completed.id).closure.lostEvidence, lost);
});

test('close refuses a mismatched actor and admits a complete record without a completion row as unauthenticated', async t => {
  const f = fixture(t);
  const created = await delivery(f);
  await f.call({ action: 'stop', kind: 'user-stop', reason: 'User paused' });
  const members = [{ store: 'delivery', id: created.id }];
  const { request } = approve(f, members);
  assert.throws(() => close(f.root, { ...request, actor: { host: 'codex', session: closer.session } }, f.context, f.dependencies), { code: 'migration-authority-required' });
  assert.throws(() => close(f.root, { ...request, actor: owner }, f.context, f.dependencies), { code: 'migration-authority-required' });
  // A complete record with no recorded completion row cannot be authenticated, so close admits it and names that in what it drops.
  update(f, current => { current.status = 'complete'; });
  const unauthenticated = closeManifest(f.root, { members }, f.context, f.dependencies);
  assert.deepEqual(unauthenticated.ineligible, []);
  assert.equal(unauthenticated.records[0].drops.outcome, 'unauthenticated');
  assert.match(unauthenticated.records[0].drops.causes.join(' '), /no recorded completion row/);
});

test('manifest members count findings by category, for a delivery and a review context', async t => {
  const f = fixture(t);
  const opened = await review(f);
  const finding = (id, extra) => ({ id, severity: 'important', consequence: 'c', evidence: 'e', required: true, validation: { verdict: 'confirmed' }, ...extra });
  update(f, current => {
    current.tasks[0].findings = [
      finding('lead:required', { disposition: 'implement', repaired: false, obligation: { classification: 'required' } }),
      finding('lead:optional', { disposition: 'implement', repaired: false, obligation: { classification: 'optional' } }),
      finding('lead:closing', { disposition: 'implement', repaired: true, pendingClosure: true, obligation: { classification: 'required' } }),
      finding('lead:unvalidated', { validation: null }),
      finding('lead:undisposed', {}),
      finding('lead:settled', { disposition: 'skip' }),
    ];
  }, 'review', opened.id);
  f.live.delete(ownerProcess.pid);
  const manifest = closeManifest(f.root, { members: [{ store: 'review', id: opened.id }] }, f.context, f.dependencies);
  assert.deepEqual(Object.keys(manifest.records[0]).sort(), ['findings', 'followups', 'hold', 'id', 'identity', 'incompleteTasks', 'lostEvidence', 'objective', 'revision', 'status', 'stop', 'store', 'workers']);
  assert.deepEqual(manifest.records[0].findings, { pendingClosure: 1, pendingRepair: 2, pendingRepairRequired: 1, unverified: 1, pendingDisposition: 1 });
});

test('Ready offers close for a stopped delivery that its pickup refuses as not current', async t => {
  const f = fixture(t);
  const created = await delivery(f);
  await f.call({ action: 'stop', kind: 'user-stop', reason: 'User paused' });
  const db = new DatabaseSync(storeFile(f.root, 'delivery'));
  let copy;
  try {
    const state = JSON.parse(db.prepare('SELECT state FROM runs WHERE id=?').get(created.id).state);
    copy = { ...state, id: randomUUID() };
    db.prepare('INSERT INTO runs(id, revision, state) VALUES (?, ?, ?)').run(copy.id, copy.revision, JSON.stringify(copy));
  } finally { db.close(); }
  const record = overview(f.root, { dependencies: f.dependencies }).records.find(item => item.id === copy.id);
  assert.equal(record.pickup.reason, 'not-current');
  assert.deepEqual(record.close, { offer: 'close' });
});

test('close refuses report choices its record does not allow, and inspect shows the closure', async t => {
  const f = fixture(t);
  const opened = await review(f);
  f.live.delete(ownerProcess.pid);
  const members = [{ store: 'review', id: opened.id }];
  for (const kind of ['waived', 'already-delivered']) {
    assert.throws(() => closeManifest(f.root, { members, choices: [{ store: 'review', id: opened.id, report: { kind }, followups: [] }] }, f.context, f.dependencies), { code: 'migration-decision-unavailable' });
  }
  const before = readState(f.root, 'review', opened.id);
  const { request } = approve(f, members);
  close(f.root, request, f.context, f.dependencies);
  const after = readState(f.root, 'review', opened.id);
  assert.deepEqual(without(after, CLOSE_KEYS), without(before, CLOSE_KEYS));
  assert.equal(after.updatedAt, after.closure.recordedAt);
  const db = new DatabaseSync(storeFile(f.root, 'review'), { readOnly: true });
  try { assert.ok(db.prepare('SELECT 1 FROM artifacts WHERE id=?').get(after.closure.approval)); } finally { db.close(); }
  const inspected = await execute(f.root, { action: 'inspect', reviewContextId: opened.id }, f.dependencies);
  assert.equal(inspected.closure.reason, 'The work is settled');

  const g = fixture(t);
  const created = await delivery(g);
  await savedReport(g, { delivered: true });
  await g.call({ action: 'stop', kind: 'user-stop', reason: 'User paused' });
  const deliveryMembers = [{ store: 'delivery', id: created.id }];
  for (const kind of ['waived', 'none']) {
    assert.throws(() => closeManifest(g.root, { members: deliveryMembers, choices: [{ store: 'delivery', id: created.id, report: { kind }, followups: [] }] }, g.context, g.dependencies), { code: 'migration-decision-unavailable' });
  }
});

test('a stopped record still carrying a closure closes again through a fresh manifest', async t => {
  const f = fixture(t);
  const created = await delivery(f);
  await f.call({ action: 'stop', kind: 'user-stop', reason: 'User paused' });
  close(f.root, approve(f, [{ store: 'delivery', id: created.id }]).request, f.context, f.dependencies);
  // An older runtime without the closed guard writes the record back to stopped, keeping its closure.
  olderUpdate(f, current => { current.status = 'stopped'; });
  const reopened = readState(f.root, 'delivery', created.id);
  assert.equal(reopened.status, 'stopped');
  assert.ok(reopened.closure);
  const { request } = approve(f, [{ store: 'delivery', id: created.id }]);
  request.reason = 'Closed again after an older release reopened it';
  close(f.root, request, f.context, f.dependencies);
  const closed = readState(f.root, 'delivery', created.id);
  assert.equal(closed.status, 'closed');
  assert.equal(closed.closure.previousRevision, reopened.revision);
  assert.equal(closed.closure.reason, request.reason);
});

test('close-manifest reports a running delivery whose controller is live or unclaimed with close wording', async t => {
  const f = fixture(t);
  const created = await delivery(f);
  const members = [{ store: 'delivery', id: created.id }];
  const live = closeManifest(f.root, { members }, f.context, f.dependencies);
  assert.equal(live.ineligible[0].code, 'controller-not-inactive');
  f.live.delete(ownerProcess.pid);
  update(f, current => { delete current.controllerClaim; });
  const unclaimed = closeManifest(f.root, { members }, f.context, f.dependencies);
  assert.equal(unclaimed.ineligible[0].code, 'controller-activity-unknown');
  assert.doesNotMatch(unclaimed.ineligible[0].message, /adopt/);
});

test('close-manifest runs through the administrative entry, close there requires admission, and any other action is refused', async t => {
  const f = fixture(t);
  const opened = await review(f);
  f.live.delete(ownerProcess.pid);
  const { execute: migrationExecute } = require('../internal/runtime/migration-cli');
  const members = [{ store: 'review', id: opened.id }];
  const manifest = migrationExecute(f.root, { action: 'close-manifest', members }, null, f.dependencies);
  assert.equal(manifest.records[0].id, opened.id);
  assert.equal(Object.hasOwn(manifest, 'guard'), false);
  assert.throws(() => migrationExecute(f.root, { action: 'close', members, manifestHash: 'e'.repeat(64), authority: 'Yes', reason: 'Settled', actor: closer }, null, f.dependencies), { code: 'migration-admission-required' });
  for (const action of ['inventory', 'retire', 'compact-history', undefined]) {
    assert.throws(() => migrationExecute(f.root, { action, members }, null, f.dependencies), error => error.code === 'invalid-migration-request' && error.message.endsWith('accepted actions: close-manifest, close'), String(action));
  }
});

test('close is a migration write action and close-manifest a read-only one', () => {
  // The release service admits write actions only for the requester's live session, refuses them with resource-operation-busy while
  // another project operation runs and serializes them against later operations.
  const { isMigrationAction, isReadOnlyMigrationAction } = require('../internal/runtime/migration-actions');
  assert.equal(isMigrationAction('close'), true);
  assert.equal(isReadOnlyMigrationAction('close'), false);
  assert.equal(isMigrationAction('close-manifest'), true);
  assert.equal(isReadOnlyMigrationAction('close-manifest'), true);
});
