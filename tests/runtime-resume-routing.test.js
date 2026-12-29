'use strict';

// Which reviewers a repair resumes, replaces or makes due, through dialogue turns and closing records.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { CLOSING_TARGET } = require('../internal/runtime/actions');
const { DIMENSIONS, completeAssessment, obligationBrief, reviewGate, reviewProgress } = require('../internal/runtime/lifecycle');
const { RunError, RunStore } = require('../internal/runtime/store');
const { fresh, hash, inventorySnapshot, snapshot } = require('../internal/runtime/evidence');
const { schemaFor } = require('../internal/runtime/review');
const { writeJson } = require('../internal/runtime/artifacts');
const { COUNTERPART, LEAD, actor, finding, fixture, raise, raiseAndRepair, verdict, withoutChanges, writeNestedDoc } = require('./fixtures/review-run');
const { lifecycleFixture, repairLatestFinding, routing, confirmRepair } = require('./fixtures/resume-run');

// Rewrites a collected Claude receipt and its native events consistently, so that only the guard under test can refuse it.
function rewriteReceipt(f, result, edit) {
  const saved = JSON.parse(fs.readFileSync(result.receiptFile, 'utf8'));
  const eventFile = path.join(f.root, saved.eventFile);
  const events = fs.readFileSync(eventFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  edit(saved, events);
  const bytes = events.map(event => JSON.stringify(event)).join('\n') + '\n';
  fs.writeFileSync(eventFile, bytes);
  fs.writeFileSync(result.receiptFile, JSON.stringify({ ...saved, eventHash: hash(Buffer.from(bytes)) }, null, 2) + '\n');
}

test('a replacement receives the reviewer\'s record, inherits its pending closures and continues its lineage', async t => {
  // Arrange
  const f = fixture(t);
  const { lead, findings } = await raiseAndRepair(f);
  const calls = [];

  // Act
  const skepticRefused = await f.dispatch({ kind: 'skeptic', replaces: f.store.read().workers.find(worker => worker.role === 'skeptic').id, candidates: [COUNTERPART] }).then(() => null, error => error.code);
  const replacement = await f.dispatch({ kind: 'code', replaces: lead.receipt.requestId, candidates: [COUNTERPART] }, { calls });
  await f.act({ action: 'review', receipt: f.receipt(replacement) });
  const resumedReplacement = await f.dispatch({ kind: 'code', resume: replacement.receipt.requestId });

  // Assert
  assert.equal(skepticRefused, 'invalid-continuation');
  assert.match(calls[0].prompt, new RegExp(`standing in for the strong lead reviewer of request ${lead.receipt.requestId}`));
  assert.match(calls[0].prompt, /The record of the reviewer you stand in for/);
  assert.equal(calls[0].session, undefined);
  const request = JSON.parse(fs.readFileSync(path.join(path.dirname(replacement.receiptFile), 'request.json'), 'utf8'));
  assert.equal(request.continuationContext.replacedFindings[0].pendingClosure, true);
  assert.deepEqual(request.pendingClosures, [{ id: findings[0].id, localId: 'boundary' }]);
  assert.deepEqual(replacement.receipt.continues, { kind: 'replacement', requestId: lead.receipt.requestId, purpose: 'repairs' });
  assert.equal(replacement.receipt.lineage, lead.receipt.requestId);
  assert.notEqual(replacement.receipt.session, lead.receipt.session);
  assert.equal(f.task().findings.find(item => item.id === findings[0].id).pendingClosure, undefined);
  assert.equal(reviewGate(f.root, f.task(), f.store.read()), false);
  assert.equal(resumedReplacement.receipt.lineage, lead.receipt.requestId);
  assert.equal(resumedReplacement.receipt.session, replacement.receipt.session);
});

test('closures name each pending finding once, and a finding left open is reported again as a finding that replaces its closure', async t => {
  // Arrange
  const f = fixture(t);
  const { lead, findings } = await raiseAndRepair(f);
  const resume = agent => f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, agent);

  // Act
  const missing = await resume({ closures: [] }).then(() => null, error => error);
  const unmatched = await resume({ closures: [{ id: findings[0].id, closed: false, evidence: 'The repair misses one branch' }] }).then(() => null, error => error);
  const open = await resume({ closures: [{ id: findings[0].id, closed: false, evidence: 'The repair misses one branch' }], findings: [finding('boundary')] });
  await f.act({ action: 'review', receipt: f.receipt(open) });

  // Assert
  assert.equal(missing?.code, 'resume-failed');
  assert.match(missing.message, /exactly one closure per finding pending closure/);
  assert.equal(unmatched?.code, 'resume-failed');
  assert.match(unmatched.message, /reported again as finding boundary/);
  const original = f.task().findings.find(item => item.id === findings[0].id);
  assert.equal(original.pendingClosure, undefined);
  assert.equal(original.closures.at(-1).closed, false);
  const reported = f.task().findings.at(-1);
  assert.deepEqual(reported.relatedTo, [findings[0].id]);
  assert.equal(reviewGate(f.root, f.task(), f.store.read()), false);
});

test('a clean fresh assessment after a repair does not stand in for the raising reviewer\'s closure', async t => {
  // Arrange
  const f = fixture(t);
  const { lead, findings } = await raiseAndRepair(f);

  // Act
  const fresh = await f.dispatch({ kind: 'code', candidates: [COUNTERPART] });
  await f.act({ action: 'review', receipt: f.receipt(fresh) });
  const blocked = reviewGate(f.root, f.task(), f.store.read());
  const progress = f.brief().review;
  const resumed = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });
  await f.act({ action: 'review', receipt: f.receipt(resumed) });
  const second = await f.dispatch({ kind: 'code', candidates: [COUNTERPART] });
  await f.act({ action: 'review', receipt: f.receipt(second) });

  // Assert
  assert.equal(blocked, false);
  assert.deepEqual({ next: progress.next, targets: progress.resumeTargets.map(item => item.requestId) }, { next: 'resume', targets: [lead.receipt.requestId] });
  assert.equal(f.task().findings.find(item => item.id === findings[0].id).pendingClosure, undefined);
  assert.equal(reviewGate(f.root, f.task(), f.store.read()), true);
});

test('pending closure survives an incomplete report, a dialogue reply, re-validation and a later disposition, and a report imported after a file change ends it', async t => {
  // Arrange
  const f = fixture(t);
  const { lead, findings } = await raiseAndRepair(f);
  const id = findings[0].id;
  const pending = () => f.task().findings.find(item => item.id === id).pendingClosure?.lineage;

  // Act
  const incomplete = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, { status: 'incomplete' });
  await f.act({ action: 'review', receipt: f.receipt(incomplete) });
  const afterIncomplete = pending();
  const dialogue = await f.dispatch({ kind: 'code', resume: incomplete.receipt.requestId, dialogue: { findingIds: [id], message: 'The skeptic asks whether the repair covers both branches' } }, { dimensions: [] });
  await f.act({ action: 'dialogue', receipt: f.receipt(dialogue) });
  const afterDialogue = pending();
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [f.task().findings.find(item => item.id === id)] }, { findings: [verdict(id)] });
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: id });
  const afterValidation = pending();
  await f.act({ action: 'dispose', findingId: id, disposition: 'implement', reason: 'Still required', obligation: { classification: 'required', basis: 'The accepted outcome' } });
  const afterDisposition = pending();
  const listed = obligationBrief(f.store.read()).next[0].unresolvedFindings.find(item => item.id === id).pendingClosure;
  const stale = await f.dispatch({ kind: 'code', resume: dialogue.receipt.requestId });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed before import\r\n');
  await f.act({ action: 'review', receipt: f.receipt(stale) });

  // Assert
  for (const lineage of [afterIncomplete, afterDialogue, afterValidation, afterDisposition]) assert.equal(lineage, lead.receipt.requestId);
  assert.equal(pending(), undefined);
  assert.equal(f.task().findings.find(item => item.id === id).dialogue[0].position, 'maintain');
  assert.equal(listed, true);
});

