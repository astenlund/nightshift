'use strict';

// The post-completion closing outcome (.nightshift/specs/post-completion-closing-hold.md): one predicate read by the creation gate,
// status, Ready and the administrative close, the refusal naming every blocker, and close as the route that drops the held work.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execute } = require('../internal/runtime/cli');
const { RunStore } = require('../internal/runtime/store');
const { close, closeManifest } = require('../internal/runtime/close');
const { overview } = require('../internal/runtime/run-overview');
const { HistoryReader } = require('../internal/runtime/history-store');
const outcomes = require('../internal/runtime/delivery-outcome');
const { Registry } = require('../internal/releases/registry');
const { completeReflection } = require('./fixtures/completion');

const scratch = path.resolve(__dirname, '../.tmp/runtime-closing-outcome');
const owner = { host: 'codex', session: 'outcome-owner' };
const closer = { host: 'claude', session: 'outcome-closer' };
const exitWith = code => async (_executable, _args, options) => {
  options.onFinished({ code, descendantsReclaimed: true });
  return { code, stdout: code === 0 ? 'Simulated passing command' : '', stderr: code === 0 ? '' : 'Simulated failing command', descendantsReclaimed: true };
};
const base = { nativeOwner: () => ({ pid: 12345, created: 'isolated-fixture', name: 'codex.exe' }), ownerAlive: () => true, information: pid => ({ found: true, pid, created: 'fixture-helper', name: 'node.exe' }), runContained: exitWith(0) };
const failing = { ...base, runContained: exitWith(1) };

