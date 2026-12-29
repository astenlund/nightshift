'use strict';

// Which finished or stale assessments status offers, and in which order.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { DIMENSIONS, obligationBrief, reviewProgress } = require('../internal/runtime/lifecycle');
const { fresh } = require('../internal/runtime/evidence');
const { assertWaysValid } = require('./fixtures/conditions');
const { COUNTERPART, LEAD, NESTED_DOC, actor, finding, fixture, raise, raiseAndRepair, verdict, withoutChanges, writeNestedDoc } = require('./fixtures/review-run');
const { completeWithDocs, refusalOf } = require('./fixtures/resume-run');

// Raises a docs finding on an open task in its documentation stage and has a skeptic confirm it, ready for an implemented repair.
async function confirmDocsFinding(f, taskId = 'task') {
  const docs = await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs, findings: [finding('guide')] }, taskId);
  await f.act({ action: 'review', taskId, receipt: f.receipt(docs) });
  const claim = f.task(taskId).findings.at(-1);
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [LEAD], findings: [claim] }, { findings: [verdict(claim.id)] }, taskId);
  await f.act({ action: 'validate', taskId, receipt: f.receipt(skeptic), findingId: claim.id });
  await f.act({ action: 'dispose', taskId, findingId: claim.id, disposition: 'implement', reason: 'Required', obligation: { classification: 'required', basis: 'Claim accuracy' } });

  return claim;
}

const codeEntry = f => obligationBrief(f.store.read()).assessmentApplicability.find(item => item.taskId === 'task' && item.kind === 'code');
function evictOriginalInputs(f, result) {
  const cache = new (require('node:sqlite').DatabaseSync)(path.join(f.root, require('../internal/runtime/review-inputs').CACHE_PATH));
  cache.prepare('DELETE FROM inputs WHERE digest=?').run(result.receipt.retainedInputs.digest);
  cache.close();
}

test('the outside-documentation hold still offers an earlier receipt that saw the held path after a newer one that excluded it was imported', async t => {
  // Arrange: as in the earlier-receipt case, with the newer, excluding assessment imported.
  const f = fixture(t);
  await completeWithDocs(f);
  await f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  await f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed after triage\r\n');
  const covering = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [] }, 'task');
  const excluding = await f.dispatch({ kind: 'code', candidates: [LEAD], excludedPaths: ['subject.txt'] });
  await f.act({ action: 'review', receipt: f.receipt(excluding) });

  // Act
  const conditions = obligationBrief(f.store.read()).conditions;

  // Assert: the hold's own rule, which any qualifying imported assessment settles, still offers the receipt that saw the path.
  const hold = conditions.find(entry => entry.ways.some(way => way.operation === 'dispatch' && way.fields.review.artifactPaths?.includes('subject.txt')));
  assert.ok(hold, JSON.stringify(conditions.map(entry => [entry.code, entry.ways[0]])));
  assert.deepEqual(hold.ways[0], { operation: 'review', fields: { taskId: 'task', receipt: f.receipt(covering) } });
});

test('a finished assessment whose inputs changed since it ran is not offered for import', async t => {
  // Arrange: the lead finishes without import, and an edit then changes a file it assessed.
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed after the assessment\r\n');

  // Act
  const ways = obligationBrief(f.store.read()).conditions.flatMap(entry => entry.ways);

  // Assert
  assert.ok(!ways.some(way => way.operation === 'review' && way.fields.receipt === f.receipt(lead)), JSON.stringify(ways));
});

test('a finished assessment whose terminal bookkeeping was interrupted is offered for import once its worker is reconciled', async t => {
  // Arrange: the lead's receipt is saved, but the update that records the worker complete with its receipt path never ran, and the
  // worker was then reconciled with worker-finished.
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  f.store.update(actor, f.store.read().revision, 'fixture-bookkeeping-lost', state => { const worker = state.workers.find(item => item.id === lead.receipt.requestId); delete worker.receipt; worker.status = 'stopped'; });

  // Act
  const listed = obligationBrief(f.store.read()).conditions.find(entry => entry.code === 'review-required' && entry.subject === 'task');

  // Assert
  assert.deepEqual(listed.ways[0], { operation: 'review', fields: { taskId: 'task', receipt: f.receipt(lead) } });
});

