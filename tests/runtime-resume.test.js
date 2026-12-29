'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const { CLOSING_TARGET } = require('../internal/runtime/actions');
const { execute } = require('../internal/runtime/cli');
const { DIMENSIONS, obligationBrief, reviewGate } = require('../internal/runtime/lifecycle');
const { RunError } = require('../internal/runtime/store');
const { fresh, snapshot } = require('../internal/runtime/evidence');
const { assertWaysValid } = require('./fixtures/conditions');
const { dispatchReview, schemaFor } = require('../internal/runtime/review');
const { runAgent } = require('../internal/runtime/hosts');
const { artifactFailure } = require('./fixtures/artifact-failure');
const { COUNTERPART, LEAD, actor, fakeAgent, finding, fixture, raise, raiseAndRepair, verdict, writeNestedDoc } = require('./fixtures/review-run');
const { copyReportedRevision, routing, completeWithDocs, refusalOf } = require('./fixtures/resume-run');

test('a finished assessment dispatched before a repaired minor finding\'s repair is not offered for import, since the gate rejects it', async t => {
  // Arrange: a minor finding is validated; a fresh code assessment then finishes without import, and the finding is repaired after it.
  const f = fixture(t);
  await f.check();
  const { findings } = await raise(f, ['wording'], { wording: 'minor' });
  const early = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await repairInDocumentation(f, [findings[0].id], '# Project, reworded\r\n');

  // Act
  const ways = obligationBrief(f.store.read()).conditions.flatMap(entry => entry.ways);
  await f.act({ action: 'review', receipt: f.receipt(early) });
  const gate = reviewGate(f.root, f.task(), f.store.read());

  // Assert: the import the gate would still reject is not recommended; a fresh dispatch is.
  assert.ok(!ways.some(way => way.operation === 'review' && way.fields.receipt === f.receipt(early)), JSON.stringify(ways));
  assert.ok(ways.some(way => way.operation === 'dispatch' && way.fields.review.kind === 'code'), JSON.stringify(ways));
  assert.notEqual(gate, true);
});

test('after an important repair that staled the check, the check reruns before the raising reviewer is resumed', async t => {
  // Arrange: in the review stage, an important finding is repaired by an edit to the checked file, and the check is not rerun.
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  const { lead, findings } = await raise(f);
  await f.act({ action: 'dispose', findingId: findings[0].id, disposition: 'implement', reason: 'Required outcome', obligation: { classification: 'required', basis: 'The accepted outcome' } });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: [findings[0].id] });

  // Act
  const [listed] = obligationBrief(f.store.read()).conditions.filter(entry => entry.code === 'review-required' && entry.subject === 'task');

  // Assert
  const check = listed.ways.findIndex(way => way.operation === 'check');
  const resume = listed.ways.findIndex(way => way.operation === 'dispatch' && way.fields.review.resume === lead.receipt.requestId);
  assert.ok(check >= 0 && resume > check, JSON.stringify(listed.ways));
});

test('after an important code and a minor docs repair that staled the check, the check reruns before either reviewer dispatch', async t => {
  // Arrange: in the review stage a code lead raises an important finding and a docs review a minor one; both are validated, disposed and
  // repaired in one batch by an edit to the checked file, and the check is not rerun.
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [finding('boundary')] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const docs = await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs, findings: [finding('wording', 'minor')] });
  await f.act({ action: 'review', receipt: f.receipt(docs) });
  const raised = f.task().findings;
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: raised }, { findings: raised.map(item => verdict(item.id)) });
  for (const item of raised) {
    await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: item.id });
    await f.act({ action: 'dispose', findingId: item.id, disposition: 'implement', reason: 'Required outcome', obligation: { classification: 'required', basis: 'The accepted outcome' } });
  }
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: raised.map(item => item.id) });

  // Act
  const ways = obligationBrief(f.store.read()).conditions.find(entry => entry.code === 'review-required' && entry.subject === 'task').ways;

  // Assert
  const check = ways.findIndex(way => way.operation === 'check');
  const firstDispatch = ways.findIndex(way => way.operation === 'dispatch');
  assert.ok(ways.some(way => way.operation === 'dispatch' && way.fields.review.resume === lead.receipt.requestId), JSON.stringify(ways));
  assert.ok(check >= 0 && check < firstDispatch, JSON.stringify(ways));
});

test('a gate that resumes another task\'s reviewer reruns that task\'s stale check first', async t => {
  // Arrange: task completes; other's docs review then covers it and raises an important finding; task is reopened and unblocked; other's
  // finding is repaired by an edit to the file only other's check reads, and that check is not rerun.
  const f = fixture(t, ['task', 'other'].map(id => ({ id, title: id, agreement: { source: 'User', outcome: `Change both paths correctly for ${id}` } })));
  await completeWithDocs(f, 'task');
  fs.writeFileSync(path.join(f.root, 'other.js'), 'module.exports = 1;\r\n');
  await f.act({ action: 'start-task', taskId: 'other' });
  await f.act({ action: 'check', taskId: 'other', check: { name: 'Other check', executable: process.execPath, args: ['--version'], paths: ['other.js'] } });
  const otherLead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, {}, 'other');
  await f.act({ action: 'review', taskId: 'other', receipt: f.receipt(otherLead) });
  await f.act({ action: 'advance', taskId: 'other' });
  const docs = await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs, findings: [finding('guide')] }, 'other');
  await f.act({ action: 'review', taskId: 'other', receipt: f.receipt(docs) });
  const [claim] = f.task('other').findings;
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [LEAD], findings: [claim] }, { findings: [verdict(claim.id)] }, 'other');
  await f.act({ action: 'validate', taskId: 'other', receipt: f.receipt(skeptic), findingId: claim.id });
  await f.act({ action: 'dispose', taskId: 'other', findingId: claim.id, disposition: 'implement', reason: 'Required', obligation: { classification: 'required', basis: 'Claim accuracy' } });
  await f.act({ action: 'block', taskId: 'task', blocker: { kind: 'capability', reason: 'Reopened for a fixture', recoveryAttempted: 'None needed' } });
  await f.act({ action: 'unblock', taskId: 'task', evidence: 'The capability is back' });
  fs.writeFileSync(path.join(f.root, 'other.js'), 'module.exports = 2;\r\n');
  await f.act({ action: 'repair', taskId: 'other', findingIds: [claim.id] });

  // Act
  const conditions = obligationBrief(f.store.read()).conditions;

  // Assert: wherever other's reviewer is resumed, other's check reruns before it.
  const continuing = way => way.operation === 'dispatch' && way.fields.taskId === 'other' && (way.fields.review.resume ?? way.fields.review.replaces) !== undefined;
  const resuming = conditions.filter(entry => entry.ways.some(continuing));
  assert.ok(resuming.length > 0, JSON.stringify(conditions.map(entry => [entry.code, entry.subject, entry.ways.map(way => way.operation)])));
  for (const entry of resuming) {
    const check = entry.ways.findIndex(way => way.operation === 'check' && way.fields.taskId === 'other');
    assert.ok(check >= 0 && check < entry.ways.findIndex(continuing), JSON.stringify([entry.code, entry.subject, entry.cause, entry.ways]));
  }
});

