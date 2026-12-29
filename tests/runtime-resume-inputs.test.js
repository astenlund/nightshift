'use strict';

// Lost deciding inputs, the outside-documentation hold and requested probes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { CLOSING_TARGET } = require('../internal/runtime/actions');
const { settlingCandidates } = require('../internal/runtime/closing-hold');
const { DIMENSIONS, obligationBrief } = require('../internal/runtime/lifecycle');
const { assertWaysValid } = require('./fixtures/conditions');
const { COUNTERPART, LEAD, actor, finding, fixture, verdict } = require('./fixtures/review-run');
const { completeWithDocs, refusalOf } = require('./fixtures/resume-run');

test('after a repaired minor spec finding, a lost deciding input that a check reads is still restored first in the ways, the message and the entry', async t => {
  // Arrange: the spec lead raises a minor finding, which is validated, disposed and repaired, so its reviewer and a fresh one are due; then the
  // deciding input the check reads goes missing.
  const f = fixture(t, [{ id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Assess requirements', spec: 'spec.md' } }]);
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Governing');
  fs.writeFileSync(path.join(f.root, 'deciding.md'), '# Deciding context');
  const deciding = { name: 'Deciding check', executable: process.execPath, args: ['--version'], paths: ['deciding.md'] };
  await f.act({ action: 'start-task', taskId: 'spec' });
  await f.act({ action: 'check', taskId: 'spec', check: deciding });
  await f.act({ action: 'advance', taskId: 'spec' });
  const original = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: ['spec.md', 'deciding.md'] }, { dimensions: DIMENSIONS.spec, findings: [finding('wording', 'minor')] }, 'spec');
  await f.act({ action: 'review', taskId: 'spec', receipt: f.receipt(original) });
  const raised = f.task('spec').findings;
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: raised }, { findings: raised.map(item => verdict(item.id)) }, 'spec');
  await f.act({ action: 'validate', taskId: 'spec', receipt: f.receipt(skeptic), findingId: raised[0].id });
  await f.act({ action: 'dispose', taskId: 'spec', findingId: raised[0].id, disposition: 'implement', reason: 'Worth fixing', obligation: { classification: 'optional', basis: 'The accepted outcome' } });
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Governing, reworded');
  await f.act({ action: 'repair', taskId: 'spec', findingIds: [raised[0].id] });
  await f.act({ action: 'check', taskId: 'spec', check: deciding });

  // Act
  fs.unlinkSync(path.join(f.root, 'deciding.md'));
  const brief = obligationBrief(f.store.read());
  const [listed] = brief.conditions.filter(entry => entry.code === 'review-required' && entry.subject === 'spec');
  const entry = brief.assessmentApplicability.find(item => item.taskId === 'spec' && item.kind === 'spec');
  const refused = await f.act({ action: 'advance', taskId: 'spec' }).then(() => assert.fail('advance was admitted'), error => error);

  // Assert
  assert.deepEqual(brief.next.find(task => task.id === 'spec')?.review.freshDue, ['spec'], JSON.stringify(brief.next.map(task => task.id)));
  assert.match(listed.ways[0].step ?? '', /^Restore the missing declared spec inputs/, JSON.stringify(listed.ways));
  assert.ok(listed.ways.some(way => way.operation === 'check'), JSON.stringify(listed.ways));
  assert.match(refused.message, /stale on current inputs: .*restore the missing declared inputs deciding\.md/);
  assert.match(entry.next, /^Record the closure of the repaired findings first \(Restore the missing declared spec inputs/);
});

