'use strict';

// The three points that the user deferred from the spec to this suite on 2026-12-17, as the feature record's section "For the
// acceptance suite" lists them. These cases failed on 3.3.58 until the cut landed in 4.0.0, except where a case notes that 3.3.58 already behaves as v4 must.

const assert = require('node:assert/strict');
const test = require('node:test');
const { builds, candidateFacts, expected, requireTranscript, runScenario, workFolder } = require('./builds');
const contract = require('./v4-contract.cjs');

// The feature record defers both the attempt and the record. The attempt is an instruction to the controller in the shipped handover
// skill, which only a model or an installed-host check can exercise (see the README), so this case covers the record alone.
test('a Codex controller\'s native goal is still recorded and shown in status (3.3.58 already does)', async t => {
  const facts = await candidateFacts(t, 'scenarios/releases.cjs', 'codexGoal');
  assert.deepEqual(facts.continuation, { verified: true, kind: 'goal' }, expected('status shows the recorded native goal', facts.continuation));
});

// The handover differs by host, since only Codex asks for a continuation outcome in v4, so the case runs on both.
for (const host of ['codex', 'claude']) {
  test(`the next new run after an update uses the updated release and says which release that is, on ${host}`, async t => {
    const facts = await candidateFacts(t, 'scenarios/releases.cjs', 'nextRunAfterUpdate', { host });
    assert.equal(facts.handover.ok, true, expected('the handover after the update proceeds', facts.handover));
    assert.equal(facts.servedBy, facts.installed, expected(`the installed release ${facts.installed} served the handover`, facts.servedBy));
    assert.equal(facts.release, facts.installed, expected(`the new run uses the installed release ${facts.installed}`, facts.release));
    assert.equal(facts.announced, facts.installed, expected('the handover names the release whose instructions the controller follows', facts.announced));
  });
}

test('compact-history and its offers in Ready are gone', async t => {
  const facts = await candidateFacts(t, 'scenarios/deferred.cjs', 'compactionGone');
  assert.equal(facts.compactHistory.code, contract.UNKNOWN_ADMIN_ACTION, expected('the administrative entry refuses compact-history as an unknown action', facts.compactHistory));
  const offered = contract.offeredAdminActions(facts.compactHistory.message);
  assert.ok(offered.length > 0 && !offered.includes('compact-history'), expected(`the refusal's list of actions no longer offers compact-history (offered: ${JSON.stringify(offered)})`, facts.compactHistory));
  assert.equal(facts.ready.ok, true, expected('Ready works on a project with a running v4 run', facts.ready));
  assert.deepEqual(facts.readyCompaction ?? [], [], expected('Ready lists no compaction for the project\'s store', facts.readyCompaction));
});

test('Ready offers no compaction over an old store that 3.3.58 offered to finish compacting', async t => {
  const work = workFolder(t, 'oldCompaction');
  const shared = { shared: 'shared' };
  const left = requireTranscript(await runScenario(builds.baseline(), { module: 'scenarios/deferred.cjs', name: 'compactedOld3x' }, work, shared)).facts;
  assert.deepEqual(left.left, { store: 3, backup: 2 }, `SETUP: 3.3.58 did not leave a compact store beside its backup: ${JSON.stringify(left)}`);
  assert.ok(left.offered?.length > 0, `SETUP: 3.3.58's Ready offered no compaction over the store, so the case would test nothing: ${JSON.stringify(left)}`);
  const facts = requireTranscript(await runScenario(builds.candidate(), { module: 'scenarios/deferred.cjs', name: 'oldCompaction' }, work, shared)).facts;
  assert.equal(facts.oldFiles.present, true, `SETUP: the old store or its backup was missing before the candidate ran: ${JSON.stringify(facts.oldFiles)}`);
  assert.equal(facts.oldFiles.backupKept, true, expected('the candidate keeps the backup that the compaction left beside the old store', facts.oldFiles));
  assert.equal(facts.oldFiles.unchanged, true, expected('the old store and its backup keep their bytes through setup and Ready', facts.oldFiles));
  assert.equal(facts.ready.ok, true, expected('Ready works over the old store', facts.ready));
  assert.deepEqual(facts.readyCompaction ?? [], [], expected('Ready lists no compaction for the old store that 3.3.58 offered to finish', facts.readyCompaction));
});

test('the report of unfinished old work says that the work can be continued only on 3.3.x', async t => {
  const facts = await candidateFacts(t, 'scenarios/old-store.cjs', 'unfinished', { version: 3 });
  assert.equal(facts.first.code, contract.OLD_STORE_WAIT, expected('the handover reports the unfinished work', facts.first));
  assert.ok(facts.first.ways?.includes(contract.LEAVE_OLD_WORK), expected(`the report offers to leave the work through ${contract.LEAVE_OLD_WORK}`, facts.first));
  assert.match(facts.first.message, /only on 3\.3/i, expected('the report says the work can be continued only on 3.3.x', facts.first));
});