test('a check attempt still running after an important repair is observed before the raising reviewer is resumed', async t => {
  // Arrange: an important finding is repaired by an edit to the checked file, and the check's rerun has been reserved and is running.
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  const { lead, findings } = await raise(f);
  await f.act({ action: 'dispose', findingId: findings[0].id, disposition: 'implement', reason: 'Required outcome', obligation: { classification: 'required', basis: 'The accepted outcome' } });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: [findings[0].id] });
  f.store.update(actor, f.store.read().revision, 'fixture-check-running', state => {
    state.tasks[0].checks.push({ attemptId: 'running-check', name: 'Fixture check', passed: false, pending: true, error: 'Reserved execution has no collected result', snapshot: snapshot(f.root, ['subject.txt']) });
    state.workers.push({ id: 'running-check', session: null, role: 'operation', assignment: 'check', action: 'check', taskId: 'task', operationName: 'Fixture check', writes: [], status: 'running', phase: 'launched', runnerPid: process.pid });
  });

  // Act
  const conditions = obligationBrief(f.store.read()).conditions;

  // Assert: wherever the raising reviewer is resumed, the running check is observed first.
  const resuming = conditions.filter(entry => entry.ways.some(way => way.operation === 'dispatch' && way.fields.review.resume === lead.receipt.requestId));
  assert.ok(resuming.length > 0, JSON.stringify(conditions.map(entry => [entry.code, entry.ways.map(way => way.operation)])));
  for (const entry of resuming) {
    const observe = entry.ways.findIndex(way => ['wait', 'worker-finished'].includes(way.operation) && way.fields.workerId === 'running-check');
    const resume = entry.ways.findIndex(way => way.operation === 'dispatch' && way.fields.review.resume === lead.receipt.requestId);
    assert.ok(observe >= 0 && observe < resume, JSON.stringify([entry.code, entry.ways]));
  }
});

test('on a complete delivery, a closing resume is not preceded by an ordinary task\'s check, which the runtime refuses there', async t => {
  // Arrange: the task records a check over README.md and the delivery completes; after it, a closing review raises an important finding,
  // which is repaired by editing README.md.
  const f = fixture(t);
  await completeWithDocs(f);
  await f.act({ action: 'check', taskId: 'task', check: { name: 'Readme check', executable: process.execPath, args: ['--version'], paths: ['README.md'] } });
  await f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  await f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  await f.act({ action: 'complete' });
  fs.writeFileSync(path.join(f.root, 'README.md'), '# Project, tracked after completion\r\n');
  const raising = await f.dispatch({ kind: 'docs', candidates: [LEAD] }, { dimensions: DIMENSIONS.docs, findings: [finding('entry')] }, CLOSING_TARGET);
  await f.act({ action: 'review', taskId: CLOSING_TARGET, receipt: f.receipt(raising) });
  const [claim] = f.store.read().closing.docs.findings;
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [claim] }, { findings: [verdict(claim.id)] }, CLOSING_TARGET);
  await f.act({ action: 'validate', taskId: CLOSING_TARGET, receipt: f.receipt(skeptic), findingId: claim.id });
  await f.act({ action: 'dispose', taskId: CLOSING_TARGET, findingId: claim.id, disposition: 'implement', reason: 'Required', obligation: { classification: 'required', basis: 'Backlog conventions' } });
  fs.writeFileSync(path.join(f.root, 'README.md'), '# Project, tracked and corrected after completion\r\n');
  await f.act({ action: 'repair', taskId: CLOSING_TARGET, findingIds: [claim.id] });

  // Act
  const observed = { nativeOwner: () => ({ pid: 12345, created: 'isolated-fixture', name: 'codex.exe' }), ownerAlive: () => true, information: pid => ({ found: true, pid, created: 'fixture-helper', name: 'node.exe' }) };
  const { conditions } = await execute(f.root, { action: 'status' }, observed);
  const refused = await f.act({ action: 'check', taskId: 'task', check: { name: 'Readme check', executable: process.execPath, args: ['--version'], paths: ['README.md'] } }).then(() => null, error => error.code);

  // Assert: the task's check is refused on this state, so no condition that resumes the closing reviewer lists it first.
  assert.equal(refused, 'run-stopped');
  const resuming = conditions.filter(entry => entry.ways.some(way => way.operation === 'dispatch' && way.fields.review.resume === raising.receipt.requestId));
  assert.ok(resuming.length > 0, JSON.stringify(conditions.map(entry => [entry.code, entry.ways.map(way => way.operation)])));
  for (const entry of resuming) assert.ok(!entry.ways.some(way => way.operation === 'check' && way.fields.taskId === 'task'), JSON.stringify(entry.ways));
});

test('a closure resume covering a completed sibling reruns that sibling\'s stale check first', async t => {
  // Arrange: done completes with its check over subject.txt; task records a check over another file, and an important finding on task
  // is repaired by editing subject.txt, which leaves done's check stale.
  const f = fixture(t, ['done', 'task'].map(id => ({ id, title: id, agreement: { source: 'User', outcome: `Change both paths correctly for ${id}` } })));
  await completeWithDocs(f, 'done');
  fs.writeFileSync(path.join(f.root, 'task.js'), 'module.exports = 1;\r\n');
  await f.act({ action: 'start-task', taskId: 'task' });
  await f.act({ action: 'check', taskId: 'task', check: { name: 'Task check', executable: process.execPath, args: ['--version'], paths: ['task.js'] } });
  await f.act({ action: 'advance', taskId: 'task' });
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [finding('boundary')] }, 'task');
  await f.act({ action: 'review', taskId: 'task', receipt: f.receipt(lead) });
  const [claim] = f.task('task').findings;
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [claim] }, { findings: [verdict(claim.id)] }, 'task');
  await f.act({ action: 'validate', taskId: 'task', receipt: f.receipt(skeptic), findingId: claim.id });
  await f.act({ action: 'dispose', taskId: 'task', findingId: claim.id, disposition: 'implement', reason: 'Required outcome', obligation: { classification: 'required', basis: 'The accepted outcome' } });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired in the shared file\r\n');
  await f.act({ action: 'repair', taskId: 'task', findingIds: [claim.id] });

  // Act
  const conditions = obligationBrief(f.store.read()).conditions;

  // Assert: wherever task's reviewer is resumed, done's check reruns before it.
  const continuing = way => way.operation === 'dispatch' && way.fields.taskId === 'task' && (way.fields.review.resume ?? way.fields.review.replaces) !== undefined;
  const resuming = conditions.filter(entry => entry.ways.some(continuing));
  assert.ok(resuming.length > 0, JSON.stringify(conditions.map(entry => [entry.code, entry.subject, entry.ways.map(way => way.operation)])));
  for (const entry of resuming) {
    const check = entry.ways.findIndex(way => way.operation === 'check' && way.fields.taskId === 'done');
    assert.ok(check >= 0 && check < entry.ways.findIndex(continuing), JSON.stringify([entry.code, entry.subject, entry.ways]));
  }
});

