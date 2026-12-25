'use strict';

// The acceptance evidence of the spec that starts the fresh reviewer beside the resumed one, over actual dispatches with a fixture host.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { DIMENSIONS, obligationBrief, reviewGate } = require('../internal/runtime/lifecycle');
const { evidenceBudget } = require('../internal/runtime/artifact-hydration');
const { closeManifest } = require('../internal/runtime/close');
const { creationAssessment, judgeCompletion, judgeRecord } = require('../internal/runtime/creation-consistency');
const { HistoryReader } = require('../internal/runtime/history-store');
const { runAgent } = require('../internal/runtime/hosts');
const { readReceipt } = require('../internal/runtime/review-receipt');
const { ReviewStore } = require('../internal/runtime/review-store');
const { Registry } = require('../internal/releases/registry');
const { fixtureContinuation } = require('./fixtures/continuation');
const { executeWithFixtureController, fixtureControllerClaim } = require('./fixtures/controller-claim');
const { COUNTERPART, LEAD, actor, fakeAgent, finding, fixture, raise, raiseAndRepair, verdict, writeNestedDoc } = require('./fixtures/review-run');

const PROBE = { id: 'evidence', purpose: 'Resolve missing evidence', executable: process.execPath, args: ['--version'], paths: [], timeoutMs: 10000, files: [] };
const FRESH = { kind: 'code', candidates: [LEAD] };

const gate = f => reviewGate(f.root, f.task(), f.store.read());
const refusal = promise => promise.then(() => null, error => error);
const dispatches = ways => ways.filter(way => way.operation === 'dispatch' && way.fields.review.kind !== 'skeptic').map(way => ({ resume: way.fields.review.resume, replaces: way.fields.review.replaces }));
const SURFACE = { path: 'subject.txt', location: 'The boundary' };
// A finding that names the subject alone, so that a change to another reviewed file leaves it open for validation.
const located = (id, severity) => ({ ...finding(id, severity), surfaces: [{ ...SURFACE, evidence: 'The branch at the boundary' }] });
const changeSubject = (f, content) => fs.writeFileSync(path.join(f.root, 'subject.txt'), content);

// The ways of the condition that holds the task's review.
function reviewWays(f) {
  return obligationBrief(f.store.read()).conditions.find(entry => entry.code === 'review-required' && entry.subject === 'task').ways;
}

async function reviewing(t) {
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  return f;
}

const imported = async (f, result) => {
  await f.act({ action: 'review', receipt: f.receipt(result) });
  return result;
};

// A host that fails after its launch, before its reviewer saved a report.
const failingHost = {
  runAgent: options => {
    options.onProcess(999999);
    throw Object.assign(new Error('Fixture host failed'), { code: 'unusable-review', descendantsReclaimed: true });
  },
};

// Runs the real host lookup where no program can be found, so the dispatch fails before any reviewer starts.
async function withoutPrograms(options) {
  const saved = process.env.PATH;
  process.env.PATH = '';
  try {
    return await runAgent(options);
  } finally {
    process.env.PATH = saved;
  }
}

// Makes a finished dispatch run again on a run that is bound to an installed release.
function runningOnBoundRun(f, dispatched) {
  f.store.update(actor, f.store.read().revision, 'fixture-bound-dispatch', state => {
    state.resourceMode = 'bound';
    state.resources = { schema: 1, store: fs.realpathSync.native(f.root), registration: 'a'.repeat(64), session: actor.session, identity: '4.1.0-' + 'b'.repeat(64) };
    state.executionResources = state.resources;
    Object.assign(state.workers.find(worker => worker.id === dispatched.receipt.requestId), { status: 'running', phase: 'launched' });
  });
}

// Removes the purpose of every continuation from the run, its saved assignments and its receipts, and the review kind and the dialogue mark
// from its workers, as release 4.0.1 wrote none of them.
function asEarlierRelease(f, change) {
  f.store.update(actor, f.store.read().revision, 'fixture-earlier-release', state => {
    change(state);
    const records = [...state.tasks, ...(state.closing?.docs ? [state.closing.docs] : [])];
    for (const saved of [...records.flatMap(record => record.reviews), ...state.workers]) if (saved.continues) delete saved.continues.purpose;
    for (const worker of state.workers) {
      delete worker.dialogue;
      delete worker.reviewKind;
    }
  });
  for (const worker of f.store.read().workers.filter(item => item.continues)) {
    for (const name of ['request.json', 'receipt.json']) {
      const file = path.join(f.root, '.nightshift/runs/reviews', worker.id, name);
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      delete saved.continues.purpose;
      fs.writeFileSync(file, JSON.stringify(saved, null, 2));
    }
  }
}

// The purpose that the runtime reads from the saved report of a resumed dispatch.
const savedPurpose = (f, result, taskId) => {
  const { continues } = readReceipt(f.root, f.receipt(result), f.store.read(), taskId, { scopesFor: null });
  return { kind: continues.kind, purpose: continues.purpose };
};

// Has a skeptic judge the open findings of the task, or with `again` those already disposed for repair, then disposes each.
async function settle(f, disposition, { again = false } = {}) {
  const open = f.task().findings.filter(item => (again ? item.disposition === 'implement' && !item.repaired : !item.disposition));
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: open }, { findings: open.map(item => ({ ...verdict(item.id), surfaces: item.surfaces.map(({ path: file, location }) => ({ path: file, location, verdict: 'confirmed', evidence: 'Reproduced there' })) })) });
  for (const item of open) {
    await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: item.id });
    await f.act({ action: 'dispose', findingId: item.id, disposition, reason: 'Decided', obligation: { classification: 'optional', basis: 'The accepted outcome' } });
  }
  return open;
}

for (const firstDispatched of ['resumed', 'fresh']) {
  for (const firstImported of ['resumed', 'fresh']) {
    test(`the gate passes on both reports of a pass and on neither alone, with ${firstDispatched} dispatched first and ${firstImported} imported first`, async t => {
      // Arrange
      const f = await reviewing(t);
      const { lead } = await raiseAndRepair(f);
      const start = { resumed: () => f.dispatch({ kind: 'code', resume: lead.receipt.requestId }), fresh: () => f.dispatch(FRESH) };
      const other = name => (name === 'resumed' ? 'fresh' : 'resumed');
      const reports = {};
      for (const name of [firstDispatched, other(firstDispatched)]) reports[name] = await start[name]();

      // Act
      await imported(f, reports[firstImported]);
      const one = gate(f);
      await imported(f, reports[other(firstImported)]);

      // Assert
      assert.deepEqual({ one, both: gate(f), next: f.brief().review.next }, { one: false, both: true, next: null });
    });
  }
}

for (const raiser of ['resumed', 'fresh']) {
  test(`a finding of the ${raiser} reviewer holds the gate until it is disposed`, async t => {
    // Arrange
    const f = await reviewing(t);
    const { lead } = await raiseAndRepair(f);
    const raises = name => (name === raiser ? { findings: [finding('adjacent', 'minor')] } : {});
    await imported(f, await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, raises('resumed')));
    await imported(f, await f.dispatch(FRESH, raises('fresh')));
    const open = gate(f);

    // Act
    await settle(f, 'skip');

    // Assert
    assert.deepEqual({ open, settled: gate(f) }, { open: false, settled: true });
  });
}

test('a resumed report that leaves out an answer for one of its repairs is refused and does not pass the gate', async t => {
  // Arrange
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  await imported(f, await f.dispatch(FRESH));

  // Act
  const refused = await refusal(f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, { closures: [] }));

  // Assert
  assert.equal(refused?.code, 'resume-failed');
  assert.match(refused.message, /exactly one closure per finding pending closure/);
  assert.equal(gate(f), false);
  assert.deepEqual(f.brief().review.resumeTargets.map(target => target.reason), ['pending-closure']);
});

for (const repaired of ['the remaining problem of a repair', 'an adjacent problem']) {
  test(`the repair of ${repaired} that a resumed reviewer raised resumes that reviewer no second time`, async t => {
    // Arrange
    const f = await reviewing(t);
    const { lead, findings } = await raiseAndRepair(f);
    const remaining = repaired !== 'an adjacent problem';
    const answer = { closures: [{ id: findings[0].id, closed: !remaining, evidence: 'Judged on the repaired state' }], findings: [finding(remaining ? 'boundary' : 'adjacent')] };
    await imported(f, await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, answer));
    await imported(f, await f.dispatch(FRESH));
    const [raised] = await settle(f, 'implement');

    // Act
    changeSubject(f, 'repaired again\r\n');
    await f.act({ action: 'repair', findingIds: [raised.id] });
    await f.check();
    const after = f.brief().review;
    const ways = dispatches(reviewWays(f));
    await imported(f, await f.dispatch(FRESH));

    // Assert
    assert.deepEqual({ next: after.next, resumeTargets: after.resumeTargets, freshDue: after.freshDue }, { next: 'fresh-assessment', resumeTargets: [], freshDue: ['code'] });
    assert.deepEqual(ways, [{ resume: undefined, replaces: undefined }]);
    assert.equal(gate(f), true);
  });
}

test('an assessment that only probe results completed counts as fresh', async t => {
  // Arrange
  const f = await reviewing(t);
  const asking = await imported(f, await f.dispatch(FRESH, { status: 'incomplete', probes: [PROBE] }));
  await f.act({ action: 'probe', receipt: f.receipt(asking), probeId: PROBE.id });
  const offered = dispatches(reviewWays(f));

  // Act
  const finished = await imported(f, await f.dispatch({ kind: 'code', resume: asking.receipt.requestId }));

  // Assert
  assert.deepEqual(offered, [{ resume: asking.receipt.requestId, replaces: undefined }]);
  assert.equal(finished.receipt.continues.purpose, 'assessment');
  assert.equal(gate(f), true);
});

for (const recorded of ['before', 'after']) {
  test(`a decision can keep a probe-completed assessment that was recorded ${recorded} a reviewed file changed`, async t => {
    // Arrange
    const f = await reviewing(t);
    const asking = await imported(f, await f.dispatch(FRESH, { status: 'incomplete', probes: [PROBE] }));
    await f.act({ action: 'probe', receipt: f.receipt(asking), probeId: PROBE.id });
    const finished = await f.dispatch({ kind: 'code', resume: asking.receipt.requestId });
    if (recorded === 'before') await imported(f, finished);
    writeNestedDoc(f, 'Changed after the reviewer finished');
    if (recorded === 'after') await imported(f, finished);
    await f.check();
    const stale = gate(f);

    // Act
    await imported(f, await f.dispatch({ kind: 'code', resume: finished.receipt.requestId, relevance: { requestId: finished.receipt.requestId, taskIds: ['task'] } }));

    // Assert
    assert.deepEqual({ stale, kept: gate(f) }, { stale: false, kept: true });
  });
}

test('a finding recorded from the unfinished report of a replaced reviewer holds the gate until its repair is settled', async t => {
  // Arrange: the first fresh reviewer never completes its report, and the one that takes its place is clean.
  const f = await reviewing(t);
  await imported(f, await f.dispatch(FRESH, { status: 'incomplete', findings: [finding('early')] }));
  await imported(f, await f.dispatch(FRESH));
  const undisposed = gate(f);

  // Act
  await settle(f, 'implement');
  const awaitingRepair = { gate: gate(f), next: f.brief().review.next };
  await settle(f, 'skip', { again: true });

  // Assert
  assert.deepEqual({ undisposed, awaitingRepair, settled: gate(f) }, { undisposed: false, awaitingRepair: { gate: false, next: 'repair' }, settled: true });
});

test('a check of repairs that only probe results completed does not count as the fresh assessment', async t => {
  // Arrange
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  const asking = await imported(f, await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, { status: 'incomplete', probes: [PROBE] }));
  await f.act({ action: 'probe', receipt: f.receipt(asking), probeId: PROBE.id });

  // Act
  const finished = await imported(f, await f.dispatch({ kind: 'code', resume: asking.receipt.requestId }));
  const alone = { gate: gate(f), freshDue: f.brief().review.freshDue };
  await imported(f, await f.dispatch(FRESH));

  // Assert
  assert.equal(finished.receipt.continues.purpose, 'repairs');
  assert.deepEqual({ alone, both: gate(f) }, { alone: { gate: false, freshDue: ['code'] }, both: true });
});

test('findings of an incomplete assessment that its reviewer later finishes are kept and listed for that reviewer', async t => {
  // Arrange
  const f = await reviewing(t);
  const asking = await imported(f, await f.dispatch(FRESH, { status: 'incomplete', findings: [finding('early')], probes: [PROBE] }));
  await f.act({ action: 'probe', receipt: f.receipt(asking), probeId: PROBE.id });
  const calls = [];

  // Act
  await imported(f, await f.dispatch({ kind: 'code', resume: asking.receipt.requestId }, { calls }));

  // Assert
  assert.match(calls[0].prompt, /Findings recorded from your earlier report/);
  assert.ok(calls[0].prompt.includes(f.task().findings[0].id));
  assert.equal(gate(f), false);
  await settle(f, 'skip');
  assert.equal(gate(f), true);
});

test('a probe resume counts as no fresh assessment when a reviewed file changed since the assessment began', async t => {
  // Arrange
  const f = await reviewing(t);
  const asking = await imported(f, await f.dispatch(FRESH, { status: 'incomplete', probes: [PROBE] }));
  await f.act({ action: 'probe', receipt: f.receipt(asking), probeId: PROBE.id });
  changeSubject(f, 'changed during the assessment\r\n');
  await f.check();
  const offered = dispatches(reviewWays(f));

  // Act
  const resumed = await imported(f, await f.dispatch({ kind: 'code', resume: asking.receipt.requestId }));

  // Assert
  assert.deepEqual(offered, [{ resume: undefined, replaces: undefined }]);
  assert.equal(resumed.receipt.continues.purpose, undefined);
  assert.equal(gate(f), false);
});

for (const [name, flips] of [['are back when it starts', false], ['change again while the runtime compares them', true]]) test(`a probe resume whose reviewer received changed files is refused, although the files ${name}`, async t => {
  // Arrange: another program changes a reviewed file before the runtime copies it, and restores it before the reviewer starts. In one case
  // it then writes the changed content again as soon as the runtime has read the restored file.
  const f = await reviewing(t);
  const asking = await imported(f, await f.dispatch(FRESH, { status: 'incomplete', probes: [PROBE] }));
  await f.act({ action: 'probe', receipt: f.receipt(asking), probeId: PROBE.id });
  const examined = fs.readFileSync(path.join(f.root, 'subject.txt'), 'utf8');
  const original = fs.mkdirSync;
  const read = fs.readFileSync;
  const received = 'changed for the copy\r\n';
  let copied = false;
  let restored = false;
  t.mock.method(fs, 'mkdirSync', (directory, ...rest) => {
    const name = path.basename(String(directory));
    if (name === 'project') changeSubject(f, received);
    if (name === 'context' && copied) {
      changeSubject(f, examined);
      restored = true;
    }
    if (name === 'context') copied = true;

    return original(directory, ...rest);
  });
  t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    const content = read(file, ...rest);
    if (flips && restored && String(file) === path.join(fs.realpathSync.native(f.root), 'subject.txt')) {
      restored = false;
      changeSubject(f, received);
    }

    return content;
  });

  // Act
  const refused = await refusal(f.dispatch({ kind: 'code', resume: asking.receipt.requestId }));

  // Assert
  assert.equal(refused?.code, 'snapshot-drift');
  assert.match(refused.message, /before the resumed assessment started/);
});

// Has another process hold the project's write lock for the given time, and returns a function that waits until it ended.
async function holdWriteLock(f, milliseconds) {
  const holder = spawn(process.execPath, [path.join(__dirname, 'fixtures/write-lock-holder.cjs'), path.join(fs.realpathSync.native(f.root), '.nightshift/runs'), String(milliseconds)], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const ended = once(holder, 'exit');
  const [output] = await Promise.race([once(holder.stdout, 'data'), ended]);
  assert.match(String(output), /held/);

  return () => ended;
}

for (const moment of ['registers', 'saves its result']) test(`a dispatch waits while another process holds the write lock when it ${moment}`, async t => {
  // Arrange
  const f = await reviewing(t);
  const early = moment === 'registers';
  let released = early ? await holdWriteLock(f, 700) : null;
  const runner = async options => {
    const result = fakeAgent(options);
    released ??= await holdWriteLock(f, 700);

    return result;
  };

  // Act
  const outcome = await f.act({ action: 'dispatch', review: { ...f.base, ...FRESH } }, { runAgent: runner }).then(result => result.receipt.status, error => error.code);
  await released();

  // Assert
  assert.equal(outcome, 'complete');
  assert.equal(f.store.read().workers.at(-1).status, 'complete');
});

for (const [answer, given] of [['one finding for the two with the same local id', () => ['F1']], ['one finding for a full id and an equal local id', ids => ids.slice(0, 2)], ['a finding for each', ids => ids]]) test(`a repair check on three findings whose ids clash is ${answer === 'a finding for each' ? 'accepted' : 'refused'} with ${answer}`, async t => {
  // Arrange: after its probe results the reviewer names one problem as it named the first, and one by the full id of the first. No repair
  // turns out complete.
  const f = await reviewing(t);
  const asking = await imported(f, await f.dispatch(FRESH, { status: 'incomplete', probes: [PROBE], findings: [located('F1', 'important')] }));
  await f.act({ action: 'probe', receipt: f.receipt(asking), probeId: PROBE.id });
  await imported(f, await f.dispatch({ kind: 'code', resume: asking.receipt.requestId }, { findings: ['F1', f.task().findings[0].id].map(id => ({ ...located(id, 'important'), evidence: 'Another branch' })) }));
  const repaired = await settle(f, 'implement');
  changeSubject(f, 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: repaired.map(item => item.id) });
  await f.check();
  const target = f.brief().review.resumeTargets[0].requestId;
  const ids = repaired.map(item => item.id);

  // Act
  const calls = [];
  const outcome = await f.dispatch({ kind: 'code', resume: target }, { calls, closures: repaired.map(item => ({ id: item.id, closed: false, evidence: 'The branch still fails' })), findings: given(ids).map(id => finding(id)) }).then(result => result.receipt.status, error => error.message);

  // Assert
  assert.equal(repaired.length, 3);
  assert.match(outcome, answer === 'a finding for each' ? /^complete$/ : /A finding left open is reported again as finding [0-9a-f-]+:.*F1/);
  assert.deepEqual([...calls[0].prompt.matchAll(/"remainingProblemId": "([^"]+)"/g)].map(match => match[1]), ids);
});

test('the brief of a hook reads no reviewed file while a finished report waits to be recorded', async t => {
  // Arrange: one finding awaits its disposition when another reviewer saved a report with a finding.
  const f = await reviewing(t);
  await imported(f, await f.dispatch(FRESH, { findings: [located('first', 'important')] }));
  await f.dispatch(FRESH, { findings: [located('second', 'important')] });
  const state = f.store.read();
  const read = fs.readFileSync;
  let files = [];
  t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    files.push(path.basename(String(file)));

    return read(file, ...rest);
  });
  const reviewedFilesRead = options => {
    files = [];
    const { review } = obligationBrief(state, f.root, options).next.find(item => item.id === 'task');

    return { subject: files.includes('subject.txt'), awaitingPass: review.awaitingPass };
  };

  // Act
  const hook = reviewedFilesRead({ verifyFreshness: false, conditions: true });
  const status = reviewedFilesRead({});

  // Assert
  const held = [f.task().findings[0].id];
  assert.deepEqual({ hook, status }, { hook: { subject: false, awaitingPass: held }, status: { subject: true, awaitingPass: held } });
});

