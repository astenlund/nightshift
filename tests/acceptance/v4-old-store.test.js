'use strict';

// Acceptance evidence, "An old store" (commitments 1 and 2). These cases failed on 3.3.58 until the cut landed in 4.0.0.

const assert = require('node:assert/strict');
const test = require('node:test');
const { builds, candidateFacts, expected, requireTranscript, runScenario, workFolder } = require('./builds');
const contract = require('./v4-contract.cjs');

const MODULE = 'scenarios/old-store.cjs';
const SHARED = { shared: 'shared' };

function assertWaits(result, ids, what) {
  assert.equal(result.code, contract.OLD_STORE_WAIT, expected(`${what} waits for the user's decision with ${contract.OLD_STORE_WAIT}`, result));
  for (const id of ids) assert.match(result.message, new RegExp(id), expected(`the report names the unfinished record ${id}`, result));
  assert.ok(result.ways?.includes(contract.LEAVE_OLD_WORK), expected(`the report offers to leave the work through ${contract.LEAVE_OLD_WORK}`, result));
}

// The report, Ready's list, the decision and the handover after it, for unfinished work that the given ids name.
function assertReportedAndSettled(facts, ids, what) {
  assertWaits(facts.first, ids, what);
  for (const id of ids) assert.ok(facts.ready?.some(record => record.id === id), expected(`Ready lists the unfinished record ${id}`, facts.ready));
  assert.equal(facts.decision.ok, true, expected('the runtime records the decision', facts.decision));
  assert.equal(facts.second.ok, true, expected('the handover proceeds after the decision', facts.second));
  assert.equal(facts.oldBytesUnchanged, true, expected('the old files keep their bytes', facts.oldBytesUnchanged));
}

// Runs a scenario of this module on the baseline, then one on the candidate, over the same project.
async function fromBaseline(t, label, writer, reader, options = {}) {
  const work = workFolder(t, label);
  const written = requireTranscript(await runScenario(builds.baseline(), { module: MODULE, name: writer }, work, { ...SHARED, ...options })).facts;

  return { written, facts: requireTranscript(await runScenario(builds.candidate(), { module: MODULE, name: reader }, work, { ...SHARED, ...options })).facts, work };
}

for (const [label, options] of [['version 1', { version: 1 }], ['version 2', { version: 2 }], ['version 3', { version: 3 }], ['.claude/runs', { version: 1, layout: 'claude' }]]) {
  test(`unfinished work in an old store of ${label} is reported, waits for the decision, then hands over without changing the old file`, async t => {
    const facts = await candidateFacts(t, MODULE, 'unfinished', options);
    assertReportedAndSettled(facts, [facts.oldId], 'a handover over unfinished old work');
  });
}

for (const kind of ['undelivered-report', 'pending-followup', 'open-review']) {
  test(`an old ${kind} that 3.3.58 left is reported as unfinished work, waits for the decision, then hands over`, async t => {
    const { written, facts } = await fromBaseline(t, kind, 'writeUnfinished3x', 'unfinishedFrom3x', { kind });
    assert.ok(written.id, `SETUP: 3.3.58 left no record for ${kind}`);
    assertReportedAndSettled(facts, [written.id], `a handover over an old ${kind}`);
  });
}

test('an old store that holds only finished, retired and closed records hands over without a question', async t => {
  const { written, facts } = await fromBaseline(t, 'finishedOnly', 'writeFinished3x', 'finishedOnly');
  assert.deepEqual([written.written.complete, written.written.closed, written.written.retired, written.written.certificates], ['complete', 'closed', 'retired', [true]], `SETUP: 3.3.58 did not leave the records the case needs: ${JSON.stringify(written)}`);
  assert.equal(facts.first.ok, true, expected('the handover proceeds without a question', facts.first));
  assert.equal(facts.oldBytesUnchanged, true, expected('the old store keeps its bytes', facts.oldBytesUnchanged));
});