test('on a complete delivery, a closing repair that staled the closing check reruns it before the closing reviewer is resumed', async t => {
  // Arrange: a passing closing check over README.md, then completion; after it, a closing review raises an important finding, which is
  // repaired by editing README.md.
  const f = fixture(t);
  await completeWithDocs(f);
  await f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  await f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  await f.act({ action: 'check', taskId: CLOSING_TARGET, check: { name: 'Closing check', executable: process.execPath, args: ['--version'], paths: ['README.md'] } });
  await f.act({ action: 'complete' });
  fs.writeFileSync(path.join(f.root, 'README.md'), '# Project, tracked after completion\r\n');
  const raising = await f.dispatch({ kind: 'docs', candidates: [LEAD] }, { dimensions: DIMENSIONS.docs, findings: [finding('entry')] }, CLOSING_TARGET);
  await f.act({ action: 'review', taskId: CLOSING_TARGET, receipt: f.receipt(raising) });
  const [claim] = f.store.read().closing.docs.findings;
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [claim] }, { findings: [verdict(claim.id)] }, CLOSING_TARGET);
  await f.act({ action: 'validate', taskId: CLOSING_TARGET, receipt: f.receipt(skeptic), findingId: claim.id });
  await f.act({ action: 'dispose', taskId: CLOSING_TARGET, findingId: claim.id, disposition: 'implement', reason: 'Required', obligation: { classification: 'required', basis: 'Backlog conventions' } });
  fs.writeFileSync(path.join(f.root, 'README.md'), '# Project, tracked and corrected after completion\r\n');
  await f.act({ action: 'repair', taskId: CLOSING_TARGET, findingIds: [claim.id] });

  // Act: status judges the handover outcome the owner route comes from.
  const observed = { nativeOwner: () => ({ pid: 12345, created: 'isolated-fixture', name: 'codex.exe' }), ownerAlive: () => true, information: pid => ({ found: true, pid, created: 'fixture-helper', name: 'node.exe' }) };
  const { conditions } = await execute(f.root, { action: 'status' }, observed);

  // Assert: wherever the closing reviewer is resumed, the closing check reruns first.
  const resuming = conditions.filter(entry => entry.ways.some(way => way.operation === 'dispatch' && way.fields.review.resume === raising.receipt.requestId));
  assert.ok(resuming.length > 0, JSON.stringify(conditions.map(entry => [entry.code, entry.ways.map(way => way.operation)])));
  for (const entry of resuming) {
    const check = entry.ways.findIndex(way => way.operation === 'check' && way.fields.taskId === CLOSING_TARGET);
    const resume = entry.ways.findIndex(way => way.operation === 'dispatch' && way.fields.review.resume === raising.receipt.requestId);
    assert.ok(check >= 0 && check < resume, JSON.stringify(entry.ways));
  }
});

test('an incomplete closure resume is not offered as the import that records closure, and its requested probe comes before resuming again', async t => {
  // Arrange: an important finding is repaired, and the raising reviewer's resume returns incomplete asking for a probe, without import.
  const f = fixture(t);
  const { lead } = await raiseAndRepair(f);
  const probe = { id: 'closure-evidence', purpose: 'Run the repaired boundary', executable: process.execPath, args: ['--version'], paths: [], timeoutMs: 10000, files: [] };
  const resumed = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, { status: 'incomplete', probes: [probe] });

  // Act
  const ways = obligationBrief(f.store.read()).conditions.flatMap(entry => entry.ways);

  // Assert
  assert.ok(!ways.some(way => way.operation === 'review' && way.fields.receipt === f.receipt(resumed)), JSON.stringify(ways));
  const step = ways.findIndex(way => way.outside && way.step.includes(f.receipt(resumed)) && way.step.includes('closure-evidence'));
  const resume = ways.findIndex(way => way.operation === 'dispatch' && (way.fields.review.resume ?? way.fields.review.replaces) !== undefined);
  assert.ok(step >= 0 && resume > step, JSON.stringify(ways));
});

test('a finished applicability response is not offered as the import that records a pending closure', async t => {
  // Arrange: an important finding is repaired, and the raising reviewer answers an applicability call, which finishes without import.
  const f = fixture(t);
  const { lead } = await raiseAndRepair(f);
  const relevance = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId, relevance: { requestId: lead.receipt.requestId, taskIds: ['task'] } });

  // Act
  const ways = obligationBrief(f.store.read()).conditions.flatMap(entry => entry.ways);

  // Assert: the closure is requested; the applicability answer, which records no closure, is not its import.
  assert.ok(!ways.some(way => way.operation === 'review' && way.fields.receipt === f.receipt(relevance)), JSON.stringify(ways));
  assert.ok(ways.some(way => way.operation === 'dispatch' && (way.fields.review.resume ?? way.fields.review.replaces) !== undefined && !way.fields.review.relevance), JSON.stringify(ways));
});

test('a finished closure resume whose receipt was never imported is named for import before another continuation', async t => {
  // Arrange: an important finding is repaired, and the raising reviewer's resume finishes without its receipt being imported.
  const f = fixture(t);
  const { lead } = await raiseAndRepair(f);
  const resumed = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });

  // Act
  const listed = obligationBrief(f.store.read()).conditions.find(entry => entry.code === 'review-required' && entry.subject === 'task');

  // Assert: status offers its import and no other repair check of that reviewer, and the advance refusal's message names the same import.
  assert.deepEqual(listed.ways[0], { operation: 'review', fields: { taskId: 'task', receipt: f.receipt(resumed) } });
  assert.ok(!listed.ways.some(way => way.operation === 'dispatch' && (way.fields.review.resume || way.fields.review.replaces)), JSON.stringify(listed.ways));
  assertWaysValid(f.root, f.store.read(), obligationBrief(f.store.read()));
  const advance = await refusalOf(f.act({ action: 'advance' }));
  assert.match(advance.message, new RegExp(`by importing the finished closure receipt ${f.receipt(resumed).replace(/[.]/g, '[.]')} with review`));
});

test('the run-level closure condition also names a finished closure turn\'s import before another continuation', async t => {
  // Arrange: as above, an important finding is repaired and the raising reviewer's resume finishes without its receipt being imported.
  const f = fixture(t);
  const { lead } = await raiseAndRepair(f);
  const resumed = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });

  // Act
  const pending = obligationBrief(f.store.read()).conditions.find(entry => entry.code === 'closure-pending');

  // Assert
  assert.ok(pending, JSON.stringify(obligationBrief(f.store.read()).conditions.map(entry => entry.code)));
  assert.deepEqual(pending.ways[0], { operation: 'review', fields: { taskId: 'task', receipt: f.receipt(resumed) } }, JSON.stringify(pending.ways));
});

test('the run-level closure condition names the import of a finished closing closure receipt first, not triage', async t => {
  // Arrange: after triage an important closing finding is repaired and its closure turn finishes without import; a new verdict then
  // leaves a disposition due before that import.
  const f = fixture(t);
  await completeWithDocs(f);
  await f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  await f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  fs.writeFileSync(path.join(f.root, 'README.md'), '# Project, tracked after triage\r\n');
  const raising = await f.dispatch({ kind: 'docs', candidates: [LEAD] }, { dimensions: DIMENSIONS.docs, findings: [finding('entry')] }, CLOSING_TARGET);
  await f.act({ action: 'review', taskId: CLOSING_TARGET, receipt: f.receipt(raising) });
  const [claim] = f.store.read().closing.docs.findings;
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [claim] }, { findings: [verdict(claim.id)] }, CLOSING_TARGET);
  await f.act({ action: 'validate', taskId: CLOSING_TARGET, receipt: f.receipt(skeptic), findingId: claim.id });
  await f.act({ action: 'dispose', taskId: CLOSING_TARGET, findingId: claim.id, disposition: 'implement', reason: 'Required', obligation: { classification: 'required', basis: 'Backlog conventions' } });
  fs.writeFileSync(path.join(f.root, 'README.md'), '# Project, tracked and corrected after triage\r\n');
  await f.act({ action: 'repair', taskId: CLOSING_TARGET, findingIds: [claim.id] });
  const answered = await f.dispatch({ kind: 'docs', resume: raising.receipt.requestId }, { dimensions: DIMENSIONS.docs }, CLOSING_TARGET);
  const again = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [f.store.read().closing.docs.findings[0]] }, { findings: [verdict(claim.id)] }, CLOSING_TARGET);
  await f.act({ action: 'validate', taskId: CLOSING_TARGET, receipt: f.receipt(again), findingId: claim.id });

  // Act
  const pending = obligationBrief(f.store.read()).conditions.find(entry => entry.code === 'closure-pending');
  await f.act({ action: 'review', taskId: CLOSING_TARGET, receipt: f.receipt(answered) });
  const { awaitingPass } = obligationBrief(f.store.read()).closing.docsReview.review;

  // Assert
  // The finding waits for the pass that its repair opened, so the finished answer is recorded first.
  assert.ok(pending, 'the closure is pending before the import');
  assert.equal(pending.ways[0].operation, 'review', JSON.stringify(pending.ways));
  assert.ok(!pending.ways.some(way => way.operation === 'triage'), JSON.stringify(pending.ways));
  assert.deepEqual(awaitingPass, [claim.id]);
});

