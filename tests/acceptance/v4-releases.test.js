'use strict';

// Acceptance evidence, "Releases" (commitments 13 to 17). These cases failed on 3.3.58 until the cut landed in 4.0.0, except where a case notes that 3.3.58
// already behaves as v4 must.

const assert = require('node:assert/strict');
const test = require('node:test');
const { builds, candidateFacts, expected, requireTranscript, runScenario, workFolder } = require('./builds');
const contract = require('./v4-contract.cjs');

const MODULE = 'scenarios/releases.cjs';
// The refusal of a release that lacks the administrative entry through which close enters.
const MISSING_CLOSE_ENTRY = /Cannot find module '[^']*migration-cli\.js'/;

test('an update during a running run changes neither the run\'s release nor its hook text', async t => {
  const facts = await candidateFacts(t, MODULE, 'updateDuringRun', { host: 'claude' });
  assert.ok(facts.release.before, `SETUP: inspect named no release for the run before the update: ${JSON.stringify(facts.release)}`);
  assert.ok(facts.hooks.before.length > 0, `SETUP: setup registered no hook command in the profile: ${JSON.stringify(facts.hooks)}`);
  assert.equal(facts.release.after, facts.release.before, expected('the run keeps the release that created it', facts.release));
  assert.deepEqual(facts.hooks.after, facts.hooks.before, expected('the registered hook commands stay the same across the update', facts.hooks));
  assert.equal(facts.work.ok, true, expected('the running session keeps working after the update', facts.work));
  assert.equal(facts.work.release, facts.release.before, expected(`the run's own release ${facts.release.before} serves the work after the update`, facts.work));
});

test('the registered Stop hook still protects a run that outlasts an update', async t => {
  const facts = await candidateFacts(t, MODULE, 'stopAfterUpdate', { host: 'claude' });
  assert.deepEqual(facts.stop, { blocked: true, printedState: true }, expected('the Stop after the update reminds the controller with the run\'s state', facts.stop));
});

test('a session with another release takes over a stalled run and works with the run\'s release', async t => {
  const facts = await candidateFacts(t, MODULE, 'takeoverOtherRelease');
  assert.ok(facts.release.run, `SETUP: inspect named no release for the run before the takeover: ${JSON.stringify(facts.release)}`);
  assert.ok(facts.adopterRelease && facts.adopterRelease !== facts.release.run, `SETUP: the new session did not use another release than the run's before the takeover: ${JSON.stringify(facts)}`);
  assert.equal(facts.takeover.ok, true, expected('the session that used the newer release takes the run over', facts.takeover));
  assert.equal(facts.adoptedBy, facts.release.run, expected(`the run's own release ${facts.release.run} serves the takeover itself`, facts.adoptedBy));
  assert.equal(facts.release.afterTakeover, facts.release.run, expected('the run keeps its own release after the takeover', facts.release));
  for (const [label, served] of [['resume', facts.resume], ['work', facts.continued]]) {
    assert.equal(served.ok, true, expected(`the ${label} after the takeover proceeds`, served));
    assert.equal(served.release, facts.release.run, expected(`the run's own release ${facts.release.run} serves the ${label} after the takeover`, served));
  }
});

test('a later release closes a run that its own release cannot close (3.3.58 already does)', async t => {
  const facts = await candidateFacts(t, MODULE, 'laterReleaseCloses');
  // The fixture release lacks the administrative entry that close enters through, so the guard holds only when the run's own release
  // answered the first attempt and refused because that entry is missing, not for some other reason.
  const refused = facts.ownRelease.manifest?.ok === false ? facts.ownRelease.manifest : facts.ownRelease.close;
  assert.ok(facts.runRelease && facts.ownRelease.servedBy === facts.runRelease, `SETUP: the run's own release ${facts.runRelease} did not answer the first close attempt: ${JSON.stringify(facts.ownRelease)}`);
  // Node names the module it could not find in quotes; a missing dependency of the entry would name another module there.
  assert.ok(refused?.ok === false && MISSING_CLOSE_ENTRY.test(refused.message ?? ''), `SETUP: the run's own release did not refuse the close for want of its close entry, so the case cannot show that only a later release can: ${JSON.stringify(facts.ownRelease)}`);
  assert.equal(facts.close.close?.ok, true, expected('the installed release closes the run', facts.close));
  assert.equal(facts.close.servedBy, facts.laterRelease, expected(`the installed release ${facts.laterRelease} serves the close`, facts.close));
});