for (const change of ['selects', 'excludes']) test(`a probe resume that additionally ${change} a file still finishes the assessment`, async t => {
  // Arrange
  const f = await reviewing(t);
  fs.writeFileSync(path.join(f.root, '.git/info/exclude'), 'ignored.txt\n');
  fs.writeFileSync(path.join(f.root, 'ignored.txt'), 'An ignored note\n');
  writeNestedDoc(f, '# Guide\n');
  const asking = await imported(f, await f.dispatch(FRESH, { status: 'incomplete', probes: [PROBE] }));
  await f.act({ action: 'probe', receipt: f.receipt(asking), probeId: PROBE.id });
  const added = change === 'selects' ? { artifactPaths: ['ignored.txt'] } : { excludedPaths: ['guide/README.md'] };

  // Act
  const finished = await f.dispatch({ kind: 'code', resume: asking.receipt.requestId, ...added });

  // Assert
  assert.equal(finished.receipt.contextSnapshot.files.some(file => file.path === (change === 'selects' ? 'ignored.txt' : 'guide/README.md')), change === 'selects');
  assert.equal(finished.receipt.continues.purpose, 'assessment');
});

for (const code of ['host-unavailable', 'host-start-failed']) test(`an owed repair check whose resume ended with ${code} is offered to a replacement`, async t => {
  // Arrange
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  const denied = () => { throw Object.assign(new Error('The system refused to create the process'), { code, descendantsReclaimed: true }); };

  // Act
  const refused = await refusal(f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', resume: lead.receipt.requestId } }, { runAgent: code === 'host-unavailable' ? withoutPrograms : denied }));

  // Assert
  assert.equal(refused?.code, code);
  assert.deepEqual(f.brief().review.resumeTargets.map(target => target.continue), ['replace']);
  assert.ok(dispatches(reviewWays(f)).some(way => way.replaces === lead.receipt.requestId));
});

test('the reviewers of one pass receive no probe result that the other one asked for, while the next pass receives both', async t => {
  // Arrange: both reviewers ask for the same command with their own purpose, and each probe runs before the other reviewer goes on.
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  const asks = purpose => ({ status: 'incomplete', probes: [{ ...PROBE, purpose }] });
  const answered = async result => {
    await imported(f, result);
    await f.act({ action: 'probe', receipt: f.receipt(result), probeId: PROBE.id });
    return path.posix.basename(path.posix.dirname(f.task().probeEvidence.at(-1).path));
  };
  const received = ({ receipt }) => JSON.parse(fs.readFileSync(path.join(f.root, '.nightshift/runs/reviews', receipt.requestId, 'request.json'), 'utf8')).probeFiles.map(file => path.posix.basename(file, '.json'));
  const check = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, asks('The repair leaves the boundary open'));
  const checked = await answered(check);
  const fresh = await f.dispatch(FRESH, asks('Resolve missing evidence'));
  const assessed = await answered(fresh);

  // Act
  const finishedCheck = await imported(f, await f.dispatch({ kind: 'code', resume: check.receipt.requestId }));
  const finishedFresh = await imported(f, await f.dispatch({ kind: 'code', resume: fresh.receipt.requestId }, { findings: [finding('adjacent')] }));
  await settle(f, 'implement');
  changeSubject(f, 'repaired again\r\n');
  await f.act({ action: 'repair', findingIds: f.task().findings.filter(item => item.localId === 'adjacent').map(item => item.id) });
  const next = await f.dispatch(FRESH);

  // Assert: of two results of one command, the next pass receives the newest.
  assert.deepEqual([fresh, finishedCheck, finishedFresh, next].map(received), [[], [checked], [assessed], [assessed]]);
  assert.equal(finishedFresh.receipt.continues.purpose, 'assessment');
});

test('a probe resume counts as no fresh assessment when a repair was made since the assessment began', async t => {
  // Arrange: a docs finding is repaired in a file that the code assessment ignores, while that assessment waits for its probe.
  const f = await reviewing(t);
  await imported(f, await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs, findings: [finding('readme')] }));
  const [claim] = await settle(f, 'implement');
  const asking = await imported(f, await f.dispatch(FRESH, { status: 'incomplete', probes: [PROBE] }));
  await f.act({ action: 'probe', receipt: f.receipt(asking), probeId: PROBE.id });
  fs.writeFileSync(path.join(f.root, 'README.md'), '# Project, corrected\r\n');
  await f.act({ action: 'repair', findingIds: [claim.id] });

  // Act
  const resumed = await imported(f, await f.dispatch({ kind: 'code', resume: asking.receipt.requestId }));

  // Assert
  assert.equal(resumed.receipt.continues.purpose, undefined);
  assert.equal(gate(f), false);
});

for (const phase of ['fresh', 'resumed']) {
  test(`after two resumes of a ${phase} reviewer that only delivered probe results, status names a new reviewer, whose report lets the pass proceed`, async t => {
    // Arrange
    const f = await reviewing(t);
    const asks = id => ({ status: 'incomplete', probes: [{ ...PROBE, id }] });
    const answered = async result => {
      await imported(f, result);
      await f.act({ action: 'probe', receipt: f.receipt(result), probeId: result.receipt.probes[0].id });
      return result.receipt.requestId;
    };
    const first = phase === 'fresh'
      ? await answered(await f.dispatch(FRESH, asks('first')))
      : await answered(await f.dispatch({ kind: 'code', resume: (await raiseAndRepair(f)).lead.receipt.requestId }, asks('first')));
    if (phase === 'resumed') await imported(f, await f.dispatch(FRESH));
    const second = await answered(await f.dispatch({ kind: 'code', resume: first }, asks('second')));
    const afterOne = dispatches(reviewWays(f));

    // Act
    const third = await answered(await f.dispatch({ kind: 'code', resume: second }, asks('third')));
    const afterTwo = dispatches(reviewWays(f));
    await imported(f, await f.dispatch(phase === 'fresh' ? FRESH : { kind: 'code', replaces: third, candidates: [COUNTERPART] }, { findings: [finding('adjacent')] }));
    const settling = f.brief().review.next;
    await settle(f, 'implement');
    const repairing = f.brief().review.next;
    await settle(f, 'skip', { again: true });

    // Assert
    assert.deepEqual(afterOne, [{ resume: second, replaces: undefined }]);
    assert.deepEqual(afterTwo, [phase === 'fresh' ? { resume: undefined, replaces: undefined } : { resume: undefined, replaces: third }]);
    assert.deepEqual({ settling, repairing, gate: gate(f) }, { settling: 'validate-and-dispose', repairing: 'repair', gate: true });
  });
}

test('status offers a new fresh reviewer when it cannot read the latest report of the one that asked for probes', async t => {
  // Arrange: the resume that delivered the first probe result asked for another probe, and both reports are recorded.
  const f = await reviewing(t);
  const answered = async result => {
    await imported(f, result);
    await f.act({ action: 'probe', receipt: f.receipt(result), probeId: result.receipt.probes[0].id });
    return result;
  };
  const asks = id => ({ status: 'incomplete', probes: [{ ...PROBE, id }] });
  const first = await answered(await f.dispatch(FRESH, asks('first')));
  const second = await answered(await f.dispatch({ kind: 'code', resume: first.receipt.requestId }, asks('second')));

  // Act
  const readable = dispatches(reviewWays(f));
  const unreadable = withoutFile(t, second.receipt.eventFile, () => dispatches(reviewWays(f)));
  const superseded = await refusal(f.dispatch({ kind: 'code', resume: first.receipt.requestId }));

  // Assert
  assert.equal(superseded?.code, 'superseded-dispatch');
  assert.deepEqual({ readable, unreadable }, { readable: [{ resume: second.receipt.requestId, replaces: undefined }], unreadable: [{ resume: undefined, replaces: undefined }] });
});

test('a clean fresh report that nobody recorded does not hold a repair back', async t => {
  // Arrange: another reviewed file changes before the repair, and a new fresh reviewer finds nothing.
  const f = await reviewing(t);
  await imported(f, await f.dispatch(FRESH, { findings: [located('boundary')] }));
  await settle(f, 'implement');
  fs.writeFileSync(path.join(f.root, 'README.md'), '# Project\r\n\r\nChanged.\r\n');
  const saved = await f.dispatch(FRESH);

  // Act
  changeSubject(f, 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: f.task().findings.map(item => item.id) });

  // Assert
  assert.ok(!f.task().reviews.some(review => review.requestId === saved.receipt.requestId));
  assert.ok(f.task().findings.every(item => Number.isInteger(item.repairRevision)));
});

test('a repair is not recorded again while its pass is open, also after a further edit', async t => {
  // Arrange: the controller never saw the reply to its repair request.
  const f = await reviewing(t);
  const { lead, findings } = await raiseAndRepair(f);
  const findingIds = findings.map(item => item.id);
  const recorded = () => ({ lastRepair: f.task().lastRepair, findings: f.task().findings.map(item => ({ repairRevision: item.repairRevision, pendingClosure: item.pendingClosure })) });
  const first = recorded();

  // Act
  const repeated = await refusal(f.act({ action: 'repair', findingIds }));
  const resumed = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });
  await imported(f, await f.dispatch(FRESH));
  changeSubject(f, 'repaired further\r\n');
  const extended = await refusal(f.act({ action: 'repair', findingIds }));

  // Assert
  assert.deepEqual([repeated?.code, extended?.code], ['review-pass-open', 'review-pass-open']);
  assert.match(repeated.message, new RegExp(findingIds[0]));
  assert.deepEqual(recorded(), first);
  assert.equal(resumed.receipt.status, 'complete');
});

test('a repair check that ends incomplete without asking for a probe goes to a new reviewer', async t => {
  // Arrange
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  await imported(f, await f.dispatch(FRESH));
  const unfinished = await imported(f, await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, { status: 'incomplete' }));

  // Act
  const ways = dispatches(reviewWays(f));
  await imported(f, await f.dispatch({ kind: 'code', replaces: unfinished.receipt.requestId, candidates: [COUNTERPART] }));

  // Assert
  assert.deepEqual(ways, [{ resume: undefined, replaces: unfinished.receipt.requestId }]);
  assert.equal(gate(f), true);
});

// Has the system refuse to read every saved assignment while it runs the given work.
function withoutAssignments(t, work) {
  const read = fs.readFileSync;
  const mocked = t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (path.basename(String(file)) !== 'request.json') return read(file, ...rest);
    throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY', syscall: 'open' });
  });
  try {
    return work();
  } finally {
    mocked.mock.restore();
  }
}

// Has the system refuse to read one saved file, given by the end of its path, while it runs the given work.
function withoutFile(t, refusedPath, work) {
  const read = fs.readFileSync;
  let refused = 0;
  const mocked = t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (!String(file).replaceAll('\\', '/').endsWith(refusedPath)) return read(file, ...rest);
    refused++;
    throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY', syscall: 'open' });
  });
  try {
    const result = work();
    assert.ok(refused > 0, 'Fixture precondition: the file is read');

    return result;
  } finally {
    mocked.mock.restore();
  }
}

test('a receipt that the system cannot read holds only its own repair check', async t => {
  // Arrange: two reviewers owe a repair check, and a fresh reviewer is due beside them.
  const f = await reviewing(t);
  const first = await imported(f, await f.dispatch(FRESH, { status: 'incomplete', findings: [finding('early')] }));
  const second = await imported(f, await f.dispatch(FRESH, { findings: [finding('late')] }));
  const raised = await settle(f, 'implement');
  changeSubject(f, 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: raised.map(item => item.id) });
  await f.check();

  for (const [locked, other] of [[first, second], [second, first]]) {
    // Act
    const ways = withoutFile(t, f.receipt(locked), () => reviewWays(f));

    // Assert
    assert.deepEqual(dispatches(ways), [{ resume: other.receipt.requestId, replaces: undefined }, { resume: undefined, replaces: undefined }]);
    assert.match(ways.find(way => way.outside).step, new RegExp(`${locked.receipt.requestId}.* readable again`));
  }
});

for (const checked of [true, false]) test(`status offers the other reviewers of a pass while the system cannot read a finished repair check, ${checked ? 'whose recorded checks pass' : 'after the checks that still have to run'}`, async t => {
  // Arrange: one of two owed repair checks finished, and the controller was interrupted before it recorded that or started another reviewer.
  const f = await reviewing(t);
  const first = await imported(f, await f.dispatch(FRESH, { status: 'incomplete', findings: [finding('early')] }));
  const second = await imported(f, await f.dispatch(FRESH, { findings: [finding('late')] }));
  const raised = await settle(f, 'implement');
  changeSubject(f, 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: raised.map(item => item.id) });
  if (checked) await f.check();
  const finished = await f.dispatch({ kind: 'code', resume: first.receipt.requestId });

  // Act
  const ways = withoutFile(t, finished.receipt.eventFile, () => reviewWays(f));

  // Assert
  assert.deepEqual(dispatches(ways), [{ resume: second.receipt.requestId, replaces: undefined }, { resume: undefined, replaces: undefined }]);
  assert.deepEqual(ways.map(way => way.operation), [...(checked ? [] : ['check']), 'dispatch', 'dispatch', null, 'review']);
  assert.match(ways.at(-2).step, new RegExp(`${finished.receipt.requestId} readable again`));
});

for (const [situation, prepare] of [
  ['an assessment is stale', async f => {
    writeNestedDoc(f, 'Reviewed');
    await f.check();
    const lead = await imported(f, await f.dispatch(FRESH));
    writeNestedDoc(f, 'Changed by someone else');
    return [lead];
  }],
  ['a finding changed before its validation', async f => {
    const lead = await imported(f, await f.dispatch(FRESH, { findings: [located('boundary')] }));
    changeSubject(f, 'changed\r\n');
    return [lead];
  }],
  ['a fresh assessment waits for probe results', async f => {
    const first = await imported(f, await f.dispatch(FRESH, { status: 'incomplete', probes: [PROBE] }));
    await f.act({ action: 'probe', receipt: f.receipt(first), probeId: PROBE.id });
    const second = await imported(f, await f.dispatch({ kind: 'code', resume: first.receipt.requestId }, { status: 'incomplete', probes: [{ ...PROBE, id: 'more' }] }));
    return [first, second];
  }],
]) test(`status works while the system cannot read a receipt and ${situation}`, async t => {
  // Arrange
  const f = await reviewing(t);
  const reviewers = await prepare(f);

  // Act
  const conditions = reviewers.map(reviewer => withoutFile(t, f.receipt(reviewer), () => obligationBrief(f.store.read()).conditions));

  // Assert
  assert.ok(conditions.every(entries => entries.length > 0 && entries.every(entry => entry.ways.length > 0)));
});

test('a replacement counts as the one resume of the reviewer it stands in for', async t => {
  // Arrange
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  await imported(f, await f.dispatch({ kind: 'code', replaces: lead.receipt.requestId, candidates: [COUNTERPART] }, { findings: [finding('adjacent')] }));
  await imported(f, await f.dispatch(FRESH));
  const [raised] = await settle(f, 'implement');

  // Act
  changeSubject(f, 'repaired again\r\n');
  await f.act({ action: 'repair', findingIds: [raised.id] });

  // Assert
  assert.deepEqual(f.brief().review.resumeTargets, []);
});