test('a finished closure resume whose inputs changed since it ran is still offered as the way to record the closure', async t => {
  // Arrange: an important finding is repaired, the raising reviewer's resume finishes unimported, and an assessed input then changes.
  const f = fixture(t);
  const { lead } = await raiseAndRepair(f);
  const resumed = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed after the closure\r\n');

  // Act
  const listed = obligationBrief(f.store.read()).conditions.find(entry => entry.code === 'review-required' && entry.subject === 'task');
  const advance = await refusalOf(f.act({ action: 'advance' }));

  // Assert
  assert.ok(listed.ways.some(way => way.operation === 'review' && way.fields.receipt === f.receipt(resumed)), JSON.stringify(listed.ways));
  assert.match(advance.message, /finished closure receipt/);
});

test('with two closures owed, a finished, unimported closure comes first in the ways and in the message', async t => {
  // Arrange: two leads each raise an important finding; both are repaired, and only the second reviewer's resume finishes, unimported.
  const f = fixture(t);
  const first = await raise(f, ['first']);
  const second = await raise(f, ['second']);
  for (const item of [...first.findings, ...second.findings]) await f.act({ action: 'dispose', findingId: item.id, disposition: 'implement', reason: 'Required outcome', obligation: { classification: 'required', basis: 'The accepted outcome' } });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: [...first.findings, ...second.findings].map(item => item.id) });
  await f.check();
  const resumed = await f.dispatch({ kind: 'code', resume: second.lead.receipt.requestId });

  // Act
  const listed = obligationBrief(f.store.read()).conditions.find(entry => entry.code === 'review-required' && entry.subject === 'task');
  const advance = await refusalOf(f.act({ action: 'advance' }));

  // Assert
  assert.deepEqual(listed.ways[0], { operation: 'review', fields: { taskId: 'task', receipt: f.receipt(resumed) } });
  assert.ok(listed.ways.some(way => way.operation === 'dispatch' && way.fields.review.resume === first.lead.receipt.requestId), JSON.stringify(listed.ways));
  assert.match(advance.message, new RegExp(`by importing the finished closure receipt ${f.receipt(resumed).replace(/[.]/g, '[.]')} with review`));
});

test('the raising reviewer resumes in a new copy to record closure, and only a fresh assessment then passes the gate', async t => {
  // Arrange
  const f = fixture(t);
  const { lead, findings } = await raiseAndRepair(f);
  const calls = [];

  // Act
  const before = f.brief().review;
  const resumed = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, { calls });
  await f.act({ action: 'review', receipt: f.receipt(resumed) });
  const afterClosure = f.brief().review;
  const refused = await f.act({ action: 'advance' }).then(() => null, error => error);
  const fresh = await f.dispatch({ kind: 'code', candidates: [LEAD], acknowledgements: ['The boundary repair is settled by the user'] }, { calls });
  await f.act({ action: 'review', receipt: f.receipt(fresh) });

  // Assert
  assert.deepEqual({ next: before.next, targets: before.resumeTargets.map(item => [item.requestId, item.reason]) }, { next: 'resume', targets: [[lead.receipt.requestId, 'pending-closure']] });
  assert.equal(calls[0].session, lead.receipt.session);
  assert.match(calls[0].prompt, /continuing your own earlier work as the strong lead reviewer in this session/);
  assert.match(calls[0].prompt, /stale; do not read them/);
  assert.ok(calls[0].prompt.includes(findings[0].id));
  const workspaces = [lead, resumed].map(result => JSON.parse(fs.readFileSync(path.join(path.dirname(result.receiptFile), 'request.json'), 'utf8')).workspace);
  assert.notEqual(workspaces[0], workspaces[1]);
  assert.equal(calls[0].cwd, path.join(fs.realpathSync.native(f.root), workspaces[1]));
  assert.ok(calls[0].prompt.includes(`new private copy of the project at ${calls[0].cwd}`));
  assert.match(calls[1].prompt, /toolFailure, closures, positions and applicability\. Use an empty probes array/);
  // The resumed and the fresh dispatch send one and the same schema, so the resumed session's cached prefix survives.
  assert.deepEqual(calls.map(call => call.schema), calls.map(() => schemaFor('code')));
  assert.ok(calls[0].prompt.includes(`for request ${resumed.receipt.requestId} with requestId set to that id verbatim`));
  assert.deepEqual(resumed.receipt.continues, { kind: 'resumed', requestId: lead.receipt.requestId, session: lead.receipt.session, purpose: 'repairs' });
  assert.equal(resumed.receipt.lineage, lead.receipt.requestId);
  assert.equal(resumed.receipt.session, lead.receipt.session);
  const closed = f.task().findings.find(item => item.id === findings[0].id);
  assert.equal(closed.pendingClosure, undefined);
  assert.equal(closed.closures.at(-1).closed, true);
  assert.deepEqual({ next: afterClosure.next, freshDue: afterClosure.freshDue }, { next: 'fresh-assessment', freshDue: ['code'] });
  assert.equal(refused?.code, 'review-required');
  assert.equal(reviewGate(f.root, f.task(), f.store.read()), true);
  const request = JSON.parse(fs.readFileSync(path.join(path.dirname(fresh.receiptFile), 'request.json'), 'utf8'));
  assert.deepEqual(request.acknowledgements, ['The boundary repair is settled by the user']);
  assert.match(calls[1].prompt, /Recorded acknowledgements[^]*The boundary repair is settled by the user/);
  assert.match(calls[1].prompt, /^You are a fresh independent strong lead reviewer/);
});

const disposeImplement = (f, id) => f.act({ action: 'dispose', findingId: id, disposition: 'implement', reason: 'Worth fixing', obligation: { classification: 'optional', basis: 'The accepted outcome' } });

// Disposes the findings as implement, repairs them with an edit to a documentation path, which leaves the code assessment current on a
// run with the docs gate, and reruns the check, so the repair alone decides what the gate and status read.
async function repairInDocumentation(f, ids, content) {
  for (const id of ids) await disposeImplement(f, id);
  fs.writeFileSync(path.join(f.root, 'README.md'), content);
  await f.act({ action: 'repair', findingIds: ids });
  await f.check();
}

// Records a run as an earlier release saved it, without the fresh-gate closure rule.
const asEarlierRelease = f => f.store.update(actor, f.store.read().revision, 'fixture-earlier-release', state => { delete state.minorClosureAtFreshGate; });