test('after a repair batch the resume set names only the raising reviewer, and the docs review the code repair made stale is due a fresh assessment', async t => {
  // Arrange
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  await f.act({ action: 'advance' });
  const docs = await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs });
  await f.act({ action: 'review', receipt: f.receipt(docs) });

  // Act
  const lightBeforeRepair = obligationBrief(f.store.read(), f.root, { verifyFreshness: false }).next[0].review;
  const { lead: second } = await raiseAndRepair(f);
  const progress = f.brief().review;
  const light = obligationBrief(f.store.read(), f.root, { verifyFreshness: false }).next[0].review;

  // Assert
  assert.equal(progress.next, 'resume');
  assert.deepEqual(progress.resumeTargets.map(item => [item.requestId, item.reason]), [[second.receipt.requestId, 'pending-closure']]);
  assert.deepEqual(withoutChanges(progress.freshTargets), [{ kind: 'docs', taskId: 'task', covers: ['task'], staleAssessments: [docs.receipt.requestId], reopens: false }]);
  assert.equal(progress.freshTargets[0].staleChanges[0].requestId, docs.receipt.requestId);
  assert.equal(progress.freshTargets[0].staleChanges[0].cause, 'changed-inputs');
  const staleChange = () => f.brief().review.freshTargets[0].staleChanges[0];
  const docsReview = state => state.tasks[0].reviews.find(review => review.requestId === docs.receipt.requestId);
  const recorded = structuredClone(docsReview(f.store.read()));
  f.store.update(f.store.read().controller, f.store.read().revision, 'fixture-unestablished', state => { docsReview(state).contextSnapshot.digest = 'damaged'; });
  // A comparison that cannot be established is reconciled, never settled by an applicability call.
  assert.deepEqual(staleChange(), { requestId: docs.receipt.requestId, cause: 'unestablished', changedPaths: null, applicabilityCall: null });
  const current = inventorySnapshot(f.root, recorded.contextSnapshot.excludedPaths, recorded.contextSnapshot.includedPaths);
  f.store.update(f.store.read().controller, f.store.read().revision, 'fixture-commitments', state => {
    Object.assign(docsReview(state), { snapshot: current, contextSnapshot: current });
    docsReview(state).commitments = { task: { agreement: { source: 'Earlier', outcome: 'Earlier outcome' }, revision: 0 } };
  });
  // The replaced snapshots no longer match the retained original inputs, so no preserving answer could be recorded.
  assert.deepEqual(staleChange(), { requestId: docs.receipt.requestId, cause: 'changed-commitments', changedPaths: null, applicabilityCall: null });
  assert.ok(progress.freshTargets[0].staleChanges[0].changedPaths.length > 0);
  // A lightweight brief evaluates no freshness, so it lists the closures owed and marks the fresh targets unevaluated.
  assert.deepEqual({ targets: light.resumeTargets.map(item => item.requestId), fresh: withoutChanges(light.freshTargets) }, { targets: [second.receipt.requestId], fresh: 'reconcile at acceptance' });
  assert.deepEqual(lightBeforeRepair.freshTargets, []);
});

test('a completed task\'s stale review of another kind is due a fresh assessment on the open task that covers it, not a resume, through the re-validation of a repaired finding', async t => {
  // Arrange
  const f = fixture(t, ['done', 'task'].map(id => ({ id, title: id, agreement: { source: 'User', outcome: 'Change both paths correctly' } })));
  await f.check('done');
  const doneLead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, {}, 'done');
  await f.act({ action: 'review', taskId: 'done', receipt: f.receipt(doneLead) });
  await f.act({ action: 'advance', taskId: 'done' });
  const doneDocs = await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs }, 'done');
  await f.act({ action: 'review', taskId: 'done', receipt: f.receipt(doneDocs) });
  await f.act({ action: 'advance', taskId: 'done' });
  await f.act({ action: 'advance', taskId: 'done', evidence: 'Documented' });
  const targets = () => {
    const review = f.brief().review;
    return { resume: review.resumeTargets.map(item => [item.requestId, item.taskId, item.reason]), fresh: withoutChanges(review.freshTargets) };
  };

  // Act
  const { lead, findings } = await raiseAndRepair(f);
  const afterRepair = targets();
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [f.task().findings.find(item => item.id === findings[0].id)] }, { findings: [verdict(findings[0].id)] });
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: findings[0].id });
  const afterRevalidation = targets();

  // Assert
  // The finished task's code lead is the repaired kind, which the raising reviewer reassesses cumulatively. Its docs review has nothing
  // to close, and a docs review dispatched on the open task covers the finished task, so resuming its reviewer would reopen it needlessly.
  const expected = { resume: [[lead.receipt.requestId, 'task', 'pending-closure']], fresh: [{ kind: 'docs', taskId: 'task', covers: ['done'], staleAssessments: [doneDocs.receipt.requestId], reopens: false }] };
  assert.deepEqual(afterRepair, expected);
  assert.equal(f.task().findings.find(item => item.id === findings[0].id).repaired, false);
  assert.deepEqual(afterRevalidation, expected);
  assert.equal(f.task('done').status, 'complete');
});

test('a docs repair makes a fresh code assessment due where it made the code assessment stale', async t => {
  // Arrange
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  await f.act({ action: 'advance' });
  const docs = await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs, findings: [finding('readme')] });
  await f.act({ action: 'review', receipt: f.receipt(docs) });
  const claim = f.task().findings.at(-1);
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [LEAD], findings: [claim] }, { findings: [verdict(claim.id)] });
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: claim.id });
  await f.act({ action: 'dispose', findingId: claim.id, disposition: 'implement', reason: 'Required', obligation: { classification: 'required', basis: 'Claim accuracy' } });

  // Act
  writeNestedDoc(f, '# Guide\r\n\r\nCorrected claim.\r\n');
  await f.act({ action: 'repair', findingIds: [claim.id] });

  // Assert
  assert.deepEqual(f.brief().review.resumeTargets.map(item => [item.requestId, item.reason]), [[docs.receipt.requestId, 'pending-closure']]);
  assert.deepEqual(withoutChanges(f.brief().review.freshTargets), [{ kind: 'code', taskId: 'task', covers: ['task'], staleAssessments: [lead.receipt.requestId], reopens: false }]);
});

test('the resume set leaves out a later lead of the repaired kind, which the raising reviewer\'s reassessment covers', async t => {
  // Arrange
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  const { lead, findings } = await raise(f);
  await f.act({ action: 'dispose', findingId: findings[0].id, disposition: 'implement', reason: 'Required outcome', obligation: { classification: 'required', basis: 'The accepted outcome' } });
  const later = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(later) });

  // Act
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: [findings[0].id] });

  // Assert
  assert.equal(fresh(f.root, f.task().reviews.find(review => review.requestId === later.receipt.requestId).snapshot), false);
  assert.deepEqual(f.brief().review.resumeTargets.map(item => [item.requestId, item.reason]), [[lead.receipt.requestId, 'pending-closure']]);
});

test('the resume set leaves out an assessment imported after the repair that a later edit made stale', async t => {
  // Arrange
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  const { lead } = await raiseAndRepair(f);
  const docs = await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs });
  await f.act({ action: 'review', receipt: f.receipt(docs) });

  // Act
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'edited after the repair\r\n');

  // Assert
  assert.equal(fresh(f.root, f.task().reviews.find(review => review.requestId === docs.receipt.requestId).snapshot), false);
  assert.deepEqual(f.brief().review.resumeTargets.map(item => [item.requestId, item.reason]), [[lead.receipt.requestId, 'pending-closure']]);
});

test('a covering assessment that several tasks\' gates read is due one fresh assessment', async t => {
  // Arrange
  const f = fixture(t, ['done', 'task'].map(id => ({ id, title: id, agreement: { source: 'User', outcome: 'Change both paths correctly' } })));
  await f.check('done');
  const doneLead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, {}, 'done');
  await f.act({ action: 'review', taskId: 'done', receipt: f.receipt(doneLead) });
  await f.act({ action: 'advance', taskId: 'done' });
  const doneDocs = await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs }, 'done');
  await f.act({ action: 'review', taskId: 'done', receipt: f.receipt(doneDocs) });
  await f.act({ action: 'advance', taskId: 'done' });
  await f.act({ action: 'advance', taskId: 'done', evidence: 'Documented' });
  await f.act({ action: 'start-task' });
  await f.check();
  const covering = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(covering) });
  await f.act({ action: 'advance' });
  const docs = await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs, findings: [finding('readme')] });
  await f.act({ action: 'review', receipt: f.receipt(docs) });
  const claim = f.task().findings.at(-1);
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [LEAD], findings: [claim] }, { findings: [verdict(claim.id)] });
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: claim.id });
  await f.act({ action: 'dispose', findingId: claim.id, disposition: 'implement', reason: 'Required', obligation: { classification: 'required', basis: 'Claim accuracy' } });

  // Act
  writeNestedDoc(f, '# Guide\r\n\r\nCorrected claim.\r\n');
  await f.act({ action: 'repair', findingIds: [claim.id] });

  // Assert
  assert.deepEqual(f.store.read().tasks.find(item => item.id === 'task').reviews.find(review => review.requestId === covering.receipt.requestId).coveredTaskIds, ['done', 'task']);
  assert.deepEqual(f.brief().review.resumeTargets.map(item => [item.requestId, item.taskId, item.reason]), [[docs.receipt.requestId, 'task', 'pending-closure']]);
  assert.deepEqual(withoutChanges(f.brief().review.freshTargets), [{ kind: 'code', taskId: 'task', covers: ['task', 'done'], staleAssessments: [covering.receipt.requestId], reopens: false }]);
});

