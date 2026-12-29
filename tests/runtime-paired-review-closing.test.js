'use strict';

// Ignored files at a resume, what status offers beside a running repair check, documentation exemptions and closing reviews.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { DIMENSIONS, obligationBrief } = require('../internal/runtime/lifecycle');
const { creationAssessment, judgeRecord } = require('../internal/runtime/creation-consistency');
const { ReviewStore } = require('../internal/runtime/review-store');
const { fixtureContinuation } = require('./fixtures/continuation');
const { executeWithFixtureController, fixtureControllerClaim } = require('./fixtures/controller-claim');
const { COUNTERPART, LEAD, actor, fakeAgent, finding, fixture, raise, raiseAndRepair, verdict, writeNestedDoc } = require('./fixtures/review-run');
const { PROBE, FRESH, gate, refusal, dispatches, located, changeSubject, reviewWays, reviewing, imported, failingHost, runningOnBoundRun, asEarlierRelease, savedPurpose, settle, finished, cachedContents, probedWithIgnoredReport } = require('./fixtures/paired-review');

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