test('a repaired minor finding resumes the reviewer that raised it beside the fresh one, which is resumed in turn for what it raised', async t => {
  // Arrange
  const f = fixture(t);
  await f.check();
  const { lead, findings } = await raise(f, ['wording'], { wording: 'minor' });
  await repairInDocumentation(f, [findings[0].id], '# Project, reworded\r\n');
  const gate = () => reviewGate(f.root, f.task(), f.store.read());
  const reading = () => ({ next: f.brief().review.next, resumeTargets: f.brief().review.resumeTargets.map(target => target.requestId), freshDue: f.brief().review.freshDue, gate: gate() });

  // Act
  const repaired = f.task().findings.find(item => item.id === findings[0].id);
  const afterRepair = reading();
  const refused = await f.act({ action: 'advance' }).then(() => null, error => error);
  const confirmed = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });
  await f.act({ action: 'review', receipt: f.receipt(confirmed) });
  const fresh = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [finding('again', 'minor')] });
  await f.act({ action: 'review', receipt: f.receipt(fresh) });
  const again = f.task().findings.filter(item => item.raisedBy.requestId === fresh.receipt.requestId);
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: again }, { findings: again.map(item => verdict(item.id)) });
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: again[0].id });
  await repairInDocumentation(f, [again[0].id], '# Project, reworded again\r\n');
  const afterSecondRepair = reading();
  const confirmedAgain = await f.dispatch({ kind: 'code', resume: fresh.receipt.requestId });
  await f.act({ action: 'review', receipt: f.receipt(confirmedAgain) });
  const last = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(last) });

  // Assert
  assert.equal(f.store.read().minorClosureAtFreshGate, true);
  assert.deepEqual({ repaired: repaired.repaired, pendingClosure: repaired.pendingClosure?.lineage }, { repaired: true, pendingClosure: lead.receipt.requestId });
  // The lead assessment stays current through the documentation-path repair, so only the repair withholds the gate.
  const due = requestId => ({ next: 'resume', resumeTargets: [requestId], freshDue: ['code'], gate: false });
  assert.deepEqual({ afterRepair, afterSecondRepair }, { afterRepair: due(lead.receipt.requestId), afterSecondRepair: due(fresh.receipt.requestId) });
  assert.equal(refused?.code, 'review-required');
  assert.deepEqual({ next: f.brief().review.next, gate: gate() }, { next: null, gate: true });
});

// The skeptic that validated a finding gives a new verdict in a dialogue turn, which returns the finding to disposition, and the
// controller then settles it without an edit.
async function revalidateAndSettle(f, skeptic, id, disposition) {
  const outcome = disposition === 'refuted' ? 'refuted' : 'confirmed';
  const turn = await f.dispatch({ kind: 'skeptic', resume: skeptic.receipt.requestId, dialogue: { findingIds: [id], message: 'Is the finding still worth a repair?' } }, { findings: [verdict(id, outcome)] });
  await f.act({ action: 'validate', receipt: f.receipt(turn), findingId: id });
  await f.act({ action: 'dispose', findingId: id, disposition, reason: 'Settled after the dialogue', ...(outcome === 'confirmed' ? { obligation: { classification: 'optional', basis: 'The accepted outcome' } } : {}) });
}

for (const disposition of ['skip', 'refuted']) {
  test(`a repaired minor finding that is re-validated and then disposed ${disposition} still needs a fresh assessment after its repair`, async t => {
    // Arrange
    const f = fixture(t);
    await f.check();
    const { lead, skeptic, findings } = await raise(f, ['wording'], { wording: 'minor' });
    await repairInDocumentation(f, [findings[0].id], '# Project, reworded\r\n');
    const gate = () => reviewGate(f.root, f.task(), f.store.read());
    const afterRepair = gate();

    // Act
    await revalidateAndSettle(f, skeptic, findings[0].id, disposition);
    const settled = f.task().findings.find(item => item.id === findings[0].id);
    const afterSettlement = { next: f.brief().review.next, freshDue: f.brief().review.freshDue, gate: gate() };
    const confirmed = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });
    await f.act({ action: 'review', receipt: f.receipt(confirmed) });
    const confirmedOnly = gate();
    const fresh = await f.dispatch({ kind: 'code', candidates: [LEAD] });
    await f.act({ action: 'review', receipt: f.receipt(fresh) });

    // Assert
    assert.equal(afterRepair, false);
    assert.equal(settled.disposition, disposition);
    // The lead assessment stays current through the documentation-path repair, so only the repair withholds the gate, and neither a
    // new verdict nor a new disposition makes the assessment from before the repair one that saw it.
    assert.deepEqual(afterSettlement, { next: 'resume', freshDue: ['code'], gate: false });
    assert.equal(confirmedOnly, false);
    assert.deepEqual({ next: f.brief().review.next, gate: gate() }, { next: null, gate: true });
  });
}

test('a preserving relevance decision cannot stand in for the fresh assessment that a re-validated minor repair needs', async t => {
  // Arrange
  const f = fixture(t);
  await f.check();
  const { lead, skeptic, findings } = await raise(f, ['wording'], { wording: 'minor' });
  await disposeImplement(f, findings[0].id);
  // The repair edits an input of the code assessment, so that assessment is stale until its reviewer decides that it still applies.
  writeNestedDoc(f, 'Repaired description');
  await f.act({ action: 'repair', findingIds: [findings[0].id] });
  await revalidateAndSettle(f, skeptic, findings[0].id, 'skip');
  const gate = () => reviewGate(f.root, f.task(), f.store.read());

  // Act
  const relevance = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId, relevance: { requestId: lead.receipt.requestId, taskIds: ['task'] } });
  await f.act({ action: 'review', receipt: f.receipt(relevance) });
  const afterDecision = { freshDue: f.brief().review.freshDue, gate: gate() };
  const confirmed = await f.dispatch({ kind: 'code', resume: relevance.receipt.requestId });
  await f.act({ action: 'review', receipt: f.receipt(confirmed) });
  const fresh = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(fresh) });

  // Assert
  assert.equal(relevance.receipt.applicability[0].outcome, 'preserve');
  assert.deepEqual(afterDecision, { freshDue: ['code'], gate: false });
  assert.equal(gate(), true);
});

test('a re-validated repair that is settled without an edit is saved as repaired with its revision, as every release reads a repair', async t => {
  // Arrange
  const f = fixture(t);
  await f.check();
  const { lead, skeptic, findings } = await raise(f, ['wording'], { wording: 'minor' });
  const id = findings[0].id;
  await repairInDocumentation(f, [id], '# Project, reworded\r\n');
  const saved = () => f.task().findings.find(item => item.id === id);
  const state = () => ({ repaired: saved().repaired, repairRevision: saved().repairRevision });
  const repairedAt = saved().repairRevision;

  // Act
  const turn = await f.dispatch({ kind: 'skeptic', resume: skeptic.receipt.requestId, dialogue: { findingIds: [id], message: 'Is the finding still worth a repair?' } }, { findings: [verdict(id)] });
  await f.act({ action: 'validate', receipt: f.receipt(turn), findingId: id });
  const revalidated = state();
  const routing = () => ({ next: f.brief().review.next, freshDue: f.brief().review.freshDue });
  const awaitingDisposition = routing();
  await f.act({ action: 'dispose', findingId: id, disposition: 'skip', reason: 'Settled after the dialogue', obligation: { classification: 'optional', basis: 'The accepted outcome' } });
  const skipped = state();
  await disposeImplement(f, id);
  const implementAgain = { repaired: saved().repaired, ...routing() };
  const resumed = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });
  await f.act({ action: 'review', receipt: f.receipt(resumed) });
  const answered = routing().next;
  const fresh = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(fresh) });
  const assessed = routing().next;

  // Assert
  // An earlier release counts a repair only while the marker stands, and it can judge this release's records, so the marker returns once
  // the finding is settled without an edit. A later implement disposition awaits its edit again.
  assert.deepEqual({ revalidated, skipped }, { revalidated: { repaired: false, repairRevision: repairedAt }, skipped: { repaired: true, repairRevision: repairedAt } });
  // While the marker is cleared, the kept revision still tells status that the repair needs its reviewer's answer and a fresh
  // assessment. The finding is repaired again only once that pass is complete.
  assert.deepEqual({ awaitingDisposition, implementAgain }, { awaitingDisposition: { next: 'resume', freshDue: ['code'] }, implementAgain: { repaired: false, next: 'resume', freshDue: ['code'] } });
  assert.deepEqual({ answered, assessed }, { answered: 'fresh-assessment', assessed: 'repair' });
});