test('a dispatch that fails without a report does not count as the one resume', async t => {
  // Arrange
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  const failed = await refusal(f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', resume: lead.receipt.requestId } }, { runAgent: () => { throw new Error('The host ended without a report'); } }));

  // Act
  const targets = f.brief().review.resumeTargets;
  await imported(f, await f.dispatch({ kind: 'code', replaces: lead.receipt.requestId, candidates: [COUNTERPART] }));
  await imported(f, await f.dispatch(FRESH));

  // Assert
  assert.notEqual(failed, null);
  assert.equal(targets.length, 1);
  assert.equal(gate(f), true);
});

for (const [running, firstImported] of [['resumed', 'first'], ['resumed', 'second'], ['fresh', 'first'], ['fresh', 'second']]) {
  test(`the second dispatch of a pass runs, and status offers it, while the ${running} reviewer runs, with the ${firstImported} dispatch imported first`, async t => {
    // Arrange: the first reviewer waits inside its host until the second one finished.
    const f = await reviewing(t);
    const { lead } = await raiseAndRepair(f);
    const reviews = { resumed: { kind: 'code', resume: lead.receipt.requestId }, fresh: FRESH };
    let release;
    let entered;
    const held = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    const first = f.act({ action: 'dispatch', review: { ...f.base, ...reviews[running] } }, { runAgent: async options => {
      entered();
      await held;
      return fakeAgent(options);
    } });
    const other = running === 'resumed' ? 'fresh' : 'resumed';

    // Act
    await Promise.race([started, first]);
    const ways = reviewWays(f);
    const due = f.brief().review.next;
    let second;
    try {
      second = await f.dispatch(reviews[other]);
    } finally { release(); }
    const reports = { first: await first, second };
    await imported(f, reports[firstImported]);
    const one = gate(f);
    await imported(f, reports[firstImported === 'first' ? 'second' : 'first']);

    // Assert
    assert.equal(one, false);
    assert.deepEqual(dispatches(ways), [{ resume: reviews[other].resume, replaces: undefined }]);
    assert.ok(ways.some(way => way.operation === 'wait'), JSON.stringify(ways));
    assert.equal(due, 'resume');
    assert.equal(gate(f), true);
  });
}

test('on a bound run, a reviewer whose Vibe check still runs is not offered again, and the other dispatch of the pass is', async t => {
  // Arrange
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  f.store.update(actor, f.store.read().revision, 'fixture-bound-check', state => {
    state.resourceMode = 'bound';
    state.resources = { schema: 1, store: fs.realpathSync.native(f.root), registration: 'a'.repeat(64), session: actor.session, identity: '4.1.0-' + 'b'.repeat(64) };
    state.executionResources = state.resources;
    state.workers.push({ id: 'fresh-check', role: 'operation', action: 'vibe-check', dispatchRole: 'reviewer', reviewKind: 'code', continues: null, taskId: 'task', status: 'running', phase: 'contained', session: null, writes: [], assignment: 'vibe-check', runnerPid: process.pid });
  });

  // Act
  const [first] = obligationBrief(f.store.read()).conditions;

  // Assert
  assert.equal(first.code, 'resource-operation-busy');
  assert.match(first.holds, /except another review dispatch of this run/);
  assert.deepEqual(first.ways.map(way => way.operation), ['dispatch', 'wait']);
  assert.equal(first.ways[0].fields.review.resume, lead.receipt.requestId);
});

test('on a bound run, the lease condition offers the other dispatch of the pass before waiting for the reviewer that runs', async t => {
  // Arrange
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  f.store.update(actor, f.store.read().revision, 'fixture-bound-dispatch', state => {
    state.resourceMode = 'bound';
    state.resources = { schema: 1, store: fs.realpathSync.native(f.root), registration: 'a'.repeat(64), session: actor.session, identity: '4.1.0-' + 'b'.repeat(64) };
    state.executionResources = state.resources;
    state.workers.push({ id: 'fresh-lead', role: 'reviewer', reviewKind: 'code', continues: null, taskId: 'task', status: 'running', phase: 'launched', session: null, writes: [], assignment: 'Assess', runnerPid: process.pid });
  });

  // Act
  const [first] = obligationBrief(f.store.read()).conditions;

  // Assert
  assert.equal(first.code, 'resource-operation-busy');
  assert.match(first.holds, /except another review dispatch of this run/);
  assert.deepEqual(first.ways.map(way => way.operation), ['dispatch', 'wait']);
  assert.equal(first.ways[0].fields.review.resume, lead.receipt.requestId);
});

for (const open of ['missing', 'incomplete']) {
  test(`no repair is offered or recorded while the other report of the pass is ${open}`, async t => {
    // Arrange: the resumed report is complete and its finding is disposed for repair.
    const f = await reviewing(t);
    const { lead } = await raiseAndRepair(f);
    await imported(f, await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, { findings: [finding('adjacent')] }));
    if (open === 'incomplete') await imported(f, await f.dispatch(FRESH, { status: 'incomplete' }));
    const [raised] = await settle(f, 'implement');

    // Act
    const waiting = f.brief().review;
    const offered = reviewWays(f).map(way => way.operation);
    const refused = await refusal(f.act({ action: 'repair', findingIds: [raised.id] }));
    await imported(f, await f.dispatch(FRESH));
    const ready = f.brief().review;
    await f.act({ action: 'repair', findingIds: [raised.id] });

    // Assert
    assert.deepEqual({ next: waiting.next, awaitingPass: waiting.awaitingPass }, { next: 'fresh-assessment', awaitingPass: [raised.id] });
    assert.ok(!offered.includes('repair'), JSON.stringify(offered));
    assert.equal(refused?.code, 'review-pass-open');
    assert.equal(ready.next, 'repair');
    assert.equal(f.task().findings.find(item => item.id === raised.id).repaired, true);
  });
}

for (const answer of ['confirms the repair', 'reports a remaining problem']) {
  for (const recorded of ['before', 'after']) {
    test(`an answer that ${answer} stands when a reviewed file changes ${recorded} its report is recorded`, async t => {
      // Arrange
      const f = await reviewing(t);
      const { lead, findings } = await raiseAndRepair(f);
      const closed = answer === 'confirms the repair';
      const resumed = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, closed ? {} : { closures: [{ id: findings[0].id, closed, evidence: 'One branch still fails' }], findings: [located('boundary')] });

      // Act
      if (recorded === 'before') await imported(f, resumed);
      writeNestedDoc(f, 'Changed by someone else');
      await f.check();
      const offered = reviewWays(f).some(way => way.operation === 'review' && way.fields.receipt === f.receipt(resumed));
      if (recorded === 'after') await imported(f, resumed);
      const progress = f.brief().review;
      await imported(f, await f.dispatch(FRESH));
      const held = gate(f);
      if (!closed) await settle(f, 'skip');

      // Assert
      assert.equal(offered, recorded === 'after');
      assert.deepEqual({ resumeTargets: progress.resumeTargets, freshDue: progress.freshDue }, { resumeTargets: [], freshDue: ['code'] });
      assert.deepEqual({ held, settled: gate(f) }, { held: closed, settled: true });
    });
  }
}

test('an answer that no complete report gave before a reviewed file changed stays owed beside a new fresh reviewer', async t => {
  // Arrange
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  await imported(f, await f.dispatch(FRESH));
  changeSubject(f, 'changed by someone else\r\n');
  await f.check();

  // Act
  const progress = f.brief().review;
  await imported(f, await f.dispatch(FRESH));
  const withoutAnswer = gate(f);
  await imported(f, await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }));

  // Assert
  assert.deepEqual({ next: progress.next, targets: progress.resumeTargets.map(target => target.requestId), freshDue: progress.freshDue }, { next: 'resume', targets: [lead.receipt.requestId], freshDue: ['code'] });
  assert.deepEqual({ withoutAnswer, answered: gate(f) }, { withoutAnswer: false, answered: true });
});

for (const reviewer of ['resumed', 'fresh']) {
  test(`the finding of a completed ${reviewer} report is offered for recording and disposed after a reviewed file changed`, async t => {
    // Arrange: both reports are complete, one of them unrecorded, when a reviewed file changes.
    const f = await reviewing(t);
    const { lead } = await raiseAndRepair(f);
    const raises = name => (name === reviewer ? { findings: [located('adjacent')] } : {});
    const reports = { resumed: await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, raises('resumed')), fresh: await f.dispatch(FRESH, raises('fresh')) };
    await imported(f, reports[reviewer === 'resumed' ? 'fresh' : 'resumed']);
    writeNestedDoc(f, 'Changed by someone else');
    await f.check();

    // Act
    const offered = reviewWays(f).filter(way => way.operation === 'review').map(way => way.fields.receipt);
    await imported(f, reports[reviewer]);
    await imported(f, await f.dispatch(FRESH));
    const open = gate(f);
    await settle(f, 'skip');

    // Assert
    assert.deepEqual(offered, [f.receipt(reports[reviewer])]);
    assert.deepEqual({ open, settled: gate(f) }, { open: false, settled: true });
  });
}

for (const status of ['complete', 'incomplete']) test(`a clean report of a new pass recorded first leaves the gate held until an earlier ${status} report and its finding are settled`, async t => {
  // Arrange: the earlier fresh reviewer ended with a finding, unrecorded, before a reviewed file changed.
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  await imported(f, await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }));
  const earlier = await f.dispatch(FRESH, { status, findings: [located('adjacent')] });
  writeNestedDoc(f, 'Changed by someone else');
  await f.check();

  // Act
  await imported(f, await f.dispatch(FRESH));
  const refused = await refusal(f.act({ action: 'advance' }));
  const unrecorded = { gate: gate(f), next: f.brief().review.next, ways: reviewWays(f).map(way => way.fields.receipt) };
  await imported(f, earlier);
  const recorded = { gate: gate(f), next: f.brief().review.next };
  await settle(f, 'skip');

  // Assert
  assert.deepEqual(unrecorded, { gate: false, next: 'record-report', ways: [f.receipt(earlier)] });
  assert.match(refused.message, new RegExp(`waiting for the recorded reports of ${earlier.receipt.requestId}`));
  assert.deepEqual({ recorded, settled: gate(f) }, { recorded: { gate: false, next: 'validate-and-dispose' }, settled: true });
});

test('a repair waits for a finished report of the same kind that is not recorded', async t => {
  // Arrange
  const f = await reviewing(t);
  const { findings } = await raise(f);
  await f.act({ action: 'dispose', findingId: findings[0].id, disposition: 'implement', reason: 'Required', obligation: { classification: 'required', basis: 'The accepted outcome' } });
  const other = await f.dispatch(FRESH, { findings: [finding('adjacent')] });

  // Act
  const refused = await refusal(f.act({ action: 'repair', findingIds: [findings[0].id] }));
  await imported(f, other);

  // Assert
  assert.equal(refused?.code, 'review-pass-open');
  assert.equal(f.brief().review.next, 'validate-and-dispose');
});

test('a decision that the fresh assessment still applies after a file change needs no other fresh assessment', async t => {
  // Arrange
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  const fresh = await imported(f, await f.dispatch(FRESH));
  writeNestedDoc(f, 'Changed by someone else');
  await f.check();

  // Act
  await imported(f, await f.dispatch({ kind: 'code', resume: fresh.receipt.requestId, relevance: { requestId: fresh.receipt.requestId, taskIds: ['task'] } }));
  const { next, freshDue } = f.brief().review;
  await imported(f, await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }));

  // Assert
  assert.deepEqual({ next, freshDue }, { next: 'resume', freshDue: [] });
  assert.equal(gate(f), true);
});

test('the gate waits for an owed answer that no dispatch has asked for yet, after a file change started a new pass', async t => {
  // Arrange: a reviewed file changes after the repair and before its reviewer is resumed.
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  await imported(f, await f.dispatch(FRESH));
  writeNestedDoc(f, 'Changed by someone else');
  await f.check();

  // Act
  await imported(f, await f.dispatch(FRESH));
  const unasked = { gate: gate(f), next: f.brief().review.next, ways: dispatches(reviewWays(f)) };
  await imported(f, await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }));

  // Assert
  assert.deepEqual(unasked, { gate: false, next: 'resume', ways: [{ resume: lead.receipt.requestId, replaces: undefined }] });
  assert.equal(gate(f), true);
});

test('a finished repair check that raises nothing holds the gate until it is recorded', async t => {
  // Arrange
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  const check = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });

  // Act
  await imported(f, await f.dispatch(FRESH));
  const unrecorded = gate(f);
  await imported(f, check);

  // Assert
  assert.deepEqual({ unrecorded, recorded: gate(f) }, { unrecorded: false, recorded: true });
});

test('an unfinished fresh reviewer and the one that took its place both answer for the repairs of their findings', async t => {
  // Arrange
  const f = await reviewing(t);
  const unfinished = await imported(f, await f.dispatch(FRESH, { status: 'incomplete', findings: [finding('early')] }));
  const successor = await imported(f, await f.dispatch(FRESH, { findings: [finding('late')] }));
  const raised = await settle(f, 'implement');

  // Act
  changeSubject(f, 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: raised.map(item => item.id) });
  await f.check();
  const ways = dispatches(reviewWays(f));

  // Assert
  assert.equal(raised.length, 2);
  assert.deepEqual(ways.map(way => way.resume ?? way.replaces ?? 'fresh').sort(), [unfinished.receipt.requestId, successor.receipt.requestId, 'fresh'].sort());
});

for (const [report, agent] of [['a finding', { findings: [finding('remaining')] }], ['no finding', {}], ['an incomplete report with a finding', { status: 'incomplete', findings: [finding('remaining')] }]]) test(`on a bound run, the lease condition offers the fresh reviewer while one repair check runs and another ended with ${report}`, async t => {
  // Arrange: two reviewers owe a repair check, and both checks started before the fresh reviewer.
  const f = await reviewing(t);
  const first = await imported(f, await f.dispatch(FRESH, { status: 'incomplete', findings: [finding('early')] }));
  const second = await imported(f, await f.dispatch(FRESH, { findings: [finding('late')] }));
  const raised = await settle(f, 'implement');
  changeSubject(f, 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: raised.map(item => item.id) });
  await f.check();
  await f.dispatch({ kind: 'code', resume: first.receipt.requestId }, agent);
  const running = await f.dispatch({ kind: 'code', resume: second.receipt.requestId });
  runningOnBoundRun(f, running);

  // Act
  const [condition] = obligationBrief(f.store.read()).conditions;

  // Assert
  assert.equal(condition.code, 'resource-operation-busy');
  assert.deepEqual(condition.ways.map(way => way.operation), ['dispatch', 'wait']);
  assert.deepEqual(dispatches(condition.ways), [{ resume: undefined, replaces: undefined }]);
});

test('on a bound run, the lease condition offers a new fresh reviewer when nobody can finish the one that asked for a probe', async t => {
  // Arrange: another writer changes a reviewed file before the probe runs, while the repair check of the same pass still runs.
  const f = await reviewing(t);
  writeNestedDoc(f, 'Reviewed');
  const { lead } = await raiseAndRepair(f);
  await imported(f, await f.dispatch(FRESH, { status: 'incomplete', probes: [PROBE] }));
  const running = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });
  runningOnBoundRun(f, running);
  writeNestedDoc(f, 'Changed by someone else');

  // Act
  const [condition] = obligationBrief(f.store.read()).conditions;

  // Assert
  assert.equal(condition.code, 'resource-operation-busy');
  assert.deepEqual(condition.ways.map(way => way.operation), ['dispatch', 'wait']);
  assert.deepEqual(dispatches(condition.ways), [{ resume: undefined, replaces: undefined }]);
});

// A run whose reviewer selected a file that Git ignores and raised a finding on it, which the controller repaired.
async function ignoredFileRepaired(t) {
  const f = await reviewing(t);
  const file = 'ignored.txt';
  fs.writeFileSync(path.join(f.root, '.git/info/exclude'), `${file}\n`);
  const write = content => fs.writeFileSync(path.join(f.root, file), content);
  write('An ignored input\n');
  const raising = { findings: [{ ...finding('ignored'), surfaces: [{ path: file, location: 'The note', evidence: 'The note is wrong' }] }] };
  const lead = await imported(f, await f.dispatch({ ...FRESH, artifactPaths: [file] }, raising));
  const [claim] = await settle(f, 'implement');
  write('A corrected input\n');
  await f.act({ action: 'repair', findingIds: [claim.id] });
  return { f, file, write, lead, holds: ({ receipt }) => receipt.contextSnapshot.files.some(entry => entry.path === file) };
}

test('each later fresh reviewer receives and cannot exclude an ignored file that holds the content on which its finding was raised', async t => {
  // Arrange: another writer undoes the repair after a fresh reviewer saw it.
  const { f, file, write, lead, holds } = await ignoredFileRepaired(t);
  await imported(f, await f.dispatch({ kind: 'code', resume: lead.receipt.requestId, artifactPaths: [file] }));
  await imported(f, await f.dispatch({ ...FRESH, artifactPaths: [file] }));
  const passed = gate(f);
  write('An ignored input\n');
  const undone = gate(f);

  // Act
  const excluding = await refusal(f.dispatch({ ...FRESH, excludedPaths: [file] }));
  const later = await imported(f, await f.dispatch(FRESH));
  write('Changed once more\n');

  // Assert
  assert.deepEqual({ passed, undone, excluding: excluding?.code, holds: holds(later), changed: gate(f) }, { passed: true, undone: false, excluding: 'conflicting-review-paths', holds: true, changed: false });
});

for (const outcome of ['is recorded', 'is saved but not recorded', 'never came']) test(`status offers later fresh reviewers a file that Git ignores and that the controller selected for the latest one, whose report ${outcome}`, async t => {
  // Arrange: the finding names a file that did not exist, so its reviewer never received it. The repair creates the file.
  const f = await reviewing(t);
  const file = 'ignored.txt';
  fs.writeFileSync(path.join(f.root, '.git/info/exclude'), `${file}\n`);
  const lead = await imported(f, await f.dispatch(FRESH, { findings: [{ ...finding('missing'), surfaces: [{ path: file, location: '', evidence: 'The file is missing' }] }] }));
  const [claim] = await settle(f, 'implement');
  fs.writeFileSync(path.join(f.root, file), 'A new input\n');
  await f.act({ action: 'repair', findingIds: [claim.id] });
  await imported(f, await f.dispatch({ kind: 'code', resume: lead.receipt.requestId, artifactPaths: [file] }));
  const selecting = { ...FRESH, artifactPaths: [file, 'subject.txt'] };
  if (outcome === 'never came') assert.equal((await refusal(f.act({ action: 'dispatch', review: { ...f.base, ...selecting } }, failingHost)))?.code, 'unusable-review');
  else {
    const result = await f.dispatch(selecting);
    if (outcome === 'is recorded') await imported(f, result);
  }
  const passed = gate(f);
  fs.writeFileSync(path.join(f.root, file), 'Changed by someone else\n');

  // Act: the system also refuses to read what the runs folder holds about a reviewer that saved no report.
  const ways = outcome === 'never came' ? withoutAssignments(t, () => reviewWays(f)) : reviewWays(f);
  const offered = ways.filter(way => way.operation === 'dispatch').map(way => way.fields.review).find(review => !review.resume && !review.replaces);

  // Assert
  assert.equal(passed, outcome === 'is recorded');
  assert.deepEqual(offered.artifactPaths, [file]);
});

