'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { RunStore } = require('../internal/runtime/store');
const { handleHook } = require('../internal/runtime/hook');
const { execute } = require('../internal/runtime/cli');
const { transition } = require('../internal/runtime/lifecycle');
const { continuationForRequest } = require('../internal/runtime/continuation-health');
const { executeWithFixtureController, fixtureControllerClaim } = require('./fixtures/controller-claim');

const actor = { host: 'codex', session: 'continuation-owner' };
const mechanism = { verified: true, kind: 'goal', evidence: 'Observed active native goal in isolated fixture' };

function fixture(t, options = {}) {
  const parent = path.resolve(__dirname, '../.tmp/continuation-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'run-'));
  const store = new RunStore(root, { create: true });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  store.create({
    objective: 'Preserve interrupted delivery', authority: 'User agreed the work', controller: actor,
    tasks: [{ id: 'work', title: 'Work', agreement: { source: 'User', outcome: 'Deliver the agreed behavior' } }],
    ...options,
  });
  const act = request => store.update(actor, store.read().revision, request.action, state => transition(state, request));
  const hook = (event = 'Stop', session = actor.session) => handleHook({ cwd: root, session_id: session, hook_event_name: event });
  const block = kind => act({ action: 'block', taskId: 'work', blocker: { kind, reason: 'Fixture boundary', recoveryAttempted: 'Reconciled current evidence' } });
  const handover = () => act({ action: 'handover', authority: 'User handed over agreed work', mechanism });
  const invalidate = (reason = 'Native goal is blocked') => act({ action: 'invalidate-continuation', reason });
  const fail = (reason = 'Native goal inspection failed') => act({ action: 'continuation', mechanism: { verified: false, kind: 'goal', reason } });
  const claim = () => act({ action: 'claim-controller', claim: { controller: actor, process: { pid: 123, created: 'fixture-incarnation', name: 'codex.exe' }, revision: store.read().revision + 1, observedAt: new Date().toISOString() } });

  return { root, store, act, hook, block, handover, invalidate, fail, claim };
}

test('recorded handover keeps Stop protection after continuation invalidation', t => {
  const f = fixture(t);
  f.handover();
  const handover = f.store.read().handover;
  f.invalidate();
  const state = f.store.read();
  assert.equal(state.mode, undefined);
  assert.equal(state.status, 'running');
  assert.deepEqual(state.handover, handover);
  assert.equal(state.continuation.verified, false);
  assert.equal(f.hook().decision, 'block');
  assert.deepEqual(f.hook('Stop', 'former-owner'), {});
});

test('accepted delivery is protected before its continuation outcome is recorded, and the reminder writes no revision', t => {
  const pending = fixture(t);
  const revision = pending.store.read().revision;
  assert.equal(pending.hook().decision, 'block');
  assert.equal(pending.store.read().revision, revision);

  const handed = fixture(t);
  handed.act({ action: 'handover', authority: 'User handed over with continuation unavailable' });
  assert.equal(handed.store.read().mode, undefined);
  assert.equal(handed.store.read().continuation, null);
  assert.equal(handed.hook().decision, 'block');
});

test('handover with failed continuation pauses for a user decision after workers finish', t => {
  const f = fixture(t);
  f.handover();
  f.invalidate();
  f.fail();
  f.block('user-decision');
  f.act({ action: 'worker', worker: { id: 'review', session: 'independent-reviewer', role: 'reviewer', assignment: 'Review the cumulative change', writes: [] } });
  assert.equal(f.hook().decision, 'block');
  f.act({ action: 'worker-finished', workerId: 'review', status: 'complete', evidence: 'Observed reviewer process termination' });
  const revision = f.store.read().revision;
  const pause = f.hook();
  assert.equal(pause.decision, undefined);
  assert.match(pause.systemMessage, /paused on user decisions/);
  assert.match(pause.systemMessage, /closing remains due/);
  assert.equal(f.store.read().revision, revision);
});

test('downgraded handover protects all closing stages before yielding blocked work', t => {
  const f = fixture(t);
  f.handover();
  f.invalidate();
  f.block('capability');
  assert.equal(f.hook().decision, 'block');
  f.act({ action: 'retrospective', evidence: 'Completed retrospective with the unresolved capability recorded' });
  assert.equal(f.hook().decision, 'block');
  const reportPath = '.nightshift/runs/reports/continuation.md';
  fs.mkdirSync(path.dirname(path.join(f.root, reportPath)), { recursive: true });
  fs.writeFileSync(path.join(f.root, reportPath), '# Report\n\nCapability remains unavailable.\n');
  f.act({ action: 'report', path: reportPath });
  assert.equal(f.hook().decision, 'block');
  f.act({ action: 'triage', evidence: 'Unanswered decisions preserved for the user' });
  assert.match(f.hook().systemMessage, /unfinished blocked work/);
});

test('claim refreshes and new negative observations cannot evade three Stop reminders', t => {
  const f = fixture(t);
  f.handover();
  f.invalidate();
  for (let reminder = 1; reminder <= 3; reminder++) {
    f.claim();
    f.invalidate(`Native goal remains blocked at observation ${reminder}`);
    const before = f.store.read().revision;
    assert.equal(f.hook().decision, 'block', `reminder ${reminder}`);
    assert.equal(f.store.read().revision, before, `reminder ${reminder} writes no revision`);
  }
  f.claim();
  f.invalidate('Native inspection still reports no active goal');
  const revision = f.store.read().revision;
  const exhausted = f.hook();
  assert.equal(exhausted.continue, false);
  assert.match(exhausted.stopReason, /three reminders/);
  assert.equal(f.store.read().revision, revision);
  assert.equal(f.store.read().status, 'running');
});

test('real task progress resets Stop reminders after a recorded continuation failure', t => {
  const f = fixture(t);
  f.handover();
  f.invalidate();
  f.fail();
  for (let i = 0; i < 3; i++) assert.equal(f.hook().decision, 'block');
  assert.equal(f.hook().continue, false);
  f.act({ action: 'start-task', taskId: 'work' });
  // The progress restores a full allowance of three reminders.
  for (let i = 0; i < 3; i++) assert.equal(f.hook().decision, 'block');
  assert.equal(f.hook().continue, false);
  assert.equal(f.store.read().mode, undefined);
});

test('an explicit user stop wins over downgraded handover protection', t => {
  const f = fixture(t);
  f.handover();
  f.invalidate();
  f.act({ action: 'stop', kind: 'user-stop', reason: 'User interrupted the work' });
  assert.equal(f.store.read().status, 'stopped');
  assert.equal(f.store.read().stop.kind, 'user-stop');
  assert.deepEqual(f.hook(), {});
});

test('an exhausted deadline stops a handed-over attended run before reminding', t => {
  const f = fixture(t);
  f.handover();
  f.invalidate();
  f.store.update(actor, f.store.read().revision, 'fixture-deadline', state => { state.limits.deadlineUtc = '2000-01-01T00:00:00Z'; });
  const output = f.hook();
  assert.equal(output.continue, false);
  assert.match(output.stopReason, /deadline/);
  assert.equal(f.store.read().status, 'stopped');
  assert.equal(f.store.read().stop.kind, 'resource-limit');
});

test('invalidation of a stopped run preserves the stop and cannot resume it', t => {
  const f = fixture(t);
  f.handover();
  f.act({ action: 'stop', kind: 'user-stop', reason: 'User paused this work' });
  const stop = f.store.read().stop;
  f.invalidate();
  assert.equal(f.store.read().status, 'stopped');
  assert.equal(f.store.read().mode, undefined);
  assert.deepEqual(f.store.read().stop, stop);
  assert.deepEqual(f.hook(), {});
});

// A delivery created through handover in its own project, for cases that need acceptance identity or the full execute path. A Codex
// owner records its native goal; a Claude Code owner records no continuation outcome.
function accepted(t, host = 'claude') {
  const parent = path.resolve(__dirname, '../.tmp/continuation-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'accepted-'));
  const store = new RunStore(root, { create: true });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const owner = { host, session: randomUUID() };
  const request = { action: 'handover', controller: owner, authority: 'Explicit fixture handover', objective: 'Continue accepted work', mechanism: host === 'codex' ? mechanism : undefined, tasks: [{ id: 'work', title: 'Work', agreement: { source: 'fixture user', outcome: 'Honor the acceptance boundary' } }] };

  return { root, store, owner, request };
}

test('acceptance replay on Claude Code returns the same run and admits engineering without a continuation record', async t => {
  // Arrange
  const value = accepted(t);
  const input = { ...value.request, handoverId: randomUUID(), controllerClaim: fixtureControllerClaim(value.owner) };
  const { store } = value;
  const original = store.create(input);

  // Act
  const replayed = store.create(input);
  await executeWithFixtureController(value.root, { action: 'start-task', actor: value.owner, revision: replayed.revision, taskId: 'work' });

  // Assert
  assert.equal(replayed.id, original.id);
  assert.equal(replayed.revision, original.revision);
  assert.equal(replayed.continuation, null);
  assert.equal(store.read().tasks[0].status, 'active');
});

for (const bookkeeping of ['observation-cycle', 'claim', 'acceptance-replay']) {
  test(`${bookkeeping} preserves the no-progress count across four yields`, t => {
    // Arrange
    const value = accepted(t, bookkeeping === 'observation-cycle' ? 'codex' : 'claude');
    const input = { ...value.request, handoverId: randomUUID() };
    const { store } = value;
    store.create(input);
    const act = request => store.update(value.owner, store.read().revision, request.action, current => transition(current, request));
    const failure = { action: 'continuation', mechanism: { verified: false, kind: 'goal', operation: 'inspect', reason: 'Unchanged fixture inspection failure' } };
    if (bookkeeping === 'observation-cycle') act(failure);
    const stop = () => handleHook({ cwd: value.root, session_id: value.owner.session, hook_event_name: 'Stop' });

    // Act
    const responses = [];
    for (let index = 0; index < 4; index++) {
      if (bookkeeping === 'observation-cycle') { act({ action: 'invalidate-continuation', reason: 'Refresh before yield' }); act(failure); }
      else if (bookkeeping === 'claim') store.update(value.owner, store.read().revision, 'claim-controller', current => { current.controllerClaim = { controller: value.owner, process: null, reason: 'Fixture observation', revision: current.revision + 1 }; });
      else store.create(input);
      const revision = store.read().revision;
      responses.push(stop());
      assert.equal(store.read().revision, revision, 'a reminder writes no revision');
    }
    store.update(value.owner, store.read().revision, 'fixture-substantive-progress', current => { current.tasks[0].status = 'active'; });
    const afterProgress = stop();

    // Assert
    assert.deepEqual(responses.slice(0, 3).map(response => response.decision), ['block', 'block', 'block']);
    assert.equal(responses[3].continue, false);
    assert.match(responses[3].stopReason, /three reminders/);
    assert.equal(afterProgress.decision, 'block');
  });
}

test('an identical Codex goal failure supplied at creation and on acceptance replay is recorded only once', t => {
  // Arrange
  const value = accepted(t, 'codex');
  const reason = 'Fixture native goal is unavailable';
  const input = { ...value.request, handoverId: randomUUID(), mechanism: { verified: false, kind: 'goal', operation: 'goal-inspection', reason } };
  const { store } = value;

  // Act
  const state = store.create(input);
  const replayed = store.create(input);

  // Assert
  assert.equal(state.followups.length, 1);
  assert.equal(state.followups[0].continuationFailure.occurrences, 1);
  assert.equal(state.continuation.operation, 'goal-inspection');
  assert.deepEqual(replayed.followups, state.followups);
});

for (const status of ['paused', 'stopped', 'limited', 'usageLimited', 'budgetLimited']) {
  test(`a Codex goal failure cannot reinterpret a ${status} native mechanism`, t => {
    // Arrange
    const value = accepted(t, 'codex');
    const { store } = value;
    const state = store.create(value.request);
    const before = structuredClone(state);

    // Act and assert
    assert.throws(() => continuationForRequest(state, { verified: false, kind: 'goal', status, reason: 'An authoritative native hold' }), { code: 'continuation-held' });
    assert.deepEqual(state, before);
  });
}

// A recorded wait (commitment 10) through the public operation: it writes no revision, shows in status, and silences only the next Stop
// event, and only while nothing but worker results came after it.
function recordWait(f, reason = 'Waiting for the user\'s answer') {
  return execute(f.root, { action: 'record-wait', actor, revision: f.store.read().revision, reason });
}

test('a recorded wait writes no revision, shows in status and silences one Stop before reminders resume', async t => {
  // Arrange
  const f = fixture(t);
  f.handover();
  const revision = f.store.read().revision;

  // Act
  const recorded = await recordWait(f);
  const status = await execute(f.root, { action: 'status', actor });
  const silenced = f.hook();
  const used = (await execute(f.root, { action: 'status', actor })).wait;
  const next = f.hook();

  // Assert
  assert.equal(recorded.recordedWait.reason, 'Waiting for the user\'s answer');
  assert.equal(f.store.read().revision, revision);
  assert.deepEqual(status.wait, { reason: 'Waiting for the user\'s answer', recordedAt: recorded.recordedWait.recordedAt, used: false });
  assert.deepEqual(silenced, {});
  assert.equal(used.used, true);
  assert.equal(next.decision, 'block');
});

test('a controller step after the wait leaves the next Stop to an ordinary reminder', async t => {
  // Arrange
  const f = fixture(t);
  f.handover();
  await recordWait(f);

  // Act
  f.act({ action: 'followup', item: { id: 'later', context: 'A step recorded after the wait', recommendation: 'Track' } });
  const result = f.hook();

  // Assert
  assert.equal(result.decision, 'block');
  assert.equal((await execute(f.root, { action: 'status', actor })).wait.used, false);
});

test('a worker result after the wait leaves it standing, and a Stop from another session does not use it up', async t => {
  // Arrange
  const f = fixture(t);
  f.handover();
  f.act({ action: 'worker', worker: { id: 'review', session: 'independent-reviewer', role: 'reviewer', assignment: 'Review the change', writes: [] } });
  await recordWait(f, 'Waiting for the in-host reviewer');

  // Act
  f.act({ action: 'worker-finished', workerId: 'review', status: 'complete', evidence: 'Observed reviewer process termination' });
  const foreign = f.hook('Stop', 'another-session');
  const owner = f.hook();

  // Assert
  assert.deepEqual(foreign, {});
  assert.deepEqual(owner, {});
  assert.equal(f.hook().decision, 'block');
});

test('a wait recorded after a block on a user decision silences the next Stop before the pause message', async t => {
  // Arrange
  const f = fixture(t);
  f.handover();
  f.block('user-decision');
  await recordWait(f);

  // Act
  const silenced = f.hook();
  const used = (await execute(f.root, { action: 'status', actor })).wait;
  const next = f.hook();

  // Assert
  assert.deepEqual(silenced, {});
  assert.equal(used.used, true);
  assert.match(next.systemMessage, /paused on user decisions for work/);
});

test('a wait stamped earlier than the one before it after a clock correction still shows in status and silences the next Stop', async t => {
  // Arrange
  const f = fixture(t);
  f.handover();
  const first = await recordWait(f, 'Waiting before the clock moved back');
  f.hook();
  await recordWait(f, 'Waiting after the clock moved back');
  const earlier = new Date(Date.parse(first.recordedWait.recordedAt) - 60000).toISOString();
  const db = new DatabaseSync(path.join(f.root, '.nightshift', 'runs', 'continuation-v4.sqlite'));
  try { db.prepare('UPDATE waits SET recorded_at=? WHERE reason=?').run(earlier, 'Waiting after the clock moved back'); } finally { db.close(); }

  // Act
  const status = await execute(f.root, { action: 'status', actor });
  const silenced = f.hook();

  // Assert
  assert.deepEqual(status.wait, { reason: 'Waiting after the clock moved back', recordedAt: earlier, used: false });
  assert.deepEqual(silenced, {});
});

test('an unreadable continuation file gives unavailable hook evidence and no wait without failing the operation', async t => {
  // Arrange
  const f = fixture(t);
  f.handover();
  await recordWait(f);
  const file = path.join(f.root, '.nightshift', 'runs', 'continuation-v4.sqlite');
  fs.rmSync(file);
  fs.mkdirSync(file);

  // Act
  const status = await execute(f.root, { action: 'status', actor });
  const followup = await execute(f.root, { action: 'followup', actor, revision: f.store.read().revision, item: { id: 'later', context: 'A step after the file became unreadable', recommendation: 'Track' } });

  // Assert
  assert.deepEqual(status.hookEvidence, { state: 'unavailable', reason: 'continuation-unreadable' });
  assert.equal(status.wait, null);
  assert.deepEqual(followup.hookEvidence, { state: 'unavailable', reason: 'continuation-unreadable' });
  assert.ok(f.store.read().followups.some(item => item.id === 'later'));
});

test('record-wait needs a nonempty reason and the current owner and revision', async t => {
  // Arrange
  const f = fixture(t);
  const revision = f.store.read().revision;

  // Act and assert
  await assert.rejects(execute(f.root, { action: 'record-wait', actor, revision, reason: '  ' }), { code: 'invalid-request' });
  await assert.rejects(execute(f.root, { action: 'record-wait', actor: { host: 'codex', session: 'intruder' }, revision, reason: 'Waiting' }), { code: 'stale-owner' });
  await assert.rejects(execute(f.root, { action: 'record-wait', actor, revision: revision + 1, reason: 'Waiting' }), { code: 'stale-owner' });
  assert.equal((await execute(f.root, { action: 'status', actor })).wait, null);
});
