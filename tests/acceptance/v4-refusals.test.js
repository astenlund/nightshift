'use strict';

// Acceptance evidence, "Refusals" (commitments 4 and 18). These cases failed on 3.3.58 until the cut landed in 4.0.0.

const assert = require('node:assert/strict');
const test = require('node:test');
const { builds, candidateFacts, expected, requireTranscript, runScenario, workFolder } = require('./builds');
const contract = require('./v4-contract.cjs');

const MODULE = 'scenarios/refusals.cjs';

// A refusal is a process that exited on its own with a nonzero status. The adapter reports a null status for a launcher that it killed
// at its timeout, and that must not count, even when the launcher wrote the expected refusal before it hung.
const exitedRefusing = status => Number.isInteger(status) && status > 0;

test('the launcher passes on the code and message of a refusal from the release it starts', async t => {
  const facts = await candidateFacts(t, MODULE, 'passesRefusal', { refusingLauncher: true });
  assert.equal(facts.result?.error, 'fixture-release-refusal', expected('the launcher keeps the started release\'s refusal code', facts.result));
  assert.match(facts.result?.message ?? '', /refused this request for a reason of its own/, expected('the launcher keeps its message', facts.result));
  assert.ok(exitedRefusing(facts.resultExit), expected('the launcher reports the refusal to its caller with a nonzero exit', { exit: facts.resultExit, ...facts.result }));
});

test('the launcher names a missing argument and the expected call, also for a request on standard input outside hook mode', async t => {
  const facts = await candidateFacts(t, MODULE, 'namesArguments');
  // Which argument is missing is a structured field of the refusal, separate from the usage text that states the expected call.
  // A request on standard input outside hook mode is a further structured cause, so a refusal that only mentions standard input in its
  // usage text does not pass, and the call without such a request must not carry it.
  for (const [what, refusal, argument, input] of [
    ['no arguments', facts.noArguments, contract.LAUNCHER_REGISTRATION, null],
    ['a valid key and no request file', facts.noRequestFile, contract.LAUNCHER_REQUEST_FILE, null],
    ['a valid key and a request on standard input outside hook mode', facts.standardInput, contract.LAUNCHER_REQUEST_FILE, contract.STANDARD_INPUT],
  ]) {
    assert.deepEqual(contract.launcherArgument(refusal), { argument, problem: contract.MISSING, input }, expected(`with ${what}, the refusal names ${argument} as the missing argument${input ? ` and ${input} as the cause` : ' and no request on standard input'}`, refusal));
    assert.match(refusal?.message ?? '', /registration/i, expected(`with ${what}, the refusal names the registration key of the expected call`, refusal));
    assert.match(refusal?.message ?? '', /request file/i, expected(`with ${what}, the refusal names the request file of the expected call`, refusal));
  }
  for (const [what, name] of [['no arguments', 'noArguments'], ['a valid key and no request file', 'noRequestFile'], ['a request on standard input outside hook mode', 'standardInput']]) {
    assert.ok(exitedRefusing(facts.exits?.[name]), expected(`with ${what}, the launcher reports the refusal to its caller with a nonzero exit`, { exit: facts.exits?.[name] }));
  }
  // The key was valid, so the refusal must not blame the registration identity.
  assert.doesNotMatch(facts.noRequestFile?.message ?? '', /(?:invalid|unknown|malformed)[^.]*registration|registration[^.]*(?:invalid|unknown|malformed)/i, expected('with a valid key and no request file, the refusal does not blame the registration identity', facts.noRequestFile));
});

test('the launcher names a malformed registration key and the expected call', async t => {
  const facts = await candidateFacts(t, MODULE, 'namesArguments');
  assert.deepEqual(contract.launcherArgument(facts.malformedKey), { argument: contract.LAUNCHER_REGISTRATION, problem: contract.MALFORMED, input: null }, expected(`the refusal names ${contract.LAUNCHER_REGISTRATION} as the malformed argument`, facts.malformedKey));
  assert.match(facts.malformedKey?.message ?? '', /request file/i, expected('the refusal states the expected call', facts.malformedKey));
  assert.ok(exitedRefusing(facts.exits?.malformedKey), expected('the launcher reports the refusal to its caller with a nonzero exit', { exit: facts.exits?.malformedKey }));
});