test('a fresh spec assessment way keeps the deciding inputs the replaced assessment declared, so following it binds them again', async t => {
  // Arrange: a spec assessment declares spec.md and deciding.md and raises a minor finding, which is repaired, so a fresh one is owed.
  const f = fixture(t, [{ id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Assess requirements', spec: 'spec.md' } }]);
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Governing');
  fs.writeFileSync(path.join(f.root, 'deciding.md'), '# Deciding context');
  await f.act({ action: 'start-task', taskId: 'spec' });
  await f.act({ action: 'advance', taskId: 'spec' });
  const original = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: ['spec.md', 'deciding.md'] }, { dimensions: DIMENSIONS.spec, findings: [finding('wording', 'minor')] }, 'spec');
  await f.act({ action: 'review', taskId: 'spec', receipt: f.receipt(original) });
  const raised = f.task('spec').findings;
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: raised }, { findings: raised.map(item => verdict(item.id)) }, 'spec');
  await f.act({ action: 'validate', taskId: 'spec', receipt: f.receipt(skeptic), findingId: raised[0].id });
  await f.act({ action: 'dispose', taskId: 'spec', findingId: raised[0].id, disposition: 'implement', reason: 'Worth fixing', obligation: { classification: 'optional', basis: 'The accepted outcome' } });
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Governing, reworded');
  await f.act({ action: 'repair', taskId: 'spec', findingIds: [raised[0].id] });

  // Act: follow the recommended dispatch, then edit the additional deciding input.
  const way = obligationBrief(f.store.read()).conditions.flatMap(entry => entry.ways).find(item => item.operation === 'dispatch' && item.fields.review.kind === 'spec' && !item.fields.review.resume);
  const replacement = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: way.fields.review.artifactPaths }, { dimensions: DIMENSIONS.spec }, 'spec');
  await f.act({ action: 'review', taskId: 'spec', receipt: f.receipt(replacement) });
  fs.writeFileSync(path.join(f.root, 'deciding.md'), '# Deciding context, changed');
  const entry = obligationBrief(f.store.read()).assessmentApplicability.find(item => item.taskId === 'spec' && item.kind === 'spec');

  // Assert
  assert.deepEqual(way.fields.review.artifactPaths, ['deciding.md', 'spec.md']);
  assert.equal(entry.requestId, replacement.receipt.requestId);
  assert.equal(entry.current, false, JSON.stringify(entry));
  assert.deepEqual(entry.changedPaths, ['deciding.md']);
});

test('a probe step on an incomplete replacement still follows the restoration of a lost deciding input, in the ways and the message', async t => {
  // Arrange: a repaired minor spec finding leaves a fresh assessment owed; the replacement returns incomplete with a probe on deciding.md,
  // which then goes missing.
  const f = fixture(t, [{ id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Assess requirements', spec: 'spec.md' } }]);
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Governing');
  fs.writeFileSync(path.join(f.root, 'deciding.md'), '# Deciding context');
  await f.act({ action: 'start-task', taskId: 'spec' });
  await f.act({ action: 'advance', taskId: 'spec' });
  const original = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: ['spec.md', 'deciding.md'] }, { dimensions: DIMENSIONS.spec, findings: [finding('wording', 'minor')] }, 'spec');
  await f.act({ action: 'review', taskId: 'spec', receipt: f.receipt(original) });
  const raised = f.task('spec').findings;
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: raised }, { findings: raised.map(item => verdict(item.id)) }, 'spec');
  await f.act({ action: 'validate', taskId: 'spec', receipt: f.receipt(skeptic), findingId: raised[0].id });
  await f.act({ action: 'dispose', taskId: 'spec', findingId: raised[0].id, disposition: 'implement', reason: 'Worth fixing', obligation: { classification: 'optional', basis: 'The accepted outcome' } });
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Governing, reworded');
  await f.act({ action: 'repair', taskId: 'spec', findingIds: [raised[0].id] });
  const probe = { id: 'deciding', purpose: 'Read the deciding context', executable: process.execPath, args: ['--version'], paths: ['deciding.md'], timeoutMs: 10000, files: [] };
  await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: ['spec.md', 'deciding.md'] }, { dimensions: DIMENSIONS.spec, status: 'incomplete', probes: [probe] }, 'spec');

  // Act
  fs.unlinkSync(path.join(f.root, 'deciding.md'));
  const [listed] = obligationBrief(f.store.read()).conditions.filter(entry => entry.code === 'review-required' && entry.subject === 'spec');
  const refused = await f.act({ action: 'advance', taskId: 'spec' }).then(() => assert.fail('advance was admitted'), error => error);

  // Assert
  assert.match(listed.ways[0].step ?? '', /^Restore the missing declared spec inputs/, JSON.stringify(listed.ways));
  assert.match(refused.message, /stale on current inputs: .*restore the missing declared inputs deciding\.md/);
});