test('status keeps offering a selected ignored file that is the governing spec of a task that the dispatch does not cover', async t => {
  // Arrange: the second task is open, so a dispatch on the first task does not add its spec.
  const agreement = { source: 'User', outcome: 'Change both paths correctly' };
  const file = 'ignored.txt';
  const f = fixture(t, [{ id: 'task', title: 'Work', agreement }, { id: 'other', title: 'Work', agreement: { ...agreement, spec: file } }]);
  fs.writeFileSync(path.join(f.root, '.git/info/exclude'), `${file}\n`);
  fs.writeFileSync(path.join(f.root, file), '# Requirements\n');
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  await imported(f, await f.dispatch({ ...FRESH, artifactPaths: [file] }));
  fs.writeFileSync(path.join(f.root, file), '# Changed by someone else\n');

  // Act
  const offered = reviewWays(f).filter(way => way.operation === 'dispatch').map(way => way.fields.review).find(review => !review.resume && !review.replaces);

  // Assert
  assert.deepEqual(offered.artifactPaths, [file]);
});

test('a dispatch that covers two tasks offers the ignored files that the latest fresh reviewer of each of them received', async t => {
  // Arrange: the second task's latest review started while the first task was open, so it did not cover that task.
  const agreement = { source: 'User', outcome: 'Change both paths correctly' };
  const f = fixture(t, ['task', 'other'].map(id => ({ id, title: 'Work', agreement })));
  const file = 'ignored.txt';
  fs.writeFileSync(path.join(f.root, '.git/info/exclude'), `${file}\n`);
  fs.writeFileSync(path.join(f.root, file), 'An ignored input\n');
  for (const taskId of ['task', 'other']) {
    await f.act({ action: 'start-task', taskId });
    await f.check(taskId);
    await f.act({ action: 'advance', taskId });
  }
  await imported(f, await f.dispatch({ ...FRESH, artifactPaths: [file] }));
  await f.act({ action: 'review', taskId: 'other', receipt: f.receipt(await f.dispatch(FRESH, {}, 'other')) });
  await f.act({ action: 'advance' });
  await f.act({ action: 'advance', evidence: 'Documented', docsExemption: 'Only the version string changed' });
  assert.equal(f.task().status, 'complete');
  changeSubject(f, 'changed later\r\n');

  // Act
  const offered = obligationBrief(f.store.read()).conditions.flatMap(({ ways }) => ways).filter(way => way.operation === 'dispatch' && way.fields.taskId === 'other' && way.fields.review.kind === 'code' && !way.fields.review.resume);

  // Assert
  assert.ok(offered.length > 0);
  for (const way of offered) assert.deepEqual(way.fields.review.artifactPaths, [file]);
});

test('a fresh dispatch that names no kind also asks whether to share a repaired file that Git ignores', async t => {
  // Arrange
  const { f, file, holds } = await ignoredFileRepaired(t);

  // Act
  const silent = await refusal(f.dispatch({ candidates: FRESH.candidates }));
  const fresh = await f.dispatch({ candidates: FRESH.candidates, artifactPaths: [file] });

  // Assert
  assert.deepEqual({ silent: silent?.code, kind: fresh.receipt.kind, holds: holds(fresh) }, { silent: 'unconfirmed-review-input', kind: 'code', holds: true });
});

for (const [examiner, answer] of ['the fresh reviewer', 'the reviewer that raised the finding'].flatMap(examiner => ['names', 'excludes'].map(answer => [examiner, answer]))) test(`${examiner} ${answer === 'names' ? 'receives' : 'does not receive'} a repaired file that Git ignores when the dispatch ${answer} it`, async t => {
  // Arrange: a reviewer selected the ignored file and raised a finding on it. Only a reviewer's first repair check is owed, so the fresh
  // reviewer alone examines the repair of a finding that a repair check raised.
  const f = await reviewing(t);
  const ignored = 'ignored.txt';
  fs.writeFileSync(path.join(f.root, '.git/info/exclude'), `${ignored}\n`);
  fs.writeFileSync(path.join(f.root, ignored), 'An ignored input\n');
  const raising = { findings: [{ ...finding('ignored'), surfaces: [{ path: ignored, location: 'The note', evidence: 'The note is wrong' }] }] };
  const byFresh = examiner === 'the fresh reviewer';
  const { lead } = byFresh ? await raiseAndRepair(f) : {};
  const raised = await imported(f, await f.dispatch({ ...(byFresh ? { kind: 'code', resume: lead.receipt.requestId } : FRESH), artifactPaths: [ignored] }, raising));
  if (byFresh) await imported(f, await f.dispatch(FRESH));
  const [claim] = await settle(f, 'implement');
  fs.writeFileSync(path.join(f.root, ignored), 'A corrected input\n');
  await f.act({ action: 'repair', findingIds: [claim.id] });
  const review = byFresh ? FRESH : { kind: 'code', resume: raised.receipt.requestId };

  // Act
  const silent = await refusal(f.dispatch(review));
  const { receipt } = await imported(f, await f.dispatch({ ...review, [answer === 'names' ? 'artifactPaths' : 'excludedPaths']: [ignored] }));

  // Assert
  assert.equal(silent?.code, 'unconfirmed-review-input');
  assert.match(silent.message, /ignored\.txt/);
  assert.equal(receipt.contextSnapshot.files.some(file => file.path === ignored), answer === 'names');
  assert.equal(gate(f), byFresh);
});

test('a later fresh reviewer can leave out a file that no repaired finding names', async t => {
  // Arrange: the repaired finding names no file, so nothing shows which file was repaired. Its repair has been seen.
  const f = await reviewing(t);
  writeNestedDoc(f, 'Reviewed');
  const { lead } = await raiseAndRepair(f);
  const before = await refusal(f.dispatch({ ...FRESH, excludedPaths: ['guide/README.md'] }));
  await imported(f, await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }));
  await imported(f, await f.dispatch(FRESH));

  // Act
  const { receipt } = await f.dispatch({ ...FRESH, excludedPaths: ['guide/README.md'] });

  // Assert
  assert.equal(before?.code, 'conflicting-review-paths');
  assert.deepEqual(receipt.contextSnapshot.excludedPaths, ['guide/README.md']);
});

test('a fresh spec assessment holds the repaired deciding input and leaves the other inputs to the controller', async t => {
  // Arrange
  const f = fixture(t, [{ id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Assess requirements', spec: 'spec.md' } }]);
  const inputs = ['deciding.md', 'other.md', 'spec.md'];
  for (const file of inputs) fs.writeFileSync(path.join(f.root, file), '# Requirements');
  const act = request => f.act({ taskId: 'spec', ...request });
  const spec = (review, agent) => f.dispatch({ kind: 'spec', candidates: [LEAD], ...review }, { dimensions: DIMENSIONS.spec, ...agent }, 'spec');
  await act({ action: 'start-task' });
  await act({ action: 'advance' });
  const surface = { path: 'deciding.md', location: 'The heading', evidence: 'The heading is wrong' };
  const raising = await spec({ artifactPaths: inputs }, { findings: [{ ...finding('heading'), surfaces: [surface] }] });
  await act({ action: 'review', receipt: f.receipt(raising) });
  const [claim] = f.task('spec').findings;
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [claim] }, { findings: [{ ...verdict(claim.id), surfaces: [{ path: surface.path, location: surface.location, verdict: 'confirmed', evidence: 'Reproduced' }] }] }, 'spec');
  await act({ action: 'validate', receipt: f.receipt(skeptic), findingId: claim.id });
  await act({ action: 'dispose', findingId: claim.id, disposition: 'implement', reason: 'Required', obligation: { classification: 'required', basis: 'The accepted outcome' } });
  fs.writeFileSync(path.join(f.root, 'deciding.md'), '# Corrected requirements');
  await act({ action: 'repair', findingIds: [claim.id] });

  // Act
  const { receipt } = await spec({ artifactPaths: ['spec.md'] });

  // Assert
  assert.deepEqual(receipt.snapshot.files.map(file => file.path).sort(), ['deciding.md', 'spec.md']);
});

for (const route of ['resume', 'replaces']) test(`on a bound run, the lease condition offers the ${route === 'resume' ? 'resume' : 'replacement'} of a repair check whose requested probe can no longer run`, async t => {
  // Arrange: another writer changes the file that the probe declares, while the fresh reviewer of the pass still runs.
  const f = await reviewing(t);
  writeNestedDoc(f, 'Reviewed');
  const { lead } = await raiseAndRepair(f);
  const asks = id => ({ status: 'incomplete', probes: [{ ...PROBE, id, paths: ['guide/README.md'] }] });
  let asking = await imported(f, await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, asks('first')));
  for (const id of route === 'resume' ? [] : ['second', 'third']) {
    await f.act({ action: 'probe', receipt: f.receipt(asking), probeId: asking.receipt.probes[0].id });
    asking = await imported(f, await f.dispatch({ kind: 'code', resume: asking.receipt.requestId }, asks(id)));
  }
  const running = await f.dispatch(FRESH);
  runningOnBoundRun(f, running);
  writeNestedDoc(f, 'Changed by someone else');

  // Act
  const [condition] = obligationBrief(f.store.read()).conditions;

  // Assert
  assert.equal(condition.code, 'resource-operation-busy');
  assert.deepEqual(condition.ways.map(way => way.operation), ['dispatch', 'wait']);
  assert.deepEqual(dispatches(condition.ways), [{ resume: undefined, replaces: undefined, [route]: asking.receipt.requestId }]);
});

test('a reviewed file that gets its reviewed content back leaves the fresh assessment current', async t => {
  // Arrange
  const f = await reviewing(t);
  writeNestedDoc(f, 'Reviewed');
  await f.check();
  await imported(f, await f.dispatch(FRESH));
  writeNestedDoc(f, 'Changed by someone else');
  const changed = gate(f);

  // Act
  writeNestedDoc(f, 'Reviewed');
  const restored = gate(f);

  // Assert
  assert.deepEqual({ changed, restored }, { changed: false, restored: true });
});

test('every fresh reviewer in a chain of passes answers for the repair of its finding', async t => {
  // Arrange: the second fresh reviewer has already assessed the repair of the first one's finding.
  const f = await reviewing(t);
  const { lead: first } = await raiseAndRepair(f);
  const passes = [first.receipt.requestId];
  const owed = [];

  // Act
  for (const id of ['second', 'third']) {
    await imported(f, await f.dispatch({ kind: 'code', resume: passes.at(-1) }));
    const lead = await imported(f, await f.dispatch(FRESH, { findings: [finding(id)] }));
    const raised = await settle(f, 'implement');
    changeSubject(f, `${id} repair\r\n`);
    await f.act({ action: 'repair', findingIds: raised.map(item => item.id) });
    await f.check();
    passes.push(lead.receipt.requestId);
    owed.push(dispatches(reviewWays(f))[0].resume);
  }

  // Assert
  assert.deepEqual(owed, passes.slice(1));
});

test('a repair check that finds the repair undone replaces the owed check with a finding that can be repaired', async t => {
  // Arrange: someone undoes the repair before its reviewer is resumed.
  const f = await reviewing(t);
  const original = fs.readFileSync(path.join(f.root, 'subject.txt'));
  const { lead, findings } = await raiseAndRepair(f);
  fs.writeFileSync(path.join(f.root, 'subject.txt'), original);
  await f.check();

  // Act
  await imported(f, await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, { closures: [{ id: findings[0].id, closed: false, evidence: 'The repair is gone' }], findings: [finding('boundary')] }));
  await imported(f, await f.dispatch(FRESH));
  const [undone] = await settle(f, 'implement');
  const next = f.brief().review.next;
  await f.act({ action: 'repair', findingIds: [undone.id] });

  // Assert
  assert.equal(next, 'repair');
  assert.equal(f.task().findings.some(item => item.pendingClosure), false);
});

test('no repair is recorded after a failed fresh dispatch until another fresh reviewer has reported', async t => {
  // Arrange: the fresh dispatch of the pass fails, and the resumed reviewer reports the remaining problem.
  const f = await reviewing(t);
  const { lead, findings } = await raiseAndRepair(f);
  const failed = await refusal(f.act({ action: 'dispatch', review: { ...f.base, ...FRESH } }, failingHost));
  await imported(f, await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, { closures: [{ id: findings[0].id, closed: false, evidence: 'The branch still fails' }], findings: [finding('boundary')] }));
  const [remaining] = await settle(f, 'implement');

  // Act
  const refused = await refusal(f.act({ action: 'repair', findingIds: [remaining.id] }));
  const ways = dispatches(reviewWays(f));
  await imported(f, await f.dispatch(FRESH));
  const accepted = await refusal(f.act({ action: 'repair', findingIds: [remaining.id] }));

  // Assert
  assert.ok(failed);
  assert.equal(refused?.code, 'review-pass-open');
  assert.deepEqual(ways, [{ resume: undefined, replaces: undefined }]);
  assert.equal(accepted, null);
});

test('a repair check that runs while a reviewed file changes is not dispatched again', async t => {
  // Arrange
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  await imported(f, await f.dispatch(FRESH));
  let during;

  // Act
  const check = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, { during: () => {
    writeNestedDoc(f, 'Changed by someone else');
    during = dispatches(reviewWays(f));
  } });
  await imported(f, check);
  await f.check();
  const after = dispatches(reviewWays(f));

  // Assert
  assert.equal(during.some(way => way.resume === lead.receipt.requestId || way.replaces === lead.receipt.requestId), false);
  assert.equal(after.some(way => !way.resume && !way.replaces), true);
  assert.equal(f.task().findings.some(item => item.pendingClosure), false);
});

test('a decision that an earlier assessment still applies does not release an unfinished later one', async t => {
  // Arrange: the fresh reviewer that started after a file change has not finished its assessment.
  const f = await reviewing(t);
  const earlier = await imported(f, await f.dispatch(FRESH));
  writeNestedDoc(f, 'Changed by someone else');
  await f.check();
  const later = await imported(f, await f.dispatch(FRESH, { status: 'incomplete' }));

  // Act
  await imported(f, await f.dispatch({ kind: 'code', resume: earlier.receipt.requestId, relevance: { requestId: earlier.receipt.requestId, taskIds: ['task'] } }));
  const decided = { gate: gate(f), ways: dispatches(reviewWays(f)) };
  await imported(f, await f.dispatch(FRESH));

  // Assert
  assert.equal(later.receipt.status, 'incomplete');
  assert.equal(decided.gate, false);
  assert.ok(decided.ways.length > 0);
  assert.equal(gate(f), true);
});

for (const probes of [[], [PROBE]]) {
  test(`an unfinished later assessment holds the gate before it is recorded, with ${probes.length} requested probes`, async t => {
    // Arrange: the controller is interrupted before it records the later report, and the file gets its reviewed content back.
    const f = await reviewing(t);
    writeNestedDoc(f, 'Reviewed content');
    await imported(f, await f.dispatch(FRESH));
    writeNestedDoc(f, 'Changed by someone else');
    const later = await f.dispatch(FRESH, { status: 'incomplete', probes });
    writeNestedDoc(f, 'Reviewed content');

    // Act
    const unrecorded = { gate: gate(f), next: f.brief().review.next, ways: reviewWays(f).map(way => way.operation ?? way.step) };
    await imported(f, later);
    const recorded = gate(f);
    await imported(f, await f.dispatch(FRESH));

    // Assert
    assert.deepEqual({ gate: unrecorded.gate, next: unrecorded.next }, { gate: false, next: 'fresh-assessment' });
    // Nobody can finish the later assessment, so its probes do not precede the new reviewer.
    assert.deepEqual(unrecorded.ways, ['dispatch']);
    assert.deepEqual({ recorded, finished: gate(f) }, { recorded: false, finished: true });
  });
}

test('a clean later assessment of other content holds the gate before it is recorded as it does after', async t => {
  // Arrange: the controller is interrupted before it records the later report, and the file gets its reviewed content back.
  const f = await reviewing(t);
  writeNestedDoc(f, 'Reviewed content');
  await imported(f, await f.dispatch(FRESH));
  writeNestedDoc(f, 'Changed by someone else');
  const later = await f.dispatch(FRESH);
  writeNestedDoc(f, 'Reviewed content');

  // Act
  const unrecorded = { gate: gate(f), next: f.brief().review.next, ways: dispatches(reviewWays(f)) };
  await imported(f, later);
  const recorded = gate(f);
  await imported(f, await f.dispatch(FRESH));

  // Assert
  assert.deepEqual(unrecorded, { gate: false, next: 'fresh-assessment', ways: [{ resume: undefined, replaces: undefined }] });
  assert.deepEqual({ recorded, assessed: gate(f) }, { recorded: false, assessed: true });
});