test('a reviewer\'s dialogue reply is never offered as a finished assessment to import', async t => {
  // Arrange: the lead is imported with a finding, and the reviewer's dialogue reply about it finishes; a reply is imported with dialogue,
  // which review import refuses.
  const f = fixture(t);
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [finding('boundary')] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const saved = f.task().findings[0];
  const reply = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId, dialogue: { findingIds: [saved.id], message: 'Does the boundary fail for zero?' } }, { dimensions: [] });

  // Act
  const route = require('../internal/runtime/lifecycle').assessmentRoute(Object.assign(f.store.read(), { root: f.root }), 'task', 'code');

  // Assert
  assert.notEqual(route.receipt, f.receipt(reply));
  assert.equal(route.receipt, undefined);
});

test('a skeptic receipt that answers only one of two awaiting findings is offered for that finding alone', async t => {
  // Arrange: a lead raises two findings, and a skeptic assigned only the first finishes without import.
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [finding('first'), finding('second')] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const [first, second] = f.task().findings;
  const one = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [first] }, { findings: [verdict(first.id)] });

  // Act
  const listed = obligationBrief(f.store.read()).conditions.find(entry => entry.code === 'review-required' && entry.subject === 'task');

  // Assert
  assert.deepEqual(listed.ways[0], { operation: 'validate', fields: { taskId: 'task', receipt: f.receipt(one), findingId: first.id } });
  assert.ok(!listed.ways.some(way => way.operation === 'validate' && way.fields.findingId === second.id), JSON.stringify(listed.ways));
  assert.ok(listed.ways.some(way => way.operation === 'dispatch' && way.fields.review.kind === 'skeptic'), JSON.stringify(listed.ways));
});

test('a skeptic receipt partly imported is named for its remaining verdict', async t => {
  // Arrange: a lead raises two findings; one skeptic answers both, and its verdict for the first is imported.
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [finding('first'), finding('second')] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const [first, second] = f.task().findings;
  const both = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [first, second] }, { findings: [verdict(first.id), verdict(second.id)] });
  await f.act({ action: 'validate', receipt: f.receipt(both), findingId: first.id });

  // Act
  const partly = obligationBrief(f.store.read()).conditions.find(entry => entry.code === 'review-required' && entry.subject === 'task');

  // Assert
  assert.deepEqual(partly.ways[0], { operation: 'validate', fields: { taskId: 'task', receipt: f.receipt(both), findingId: second.id } });
});

test('a stale assessment with a finished, unimported fresh one names its import in the message, the entry and the first way', async t => {
  // Arrange: the lead is imported, an edit stales it, the original inputs are evicted, and a fresh lead finishes without import.
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed during review\r\n');
  await f.check();
  evictOriginalInputs(f, lead);
  const fresh = await f.dispatch({ kind: 'code', candidates: [LEAD] });

  // Act
  const advance = await refusalOf(f.act({ action: 'advance' }));
  const entry = obligationBrief(f.store.read()).assessmentApplicability.find(item => item.requestId === lead.receipt.requestId);

  // Assert
  assert.equal(advance.code, 'review-required');
  assert.match(advance.message, new RegExp(`import the finished assessment ${f.receipt(fresh).replace(/[.]/g, '[.]')} with review`));
  assert.match(entry.next, new RegExp(`^Import the finished assessment ${f.receipt(fresh).replace(/[.]/g, '[.]')} with review`));
  assert.deepEqual(advance.conditions[0].ways[0], { operation: 'review', fields: { taskId: 'task', receipt: f.receipt(fresh) } });
});

test('a stale assessment whose applicability call is available names an assessment already in flight in its message, entry and ways', async t => {
  // Arrange: an edit stales the lead while its original inputs are retained, and a fresh reviewer has started on the task.
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed during review\r\n');
  f.store.update(actor, f.store.read().revision, 'fixture-fresh-in-flight', state => { state.workers.push({ id: 'fresh-lead', role: 'reviewer', taskId: 'task', status: 'running', session: null, writes: [], assignment: 'Assess', runnerPid: process.pid }); });

  // Act
  const advance = await refusalOf(f.act({ action: 'advance' }));

  // Assert
  assert.equal(advance.code, 'review-required');
  assert.match(advance.message, /observe worker fresh-lead, the assessment already in flight on task/);
  const entry = obligationBrief(f.store.read()).assessmentApplicability.find(item => item.requestId === lead.receipt.requestId);
  assert.match(entry.next, /^Rerun check "Fixture check" first, then observe worker fresh-lead, the assessment already in flight on task/);
  assert.ok(advance.conditions[0].ways.some(way => way.operation === 'wait' && way.fields.workerId === 'fresh-lead'), JSON.stringify(advance.conditions[0].ways));
  assert.ok(!advance.conditions[0].ways.some(way => way.operation === 'dispatch'), JSON.stringify(advance.conditions[0].ways));
});

