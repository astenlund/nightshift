'use strict';

// Acceptance evidence, "Hook evidence" and "After /clear" (commitments 11 and 12). Hook evidence is read from status, so its cases run
// on both hosts; the cases about the continuation record and /clear concern Claude Code alone. These cases failed on 3.3.58 until the cut landed in 4.0.0.

const assert = require('node:assert/strict');
const test = require('node:test');
const { candidateFacts, expected } = require('./builds');
const contract = require('./v4-contract.cjs');

const MODULE = 'scenarios/hooks.cjs';
const CLAUDE = { host: 'claude' };

function assertUnconfirmed(evidence, reason, what) {
  assert.equal(evidence?.state, contract.HOOK_UNCONFIRMED, expected(`status says "unconfirmed" for ${what}`, evidence));
  assert.equal(evidence?.reason, reason, expected(`the reason is ${reason}`, evidence));
}

for (const host of ['claude', 'codex']) {
  const options = { host };

  test(`on ${host}, status says "unconfirmed" for a session whose hooks did not run, and the handover is not refused`, async t => {
    const facts = await candidateFacts(t, MODULE, 'noSessionStart', options);
    assert.equal(facts.handover.ok, true, expected('a missing activation never refuses a handover', facts.handover));
    assertUnconfirmed(facts.evidence, contract.NO_SESSION_START, 'a session without a SessionStart event');
  });

  test(`on ${host}, status says "unconfirmed" until the first turn ends with a Stop event, then "confirmed"`, async t => {
    const facts = await candidateFacts(t, MODULE, 'stopHook', options);
    assert.equal(facts.handover.ok, true, expected('the handover proceeds', facts.handover));
    assertUnconfirmed(facts.beforeStop, contract.NO_STOP_YET, 'a session whose Stop hook has not run');
    assert.equal(facts.afterStop?.state, contract.HOOK_CONFIRMED, expected('status says "confirmed" after a Stop event', facts.afterStop));
  });

  test(`on ${host}, status says "unconfirmed" for a session opened before the hooks were registered`, async t => {
    const facts = await candidateFacts(t, MODULE, 'openedBeforeRegistration', options);
    assert.equal(facts.handover.ok, true, expected('the handover proceeds', facts.handover));
    assertUnconfirmed(facts.evidence, contract.NO_SESSION_START, 'a session opened before registration');
  });
}

test('on Claude Code, work starts after a handover without a continuation record', async t => {
  const facts = await candidateFacts(t, MODULE, 'workWithoutContinuation', CLAUDE);
  assert.equal(facts.handover.ok, true, expected('the handover needs no continuation outcome', facts.handover));
  assert.equal(facts.start.ok, true, expected('dependent work starts without a continuation record', facts.start));
});

test('after /clear with a complete previous run, a new run starts and the Stop hook protects it', async t => {
  const facts = await candidateFacts(t, MODULE, 'clearAfterComplete', CLAUDE);
  assert.equal(facts.handover.ok, true, expected('the new session starts a new run without a refusal', facts.handover));
  assert.equal(facts.stop, 'block', expected('the Stop hook protects the new run', facts.stop));
  assert.equal(facts.evidence?.state, contract.HOOK_CONFIRMED, expected('status confirms the protection after the Stop event', facts.evidence));
});

test('after /clear with an unfinished previous run, the notice names it and warns, and the new session takes it over', async t => {
  const facts = await candidateFacts(t, MODULE, 'clearTakeover', CLAUDE);
  assert.match(facts.notice ?? '', new RegExp(facts.runId), expected('the SessionStart notice names the unfinished run', facts.notice));
  assert.match(facts.notice ?? '', contract.CLEARED_WARNING, expected('the notice warns that Nightshift checks only the workers the run recorded', facts.notice));
  assert.equal(facts.takeover.ok, true, expected('the new session in the same process takes the run over', facts.takeover));
});

test('after /clear, a run with a recorded worker whose end is unknown is neither taken over nor closed', async t => {
  const facts = await candidateFacts(t, MODULE, 'clearWithWorker', CLAUDE);
  assert.equal(facts.takeover.code, 'worker-activity-unknown', expected('the takeover is refused while the recorded worker may still write', facts.takeover));
  assert.equal(facts.close.manifest?.ineligible?.[0]?.code, 'worker-activity-unknown', expected('the close is refused while the recorded worker may still write', facts.close));
});

for (const host of ['claude', 'codex']) {
  test(`a Stop event of a session's earlier run does not confirm its next run, and a new Stop does, on ${host}`, async t => {
    const facts = await candidateFacts(t, MODULE, 'stopBeforeNextRun', { host });
    assert.equal(facts.handover.ok, true, `SETUP: the next handover did not proceed: ${JSON.stringify(facts.handover)}`);
    assert.equal(facts.beforeStop?.state, contract.HOOK_UNCONFIRMED, expected('the next run is unconfirmed until a Stop event since the session took it', facts.beforeStop));
    assert.equal(facts.afterStop?.state, contract.HOOK_CONFIRMED, expected('a Stop event after the session took the run confirms it', facts.afterStop));
  });
}

test('after /clear with an unfinished previous run, the new session closes it and starts a new run', async t => {
  // The close checks that the former controller's process has ended, which a /clear in the same process never shows today.
  const facts = await candidateFacts(t, MODULE, 'clearClose', CLAUDE);
  assert.equal(facts.close.close?.ok, true, expected('the new session closes the previous run', facts.close));
  assert.equal(facts.handover.ok, true, expected('a new run starts after the close', facts.handover));
});