test('a finished applicability answer about a covered task is offered for that task, judged by that task\'s own commitments', async t => {
  // Arrange: done completes; task's covering assessment then covers both; an edit makes it stale, and an applicability call asking only
  // about done finishes on task's lineage without import.
  const f = fixture(t, ['done', 'task'].map(id => ({ id, title: id, agreement: { source: 'User', outcome: `Change both paths correctly for ${id}` } })));
  await f.check('done');
  const doneLead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, {}, 'done');
  await f.act({ action: 'review', taskId: 'done', receipt: f.receipt(doneLead) });
  await f.act({ action: 'advance', taskId: 'done' });
  const doneDocs = await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs }, 'done');
  await f.act({ action: 'review', taskId: 'done', receipt: f.receipt(doneDocs) });
  await f.act({ action: 'advance', taskId: 'done' });
  await f.act({ action: 'advance', taskId: 'done', evidence: 'Documented' });
  await f.act({ action: 'start-task' });
  await f.check();
  const covering = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(covering) });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed after the covering assessment\r\n');
  const answer = await f.dispatch({ kind: 'code', resume: covering.receipt.requestId, relevance: { requestId: covering.receipt.requestId, taskIds: ['done'] } });

  // Act
  const entry = obligationBrief(f.store.read()).assessmentApplicability.find(item => item.taskId === 'done' && item.requestId === covering.receipt.requestId);

  // Assert
  assert.ok(entry, JSON.stringify(obligationBrief(f.store.read()).assessmentApplicability.map(item => [item.taskId, item.requestId, item.status])));
  assert.match(entry.next, new RegExp(`import the finished applicability call ${f.receipt(answer).replace(/[.]/g, '[.]')} with review`, 'i'));
});

test('a finished applicability answer about a covered task is not offered once the owner\'s governing spec changed after it', async t => {
  // Arrange: as above, with task governed by a root Markdown spec; after done's answer finishes, that spec changes.
  const f = fixture(t, [
    { id: 'done', title: 'done', agreement: { source: 'User', outcome: 'Change both paths correctly for done' } },
    { id: 'task', title: 'task', agreement: { source: 'User', outcome: 'Change both paths correctly for task', spec: 'GUIDE.md' } },
  ]);
  fs.writeFileSync(path.join(f.root, 'GUIDE.md'), '# Guide\r\n');
  await f.check('done');
  const doneLead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, {}, 'done');
  await f.act({ action: 'review', taskId: 'done', receipt: f.receipt(doneLead) });
  await f.act({ action: 'advance', taskId: 'done' });
  const doneDocs = await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs }, 'done');
  await f.act({ action: 'review', taskId: 'done', receipt: f.receipt(doneDocs) });
  await f.act({ action: 'advance', taskId: 'done' });
  await f.act({ action: 'advance', taskId: 'done', evidence: 'Documented' });
  await f.act({ action: 'start-task' });
  await f.check();
  const covering = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(covering) });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed after the covering assessment\r\n');
  const answer = await f.dispatch({ kind: 'code', resume: covering.receipt.requestId, relevance: { requestId: covering.receipt.requestId, taskIds: ['done'] } });
  fs.writeFileSync(path.join(f.root, 'GUIDE.md'), '# Guide, changed after the answer\r\n');

  // Act
  const entry = obligationBrief(f.store.read()).assessmentApplicability.find(item => item.taskId === 'done' && item.requestId === covering.receipt.requestId);

  // Assert: the answer, stale against the spec the gate reads, is not the recommended import.
  assert.ok(entry, JSON.stringify(obligationBrief(f.store.read()).assessmentApplicability.map(item => [item.taskId, item.requestId, item.status])));
  assert.doesNotMatch(entry.next, new RegExp(`import the finished applicability call ${f.receipt(answer).replace(/[.]/g, '[.]')}`, 'i'));
});

test('another kind\'s stale review stays due a fresh assessment after the raising finding is re-validated, refuted and closed, until one is imported', async t => {
  // Arrange
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  const initial = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(initial) });
  await f.act({ action: 'advance' });
  const docs = await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs });
  await f.act({ action: 'review', receipt: f.receipt(docs) });
  const raised = await raiseAndRepair(f);
  const id = raised.findings[0].id;
  const targets = () => {
    const review = f.brief().review;
    return { resume: review.resumeTargets.map(item => item.requestId), fresh: review.freshTargets.map(item => item.staleAssessments) };
  };

  // Act
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [f.task().findings.find(item => item.id === id)] }, { findings: [verdict(id, 'refuted')] });
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: id });
  await f.act({ action: 'dispose', findingId: id, disposition: 'refuted', reason: 'The repaired input no longer shows the failure' });
  const resumed = await f.dispatch({ kind: 'code', resume: raised.lead.receipt.requestId });
  await f.act({ action: 'review', receipt: f.receipt(resumed) });
  const afterClosure = targets();
  const freshDocs = await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs });
  await f.act({ action: 'review', receipt: f.receipt(freshDocs) });

  // Assert
  assert.equal(f.task().findings.find(item => item.id === id).pendingClosure, undefined);
  assert.deepEqual(afterClosure, { resume: [], fresh: [[docs.receipt.requestId]] });
  assert.deepEqual(targets(), { resume: [], fresh: [] });
});

test('a later code repair makes a fresh docs assessment due where it changed a continued docs review\'s inputs', async t => {
  // Arrange
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  const initial = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(initial) });
  await f.act({ action: 'advance' });
  const docs = await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs });
  await f.act({ action: 'review', receipt: f.receipt(docs) });
  const raised = await raiseAndRepair(f);
  const docsResumed = await f.dispatch({ kind: 'docs', resume: docs.receipt.requestId }, { dimensions: DIMENSIONS.docs });
  await f.act({ action: 'review', receipt: f.receipt(docsResumed) });
  const leadResumed = await f.dispatch({ kind: 'code', resume: raised.lead.receipt.requestId }, { findings: [finding('adjacent')] });
  await f.act({ action: 'review', receipt: f.receipt(leadResumed) });
  const adjacent = f.task().findings.at(-1);
  const fresh = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(fresh) });
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [adjacent] }, { findings: [verdict(adjacent.id)] });
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: adjacent.id });
  await f.act({ action: 'dispose', findingId: adjacent.id, disposition: 'implement', reason: 'Required outcome', obligation: { classification: 'required', basis: 'The accepted outcome' } });

  // Act
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired again\r\n');
  await f.act({ action: 'repair', findingIds: [adjacent.id] });
  const progress = f.brief().review;

  // Assert
  // The resumed reviewer already answered for its repairs, so the next fresh reviewer checks the repair of what it raised.
  assert.deepEqual(progress.resumeTargets, []);
  assert.deepEqual(withoutChanges(progress.freshTargets), [{ kind: 'docs', taskId: 'task', covers: ['task'], staleAssessments: [docs.receipt.requestId], reopens: false }]);
  assert.deepEqual(progress.freshDue, ['code']);
});

test('a docs repair makes a fresh code assessment due where it changed a continued code review\'s inputs', async t => {
  // Arrange
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  const raised = await raiseAndRepair(f);
  const leadResumed = await f.dispatch({ kind: 'code', resume: raised.lead.receipt.requestId });
  await f.act({ action: 'review', receipt: f.receipt(leadResumed) });
  const docs = await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs, findings: [finding('readme')] });
  await f.act({ action: 'review', receipt: f.receipt(docs) });
  const claim = f.task().findings.at(-1);
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [LEAD], findings: [claim] }, { findings: [verdict(claim.id)] });
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: claim.id });
  await f.act({ action: 'dispose', findingId: claim.id, disposition: 'implement', reason: 'Required', obligation: { classification: 'required', basis: 'Claim accuracy' } });

  // Act
  writeNestedDoc(f, '# Guide\r\n\r\nCorrected claim.\r\n');
  await f.act({ action: 'repair', findingIds: [claim.id] });

  // Assert
  assert.deepEqual(f.brief().review.resumeTargets.map(item => [item.requestId, item.reason]), [[docs.receipt.requestId, 'pending-closure']]);
  assert.deepEqual(withoutChanges(f.brief().review.freshTargets), [{ kind: 'code', taskId: 'task', covers: ['task'], staleAssessments: [raised.lead.receipt.requestId], reopens: false }]);
  // No fresh code assessment has seen the code repair, so no applicability call can settle the gate.
  assert.deepEqual(f.brief().review.freshTargets[0].staleChanges.map(change => change.applicabilityCall), [null]);
});