test('after an update, the installed release serves the closing work and the report confirmation of a run marked complete', async t => {
  const facts = await candidateFacts(t, MODULE, 'completeRunAfterUpdate');
  assert.ok(facts.before && facts.before !== facts.installed, `SETUP: the run did not start on a release other than the one installed after the update: ${JSON.stringify(facts)}`);
  assert.equal(facts.closing.ok, true, expected('the owner resolves the follow-up after the update', facts.closing));
  assert.equal(facts.closing.release, facts.installed, expected(`the installed release ${facts.installed} serves the closing work`, facts.closing));
  assert.equal(facts.confirmation.ok, true, expected('the owner records the report confirmation after the update', facts.confirmation));
  assert.equal(facts.confirmation.release, facts.installed, expected(`the installed release ${facts.installed} serves the report confirmation`, facts.confirmation));
});

test('setup replaces the hooks of 3.3.x, leaves its records and copies unchanged, and keeps a copy that no run uses', async t => {
  const work = workFolder(t, 'replace3x');
  const shared = { shared: 'shared', host: 'claude' };
  requireTranscript(await runScenario(builds.baseline(), { module: MODULE, name: 'install3x' }, work, shared));
  const facts = requireTranscript(await runScenario(builds.candidate(), { module: MODULE, name: 'replace3x' }, work, shared)).facts;
  assert.ok(facts.hooks.before.length > 0, `SETUP: 3.3.58 registered no hook command in the profile: ${JSON.stringify(facts.hooks)}`);
  assert.ok(facts.usedCopy.release === facts.usedCopy.ownRelease && facts.usedCopy.copies > 0, `SETUP: the first candidate run did not complete on the retained copy of its own release after the update: ${JSON.stringify(facts.usedCopy)}`);
  assert.ok(facts.hooks.after.length > 0, expected('setup registers hook commands of its own', facts.hooks));
  assert.deepEqual(facts.hooks.after.filter(command => facts.hooks.before.includes(command)), [], expected('no hook command of 3.3.x stays in the host settings', facts.hooks));
  assert.deepEqual(facts.changed3x, [], expected('the registry and copies of 3.3.x keep their bytes', facts.changed3x));
  assert.equal(facts.copiesKept, true, expected('the copy of a run that outlasted an update and then completed, which no run uses any more, is still there after later operations', facts.copiesKept));
});

test('with the plugin disabled, the registered hooks do nothing', async t => {
  const facts = await candidateFacts(t, MODULE, 'disabledPlugin');
  assert.deepEqual(facts.stop, {}, expected('the Stop hook of a running run\'s owner does nothing', facts.stop));
  assert.deepEqual(facts.sessionStart, {}, expected('SessionStart does nothing', facts.sessionStart));
  assert.ok(!facts.evidence.before?.refused && !facts.evidence.after?.refused, `SETUP: status did not answer around the disabled hooks: ${JSON.stringify(facts.evidence)}`);
  assert.equal(facts.evidence.before?.state, contract.HOOK_UNCONFIRMED, expected('before the disabled hooks, status says "unconfirmed", since the owner has recorded no Stop', facts.evidence));
  assert.deepEqual(facts.evidence.after, facts.evidence.before, expected('the disabled Stop leaves the owner\'s hook evidence unchanged', facts.evidence));
  assert.equal(facts.takeover.ok, true, expected('the session that received the disabled SessionStart takes the stopped run over, since a missing activation refuses nothing', facts.takeover));
  assert.equal(facts.otherEvidence?.state, contract.HOOK_UNCONFIRMED, expected('the session that received the disabled SessionStart reports "unconfirmed"', facts.otherEvidence));
  assert.equal(facts.otherEvidence?.reason, contract.NO_SESSION_START, expected(`the disabled SessionStart recorded nothing, so the reason is ${contract.NO_SESSION_START}`, facts.otherEvidence));
});