test('status and both stale refusals name the applicability call first while one is available, and the fresh assessment once the original inputs are evicted', async t => {
  // Arrange
  const open = fixture(t);
  await open.act({ action: 'start-task' });
  await open.check();
  const openLead = await open.dispatch({ kind: 'code', candidates: [LEAD] });
  await open.act({ action: 'review', receipt: open.receipt(openLead) });
  const done = fixture(t);
  const { lead } = await completeWithDocs(done);

  // Act
  fs.writeFileSync(path.join(open.root, 'subject.txt'), 'changed during review\r\n');
  fs.writeFileSync(path.join(done.root, 'subject.txt'), 'changed after completion\r\n');
  const advance = await refusalOf(open.act({ action: 'advance' }));
  const callFirst = codeEntry(done).next;
  const complete = await refusalOf(done.act({ action: 'complete' }));
  evictOriginalInputs(done, lead);
  const freshFirst = codeEntry(done).next;
  const evicted = await refusalOf(done.act({ action: 'complete' }));

  // Assert
  assert.equal(advance.code, 'review-required');
  // The edit also staled the recorded check, whose rerun the ways put first, so the message opens with it too.
  assert.match(advance.message, new RegExp(`stale on current inputs: rerun check "Fixture check" first, then resume ${openLead.receipt.requestId}, or dispatch its independent replacement if it cannot be resumed, on task for an applicability call`));
  assert.equal(advance.conditions[0].ways[0].operation, 'check');
  // Status's applicability entry phrases the same way forward as the refusals, so it too opens with the stale check.
  assert.match(callFirst, new RegExp(`^Rerun check "Fixture check" first, then resume ${lead.receipt.requestId}, .*with a fresh cumulative assessment as the fallback$`));
  assert.equal(complete.code, 'stale-review');
  assert.match(complete.message, new RegExp(`way forward: rerun check "Fixture check" first, then resume ${lead.receipt.requestId}`));
  assert.match(freshFirst, /^Rerun check "Fixture check" first, then obtain a fresh cumulative assessment covering the changes, since no applicability call is available$/);
  assert.match(evicted.message, /way forward: rerun check "Fixture check" first, then obtain a fresh cumulative assessment/);
});

test('a minor repair whose check was not rerun names the check first in the message and the first way alike', async t => {
  // Arrange: a minor finding is repaired by an edit the check reads, and the check has not been rerun.
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  const { findings } = await raise(f, ['edge'], { edge: 'minor' });
  await f.act({ action: 'dispose', findingId: findings[0].id, disposition: 'implement', reason: 'Worth it', obligation: { classification: 'required', basis: 'The accepted outcome' } });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: [findings[0].id] });

  // Act
  const advance = await refusalOf(f.act({ action: 'advance' }));

  // Assert
  assert.equal(advance.conditions[0].ways[0].operation, 'check', JSON.stringify(advance.conditions[0].ways));
  assert.match(advance.message, /rerun check "Fixture check" first/);
});

test('a fresh assessment finished early is never named as a closure receipt while a closure is still owed', async t => {
  // Arrange: an important and a minor finding are repaired together, and the fresh assessment finishes, unimported, before any closure.
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  const { lead } = await raiseAndRepair(f, ['boundary', 'edge'], { edge: 'minor' });
  const fresh = await f.dispatch({ kind: 'code', candidates: [LEAD] });

  // Act
  const advance = await refusalOf(f.act({ action: 'advance' }));

  // Assert: the closure still comes first, and its sentence calls the fresh receipt no closure receipt.
  assert.equal(advance.conditions[0].ways[0].fields.review?.resume, lead.receipt.requestId, JSON.stringify(advance.conditions[0].ways));
  assert.doesNotMatch(advance.message, new RegExp(`finished closure receipt ${f.receipt(fresh).replace(/[.]/g, '[.]')}`));
});

