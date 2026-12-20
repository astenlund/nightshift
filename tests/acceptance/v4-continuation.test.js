'use strict';

// Acceptance evidence, "Continuation" (commitments 8 to 10). These cases failed on 3.3.58 until the cut landed in 4.0.0, except where a case notes that
// 3.3.58 already behaves as v4 must.

const assert = require('node:assert/strict');
const test = require('node:test');
const { candidateFacts, expected } = require('./builds');
const contract = require('./v4-contract.cjs');

const MODULE = 'scenarios/continuation.cjs';

test('three reminders without progress end continuation, and no reminder writes a revision', async t => {
  const facts = await candidateFacts(t, MODULE, 'reminderCap');
  assert.deepEqual(facts.blocked, [true, true, true, false], expected('the hook reminds three times and then lets the turn end', facts.blocked));
  assert.deepEqual(facts.printedState, [true, true, true, false], expected('each reminder prints the run\'s state for the controller, and the turn the cap ends prints none', facts.printedState));
  assert.equal(facts.revisionUnchanged, true, expected('reminders leave the run\'s revision unchanged', facts.revisionUnchanged));
});

test('each kind of recorded step that restores the reminders in 3.3.58 restores them, and an identical step does not (3.3.58 already does)', async t => {
  const facts = await candidateFacts(t, MODULE, 'restoringKinds');
  for (const row of facts.rows) {
    assert.equal(row.capped, true, expected(`the reminders run out before the step: ${row.label}`, row));
    assert.equal(row.restored, row.expected, expected(`${row.label} ${row.expected ? 'restores' : 'does not restore'} the reminders`, row));
  }
});

test('a reminder does not make a request stamped before it stale', async t => {
  const facts = await candidateFacts(t, MODULE, 'concurrentRequest');
  assert.equal(facts.admitted.ok, true, expected('the request stamped at the earlier revision is admitted', facts.admitted));
});

test('a recorded wait does not make a request stamped before it stale', async t => {
  const facts = await candidateFacts(t, MODULE, 'waitStamped');
  assert.equal(facts.recorded.ok, true, expected('the controller can record a wait', facts.recorded));
  assert.equal(facts.admitted.ok, true, expected('the request stamped before the wait is admitted', facts.admitted));
});

test('a dispatch\'s progress reports write no revision', async t => {
  const facts = await candidateFacts(t, MODULE, 'dispatchProgress');
  assert.deepEqual(facts.added, contract.DISPATCH_HISTORY, expected(`a dispatch adds exactly its registration and its result to the history, as ${JSON.stringify(contract.DISPATCH_HISTORY)}`, facts.added));
});

test('a turn that ends while another writer holds the write lock still draws a reminder', async t => {
  const facts = await candidateFacts(t, MODULE, 'writeLock');
  assert.equal(facts.holder, 0, expected('the release file, not the holder\'s deadline, ended the hold, so the hook answered while the lock was held', facts));
  assert.equal(facts.heldDuringHook, true, expected('the hook answers while the other writer still holds the lock, without waiting for it', facts));
  assert.equal(facts.blocked, true, expected('the hook reminds without the project\'s write lock', facts));
});

test('a recorded wait shows in status and silences one end of a turn, and the next one draws a reminder', async t => {
  const facts = await candidateFacts(t, MODULE, 'recordedWait');
  assert.equal(facts.recorded.ok, true, expected('the controller can record a wait for the user', facts.recorded));
  assert.equal(facts.wait?.reason, 'user', expected('status shows the latest wait with its reason', facts.wait));
  assert.ok(facts.wait?.recordedAt, expected('status shows the time of the latest wait', facts.wait));
  assert.deepEqual(facts.waited, { blocked: false, printedState: false }, expected('the waited turn ends without a reminder and without the run\'s state', facts.waited));
  assert.equal(facts.revisions.afterStop, facts.revisions.beforeStop, expected('the Stop event that uses the wait up writes no revision', facts.revisions));
  assert.equal(facts.admittedAcrossStop.ok, true, expected('a request stamped before the Stop that used the wait is admitted after that Stop and the next one', facts.admittedAcrossStop));
  assert.equal(facts.next.blocked, true, expected('the next end of a turn without a new wait draws a reminder', facts.next));
});

test('steps after a wait use it up, while a worker result after it leaves it standing', async t => {
  const facts = await candidateFacts(t, MODULE, 'waitUsedUp');
  for (const [name, result] of Object.entries(facts.writes)) assert.equal(result.ok, true, expected(`the write "${name}" is recorded, so the ends of the turns are judged after it`, result));
  assert.equal(facts.afterStep.blocked, true, expected('a turn in which the controller recorded a step after the wait draws a reminder', facts.afterStep));
  assert.equal(facts.afterWorker.blocked, false, expected('a worker result recorded after the wait leaves it standing', facts.afterWorker));
});
