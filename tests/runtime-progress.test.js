'use strict';

// The progress that restores the Stop hook's reminders (.nightshift/specs/store-v4-cut.md, commitment 8). Every save of a delivery adds
// the credits of its state to the store's continuation_progress row, and a new credit or a change of control makes a new token, against
// which the hook counts three reminders afresh. Repeating an identical step adds no credit, and no reminder writes a revision.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createHash } = require('node:crypto');
const { RunStore } = require('../internal/runtime/store');
const { handleHook } = require('../internal/runtime/hook');
const { transition, DIMENSIONS } = require('../internal/runtime/lifecycle');
const { snapshotIdentity } = require('../internal/runtime/progress');
const { EXHAUSTED_REASON, currentToken, remind, tokenOf } = require('../internal/runtime/reminders');
const { fixtureContinuation } = require('./fixtures/continuation');

function fixture(t, options = {}) {
  const parent = path.resolve(__dirname, '../.tmp/progress-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'run-'));
  const store = new RunStore(root, { create: true });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const actor = { host: 'codex', session: 'owner' };
  const input = { mechanism: fixtureContinuation(), controller: actor, objective: 'Deliver label change', authority: 'Human handover', ...(options.docsGate === false ? { docsGate: false } : {}), tasks: [{ id: 'label', title: 'Label', kind: options.kind ?? 'code', agreement: { source: 'User', outcome: 'Change the label' } }] };
  const created = store.create(input);
  const read = () => store.read(undefined, { hydrate: false });
  const update = change => store.update(actor, read().revision, 'fixture', change);
  const token = () => tokenOf(store.db, created.id);
  const stop = () => handleHook({ cwd: root, session_id: actor.session, hook_event_name: 'Stop' });
  // Draws reminders until the hook ends continuation and returns how many it issued, asserting that none of them wrote a revision.
  const exhaust = () => {
    const revision = read().revision;
    let issued = 0;
    while (stop().decision === 'block') {
      issued++;
      assert.ok(issued <= 3, 'the hook issues at most three reminders per token');
    }
    assert.equal(read().revision, revision, 'reminders write no revision');
    return issued;
  };
  return { root, store, actor, read, update, token, stop, exhaust };
}

function snapshot(value = 'a', blob) {
  const files = [{ path: 'LABEL.txt', sha256: createHash('sha256').update(value).digest('hex'), ...(blob ? { blob } : {}) }];
  return { digest: createHash('sha256').update(JSON.stringify(files)).digest('hex'), files };
}

function pass(value = 'a') {
  return { name: 'label bytes', executable: 'node', args: ['verify-label.js'], passed: true, inputsUnchanged: true, exitCode: 0, snapshot: snapshot(value) };
}

test('handover retries, claims, dispatch counts and continuation observations never replenish three reminders', t => {
  // Arrange
  const f = fixture(t);
  const initial = f.token();

  // Act
  for (let count = 1; count <= 3; count++) {
    f.update(state => transition(state, { action: 'handover', authority: 'Same human handover' }));
    f.update(state => { state.controllerClaim = { observedAt: String(count) }; state.dispatches++; state.continuation = { verified: false, evidence: 'Repeated observation' }; });
    assert.equal(f.stop().decision, 'block', `reminder ${count}`);
  }
  const revision = f.read().revision;

  // Assert
  assert.equal(f.token(), initial);
  assert.equal(f.stop().continue, false);
  assert.equal(f.read().revision, revision);
});

test('real task start replenishes the reminders once, and repeated starts do not', t => {
  // Arrange
  const f = fixture(t);
  assert.equal(f.exhaust(), 3);
  const initial = f.token();

  // Act
  f.update(state => transition(state, { action: 'start-task', taskId: 'label' }));
  const started = f.token();
  assert.equal(f.stop().decision, 'block');
  for (let index = 0; index < 2; index++) f.update(state => transition(state, { action: 'start-task', taskId: 'label' }));

  // Assert
  assert.notEqual(started, initial);
  assert.equal(f.token(), started);
  assert.equal(f.exhaust(), 2);
});

test('an equivalent pass after pending, deletion, blob metadata or a new attempt earns no credit, and a pass on new input does', t => {
  // Arrange
  const f = fixture(t);
  f.update(state => state.tasks[0].checks.push(pass()));
  const token = f.token();
  f.stop();

  // Act
  f.update(state => { state.tasks[0].checks = [{ ...pass(), pending: true, passed: false }]; });
  f.update(state => { state.tasks[0].checks = []; });
  f.update(state => state.tasks[0].checks.push({ ...pass(), name: 'renamed proof label', attemptId: 'new', snapshot: snapshot('a', 'new-blob') }));
  const equivalent = f.token();
  const remaining = f.exhaust();
  f.update(state => state.tasks[0].checks.push(pass('b')));

  // Assert
  assert.equal(equivalent, token);
  assert.equal(remaining, 2);
  assert.notEqual(f.token(), token);
  assert.equal(f.exhaust(), 3);
});

test('failed and pending attempts, workers and probes receive no credit', t => {
  // Arrange
  const f = fixture(t);
  const token = f.token();

  // Act
  f.update(state => { state.tasks[0].checks.push({ ...pass(), passed: false, exitCode: 1 }, { ...pass('pending'), pending: true }); state.workers.push({ id: 'diagnostic', status: 'complete', session: 'new' }); state.tasks[0].probeEvidence = [{ result: 'completed' }]; });

  // Assert
  assert.equal(f.token(), token);
});

test('clearing and restoring the same closing evidence earns no credit, while new engineering does', t => {
  // Arrange
  const f = fixture(t);
  const closing = { retrospectiveEvidence: 'Recorded', triageEvidence: 'Pending choices preserved' };
  f.update(state => { state.closing = { ...closing }; });
  const token = f.token();

  // Act
  f.update(state => { state.closing = {}; });
  f.update(state => { state.closing = { ...closing }; });
  const restored = f.token();
  f.update(state => state.tasks[0].checks.push(pass('new engineering input')));

  // Assert
  assert.equal(restored, token);
  assert.notEqual(f.token(), token);
});

test('a failed transaction rolls back the state, its history, its artifacts and the continuation progress', t => {
  // Arrange
  const f = fixture(t);
  const before = JSON.stringify(f.read());
  const token = f.token();
  const count = table => f.store.db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count;
  const artifacts = count('artifacts');

  // Act
  assert.throws(() => f.store.transaction(() => { const state = f.read(); state.revision++; state.tasks[0].checks.push(pass()); f.store.save(state, 'failing-write'); throw new Error('after save'); }), /after save/);
  assert.throws(() => f.update(() => { throw new Error('change failed'); }), /change failed/);

  // Assert
  assert.equal(JSON.stringify(f.read()), before);
  assert.equal(count('artifacts'), artifacts);
  assert.equal(count('history'), 1);
  assert.equal(f.token(), token);
  assert.throws(() => f.store.save(f.read(), 'outside-transaction'), { code: 'invalid-runtime-transaction' });
});

test('revision overflow is refused before the change executes', t => {
  // Arrange
  const f = fixture(t);
  const state = f.read();
  state.revision = Number.MAX_SAFE_INTEGER;
  f.store.db.prepare('UPDATE runs SET revision=?, state=? WHERE id=?').run(state.revision, JSON.stringify(state), state.id);
  let changed = false;

  // Act and assert
  assert.throws(() => f.update(() => { changed = true; }), { code: 'revision-overflow' });
  assert.equal(changed, false);
});

test('a snapshot identity ignores blob metadata and rejects a digest that does not match its files', () => {
  assert.deepEqual(snapshotIdentity(snapshot('a', 'old')), snapshotIdentity(snapshot('a', 'new')));
  assert.throws(() => snapshotIdentity({ ...snapshot(), digest: 'f'.repeat(64) }), { code: 'progress-evidence-unavailable' });
});

test('ordinary reminders neither encode nor hydrate accumulated proof bodies', t => {
  // Arrange
  const f = fixture(t);
  f.update(state => {
    const task = state.tasks[0];
    task.baseline = snapshot('baseline');
    task.docsExemption = { snapshot: snapshot('exemption') };
    for (let index = 0; index < 32; index++) task.checks.push({ ...pass('input-' + index), output: 'large log '.repeat(2000) });
    task.reviews.push({ requestId: 'recorded', session: 'independent', kind: 'code', status: 'complete', strength: 'strong', independent: true, attributionVerified: true, broad: true, coverageEvidence: 'All dimensions', dimensions: DIMENSIONS.code, commitments: { label: { agreement: structuredClone(task.agreement), revision: 0 } }, revision: state.revision + 1, snapshot: snapshot('review'), contextSnapshot: snapshot('context') });
    task.findings.push({ id: 'recorded:F1', raisedBy: { requestId: 'recorded' }, consequence: 'Checked claim', severity: 'important', validation: { attributionVerified: true, verdict: 'refuted', snapshot: snapshot('validation') }, disposition: 'refuted' });
  });
  const token = f.token();
  const methods = ['encode', 'hydrate'];
  const originals = methods.map(method => RunStore.prototype[method]);
  for (const method of methods) RunStore.prototype[method] = function() { throw new Error('Ordinary reminder loaded proof through ' + method); };

  // Act
  let issued;
  try { issued = f.exhaust(); }
  finally { methods.forEach((method, index) => { RunStore.prototype[method] = originals[index]; }); }

  // Assert
  assert.equal(issued, 3);
  assert.equal(f.token(), token);
  assert.equal(f.store.read().tasks[0].checks[0].output.length, 'large log '.repeat(2000).length);
});

test('applicable broad assurance and findings deduplicate generated identities and repair revisions', t => {
  // Arrange
  const f = fixture(t);
  const review = (state, id, continued = false) => ({ requestId: id, kind: 'code', status: 'complete', strength: 'strong', independent: true, attributionVerified: true, broad: true, coverageEvidence: 'All dimensions assessed', dimensions: DIMENSIONS.code, commitments: { label: { agreement: structuredClone(state.tasks[0].agreement), revision: 0 } }, snapshot: snapshot(), revision: state.revision + 1, continues: continued ? { kind: 'resumed' } : null });

  // Act and assert
  f.update(state => state.tasks[0].reviews.push(review(state, 'first')));
  const reviewed = f.token();
  f.update(state => state.tasks[0].reviews.push(review(state, 'duplicate')));
  assert.equal(f.token(), reviewed);
  f.update(state => state.tasks[0].findings.push({ id: 'first:F1', consequence: 'Required behavior fails', severity: 'important', required: true, raisedBy: { requestId: 'first' }, validation: { verdict: 'confirmed', attributionVerified: true, snapshot: snapshot() }, disposition: 'implement', obligation: { classification: 'required' }, repaired: true, repairRevision: state.revision + 1, pendingClosure: { revision: state.revision + 1 } }));
  const repaired = f.token();
  f.update(state => { const duplicate = structuredClone(state.tasks[0].findings[0]); duplicate.id = 'duplicate:F1'; duplicate.raisedBy.requestId = 'duplicate'; duplicate.repairRevision = state.revision + 1; state.tasks[0].findings.push(duplicate); });
  assert.equal(f.token(), repaired);
  f.update(state => { const closure = review(state, 'closure', true); state.tasks[0].reviews.push(closure); const finding = state.tasks[0].findings[0]; delete finding.pendingClosure; finding.closures = [{ closed: true, requestId: 'closure', revision: state.revision + 1 }]; });
  assert.notEqual(f.token(), repaired);
  const closed = f.token();
  f.update(state => { state.tasks[0].findings[0].repairRevision++; state.tasks[0].reviews.push(review(state, 'repeat closure', true)); });
  assert.equal(f.token(), closed);
});

test('a credit stays earned after its proof is removed, so restoring the proof earns nothing', t => {
  // Arrange
  const f = fixture(t);
  f.update(state => { state.tasks[0].checks.push(pass()); });
  const earned = f.token();

  // Act
  f.update(state => { state.tasks[0].checks = []; });
  const removed = f.token();
  f.update(() => {});
  f.update(state => { state.tasks[0].checks.push(pass()); });

  // Assert
  assert.equal(removed, earned);
  assert.equal(f.token(), earned);
});

// The release service counts a Stop that contention kept from the runtime against the token that currentToken reads, and ends it with
// the hook's own reason, so the two kinds of reminder spend one allowance.
test('reminders counted against the current token spend the hook\'s allowance, and progress gives both a new token', t => {
  // Arrange
  const f = fixture(t);
  const id = f.read().id;
  assert.equal(currentToken(f.root, id), f.token());

  // Act
  for (let count = 1; count <= 2; count++) assert.equal(remind(f.root, id, currentToken(f.root, id)).issued, true);
  const third = f.stop();
  const exhausted = f.stop();
  f.update(state => transition(state, { action: 'start-task', taskId: 'label' }));

  // Assert
  assert.equal(third.decision, 'block');
  assert.deepEqual(exhausted, { continue: false, stopReason: EXHAUSTED_REASON });
  assert.equal(currentToken(f.root, id), f.token());
  assert.equal(remind(f.root, id, currentToken(f.root, id)).issued, true);
  assert.equal(currentToken(f.root, 'no-such-run'), null);
});

test('explicit resume and an actual owner transfer each make a new token', t => {
  // Arrange
  const f = fixture(t);
  f.update(state => { state.tasks[0].checks.push(pass()); state.status = 'stopped'; });
  const stopped = f.token();

  // Act
  f.update(state => transition(state, { action: 'resume', authority: 'Human resume' }));
  const resumed = f.token();
  f.store.transaction(() => { const state = f.read(); state.controller = { host: 'codex', session: 'new owner' }; state.revision++; f.store.save(state, 'trusted-owner-transfer'); });

  // Assert
  assert.notEqual(resumed, stopped);
  assert.notEqual(f.token(), resumed);
});

test('reopening completed work keeps its closing context and its exhausted reminders', t => {
  // Arrange
  const f = fixture(t, { kind: 'docs', docsGate: false });
  f.update(state => transition(state, { action: 'advance', taskId: 'label', evidence: 'Documentation complete' }));
  f.update(state => transition(state, { action: 'retrospective', evidence: 'Observed retrospective' }));
  assert.equal(f.exhaust(), 3);
  const before = f.read();
  const token = f.token();

  // Act
  f.update(state => transition(state, { action: 'block', taskId: 'label', blocker: { kind: 'capability', reason: 'Recheck completed work', recoveryAttempted: 'Inspected capability' } }));
  const blocked = f.token();
  f.update(state => transition(state, { action: 'unblock', taskId: 'label', evidence: 'The same capability is available' }));

  // Assert
  assert.equal(blocked, token);
  assert.deepEqual(f.read().closing, before.closing);
  assert.equal(f.token(), token);
  assert.equal(f.stop().continue, false);
});

test('recording identical triage again replaces the closing record without replenishing the reminders', t => {
  // Arrange
  const f = fixture(t, { kind: 'docs' });
  // The task's own review gate is not under test, so the fixture completes the task directly.
  f.update(state => { Object.assign(state.tasks[0], { status: 'complete', stage: 'complete' }); });
  f.update(state => transition(state, { action: 'retrospective', evidence: 'Observed retrospective' }));
  const report = `.nightshift/runs/reports/${f.read().id}.md`;
  fs.mkdirSync(path.dirname(path.join(f.root, report)), { recursive: true });
  fs.writeFileSync(path.join(f.root, report), '# Report\n\nThe reflection found nothing to change.\n');
  f.update(state => transition(state, { action: 'report', path: report }));
  f.update(state => transition(state, { action: 'triage', evidence: 'Pending choices preserved' }));
  const first = f.read().closing.docs.occurrence;
  assert.equal(f.exhaust(), 3);
  const token = f.token();

  // Act
  f.update(state => transition(state, { action: 'triage', evidence: 'Pending choices preserved' }));

  // Assert
  assert.notEqual(f.read().closing.docs.occurrence, first, 'the repeated triage starts a new closing record');
  assert.equal(f.token(), token);
  assert.equal(f.stop().continue, false);
});

test('partial delivery closing keeps its exhausted reminders through proof loss and restoration', t => {
  // Arrange
  const f = fixture(t);
  f.update(state => { state.tasks[0].checks = [pass('a'), pass('b')]; });
  f.update(state => transition(state, { action: 'block', taskId: 'label', blocker: { kind: 'capability', reason: 'Independent capability unavailable', recoveryAttempted: 'Bounded inspection' } }));
  f.update(state => transition(state, { action: 'retrospective', evidence: 'Partial-delivery retrospective' }));
  assert.equal(f.exhaust(), 3);
  const before = f.read();
  const token = f.token();

  // Act
  f.update(state => { state.tasks[0].checks = [pass('a')]; });
  const lost = f.token();
  const afterLoss = f.stop();
  f.update(state => { state.tasks[0].checks = [pass('a'), pass('b')]; });

  // Assert
  assert.equal(lost, token);
  assert.equal(afterLoss.continue, false);
  assert.equal(f.token(), token);
  assert.deepEqual(f.read().closing, before.closing);
});