test('a fresh assessment finished before a closure dispatch is offered for import before and after the closure, and settles the pass', async t => {
  // Arrange: as above, then the raising reviewer is resumed and its complete closure imported.
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  const { lead } = await raiseAndRepair(f, ['boundary', 'edge'], { edge: 'minor' });
  const fresh = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  const ways = () => obligationBrief(f.store.read()).conditions.find(entry => entry.code === 'review-required' && entry.subject === 'task').ways;
  const importsFresh = list => list.some(way => way.operation === 'review' && way.fields.receipt === f.receipt(fresh));

  // Act
  const beforeClosure = ways();
  const closure = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });
  await f.act({ action: 'review', receipt: f.receipt(closure) });
  const afterClosure = ways();
  await f.act({ action: 'review', receipt: f.receipt(fresh) });
  const progress = f.brief().review;

  // Assert: the fresh reviewer examined the repaired state, so the order of the two reports decides nothing.
  assert.ok(importsFresh(beforeClosure), JSON.stringify(beforeClosure));
  assert.ok(importsFresh(afterClosure), JSON.stringify(afterClosure));
  assert.deepEqual({ next: progress.next, freshDue: progress.freshDue }, { next: null, freshDue: [] });
});

test('an important and a minor finding repaired together name the closure first and the fresh assessment after it', async t => {
  // Arrange
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  const { lead } = await raiseAndRepair(f, ['boundary', 'edge'], { edge: 'minor' });

  // Act
  const [listed] = obligationBrief(f.store.read()).conditions.filter(entry => entry.code === 'review-required' && entry.subject === 'task');

  // Assert: each dispatch carries the base the run recorded at its first dispatch.
  const { baseSha } = f.store.read();
  assert.deepEqual(listed.ways, [
    { operation: 'dispatch', fields: { taskId: 'task', review: { kind: 'code', resume: lead.receipt.requestId, baseSha } } },
    { operation: 'dispatch', fields: { taskId: 'task', review: { kind: 'code', baseSha } } },
  ]);
  assertWaysValid(f.root, f.store.read(), obligationBrief(f.store.read()));
});

test('a closure whose raising session a running resume holds names that worker, not another resume the dispatch would refuse', async t => {
  // Arrange: an important finding is repaired, and a resume of its raising reviewer has started and holds the native session.
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  const { lead } = await raiseAndRepair(f, ['boundary']);
  const receipt = JSON.parse(fs.readFileSync(lead.receiptFile, 'utf8'));
  f.store.update(actor, f.store.read().revision, 'fixture-resume-started', state => { state.workers.push({ id: 'holding-resume', role: 'reviewer', taskId: 'task', status: 'starting', session: receipt.session, host: receipt.host, writes: [], assignment: 'Resume for closure', continues: { kind: 'resumed', requestId: lead.receipt.requestId, session: receipt.session, purpose: 'repairs' } }); });

  // Act
  const [listed] = obligationBrief(f.store.read()).conditions.filter(entry => entry.code === 'review-required' && entry.subject === 'task');

  // Assert
  assert.ok(!listed.ways.some(way => way.operation === 'dispatch' && way.fields.review.resume === lead.receipt.requestId), JSON.stringify(listed.ways));
  assert.ok(listed.ways.some(way => way.fields?.workerId === 'holding-resume'), JSON.stringify(listed.ways));
});

test('a repaired minor finding names both dispatches of its pass and offers no applicability call that cannot settle the gate', async t => {
  // Arrange
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  const { lead } = await raiseAndRepair(f, ['boundary'], { boundary: 'minor' });

  // Act
  const advance = await f.act({ action: 'advance' }).then(() => assert.fail('advance was admitted'), error => error);
  const entry = obligationBrief(f.store.read()).assessmentApplicability.find(item => item.requestId === lead.receipt.requestId);

  // Assert
  assert.equal(advance.code, 'review-required');
  assert.doesNotMatch(advance.message, /applicability call on/);
  assert.match(entry.next, /and at the same time obtain a fresh cumulative assessment/);
  const { baseSha } = f.store.read();
  assert.deepEqual(advance.conditions[0].ways.map(way => way.fields.review), [{ kind: 'code', resume: lead.receipt.requestId, baseSha }, { kind: 'code', baseSha }]);
});