test('a finished spec receipt narrower than the declared deciding inputs is offered neither by the ways nor by the message', async t => {
  // Arrange: as above, a repaired minor finding leaves a fresh spec assessment owed over spec.md and deciding.md; one over spec.md alone
  // then finishes without import.
  const f = fixture(t, [{ id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Assess requirements', spec: 'spec.md' } }]);
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Governing');
  fs.writeFileSync(path.join(f.root, 'deciding.md'), '# Deciding context');
  await f.act({ action: 'start-task', taskId: 'spec' });
  await f.act({ action: 'advance', taskId: 'spec' });
  const original = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: ['spec.md', 'deciding.md'] }, { dimensions: DIMENSIONS.spec, findings: [finding('wording', 'minor')] }, 'spec');
  await f.act({ action: 'review', taskId: 'spec', receipt: f.receipt(original) });
  const raised = f.task('spec').findings;
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: raised }, { findings: raised.map(item => verdict(item.id)) }, 'spec');
  await f.act({ action: 'validate', taskId: 'spec', receipt: f.receipt(skeptic), findingId: raised[0].id });
  await f.act({ action: 'dispose', taskId: 'spec', findingId: raised[0].id, disposition: 'implement', reason: 'Worth fixing', obligation: { classification: 'optional', basis: 'The accepted outcome' } });
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Governing, reworded');
  await f.act({ action: 'repair', taskId: 'spec', findingIds: [raised[0].id] });
  const narrow = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: ['spec.md'] }, { dimensions: DIMENSIONS.spec }, 'spec');

  // Act
  const [listed] = obligationBrief(f.store.read()).conditions.filter(entry => entry.code === 'review-required' && entry.subject === 'spec');
  const refused = await f.act({ action: 'advance', taskId: 'spec' }).then(() => assert.fail('advance was admitted'), error => error);

  // Assert
  assert.ok(!listed.ways.some(way => way.operation === 'review' && way.fields.receipt === f.receipt(narrow)), JSON.stringify(listed.ways));
  assert.deepEqual(listed.ways.find(way => way.operation === 'dispatch' && !way.fields.review.resume)?.fields.review.artifactPaths, ['deciding.md', 'spec.md'], JSON.stringify(listed.ways));
  assert.ok(!refused.message.includes(narrow.receipt.requestId), refused.message);
});

test('a fresh spec dispatch way keeps a missing governing spec among its deciding inputs, so the request passes once it is restored', async t => {
  // Arrange: an open spec task's assessment declared spec.md and deciding.md; spec.md then goes missing.
  const f = fixture(t, [{ id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Assess requirements', spec: 'spec.md' } }]);
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Governing');
  fs.writeFileSync(path.join(f.root, 'deciding.md'), '# Deciding context');
  await f.act({ action: 'start-task', taskId: 'spec' });
  await f.act({ action: 'advance', taskId: 'spec' });
  const original = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: ['spec.md', 'deciding.md'] }, { dimensions: DIMENSIONS.spec }, 'spec');
  await f.act({ action: 'review', taskId: 'spec', receipt: f.receipt(original) });
  fs.unlinkSync(path.join(f.root, 'spec.md'));

  // Act
  const ways = obligationBrief(f.store.read()).conditions.flatMap(entry => entry.ways);
  const dispatch = ways.find(way => way.operation === 'dispatch' && way.fields.review.kind === 'spec');
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Governing, restored');
  const followed = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: dispatch.fields.review.artifactPaths }, { dimensions: DIMENSIONS.spec }, 'spec');

  // Assert
  assert.deepEqual(dispatch.fields.review.artifactPaths, ['deciding.md', 'spec.md']);
  assert.ok(followed.receipt.requestId, JSON.stringify(followed));
});

test('after restoring a lost deciding input, the listed fresh spec dispatch binds it again', async t => {
  // Arrange: an open spec task's assessment declared spec.md and deciding.md; deciding.md then goes missing.
  const f = fixture(t, [{ id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Assess requirements', spec: 'spec.md' } }]);
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Governing');
  fs.writeFileSync(path.join(f.root, 'deciding.md'), '# Deciding context');
  await f.act({ action: 'start-task', taskId: 'spec' });
  await f.act({ action: 'advance', taskId: 'spec' });
  const original = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: ['spec.md', 'deciding.md'] }, { dimensions: DIMENSIONS.spec }, 'spec');
  await f.act({ action: 'review', taskId: 'spec', receipt: f.receipt(original) });
  fs.unlinkSync(path.join(f.root, 'deciding.md'));

  // Act: restore the file as the first way says, then follow the dispatch listed after it.
  const ways = obligationBrief(f.store.read()).conditions.flatMap(entry => entry.ways);
  const dispatch = ways.find(way => way.operation === 'dispatch' && way.fields.review.kind === 'spec');
  fs.writeFileSync(path.join(f.root, 'deciding.md'), '# Deciding context, restored');
  const followed = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: dispatch.fields.review.artifactPaths }, { dimensions: DIMENSIONS.spec }, 'spec');

  // Assert
  assert.deepEqual(dispatch.fields.review.artifactPaths, ['deciding.md', 'spec.md']);
  const receipt = JSON.parse(fs.readFileSync(followed.receiptFile, 'utf8'));
  assert.ok(receipt.snapshot.files.some(file => file.path === 'deciding.md'), JSON.stringify(receipt.snapshot.files.map(file => file.path)));
});