test('a code repair makes a fresh docs assessment due where it outdated an incomplete docs report', async t => {
  // Arrange
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  const initial = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(initial) });
  await f.act({ action: 'advance' });
  const docs = await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs, status: 'incomplete' });
  await f.act({ action: 'review', receipt: f.receipt(docs) });

  // Act
  const { lead } = await raiseAndRepair(f);

  // Assert
  assert.equal(f.task().reviews.find(review => review.requestId === docs.receipt.requestId).status, 'incomplete');
  assert.deepEqual(f.brief().review.resumeTargets.map(item => [item.requestId, item.reason]), [[lead.receipt.requestId, 'pending-closure']]);
  assert.deepEqual(withoutChanges(f.brief().review.freshTargets), [{ kind: 'docs', taskId: 'task', covers: ['task'], staleAssessments: [docs.receipt.requestId], reopens: false }]);
});

test('a docs repair makes a fresh code assessment due where it outdated an incomplete code report', async t => {
  // Arrange
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { status: 'incomplete' });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const docs = await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs, findings: [finding('readme')] });
  await f.act({ action: 'review', receipt: f.receipt(docs) });
  const claim = f.task().findings.at(-1);
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [LEAD], findings: [claim] }, { findings: [verdict(claim.id)] });
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: claim.id });
  await f.act({ action: 'dispose', findingId: claim.id, disposition: 'implement', reason: 'Required', obligation: { classification: 'required', basis: 'Claim accuracy' } });

  // Act
  writeNestedDoc(f, '# Guide\r\n\r\nCorrected claim.\r\n');
  await f.act({ action: 'repair', findingIds: [claim.id] });

  // Assert
  assert.deepEqual(f.brief().review.resumeTargets.map(item => [item.requestId, item.reason]), [[docs.receipt.requestId, 'pending-closure']]);
  assert.deepEqual(withoutChanges(f.brief().review.freshTargets), [{ kind: 'code', taskId: 'task', covers: ['task'], staleAssessments: [lead.receipt.requestId], reopens: false }]);
  // An incomplete assessment is no complete fresh one, so no applicability call can settle it.
  assert.deepEqual(f.brief().review.freshTargets[0].staleChanges.map(change => change.applicabilityCall), [null]);
});

test('a resumed dispatch keeps its reserved session when its host fails with unproven termination', async t => {
  // Arrange
  const f = fixture(t);
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  let offered;

  // Act
  const failure = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', resume: lead.receipt.requestId } }, { runAgent: options => {
    offered = options.onSession;
    options.onProcess(999999);
    throw Object.assign(new Error('The host stopped responding'), { descendantsReclaimed: false });
  } }).then(() => null, error => error.code);
  const unresolved = f.store.read().workers.at(-1);
  const retry = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }).then(() => 'accepted', error => error.code);

  // Assert
  assert.equal(offered, undefined);
  assert.equal(failure, 'termination-unverified');
  assert.deepEqual({ session: unresolved.session, status: unresolved.status }, { session: lead.receipt.session, status: 'unverified' });
  assert.equal(retry, 'session-held');
});

test('a resumed worker reconciled as complete without a receipt does not supersede the dispatch whose receipt it continued', async t => {
  // Arrange
  const f = fixture(t);
  const { lead } = await raiseAndRepair(f);
  await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', resume: lead.receipt.requestId } }, { runAgent: options => {
    options.onProcess(999999);
    throw Object.assign(new Error('The host stopped responding'), { descendantsReclaimed: false });
  } }).then(() => null, error => error.code);
  const unverified = f.store.read().workers.at(-1);

  // Act
  await f.act({ action: 'worker-finished', workerId: unverified.id, status: 'complete', evidence: 'The process tree was confirmed ended after the attempt' });
  const target = f.brief().review.resumeTargets[0]?.requestId;
  const resumed = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });
  await f.act({ action: 'review', receipt: f.receipt(resumed) });

  // Assert
  assert.equal(target, lead.receipt.requestId);
  assert.equal(resumed.receipt.session, lead.receipt.session);
  assert.equal(f.task().findings[0].pendingClosure, undefined);
});

test('a dispatch whose final bookkeeping failed after its receipt was written can still be resumed to close its findings', async t => {
  // Arrange
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  const original = RunStore.prototype.update;
  let injected = false;
  t.mock.method(RunStore.prototype, 'update', function (actor, revision, kind, change) {
    return original.call(this, actor, revision, kind, state => {
      change(state);
      // A worker's progress writes no revision, so its completion is recorded by the dispatch's one finishing update.
      if (!injected && kind === 'dispatch-finished' && state.workers.at(-1)?.status === 'complete') {
        injected = true;
        throw new RunError('store-unavailable', 'Injected failure while recording the completed worker');
      }
    });
  });
  const failed = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [finding('boundary')] }).then(() => null, error => error.code);
  t.mock.restoreAll();
  const worker = f.store.read().workers.at(-1);
  await f.act({ action: 'review', receipt: `${worker.artifactDirectory}/receipt.json` });
  const claim = f.task().findings[0];
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [claim] }, { findings: [verdict(claim.id)] });
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: claim.id });
  await f.act({ action: 'dispose', findingId: claim.id, disposition: 'implement', reason: 'Required outcome', obligation: { classification: 'required', basis: 'The accepted outcome' } });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: [claim.id] });
  await f.check();

  // Act
  const target = f.brief().review.resumeTargets[0]?.requestId;
  const resumed = await f.dispatch({ kind: 'code', resume: worker.id });
  await f.act({ action: 'review', receipt: f.receipt(resumed) });
  const fresh = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(fresh) });

  // Assert
  assert.deepEqual({ failed, injected, status: worker.status }, { failed: 'store-unavailable', injected: true, status: 'failed' });
  assert.equal(target, worker.id);
  assert.deepEqual({ host: resumed.receipt.host, model: resumed.receipt.model }, { host: LEAD.host, model: LEAD.model });
  assert.equal(f.task().findings.find(item => item.id === claim.id).pendingClosure, undefined);
  assert.equal(reviewGate(f.root, f.task(), f.store.read()), true);
});

for (const [name, content] of [['a partial', '{\r\n  "requestId": "'], ['an empty', '']]) {
  test(`${name} receipt left by an interrupted write is no receipt, so status and the earlier dispatch's resume keep working`, async t => {
    // Arrange
    const f = fixture(t);
    const { lead } = await raiseAndRepair(f);
    await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', resume: lead.receipt.requestId } }, { runAgent: options => {
      options.onProcess(999999);
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', errno: -4055, descendantsReclaimed: true });
    } }).then(() => null, error => error.code);
    const interrupted = f.store.read().workers.at(-1);
    fs.writeFileSync(path.join(f.root, interrupted.artifactDirectory, 'receipt.json'), content);

    // Act
    const target = f.brief().review.resumeTargets[0]?.requestId;
    const resumed = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });
    await f.act({ action: 'review', receipt: f.receipt(resumed) });

    // Assert
    assert.equal(interrupted.status, 'failed');
    assert.equal(target, lead.receipt.requestId);
    assert.equal(f.task().findings[0].pendingClosure, undefined);
  });
}

test('an artifact write that fails leaves neither a partial file nor its temporary sibling, and keeps the earlier version whole', t => {
  // Arrange
  const parent = path.resolve(__dirname, '../.tmp/resume-tests');
  fs.mkdirSync(parent, { recursive: true });
  const directory = fs.mkdtempSync(path.join(parent, 'artifact-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'receipt.json');
  writeJson(file, { version: 1 });
  const original = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (target, content, ...rest) => {
    original(target, String(content).slice(0, 5), ...rest);
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', errno: -4055 });
  });

  // Act
  const failure = (() => { try { writeJson(file, { version: 2 }); return null; } catch (error) { return error.code; } })();
  t.mock.restoreAll();

  // Assert
  assert.equal(failure, 'ENOSPC');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { version: 1 });
  assert.deepEqual(fs.readdirSync(directory), ['receipt.json']);
});