test('a docs repair outside the documentation paths names the code assessment\'s applicability call on its stale change', async t => {
  // Arrange
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  await f.act({ action: 'advance' });
  const claim = await confirmDocsFinding(f);

  // Act
  writeNestedDoc(f, '# Guide\r\n\r\nCorrected claim.\r\n');
  await f.act({ action: 'repair', findingIds: [claim.id] });

  // Assert
  const [target] = f.brief().review.freshTargets;
  assert.deepEqual(target.staleChanges, [{ requestId: lead.receipt.requestId, cause: 'changed-inputs', changedPaths: [NESTED_DOC], applicabilityCall: { taskId: 'task', requestId: lead.receipt.requestId, taskIds: ['task'], resume: lead.receipt.requestId, continue: 'resume' } }]);
  // The relevance dispatch the conditions name passes the dispatch request validation, as every other way does.
  const brief = obligationBrief(f.store.read());
  assert.ok(brief.conditions.some(entry => entry.ways.some(way => way.fields?.review?.relevance)), JSON.stringify(brief.conditions.map(entry => entry.ways)));
  assertWaysValid(f.root, f.store.read(), brief);
});

test('a minor docs repair outside the documentation paths names both docs dispatches first in the message and the ways', async t => {
  // Arrange: a minor docs finding is repaired by an edit outside the documentation paths, which also stales the code assessment.
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  await f.act({ action: 'advance' });
  const docs = await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs, findings: [finding('guide', 'minor')] });
  await f.act({ action: 'review', receipt: f.receipt(docs) });
  const claim = f.task().findings.at(-1);
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [LEAD], findings: [claim] }, { findings: [verdict(claim.id)] });
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: claim.id });
  await f.act({ action: 'dispose', findingId: claim.id, disposition: 'implement', reason: 'Worth it', obligation: { classification: 'required', basis: 'Claim accuracy' } });
  writeNestedDoc(f, '# Guide\r\n\r\nCorrected claim.\r\n');
  await f.act({ action: 'repair', findingIds: [claim.id] });

  // Act
  const advance = await refusalOf(f.act({ action: 'advance' }));

  // Assert
  const { baseSha } = f.store.read();
  assert.deepEqual(advance.conditions[0].ways.slice(0, 2).map(way => way.fields.review), [{ kind: 'docs', resume: docs.receipt.requestId, baseSha }, { kind: 'docs', baseSha }]);
  assert.match(advance.message, /by resuming or replacing the reviewers that raised them, and at the same time /);
});

test('a docs repair to the root README leaves the code assessment current and names no fresh code target', async t => {
  // Arrange
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  await f.act({ action: 'advance' });
  const claim = await confirmDocsFinding(f);

  // Act
  fs.writeFileSync(path.join(f.root, 'README.md'), '# Project\r\n\r\nCorrected claim.\r\n');
  await f.act({ action: 'repair', findingIds: [claim.id] });

  // Assert
  assert.deepEqual(f.brief().review.freshTargets, []);
  assert.deepEqual([codeEntry(f).status, codeEntry(f).documentationPaths], ['applicable', ['README.md']]);
});

test('a fresh target covering stale assessments of two lineages names each one\'s applicability call on its owner and latest dispatch', async t => {
  // Arrange
  const f = fixture(t, ['done', 'task'].map(id => ({ id, title: id, agreement: { source: 'User', outcome: 'Change both paths correctly' } })));
  for (const id of ['done', 'task']) {
    await f.act({ action: 'start-task', taskId: id });
    await f.check(id);
  }
  const doneLead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, {}, 'done');
  await f.act({ action: 'review', taskId: 'done', receipt: f.receipt(doneLead) });
  const taskLead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(taskLead) });
  await f.act({ action: 'advance', taskId: 'done' });
  const doneDocs = await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs }, 'done');
  await f.act({ action: 'review', taskId: 'done', receipt: f.receipt(doneDocs) });
  await f.act({ action: 'advance', taskId: 'done' });
  await f.act({ action: 'advance', taskId: 'done', evidence: 'Documented' });
  await f.act({ action: 'advance' });
  const claim = await confirmDocsFinding(f);

  // Act
  writeNestedDoc(f, '# Guide\r\n\r\nCorrected claim.\r\n');
  await f.act({ action: 'repair', findingIds: [claim.id] });

  // Assert
  const targets = f.brief().review.freshTargets;
  assert.deepEqual(withoutChanges(targets), [{ kind: 'code', taskId: 'task', covers: ['task', 'done'], staleAssessments: [taskLead.receipt.requestId, doneLead.receipt.requestId], reopens: false }]);
  assert.deepEqual(targets[0].staleChanges.map(change => change.applicabilityCall), [
    { taskId: 'task', requestId: taskLead.receipt.requestId, taskIds: ['task'], resume: taskLead.receipt.requestId, continue: 'resume' },
    { taskId: 'done', requestId: doneLead.receipt.requestId, taskIds: ['done'], resume: doneLead.receipt.requestId, continue: 'resume' },
  ]);
});