test('fresh spec capture names a missing additional deciding input without blaming the existing governing artifact', async t => {
  // Arrange
  const f = fixture(t, [{ id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Assess requirements', spec: 'spec.md' } }]);
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Existing governing artifact');

  // Act and Assert
  await assert.rejects(f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: ['spec.md', 'deciding.md'] }, { dimensions: DIMENSIONS.spec }, 'spec'), error => error.code === 'missing-spec' && error.message.includes('deciding.md') && error.message.includes('every declared deciding input'));
  assert.equal(fs.readFileSync(path.join(f.root, 'spec.md'), 'utf8'), '# Existing governing artifact');
});

// The applicability call named first, exactly while one is available.

test('a stale assessment whose session a running applicability call holds names that worker in its first way and its message', async t => {
  // Arrange: an edit stales the lead, and a resumed applicability call on it has started and holds the native session.
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed during review\r\n');
  const receipt = JSON.parse(fs.readFileSync(lead.receiptFile, 'utf8'));
  f.store.update(actor, f.store.read().revision, 'fixture-call-started', state => { state.workers.push({ id: 'holding-call', role: 'reviewer', taskId: 'task', status: 'unverified', session: receipt.session, host: receipt.host, writes: [], assignment: 'Applicability call', continues: { kind: 'resumed', requestId: lead.receipt.requestId, session: receipt.session } }); });

  // Act
  const advance = await refusalOf(f.act({ action: 'advance' }));

  // Assert
  assert.equal(advance.code, 'review-required');
  assert.match(advance.message, /observe worker holding-call, which holds the native session/);
  assert.ok(advance.conditions[0].ways.some(way => way.operation === 'worker-finished' && way.fields.workerId === 'holding-call'), JSON.stringify(advance.conditions[0].ways));
  assert.ok(!advance.conditions[0].ways.some(way => way.operation === 'dispatch' && way.fields.review.resume === lead.receipt.requestId), JSON.stringify(advance.conditions[0].ways));
  // The applicability entry's next names the worker first as well, as the runtime reference states for a held session.
  const entry = obligationBrief(f.store.read()).assessmentApplicability.find(item => item.requestId === lead.receipt.requestId);
  assert.match(entry.next, /^Rerun check "Fixture check" first, then observe worker holding-call, which holds the native session/);
});

test('a finished assessment that was never imported is named for import before another dispatch, even with the allowance spent', async t => {
  // Arrange: the lead's dispatch finished and spent the only allowed dispatch, but its receipt was never imported.
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  f.store.update(actor, f.store.read().revision, 'fixture-allowance', state => { state.limits = { maxDispatches: state.dispatches ?? 1 }; });

  // Act
  const conditions = obligationBrief(f.store.read()).conditions;
  const advance = await refusalOf(f.act({ action: 'advance' }));

  // Assert
  const [listed] = conditions.filter(entry => entry.code === 'review-required' && entry.subject === 'task');
  assert.deepEqual(listed.ways[0], { operation: 'review', fields: { taskId: 'task', receipt: f.receipt(lead) } });
  assert.equal(conditions[0].code, 'review-required', JSON.stringify(conditions.map(entry => entry.code)));
  assert.deepEqual(advance.conditions[0].ways[0], listed.ways[0]);
});

test('the outside-documentation hold offers no finished receipt that excluded the held path', async t => {
  // Arrange: after triage a source edit draws the hold, and a code assessment that excluded that path finishes without import.
  const f = fixture(t);
  await completeWithDocs(f);
  await f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  await f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed after triage\r\n');
  const excluding = await f.dispatch({ kind: 'code', candidates: [LEAD], excludedPaths: ['subject.txt'] });

  // Act
  const conditions = obligationBrief(f.store.read()).conditions;

  // Assert: the hold's condition, whose dispatch names the held path, leads with that dispatch rather than the excluding receipt.
  const hold = conditions.find(entry => entry.ways.some(way => way.operation === 'dispatch' && way.fields.review.artifactPaths?.includes('subject.txt')));
  assert.ok(hold, JSON.stringify(conditions.map(entry => [entry.code, entry.ways[0]])));
  assert.ok(!hold.ways.some(way => way.operation === 'review' && way.fields.receipt === f.receipt(excluding)), JSON.stringify(hold.ways));
  assert.equal(hold.ways[0].operation, 'dispatch');
});

test('the outside-documentation hold offers an earlier finished receipt that saw the held path when a newer one excluded it', async t => {
  // Arrange: after triage a source edit draws the hold; a code assessment covering the path finishes, then a newer one excluding it.
  const f = fixture(t);
  await completeWithDocs(f);
  await f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  await f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed after triage\r\n');
  const covering = await f.dispatch({ kind: 'code', candidates: [LEAD], artifactPaths: ['subject.txt'] });
  await f.dispatch({ kind: 'code', candidates: [LEAD], excludedPaths: ['subject.txt'] });

  // Act
  const conditions = obligationBrief(f.store.read()).conditions;

  // Assert
  const hold = conditions.find(entry => entry.ways.some(way => way.operation === 'dispatch' && way.fields.review.artifactPaths?.includes('subject.txt')));
  assert.ok(hold, JSON.stringify(conditions.map(entry => [entry.code, entry.ways[0]])));
  assert.deepEqual(hold.ways[0], { operation: 'review', fields: { taskId: 'task', receipt: f.receipt(covering) } });
});

test('the outside-documentation hold offers no incomplete finished receipt that saw the held path', async t => {
  // Arrange: after triage a source edit draws the hold, and an incomplete code assessment that selected the path finishes without import.
  const f = fixture(t);
  await completeWithDocs(f);
  await f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  await f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed after triage\r\n');
  const incomplete = await f.dispatch({ kind: 'code', candidates: [LEAD], artifactPaths: ['subject.txt'] }, { status: 'incomplete' });

  // Act
  const conditions = obligationBrief(f.store.read()).conditions;

  // Assert
  const hold = conditions.find(entry => entry.ways.some(way => way.operation === 'dispatch' && way.fields.review.artifactPaths?.includes('subject.txt')));
  assert.ok(hold, JSON.stringify(conditions.map(entry => [entry.code, entry.ways[0]])));
  assert.ok(!hold.ways.some(way => way.operation === 'review' && way.fields.receipt === f.receipt(incomplete)), JSON.stringify(hold.ways));
  assert.equal(hold.ways[0].operation, 'dispatch');
});

test('the outside-documentation hold imports a settling receipt on a later candidate before dispatching on the first', async t => {
  // Arrange: two completed tasks; after triage a source edit draws the hold, and a settling code assessment finishes on the later candidate.
  const f = fixture(t, [
    { id: 'task', title: 'Work', agreement: { source: 'User', outcome: 'Change both paths correctly' } },
    { id: 'second', title: 'More work', agreement: { source: 'User', outcome: 'Change both paths correctly' } },
  ]);
  await completeWithDocs(f, 'task');
  await completeWithDocs(f, 'second');
  await f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  await f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed after triage\r\n');
  const candidates = settlingCandidates(f.root, f.store.read());
  assert.equal(candidates.length, 2, JSON.stringify(candidates));
  const settling = await f.dispatch({ kind: 'code', candidates: [LEAD], artifactPaths: ['subject.txt'] }, {}, candidates[1]);

  // Act
  const conditions = obligationBrief(f.store.read()).conditions;

  // Assert
  const hold = conditions.find(entry => entry.ways.some(way => way.operation === 'dispatch' && way.fields.review.artifactPaths?.includes('subject.txt')));
  assert.ok(hold, JSON.stringify(conditions.map(entry => [entry.code, entry.ways[0]])));
  assert.deepEqual(hold.ways[0], { operation: 'review', fields: { taskId: candidates[1], receipt: f.receipt(settling) } });
});

test('in a run of only spec tasks, the outside-documentation hold imports a settling receipt on a later spec task before dispatching on the first', async t => {
  // Arrange: two spec tasks over one governing spec complete; after triage the spec changes, and a fresh whole-spec assessment finishes on
  // the later task without import.
  const governing = 'specs/plan.md';
  const f = fixture(t, [
    { id: 'spec', title: 'Governing artifact', kind: 'spec', agreement: { source: 'User', outcome: 'Assess governing inputs', spec: governing } },
    { id: 'again', title: 'Same governing artifact', kind: 'spec', agreement: { source: 'User', outcome: 'Assess governing inputs again', spec: governing } },
  ]);
  fs.mkdirSync(path.join(f.root, 'specs'), { recursive: true });
  fs.writeFileSync(path.join(f.root, governing), '# Original governing input\r\n');
  for (const taskId of ['spec', 'again']) {
    const lead = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: [governing] }, { dimensions: DIMENSIONS.spec }, taskId);
    await f.act({ action: 'review', taskId, receipt: f.receipt(lead) });
    await f.act({ action: 'advance', taskId });
    await f.act({ action: 'advance', taskId, evidence: 'Spec documented' });
  }
  await f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  await f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  fs.writeFileSync(path.join(f.root, governing), '# Compatibly corrected governing input\r\n');
  const settling = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: [governing] }, { dimensions: DIMENSIONS.spec }, 'again');

  // Act
  const conditions = obligationBrief(f.store.read()).conditions;

  // Assert
  const hold = conditions.find(entry => entry.ways.some(way => way.operation === 'review' && way.fields.receipt === f.receipt(settling)));
  assert.ok(hold, JSON.stringify(conditions.map(entry => [entry.code, entry.ways[0]])));
  assert.deepEqual(hold.ways[0], { operation: 'review', fields: { taskId: 'again', receipt: f.receipt(settling) } });
  assert.match(obligationBrief(f.store.read()).closing.docsReview.outsideDocumentation.next, /one of the spec tasks spec, again/);
});