test('repair state that a reviewer reports on a finding is not recorded, so a skipped finding owes no fresh assessment', async t => {
  // Arrange
  const f = fixture(t);
  await f.check();
  // A host that takes the report schema as an instruction in its prompt can return fields that the schema does not allow.
  const reported = { ...finding('wording', 'minor'), repairRevision: Number.MAX_SAFE_INTEGER, pendingClosure: true };

  // Act
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [reported] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const imported = f.task().findings.at(-1);
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [imported] }, { findings: [verdict(imported.id)] });
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: imported.id });
  await f.act({ action: 'dispose', findingId: imported.id, disposition: 'skip', reason: 'Not worth an edit', obligation: { classification: 'optional', basis: 'The accepted outcome' } });
  const review = f.brief().review;

  // Assert
  assert.deepEqual({ repairRevision: imported.repairRevision, pendingClosure: imported.pendingClosure }, { repairRevision: undefined, pendingClosure: undefined });
  assert.deepEqual({ next: review.next, freshDue: review.freshDue, gate: reviewGate(f.root, f.task(), f.store.read()) }, { next: null, freshDue: [], gate: true });
});

test('a repair revision that an earlier release copied from a report onto an unvalidated finding is not read as a repair', async t => {
  // Arrange
  const f = fixture(t);
  await f.check();
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [finding('wording', 'minor')] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });

  // Act
  copyReportedRevision(f, state => state.tasks[0].findings.at(-1));
  const copied = f.task().findings.at(-1);
  const review = f.brief().review;
  // The run continues on this release: the finding gets its first verdict and is settled without an edit.
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [copied] }, { findings: [verdict(copied.id)] });
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: copied.id });
  await f.act({ action: 'dispose', findingId: copied.id, disposition: 'skip', reason: 'Not worth an edit', obligation: { classification: 'optional', basis: 'The accepted outcome' } });
  const skipped = f.task().findings.at(-1);
  const settled = { repaired: skipped.repaired, repairRevision: skipped.repairRevision, next: f.brief().review.next, freshDue: f.brief().review.freshDue, gate: reviewGate(f.root, f.task(), f.store.read()) };

  // Assert
  assert.deepEqual({ validation: copied.validation, repaired: copied.repaired }, { validation: null, repaired: false });
  assert.deepEqual({ next: review.next, freshDue: review.freshDue }, { next: 'validate-and-dispose', freshDue: [] });
  // A real repair always follows a validation, so the first verdict drops the copied revision and the skip marks no repair.
  assert.deepEqual(settled, { repaired: false, repairRevision: undefined, next: null, freshDue: [], gate: true });
});

test('a mixed batch resumes the reviewers of its important and its minor finding alike', async t => {
  // Arrange
  const f = fixture(t);
  const first = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [finding('boundary')] });
  await f.act({ action: 'review', receipt: f.receipt(first) });
  const second = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [finding('wording', 'minor')] });
  await f.act({ action: 'review', receipt: f.receipt(second) });
  const findings = f.task().findings;
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings }, { findings: findings.map(item => verdict(item.id)) });
  for (const item of findings) await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: item.id });
  for (const item of findings) await disposeImplement(f, item.id);
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired\r\n');

  // Act
  await f.act({ action: 'repair', findingIds: findings.map(item => item.id) });

  // Assert
  const byLocal = Object.fromEntries(f.task().findings.map(item => [item.localId, item]));
  assert.deepEqual({ boundary: byLocal.boundary.pendingClosure?.lineage, wording: byLocal.wording.pendingClosure?.lineage, wordingRepaired: byLocal.wording.repaired }, { boundary: first.receipt.lineage ?? first.receipt.requestId, wording: second.receipt.requestId, wordingRepaired: true });
  const review = f.brief().review;
  assert.deepEqual({ next: review.next, targets: review.resumeTargets.map(item => item.requestId) }, { next: 'resume', targets: [first.receipt.requestId, second.receipt.requestId] });
});

test('repair is refused while any finding on the record lacks a disposition, and records nothing', async t => {
  // Arrange
  const f = fixture(t);
  const { findings } = await raise(f, ['boundary', 'wording'], { wording: 'minor' });
  const [boundary, wording] = ['boundary', 'wording'].map(local => findings.find(item => item.localId === local));
  await disposeImplement(f, boundary.id);
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired\r\n');
  const revision = f.store.read().revision;

  // Act
  const refused = await f.act({ action: 'repair', findingIds: [boundary.id] }).then(() => null, error => error);

  // Assert
  assert.equal(refused?.code, 'undisposed-findings');
  assert.ok(refused.message.endsWith(`without a disposition: ${wording.id}`), refused.message);
  assert.equal(f.store.read().revision, revision);
  assert.notEqual(f.task().findings.find(item => item.id === boundary.id).repaired, true);
});

test('a run saved before the fresh-gate rule resumes the raising reviewer for a repaired minor finding and repairs before every disposition', async t => {
  // Arrange
  const f = fixture(t);
  asEarlierRelease(f);
  const { lead, findings } = await raise(f, ['wording', 'later'], { wording: 'minor' });
  const wording = findings.find(item => item.localId === 'wording');
  await disposeImplement(f, wording.id);
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired\r\n');

  // Act
  await f.act({ action: 'repair', findingIds: [wording.id] });

  // Assert
  assert.equal('minorClosureAtFreshGate' in f.store.read(), false);
  assert.equal(f.task().findings.find(item => item.id === wording.id).pendingClosure?.requestId, lead.receipt.requestId);
  assert.deepEqual(f.brief().review.resumeTargets.map(item => item.requestId), [lead.receipt.requestId]);
});

test('a resume is refused for unknown, foreign, incomplete, sessionless, superseded, held, malformed and runtime-field requests', async t => {
  // Arrange
  const f = fixture(t, ['task', 'other'].map(id => ({ id, title: id, agreement: { source: 'User', outcome: 'Change both paths correctly' } })));
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  const failed = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { during: () => { throw new Error('Host failed'); } }).then(() => null, error => error);
  const failedId = f.store.read().workers.findLast(worker => worker.status === 'failed').id;
  const resume = (review, agent) => f.dispatch({ kind: 'code', resume: lead.receipt.requestId, ...review }, agent);
  const codes = {};
  const attempt = async (name, work) => { codes[name] = await work().then(() => 'accepted', error => error.code); };

  // Act
  await attempt('unknown', () => resume({ resume: randomUUID() }));
  await attempt('candidates', () => resume({ candidates: [LEAD] }));
  await attempt('both', () => resume({ replaces: lead.receipt.requestId }));
  await attempt('suppliedContinuation', () => resume({ continuation: {}, candidates: [LEAD] }));
  await attempt('suppliedContext', () => resume({ continuationContext: {} }));
  await attempt('kind', () => resume({ kind: 'docs' }));
  await attempt('model', () => resume({ requiredModel: 'gpt-6-astra' }));
  await attempt('foreign', () => f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, {}, 'other'));
  await attempt('incomplete', () => resume({ resume: failedId }));
  let release;
  const paused = new Promise(resolve => { release = resolve; });
  let started;
  const running = new Promise(resolve => { started = resolve; });
  const inFlight = f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', resume: lead.receipt.requestId } }, { runAgent: async options => {
    started();
    await paused;
    return fakeAgent(options);
  } });
  await running;
  await attempt('held', () => resume({}));
  release();
  const first = await inFlight;
  await attempt('superseded', () => resume({}));
  f.store.update(actor, f.store.read().revision, 'fixture-unverified-worker', state => { state.workers.push({ id: randomUUID(), role: 'reviewer', taskId: 'task', host: LEAD.host, session: first.receipt.session, status: 'unverified', writes: [] }); });
  await attempt('unverified', () => f.dispatch({ kind: 'code', resume: first.receipt.requestId }));
  // The receipt, not the worker record, supplies the session a resume continues.
  fs.writeFileSync(lead.receiptFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(lead.receiptFile, 'utf8')), session: null }, null, 2) + '\n');
  await attempt('sessionless', () => resume({}));

  // Assert
  assert.equal(failed?.message, 'Host failed');
  assert.deepEqual(codes, {
    unknown: 'unknown-dispatch', candidates: 'invalid-continuation', both: 'invalid-continuation', suppliedContinuation: 'invalid-continuation', suppliedContext: 'invalid-continuation', kind: 'wrong-review-kind', model: 'model-requirement',
    foreign: 'foreign-dispatch', incomplete: 'incomplete-dispatch', held: 'session-held', superseded: 'superseded-dispatch', unverified: 'session-held', sessionless: 'sessionless-dispatch',
  });
});