for (const recovery of ['the reviewed content restored', 'a decision that the earlier one still applies']) {
  test(`a later fresh dispatch that failed after its launch holds the gate, with ${recovery}`, async t => {
    // Arrange
    const f = await reviewing(t);
    writeNestedDoc(f, 'Reviewed content');
    const earlier = await imported(f, await f.dispatch(FRESH));
    writeNestedDoc(f, 'Changed by someone else');
    const failed = await refusal(f.act({ action: 'dispatch', review: { ...f.base, ...FRESH } }, failingHost));
    if (recovery.startsWith('a decision')) {
      await f.check();
      await imported(f, await f.dispatch({ kind: 'code', resume: earlier.receipt.requestId, relevance: { requestId: earlier.receipt.requestId, taskIds: ['task'] } }));
    } else writeNestedDoc(f, 'Reviewed content');

    // Act
    const held = { gate: gate(f), next: f.brief().review.next, ways: dispatches(reviewWays(f)) };
    await imported(f, await f.dispatch(FRESH));

    // Assert
    assert.equal(failed?.code, 'unusable-review');
    assert.equal(f.store.read().workers.some(worker => worker.status === 'failed' && worker.phase === 'launched'), true);
    assert.deepEqual(held, { gate: false, next: 'fresh-assessment', ways: [{ resume: undefined, replaces: undefined }] });
    assert.equal(gate(f), true);
  });
}

for (const started of [false, true]) test(`a later fresh dispatch whose last candidate has no program ${started ? 'holds the gate when an earlier candidate started' : 'holds nothing when none started'}`, async t => {
  // Arrange: a reviewed file changes, the dispatch for that change fails, and the change is undone.
  const f = await reviewing(t);
  writeNestedDoc(f, 'Reviewed content');
  await imported(f, await f.dispatch(FRESH));
  writeNestedDoc(f, 'Changed by someone else');
  const candidates = started ? { candidates: [LEAD, COUNTERPART], substitutionReason: 'The preferred reviewer may fail' } : {};
  const runner = started ? options => (options.host === LEAD.host ? failingHost.runAgent(options) : withoutPrograms(options)) : withoutPrograms;

  // Act
  const failed = await refusal(f.act({ action: 'dispatch', review: { ...f.base, ...FRESH, ...candidates } }, { runAgent: runner }));
  writeNestedDoc(f, 'Reviewed content');

  // Assert
  assert.equal(failed?.code, 'host-unavailable');
  assert.equal(gate(f), !started);
});

test('a fresh dispatch whose termination is unverified is not recorded as one that never launched', async t => {
  // Arrange
  const f = await reviewing(t);

  // Act
  const failed = await refusal(f.act({ action: 'dispatch', review: { ...f.base, ...FRESH } }, { runAgent: () => { throw Object.assign(new Error('Fixture termination unknown'), { code: 'termination-unverified' }); } }));

  // Assert
  assert.equal(failed?.code, 'termination-unverified');
  assert.deepEqual(f.store.read().workers.filter(worker => worker.role === 'reviewer').map(({ status, phase }) => ({ status, phase })), [{ status: 'unverified', phase: 'launching' }]);
});

test('a fresh dispatch that ended before it launched a reviewer holds nothing', async t => {
  // Arrange
  const f = await reviewing(t);
  await imported(f, await f.dispatch(FRESH));
  f.store.update(actor, f.store.read().revision, 'fixture-unlaunched-dispatch', state => {
    const [reviewer] = state.workers.filter(worker => worker.role === 'reviewer');
    state.workers.push({ ...reviewer, id: '00000000-0000-4000-8000-000000000001', session: null, receipt: undefined, artifactDirectory: undefined, status: 'failed', phase: 'preparing' });
  });

  // Act and assert
  assert.equal(gate(f), true);
});

for (const later of ['failed', 'ended incomplete']) test(`a probe resume of an earlier assessment does not stand in for a later one that ${later}`, async t => {
  // Arrange: the later reviewer started on a change by someone else, which is undone after it ended.
  const f = await reviewing(t);
  const original = fs.readFileSync(path.join(f.root, 'subject.txt'), 'utf8');
  const asking = await imported(f, await f.dispatch(FRESH, { status: 'incomplete', probes: [PROBE] }));
  await f.act({ action: 'probe', receipt: f.receipt(asking), probeId: PROBE.id });
  changeSubject(f, 'changed by someone else\r\n');
  if (later === 'failed') assert.equal((await refusal(f.act({ action: 'dispatch', review: { ...f.base, ...FRESH } }, failingHost)))?.code, 'unusable-review');
  else await imported(f, await f.dispatch(FRESH, { status: 'incomplete' }));
  changeSubject(f, original);

  // Act
  const offered = dispatches(reviewWays(f));
  const resumed = await imported(f, await f.dispatch({ kind: 'code', resume: asking.receipt.requestId }));
  const afterResume = gate(f);
  await imported(f, await f.dispatch(FRESH));

  // Assert
  assert.deepEqual(offered, [{ resume: undefined, replaces: undefined }]);
  assert.deepEqual({ purpose: resumed.receipt.continues.purpose, afterResume, afterFresh: gate(f) }, { purpose: undefined, afterResume: false, afterFresh: true });
});

test('a pass starts one fresh reviewer when its dispatch is repeated while that reviewer runs, and still admits the repair check', async t => {
  // Arrange: a controller that lost the first response repeats the request, on its original revision or on the current one.
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  const { revision } = f.store.read();
  const refused = [];
  let check;

  // Act
  const fresh = await f.act({ action: 'dispatch', review: { ...f.base, ...FRESH } }, { runAgent: async options => {
    for (const repeated of [{ revision }, {}]) refused.push((await refusal(f.act({ action: 'dispatch', review: { ...f.base, ...FRESH }, ...repeated }, { runAgent: again => fakeAgent(again, {}) })))?.code);
    check = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });
    return fakeAgent(options, {});
  } });
  await imported(f, check);
  await imported(f, fresh);

  // Assert
  assert.deepEqual(refused, ['fresh-review-started', 'fresh-review-started']);
  assert.equal(gate(f), true);
});

test('a fresh dispatch is refused when it is repeated on its original revision after the reviewer ended', async t => {
  // Arrange
  const f = await reviewing(t);
  const { revision } = f.store.read();
  const first = await f.dispatch(FRESH);

  // Act
  const refused = await refusal(f.act({ action: 'dispatch', revision, review: { ...f.base, ...FRESH } }, { runAgent: options => fakeAgent(options, {}) }));
  const later = await refusal(f.dispatch(FRESH));

  // Assert: a request on the current revision is a new decision of the controller, which has seen the first reviewer.
  assert.equal(refused?.code, 'fresh-review-started');
  assert.ok(refused.message.includes(first.receipt.requestId));
  assert.equal(later, null);
});

test('a reviewer gives one repair check at a time, also through a replacement', async t => {
  // Arrange: a replacement of the reviewer that owes the check is running.
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  const replacing = { kind: 'code', replaces: lead.receipt.requestId, candidates: [COUNTERPART] };
  const refused = [];

  // Act
  const first = await f.act({ action: 'dispatch', review: { ...f.base, ...replacing } }, { runAgent: async options => {
    for (const review of [replacing, { kind: 'code', resume: lead.receipt.requestId }]) refused.push((await refusal(f.dispatch(review)))?.code);
    return fakeAgent(options, {});
  } });
  await imported(f, first);

  // Assert
  assert.deepEqual(refused, ['repair-check-running', 'repair-check-running']);
  assert.ok(f.task().findings.every(item => !item.pendingClosure));
});

for (const status of ['complete', 'incomplete']) test(`a saved repair check that nobody recorded and that is ${status} ${status === 'complete' ? 'refuses' : 'admits'} another one`, async t => {
  // Arrange: a replacement of the reviewer that owes the check has ended.
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  const replacing = { kind: 'code', replaces: lead.receipt.requestId, candidates: [COUNTERPART] };
  const saved = await f.dispatch(replacing, { status });

  // Act
  const refused = [];
  for (const review of [replacing, { kind: 'code', resume: lead.receipt.requestId }]) refused.push(await refusal(f.dispatch(review, { status: 'incomplete' })));

  // Assert
  const code = status === 'complete' ? 'repair-check-unrecorded' : undefined;
  assert.deepEqual(refused.map(error => error?.code), [code, code]);
  if (status === 'complete') for (const error of refused) assert.ok(error.message.includes(f.receipt(saved)), error.message);
});

test('no repair is recorded while a later assessment is unfinished and not recorded', async t => {
  // Arrange
  const f = await reviewing(t);
  await imported(f, await f.dispatch(FRESH, { findings: [located('boundary')] }));
  const [raised] = await settle(f, 'implement');
  writeNestedDoc(f, 'Changed by someone else');
  await f.dispatch(FRESH, { status: 'incomplete' });

  // Act
  const next = f.brief().review.next;
  const refused = await refusal(f.act({ action: 'repair', findingIds: [raised.id] }));

  // Assert
  assert.deepEqual({ next, refused: refused?.code }, { next: 'fresh-assessment', refused: 'review-pass-open' });
});

test('a finding left out of a repair waits for the pass that the repair starts', async t => {
  // Arrange: one assessment raised both findings, and the controller repairs only the first.
  const f = await reviewing(t);
  const lead = await imported(f, await f.dispatch(FRESH, { findings: [located('boundary'), located('adjacent')] }));
  const [first, second] = await settle(f, 'implement');
  await f.act({ action: 'repair', findingIds: [first.id] });
  await f.check();

  // Act
  const waiting = f.brief().review;
  const offered = reviewWays(f).map(way => way.operation);
  const refused = await refusal(f.act({ action: 'repair', findingIds: [second.id] }));
  await imported(f, await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }));
  await imported(f, await f.dispatch(FRESH));
  const ready = f.brief().review.next;
  await f.act({ action: 'repair', findingIds: [second.id] });

  // Assert: the second repair comes after a newer pass, so its reviewer owes no check for it.
  assert.deepEqual({ next: waiting.next, awaitingPass: waiting.awaitingPass }, { next: 'resume', awaitingPass: [second.id] });
  assert.ok(!offered.includes('repair'), JSON.stringify(offered));
  assert.equal(refused?.code, 'review-pass-open');
  assert.equal(ready, 'repair');
  assert.deepEqual(f.brief().review.resumeTargets, []);
});

test('a reviewer that raised a finding while finishing its fresh assessment with probe results answers for its repair', async t => {
  // Arrange
  const f = await reviewing(t);
  const asking = await imported(f, await f.dispatch(FRESH, { status: 'incomplete', probes: [PROBE] }));
  await f.act({ action: 'probe', receipt: f.receipt(asking), probeId: PROBE.id });
  const finished = await imported(f, await f.dispatch({ kind: 'code', resume: asking.receipt.requestId }, { findings: [finding('late')] }));
  const [raised] = await settle(f, 'implement');

  // Act
  changeSubject(f, 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: [raised.id] });
  await f.check();
  const ways = dispatches(reviewWays(f));

  // Assert
  assert.deepEqual(ways, [{ resume: finished.receipt.requestId, replaces: undefined }, { resume: undefined, replaces: undefined }]);
});

test('an incomplete fresh assessment does not count toward the notice', async t => {
  // Arrange
  const f = await reviewing(t);
  const notices = () => obligationBrief(f.store.read()).reviewNotices;
  for (let count = 1; count <= 5; count++) await imported(f, await f.dispatch(FRESH));

  // Act
  await imported(f, await f.dispatch(FRESH, { status: 'incomplete' }));
  const afterIncomplete = notices();
  await imported(f, await f.dispatch(FRESH));

  // Assert
  assert.equal(afterIncomplete, undefined);
  assert.equal(notices()[0].freshAssessments, 6);
});

test('a confirmation that an earlier release left owed is given by its reviewer even after an earlier resume', async t => {
  // Arrange: under the earlier rule, the repair of what a resumed reviewer raised owed that reviewer's confirmation again.
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  const resumed = await imported(f, await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, { findings: [finding('adjacent')] }));
  await imported(f, await f.dispatch(FRESH));
  const [raised] = await settle(f, 'implement');
  changeSubject(f, 'repaired again\r\n');
  await f.act({ action: 'repair', findingIds: [raised.id] });
  await f.check();
  asEarlierRelease(f, state => {
    const saved = state.tasks[0].findings.find(item => item.id === raised.id);
    saved.pendingClosure = { lineage: lead.receipt.requestId, requestId: resumed.receipt.requestId, revision: saved.repairRevision };
  });
  const earlier = savedPurpose(f, resumed, 'task');

  // Act
  const targets = f.brief().review.resumeTargets.map(target => target.requestId);
  await imported(f, await f.dispatch(FRESH));
  const owed = gate(f);
  await imported(f, await f.dispatch({ kind: 'code', resume: targets[0] }));

  // Assert
  assert.deepEqual(earlier, { kind: 'resumed', purpose: undefined });
  assert.deepEqual(targets, [resumed.receipt.requestId]);
  assert.deepEqual({ owed, given: gate(f) }, { owed: false, given: true });
});

// A complete delivery whose README then gains a tracked entry, with the operations of its closing docs reviews.
async function finished(t, { complete = true } = {}) {
  const f = await reviewing(t);
  const docs = (review, agent = {}, taskId = '#closing') => f.dispatch({ kind: 'docs', candidates: [LEAD], ...review }, { dimensions: DIMENSIONS.docs, ...agent }, taskId);
  const record = async (result, taskId = '#closing') => {
    await f.act({ action: 'review', taskId, receipt: f.receipt(result) });
    return result;
  };
  const editReadme = content => fs.writeFileSync(path.join(f.root, 'README.md'), content);
  const outcome = async () => (await f.act({ action: 'status' })).handoverOutcome;
  const closing = () => f.store.read().closing.docs;
  const repairClosing = async (content, repaired = null) => {
    const open = closing().findings.filter(item => !item.disposition);
    const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: open }, { findings: open.map(item => verdict(item.id)) }, '#closing');
    for (const item of open) {
      await f.act({ action: 'validate', taskId: '#closing', receipt: f.receipt(skeptic), findingId: item.id });
      await f.act({ action: 'dispose', taskId: '#closing', findingId: item.id, disposition: 'implement', reason: 'Decided', obligation: { classification: 'required', basis: 'Accurate tracking' } });
    }
    editReadme(content);
    await f.act({ action: 'repair', taskId: '#closing', findingIds: open.filter(item => !repaired || repaired.includes(item.localId)).map(item => item.id) });
    return open;
  };
  await imported(f, await f.dispatch(FRESH));
  await f.act({ action: 'advance' });
  await record(await docs({}, {}, 'task'), 'task');
  await f.act({ action: 'advance' });
  await f.act({ action: 'advance', evidence: 'Documented' });
  await f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  await f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  if (complete) await f.act({ action: 'complete' });
  editReadme('# Project\r\n\r\nA tracked entry.\r\n');

  return { f, docs, record, editReadme, outcome, closing, repairClosing };
}

