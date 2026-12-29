'use strict';

// What holds the gate between the passes of paired reviewers, and what each later fresh reviewer receives.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { DIMENSIONS, obligationBrief } = require('../internal/runtime/lifecycle');
const { COUNTERPART, LEAD, finding, fixture, raise, raiseAndRepair, verdict, writeNestedDoc } = require('./fixtures/review-run');
const { PROBE, FRESH, gate, refusal, dispatches, changeSubject, reviewWays, reviewing, imported, failingHost, runningOnBoundRun, settle, ignoredFileRepaired } = require('./fixtures/paired-review');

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