// The index of the step that names a receipt's requested probe, or -1.
const probeStep = (ways, receipt, probeId) => ways.findIndex(way => way.outside && way.step.includes(receipt) && way.step.includes(probeId));

test('an incomplete assessment that requests a probe is answered by naming the probe, before and after its import, and never offered as settling the gate', async t => {
  // Arrange: in the review stage, the lead returns incomplete, asking for one probe.
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  const probe = { id: 'evidence', purpose: 'Resolve missing evidence', executable: process.execPath, args: ['--version'], paths: [], timeoutMs: 10000, files: [] };
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { status: 'incomplete', probes: [probe] });
  const gate = () => obligationBrief(f.store.read()).conditions.find(entry => entry.code === 'review-required' && entry.subject === 'task');

  // Act
  const unimported = gate();
  assertWaysValid(f.root, f.store.read(), obligationBrief(f.store.read()));
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const imported = gate();
  await f.act({ action: 'probe', taskId: 'task', receipt: f.receipt(lead), probeId: 'evidence' });
  const answered = gate();

  // Assert: the step naming the probe leads; the incomplete receipt is never an import way; once its result exists, reassessment leads.
  assert.equal(probeStep(unimported.ways, f.receipt(lead), 'evidence'), 0, JSON.stringify(unimported.ways));
  assert.ok(!unimported.ways.some(way => way.operation === 'review'), JSON.stringify(unimported.ways));
  assert.equal(probeStep(imported.ways, f.receipt(lead), 'evidence'), 0, JSON.stringify(imported.ways));
  assert.equal(probeStep(answered.ways, f.receipt(lead), 'evidence'), -1, JSON.stringify(answered.ways));
  assert.equal(answered.ways[0].operation, 'dispatch', JSON.stringify(answered.ways));
});