test('the launcher names a second argument that is neither --hook nor a readable request file, and a request on standard input', async t => {
  const facts = await candidateFacts(t, MODULE, 'namesArguments');
  for (const [what, name, input] of [['a mistyped hook flag and hook input on standard input', 'mistypedHook', contract.STANDARD_INPUT], ['a request file that does not exist', 'unreadableRequestFile', null]]) {
    const refusal = facts[name];
    assert.deepEqual(contract.launcherArgument(refusal), { argument: contract.LAUNCHER_REQUEST_FILE, problem: contract.MALFORMED, input }, expected(`with ${what}, the refusal names ${contract.LAUNCHER_REQUEST_FILE} as the malformed argument${input ? ` and ${input} as the cause` : ' and no request on standard input'}`, refusal));
    assert.match(refusal?.message ?? '', /--hook/, expected(`with ${what}, the refusal names hook mode of the expected call`, refusal));
    assert.match(refusal?.message ?? '', /request file/i, expected(`with ${what}, the refusal names the request file of the expected call`, refusal));
    assert.ok(exitedRefusing(facts.exits?.[name]), expected(`with ${what}, the launcher reports the refusal to its caller with a nonzero exit`, { exit: facts.exits?.[name] }));
  }
});

test('a registry file that disappears during the launcher\'s check counts as absent', async t => {
  const facts = await candidateFacts(t, MODULE, 'vanishingFile', { fixtureLauncher: true });
  assert.equal(facts.control.code, 0, `SETUP: the launcher refused the request without the fault: ${JSON.stringify(facts.control)}`);
  // A build whose launcher inspects no registry file has no race to lose, and its adapter says so by offering no fault. A fault that
  // the adapter offers but that never fired means the launcher checked another file than the adapter names, so the case did not test
  // the race and fails.
  if (!facts.faultApplies) {
    t.diagnostic('The adapter offers no journal fault, because its launcher inspects no registry file, so the case has no race to test');

    return;
  }
  assert.equal(facts.faultFired, true, 'SETUP: the launcher never inspected the file that the adapter\'s fault names, so the case did not test the race');
  assert.equal(facts.result.code, 0, expected('the launcher treats the vanished journal as absent and serves the request', facts.result));
});

test('a refusal over old work that sent the user to a deleted operation in 3.3.58 names only operations that exist', async t => {
  // The same handover over the same old store, on 3.3.58 first: its refusal must send the user to a deleted operation, or the case
  // would not test a replaced route.
  const reference = requireTranscript(await runScenario(builds.baseline(), { module: MODULE, name: 'noDeletedOperation' }, workFolder(t, 'deletedRoute'), {})).facts;
  assert.ok(reference.named.length + reference.namedInText.length > 0, `SETUP: 3.3.58's refusal over the old store names no deleted operation, so the case tests no replaced route: ${JSON.stringify(reference)}`);
  const facts = await candidateFacts(t, MODULE, 'noDeletedOperation');
  assert.equal(facts.result.code, contract.OLD_STORE_WAIT, expected('the handover waits for the decision about the stopped old record', facts.result));
  assert.ok(facts.result.ways?.includes(contract.LEAVE_OLD_WORK), expected(`the refusal offers a way that exists, the decision ${contract.LEAVE_OLD_WORK}`, facts.result));
  assert.deepEqual(facts.named, [], expected('the refusal\'s ways name only operations that exist', facts.result));
  assert.deepEqual(facts.namedInText, [], expected('the refusal\'s text directs the user to no operation that the cut deletes, in whatever words', { namedInText: facts.namedInText, ...facts.result }));
});