test('a session failure is resume-failed without fallback, other failures keep their codes, and unproven termination holds the session', async t => {
  // Arrange
  const f = fixture(t);
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  const resume = agent => f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, agent).then(() => null, error => error);
  let calls = 0;

  // A started host's own failure, after its process tree was reclaimed.
  const hostFailure = (options, message, extra = {}) => {
    options.onProcess(999999);
    throw Object.assign(new Error(message), { descendantsReclaimed: true }, extra);
  };

  // Act
  const lost = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', resume: lead.receipt.requestId } }, { runAgent: options => { calls++; return hostFailure(options, 'No conversation found with that session'); } }).then(() => null, error => error);
  const beforeLaunch = await resume({ during: () => { throw new Error('No trusted executable was found'); } });
  const filesystem = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', resume: lead.receipt.requestId } }, { runAgent: options => hostFailure(options, 'ENOSPC: no space left on device, write', { code: 'ENOSPC', errno: -4055 }) }).then(() => null, error => error);
  const switched = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', resume: lead.receipt.requestId } }, { runAgent: options => ({ ...fakeAgent(options), session: 'another-session' }) }).then(() => null, error => error);
  const drift = await resume({ during: options => fs.writeFileSync(path.join(options.cwd, 'project/subject.txt'), 'edited during the resume\r\n') });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'after\r\n');
  const unproven = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', resume: lead.receipt.requestId } }, { runAgent: options => {
    options.onProcess(999999);
    const error = new Error('The host vanished');
    error.descendantsReclaimed = false;
    throw error;
  } }).then(() => null, error => error);
  const held = await resume({});

  // Assert
  assert.equal(lost?.code, 'resume-failed');
  assert.match(lost.message, new RegExp(`Resuming session ${lead.receipt.session} failed: No conversation found`));
  assert.equal(calls, 1);
  assert.equal(beforeLaunch?.code, undefined);
  assert.equal(beforeLaunch?.message, 'No trusted executable was found');
  assert.equal(filesystem?.code, 'ENOSPC');
  assert.equal(switched?.code, 'resume-failed');
  assert.equal(drift?.code, 'review-input-drift');
  assert.equal(unproven?.code, 'termination-unverified');
  assert.equal(f.store.read().workers.at(-1).status, 'unverified');
  assert.equal(held?.code, 'session-held');
});

const TOOL_FAILURE = 'Failed to create unified exec process: helper_unknown_error: setup refresh had errors';

// A launched reviewer that read nothing because its own tools failed.
function toolFailedAgent(options) {
  const result = fakeAgent(options, { launched: true, status: 'incomplete' });

  return { ...result, output: { ...result.output, toolFailure: TOOL_FAILURE } };
}

const failureRecord = (f, requestId) => JSON.parse(fs.readFileSync(path.join(f.root, '.nightshift/runs/reviews', requestId, 'failure.json'), 'utf8'));

test('a resumed reviewer whose tools fail is resume-failed, and closure routes to a replacement until a later dispatch succeeds', async t => {
  // Arrange
  const f = fixture(t);
  const { lead } = await raiseAndRepair(f);
  const route = () => f.brief().review.resumeTargets.map(target => [target.requestId, target.continue]);
  const routes = { before: route() };

  // Act
  const resumed = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', resume: lead.receipt.requestId } }, { runAgent: toolFailedAgent }).then(() => null, error => error);
  const resumedId = f.store.read().workers.at(-1).id;
  routes.afterResume = route();
  const replacementFailure = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', replaces: lead.receipt.requestId, candidates: [COUNTERPART] } }, { runAgent: () => { throw new RunError('host-start-failed', 'Agent host failed to start: fixture'); } }).then(() => null, error => error.code);
  routes.afterFailedReplacement = route();
  const replacement = await f.dispatch({ kind: 'code', replaces: lead.receipt.requestId, candidates: [COUNTERPART] });
  routes.afterReplacement = route();

  // Assert
  assert.equal(resumed?.code, 'resume-failed');
  assert.match(resumed.message, /The reviewer reported that its tools failed: Failed to create unified exec process/);
  assert.deepEqual({ code: failureRecord(f, resumedId).code, sessionFailed: failureRecord(f, resumedId).sessionFailed }, { code: 'resume-failed', sessionFailed: true });
  assert.equal(replacementFailure, 'host-start-failed');
  assert.deepEqual(routes, {
    before: [[lead.receipt.requestId, 'resume']],
    afterResume: [[lead.receipt.requestId, 'replace']],
    afterFailedReplacement: [[lead.receipt.requestId, 'replace']],
    afterReplacement: [[replacement.receipt.requestId, 'resume']],
  });
});

test('a resume whose session failure is masked by unproven termination still routes closure to a replacement', async t => {
  // Arrange
  const f = fixture(t);
  const { lead } = await raiseAndRepair(f);

  // Act
  const failure = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', resume: lead.receipt.requestId } }, { runAgent: options => {
    options.onProcess(999999);
    return { ...fakeAgent(options), status: 'failed' };
  } }).then(() => null, error => error.code);
  const worker = f.store.read().workers.at(-1);

  // Assert
  assert.deepEqual({ failure, status: worker.status }, { failure: 'termination-unverified', status: 'unverified' });
  assert.deepEqual({ code: failureRecord(f, worker.id).code, sessionFailed: failureRecord(f, worker.id).sessionFailed }, { code: 'termination-unverified', sessionFailed: true });
  assert.deepEqual(f.brief().review.resumeTargets.map(target => target.continue), ['replace']);
});

test('a resume ending in unproven termination before its report was judged routes closure to a replacement on both runner shapes', async t => {
  // Arrange
  const shapes = {
    // The Windows job reports unproven termination as explicit false on the result it returns, as a Claude runner does.
    claudeFailedSession: options => ({ ...fakeAgent(options, { launched: true }), status: 'failed', exit: { descendantsReclaimed: false } }),
    claudeReport: options => ({ ...fakeAgent(options, { launched: true }), exit: { descendantsReclaimed: false } }),
    // A Codex runner throws its own termination error in place of the session's outcome.
    codexThrown: options => {
      options.onProcess(999999);
      throw Object.assign(new RunError('termination-unverified', 'The native host process tree did not provide termination evidence'), { descendantsReclaimed: false });
    },
  };
  const outcomes = {};

  // Act
  for (const [name, runAgent] of Object.entries(shapes)) {
    const f = fixture(t);
    const { lead } = await raiseAndRepair(f);
    const code = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', resume: lead.receipt.requestId } }, { runAgent }).then(() => null, error => error.code);
    const worker = f.store.read().workers.at(-1);
    outcomes[name] = { code, sessionFailed: failureRecord(f, worker.id).sessionFailed, route: f.brief().review.resumeTargets[0].continue };
  }

  // Assert
  for (const name of Object.keys(shapes)) assert.deepEqual(outcomes[name], { code: 'termination-unverified', sessionFailed: true, route: 'replace' }, name);
});