test('a reviewer can decide that the closing review of a delivery with only spec tasks still applies', async t => {
  // Arrange: a tracked edit gets its closing review, and an unrelated edit then outdates that review.
  const f = fixture(t, [{ id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Assess requirements', spec: 'spec.md' } }]);
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Requirements\r\n');
  const act = request => f.act({ taskId: 'spec', ...request });
  const editReadme = content => fs.writeFileSync(path.join(f.root, 'README.md'), content);
  await act({ action: 'start-task' });
  await act({ action: 'advance' });
  await act({ action: 'review', receipt: f.receipt(await f.dispatch({ kind: 'spec', candidates: [LEAD] }, { dimensions: DIMENSIONS.spec }, 'spec')) });
  await act({ action: 'advance' });
  await act({ action: 'advance', evidence: 'Documented' });
  await f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  await f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  editReadme('# Project\r\n\r\nA tracked entry.\r\n');
  const closing = await f.dispatch({ kind: 'docs', candidates: [LEAD] }, { dimensions: DIMENSIONS.docs }, '#closing');
  await act({ action: 'review', taskId: '#closing', receipt: f.receipt(closing) });
  editReadme('# Project\r\n\r\nA tracked entry with an unrelated correction.\r\n');
  const outdated = (await refusal(f.act({ action: 'complete' })))?.code;

  // Act
  const answer = await f.dispatch({ kind: 'docs', resume: closing.receipt.requestId, relevance: { requestId: closing.receipt.requestId, taskIds: ['spec'] } },
    { dimensions: [], applicability: [{ id: 'spec', outcome: 'preserve', evidence: 'The correction leaves the tracked entry as it was reviewed' }] }, '#closing');
  await act({ action: 'review', taskId: '#closing', receipt: f.receipt(answer) });
  await f.act({ action: 'complete' });

  // Assert
  assert.deepEqual({ covered: closing.receipt.coveredTaskIds, outdated, status: f.store.read().status }, { covered: ['spec'], outdated: 'closing-review-required', status: 'complete' });
});

for (const [report, agent] of [['a finding', { findings: [finding('entry')] }], ['an unfinished assessment', { status: 'incomplete' }], ['a clean assessment', {}]]) {
  test(`a finished run whose closing review saved ${report} is not discharged before that report is recorded`, async t => {
    // Arrange: a clean closing review is recorded, and the controller is interrupted before it records the next one.
    const { f, docs, record, editReadme, outcome } = await finished(t);
    await record(await docs());
    const settled = (await outcome()).outcome;
    editReadme('# Project\r\n\r\nAnother tracked entry.\r\n');
    const saved = await docs({}, agent);

    // Act
    const { outcome: held, causes } = await outcome();

    // Assert
    assert.deepEqual({ settled, held }, { settled: 'discharged', held: 'held' });
    assert.deepEqual(causes.map(({ kind, concern, subject }) => ({ kind, concern, subject })), [{ kind: 'work', concern: 'report', subject: saved.receipt.requestId }]);
  });
}

test('a finished run is judged on an unrecorded closing report without reading superseded evidence', async t => {
  // Arrange: two closing reviews are recorded, each on its own files, and the controller is interrupted before it records a third.
  const { f, docs, record, editReadme } = await finished(t);
  await record(await docs());
  editReadme('# Project\r\n\r\nA second entry.\r\n');
  await record(await docs());
  editReadme('# Project\r\n\r\nA third entry.\r\n');
  const saved = await docs({}, { findings: [finding('entry')] });
  const body = id => f.store.db.prepare('SELECT body FROM artifacts WHERE id=?').get(id)?.body;
  const { state: text } = f.store.db.prepare('SELECT state FROM runs WHERE id=?').get(f.store.read().id);
  const ids = [...new Set([...text.matchAll(/"[$]artifact":"([^"]+)"/g)].map(match => match[1]))];
  const superseded = JSON.parse(text).closing.docs.reviews[0].snapshot.$artifact;
  const allowance = ids.filter(id => id !== superseded).reduce((total, id) => total + Buffer.byteLength(body(id)), 0);
  const judge = bytes => {
    const state = JSON.parse(text);
    const { outcome, causes } = judgeCompletion({ db: f.store.db, history: new HistoryReader(f.store.db, state.id), state: Object.assign(state, { root: f.root }), evidence: evidenceBudget(bytes), convert: true });

    return { outcome, causes: causes.map(({ concern, subject }) => ({ concern, subject })) };
  };

  // Act: judge within an allowance that all the evidence together passes, and again once the superseded evidence is lost.
  const bounded = judge(allowance);
  f.store.db.prepare('DELETE FROM artifacts WHERE id=?').run(superseded);
  const damaged = judge();

  // Assert
  const held = { outcome: 'held', causes: [{ concern: 'report', subject: saved.receipt.requestId }] };
  assert.deepEqual({ bounded, damaged }, { bounded: held, damaged: held });
});

for (const [failure, code, failing] of [['read', 'EBUSY', ['readFileSync']], ['looked up', 'EACCES', ['readFileSync', 'lstatSync', 'statSync']]]) test(`a finished run is not discharged for good by a closing report that could not be ${failure} when its outcome was judged`, async t => {
  // Arrange: the system refuses access to the report of the first closing reviewer while the runtime records the report of the second.
  const { f, docs, record, outcome } = await finished(t);
  const first = await docs({}, { findings: [finding('entry')] });
  const second = await docs();
  const concerns = file => String(file).includes(first.receipt.requestId);
  const mocks = failing.map(name => {
    const original = fs[name];
    return t.mock.method(fs, name, (file, ...rest) => {
      if (concerns(file)) throw Object.assign(new Error(`${code}: fixture failure`), { code, syscall: 'open' });
      return original(file, ...rest);
    });
  });
  // An existence check answers false to every failed lookup.
  const exists = fs.existsSync;
  mocks.push(t.mock.method(fs, 'existsSync', file => (failure === 'read' || !concerns(file)) && exists(file)));
  await record(second);
  const blocked = mocks.flatMap(mock => mock.mock.calls).filter(call => call.error?.code === code || concerns(call.arguments[0])).length;
  for (const mock of mocks) mock.mock.restore();

  // Act
  const later = await outcome();

  // Assert
  assert.ok(blocked > 0);
  assert.equal(later.outcome, 'held');
  assert.deepEqual(later.causes.map(({ concern, subject }) => ({ concern, subject })), [{ concern: 'report', subject: first.receipt.requestId }]);
  const saved = f.store.db.prepare('SELECT outcome FROM settled_verdicts WHERE run_id=? AND revision=?').all(f.store.read().id, f.store.read().revision);
  assert.deepEqual(saved, []);
});

for (const missing of ['receipt', 'event file']) test(`a finished run waits for a closing report whose ${missing} is missing and judges it again once the file is back`, async t => {
  // Arrange: security software removes a file of the first closing report while the runtime records the second one, and restores it later.
  const { f, docs, record, outcome } = await finished(t);
  const first = await docs({}, { findings: [finding('entry')] });
  const second = await docs();
  const file = path.join(f.root, missing === 'receipt' ? f.receipt(first) : first.receipt.eventFile);
  fs.renameSync(file, `${file}.removed`);
  await record(second);

  // Act
  const absent = await outcome();
  fs.renameSync(`${file}.removed`, file);
  const restored = await outcome();

  // Assert
  assert.deepEqual([absent, restored].map(({ outcome: judged, causes }) => ({ judged, subjects: causes.map(cause => cause.subject) })), Array(2).fill({ judged: 'held', subjects: [first.receipt.requestId] }));
});

test('a finished run waits for no failed dispatch, but for a saved applicability answer whose file is missing', async t => {
  // Arrange: an earlier dispatch failed without a report, and a closing reviewer answered an applicability call that nobody recorded.
  const { f, docs, record, outcome } = await finished(t);
  await refusal(f.act({ action: 'dispatch', taskId: '#closing', review: { ...f.base, kind: 'docs', candidates: [LEAD] } }, failingHost));
  const lead = await record(await docs());
  const failed = await outcome();
  const answer = await docs({ candidates: undefined, resume: lead.receipt.requestId, relevance: { requestId: lead.receipt.requestId, taskIds: ['task'] } });
  const answered = await outcome();
  fs.rmSync(path.join(f.root, f.receipt(answer)));

  // Act: the next recorded report makes the runtime judge the run again.
  await record(await docs());
  const missing = await outcome();

  // Assert
  assert.deepEqual([failed.outcome, answered.outcome], ['discharged', 'discharged']);
  assert.deepEqual({ outcome: missing.outcome, subjects: missing.causes.map(cause => cause.subject) }, { outcome: 'held', subjects: [answer.receipt.requestId] });
});

test('a finding that an applicability answer raised holds the gate until it is recorded, although the changed file got its content back', async t => {
  // Arrange: the reviewer asks for a new assessment and raises a finding, and the controller is interrupted before it records the answer.
  const f = await reviewing(t);
  writeNestedDoc(f, 'Reviewed');
  await f.check();
  const lead = await imported(f, await f.dispatch(FRESH));
  writeNestedDoc(f, 'Changed by someone else');
  const answer = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId, relevance: { requestId: lead.receipt.requestId, taskIds: ['task'] } },
    { findings: [located('boundary')], applicability: [{ id: 'task', outcome: 'reassess', evidence: 'The change needs an assessment' }] });
  writeNestedDoc(f, 'Reviewed');
  await f.check();

  // Act
  const unrecorded = { gate: gate(f), next: f.brief().review.next, way: reviewWays(f)[0] };
  await imported(f, answer);

  // Assert
  assert.deepEqual(unrecorded, { gate: false, next: 'record-report', way: { operation: 'review', fields: { taskId: 'task', receipt: f.receipt(answer) } } });
  assert.deepEqual(f.task().findings.map(item => item.localId), ['boundary']);
  assert.equal(gate(f), false);
});

test('the gate of an open task waits for a saved report that misses a file, and the user can close the stopped run when the file is lost', async t => {
  // Arrange: a file of a report with a finding disappears, and a later clean assessment is recorded.
  const f = await reviewing(t);
  const first = await f.dispatch(FRESH, { findings: [located('boundary')] });
  const file = path.join(f.root, first.receipt.eventFile);
  fs.renameSync(file, `${file}.removed`);
  await imported(f, await f.dispatch(FRESH));
  const read = () => ({ gate: gate(f), next: f.brief().review.next, reports: (f.brief().review.unrecordedReports ?? []).map(({ requestId, unread }) => ({ requestId, unread })) });

  // Act
  const absent = read();
  const [advice] = reviewWays(f);
  fs.renameSync(`${file}.removed`, file);
  const restored = read();
  fs.rmSync(file);
  await f.act({ action: 'stop', kind: 'user-stop', reason: 'The file of the first report is lost' });
  const registry = path.join(f.root, 'registry');
  new Registry(registry, { create: true }).close();
  const manifest = closeManifest(f.root, { members: [{ store: 'delivery', id: f.store.read().id }] }, { store: registry, host: 'claude', session: 'closing-session' }, { ownerAlive: () => false });

  // Assert
  assert.deepEqual(absent, { gate: false, next: 'record-report', reports: [{ requestId: first.receipt.requestId, unread: true }] });
  assert.match(advice.step, new RegExp(`${first.receipt.requestId}.*close`));
  assert.deepEqual(restored, { gate: false, next: 'record-report', reports: [{ requestId: first.receipt.requestId, unread: undefined }] });
  assert.deepEqual(manifest.ineligible, []);
});

for (const release of ['this', 'an earlier']) test(`a dialogue turn of ${release} release whose file is missing holds nothing back`, async t => {
  // Arrange
  const f = await reviewing(t);
  const lead = await imported(f, await f.dispatch(FRESH, { findings: [located('boundary')] }));
  const turn = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId, dialogue: { findingIds: [f.task().findings[0].id], message: 'Does the boundary fail for zero?' } }, { dimensions: [] });
  if (release === 'an earlier') asEarlierRelease(f, () => {});
  fs.rmSync(path.join(f.root, turn.receipt.eventFile));

  // Act
  const { next, unrecordedReports } = f.brief().review;

  // Assert
  assert.deepEqual({ next, unrecordedReports }, { next: 'validate-and-dispose', unrecordedReports: undefined });
});

test('findings wait for a running reviewer that was resumed only to answer for changed inputs', async t => {
  // Arrange: the subject of a finding changed before its validation, so its reviewer answers for the change and still runs.
  const f = await reviewing(t);
  const lead = await imported(f, await f.dispatch(FRESH, { findings: [located('boundary')] }));
  changeSubject(f, 'changed\r\n');
  const answer = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });
  const settled = f.brief().review.awaitingPass;
  f.store.update(actor, f.store.read().revision, 'fixture-still-running', state => { state.workers.find(worker => worker.id === answer.receipt.requestId).status = 'running'; });

  // Act
  const { awaitingPass } = f.brief().review;

  // Assert
  assert.deepEqual({ purpose: answer.receipt.continues.purpose, settled, awaitingPass }, { purpose: undefined, settled: undefined, awaitingPass: [f.task().findings[0].id] });
});

for (const changed of [false, true]) test(`on a bound run, a fresh report with a finding ${changed ? 'on earlier files leaves a new fresh reviewer due' : 'on the current files is not made again'} while the repair check runs`, async t => {
  // Arrange
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  const running = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });
  await f.dispatch(FRESH, { findings: [finding('remaining')] });
  if (changed) writeNestedDoc(f, 'Changed by someone else');
  runningOnBoundRun(f, running);

  // Act
  const [condition] = obligationBrief(f.store.read()).conditions;

  // Assert
  assert.equal(condition.code, 'resource-operation-busy');
  assert.deepEqual(dispatches(condition.ways), changed ? [{ resume: undefined, replaces: undefined }] : []);
});

for (const [before, after] of [['tool', 'tool/index.js'], ['tool/index.js', 'tool']]) test(`both reviewers of a pass start after a repair replaces ${before} with ${after}`, async t => {
  // Arrange
  const f = await reviewing(t);
  const write = file => {
    fs.mkdirSync(path.dirname(path.join(f.root, file)), { recursive: true });
    fs.writeFileSync(path.join(f.root, file), 'A launcher\n');
  };
  write(before);
  const lead = await imported(f, await f.dispatch(FRESH, { findings: [{ ...finding('launcher'), surfaces: [{ path: before, location: 'The launcher', evidence: 'The launcher is wrong' }] }] }));
  const [claim] = await settle(f, 'implement');
  fs.rmSync(path.join(f.root, 'tool'), { recursive: true });
  write(after);
  await f.act({ action: 'repair', findingIds: [claim.id] });

  // Act
  const reports = [await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }), await f.dispatch(FRESH)];

  // Assert
  for (const { receipt } of reports) assert.ok(receipt.contextSnapshot.files.some(file => file.path === after && file.sha256 !== null));
});

// The contents that the cache of review inputs holds.
function cachedContents(f) {
  const cache = new (require('node:sqlite').DatabaseSync)(path.join(f.root, require('../internal/runtime/review-inputs').CACHE_PATH), { readOnly: true });
  try {
    return cache.prepare('SELECT body FROM inputs').all().flatMap(({ body }) => JSON.parse(body)).map(({ content }) => Buffer.from(content ?? '', 'base64').toString('utf8'));
  } finally {
    cache.close();
  }
}

for (const [examiner, request] of [['the fresh reviewer', () => FRESH], ['the resumed reviewer', lead => ({ kind: 'code', resume: lead.receipt.requestId })]]) test(`${examiner} never starts on an ignored file whose content changes after the dispatch was admitted`, async t => {
  // Arrange: the repair left the ignored file as its reviewer received it, so the dispatch may carry it without naming it.
  const { f, write, lead } = await ignoredFileRepaired(t);
  write('An ignored input\n');
  const registered = f.store.read().workers.length;
  let started = 0;
  const information = pid => {
    write('A live credential\n');
    return { found: true, pid, created: `fixture-helper-${pid}`, name: 'node.exe' };
  };

  // Act
  const refused = await refusal(f.act({ action: 'dispatch', review: { ...f.base, ...request(lead) } }, { information, runAgent: () => { started += 1; throw new Error('No host may start'); } }));

  // Assert: the registered worker shows that the dispatch was admitted before the content changed.
  const workers = f.store.read().workers.slice(registered).map(worker => worker.status);
  assert.deepEqual({ code: refused?.code, started, workers }, { code: 'unconfirmed-review-input', started: 0, workers: ['failed'] });
  assert.match(refused.message, /ignored\.txt/);
  assert.ok(cachedContents(f).length > 0 && !cachedContents(f).includes('A live credential\n'));
});

// The review of a run with a documentation gate waits for its probe, whose evidence is recorded. Its reviewer received an ignored root
// Markdown file by selection, and a code review does not count a change to such a file.
async function probedWithIgnoredReport(t) {
  const f = await reviewing(t);
  f.store.update(actor, f.store.read().revision, 'fixture-docs-gate', state => { state.docsGate = true; });
  const write = content => fs.writeFileSync(path.join(f.root, 'report.md'), content);
  fs.writeFileSync(path.join(f.root, '.git/info/exclude'), 'report.md\n');
  write('A report with test values\n');
  const asking = await imported(f, await f.dispatch({ ...FRESH, artifactPaths: ['report.md'] }, { status: 'incomplete', probes: [PROBE] }));
  await f.act({ action: 'probe', receipt: f.receipt(asking), probeId: PROBE.id });
  return { f, write, resume: { kind: 'code', resume: asking.receipt.requestId }, holds: ({ receipt }) => receipt.contextSnapshot.files.some(file => file.path === 'report.md') };
}

for (const [answer, fields, received] of [['names', { artifactPaths: ['report.md'] }, true], ['excludes', { excludedPaths: ['report.md'] }, false]]) test(`a probe resume that ${answer} a changed ignored file finishes the assessment ${received ? 'with' : 'without'} it, and one that is silent is refused`, async t => {
  // Arrange
  const { f, write, resume, holds } = await probedWithIgnoredReport(t);
  write('A live credential\n');

  // Act
  const silent = await refusal(f.dispatch(resume));
  const finished = await f.dispatch({ ...resume, ...fields });

  // Assert
  assert.deepEqual({ silent: silent?.code, holds: holds(finished), purpose: finished.receipt.continues.purpose }, { silent: 'unconfirmed-review-input', holds: received, purpose: 'assessment' });
});

test('a probe resume keeps an unchanged ignored file without naming it, and never starts when the file changes after its admission', async t => {
  // Arrange
  const { f, write, resume, holds } = await probedWithIgnoredReport(t);
  let started = 0;
  const information = pid => {
    write('A live credential\n');
    return { found: true, pid, created: `fixture-helper-${pid}`, name: 'node.exe' };
  };

  // Act
  const late = await refusal(f.act({ action: 'dispatch', review: { ...f.base, ...resume } }, { information, runAgent: () => { started += 1; throw new Error('No host may start'); } }));
  const cached = cachedContents(f);
  write('A report with test values\n');
  const finished = await f.dispatch(resume);

  // Assert
  assert.deepEqual({ late: late?.code, started, holds: holds(finished), purpose: finished.receipt.continues.purpose }, { late: 'unconfirmed-review-input', started: 0, holds: true, purpose: 'assessment' });
  assert.deepEqual(['A report with test values\n', 'A live credential\n'].map(content => cached.includes(content)), [true, false]);
});

test('an applicability call shares the new content of an ignored file only when the request names it', async t => {
  // Arrange: the original reviewer received the ignored file by selection, and its content changed since.
  const f = await reviewing(t);
  const file = 'ignored.txt';
  fs.writeFileSync(path.join(f.root, '.git/info/exclude'), `${file}\n`);
  fs.writeFileSync(path.join(f.root, file), 'An ignored input\n');
  const original = await imported(f, await f.dispatch({ ...FRESH, artifactPaths: [file] }));
  const call = { kind: 'code', resume: original.receipt.requestId, relevance: { requestId: original.receipt.requestId, taskIds: ['task'] } };
  fs.writeFileSync(path.join(f.root, file), 'A live credential\n');

  // Act
  const silent = await refusal(f.dispatch(call));
  const excluding = await refusal(f.dispatch({ ...call, excludedPaths: [file] }));
  const { receipt } = await f.dispatch({ ...call, artifactPaths: [file] });

  // Assert
  assert.deepEqual([silent?.code, excluding?.code], ['unconfirmed-review-input', 'conflicting-review-paths']);
  assert.match(excluding.message, /fresh assessment/);
  assert.ok(receipt.contextSnapshot.files.some(entry => entry.path === file));
});

