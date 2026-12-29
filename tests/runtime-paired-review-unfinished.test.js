'use strict';

// Paired reviewers whose dispatch is unfinished, unrecorded or from an earlier release.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { DIMENSIONS, obligationBrief } = require('../internal/runtime/lifecycle');
const { evidenceBudget } = require('../internal/runtime/artifact-hydration');
const { closeManifest } = require('../internal/runtime/close');
const { judgeCompletion } = require('../internal/runtime/creation-consistency');
const { HistoryReader } = require('../internal/runtime/history-store');
const { Registry } = require('../internal/releases/registry');
const { COUNTERPART, LEAD, actor, fakeAgent, finding, fixture, raiseAndRepair, writeNestedDoc } = require('./fixtures/review-run');
const { PROBE, FRESH, gate, refusal, dispatches, located, changeSubject, reviewWays, reviewing, imported, failingHost, withoutPrograms, runningOnBoundRun, asEarlierRelease, savedPurpose, settle, ignoredFileRepaired, finished, cachedContents, probedWithIgnoredReport } = require('./fixtures/paired-review');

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