test('a skeptic is assigned each finding\'s claim, not the saved record with its validation snapshot', async t => {
  // Arrange
  const f = fixture(t);
  const { skeptic } = await raise(f);
  const saved = f.task().findings[0];
  const calls = [];

  // Act
  const turn = await f.dispatch({ kind: 'skeptic', resume: skeptic.receipt.requestId, dialogue: { findingIds: [saved.id], message: 'Confirm your verdict' } }, { findings: [verdict(saved.id)], calls });
  const request = JSON.parse(fs.readFileSync(path.join(path.dirname(turn.receiptFile), 'request.json'), 'utf8'));

  // Assert
  assert.ok(saved.validation.snapshot.digest);
  assert.deepEqual(Object.keys(request.findings[0]).sort(), ['basis', 'consequence', 'evidence', 'id', 'localId', 'relatedTo', 'required', 'severity', 'surfaces']);
  assert.equal(calls[0].prompt.includes(saved.validation.snapshot.digest), false);
});

test('dialogue turns relay between the reviewer and the skeptic, through resumes or replacements, and record each reply', async t => {
  // Arrange
  const f = fixture(t);
  const { lead, skeptic, findings } = await raise(f);
  const id = findings[0].id;
  const message = 'The skeptic doubts that the boundary fails for negative inputs';
  const calls = [];

  // Act
  const reply = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId, dialogue: { findingIds: [id], message } }, { dimensions: [], positions: [{ id, position: 'revise', evidence: 'It fails only for zero' }], calls });
  const asReview = await f.act({ action: 'review', receipt: f.receipt(reply) }).then(() => null, error => error.code);
  await f.act({ action: 'dialogue', receipt: f.receipt(reply) });
  const answer = await f.dispatch({ kind: 'skeptic', resume: skeptic.receipt.requestId, dialogue: { findingIds: [id], message: 'The reviewer revised the finding to zero inputs' } }, { findings: [verdict(id)], calls });
  const asDialogue = await f.act({ action: 'dialogue', receipt: f.receipt(answer) }).then(() => null, error => error.code);
  await f.act({ action: 'validate', receipt: f.receipt(answer), findingId: id });
  const leadStandIn = await f.dispatch({ kind: 'code', replaces: reply.receipt.requestId, candidates: [COUNTERPART], dialogue: { findingIds: [id], message: 'Confirm the revised scope' } }, { dimensions: [], calls });
  await f.act({ action: 'dialogue', receipt: f.receipt(leadStandIn) });
  const skepticStandIn = await f.dispatch({ kind: 'skeptic', replaces: answer.receipt.requestId, candidates: [LEAD], dialogue: { findingIds: [id], message: 'Confirm the verdict on the revised scope' } }, { findings: [verdict(id)], calls });
  await f.act({ action: 'validate', receipt: f.receipt(skepticStandIn), findingId: id });
  const other = await f.dispatch({ kind: 'code', candidates: [COUNTERPART] }, { findings: [finding('elsewhere')] });
  await f.act({ action: 'review', receipt: f.receipt(other) });
  const foreign = await f.dispatch({ kind: 'code', resume: other.receipt.requestId, dialogue: { findingIds: [id], message } }, { dimensions: [] }).then(() => null, error => error.code);

  // Assert
  assert.match(calls[0].prompt, /This is a dialogue turn, not a new assessment/);
  assert.ok(calls[0].prompt.includes(message));
  assert.deepEqual(calls[0].schema, schemaFor('code'));
  assert.equal(asReview, 'dialogue-receipt');
  assert.equal(asDialogue, 'dialogue-receipt-required');
  assert.match(calls[2].prompt, /standing in for the strong lead reviewer/);
  assert.match(calls[2].prompt, /It fails only for zero/);
  assert.equal(calls[3].session, undefined);
  const recorded = f.task().findings.find(item => item.id === id);
  assert.deepEqual(recorded.dialogue.map(entry => [entry.role, entry.position ?? entry.verdict]), [['reviewer', 'revise'], ['skeptic', 'confirmed'], ['reviewer', 'maintain'], ['skeptic', 'confirmed']]);
  assert.equal(recorded.validation.requestId, skepticStandIn.receipt.requestId);
  assert.equal(recorded.disposition, null);
  assert.equal(foreign, 'foreign-finding');
});

test('a repair needs the skeptic\'s proposal, which a dialogue turn supplies when the controller implements against a refutation', async t => {
  // Arrange
  const f = fixture(t);
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [finding('boundary')] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const id = f.task().findings[0].id;
  const missing = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [f.task().findings[0]] }, { findings: [verdict(id, 'confirmed', '')] }).then(() => null, error => error);
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [f.task().findings[0]] }, { findings: [verdict(id, 'refuted')] });
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: id });
  await f.act({ action: 'dispose', findingId: id, disposition: 'implement', reason: 'The controller repairs the boundary anyway' });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired\r\n');

  // Act
  const refused = await f.act({ action: 'repair', findingIds: [id] }).then(() => null, error => error.code);
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'after\r\n');
  const proposal = await f.dispatch({ kind: 'skeptic', resume: skeptic.receipt.requestId, dialogue: { findingIds: [id], message: 'The controller will repair anyway; propose the approach' } }, { findings: [verdict(id, 'refuted', 'Guard the zero input before the branch')] });
  await f.act({ action: 'validate', receipt: f.receipt(proposal), findingId: id });
  await f.act({ action: 'dispose', findingId: id, disposition: 'implement', reason: 'The controller repairs the boundary anyway' });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: [id] });

  // Assert
  assert.equal(missing?.code, 'invalid-request');
  assert.match(missing.message, /repairProposal/);
  assert.equal(refused, 'repair-proposal-required');
  const repaired = f.task().findings[0];
  assert.equal(repaired.validation.repairProposal, 'Guard the zero input before the branch');
  assert.equal(repaired.repaired, true);
  assert.equal(repaired.pendingClosure.lineage, lead.receipt.requestId);
});

test('a confirmed verdict without a repair proposal, as an earlier release recorded it, is refused at import and by the transition', async t => {
  // Arrange
  const f = fixture(t);
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [finding('boundary')] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const claim = f.task().findings[0];
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [LEAD], findings: [claim] }, { findings: [verdict(claim.id)] });
  const withoutProposal = findings => findings.map(({ repairProposal, ...rest }) => rest);
  rewriteReceipt(f, skeptic, (receipt, events) => {
    receipt.findings = withoutProposal(receipt.findings);
    const result = events.find(event => event.type === 'result');
    result.structured_output.findings = withoutProposal(result.structured_output.findings);
  });
  const direct = lifecycleFixture(t, [{ id: 'code', title: 'Code', agreement: { source: 'User', outcome: 'Accepted behavior' } }]);
  direct.review('code', direct.assessment('code', ['code'], { findings: [finding('boundary')] }));
  const directClaim = direct.task('code').findings[0];

  // Act
  const imported = await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: claim.id }).then(() => null, error => error.code);
  const transitioned = (() => { try { direct.act({ action: 'validate', taskId: 'code', findingId: directClaim.id, validation: { session: 'skeptic', attributionVerified: true, verdict: 'confirmed', evidence: 'Reproduced', snapshot: snapshot(direct.root, ['src.js']) } }); return null; } catch (error) { return error.code; } })();

  // Assert
  assert.equal(imported, 'missing-repair-proposal');
  assert.equal(transitioned, 'missing-repair-proposal');
  assert.equal(f.task().findings[0].validation, null);
});

test('a resumed receipt whose native result comes from another session is refused at import', async t => {
  // Arrange
  const f = fixture(t);
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const resumed = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });
  rewriteReceipt(f, resumed, (receipt, events) => {
    receipt.session = 'another-session';
    for (const event of events) event.session_id = 'another-session';
  });

  // Act
  const refused = await f.act({ action: 'review', receipt: f.receipt(resumed) }).then(() => null, error => error);

  // Assert
  assert.equal(refused?.code, 'unattributed-review');
  assert.match(refused.message, /session it resumed/);
});

test('a reviewer\'s dialogue reply is imported as receipt maintenance without a new engineering claim', async t => {
  // Arrange
  const f = fixture(t);
  const { lead, findings } = await raise(f);
  const id = findings[0].id;
  const reply = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId, dialogue: { findingIds: [id], message: 'The skeptic asks whether both branches fail' } }, { dimensions: [] });
  const claim = f.store.read().controllerClaim;
  const unavailable = { nativeOwner: () => { throw new Error('Maintenance must not require native controller inspection'); } };

  // Act
  await f.act({ action: 'dialogue', receipt: f.receipt(reply) }, unavailable);
  const engineering = await f.act({ action: 'start-task' }, unavailable).then(() => null, error => error.code);

  // Assert
  assert.equal(f.task().findings.find(item => item.id === id).dialogue[0].position, 'maintain');
  assert.deepEqual(f.store.read().controllerClaim, claim);
  assert.equal(engineering, 'controller-claim-required');
});

