'use strict';

// The acceptance evidence of the spec that starts the fresh reviewer beside the resumed one, over actual dispatches with a fixture host.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { DIMENSIONS, obligationBrief } = require('../internal/runtime/lifecycle');
const { COUNTERPART, fakeAgent, finding, raiseAndRepair, writeNestedDoc } = require('./fixtures/review-run');
const { PROBE, FRESH, gate, refusal, dispatches, located, changeSubject, reviewWays, reviewing, imported, withoutPrograms, settle, withoutFile, finished } = require('./fixtures/paired-review');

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