test('a skeptic\'s requested probe is named before a fresh skeptic dispatch, before and after its unverified verdict is imported', async t => {
  // Arrange: a lead raises a finding, and the skeptic returns an unverified verdict and a probe it needs.
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [finding('boundary')] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const [claim] = f.task().findings;
  const probe = { id: 'execution', purpose: 'Run the boundary', executable: process.execPath, args: ['--version'], paths: [], timeoutMs: 10000, files: [] };
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [claim] }, { status: 'incomplete', findings: [{ ...verdict(claim.id), verdict: 'unverified', repairProposal: '' }], probes: [probe] });
  const ways = () => obligationBrief(f.store.read()).conditions.map(entry => entry.ways).find(list => list.some(way => way.operation === 'dispatch' && way.fields.review.kind === 'skeptic'));
  const leads = list => list && probeStep(list, f.receipt(skeptic), 'execution') >= 0 && probeStep(list, f.receipt(skeptic), 'execution') < list.findIndex(way => way.operation === 'dispatch');

  // Act
  const unimported = ways();
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: claim.id });
  const imported = ways();
  await f.act({ action: 'probe', taskId: 'task', receipt: f.receipt(skeptic), probeId: 'execution' });
  const answered = ways();

  // Assert
  assert.ok(leads(unimported), JSON.stringify(unimported));
  assert.ok(leads(imported), JSON.stringify(imported));
  assert.equal(probeStep(answered, f.receipt(skeptic), 'execution'), -1, JSON.stringify(answered));
});