test('a stale code assessment whose commitments changed but whose inputs are otherwise current carries an applicability call', async t => {
  // Arrange
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  await f.act({ action: 'advance' });
  const claim = await confirmDocsFinding(f);
  await f.act({ action: 'repair', findingIds: [claim.id] });

  // Act
  f.store.update(actor, f.store.read().revision, 'fixture-earlier-commitments', state => {
    state.tasks[0].reviews.find(review => review.requestId === lead.receipt.requestId).commitments = { task: { agreement: { source: 'Earlier', outcome: 'Earlier outcome' }, revision: 0 } };
  });

  // Assert
  const [target] = f.brief().review.freshTargets;
  assert.deepEqual(target.staleChanges, [{ requestId: lead.receipt.requestId, cause: 'changed-commitments', changedPaths: null, applicabilityCall: { taskId: 'task', requestId: lead.receipt.requestId, taskIds: ['task'], resume: lead.receipt.requestId, continue: 'resume' } }]);
});

for (const outcome of ['reassess', 'unresolved']) {
  test(`a current ${outcome} answer leaves no applicability call, and one whose inputs since changed leads to a new call`, async t => {
    // Arrange
    const f = fixture(t);
    const { lead } = await completeWithDocs(f);
    fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed after completion\r\n');
    const answered = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId, relevance: { requestId: lead.receipt.requestId, taskIds: ['task'] } }, { applicability: [{ id: 'task', outcome, evidence: 'The interaction needs a new assessment' }] });
    await f.act({ action: 'review', receipt: f.receipt(answered) });

    // Act
    const current = codeEntry(f);
    const refused = await refusalOf(f.act({ action: 'complete' }));
    fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed again after the answer\r\n');
    const drifted = codeEntry(f);

    // Assert
    assert.equal(current.status, outcome);
    assert.match(current.next, /^Rerun check "Fixture check" first, then obtain a fresh cumulative assessment/);
    // The edit also staled the recorded check, whose rerun the ways put first.
    assert.match(refused.message, /way forward: rerun check "Fixture check" first, then obtain a fresh cumulative assessment/);
    assert.deepEqual([drifted.status, drifted.decisionCurrent], [outcome, false]);
    assert.match(drifted.next, new RegExp(`^Rerun check "Fixture check" first, then resume ${answered.receipt.requestId}`));
  });
}

for (const outcome of ['reassess', 'unresolved']) {
  test(`a finished ${outcome} answer whose inputs changed before its import is not recommended for import`, async t => {
    // Arrange: the answer finishes without import, and an edit then changes its inputs.
    const f = fixture(t);
    const { lead } = await completeWithDocs(f);
    fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed after completion\r\n');
    const answered = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId, relevance: { requestId: lead.receipt.requestId, taskIds: ['task'] } }, { applicability: [{ id: 'task', outcome, evidence: 'The interaction needs a fresh look' }] });
    fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed again before the import\r\n');

    // Act
    const entry = codeEntry(f);
    const refused = await refusalOf(f.act({ action: 'complete' }));

    // Assert
    const offered = new RegExp(`import the finished applicability call ${f.receipt(answered).replace(/[.]/g, '[.]')}`, 'i');
    assert.doesNotMatch(entry.next, offered);
    assert.doesNotMatch(refused.message, offered);
  });
}

