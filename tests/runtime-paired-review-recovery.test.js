'use strict';

// A pass of paired reviewers whose receipts, dispatches or answers fail, go missing or await their record.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const { obligationBrief } = require('../internal/runtime/lifecycle');
const { COUNTERPART, actor, fakeAgent, finding, raiseAndRepair, writeNestedDoc } = require('./fixtures/review-run');
const { PROBE, FRESH, gate, refusal, dispatches, located, changeSubject, reviewWays, reviewing, imported, settle, withoutFile, finished } = require('./fixtures/paired-review');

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