test('a resumed reviewer\'s finding waits for the fresh report of its pass, then takes validation, disposition and repair, and settling it leaves nothing due', async t => {
  // Arrange
  const f = fixture(t);
  const { lead } = await raiseAndRepair(f);
  const resumed = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, { findings: [finding('adjacent')] });
  await f.act({ action: 'review', receipt: f.receipt(resumed) });
  const adjacent = f.task().findings.at(-1);
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [adjacent] }, { findings: [verdict(adjacent.id)] });
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: adjacent.id });

  const alone = f.brief().review.next;
  const fresh = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(fresh) });

  // Act
  const undecided = f.brief().review.next;
  await f.act({ action: 'dispose', findingId: adjacent.id, disposition: 'implement', reason: 'Worth doing', obligation: { classification: 'optional', basis: 'Within the repair authority' } });
  const repairFirst = f.brief().review.next;
  await f.act({ action: 'dispose', findingId: adjacent.id, disposition: 'skip', reason: 'An accepted tradeoff', obligation: { classification: 'optional', basis: 'Within the repair authority' } });
  const settled = f.brief().review;

  // Assert
  assert.equal(alone, 'fresh-assessment');
  assert.equal(undecided, 'validate-and-dispose');
  assert.equal(repairFirst, 'repair');
  assert.deepEqual({ next: settled.next, freshDue: settled.freshDue }, { next: null, freshDue: [] });
  assert.equal(reviewGate(f.root, f.task(), f.store.read()), true);
});