test('work that 3.3.x adds to the old store after a decision is reported at the next handover', async t => {
  const work = workFolder(t, 'addedAfterDecision');
  const run = async (build, name, options = {}) => requireTranscript(await runScenario(builds[build](), { module: MODULE, name }, work, { ...SHARED, ...options })).facts;
  // All four processes run before any v4 assertion, so the setup guard on 3.3.58's later write is checked whatever the candidate does.
  // The later writer is a host that still runs 3.3.x with a profile of its own, so the case tests its write to the old store and not a
  // fresh 3.3.x setup on the profile that the candidate upgraded.
  const stopped = await run('baseline', 'stoppedWork3x');
  const decided = await run('candidate', 'decideOldWork');
  const later = await run('baseline', 'laterWork3x', { profile: 'still-on-3x' });
  const next = await run('candidate', 'nextHandover');
  assert.ok(stopped.id && later.id, `SETUP: 3.3.58 did not leave the stopped delivery and the later review context: ${JSON.stringify({ stopped, later })}`);
  assertWaits(decided.first, [stopped.id], 'the first handover over the stopped old delivery');
  assert.equal(decided.decision.ok, true, expected('the runtime records the decision', decided.decision));
  assertWaits(next.first, [later.id], 'the next handover over the review context that 3.3.x opened after the decision');
  // Commitment 2 holds a handover only for work that no earlier decision covers, so the later report lists the new work alone.
  assert.doesNotMatch(next.first.message ?? '', new RegExp(stopped.id), expected(`the next report does not list again the delivery ${stopped.id} that the earlier decision covered`, next.first));
});

test('work that 3.3.x adds after the list was shown and before the user replies is not covered by the reply', async t => {
  const work = workFolder(t, 'addedBeforeReply');
  const run = async (build, name, options = {}) => requireTranscript(await runScenario(builds[build](), { module: MODULE, name }, work, { ...SHARED, ...options })).facts;
  const stopped = await run('baseline', 'stoppedWork3x');
  const shown = await run('candidate', 'showOldWork');
  const later = await run('baseline', 'laterWork3x', { profile: 'still-on-3x' });
  const replied = await run('candidate', 'replyToList');
  const next = await run('candidate', 'nextHandover');
  assert.ok(stopped.id && later.id, `SETUP: 3.3.58 did not leave the stopped delivery and the later review context: ${JSON.stringify({ stopped, later })}`);
  assertWaits(shown.first, [stopped.id], 'the handover that shows the stopped old delivery');
  assert.equal(replied.decision.ok, true, expected('the runtime records the reply to the list it showed', replied.decision));
  // Commitment 2: a decision covers only the list that the user was shown, so the work added before the reply waits for its own.
  assertWaits(next.first, [later.id], 'the next handover over the review context that 3.3.x opened before the reply');
  assert.doesNotMatch(next.first.message ?? '', new RegExp(stopped.id), expected(`the next report does not list again the delivery ${stopped.id} that the reply covered`, next.first));
});

test('a reply covers only the list it answers when another refusal showed later work before the reply', async t => {
  const work = workFolder(t, 'refusalBeforeReply');
  const run = async (build, name, options = {}) => requireTranscript(await runScenario(builds[build](), { module: MODULE, name }, work, { ...SHARED, ...options })).facts;
  const stopped = await run('baseline', 'stoppedWork3x');
  const shown = await run('candidate', 'showOldWork');
  const later = await run('baseline', 'laterWork3x', { profile: 'still-on-3x' });
  // Another session's handover shows the stopped delivery and the later review context before the first user's reply arrives.
  const intervening = await run('candidate', 'showOldWork');
  const replied = await run('candidate', 'replyToList', { report: shown.report });
  const next = await run('candidate', 'nextHandover');
  assert.ok(stopped.id && later.id, `SETUP: 3.3.58 did not leave the stopped delivery and the later review context: ${JSON.stringify({ stopped, later })}`);
  assertWaits(shown.first, [stopped.id], 'the handover that shows the stopped old delivery');
  assertWaits(intervening.first, [stopped.id, later.id], 'the intervening handover that shows both');
  assert.ok(shown.report, expected('the refusal names the list it showed, which the reply sends back', shown));
  assert.equal(replied.decision.ok, true, expected('the runtime records the reply to the list it showed', replied.decision));
  // Commitment 2: a decision covers only the list that the user was shown, not the later list that another refusal showed.
  assertWaits(next.first, [later.id], 'the next handover over the review context that the reply did not cover');
  assert.doesNotMatch(next.first.message ?? '', new RegExp(stopped.id), expected(`the next report does not list again the delivery ${stopped.id} that the reply covered`, next.first));
});

test('an unreadable old store is reported and settled by the decision', async t => {
  const facts = await candidateFacts(t, MODULE, 'unreadable');
  assertReportedAndSettled(facts, [], 'a handover over an unreadable store');
  assert.deepEqual(facts.unreadable, ['.nightshift/runs/state.sqlite'], expected(`the report holds a ${contract.UNREADABLE_STORE} condition that names the store file it could not read`, { unreadable: facts.unreadable, ...facts.first }));
});