test('a finished applicability answer whose comparison fails after it is not recommended for import', async t => {
  // Arrange: after an edit, an untracked file the answer then saw is replaced by a directory before the answer is imported.
  const f = fixture(t);
  const { lead } = await completeWithDocs(f);
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed after completion\r\n');
  fs.writeFileSync(path.join(f.root, 'extra.txt'), 'seen by the answer\r\n');
  const answered = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId, relevance: { requestId: lead.receipt.requestId, taskIds: ['task'] } });
  fs.rmSync(path.join(f.root, 'extra.txt'));
  fs.mkdirSync(path.join(f.root, 'extra.txt'));
  fs.writeFileSync(path.join(f.root, 'extra.txt', 'inside.txt'), 'now a directory\r\n');

  // Act
  const entry = codeEntry(f);

  // Assert
  assert.doesNotMatch(entry.next, new RegExp(`import the finished applicability call ${f.receipt(answered).replace(/[.]/g, '[.]')}`, 'i'));
});

test('while the outside-documentation hold is unsettled, a stale code assessment whose changed paths lie in its set carries no applicability call', async t => {
  // Arrange
  const f = fixture(t);
  const { lead } = await completeWithDocs(f);
  await f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  await f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed after triage\r\n');
  const held = codeEntry(f);
  const claim = await confirmDocsFinding(f);

  // Act
  await f.act({ action: 'repair', findingIds: [claim.id] });
  const advance = await refusalOf(f.act({ action: 'advance' }));

  // Assert
  assert.match(held.next, /^Rerun check "Fixture check" first, then obtain a fresh cumulative assessment, since an applicability call cannot settle the outside-documentation hold/);
  // The import that raised the finding reset closing, so status reports the hold judged against the carried baseline directly.
  const closing = obligationBrief(f.store.read()).closing;
  assert.equal(closing.docsReview, undefined);
  assert.deepEqual(closing.outsideDocumentation.changedPaths, ['subject.txt']);
  assert.match(closing.outsideDocumentation.next, /fresh code assessment on one of the tasks task/);
  const [target] = f.brief().review.freshTargets;
  assert.deepEqual(target.staleChanges, [{ requestId: lead.receipt.requestId, cause: 'changed-inputs', changedPaths: ['subject.txt'], applicabilityCall: null }]);
  assert.equal(advance.code, 'review-required');
  // The repaired docs finding owes closure, but the edit also staled the recorded check, which reruns before any reviewer's turn, so the
  // ways and the message open with that rerun and the closure dispatch follows it.
  assert.match(advance.message, /stale on current inputs: rerun check "Fixture check" first, then obtain a fresh cumulative assessment, since an applicability call cannot settle the outside-documentation hold/);
  const ways = advance.conditions[0].ways;
  const closure = ways.findIndex(way => way.operation === 'dispatch' && (way.fields.review.resume ?? way.fields.review.replaces) !== undefined);
  assert.equal(ways[0].operation, 'check', JSON.stringify(ways));
  assert.ok(closure > 0, JSON.stringify(ways));
});

test('status names the applicability call from a read-only probe that leaves the review-input cache unchanged', async t => {
  // Arrange
  const f = fixture(t);
  const { lead } = await completeWithDocs(f);
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed after completion\r\n');
  const file = path.join(f.root, require('../internal/runtime/review-inputs').CACHE_PATH);
  const before = { bytes: fs.readFileSync(file), modified: fs.statSync(file).mtimeMs };

  // Act
  const brief = obligationBrief(f.store.read());
  const refused = await refusalOf(f.act({ action: 'complete' }));

  // Assert
  assert.match(brief.assessmentApplicability.find(item => item.kind === 'code').next, new RegExp(`^Rerun check "Fixture check" first, then resume ${lead.receipt.requestId}`));
  assert.match(refused.message, new RegExp(`way forward: rerun check "Fixture check" first, then resume ${lead.receipt.requestId}`));
  assert.deepEqual({ bytes: fs.readFileSync(file), modified: fs.statSync(file).mtimeMs }, before);
  for (const suffix of ['-journal', '-wal', '-shm']) assert.equal(fs.existsSync(file + suffix), false, suffix);
});