test('a continued assessment satisfies no gate or coverage condition, while fresh and earlier-release assessments do', t => {
  // Arrange
  const code = { id: 'code', title: 'Code', agreement: { source: 'User', outcome: 'Accepted behavior' } };
  const later = { id: 'later', title: 'Later code', requires: ['code'], agreement: { source: 'User', outcome: 'Later behavior' } };
  const spec = { id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Accepted behavior', spec: 'spec.md' } };
  const f = lifecycleFixture(t, [code, later, spec]);
  const gate = id => reviewGate(f.root, f.task(id), f.store.read());
  const fresh = f.assessment('code', ['code']);
  const results = {};

  // Act
  results.earlierRelease = completeAssessment(fresh);
  results.continuedShape = completeAssessment({ ...fresh, continues: { kind: 'replacement', requestId: 'earlier' } });
  f.check('code');
  f.review('code', f.continued('code', ['code']));
  results.codeContinued = gate('code');
  f.review('code', f.assessment('code', ['code']));
  results.codeFresh = gate('code');
  f.review('spec', f.continued('spec', ['spec']));
  results.specContinued = gate('spec');
  f.review('spec', f.assessment('spec', ['spec']));
  results.specFresh = gate('spec');
  f.act({ action: 'advance', taskId: 'code' });
  f.review('code', f.continued('docs', ['code']));
  results.docsContinued = (() => { try { f.act({ action: 'advance', taskId: 'code' }); return 'advanced'; } catch (error) { return error.code; } })();
  f.review('code', f.assessment('docs', ['code']));
  f.act({ action: 'advance', taskId: 'code' });
  f.act({ action: 'advance', taskId: 'code', evidence: 'Documented' });
  f.act({ action: 'start-task', taskId: 'later' });
  f.check('later');
  f.write('src.js', 'module.exports = 2;\n');
  f.check('later');
  f.check('code');
  f.review('later', f.continued('code', ['code', 'later']));
  results.coveredContinued = gate('code');
  f.review('later', f.assessment('code', ['code', 'later']));
  results.coveredFresh = gate('code');

  // Assert
  assert.deepEqual(results, { earlierRelease: true, continuedShape: false, codeContinued: false, codeFresh: true, specContinued: false, specFresh: true, docsContinued: 'docs-review-required', coveredContinued: false, coveredFresh: true });
});

test('a code repair that leaves the governing spec unchanged does not name the continued spec reviewer', t => {
  // Arrange
  const code = { id: 'code', title: 'Code', agreement: { source: 'User', outcome: 'Accepted behavior' } };
  const spec = { id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Accepted behavior', spec: 'spec.md' } };
  const f = lifecycleFixture(t, [code, spec]);
  f.review('spec', f.continued('spec', ['spec']));
  f.check('code');
  f.review('code', f.assessment('code', ['code'], { findings: [finding('boundary')] }));
  const claim = f.task('code').findings[0];
  f.act({ action: 'validate', taskId: 'code', findingId: claim.id, validation: { session: 'code-skeptic', attributionVerified: true, verdict: 'confirmed', evidence: 'Reproduced', repairProposal: 'Guard the boundary', snapshot: snapshot(f.root, ['src.js']) } });
  f.act({ action: 'dispose', taskId: 'code', findingId: claim.id, disposition: 'implement', reason: 'Required', obligation: { classification: 'required', basis: 'The accepted outcome' } });

  // Act
  f.write('src.js', 'module.exports = 2;\n');
  f.act({ action: 'repair', taskId: 'code', findingIds: [claim.id] });
  const progress = reviewProgress(f.root, f.store.read(), f.task('code'));

  // Assert
  assert.deepEqual(progress.resumeTargets.map(item => [item.taskId, item.reason]), [['code', 'pending-closure']]);
});

test('a docs review does not count while a repaired docs finding awaits its reviewer\'s closure, even when it is fresh and clean', t => {
  // Arrange
  const f = lifecycleFixture(t, [{ id: 'code', title: 'Code', agreement: { source: 'User', outcome: 'Accepted behavior' } }]);
  f.check('code');
  f.review('code', f.assessment('code', ['code']));
  f.act({ action: 'advance', taskId: 'code' });
  f.review('code', f.assessment('docs', ['code'], { findings: [finding('claim')] }));
  const docsFinding = f.task('code').findings.at(-1);
  f.act({ action: 'validate', taskId: 'code', findingId: docsFinding.id, validation: { session: 'docs-skeptic', attributionVerified: true, verdict: 'confirmed', evidence: 'The claim is stale', repairProposal: 'Restate the claim', snapshot: snapshot(f.root, ['src.js']) } });
  f.act({ action: 'dispose', taskId: 'code', findingId: docsFinding.id, disposition: 'implement', reason: 'Required', obligation: { classification: 'required', basis: 'Claim accuracy' } });
  f.write('.nightshift/BUGS.md', '# Bugs\n\nRestated claim.\n');
  f.act({ action: 'repair', taskId: 'code', findingIds: [docsFinding.id] });
  const attempt = () => { try { f.act({ action: 'advance', taskId: 'code' }); return 'advanced'; } catch (error) { return error.code; } };

  // Act
  f.review('code', f.assessment('docs', ['code']));
  const codeCurrentBeforeClosure = reviewGate(f.root, f.task('code'), f.store.read());
  const beforeClosure = attempt();
  f.review('code', f.continued('docs', ['code'], { lineage: docsFinding.raisedBy.lineage, closures: [{ id: docsFinding.id, closed: true, evidence: 'The claim is restated' }] }));
  f.review('code', f.assessment('docs', ['code']));
  const afterClosure = attempt();

  // Assert
  // The backlog repair leaves the code assessment current; the pending closure withholds the fresh, clean docs review.
  assert.equal(codeCurrentBeforeClosure, true);
  assert.equal(beforeClosure, 'docs-review-required');
  assert.equal(afterClosure, 'advanced');
});

test('a code assessment that stays current through a backlog-only docs repair is not a resume target', t => {
  // Arrange
  const f = lifecycleFixture(t, [{ id: 'code', title: 'Code', agreement: { source: 'User', outcome: 'Accepted behavior' } }]);
  f.check('code');
  f.review('code', f.assessment('code', ['code']));
  const lead = f.task('code').reviews.at(-1);
  f.act({ action: 'advance', taskId: 'code' });
  f.review('code', f.assessment('docs', ['code'], { findings: [finding('claim')] }));
  const claim = f.task('code').findings.at(-1);
  f.act({ action: 'validate', taskId: 'code', findingId: claim.id, validation: { session: 'docs-skeptic', attributionVerified: true, verdict: 'confirmed', evidence: 'The claim is stale', repairProposal: 'Restate the claim', snapshot: snapshot(f.root, ['src.js']) } });
  f.act({ action: 'dispose', taskId: 'code', findingId: claim.id, disposition: 'implement', reason: 'Required', obligation: { classification: 'required', basis: 'Claim accuracy' } });
  f.write('.nightshift/BUGS.md', '# Bugs\n\nRestated claim.\n');
  f.act({ action: 'repair', taskId: 'code', findingIds: [claim.id] });

  // Act
  f.review('code', f.continued('docs', ['code'], { lineage: claim.raisedBy.lineage, closures: [{ id: claim.id, closed: true, evidence: 'The claim is restated' }] }));
  f.review('code', f.assessment('docs', ['code']));
  const progress = reviewProgress(f.root, f.store.read(), f.task('code'));

  // Assert
  // The repair left the code assessment's inputs changed, but only on a backlog path, which a code assessment ignores.
  assert.equal(fresh(f.root, lead.snapshot), false);
  assert.equal(reviewGate(f.root, f.task('code'), f.store.read()), true);
  assert.deepEqual(progress.resumeTargets, []);
});

test('a completed task\'s stale review that no open task can cover is due a fresh assessment on that task, marked as reopening it', t => {
  // Arrange
  const f = lifecycleFixture(t, [{ id: 'done', title: 'Done', agreement: { source: 'User', outcome: 'Accepted behavior' } }, { id: 'lore', title: 'Lore', kind: 'lore', agreement: { source: 'User', outcome: 'Accepted retrospective' } }]);
  f.check('done');
  f.review('done', f.assessment('code', ['done']));
  f.act({ action: 'advance', taskId: 'done' });
  f.review('done', f.assessment('docs', ['done']));
  const doneDocs = f.task('done').reviews.at(-1);
  f.act({ action: 'advance', taskId: 'done' });
  f.act({ action: 'advance', taskId: 'done', evidence: 'Documented' });
  f.review('lore', f.assessment('code', ['lore'], { findings: [finding('proposal')] }));
  const claim = f.task('lore').findings[0];
  f.act({ action: 'validate', taskId: 'lore', findingId: claim.id, validation: { session: 'lore-skeptic', attributionVerified: true, verdict: 'confirmed', evidence: 'Reproduced', repairProposal: 'Narrow the proposal', snapshot: snapshot(f.root, ['src.js']) } });
  f.act({ action: 'dispose', taskId: 'lore', findingId: claim.id, disposition: 'implement', reason: 'Required', obligation: { classification: 'required', basis: 'The accepted outcome' } });

  // Act
  f.write('src.js', 'module.exports = 2;\n');
  f.act({ action: 'repair', taskId: 'lore', findingIds: [claim.id] });
  const progress = reviewProgress(f.root, f.store.read(), f.task('lore'));

  // Assert
  // A lore task shares no cumulative assessment, so only a docs review dispatched on the finished task itself can cover its stale gate.
  assert.equal(f.task('done').status, 'complete');
  assert.deepEqual(progress.resumeTargets.map(item => [item.taskId, item.reason]), [['lore', 'pending-closure']]);
  assert.deepEqual(withoutChanges(progress.freshTargets), [{ kind: 'docs', taskId: 'done', covers: ['done'], staleAssessments: [doneDocs.requestId], reopens: true }]);
});

test('the closing record and the triage baseline accept only fresh assessments, and closing findings pending closure survive record replacement', t => {
  // Arrange
  const f = lifecycleFixture(t, [{ id: 'code', title: 'Code', agreement: { source: 'User', outcome: 'Accepted behavior' } }]);
  f.check('code');
  f.review('code', f.assessment('code', ['code']));
  f.act({ action: 'advance', taskId: 'code' });
  f.review('code', f.assessment('docs', ['code']));
  f.act({ action: 'advance', taskId: 'code' });
  f.act({ action: 'advance', taskId: 'code', evidence: 'Documented' });
  f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  f.write('.nightshift/BUGS.md', '# Bugs\n\nTracked follow-up.\n');
  const firstBaseline = f.store.read().closing.docs.baseline.digest;
  const outcomes = {};
  // Importing a review reopens its task, so a completed run never reaches triage with a continued review as its only fresh one;
  // the state is seeded directly to show the baseline test refuses it while accepting the same assessment when fresh.
  const seed = review => f.store.update(actor, f.store.read().revision, 'fixture-task-assessment', state => { state.tasks[0].reviews.push({ ...review, revision: state.revision + 1 }); });

  // Act
  seed(f.continued('code', ['code']));
  f.act({ action: 'triage', evidence: 'A later follow-up triaged' });
  outcomes.baselineKept = f.store.read().closing.docs.baseline.digest === firstBaseline;
  seed(f.assessment('code', ['code']));
  f.act({ action: 'triage', evidence: 'Triaged after a fresh assessment' });
  outcomes.baselineMoved = f.store.read().closing.docs.baseline.digest !== firstBaseline;
  f.review(CLOSING_TARGET, f.continued('docs', ['code']));
  outcomes.continuedClosing = (() => { try { f.act({ action: 'complete' }); return 'complete'; } catch (error) { return error.code; } })();
  f.review(CLOSING_TARGET, f.assessment('docs', ['code'], { findings: [finding('date-order')] }));
  const closingFinding = f.store.read().closing.docs.findings.at(-1);
  f.act({ action: 'validate', taskId: CLOSING_TARGET, findingId: closingFinding.id, validation: { session: 'closing-skeptic', attributionVerified: true, verdict: 'confirmed', evidence: 'Dates are out of order', repairProposal: 'Order the entries by date', snapshot: snapshot(f.root, ['.nightshift/BUGS.md']) } });
  f.act({ action: 'dispose', taskId: CLOSING_TARGET, findingId: closingFinding.id, disposition: 'implement', reason: 'Required', obligation: { classification: 'required', basis: 'Backlog conventions' } });
  f.write('.nightshift/BUGS.md', '# Bugs\n\nTracked follow-up, dated.\n');
  f.act({ action: 'repair', taskId: CLOSING_TARGET, findingIds: [closingFinding.id] });
  // A closing repair reopens no task, so it resumes only the reviewer that raised the repaired finding.
  outcomes.closingTargets = obligationBrief(f.store.read()).closing.docsReview.review.resumeTargets.map(item => [item.taskId, item.reason]);
  f.act({ action: 'triage', evidence: 'Triage recorded again' });
  outcomes.carriedByTriage = f.store.read().closing.docs.findings.some(item => item.id === closingFinding.id && item.pendingClosure);
  f.act({ action: 'retrospective', evidence: 'A new retrospective' });
  outcomes.carriedByReset = obligationBrief(f.store.read()).closing.carriedFindings;
  // With no closing record to fail first, completion names the carried finding itself.
  outcomes.pendingAfterReset = (() => { try { f.act({ action: 'complete' }); return 'complete'; } catch (error) { return error.code; } })();
  f.act({ action: 'triage', evidence: 'Triaged after the reset' });
  outcomes.restored = f.store.read().closing.docs.findings.some(item => item.id === closingFinding.id && item.pendingClosure);
  outcomes.refused = (() => { try { f.act({ action: 'complete' }); return 'complete'; } catch (error) { return error.code; } })();
  const lineage = closingFinding.raisedBy.lineage;
  f.review(CLOSING_TARGET, f.continued('docs', ['code'], { lineage, closures: [{ id: closingFinding.id, closed: true, evidence: 'Dates are ordered' }] }));
  outcomes.closedButContinued = (() => { try { f.act({ action: 'complete' }); return 'complete'; } catch (error) { return error.code; } })();
  f.review(CLOSING_TARGET, f.assessment('docs', ['code']));
  outcomes.completed = f.act({ action: 'complete' }).status;

  // Assert
  assert.deepEqual(outcomes, { baselineKept: true, baselineMoved: true, continuedClosing: 'closing-review-unresolved', closingTargets: [[CLOSING_TARGET, 'pending-closure']], carriedByTriage: true, carriedByReset: [closingFinding.id], pendingAfterReset: 'closure-pending', restored: true, refused: 'closing-review-unresolved', closedButContinued: 'closing-review-unresolved', completed: 'complete' });
  assert.equal(f.store.read().closing.docs.findings.find(item => item.id === closingFinding.id).pendingClosure, undefined);
});

test('a repaired minor finding of a spec task goes to its reviewer and to a fresh whole-spec assessment', t => {
  // Arrange
  const f = lifecycleFixture(t, [{ id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Accepted behavior', spec: 'spec.md' } }]);
  f.review('spec', f.assessment('spec', ['spec'], { findings: [finding('wording', 'minor')] }));

  // Act
  const repaired = repairLatestFinding(f, 'spec', 'spec.md', '# Spec\n\nReworded.\n');
  const route = routing(obligationBrief(f.store.read()).next.find(item => item.id === 'spec').review);
  confirmRepair(f, 'spec', 'spec', ['spec'], repaired);
  f.review('spec', f.assessment('spec', ['spec']));

  // Assert
  assert.deepEqual({ lineage: repaired.pendingClosure?.lineage, route }, { lineage: repaired.raisedBy.lineage, route: { next: 'resume', resumeTargets: ['pending-closure'], freshDue: ['spec'] } });
  assert.equal(reviewGate(f.root, f.task('spec'), f.store.read()), true);
});

test('a repaired minor finding of the closing record holds completion until its reviewer and a fresh closing review have reported', t => {
  // Arrange
  const f = lifecycleFixture(t, [{ id: 'code', title: 'Code', agreement: { source: 'User', outcome: 'Accepted behavior' } }]);
  f.check('code');
  f.review('code', f.assessment('code', ['code']));
  f.act({ action: 'advance', taskId: 'code' });
  f.review('code', f.assessment('docs', ['code']));
  f.act({ action: 'advance', taskId: 'code' });
  f.act({ action: 'advance', taskId: 'code', evidence: 'Documented' });
  f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  f.write('.nightshift/BUGS.md', '# Bugs\n\nTracked follow-up.\n');
  f.review(CLOSING_TARGET, f.assessment('docs', ['code'], { findings: [finding('wording', 'minor')] }));
  const attempt = () => { try { return f.act({ action: 'complete' }).status; } catch (error) { return error.code; } };

  // Act
  const repaired = repairLatestFinding(f, CLOSING_TARGET, '.nightshift/BUGS.md', '# Bugs\n\nTracked follow-up, reworded.\n');
  const route = routing(obligationBrief(f.store.read()).closing.docsReview.review);
  const beforeClosure = attempt();
  confirmRepair(f, CLOSING_TARGET, 'docs', ['code'], repaired);
  const beforeFresh = attempt();
  f.review(CLOSING_TARGET, f.assessment('docs', ['code']));
  const afterFresh = attempt();

  // Assert
  assert.deepEqual({ lineage: repaired.pendingClosure?.lineage, route, beforeClosure, beforeFresh, afterFresh }, { lineage: repaired.raisedBy.lineage, route: { next: 'resume', resumeTargets: ['pending-closure'], freshDue: ['docs'] }, beforeClosure: 'closing-review-unresolved', beforeFresh: 'closing-review-unresolved', afterFresh: 'complete' });
});

test('a raising docs reviewer answering an undisposed closing finding on changed inputs records the answer and adds no other field', t => {
  // Arrange
  const f = lifecycleFixture(t, [{ id: 'code', title: 'Code', agreement: { source: 'User', outcome: 'Accepted behavior' } }]);
  f.check('code');
  f.review('code', f.assessment('code', ['code']));
  f.act({ action: 'advance', taskId: 'code' });
  f.review('code', f.assessment('docs', ['code']));
  f.act({ action: 'advance', taskId: 'code' });
  f.act({ action: 'advance', taskId: 'code', evidence: 'Documented' });
  f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  f.write('.nightshift/BUGS.md', '# Bugs\n\nTracked follow-up.\n');
  f.review(CLOSING_TARGET, f.assessment('docs', ['code'], { findings: [finding('wording', 'minor')] }));
  const raised = f.store.read().closing.docs.findings.at(-1);
  const fingerprint = JSON.stringify(Object.keys(raised).sort());

  // Act
  f.write('.nightshift/BUGS.md', '# Bugs\n\nTracked follow-up, reworded early.\n');
  const raising = raised.raisedBy.requestId;
  f.review(CLOSING_TARGET, f.continued('docs', ['code'], { lineage: raised.raisedBy.lineage, continues: { kind: 'resumed', requestId: raising, session: `${raising}-session` }, closures: [{ id: raised.id, closed: false, evidence: 'Still holds on the edited entry' }] }));
  const answered = f.store.read().closing.docs.findings.find(item => item.id === raised.id);

  // Assert
  assert.equal(answered.closures.length, 1);
  assert.equal(answered.closures[0].inputsChanged, true);
  assert.equal(JSON.stringify(Object.keys(answered).filter(key => key !== 'closures').sort()), JSON.stringify(JSON.parse(fingerprint).filter(key => key !== 'closures')), 'the answer adds no other field to the finding');
});

test('a repaired minor closing finding is carried across a replaced closing record and still holds completion until a fresh closing review', t => {
  // Arrange
  // A run of one lore task has no docs gate, so only the closing record can require a docs-kind assessment of the repair.
  const f = lifecycleFixture(t, [{ id: 'lore', title: 'Lore', kind: 'lore', agreement: { source: 'User', outcome: 'Accepted retrospective' } }]);
  f.act({ action: 'start-task', taskId: 'lore' });
  f.act({ action: 'advance', taskId: 'lore', evidence: 'The requested retrospective is recorded' });
  f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  f.write('.nightshift/BUGS.md', '# Bugs\n\nTracked follow-up.\n');
  f.review(CLOSING_TARGET, f.assessment('docs', ['lore'], { findings: [finding('wording', 'minor')] }));
  const repaired = repairLatestFinding(f, CLOSING_TARGET, '.nightshift/BUGS.md', '# Bugs\n\nTracked follow-up, reworded.\n');
  const attempt = () => { try { return f.act({ action: 'complete' }).status; } catch (error) { return error.code; } };

  // Act
  // An incomplete closing review has not seen the repair; then a clean lore assessment fresh against the whole inventory lets the
  // re-recorded triage take a new baseline.
  f.review(CLOSING_TARGET, f.assessment('docs', ['lore'], { status: 'incomplete' }));
  f.review('lore', f.assessment('code', ['lore']));
  f.act({ action: 'triage', evidence: 'Triage recorded again' });
  const carried = f.store.read().closing.docs.findings.find(item => item.id === repaired.id);
  const route = routing(obligationBrief(f.store.read()).closing.docsReview.review);
  confirmRepair(f, CLOSING_TARGET, 'docs', ['lore'], repaired);
  const beforeFresh = attempt();
  f.review(CLOSING_TARGET, f.assessment('docs', ['lore']));
  const afterFresh = attempt();

  // Assert
  assert.deepEqual({ carried: Boolean(carried?.repaired), route, beforeFresh, afterFresh }, { carried: true, route: { next: 'resume', resumeTargets: ['pending-closure'], freshDue: ['docs'] }, beforeFresh: 'closing-review-unresolved', afterFresh: 'complete' });
});

test('a run does not complete on a closing review of other content, also when the project matches the closing baseline again', t => {
  // Arrange: a run of one lore task has no docs gate. The repair restores the baseline, while a second document differs for the reviewers.
  const f = lifecycleFixture(t, [{ id: 'lore', title: 'Lore', kind: 'lore', agreement: { source: 'User', outcome: 'Accepted retrospective' } }]);
  f.write('README.md', '# Project\n');
  f.act({ action: 'start-task', taskId: 'lore' });
  f.act({ action: 'advance', taskId: 'lore', evidence: 'The requested retrospective is recorded' });
  f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  f.write('.nightshift/BUGS.md', '# Bugs\n\nTracked follow-up.\n');
  f.review(CLOSING_TARGET, f.assessment('docs', ['lore'], { findings: [finding('wording')] }));
  const repaired = repairLatestFinding(f, CLOSING_TARGET, '.nightshift/BUGS.md', '# Bugs\n');
  f.write('README.md', '# Project\n\nA passing edit.\n');
  confirmRepair(f, CLOSING_TARGET, 'docs', ['lore'], repaired);
  f.review(CLOSING_TARGET, f.assessment('docs', ['lore']));
  const refusal = () => { try { f.act({ action: 'complete' }); return null; } catch (error) { return error; } };
  const status = () => { const { current, satisfied } = obligationBrief(f.store.read()).closing.docsReview; return { current, satisfied }; };

  // Act
  f.write('README.md', '# Project\n');
  const outdated = { ...status(), refusal: refusal() };
  f.review(CLOSING_TARGET, f.assessment('docs', ['lore']));
  const reviewed = { ...status(), refusal: refusal() };

  // Assert
  assert.deepEqual([outdated.current, outdated.satisfied, outdated.refusal?.code], [false, false, 'closing-review-required']);
  assert.match(outdated.refusal.message, /closing docs review examined other content/);
  assert.deepEqual(outdated.refusal.conditions[0].ways.map(way => [way.operation, way.fields.taskId, way.fields.review.kind]), [['dispatch', CLOSING_TARGET, 'docs']]);
  assert.deepEqual(reviewed, { current: true, satisfied: true, refusal: null });
});