test('a compaction swap that 3.3.58 left interrupted is reported with the work its backup holds and settled by the decision', async t => {
  const { written, facts } = await fromBaseline(t, 'interruptedCompaction', 'interruptCompaction3x', 'interruptedFrom3x');
  assert.deepEqual({ compaction: written.left.compaction, store: written.left.store, backup: written.left.backup, build: written.left.build }, { compaction: 'compaction-swap-incomplete', store: false, backup: 2, build: 3 }, `SETUP: 3.3.58 did not leave an interrupted swap: ${JSON.stringify(written)}`);
  assertReportedAndSettled(facts, [written.left.id], 'a handover over an interrupted compaction');
  assert.match(facts.first.message, contract.INTERRUPTED_COMPACTION, expected('the report mentions the interrupted compaction or its backup file', facts.first));
});

test('a compaction whose first rename 3.3.58 left blocked is reported beside a store of finished records and settled by the decision', async t => {
  const { written, facts } = await fromBaseline(t, 'interruptedFirstRename', 'interruptFirstRename3x', 'interruptedFrom3x');
  assert.deepEqual(written.left, { compaction: 'compaction-swap-incomplete', store: true, backup: false, build: true }, `SETUP: 3.3.58 did not leave the original beside its build: ${JSON.stringify(written)}`);
  // The store holds only a finished record, so the interruption is the only reason for the handover to wait.
  assertReportedAndSettled(facts, [], 'a handover beside an interrupted compaction');
  assert.match(facts.first.message, contract.INTERRUPTED_COMPACTION, expected('the report mentions the interrupted compaction or its build file', facts.first));
});

test('a backup that an interrupted swap left beside a fresh 3.3.58 store is reported with the work it holds', async t => {
  const work = workFolder(t, 'freshStoreAfterSwap');
  const run = async (build, name) => requireTranscript(await runScenario(builds[build](), { module: MODULE, name }, work, SHARED)).facts;
  const interrupted = await run('baseline', 'interruptCompaction3x');
  const fresh = await run('baseline', 'freshStoreAfterSwap3x');
  const facts = await run('candidate', 'interruptedFrom3x');
  assert.equal(interrupted.left.compaction, 'compaction-swap-incomplete', `SETUP: 3.3.58 did not leave an interrupted swap: ${JSON.stringify(interrupted)}`);
  assert.ok(fresh.fresh && fresh.store, `SETUP: 3.3.58 did not create a fresh store beside the interrupted swap: ${JSON.stringify(fresh)}`);
  assertWaits(facts.first, [interrupted.left.id], 'a handover over a backup beside a fresh store');
  assert.match(facts.first.message, contract.INTERRUPTED_COMPACTION, expected('the report mentions the interrupted compaction or its backup file', facts.first));
});

test('an old store that is busy for a moment is read again and its unfinished work reported', async t => {
  const facts = await candidateFacts(t, MODULE, 'busy');
  assert.ok(facts.lockMet && facts.reads.met, `SETUP: no statement of the handover met the lock on the old store, by failing or by waiting until the lock was let go, so the case did not test a busy read: ${JSON.stringify(facts.reads)}`);
  // A handover that took the busy store for an absent one would proceed as if the project had no history.
  assertWaits(facts.first, [facts.oldId], 'a handover over a busy old store with unfinished work');
  assert.equal(facts.reads.readAfter, true, expected('the runtime read the old store\'s rows after the lock was let go', facts.reads));
});

test('an old store that stays busy after the retries is refused with a request to retry and no decision to leave its work', async t => {
  const facts = await candidateFacts(t, MODULE, 'busyThroughRetries');
  assert.ok(facts.heldThrough, `SETUP: the lock holder did not keep the old store locked until the handover answered: ${JSON.stringify(facts)}`);
  assert.equal(facts.first.code, contract.OLD_STORE_BUSY, expected('the handover is refused because the old store stays busy', facts.first));
  assert.ok(!(facts.first.ways ?? []).includes(contract.LEAVE_OLD_WORK), expected('the refusal offers no decision to leave work it could not list', facts.first));
});

for (const first of ['handover', 'review']) {
  test(`a decision made at a ${first} covers the same unchanged list at the other entry point`, async t => {
    const facts = await candidateFacts(t, MODULE, 'decisionAcrossEntries', { first });
    assertWaits(facts.first, [facts.oldId], `the ${first} over the stopped old delivery`);
    assert.equal(facts.decision.ok, true, expected('the runtime records the decision', facts.decision));
    assert.equal(facts.other.ok, true, expected('the other entry point proceeds on the same decision', facts.other));
  });
}

test('a new review context waits for the decision as a handover does', async t => {
  const facts = await candidateFacts(t, MODULE, 'reviewContext');
  assertWaits(facts.first, [facts.oldId], 'a new review context over unfinished old work');
  assert.equal(facts.decision.ok, true, expected('the runtime records the decision', facts.decision));
  assert.equal(facts.second.ok, true, expected('the review context opens after the decision', facts.second));
});