test('closure routes to a replacement when an ended resume launched its host but saved no outcome, and only then', async t => {
  // Arrange
  const f = fixture(t);
  const { lead } = await raiseAndRepair(f);
  const route = () => f.brief().review.resumeTargets[0].continue;
  // A reconciled resumed dispatch of the lead's session, with or without a host process and a saved failure record.
  const resumedWorker = ({ pid, failure }) => {
    const id = randomUUID();
    const directory = `.nightshift/runs/reviews/${id}`;
    if (failure !== undefined) {
      fs.mkdirSync(path.join(f.root, directory), { recursive: true });
      fs.writeFileSync(path.join(f.root, directory, 'failure.json'), failure);
    }
    f.store.update(actor, f.store.read().revision, 'fixture-reconciled-resume', state => {
      state.workers.push({ id, role: 'reviewer', taskId: 'task', status: 'failed', writes: [], artifactDirectory: directory, session: lead.receipt.session, host: LEAD.host, continues: { kind: 'resumed', requestId: lead.receipt.requestId, session: lead.receipt.session }, lineage: lead.receipt.requestId, ...(pid === undefined ? {} : { pid }) });
    });
  };
  const routes = {};

  // Act
  resumedWorker({});
  routes.beforeLaunch = route();
  // A launched resume from an earlier release: its record is honored rather than read as an unsaved outcome.
  resumedWorker({ pid: 999999, failure: JSON.stringify({ requestId: 'earlier-release', attempts: [] }) });
  routes.earlierReleaseRecord = route();
  resumedWorker({ pid: 999999, failure: JSON.stringify({ requestId: 'saved', attempts: [], code: 'review-input-drift', sessionFailed: false }) });
  routes.savedHealthySession = route();
  resumedWorker({ pid: 999999, failure: '{"truncated' });
  routes.unreadableRecord = route();

  const second = fixture(t);
  const raised = await raiseAndRepair(second);
  second.store.update(actor, second.store.read().revision, 'fixture-reconciled-resume', state => {
    state.workers.push({ id: randomUUID(), role: 'reviewer', taskId: 'task', status: 'failed', writes: [], artifactDirectory: `.nightshift/runs/reviews/${randomUUID()}`, session: raised.lead.receipt.session, host: LEAD.host, continues: { kind: 'resumed', requestId: raised.lead.receipt.requestId, session: raised.lead.receipt.session }, lineage: raised.lead.receipt.requestId, pid: 999999 });
  });
  routes.unsavedOutcome = second.brief().review.resumeTargets[0].continue;

  // Assert
  assert.deepEqual(routes, { beforeLaunch: 'resume', earlierReleaseRecord: 'resume', savedHealthySession: 'resume', unreadableRecord: 'replace', unsavedOutcome: 'replace' });
});

test('an artifact write failure in a real runner keeps its operating-system error through a resumed dispatch on both hosts', { skip: process.platform !== 'win32' }, async t => {
  // Arrange
  const f = fixture(t);
  const leads = { claude: await f.dispatch({ kind: 'code', candidates: [LEAD] }), codex: await f.dispatch({ kind: 'code', candidates: [COUNTERPART] }) };
  const inject = artifactFailure(t, 'stderr.txt');
  // The fixture host stays running until the stderr artifact fails as a full disk would, inside an actual Windows job.
  const failingRunner = options => runAgent({
    ...options, executable: process.execPath, commandPrefix: [path.join(__dirname, 'fixtures/runtime-host.cjs')], directProcess: false, timeoutMs: 60000,
    env: { ...(options.env ?? process.env), NIGHTSHIFT_TEST_HOST_MODE: 'timeout' },
    onProcess: pid => {
      options.onProcess(pid);
      inject();
    },
  });
  const failures = {};

  // Act
  for (const [host, lead] of Object.entries(leads)) {
    failures[host] = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', resume: lead.receipt.requestId } }, { runAgent: failingRunner }).then(() => null, error => error);
  }

  // Assert
  for (const host of Object.keys(leads)) assert.equal(failures[host]?.code, 'ENOSPC', host);
  assert.deepEqual(f.store.read().workers.slice(-2).map(worker => worker.status), ['failed', 'failed']);
});

test('controller bookkeeping failures during a resumed dispatch keep their own codes', async t => {
  // Arrange
  const f = fixture(t);
  const continuation = { kind: 'resumed', requestId: randomUUID(), lineage: 'earlier', session: 'earlier-session' };
  const dispatch = hooks => dispatchReview(f.root, { ...f.base, runId: 'run', taskId: 'task', candidates: [LEAD], continuation, ...hooks }, { runAgent: options => fakeAgent(options) }).then(() => null, error => error.code);

  // Act
  const stopped = await dispatch({ onAttempt: () => { throw new RunError('run-stopped', 'The run is stopped'); } });
  const stale = await dispatch({ onFinalizing: () => { throw new RunError('stale-state', 'Another writer changed the run'); } });
  const unattributed = await dispatchReview(f.root, { ...f.base, runId: 'run', taskId: 'task', candidates: [LEAD], continuation }, { runAgent: options => ({ ...fakeAgent(options), session: 'another-session' }) }).then(() => null, error => error.code);

  // Assert
  assert.deepEqual({ stopped, stale, unattributed }, { stopped: 'run-stopped', stale: 'stale-state', unattributed: 'resume-failed' });
});

test('a resume reuses the receipt\'s thread total until a later attempt launches a host on the session', async t => {
  // Arrange
  const f = fixture(t);
  const lead = await f.dispatch({ kind: 'code', candidates: [COUNTERPART] }, { threadTokens: 500 });
  const priors = [];
  const resume = runner => f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', resume: lead.receipt.requestId } }, { runAgent: options => { priors.push(options.priorThreadTokens); return runner(options); } }).then(() => null, error => error.code);

  // Act
  const unlaunched = await resume(() => { throw new RunError('host-start-failed', 'Agent host failed to start: fixture'); });
  const drifted = await resume(options => fakeAgent(options, { launched: true, during: () => fs.writeFileSync(path.join(options.cwd, 'project/subject.txt'), 'edited during the resume\r\n') }));
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'after\r\n');
  await resume(options => fakeAgent(options));

  // Assert
  assert.deepEqual({ unlaunched, drifted }, { unlaunched: 'host-start-failed', drifted: 'review-input-drift' });
  assert.deepEqual(priors, [500, 500, null]);
});

test('a resumed Claude reviewer, chained or not, and a resumed Claude skeptic start from the thread total their receipt recorded', async t => {
  // Arrange
  const f = fixture(t);
  const priors = [];
  const resume = (review, agent) => f.act({ action: 'dispatch', review: { ...f.base, ...review } }, { runAgent: options => { priors.push(options.priorThreadTokens); return fakeAgent(options, agent); } });
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [finding('boundary')], threadTokens: 200 });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const saved = f.task().findings[0];
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [LEAD], findings: [saved] }, { findings: [verdict(saved.id)], threadTokens: 300 });
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: saved.id });

  // Act
  const first = await resume({ kind: 'code', resume: lead.receipt.requestId }, { threadTokens: 350 });
  await resume({ kind: 'code', resume: first.receipt.requestId, dialogue: { findingIds: [saved.id], message: 'Does the boundary fail for zero?' } }, { dimensions: [], threadTokens: 420 });
  await resume({ kind: 'skeptic', resume: skeptic.receipt.requestId, dialogue: { findingIds: [saved.id], message: 'Confirm your verdict' } }, { findings: [verdict(saved.id)], threadTokens: 380 });

  // Assert
  assert.deepEqual({ lead: lead.receipt.threadTokens, first: first.receipt.threadTokens }, { lead: 200, first: 350 });
  assert.deepEqual(priors, [200, 350, 300]);
});