test('under the outside-documentation hold, a governing-spec edit after triage still names the spec reviewer\'s applicability call first', async t => {
  // Arrange
  const governing = 'specs/plan.md';
  const f = fixture(t, [
    { id: 'spec', title: 'Governing artifact', kind: 'spec', agreement: { source: 'User', outcome: 'Assess governing inputs', spec: governing } },
    { id: 'task', title: 'Implementation', agreement: { source: 'User', outcome: 'Implement the accepted behavior', spec: governing, specReviewTaskId: 'spec' } },
  ]);
  fs.mkdirSync(path.join(f.root, 'specs'), { recursive: true });
  fs.writeFileSync(path.join(f.root, governing), '# Original governing input\r\n');
  const original = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: [governing] }, { dimensions: DIMENSIONS.spec }, 'spec');
  await f.act({ action: 'review', taskId: 'spec', receipt: f.receipt(original) });
  await f.act({ action: 'advance', taskId: 'spec' });
  await completeWithDocs(f);
  await f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  await f.act({ action: 'triage', evidence: 'Follow-ups triaged' });

  // Act
  fs.writeFileSync(path.join(f.root, governing), '# Compatibly corrected governing input\r\n');
  const brief = obligationBrief(f.store.read());
  const refused = await refusalOf(f.act({ action: 'complete' }));
  const claim = await confirmDocsFinding(f);
  await f.act({ action: 'repair', findingIds: [claim.id] });
  const targets = f.brief().review.freshTargets;

  // Assert
  assert.deepEqual(brief.closing.docsReview.outsideDocumentation.changedPaths, [governing]);
  const readiness = brief.specReadiness.find(item => item.taskId === 'task');
  assert.match(readiness.cause, /awaits the reviewer's applicability call/);
  assert.match(readiness.next, new RegExp(`^Resume ${original.receipt.requestId}`));
  assert.equal(refused.code, 'spec-review-required');
  assert.match(refused.message, new RegExp(`Resume ${original.receipt.requestId}`));
  const specTarget = targets.find(target => target.kind === 'spec');
  assert.deepEqual(specTarget.staleChanges.map(change => change.applicabilityCall), [{ taskId: 'spec', requestId: original.receipt.requestId, taskIds: ['spec'], resume: original.receipt.requestId, continue: 'resume' }]);
  // The code assessment's change falls under the hold, which only a fresh code assessment or a revert settles.
  assert.deepEqual(targets.find(target => target.kind === 'code').staleChanges.map(change => change.applicabilityCall), [null]);
});

test('in a run of only spec tasks, a governing-spec edit after triage names the fresh whole-spec assessment the hold needs, not an applicability call', async t => {
  // Arrange
  const governing = 'specs/plan.md';
  const f = fixture(t, [{ id: 'spec', title: 'Governing artifact', kind: 'spec', agreement: { source: 'User', outcome: 'Assess governing inputs', spec: governing } }]);
  fs.mkdirSync(path.join(f.root, 'specs'), { recursive: true });
  fs.writeFileSync(path.join(f.root, governing), '# Original governing input\r\n');
  const original = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: [governing] }, { dimensions: DIMENSIONS.spec }, 'spec');
  await f.act({ action: 'review', taskId: 'spec', receipt: f.receipt(original) });
  await f.act({ action: 'advance', taskId: 'spec' });
  await f.act({ action: 'advance', taskId: 'spec', evidence: 'Spec documented' });
  await f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  await f.act({ action: 'triage', evidence: 'Follow-ups triaged' });

  // Act
  fs.writeFileSync(path.join(f.root, governing), '# Compatibly corrected governing input\r\n');
  const brief = obligationBrief(f.store.read());
  const refused = await refusalOf(f.act({ action: 'complete' }));
  // A repair of another kind on the spec task is recorded directly, so its fresh targets judge the stale spec assessment.
  f.store.update(actor, f.store.read().revision, 'fixture-docs-repair', state => { state.tasks[0].lastRepair = { revision: state.revision, kinds: ['docs'] }; });
  const [target] = reviewProgress(f.root, f.store.read(), f.task('spec')).freshTargets;

  // Assert
  const hold = brief.closing.docsReview.outsideDocumentation;
  assert.deepEqual(hold.changedPaths, [governing]);
  assert.match(hold.next, /fresh whole-spec assessment on spec task spec/);
  const entry = brief.assessmentApplicability.find(item => item.taskId === 'spec' && item.kind === 'spec');
  assert.match(entry.next, /^Obtain a fresh cumulative assessment, since an applicability call cannot settle the outside-documentation hold.*fresh whole-spec assessment on spec task spec/);
  assert.equal(refused.code, 'closing-review-required');
  assert.match(refused.message, /fresh whole-spec assessment on spec task spec/);
  assert.deepEqual([target.kind, target.staleChanges.map(change => [change.requestId, change.applicabilityCall])], ['spec', [[original.receipt.requestId, null]]]);
});