test('the fresh dispatch that status offers starts after a repair replaces a selected ignored file with a directory', async t => {
  // Arrange
  const f = await reviewing(t);
  fs.writeFileSync(path.join(f.root, '.git/info/exclude'), 'tool\n!tool/\n');
  fs.writeFileSync(path.join(f.root, 'tool'), 'A launcher\n');
  const surfaces = [{ path: 'tool', location: 'The launcher', evidence: 'The launcher is wrong' }];
  const lead = await imported(f, await f.dispatch({ ...FRESH, artifactPaths: ['tool'] }, { findings: [{ ...finding('launcher'), surfaces }] }));
  const [claim] = await settle(f, 'implement');
  fs.rmSync(path.join(f.root, 'tool'));
  writeNestedDoc(f, 'Reviewed');
  fs.renameSync(path.join(f.root, 'guide'), path.join(f.root, 'tool'));
  await f.act({ action: 'repair', findingIds: [claim.id] });
  await f.check();
  await imported(f, await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }));

  // Act
  const offered = reviewWays(f).find(way => way.operation === 'dispatch' && !way.fields.review.resume);
  const { receipt } = await f.dispatch({ ...FRESH, ...offered.fields.review });

  // Assert
  assert.deepEqual(lead.receipt.contextSnapshot.includedOnlyPaths, ['tool']);
  assert.ok(receipt.contextSnapshot.files.some(file => file.path === 'tool/README.md' && file.sha256 !== null));
});

test('status offers the fresh reviewer beside a running repair check and a running dialogue turn of another reviewer', async t => {
  // Arrange: the second fresh reviewer raised a finding that was repaired, and the first reviewer discusses its own settled finding.
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  const [settled] = f.task().findings;
  const checked = await imported(f, await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }));
  const second = await imported(f, await f.dispatch(FRESH, { findings: [finding('second')] }));
  await settle(f, 'implement');
  await f.act({ action: 'repair', findingIds: [f.task().findings.find(item => item.id !== settled.id).id] });
  await f.check();
  const discussing = await f.dispatch({ kind: 'code', resume: checked.receipt.requestId, dialogue: { findingIds: [settled.id], message: 'Does the boundary fail for zero?' } }, { dimensions: [] });
  const checking = await f.dispatch({ kind: 'code', resume: second.receipt.requestId });
  for (const running of [discussing, checking]) runningOnBoundRun(f, running);

  // Act
  const [condition] = obligationBrief(f.store.read()).conditions;

  // Assert
  assert.equal(condition.code, 'resource-operation-busy');
  assert.deepEqual(dispatches(condition.ways), [{ resume: undefined, replaces: undefined }]);
});

test('status offers a new fresh reviewer beside the running repair check although a recorded check is outdated', async t => {
  // Arrange: someone changes a file that the recorded fresh assessment and the recorded check both examined.
  const f = await reviewing(t);
  const { lead } = await raiseAndRepair(f);
  const running = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });
  await imported(f, await f.dispatch(FRESH));
  changeSubject(f, 'changed by someone else\r\n');
  runningOnBoundRun(f, running);

  // Act
  const [condition] = obligationBrief(f.store.read()).conditions;

  // Assert
  assert.equal(condition.code, 'resource-operation-busy');
  assert.deepEqual(dispatches(condition.ways), [{ resume: undefined, replaces: undefined }]);
});

for (const closed of [true, false]) test(`a reply that its reviewer gave before the repair, saying that the finding ${closed ? 'no longer holds' : 'still holds'}, is no repair check`, async t => {
  // Arrange: the reviewer judged a change by someone else. Before the reply is recorded the change is undone, and the repair makes it again.
  const f = await reviewing(t);
  const lead = await imported(f, await f.dispatch(FRESH, { findings: [located('boundary')] }));
  const [raised] = f.task().findings;
  const original = fs.readFileSync(path.join(f.root, 'subject.txt'), 'utf8');
  changeSubject(f, 'the other version\r\n');
  const reply = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, { closures: [{ id: raised.id, closed, evidence: 'Judged on the changed file' }] });
  changeSubject(f, original);
  await settle(f, 'implement');
  changeSubject(f, 'the other version\r\n');
  await f.act({ action: 'repair', findingIds: [raised.id] });
  await f.check();

  // Act
  const ways = reviewWays(f);
  await imported(f, reply);
  await imported(f, await f.dispatch(FRESH));
  const unanswered = { gate: gate(f), owed: f.task().findings.some(item => item.pendingClosure) };
  await imported(f, await f.dispatch({ kind: 'code', resume: reply.receipt.requestId }));

  // Assert
  assert.deepEqual(ways.filter(way => way.operation === 'review'), []);
  assert.equal(dispatches(ways)[0].resume, reply.receipt.requestId);
  assert.deepEqual(unanswered, { gate: false, owed: true });
  assert.equal(gate(f), true);
});

test('status offers the fresh code reviewer beside the running repair check while a docs finding awaits its repair', async t => {
  // Arrange
  const f = await reviewing(t);
  const lead = await imported(f, await f.dispatch(FRESH, { findings: [finding('boundary')] }));
  await imported(f, await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs, findings: [finding('readme')] }));
  const claims = await settle(f, 'implement');
  changeSubject(f, 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: [claims.find(item => item.localId === 'boundary').id] });
  await f.check();
  runningOnBoundRun(f, await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }));

  // Act
  const [condition] = obligationBrief(f.store.read()).conditions;

  // Assert
  assert.equal(condition.code, 'resource-operation-busy');
  assert.deepEqual(condition.ways.filter(way => way.operation === 'dispatch').map(({ fields: { review } }) => [review.kind, review.resume]), [['code', undefined]]);
});

test('status offers a saved repair check for recording although its reviewer has since answered a dialogue turn', async t => {
  // Arrange
  const f = await reviewing(t);
  const lead = await imported(f, await f.dispatch(FRESH, { findings: [finding('boundary'), finding('adjacent')] }));
  const claims = await settle(f, 'implement');
  const [repaired, open] = ['boundary', 'adjacent'].map(id => claims.find(item => item.localId === id).id);
  changeSubject(f, 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: [repaired] });
  await f.check();
  const check = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });
  await f.dispatch({ kind: 'code', resume: check.receipt.requestId, dialogue: { findingIds: [open], message: 'Does the boundary fail for zero?' } }, { dimensions: [] });

  // Act
  const [first] = reviewWays(f);

  // Assert
  assert.deepEqual([first.operation, first.fields.receipt], ['review', f.receipt(check)]);
  await imported(f, check);
  assert.equal(f.task().findings.some(item => item.pendingClosure), false);
});

test('a finished run offers a repair check that is still owed while the fresh closing reviewer runs', async t => {
  // Arrange: two closing reviewers owe a repair check, and the first one saved a finding that nobody recorded.
  const { f, docs, record, repairClosing } = await finished(t);
  const first = await record(await docs({}, { status: 'incomplete', findings: [finding('early')] }));
  const second = await record(await docs({}, { findings: [finding('late')] }));
  await repairClosing('# Project\r\n\r\nA corrected entry.\r\n');
  await docs({ resume: first.receipt.requestId, candidates: undefined }, { findings: [finding('wording')] });
  const running = await docs();
  f.store.update(actor, f.store.read().revision, 'fixture-still-running', state => { Object.assign(state.workers.find(worker => worker.id === running.receipt.requestId), { status: 'running', phase: 'launched' }); });

  // Act
  const condition = (await f.act({ action: 'status' })).conditions.find(entry => entry.holds === 'the next handover');

  // Assert
  assert.deepEqual(dispatches(condition.ways), [{ resume: second.receipt.requestId, replaces: undefined }]);
  assert.equal(condition.ways[0].operation, 'dispatch');
});

for (const [replacing, relevance] of [[['triage'], false], [['retrospective', 'triage'], false], [['triage'], true]]) test(`a closing finding that nobody recorded still holds the run after a new ${replacing.join(' and ')}, ${relevance ? 'raised in an applicability answer' : 'raised in an assessment'}`, async t => {
  // Arrange: the controller is interrupted before it records the closing report, and the steps it repeats replace the closing record.
  const { f, docs, record, closing, editReadme } = await finished(t, { complete: false });
  const asked = relevance ? await record(await docs()) : null;
  if (relevance) editReadme('# Project\r\n\r\nA changed entry.\r\n');
  const reported = relevance
    ? await docs({ candidates: undefined, resume: asked.receipt.requestId, relevance: { requestId: asked.receipt.requestId, taskIds: ['task'] } }, { findings: [finding('entry')], applicability: [{ id: 'task', outcome: 'reassess', evidence: 'The change needs an assessment' }] })
    : await docs({}, { findings: [finding('entry')] });
  for (const action of replacing) await f.act({ action, evidence: 'Recorded again' });
  await record(await docs());
  const route = () => obligationBrief(f.store.read()).closing.docsReview.review;

  // Act
  const unrecorded = { next: route().next, refused: (await refusal(f.act({ action: 'complete' })))?.code };
  await record(reported);
  const recorded = { next: route().next, refused: (await refusal(f.act({ action: 'complete' })))?.code };

  // Assert
  assert.deepEqual(unrecorded, { next: 'record-report', refused: 'closing-review-unresolved' });
  assert.equal(recorded.next, 'validate-and-dispose');
  assert.ok(recorded.refused);
  assert.deepEqual(closing().findings.map(item => item.localId), ['entry']);
  assert.equal(closing().reviews.some(review => review.requestId === reported.receipt.requestId), false);
  assert.equal((await refusal(record(reported))).code, 'closing-origin-changed');
});

for (const [report, agent] of [['a finding', { findings: [finding('wording')] }], ['a request for a probe', { status: 'incomplete', probes: [PROBE] }]]) test(`a report of a replaced closing record with ${report} leaves the fresh closing reviewer due while an owed repair check runs`, async t => {
  // Arrange: a fresh closing report was saved but not recorded before the new triage.
  const { f, docs, record, repairClosing } = await finished(t, { complete: false });
  const lead = await record(await docs({}, { findings: [finding('entry')] }));
  await repairClosing('# Project\r\n\r\nA corrected entry.\r\n');
  await docs({}, agent);
  await f.act({ action: 'triage', evidence: 'Recorded again' });
  runningOnBoundRun(f, await docs({ resume: lead.receipt.requestId, candidates: undefined }));

  // Act
  const [condition] = obligationBrief(f.store.read()).conditions;

  // Assert
  assert.equal(condition.code, 'resource-operation-busy');
  assert.deepEqual(dispatches(condition.ways), [{ resume: undefined, replaces: undefined }]);
});

// A standalone revision with its check passing and, unless told otherwise, the assessment of its own kind recorded.
async function standalone(t, kind, { assessed = true } = {}) {
  let store;
  // Registered before the fixture's own cleanup, which cannot remove the project while the store is open.
  t.after(() => store?.close());
  const f = fixture(t);
  await f.act({ action: 'stop', kind: 'user-stop', reason: 'The fixture needs a standalone revision' });
  const context = await executeWithFixtureController(f.root, { action: 'open-review', reviewContextId: randomUUID(), controller: actor, authority: 'User asked for a revision', objective: 'Revise', kind, agreement: { source: 'User', outcome: 'Revised' } });
  store = new ReviewStore(f.root, { contextId: context.id });
  const act = (request, overrides) => f.act({ reviewContextId: context.id, taskId: '#review', ...request, revision: store.read().revision }, overrides);
  const dispatch = (review, agent = {}) => act({ action: 'dispatch', review: { ...f.base, candidates: [LEAD], ...review } }, { runAgent: options => fakeAgent(options, { dimensions: DIMENSIONS[review.kind], ...agent }) });
  await act({ action: 'check', check: { name: 'Fixture check', executable: process.execPath, args: ['--version'], paths: ['subject.txt'] } });
  if (assessed) await act({ action: 'review', receipt: f.receipt(await dispatch({ kind })) });

  return { f, act, dispatch, store };
}

for (const [kind, other] of [['code', 'docs'], ['docs', 'code']]) {
  test(`a standalone ${kind} revision neither advances nor completes while a ${other} finding is not recorded`, async t => {
    // Arrange: the revision has started its first ${other} review, and the controller is interrupted before it records the report.
    const { f, act, dispatch, store } = await standalone(t, kind);
    const reported = await dispatch({ kind: other }, { findings: [finding('entry')] });
    const code = other === 'docs' ? 'docs-review-required' : 'review-required';

    // Act
    const advance = await refusal(act({ action: 'advance', evidence: 'Revised' }));
    store.update(actor, store.read().revision, 'fixture-inherited-completion', state => Object.assign(state.tasks[0], { status: 'complete', stage: 'complete' }));
    const complete = await refusal(act({ action: 'complete' }));

    // Assert
    assert.deepEqual([advance?.code, complete?.code], [code, code]);
    await act({ action: 'review', receipt: f.receipt(reported) });
    assert.deepEqual(store.read().tasks[0].findings.map(item => item.localId), ['entry']);
  });
}

const offersExemption = state => obligationBrief(state).conditions.flatMap(({ ways }) => ways).some(way => way.operation === 'advance' && Object.hasOwn(way.fields, 'docsExemption'));

test('a standalone documentation exemption does not cover a documentation assessment that is unfinished', async t => {
  // Arrange
  const { act, dispatch, store } = await standalone(t, 'docs', { assessed: false });
  await act({ action: 'advance', evidence: 'Implemented' }).catch(() => null);
  const before = offersExemption(store.read());
  await dispatch({ kind: 'docs' }, { status: 'incomplete', probes: [PROBE] });

  // Act
  const refused = await refusal(act({ action: 'advance', evidence: 'Revised', docsExemption: 'Only the version string changed' }));

  // Assert
  assert.deepEqual({ before, after: offersExemption(store.read()), refused: refused?.code }, { before: true, after: false, refused: 'docs-review-required' });
});

for (const recorded of [false, true]) {
  test(`a documentation exemption does not cover an unfinished documentation assessment that is ${recorded ? 'recorded after a file changed' : 'not recorded'}`, async t => {
    // Arrange
    const f = await reviewing(t);
    await imported(f, await f.dispatch(FRESH));
    await f.act({ action: 'advance' });
    const before = offersExemption(f.store.read());
    const asking = await f.dispatch({ kind: 'docs', candidates: [LEAD] }, { dimensions: DIMENSIONS.docs, status: 'incomplete', probes: [PROBE] });
    if (recorded) {
      fs.writeFileSync(path.join(f.root, 'README.md'), '# Project, reworded\r\n');
      await imported(f, asking);
    }

    // Act
    const refused = await refusal(f.act({ action: 'advance', evidence: 'Documented', docsExemption: 'Only the version string changed' }));

    // Assert
    assert.deepEqual({ before, after: offersExemption(f.store.read()), refused: refused?.code }, { before: true, after: false, refused: 'docs-review-required' });
  });
}