function project(t) {
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(scratch, 'case-')));
  t.after(() => { assert.equal(path.dirname(root), scratch); fs.rmSync(root, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(root, 'subject.txt'), 'Stable fixture subject\r\n');
  const registry = path.join(root, 'registry');
  new Registry(registry, { create: true }).close();

  return { root, context: { store: registry, host: closer.host, session: closer.session } };
}

const reflection = (limits = undefined) => ({ action: 'handover', handoverId: randomUUID(), controller: owner, authority: 'Explicit fixture handover', objective: 'Reflect without proposals', mechanism: { verified: true, kind: 'goal', evidence: 'Simulated fixture continuation' }, ...(limits ? { limits } : {}), tasks: [{ id: 'reflection', title: 'Reflection', kind: 'lore', agreement: { source: 'Fixture user', outcome: 'Reflect without instruction proposals' } }] });

function withStore(root, work) {
  const store = new RunStore(root);
  try { return work(store); } finally { store.close(); }
}

const read = root => withStore(root, store => store.read());
const revisions = root => withStore(root, store => store.db.prepare('SELECT count(*) AS n FROM history').get().n);

async function completed(root, request = reflection()) {
  await execute(root, request, base);
  await completeReflection(root, owner, execute, base);

  return request;
}

const closingCheck = (root, name, dependencies) => execute(root, { action: 'check', taskId: '#closing', actor: owner, revision: read(root).revision, check: { name, executable: process.execPath, args: ['--version'], paths: ['subject.txt'], timeoutMs: 5000 } }, dependencies);

const status = (root, runId = undefined) => execute(root, { action: 'status', ...(runId ? { runId } : {}) }, base);

function choicesFor(manifest) {
  return manifest.records.map(record => ({ store: record.store, id: record.id, report: { kind: record.closing.report.delivered ? 'already-delivered' : record.closing.report.recorded || record.closing ? 'waived' : 'none' }, followups: record.followups.map(item => ({ id: item.id, disposition: 'dismissed' })) }));
}

function approve(f, members) {
  const proposal = closeManifest(f.root, { members }, f.context, base);
  const choices = choicesFor(proposal);
  const manifest = closeManifest(f.root, { members, choices }, f.context, base);

  return { manifest, request: { members, choices, manifestHash: manifest.hash, authority: 'Yes, close it as shown', reason: 'The held closing work is settled', actor: closer } };
}

test('a delivery held by a failed closing check reads held everywhere, refuses a new handover as overlap and closes as settled', async t => {
  const f = project(t);
  const original = await completed(f.root);
  const discharged = await status(f.root);
  assert.equal(discharged.handoverOutcome.outcome, 'discharged');
  assert.equal(discharged.handoverOutcome.next, null);
  const id = read(f.root).id;
  assert.equal(closeManifest(f.root, { members: [{ store: 'delivery', id }] }, f.context, base).ineligible[0].code, 'close-not-needed');
  assert.deepEqual(overview(f.root, { dependencies: base }).records, []);

  await closingCheck(f.root, 'post-completion tracking check', failing);
  const held = await status(f.root);
  assert.equal(held.handoverOutcome.outcome, 'held');
  assert.deepEqual(held.handoverOutcome.causes.map(entry => [entry.kind, entry.concern, entry.subject]), [['work', 'check', 'post-completion tracking check']]);
  assert.deepEqual(held.handoverOutcome.routes.map(entry => entry.route), ['owner', 'close']);
  assert.match(held.handoverOutcome.next, /is held/);

  // The refusal names the record and its outcome, pointing to status and close-manifest; an exact replay of the held selection still returns it unchanged.
  const rows = revisions(f.root);
  await assert.rejects(execute(f.root, reflection(), base), error => error.code === 'overlapping-run' && error.message.includes(`Delivery ${id} is held.`) && /Status, which reaches any record by its ID/.test(error.message) && !/failed/.test(error.message));
  assert.equal((await execute(f.root, original, base)).revision, held.revision);
  assert.equal(revisions(f.root), rows);

  const [record] = overview(f.root, { dependencies: base }).records;
  assert.equal(record.id, id);
  assert.equal(record.outcome.outcome, 'held');
  assert.equal(record.pickup, null);
  assert.deepEqual(record.close, { offer: 'close' });

  const { manifest, request } = approve(f, [{ store: 'delivery', id }]);
  assert.deepEqual(manifest.ineligible, []);
  assert.equal(manifest.records[0].drops.outcome, 'held');
  assert.match(manifest.records[0].drops.causes[0], /post-completion tracking check/);
  const result = close(f.root, request, f.context, base);
  assert.equal(result.members[0].closure.previousStatus, 'complete');
  assert.equal(read(f.root).status, 'closed');
  // An identical retry returns the closure without writing, projecting the member from its approval.
  const after = revisions(f.root);
  assert.deepEqual(close(f.root, request, f.context, base).members, result.members);
  assert.equal(revisions(f.root), after);
  await execute(f.root, reflection(), base);
  assert.equal(read(f.root).status, 'running');
});

test('an uncovered closing check holds the selection while a passing check a closing review saw would not', async t => {
  const f = project(t);
  const original = await completed(f.root);
  await closingCheck(f.root, 'uncovered check', base);
  const held = await status(f.root);
  assert.equal(held.handoverOutcome.outcome, 'held');
  assert.match(held.handoverOutcome.causes[0].message, /has not seen its files/);
  await assert.rejects(execute(f.root, reflection(), base), { code: 'overlapping-run' });
  assert.equal((await execute(f.root, original, base)).revision, held.revision);
});

test('a task reopened by block holds the delivery with no owner route, leaving the administrative close', async t => {
  const f = project(t);
  await completed(f.root);
  await execute(f.root, { action: 'block', taskId: 'reflection', actor: owner, revision: read(f.root).revision, blocker: { kind: 'user-decision', reason: 'Fixture reopening', recoveryAttempted: 'None; the fixture reopens the task deliberately' } }, base);
  const held = await status(f.root);
  assert.equal(held.handoverOutcome.outcome, 'held');
  assert.ok(held.handoverOutcome.causes.some(entry => entry.concern === 'task' && entry.subject === 'reflection'));
  assert.deepEqual(held.handoverOutcome.routes.map(entry => entry.route), ['close']);
  assert.match(held.handoverOutcome.ownerUnavailable, /cannot be unblocked/);
  // The refusal carries the record's own route, without the generic advice to resume it.
  await assert.rejects(execute(f.root, reflection(), base), error => error.code === 'overlapping-run' && !/resume/.test(error.message));
});

test('a closing record replaced after completion is unauthenticated: consistency refusal, close admitted with the failure named', async t => {
  const f = project(t);
  const original = await completed(f.root);
  withStore(f.root, store => store.update(owner, store.read().revision, 'fixture-closing-replacement', state => { state.closing.docs = { ...state.closing.docs, occurrence: randomUUID() }; }));
  const unauthenticated = await status(f.root);
  assert.equal(unauthenticated.handoverOutcome.outcome, 'unauthenticated');
  assert.deepEqual(unauthenticated.handoverOutcome.routes.map(entry => entry.route), ['close']);
  assert.notEqual(unauthenticated.handoverOutcome.next, null);
  await assert.rejects(execute(f.root, reflection(), base), error => error.code === 'delivery-consistency-unavailable' && /is unauthenticated[.]/.test(error.message) && !/replaced after completion/.test(error.message));
  // An exact replay of an unauthenticated selection still refuses.
  await assert.rejects(execute(f.root, original, base), { code: 'delivery-consistency-unavailable' });
  const id = read(f.root).id;
  const { manifest, request } = approve(f, [{ store: 'delivery', id }]);
  assert.deepEqual(manifest.ineligible, []);
  assert.equal(manifest.records[0].drops.outcome, 'unauthenticated');
  assert.match(manifest.records[0].drops.note, /could not be authenticated/);
  // The close write itself admits it, recording the completion it drops.
  const result = close(f.root, request, f.context, base);
  assert.equal(result.members[0].closure.previousStatus, 'complete');
  assert.equal(read(f.root).status, 'closed');
  await execute(f.root, reflection(), base);
  assert.equal(read(f.root).status, 'running');
});

test('a complete delivery whose current row contradicts its latest history row is unavailable on every surface and still closes', async t => {
  // Arrange: a held delivery whose current row no longer agrees with its latest history row. The verdict that the held write saved
  // freezes the rows it covers, so it is removed first, as it would be by a rule change.
  const f = project(t);
  await completed(f.root);
  await closingCheck(f.root, 'post-completion tracking check', failing);
  const state = read(f.root);
  withStore(f.root, store => {
    store.db.prepare('DELETE FROM settled_verdicts WHERE run_id=?').run(state.id);
    store.db.prepare("UPDATE runs SET state=json_set(state, '$.objective', 'Contradicted objective') WHERE id=?").run(state.id);
  });
  const cause = 'Current delivery contradicts its committed state';

  // Act and Assert: status, Ready, close-manifest and the creation gate read it unavailable, with the recovery and close routes.
  const unavailable = await status(f.root);
  assert.equal(unavailable.handoverOutcome.outcome, 'unavailable');
  assert.deepEqual(unavailable.handoverOutcome.causes.map(entry => [entry.kind, entry.message]), [['accounting', cause]]);
  assert.deepEqual(unavailable.handoverOutcome.routes.map(entry => entry.route), ['recovery', 'close']);
  const [record] = overview(f.root, { dependencies: base }).records;
  assert.deepEqual([record.outcome.outcome, record.close.offer], ['unavailable', 'close']);
  await assert.rejects(execute(f.root, reflection(), base), error => error.code === 'delivery-consistency-unavailable' && error.message.includes(`Delivery ${state.id} is unavailable.`));
  const members = [{ store: 'delivery', id: state.id }];
  const { manifest, request } = approve(f, members);
  assert.deepEqual(manifest.ineligible, []);
  assert.deepEqual([manifest.records[0].drops.outcome, manifest.records[0].drops.causes], ['unavailable', [cause]]);

  // Act and Assert: the close settles it on the user's decision, and a new handover then starts.
  close(f.root, request, f.context, base);
  assert.equal(read(f.root).status, 'closed');
  await execute(f.root, reflection(), base);
  assert.equal(read(f.root).status, 'running');
});

test('a discharged delivery whose stored check output cannot be read still hands over', async t => {
  const f = project(t);
  await execute(f.root, reflection(), base);
  // A passing closing check, with output long enough to be stored on its own, recorded after triage and before completion.
  const noisy = { ...base, runContained: async (_executable, _args, options) => {
    options.onFinished({ code: 0, descendantsReclaimed: true });
    return { code: 0, stdout: 'o'.repeat(8192), stderr: '', descendantsReclaimed: true };
  } };
  const beforeComplete = async (root, input, dependencies) => {
    if (input.action === 'complete') await closingCheck(root, 'pre-completion tracking check', noisy);
    return execute(root, { ...input, revision: read(root).revision }, dependencies);
  };
  await completeReflection(f.root, owner, beforeComplete, base);
  const state = withStore(f.root, store => store.read(undefined, { hydrate: false }));
  assert.equal(state.status, 'complete');
  const output = state.closing.docs.checks.at(-1).output?.$artifact;
  assert.ok(output, 'The long check output is stored as an artifact');
  withStore(f.root, store => store.db.prepare('DELETE FROM artifacts WHERE id=?').run(output));
  await execute(f.root, reflection(), base);
  assert.equal(read(f.root).status, 'running');
});

test('a held delivery whose referenced evidence cannot be read is closed on the user\'s decision, and the closure names the lost evidence', async t => {
  // Arrange
  const f = project(t);
  await completed(f.root);
  // Output past 4 KiB is stored as an evidence body of its own, which the closing predicate does not read.
  const noisy = { ...base, runContained: async (_executable, _args, options) => {
    options.onFinished({ code: 1, descendantsReclaimed: true });
    return { code: 1, stdout: '', stderr: 'e'.repeat(8192), descendantsReclaimed: true };
  } };
  await closingCheck(f.root, 'post-completion tracking check', noisy);
  const state = withStore(f.root, store => store.read(undefined, { hydrate: false }));
  const output = state.closing.docs.checks.at(-1).output?.$artifact;
  assert.ok(output, 'The long check output is stored as an artifact');
  withStore(f.root, store => store.db.prepare('DELETE FROM artifacts WHERE id=?').run(output));
  const lost = [{ id: output, reason: 'missing' }];

  // Act and Assert: the judgment does not read the lost body, so the record stays held, and Ready offers close.
  await assert.rejects(execute(f.root, reflection(), base), error => error.code === 'overlapping-run' && error.message.includes(`Delivery ${state.id} is held.`));
  const [record] = overview(f.root, { dependencies: base }).records;
  assert.deepEqual(record.close, { offer: 'close' });
  assert.deepEqual(Object.keys(record.outcome).sort(), ['causes', 'outcome']);
  const members = [{ store: 'delivery', id: state.id }];
  const { manifest, request } = approve(f, members);
  assert.deepEqual(manifest.ineligible, []);
  assert.deepEqual(manifest.records[0].lostEvidence, lost);

  // Act and Assert: close settles it, keeping the reference to the lost body, and its closure says which evidence was lost.
  const result = close(f.root, request, f.context, base);
  assert.deepEqual(result.members[0].closure.lostEvidence, lost);
  const closed = withStore(f.root, store => store.read(undefined, { hydrate: false }));
  assert.deepEqual([closed.status, closed.closure.lostEvidence, closed.closing.docs.checks.at(-1).output], ['closed', lost, { $artifact: output }]);
  await execute(f.root, reflection(), base);
  assert.equal(read(f.root).status, 'running');
});

test('a nonselected held delivery refuses a new handover as overlap and is offered close without a pickup', async t => {
  const f = project(t);
  await completed(f.root);
  const first = read(f.root).id;
  await completed(f.root);
  const second = read(f.root).id;
  // The first delivery becomes the selection again for its post-completion closing check, then gives the selection back.
  const select = id => withStore(f.root, store => store.db.prepare('UPDATE active SET id=? WHERE singleton=1').run(id));
  select(first);
  await closingCheck(f.root, 'nonselected tracking check', failing);
  select(second);
  await assert.rejects(execute(f.root, reflection(), base), error => error.code === 'overlapping-run' && error.message.includes(first));
  const nonselected = await status(f.root, first);
  assert.equal(nonselected.handoverOutcome.outcome, 'held');
  assert.deepEqual(nonselected.handoverOutcome.routes.map(entry => entry.route), ['close']);
  assert.match(nonselected.handoverOutcome.ownerUnavailable, /current selection/);
  const record = overview(f.root, { dependencies: base }).records.find(entry => entry.id === first);
  assert.equal(record.current, false);
  assert.equal(record.pickup, null);
  assert.deepEqual(record.close, { offer: 'close' });
});

test('the creation gate judges a closed selection from its close row\'s recorded length and digest, reading no history text', async t => {
  // Arrange: a closed delivery whose verdict an earlier rule saved, so the next handover judges it again.
  const f = project(t);
  await completed(f.root);
  await closingCheck(f.root, 'post-completion tracking check', failing);
  const id = read(f.root).id;
  close(f.root, approve(f, [{ store: 'delivery', id }]).request, f.context, base);
  const closed = read(f.root);
  withStore(f.root, store => store.db.prepare("UPDATE settled_verdicts SET rule='settled-record-verdict-3' WHERE run_id=?").run(id));
  const original = HistoryReader.prototype.text;
  const reads = [];
  HistoryReader.prototype.text = function (revision, ...rest) {
    if (this.runId === id) reads.push(revision);
    return original.call(this, revision, ...rest);
  };
  t.after(() => { HistoryReader.prototype.text = original; });

  // Act
  await execute(f.root, reflection(), base);
  HistoryReader.prototype.text = original;

  // Assert: the close row is the record's latest row, and its recorded length and digest show that it holds the current row, so no
  // history text is read.
  assert.deepEqual(reads, []);
  assert.equal(withStore(f.root, store => store.db.prepare('SELECT kind FROM history WHERE run_id=? AND revision=?').get(id, closed.revision).kind), 'close');
  assert.equal(read(f.root).status, 'running');
});

test('with freshness verification skipped the brief of a complete delivery reads its closing outcome as reconcile at acceptance', async t => {
  const f = project(t);
  await completed(f.root);
  await closingCheck(f.root, 'post-completion tracking check', failing);
  const { obligationBrief } = require('../internal/runtime/lifecycle');
  const state = read(f.root);
  assert.equal(state.status, 'complete');
  assert.equal(obligationBrief(state, f.root, { verifyFreshness: false }).handoverOutcome, 'reconcile at acceptance');
  // Without a supplied outcome and with freshness verified, the brief leaves the field to status.
  assert.equal(obligationBrief(state, f.root).handoverOutcome, undefined);
});

test('the owner route depends only on the selection and a reopened task, names the work its causes need and notes the limits', () => {
  const work = (needs, concern = 'check') => ({ kind: 'work', concern, subject: 'x', message: 'Fixture cause', needs });
  const past = new Date(Date.now() - 60000).toISOString();
  const names = (state, causes) => outcomes.routes(state, outcomes.judgment(causes), { current: true }).list.map(entry => entry.route);
  // Neither a passed deadline nor a spent allowance is inferred to refuse the owner's work: the route stays, with its limits note.
  assert.deepEqual(names({ limits: { deadlineUtc: past } }, [work(['closing'])]), ['owner', 'close']);
  assert.deepEqual(names({ limits: { maxDispatches: 1 }, dispatches: 1 }, [work(['closing', 'dispatch', 'review'])]), ['owner', 'close']);
  const ownerMessage = causes => outcomes.routes({ limits: {} }, outcomes.judgment(causes), { current: true }).list.find(entry => entry.route === 'owner').message;
  assert.match(ownerMessage([work(['closing'])]), /may refuse some of that work; the owner's own actions decide whether they do$/);
  // The owner is told to rerun only a failed or pending check; a passing check the review has not seen needs only the review.
  assert.match(ownerMessage([work(['closing', 'dispatch', 'review'])]), /^The owning session finishes the closing work: obtain a fresh complete closing docs review\. /);
  assert.match(ownerMessage([work(['closing', 'rerun', 'dispatch', 'review'])]), /rerun each failed or pending closing check until it passes and obtain a fresh complete closing docs review\. /);
  // An unvalidated finding's dispatch is its skeptic validation, which a fresh docs review does not supply.
  assert.match(ownerMessage([work(['closing', 'dispatch'], 'finding')]), /^The owning session finishes the closing work: settle the closing findings and closures\. /);
  assert.deepEqual(names({ limits: {} }, [work(['unroutable'], 'task')]), ['close']);
  assert.deepEqual(outcomes.routes({}, outcomes.judgment([work(['closing'])]), { current: false }).list.map(entry => entry.route), ['close']);
  const refused = outcomes.routes({}, outcomes.judgment([work(['bookkeeping'], 'worker')]), { current: false, closeRefusal: { code: 'worker-activity-unknown', message: 'Fixture refusal' } });
  assert.deepEqual(refused.list, [{ route: 'none', code: 'worker-activity-unknown', message: 'Fixture refusal' }]);
  assert.equal(outcomes.judgment([work(['closing']), outcomes.cause('evidence', null, 'Fixture evidence failure')]).outcome, 'unauthenticated');
  assert.equal(outcomes.judgment([outcomes.cause('bound', null, 'Fixture bound'), outcomes.cause('evidence', null, 'Fixture evidence failure')]).outcome, 'unavailable');
  // An unavailable delivery is offered recovery and the close, which settles a record whose evidence is lost or too large.
  const unavailable = outcomes.routes({}, outcomes.judgment([outcomes.cause('bound', null, 'Fixture bound')])).list;
  assert.deepEqual(unavailable.map(entry => entry.route), ['recovery', 'close']);
  assert.match(unavailable[0].message, /close it on the user's decision, which settles a record whose evidence is lost or too large/);
  assert.equal(outcomes.judgment([]).outcome, 'discharged');
});