test('with two unverified skeptic verdicts, the requested probe is named first, before and after either verdict is imported', async t => {
  // Arrange: a lead raises a finding; one skeptic returns unverified, and a later one returns unverified with a probe it needs.
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [finding('boundary')] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const [claim] = f.task().findings;
  const unverified = { status: 'incomplete', findings: [{ ...verdict(claim.id), verdict: 'unverified', repairProposal: '' }] };
  const older = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [claim] }, { ...unverified, probes: [] });
  const probe = { id: 'execution', purpose: 'Run the boundary', executable: process.execPath, args: ['--version'], paths: [], timeoutMs: 10000, files: [] };
  const newer = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [claim] }, { ...unverified, probes: [probe] });
  const skepticWays = () => obligationBrief(f.store.read()).conditions.map(entry => entry.ways).find(ways => ways.some(way => way.operation === 'dispatch' && way.fields.review.kind === 'skeptic'));
  const leadsWithProbe = ways => probeStep(ways, f.receipt(newer), 'execution') === 0 && !ways.some(way => way.operation === 'validate');

  // Act
  const none = skepticWays();
  await f.act({ action: 'validate', receipt: f.receipt(newer), findingId: claim.id });
  const afterNewer = skepticWays();
  await f.act({ action: 'validate', receipt: f.receipt(older), findingId: claim.id });
  const afterOlder = skepticWays();

  // Assert
  for (const ways of [none, afterNewer, afterOlder]) assert.ok(ways && leadsWithProbe(ways), JSON.stringify(ways));
});

test('a later skeptic receipt for another finding does not hide the probe the first finding\'s skeptic requested', async t => {
  // Arrange: a lead raises two findings; a skeptic for the first returns unverified with a probe, then one for the second returns
  // unverified without one.
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [finding('first'), finding('second')] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const [first, second] = f.task().findings;
  const unverified = claim => ({ ...verdict(claim.id), verdict: 'unverified', repairProposal: '' });
  const probe = { id: 'execution', purpose: 'Run the boundary', executable: process.execPath, args: ['--version'], paths: [], timeoutMs: 10000, files: [] };
  const requesting = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [first] }, { status: 'incomplete', findings: [unverified(first)], probes: [probe] });
  await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [second] }, { status: 'incomplete', findings: [unverified(second)], probes: [] });

  // Act
  const ways = obligationBrief(f.store.read()).conditions.flatMap(entry => entry.ways);

  // Assert
  assert.ok(probeStep(ways, f.receipt(requesting), 'execution') >= 0, JSON.stringify(ways));
});

test('a closing docs receipt finished before a closure that was imported later is still offered, since the order of a pass decides nothing', async t => {
  // Arrange: after triage a closing review raises an important finding, which is repaired; a fresh closing assessment then finishes
  // without import, and the raising reviewer's closure is dispatched after it and imported.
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
  const early = await f.dispatch({ kind: 'docs', candidates: [LEAD] }, { dimensions: DIMENSIONS.docs }, CLOSING_TARGET);
  const closure = await f.dispatch({ kind: 'docs', resume: raising.receipt.requestId }, { dimensions: DIMENSIONS.docs }, CLOSING_TARGET);
  await f.act({ action: 'review', taskId: CLOSING_TARGET, receipt: f.receipt(closure) });

  // Act
  const ways = obligationBrief(f.store.read()).conditions.flatMap(entry => entry.ways);

  // Assert
  assert.ok(ways.some(way => way.operation === 'review' && way.fields.receipt === f.receipt(early)), JSON.stringify(ways));
  assert.ok(ways.some(way => way.operation === 'dispatch' && way.fields.taskId === CLOSING_TARGET && way.fields.review.kind === 'docs'), JSON.stringify(ways));
});