for (const [kind, absent] of [['code', false], ['code', true], ['spec', true]]) {
  test(`resumes that finish a ${kind} assessment keep out the file that the assessment excluded${absent ? ', also when that file was absent during the first one' : ''}`, async t => {
    // Arrange
    const f = kind === 'code' ? await reviewing(t) : fixture(t, [{ id: 'task', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Assess requirements', spec: 'README.md' } }]);
    const dispatch = (review, agent = {}) => f.dispatch({ kind, ...review }, { dimensions: DIMENSIONS[kind], ...agent });
    const notes = path.join(f.root, 'notes.txt');
    fs.writeFileSync(notes, 'Personal notes');
    const asking = await dispatch({ candidates: [LEAD], excludedPaths: ['notes.txt'] }, { status: 'incomplete', probes: [PROBE] });
    await f.act({ action: 'probe', receipt: f.receipt(asking), probeId: PROBE.id });
    if (absent) fs.unlinkSync(notes);
    const offered = obligationBrief(f.store.read()).conditions.flatMap(({ ways }) => ways).find(way => way.operation === 'dispatch').fields.review;

    // Act
    const first = await dispatch(offered, { status: 'incomplete', probes: [PROBE] });
    fs.writeFileSync(notes, 'Personal notes');
    const second = await dispatch({ resume: first.receipt.requestId });

    // Assert
    assert.equal(offered.resume, asking.receipt.requestId);
    for (const { receipt } of [first, second]) {
      assert.equal(receipt.continues.purpose, 'assessment');
      assert.equal(receipt.contextSnapshot.files.some(file => file.path === 'notes.txt'), false);
      assert.deepEqual(receipt.contextSnapshot.excludedPaths, ['notes.txt']);
    }
  });
}

test('a documentation exemption does not cover a documentation report that nobody recorded', async t => {
  // Arrange: a docs reviewer reports a finding on a task that waits for its documentation stage to end.
  const f = await reviewing(t);
  await imported(f, await f.dispatch(FRESH));
  await f.act({ action: 'advance' });
  const reported = await f.dispatch({ kind: 'docs', candidates: [LEAD] }, { dimensions: DIMENSIONS.docs, findings: [finding('entry')] });
  const exempt = () => f.act({ action: 'advance', evidence: 'Documented', docsExemption: 'Only the version string changed' });

  // Act
  const refused = await refusal(exempt());

  // Assert
  assert.equal(refused?.code, 'docs-review-required');
  await imported(f, reported);
  assert.deepEqual(f.task().findings.map(item => item.localId), ['entry']);
});

for (const recorded of [false, true]) {
  test(`a resume that finishes a spec assessment keeps its deciding inputs, with the unfinished report ${recorded ? 'recorded' : 'not recorded'}`, async t => {
    // Arrange
    const f = fixture(t, [{ id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Assess requirements', spec: 'spec.md' } }]);
    const inputs = ['deciding.md', 'spec.md'];
    for (const file of inputs) fs.writeFileSync(path.join(f.root, file), '# Requirements');
    await f.act({ action: 'start-task', taskId: 'spec' });
    await f.act({ action: 'advance', taskId: 'spec' });
    const asking = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: inputs }, { dimensions: DIMENSIONS.spec, status: 'incomplete', probes: [PROBE] }, 'spec');
    if (recorded) await f.act({ action: 'review', taskId: 'spec', receipt: f.receipt(asking) });
    await f.act({ action: 'probe', taskId: 'spec', receipt: f.receipt(asking), probeId: PROBE.id });
    const offered = obligationBrief(f.store.read()).conditions.flatMap(({ ways }) => ways).find(way => way.operation === 'dispatch').fields.review;

    // Act
    const resumed = await f.dispatch({ kind: 'spec', resume: asking.receipt.requestId }, { dimensions: DIMENSIONS.spec }, 'spec');

    // Assert
    assert.deepEqual({ resume: offered.resume, artifactPaths: offered.artifactPaths }, { resume: asking.receipt.requestId, artifactPaths: inputs });
    assert.equal(resumed.receipt.continues.purpose, 'assessment');
    assert.deepEqual(resumed.receipt.snapshot.files.map(file => file.path).sort(), inputs);
  });
}

for (const [status, failed, late] of [['incomplete', false, false], ['incomplete', false, true], ['complete', true, false], ['complete', true, true], ['incomplete', true, true]]) {
  test(`a new triage does not release a closing finding of ${status === 'complete' ? 'a complete' : 'an unfinished'} report${failed ? ' that a failed fresh dispatch followed' : ''}${late ? ', recorded after the triage' : ''}`, async t => {
    // Arrange
    const { f, docs, record, closing, editReadme, repairClosing } = await finished(t, { complete: false });
    const raising = await docs({}, { findings: [finding('entry')], status });
    if (!late) await record(raising);
    if (failed) await refusal(f.act({ action: 'dispatch', taskId: '#closing', review: { ...f.base, kind: 'docs', candidates: [LEAD] } }, failingHost));
    await f.act({ action: 'triage', evidence: 'Recorded again' });
    if (late) await record(raising);
    await f.act({ action: 'triage', evidence: 'Recorded once more' });
    const progress = () => obligationBrief(f.store.read()).closing.docsReview.review;

    // Act
    const { next, freshDue } = progress();
    const offered = obligationBrief(f.store.read()).conditions.flatMap(({ ways }) => ways).filter(way => way.operation === 'dispatch' && way.fields.taskId === '#closing').map(way => [way.fields.review.kind, way.fields.review.resume, way.fields.review.replaces]);
    const early = await refusal(repairClosing('# Project\r\n\r\nA corrected entry.\r\n'));
    await record(await docs());
    const released = progress().next;
    editReadme('# Project\r\n\r\nA corrected and reworded entry.\r\n');
    const afterwards = await refusal(f.act({ action: 'repair', taskId: '#closing', findingIds: closing().findings.map(item => item.id) }));

    // Assert
    assert.deepEqual({ next, freshDue, early: early?.code, released, afterwards: afterwards?.code }, { next: 'fresh-assessment', freshDue: ['docs'], early: 'review-pass-open', released: 'repair', afterwards: undefined });
    assert.ok(offered.length > 0 && offered.every(way => way[0] === 'docs' && !way[1] && !way[2]), JSON.stringify(offered));
    assert.deepEqual(closing().findings.map(item => [item.localId, item.repaired]), [['entry', true]]);
  });
}

test('a clean closing report that the runtime refuses does not release a repair', async t => {
  // Arrange: a finding of the closing review is due for repair, and a source file differs while the next closing reviewer reads it.
  const { f, docs, record, closing, editReadme } = await finished(t);
  await record(await docs({}, { findings: [finding('entry')] }));
  const [open] = closing().findings;
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [open] }, { findings: [verdict(open.id)] }, '#closing');
  await f.act({ action: 'validate', taskId: '#closing', receipt: f.receipt(skeptic), findingId: open.id });
  await f.act({ action: 'dispose', taskId: '#closing', findingId: open.id, disposition: 'implement', reason: 'Decided', obligation: { classification: 'required', basis: 'Accurate tracking' } });
  const reviewed = fs.readFileSync(path.join(f.root, 'subject.txt'), 'utf8');
  changeSubject(f, 'changed\r\n');
  const outside = await docs();
  changeSubject(f, reviewed);
  const progress = () => obligationBrief(f.store.read()).closing.docsReview.review.next;
  const repair = () => refusal(f.act({ action: 'repair', taskId: '#closing', findingIds: [open.id] }));

  // Act
  const unrecorded = await refusal(record(outside));
  const next = progress();
  const early = await repair();
  await record(await docs());
  const released = progress();
  editReadme('# Project\r\n\r\nA corrected entry.\r\n');
  const afterwards = await repair();

  // Assert
  assert.deepEqual({ unrecorded: unrecorded?.code, next, early: early?.code, released, afterwards: afterwards?.code },
    { unrecorded: 'closing-scope', next: 'fresh-assessment', early: 'review-pass-open', released: 'repair', afterwards: undefined });
});

test('a complete fresh assessment on a later closing record releases a finding that an earlier unfinished one raised', async t => {
  // Arrange: the unfinished report is recorded only after two new triages, with a complete assessment between them.
  const { f, docs, record, closing } = await finished(t, { complete: false });
  const raising = await docs({}, { findings: [finding('entry')], status: 'incomplete' });
  await f.act({ action: 'triage', evidence: 'Recorded again' });
  await record(await docs());
  await f.act({ action: 'triage', evidence: 'Recorded once more' });

  // Act
  await record(raising);

  // Assert
  assert.deepEqual(closing().findings.map(item => item.localId), ['entry']);
  assert.equal(obligationBrief(f.store.read()).closing.docsReview.review.next, 'validate-and-dispose');
});

test('a closing reviewer that gave its repair check owes none for a repair after a new triage', async t => {
  // Arrange: one of two findings is repaired, checked by its reviewer and seen by a fresh one before the new triage.
  const { f, docs, record, closing, editReadme, repairClosing } = await finished(t, { complete: false });
  const lead = await record(await docs({}, { findings: [finding('entry'), finding('wording')] }));
  await repairClosing('# Project\r\n\r\nA corrected entry.\r\n', ['entry']);
  await record(await docs({ resume: lead.receipt.requestId, candidates: undefined }));
  await record(await docs());
  await f.act({ action: 'triage', evidence: 'Recorded again' });
  const [carried] = closing().findings;
  editReadme('# Project\r\n\r\nA corrected and reworded entry.\r\n');

  // Act
  await f.act({ action: 'repair', taskId: '#closing', findingIds: [carried.id] });

  // Assert
  assert.equal(carried.localId, 'wording');
  assert.deepEqual(closing().findings.map(item => [item.localId, item.repaired, item.pendingClosure]), [['wording', true, undefined]]);
});

test('a saved repair check of a replaced closing record still answers the repair', async t => {
  // Arrange: the controller is interrupted before it records the check, and the new triage hands the owed answer on.
  const { f, docs, record, closing, repairClosing } = await finished(t, { complete: false });
  const lead = await record(await docs({}, { findings: [finding('entry')] }));
  await repairClosing('# Project\r\n\r\nA corrected entry.\r\n');
  const check = await docs({ resume: lead.receipt.requestId, candidates: undefined });
  await f.act({ action: 'triage', evidence: 'Recorded again' });
  const owed = closing().findings.map(item => Boolean(item.pendingClosure));
  const offered = obligationBrief(f.store.read()).conditions.flatMap(({ ways }) => ways).filter(way => way.operation === 'review').map(way => way.fields.receipt);

  // Act
  await record(check);

  // Assert: the answer settles the repair, and the assessment that the new record needs is still due.
  assert.deepEqual(owed, [true]);
  assert.deepEqual([...new Set(offered)], [f.receipt(check)]);
  assert.deepEqual(closing().findings.map(item => [item.localId, item.pendingClosure]), [['entry', undefined]]);
  assert.deepEqual(closing().reviews, []);
  assert.deepEqual(obligationBrief(f.store.read()).closing.docsReview.review.freshDue, ['docs']);
});

test('a closing finding that was settled does not return after a new triage', async t => {
  // Arrange
  const { f, docs, record, closing } = await finished(t, { complete: false });
  await record(await docs({}, { findings: [finding('entry')] }));
  const [raised] = closing().findings;
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [raised] }, { findings: [verdict(raised.id)] }, '#closing');
  await f.act({ action: 'validate', taskId: '#closing', receipt: f.receipt(skeptic), findingId: raised.id });
  await f.act({ action: 'dispose', taskId: '#closing', findingId: raised.id, disposition: 'skip', reason: 'Decided', obligation: { classification: 'optional', basis: 'Accurate tracking' } });

  // Act
  await f.act({ action: 'triage', evidence: 'Recorded again' });
  await record(await docs());

  // Assert
  assert.deepEqual(closing().findings, []);
  assert.equal(obligationBrief(f.store.read()).closing.docsReview.review.next, null);
  assert.equal((await f.act({ action: 'complete' })).status, 'complete');
});

test('a finished run waits for a repair check of an earlier release whose file is missing', async t => {
  // Arrange: the resumed closing reviewer reported a new finding that nobody recorded. A second resume gave the check, and a fresh
  // reviewer assessed the closing record, while a file of the first report was missing.
  const { f, docs, record, outcome, repairClosing } = await finished(t);
  const lead = await record(await docs({}, { findings: [finding('entry')] }));
  await repairClosing('# Project\r\n\r\nA corrected entry.\r\n');
  const missed = await docs({ resume: lead.receipt.requestId, candidates: undefined }, { findings: [finding('wording')] });
  asEarlierRelease(f, () => {});
  const file = path.join(f.root, missed.receipt.eventFile);
  fs.renameSync(file, `${file}.removed`);
  await record(await docs({ resume: missed.receipt.requestId, candidates: undefined }));
  await record(await docs());

  // Act
  const absent = await outcome();
  fs.renameSync(`${file}.removed`, file);
  const restored = await outcome();

  // Assert
  assert.deepEqual([absent, restored].map(({ outcome: judged, causes }) => ({ judged, subjects: causes.map(cause => cause.subject) })), Array(2).fill({ judged: 'held', subjects: [missed.receipt.requestId] }));
});

test('a finished run whose outdated closing review was current again at the next handover stays discharged when files change later', async t => {
  // Arrange
  const { f, docs, record, editReadme, outcome } = await finished(t);
  const reviewed = '# Project\r\n\r\nA tracked entry.\r\n';
  const report = await docs();
  editReadme('# Project\r\n\r\nChanged by someone else.\r\n');
  await record(report);
  const held = (await outcome()).outcome;
  editReadme(reviewed);
  const saved = '.nightshift/runs/reports/report.md';
  fs.mkdirSync(path.dirname(path.join(f.root, saved)), { recursive: true });
  fs.writeFileSync(path.join(f.root, saved), '# Morning report\n');
  await f.act({ action: 'report', path: saved });
  await f.act({ action: 'report-delivered', authority: 'User acknowledged the report' });
  const first = f.store.read();
  f.store.create({ mechanism: fixtureContinuation(), objective: 'Deliver the next change', authority: 'User agreed the next scope', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: first.tasks.map(({ id, title, agreement }) => ({ id, title, agreement })) });

  // Act
  editReadme('# Project\r\n\r\nChanged by the next delivery.\r\n');
  const judged = judgeRecord(f.store.db, f.store.root, first.id).outcome.outcome;

  // Assert
  assert.notEqual(f.store.read().id, first.id);
  assert.deepEqual({ held, judged }, { held: 'held', judged: 'discharged' });
});

for (const last of ['repair check', 'fresh report']) test(`a finished run waits for a fresh closing assessment when a file changed before the ${last} of the pass was recorded last`, async t => {
  // Arrange
  const { f, docs, record, outcome, editReadme, repairClosing } = await finished(t);
  const lead = await record(await docs({}, { findings: [finding('entry')] }));
  const corrected = '# Project\r\n\r\nA corrected entry.\r\n';
  await repairClosing(corrected);
  const check = await docs({ resume: lead.receipt.requestId, candidates: undefined });
  const fresh = await docs();
  const read = async () => {
    const { outcome: judged, causes } = await outcome();
    return { judged, concerns: causes.map(cause => cause.concern) };
  };

  // Act
  editReadme('# Project\r\n\r\nChanged by someone else.\r\n');
  for (const result of last === 'repair check' ? [fresh, check] : [check, fresh]) await record(result);
  const changed = await read();
  const { ways } = (await f.act({ action: 'status' })).conditions.find(entry => entry.holds === 'the next handover');
  editReadme(corrected);
  const restored = await read();
  // A replayed handover judges the record, and so does a write that records no closing work.
  f.store.transaction(() => creationAssessment(f.store));
  f.store.update(actor, f.store.read().revision, 'fixture-other-write', () => {});
  editReadme('# Project\r\n\r\nChanged again.\r\n');
  const again = await read();
  await record(await docs());
  const assessed = await read();
  editReadme('# Project\r\n\r\nChanged after the pass had settled.\r\n');

  // Assert
  const held = { judged: 'held', concerns: ['review'] };
  const discharged = { judged: 'discharged', concerns: [] };
  assert.deepEqual({ changed, restored, again, assessed, later: await read() }, { changed: held, restored: discharged, again: held, assessed: discharged, later: discharged });
  assert.deepEqual(dispatches(ways), [{ resume: undefined, replaces: undefined }]);
});

test('a finished run gives a closing confirmation that an earlier release left owed, although its reviewer was resumed before', async t => {
  // Arrange: a complete delivery whose closing record owes a confirmation in the form release 4.0.1 saved.
  const { f, docs, record, outcome, closing, repairClosing } = await finished(t);
  const lead = await record(await docs({}, { findings: [finding('entry')] }));
  await repairClosing('# Project\r\n\r\nA corrected entry.\r\n');
  const resumed = await record(await docs({ resume: lead.receipt.requestId, candidates: undefined }, { findings: [finding('wording')] }));
  await record(await docs());
  const [raised] = await repairClosing('# Project\r\n\r\nA reworded entry.\r\n');
  asEarlierRelease(f, state => {
    const saved = state.closing.docs.findings.find(item => item.id === raised.id);
    saved.pendingClosure = { lineage: lead.receipt.requestId, requestId: resumed.receipt.requestId, revision: saved.repairRevision, progressBinding: structuredClone(saved.progressBinding) };
  });
  const earlier = savedPurpose(f, resumed, '#closing');

  // Act
  const targets = obligationBrief(f.store.read()).closing.docsReview.review.resumeTargets.map(target => target.requestId);
  await record(await docs());
  const owed = (await outcome()).outcome;
  await record(await docs({ resume: targets[0], candidates: undefined }));

  // Assert
  assert.equal(f.store.read().status, 'complete');
  assert.deepEqual(earlier, { kind: 'resumed', purpose: undefined });
  assert.deepEqual(targets, [resumed.receipt.requestId]);
  assert.equal(closing().findings.some(item => item.pendingClosure), false);
  assert.deepEqual({ owed, given: (await outcome()).outcome }, { owed: 'held', given: 'discharged' });
});

for (const release of ['this', 'an earlier']) test(`the fresh closing reviewer of a finished run receives no probe result that a repair check of ${release} release asked for`, async t => {
  // Arrange: the repair check asks for a probe, whose result is recorded before the fresh reviewer starts.
  const { f, docs, record, repairClosing } = await finished(t);
  const lead = await record(await docs({}, { findings: [finding('entry')] }));
  await repairClosing('# Project\r\n\r\nA corrected entry.\r\n');
  const check = await record(await docs({ resume: lead.receipt.requestId, candidates: undefined }, { status: 'incomplete', probes: [PROBE] }));
  await f.act({ action: 'probe', taskId: '#closing', receipt: f.receipt(check), probeId: PROBE.id });
  if (release === 'an earlier') asEarlierRelease(f, () => {});
  const received = ({ receipt }) => JSON.parse(fs.readFileSync(path.join(f.root, '.nightshift/runs/reviews', receipt.requestId, 'request.json'), 'utf8')).probeFiles.length;

  // Act
  const fresh = await record(await docs());
  const finishedCheck = await record(await docs({ resume: check.receipt.requestId, candidates: undefined }));

  // Assert
  assert.deepEqual({ fresh: received(fresh), check: received(finishedCheck) }, { fresh: 0, check: 1 });
});

test('from the sixth fresh assessment of a kind, status asks for a shared cause and holds nothing back', async t => {
  // Arrange
  const f = await reviewing(t);
  const notices = () => obligationBrief(f.store.read()).reviewNotices;
  for (let count = 1; count <= 5; count++) await imported(f, await f.dispatch(FRESH));
  const atFive = { notices: notices(), next: f.brief().review.next };

  // Act
  await imported(f, await f.dispatch(FRESH));

  // Assert
  assert.deepEqual(atFive, { notices: undefined, next: null });
  assert.deepEqual(notices().map(({ taskId, kind, freshAssessments }) => ({ taskId, kind, freshAssessments })), [{ taskId: 'task', kind: 'code', freshAssessments: 6 }]);
  assert.match(notices()[0].notice, /^task has had 6 fresh code assessments[.].*look for a cause that their findings share[.].*ask whether the design needs the mechanism/);
  assert.equal(f.brief().review.next, null);
  await f.act({ action: 'advance' });
  assert.equal(f.task().stage, 'documentation');
});

test('repairing a batch waits for no other report when the previous reviewer raised it alone', async t => {
  // Arrange
  const f = await reviewing(t);
  const { findings } = await raise(f);
  await f.act({ action: 'dispose', findingId: findings[0].id, disposition: 'implement', reason: 'Required', obligation: { classification: 'required', basis: 'The accepted outcome' } });

  // Act
  const next = f.brief().review.next;
  await f.act({ action: 'repair', findingIds: [findings[0].id] });

  // Assert
  assert.equal(next, 'repair');
  assert.equal(f.brief().review.next, 'resume');
});
