'use strict';

// Re-validated repairs, closing records that carry them, and decisions that an earlier assessment still applies.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { CLOSING_TARGET } = require('../internal/runtime/actions');
const { execute } = require('../internal/runtime/cli');
const { DIMENSIONS, completeAssessment, dischargeCauses, obligationBrief, reviewGate, reviewProgress, transition } = require('../internal/runtime/lifecycle');
const { fresh, snapshot } = require('../internal/runtime/evidence');
const { assertWaysValid } = require('./fixtures/conditions');
const { dispatchReview } = require('../internal/runtime/review');
const { readReceipt } = require('../internal/runtime/review-receipt');
const { COUNTERPART, LEAD, NESTED_DOC, actor, fakeAgent, finding, fixture, raise, raiseAndRepair, verdict, writeNestedDoc } = require('./fixtures/review-run');
const { copyReportedRevision, lifecycleFixture, repairLatestFinding, routing, confirmRepair } = require('./fixtures/resume-run');

// Records the dispatch of a fixture assessment at the current revision, as a real dispatch registers its reviewer before it assesses.
const registerDispatch = (f, assessment) => f.store.update(actor, f.store.read().revision, 'fixture-dispatch-registration', state => {
  state.workers.push({ id: assessment.requestId, session: assessment.session, assignment: 'Fixture assessment', role: 'reviewer', writes: [], host: 'claude', status: 'complete', registeredRevision: state.revision + 1 });
});

// Gives a repaired finding a new skeptic verdict, which returns it to disposition, and settles it without a further edit.
function revalidateWithoutEdit(f, taskId, repaired, file, disposition) {
  const outcome = disposition === 'refuted' ? 'refuted' : 'confirmed';
  f.act({ action: 'validate', taskId, findingId: repaired.id, validation: { session: `${taskId}-second-skeptic`, attributionVerified: true, verdict: outcome, evidence: 'Judged again after the repair', repairProposal: outcome === 'confirmed' ? 'Reword the sentence' : '', snapshot: snapshot(f.root, [file]) } });
  f.act({ action: 'dispose', taskId, findingId: repaired.id, disposition, reason: 'Settled without a further edit', ...(outcome === 'confirmed' ? { obligation: { classification: 'optional', basis: 'Clarity' } } : {}) });
}

test('a re-validated minor repair of a spec task is still routed to a fresh whole-spec assessment', t => {
  // Arrange
  const f = lifecycleFixture(t, [{ id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Accepted behavior', spec: 'spec.md' } }]);
  f.review('spec', f.assessment('spec', ['spec'], { findings: [finding('wording', 'minor')] }));
  const repaired = repairLatestFinding(f, 'spec', 'spec.md', '# Spec\n\nReworded.\n');

  // Act
  revalidateWithoutEdit(f, 'spec', repaired, 'spec.md', 'refuted');
  const route = routing(obligationBrief(f.store.read()).next.find(item => item.id === 'spec').review);
  confirmRepair(f, 'spec', 'spec', ['spec'], repaired);
  f.review('spec', f.assessment('spec', ['spec']));

  // Assert
  assert.deepEqual(route, { next: 'resume', resumeTargets: ['pending-closure'], freshDue: ['spec'] });
  assert.equal(reviewGate(f.root, f.task('spec'), f.store.read()), true);
});

test('a re-validated minor docs repair still needs a fresh docs review before its task leaves review', t => {
  // Arrange
  const f = lifecycleFixture(t, [{ id: 'code', title: 'Code', agreement: { source: 'User', outcome: 'Accepted behavior' } }]);
  f.check('code');
  f.review('code', f.assessment('code', ['code']));
  f.act({ action: 'advance', taskId: 'code' });
  f.review('code', f.assessment('docs', ['code'], { findings: [finding('wording', 'minor')] }));
  // The repair needs no edit, so both assessments stay current and only the recorded repair can withhold the docs gate.
  const repaired = repairLatestFinding(f, 'code', 'src.js', 'module.exports = 1;\n');
  const attempt = request => { try { f.act(request); return f.task('code').stage; } catch (error) { return error.code; } };

  // Act
  revalidateWithoutEdit(f, 'code', repaired, 'src.js', 'skip');
  confirmRepair(f, 'code', 'docs', ['code'], repaired);
  const beforeFresh = attempt({ action: 'advance', taskId: 'code' });
  f.review('code', f.assessment('docs', ['code']));
  const afterFresh = [attempt({ action: 'advance', taskId: 'code' }), attempt({ action: 'advance', taskId: 'code', evidence: 'Documented' })];

  // Assert
  assert.deepEqual({ beforeFresh, afterFresh }, { beforeFresh: 'docs-review-required', afterFresh: ['documentation', 'complete'] });
});

// A completed code task and a closing record whose review raised a minor finding, which was then repaired without an edit, so that the
// closing review stays current and only the recorded repair can withhold completion; then a new verdict and a skip disposition.
function revalidatedClosingRepair(t) {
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
  const repaired = repairLatestFinding(f, CLOSING_TARGET, '.nightshift/BUGS.md', '# Bugs\n\nTracked follow-up.\n');
  revalidateWithoutEdit(f, CLOSING_TARGET, repaired, '.nightshift/BUGS.md', 'skip');
  const attempt = () => { try { return f.act({ action: 'complete' }).status; } catch (error) { return error.code; } };
  return { f, repaired, attempt };
}

test('a re-validated minor repair of the closing record still holds completion until a fresh closing review', t => {
  // Arrange
  const { f, repaired, attempt } = revalidatedClosingRepair(t);

  // Act
  const route = routing(obligationBrief(f.store.read()).closing.docsReview.review);
  confirmRepair(f, CLOSING_TARGET, 'docs', ['code'], repaired);
  const beforeFresh = attempt();
  f.review(CLOSING_TARGET, f.assessment('docs', ['code']));
  const afterFresh = attempt();

  // Assert
  assert.deepEqual({ route, beforeFresh, afterFresh }, { route: { next: 'resume', resumeTargets: ['pending-closure'], freshDue: ['docs'] }, beforeFresh: 'closing-review-unresolved', afterFresh: 'complete' });
});

test('a repair revision that an earlier release copied onto an unvalidated closing finding adds no repair cause to the discharge', t => {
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
  f.act({ action: 'complete' });
  // The discharge of a completed record is judged, and a closing review imported after completion left a finding without a validation.
  f.write('.nightshift/BUGS.md', '# Bugs\n\nTracked follow-up.\n');
  f.review(CLOSING_TARGET, f.assessment('docs', ['code'], { findings: [finding('wording', 'minor')] }));

  // Act
  copyReportedRevision(f, state => state.closing.docs.findings.at(-1));
  const copied = f.store.read().closing.docs.findings.at(-1);
  const causesOf = () => dischargeCauses(f.store.read(), () => true).filter(cause => cause.subject === copied.id).map(cause => cause.message);
  const unvalidated = causesOf();
  // The owner continues on this release: the finding gets its first verdict and is settled without an edit.
  revalidateWithoutEdit(f, CLOSING_TARGET, copied, '.nightshift/BUGS.md', 'skip');
  const skipped = f.store.read().closing.docs.findings.at(-1);

  // Assert
  assert.deepEqual(unvalidated, [`Closing finding ${copied.id} is unsettled`]);
  assert.deepEqual({ repaired: skipped.repaired, repairRevision: skipped.repairRevision, causes: causesOf() }, { repaired: false, repairRevision: undefined, causes: [] });
});

test('a closing repair awaiting its new disposition after re-validation still names the fresh closing review in the discharge causes', t => {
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
  f.act({ action: 'complete' });
  f.write('.nightshift/BUGS.md', '# Bugs\n\nTracked follow-up.\n');
  f.review(CLOSING_TARGET, f.assessment('docs', ['code'], { findings: [finding('wording', 'minor')] }));
  const repaired = repairLatestFinding(f, CLOSING_TARGET, '.nightshift/BUGS.md', '# Bugs\n\nTracked follow-up.\n');

  // Act
  f.act({ action: 'validate', taskId: CLOSING_TARGET, findingId: repaired.id, validation: { session: 'closing-second-skeptic', attributionVerified: true, verdict: 'confirmed', evidence: 'Judged again after the repair', repairProposal: 'Reword the sentence', snapshot: snapshot(f.root, ['.nightshift/BUGS.md']) } });
  const causes = dischargeCauses(f.store.read(), () => true).filter(cause => cause.subject === repaired.id).map(cause => cause.message);

  // Assert
  assert.deepEqual(causes, [`Finding ${repaired.id} is pending its reviewer's closure`, `Closing finding ${repaired.id} is unsettled`, `Closing finding ${repaired.id} was repaired after every complete fresh closing review`]);
});

test('a re-validated minor closing repair is carried across a replaced closing record and still holds completion', t => {
  // Arrange
  const { f, repaired, attempt } = revalidatedClosingRepair(t);

  // Act
  f.act({ action: 'triage', evidence: 'Triage recorded again' });
  const carried = f.store.read().closing.docs.findings.some(item => item.id === repaired.id);
  const beforeFresh = attempt();

  // Assert
  assert.deepEqual({ carried, beforeFresh }, { carried: true, beforeFresh: 'closing-review-unresolved' });
});

test('a closing review assessed before a minor closing repair and imported after it does not stop the carry across a replaced closing record', t => {
  // Arrange
  // A run of one lore task has no docs gate, so only the closing record can require a docs-kind assessment of the repair.
  const f = lifecycleFixture(t, [{ id: 'lore', title: 'Lore', kind: 'lore', agreement: { source: 'User', outcome: 'Accepted retrospective' } }]);
  f.act({ action: 'start-task', taskId: 'lore' });
  f.act({ action: 'advance', taskId: 'lore', evidence: 'The requested retrospective is recorded' });
  f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  f.write('.nightshift/BUGS.md', '# Bugs\n\nTracked follow-up.\n');
  f.review(CLOSING_TARGET, f.assessment('docs', ['lore'], { findings: [finding('wording', 'minor')] }));
  // A second closing reviewer is dispatched and assesses the record before the repair, and reports only after it.
  const stale = f.assessment('docs', ['lore']);
  registerDispatch(f, stale);
  const repaired = repairLatestFinding(f, CLOSING_TARGET, '.nightshift/BUGS.md', '# Bugs\n\nTracked follow-up, reworded.\n');
  const attempt = () => { try { return f.act({ action: 'complete' }).status; } catch (error) { return error.code; } };

  // Act
  f.review(CLOSING_TARGET, stale);
  // A clean lore assessment fresh against the whole inventory, then a reset closing record and triage recorded again on a new baseline.
  f.review('lore', f.assessment('code', ['lore']));
  f.act({ action: 'retrospective', evidence: 'Retrospective recorded again' });
  f.act({ action: 'triage', evidence: 'Triage recorded again' });
  const carried = f.store.read().closing.docs.findings.find(item => item.id === repaired.id);
  confirmRepair(f, CLOSING_TARGET, 'docs', ['lore'], repaired);
  const beforeFresh = attempt();
  f.review(CLOSING_TARGET, f.assessment('docs', ['lore']));
  const afterFresh = attempt();

  // Assert
  assert.deepEqual({ carried: Boolean(carried?.repaired), beforeFresh, afterFresh }, { carried: true, beforeFresh: 'closing-review-unresolved', afterFresh: 'complete' });
});

test('a code assessment dispatched before a minor repair to a documentation path does not pass the gate when imported after it', t => {
  // Arrange
  // On a run with the docs gate a code assessment ignores documentation paths, so only the dispatch order shows what it saw.
  const f = lifecycleFixture(t, [{ id: 'code', title: 'Code', agreement: { source: 'User', outcome: 'Accepted behavior' } }]);
  f.check('code');
  f.review('code', f.assessment('code', ['code'], { findings: [finding('wording', 'minor')] }));
  const stale = f.assessment('code', ['code']);
  registerDispatch(f, stale);
  const repaired = repairLatestFinding(f, 'code', '.nightshift/BUGS.md', '# Bugs\n\nReworded operating note.\n');
  const gate = () => reviewGate(f.root, f.task('code'), f.store.read());

  // Act
  f.review('code', stale);
  const afterStale = { gate: gate(), route: routing(obligationBrief(f.store.read()).next.find(item => item.id === 'code').review) };
  confirmRepair(f, 'code', 'code', ['code'], repaired);
  const fresh = f.assessment('code', ['code']);
  registerDispatch(f, fresh);
  f.review('code', fresh);

  // Assert
  assert.deepEqual(afterStale, { gate: false, route: { next: 'resume', resumeTargets: ['pending-closure'], freshDue: ['code'] } });
  assert.equal(gate(), true);
});

test('an incomplete fresh assessment after a minor repair leaves status routing to a fresh assessment', t => {
  // Arrange
  const f = lifecycleFixture(t, [{ id: 'code', title: 'Code', agreement: { source: 'User', outcome: 'Accepted behavior' } }]);
  f.check('code');
  f.review('code', f.assessment('code', ['code'], { findings: [finding('wording', 'minor')] }));
  repairLatestFinding(f, 'code', '.nightshift/BUGS.md', '# Bugs\n\nReworded operating note.\n');
  const incomplete = f.assessment('code', ['code'], { status: 'incomplete' });
  registerDispatch(f, incomplete);

  // Act
  f.review('code', incomplete);

  // Assert
  assert.deepEqual({ gate: reviewGate(f.root, f.task('code'), f.store.read()), route: routing(obligationBrief(f.store.read()).next.find(item => item.id === 'code').review) }, { gate: false, route: { next: 'resume', resumeTargets: ['pending-closure'], freshDue: ['code'] } });
});

test('a mixed closing batch whose repairs only the resumed review saw is carried until a fresh closing review sees it', t => {
  // Arrange
  // A run of one lore task has no docs gate, so only the closing record can require a docs-kind assessment of the repairs.
  const f = lifecycleFixture(t, [{ id: 'lore', title: 'Lore', kind: 'lore', agreement: { source: 'User', outcome: 'Accepted retrospective' } }]);
  f.act({ action: 'start-task', taskId: 'lore' });
  f.act({ action: 'advance', taskId: 'lore', evidence: 'The requested retrospective is recorded' });
  f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  f.write('.nightshift/BUGS.md', '# Bugs\n\nTracked follow-up.\n');
  f.review(CLOSING_TARGET, f.assessment('docs', ['lore'], { findings: [finding('dating', 'critical'), finding('wording', 'minor')] }));
  const raised = f.store.read().closing.docs.findings;
  for (const item of raised) f.act({ action: 'validate', taskId: CLOSING_TARGET, findingId: item.id, validation: { session: 'closing-skeptic', attributionVerified: true, verdict: 'confirmed', evidence: 'The entry misleads a reader', repairProposal: 'Correct the entry', snapshot: snapshot(f.root, ['.nightshift/BUGS.md']) } });
  for (const item of raised) f.act({ action: 'dispose', taskId: CLOSING_TARGET, findingId: item.id, disposition: 'implement', reason: 'Worth fixing', obligation: { classification: 'required', basis: 'Backlog conventions' } });
  f.write('.nightshift/BUGS.md', '# Bugs\n\nTracked follow-up, dated and reworded.\n');
  f.act({ action: 'repair', taskId: CLOSING_TARGET, findingIds: raised.map(item => item.id) });
  const [dating, wording] = ['dating', 'wording'].map(local => raised.find(item => item.localId === local));
  f.review(CLOSING_TARGET, f.continued('docs', ['lore'], { lineage: dating.raisedBy.lineage, closures: [{ id: dating.id, closed: true, evidence: 'The entry is dated' }, { id: wording.id, closed: true, evidence: 'The entry is reworded' }] }));
  const closedByResume = f.store.read().closing.docs.findings.find(item => item.id === dating.id);
  const attempt = () => { try { return f.act({ action: 'complete' }).status; } catch (error) { return error.code; } };

  // Act
  // A clean lore assessment fresh against the whole inventory lets the re-recorded triage take a new baseline.
  f.review('lore', f.assessment('code', ['lore']));
  f.act({ action: 'triage', evidence: 'Triage recorded again' });
  const carried = f.store.read().closing.docs.findings.filter(item => item.repaired).map(item => item.localId).sort();
  const completed = attempt();
  f.review(CLOSING_TARGET, f.assessment('docs', ['lore']));
  const afterFresh = attempt();

  // Assert
  // The resumed review closed both repairs, but its answer never stands for the fresh closing review, so the new record carries both,
  // although the whole-inventory assessment covers its baseline.
  assert.deepEqual({ pendingClosure: closedByResume.pendingClosure, closed: closedByResume.closures?.at(-1)?.closed }, { pendingClosure: undefined, closed: true });
  assert.deepEqual({ carried, completed, afterFresh }, { carried: ['dating', 'wording'], completed: 'closing-review-unresolved', afterFresh: 'complete' });
});

test('on a complete delivery, an authorized closing repair comes before the closing docs review that must see it', async t => {
  // Arrange: the delivery completes; a post-completion closing review raises a finding that is validated and disposed
  // for repair, but not yet repaired.
  const f = lifecycleFixture(t, [{ id: 'code', title: 'Code', agreement: { source: 'User', outcome: 'Accepted behavior' } }]);
  f.check('code');
  f.review('code', f.assessment('code', ['code']));
  f.act({ action: 'advance', taskId: 'code' });
  f.review('code', f.assessment('docs', ['code']));
  f.act({ action: 'advance', taskId: 'code' });
  f.act({ action: 'advance', taskId: 'code', evidence: 'Documented' });
  f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  f.act({ action: 'complete' });
  f.review(CLOSING_TARGET, f.assessment('docs', ['code'], { findings: [finding('date-order')] }));
  const claim = f.store.read().closing.docs.findings.at(-1);
  f.act({ action: 'validate', taskId: CLOSING_TARGET, findingId: claim.id, validation: { session: 'closing-skeptic', attributionVerified: true, verdict: 'confirmed', evidence: 'Dates are out of order', repairProposal: 'Order the entries by date', snapshot: snapshot(f.root, ['.nightshift/BUGS.md']) } });
  f.act({ action: 'dispose', taskId: CLOSING_TARGET, findingId: claim.id, disposition: 'implement', reason: 'Required', obligation: { classification: 'required', basis: 'Backlog conventions' } });

  // Act: status judges the closing outcome the handover conditions come from.
  const observed = { nativeOwner: () => ({ pid: 12345, created: 'isolated-fixture', name: 'codex.exe' }), ownerAlive: () => true, information: pid => ({ found: true, pid, created: 'fixture-helper', name: 'node.exe' }) };
  const { conditions } = await execute(f.root, { action: 'status' }, observed);

  // Assert: every handover condition that leads to a closing dispatch names the repair first.
  const leading = conditions.filter(entry => entry.ways.some(way => way.operation === 'dispatch' || way.operation === 'repair'));
  assert.ok(leading.length > 0, JSON.stringify(conditions.map(entry => [entry.code, entry.cause, entry.ways[0]])));
  for (const entry of leading) assert.equal(entry.ways[0].operation, 'repair', JSON.stringify([entry.cause, entry.ways]));
});

test('a closing finding carried across a reset record keeps its validation snapshot as stored evidence', t => {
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
  f.review(CLOSING_TARGET, f.assessment('docs', ['code'], { findings: [finding('date-order')] }));
  const claim = f.store.read().closing.docs.findings.at(-1);
  const validationSnapshot = snapshot(f.root, ['.nightshift/BUGS.md']);
  f.act({ action: 'validate', taskId: CLOSING_TARGET, findingId: claim.id, validation: { session: 'closing-skeptic', attributionVerified: true, verdict: 'confirmed', evidence: 'Dates are out of order', repairProposal: 'Order the entries by date', snapshot: validationSnapshot } });
  f.act({ action: 'dispose', taskId: CLOSING_TARGET, findingId: claim.id, disposition: 'implement', reason: 'Required', obligation: { classification: 'required', basis: 'Backlog conventions' } });
  f.write('.nightshift/BUGS.md', '# Bugs\n\nTracked follow-up, dated.\n');
  f.act({ action: 'repair', taskId: CLOSING_TARGET, findingIds: [claim.id] });

  // Act
  f.act({ action: 'retrospective', evidence: 'A new retrospective' });
  const saved = JSON.parse(f.store.db.prepare('SELECT state FROM runs').get().state);

  // Assert
  assert.deepEqual(Object.keys(saved.closing.carriedFindings[0].validation.snapshot), ['$artifact']);
  assert.deepEqual(f.store.read().closing.carriedFindings[0].validation.snapshot, validationSnapshot);
});

test('a reviewer\'s dialogue reply is recorded on a closing-record finding its lineage raised', t => {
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
  f.review(CLOSING_TARGET, f.assessment('docs', ['code'], { findings: [finding('date-order')] }));
  const claim = f.store.read().closing.docs.findings.at(-1);
  const reply = { requestId: 'closing-dialogue', lineage: claim.raisedBy.lineage, session: 'closing-reviewer', message: 'The skeptic asks whether the order matters', positions: [{ id: claim.id, position: 'maintain', evidence: 'Readers scan by date' }], snapshot: snapshot(f.root, ['.nightshift/BUGS.md']) };

  // Act
  f.act({ action: 'dialogue', taskId: CLOSING_TARGET, reply });

  // Assert
  const recorded = f.store.read().closing.docs.findings.find(item => item.id === claim.id);
  assert.deepEqual(recorded.dialogue.map(entry => [entry.role, entry.position]), [['reviewer', 'maintain']]);
  assert.equal(f.task('code').status, 'complete');
});

for (const reset of [false, true]) {
  test(`a closing repair that restored the baseline still needs a fresh closing review after triage again, reset=${reset}`, t => {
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
    const baseline = fs.readFileSync(path.join(f.root, '.nightshift/BUGS.md'), 'utf8');
    f.write('.nightshift/BUGS.md', baseline + '\nAn incorrectly tracked entry.\n');
    f.review(CLOSING_TARGET, f.assessment('docs', ['code'], { findings: [finding('incorrect-entry')] }));
    const claim = f.store.read().closing.docs.findings.at(-1);
    f.act({ action: 'validate', taskId: CLOSING_TARGET, findingId: claim.id, validation: { session: 'closing-skeptic', attributionVerified: true, verdict: 'confirmed', evidence: 'The new entry is incorrect', repairProposal: 'Remove the incorrect entry', snapshot: snapshot(f.root, ['.nightshift/BUGS.md']) } });
    f.act({ action: 'dispose', taskId: CLOSING_TARGET, findingId: claim.id, disposition: 'implement', reason: 'Remove inaccurate tracking', obligation: { classification: 'required', basis: 'Backlog accuracy' } });
    f.write('.nightshift/BUGS.md', baseline);
    f.act({ action: 'repair', taskId: CLOSING_TARGET, findingIds: [claim.id] });
    f.review(CLOSING_TARGET, f.continued('docs', ['code'], { lineage: claim.raisedBy.lineage, closures: [{ id: claim.id, closed: true, evidence: 'The inaccurate entry was removed' }] }));
    const complete = () => { try { return f.act({ action: 'complete' }).status; } catch (error) { return error.code; } };
    const beforeTriage = complete();

    // Act
    if (reset) f.act({ action: 'retrospective', evidence: 'Retrospective re-recorded after the correction' });
    f.act({ action: 'triage', evidence: 'Triage re-recorded after the correction' });

    // Assert
    // The resumed reviewer's answer never stands for the fresh assessment, although every tracking edit is reverted.
    assert.equal(beforeTriage, 'closing-review-unresolved');
    assert.equal(complete(), 'closing-review-unresolved');
    f.review(CLOSING_TARGET, f.assessment('docs', ['code']));
    assert.equal(complete(), 'complete');
  });

  test(`an unsettled closing finding survives the closing record's replacement and completion waits for its disposition, reset=${reset}`, t => {
    // Arrange
    const { f, claim, unsettled, complete } = closingWithUnsettledFinding(t);

    // Act
    if (reset) f.act({ action: 'retrospective', evidence: 'Retrospective re-recorded after the correction' });
    const carried = reset ? obligationBrief(f.store.read()).closing.carriedFindings : null;
    f.act({ action: 'triage', evidence: 'Triage re-recorded after the correction' });
    const beforeDisposition = complete();
    f.act({ action: 'validate', taskId: CLOSING_TARGET, findingId: unsettled.id, validation: { session: 'closing-skeptic-2', attributionVerified: true, verdict: 'refuted', evidence: 'The reverted entry left nothing untracked', repairProposal: null, snapshot: snapshot(f.root, ['.nightshift/BUGS.md']) } });
    f.act({ action: 'dispose', taskId: CLOSING_TARGET, findingId: unsettled.id, disposition: 'refuted', reason: 'The skeptic refuted it' });

    // Assert
    if (reset) assert.deepEqual(carried, [claim.id, unsettled.id]);
    // The repair that only the resumed reviewer confirmed is carried too, so a fresh closing review must still see it.
    assert.ok(f.store.read().closing.docs.findings.some(item => item.id === unsettled.id));
    assert.equal(beforeDisposition, 'closing-review-unresolved');
    assert.equal(complete(), 'closing-review-unresolved');
    f.review(CLOSING_TARGET, f.assessment('docs', ['code']));
    assert.equal(complete(), 'complete');
  });

  test(`a closing review imported again after its record was replaced is refused rather than duplicating its carried finding, reset=${reset}`, t => {
    // Arrange
    const { f, unsettled, continued } = closingWithUnsettledFinding(t);
    if (reset) f.act({ action: 'retrospective', evidence: 'Retrospective re-recorded after the correction' });
    f.act({ action: 'triage', evidence: 'Triage re-recorded after the correction' });

    // Act
    const retried = (() => { try { f.review(CLOSING_TARGET, continued); return null; } catch (error) { return error.code; } })();

    // Assert
    assert.equal(retried, 'duplicate-review');
    assert.equal(f.store.read().closing.docs.findings.filter(item => item.id === unsettled.id).length, 1);
  });
}

// A completed run whose closing record holds a repaired tracking edit, reverted and closed by a continued review that raised a further
// finding, which is still unsettled.
function closingWithUnsettledFinding(t) {
  const f = lifecycleFixture(t, [{ id: 'code', title: 'Code', agreement: { source: 'User', outcome: 'Accepted behavior' } }]);
  f.check('code');
  f.review('code', f.assessment('code', ['code']));
  f.act({ action: 'advance', taskId: 'code' });
  f.review('code', f.assessment('docs', ['code']));
  f.act({ action: 'advance', taskId: 'code' });
  f.act({ action: 'advance', taskId: 'code', evidence: 'Documented' });
  f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  const baseline = fs.readFileSync(path.join(f.root, '.nightshift/BUGS.md'), 'utf8');
  f.write('.nightshift/BUGS.md', baseline + '\nAn incorrectly tracked entry.\n');
  f.review(CLOSING_TARGET, f.assessment('docs', ['code'], { findings: [finding('incorrect-entry')] }));
  const claim = f.store.read().closing.docs.findings.at(-1);
  f.act({ action: 'validate', taskId: CLOSING_TARGET, findingId: claim.id, validation: { session: 'closing-skeptic', attributionVerified: true, verdict: 'confirmed', evidence: 'The new entry is incorrect', repairProposal: 'Remove the incorrect entry', snapshot: snapshot(f.root, ['.nightshift/BUGS.md']) } });
  f.act({ action: 'dispose', taskId: CLOSING_TARGET, findingId: claim.id, disposition: 'implement', reason: 'Remove inaccurate tracking', obligation: { classification: 'required', basis: 'Backlog accuracy' } });
  f.write('.nightshift/BUGS.md', baseline);
  f.act({ action: 'repair', taskId: CLOSING_TARGET, findingIds: [claim.id] });
  const continued = f.continued('docs', ['code'], { lineage: claim.raisedBy.lineage, findings: [finding('follow-up-untracked')], closures: [{ id: claim.id, closed: true, evidence: 'The inaccurate entry was removed' }] });
  f.review(CLOSING_TARGET, continued);
  const unsettled = f.store.read().closing.docs.findings.find(item => item.localId === 'follow-up-untracked');
  const complete = () => { try { return f.act({ action: 'complete' }).status; } catch (error) { return error.code; } };
  return { f, claim, unsettled, continued, complete };
}

test('a receipt from an earlier release reads as a fresh dispatch of its own lineage', async t => {
  // Arrange
  const f = fixture(t);
  const { receiptFile } = await dispatchReview(f.root, { ...f.base, runId: 'run', taskId: 'task', candidates: [LEAD] }, { runAgent: options => fakeAgent(options) });
  const requestFile = path.join(path.dirname(receiptFile), 'request.json');
  const strip = (file, fields) => {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const field of fields) delete saved[field];
    fs.writeFileSync(file, JSON.stringify(saved, null, 2) + '\n');
  };

  // Act
  strip(requestFile, ['continues', 'lineage', 'pendingClosures', 'dialogue', 'acknowledgements', 'continuationContext']);
  strip(receiptFile, ['continues', 'lineage', 'dialogue', 'closures', 'positions', 'threadTokens']);
  const read = readReceipt(f.root, path.relative(f.root, receiptFile).split(path.sep).join('/'), { id: 'run', controller: { session: 'controller' } }, 'task');

  // Assert
  assert.equal(read.continues, undefined);
  assert.equal(completeAssessment({ ...read, revision: 1 }), true);
});


test('canonical drift is retained through return and import, with completed-task gaps visible without a repair', async t => {
  const f = fixture(t);
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { during: () => fs.writeFileSync(path.join(f.root, 'subject.txt'), 'later candidate') });
  assert.equal(fresh(f.root, lead.receipt.snapshot), false);
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  assert.equal(f.task().reviews.length, 1);
  assert.equal(f.task().stage, 'implementation');
  f.store.update(actor, f.store.read().revision, 'fixture-completed', state => { state.tasks[0].status = 'complete'; state.tasks[0].stage = 'complete'; });
  const before = f.store.read().revision;
  const brief = obligationBrief(f.store.read());
  assert.equal(brief.assessmentApplicability[0].completed, true);
  assert.deepEqual(brief.assessmentApplicability[0].changedPaths, ['subject.txt']);
  assert.equal(brief.assessmentApplicability[0].status, 'pending');
  assert.equal(f.store.read().revision, before);
  assert.equal(obligationBrief(f.store.read(), f.root, { verifyFreshness: false }).assessmentApplicability, 'unevaluated');
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  assert.equal(f.task().reviews.length, 1);
  assert.equal(f.task().status, 'complete');
});

test('independent relevance preserves exact candidate coverage without becoming fresh assessment or check evidence', async t => {
  const f = fixture(t);
  await f.check();
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  writeNestedDoc(f, 'Clarified description');
  assert.equal(reviewGate(f.root, f.task(), f.store.read()), false);
  const relevance = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId, relevance: { requestId: lead.receipt.requestId, taskIds: ['task'] } });
  await f.act({ action: 'review', receipt: f.receipt(relevance) });
  assert.equal(completeAssessment(f.task().reviews.at(-1)), false);
  assert.equal(reviewGate(f.root, f.task(), f.store.read()), true);
  assert.equal(obligationBrief(f.store.read()).assessmentApplicability[0].status, 'applicable-by-decision');
  writeNestedDoc(f, 'Another candidate on the same path');
  assert.equal(reviewGate(f.root, f.task(), f.store.read()), false);
  // Removing the added page restores the original inputs.
  fs.rmSync(path.join(f.root, NESTED_DOC));
  assert.equal(reviewGate(f.root, f.task(), f.store.read()), true);
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'Changed checked behavior');
  const next = await f.dispatch({ kind: 'code', resume: relevance.receipt.requestId, relevance: { requestId: lead.receipt.requestId, taskIds: ['task'] } });
  await f.act({ action: 'review', receipt: f.receipt(next) });
  assert.equal(reviewGate(f.root, f.task(), f.store.read()), false, 'a relevance decision cannot refresh a stale check');
});

test('relevance outcomes and missing original inputs fail closed, including replacement and duplicate import', async t => {
  const f = fixture(t);
  await f.check();
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  writeNestedDoc(f, 'New description');
  const result = await f.dispatch({ kind: 'code', replaces: lead.receipt.requestId, candidates: [COUNTERPART], relevance: { requestId: lead.receipt.requestId, taskIds: ['task'] } }, { applicability: [{ id: 'task', outcome: 'reassess', evidence: 'The interaction needs a new assessment' }] });
  await f.act({ action: 'review', receipt: f.receipt(result) });
  await f.act({ action: 'review', receipt: f.receipt(result) });
  assert.equal(f.task().reviews.length, 2);
  assert.equal(reviewGate(f.root, f.task(), f.store.read()), false);
  assert.equal(obligationBrief(f.store.read()).assessmentApplicability[0].status, 'reassess');
  const cache = new (require('node:sqlite').DatabaseSync)(path.join(f.root, require('../internal/runtime/review-inputs').CACHE_PATH));
  cache.prepare('DELETE FROM inputs WHERE digest=?').run(lead.receipt.retainedInputs.digest);
  cache.close();
  await assert.rejects(f.dispatch({ kind: 'code', replaces: result.receipt.requestId, candidates: [LEAD], relevance: { requestId: lead.receipt.requestId, taskIds: ['task'] } }), { code: 'missing-assessment-inputs' });
});


for (const scenario of [{ drift: false, finding: false }, { drift: true, finding: false }, { drift: true, finding: true }]) {
  test('late imports preserve newer coverage and closing while retaining findings: ' + JSON.stringify(scenario), async t => {
    const f = fixture(t);
    await f.check();
    const older = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: scenario.finding ? [finding('late-finding')] : [] });
    if (scenario.drift) writeNestedDoc(f, 'Clarified current candidate');
    const newer = await f.dispatch({ kind: 'code', candidates: [LEAD] });
    await f.act({ action: 'review', receipt: f.receipt(newer) });
    f.store.update(actor, f.store.read().revision, 'fixture-completed', state => { state.tasks[0].status = 'complete'; state.tasks[0].stage = 'complete'; });
    await f.act({ action: 'retrospective', evidence: 'Recorded before late evidence import' });
    await f.act({ action: 'triage', evidence: 'No pending follow-ups' });
    const closing = f.store.read().closing;
    await f.act({ action: 'review', receipt: f.receipt(older) });
    const current = f.store.read();
    assert.equal(obligationBrief(current).assessmentApplicability[0].requestId, newer.receipt.requestId);
    assert.equal(f.task().reviews.length, 2);
    assert.equal(reviewGate(f.root, f.task(), current), !scenario.finding);
    assert.equal(f.task().status, scenario.finding ? 'active' : 'complete');
    assert.equal(f.task().findings.length, scenario.finding ? 1 : 0);
    if (!scenario.finding) assert.deepEqual(current.closing, closing);
  });
}


test('only fresh lead originals use shared bounded input retention and relevance state stays compact', async t => {
  const f = fixture(t);
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  assert.equal(lead.receipt.retainedInputs.kind, 'cache-v1');
  assert.equal(fs.existsSync(path.join(path.dirname(lead.receiptFile), 'inputs')), false);
  const second = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  assert.deepEqual(second.receipt.retainedInputs, lead.receipt.retainedInputs);
  const resumed = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [] });
  assert.equal(resumed.receipt.retainedInputs, false);
  assert.equal(skeptic.receipt.retainedInputs, false);
  writeNestedDoc(f, 'Later description');
  const relevance = await f.dispatch({ kind: 'code', resume: resumed.receipt.requestId, relevance: { requestId: lead.receipt.requestId, taskIds: ['task'] } });
  await f.act({ action: 'review', receipt: f.receipt(relevance) });
  assert.equal(relevance.receipt.retainedInputs, false);
  assert.equal(relevance.receipt.relevance.original, undefined);
  assert.equal(f.task().reviews.at(-1).relevance.original, undefined);
  assert.equal(f.store.read().workers.at(-1).relevance.original, undefined);
});

test('evicted original input bytes do not erase a receipt or grant preserving relevance', async t => {
  const f = fixture(t);
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  assert.equal(lead.receipt.retainedInputs.kind, 'cache-v1');
  const db = new (require('node:sqlite').DatabaseSync)(path.join(f.root, require('../internal/runtime/review-inputs').CACHE_PATH));
  db.prepare('DELETE FROM inputs WHERE digest=?').run(lead.receipt.retainedInputs.digest);
  db.close();
  assert.doesNotThrow(() => readReceipt(f.root, f.receipt(lead), f.store.read(), 'task'));
  writeNestedDoc(f, 'Changed candidate');
  await assert.rejects(f.dispatch({ kind: 'code', resume: lead.receipt.requestId, relevance: { requestId: lead.receipt.requestId, taskIds: ['task'] } }), { code: 'resume-failed', message: /original inputs/ });
});


test('a late import respects newer covering assessments owned by another task', async t => {
  const f = fixture(t, ['task', 'other'].map(id => ({ id, title: id, agreement: { source: 'User', outcome: 'Assess the cumulative change' } })));
  await f.check();
  const older = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  f.store.update(actor, f.store.read().revision, 'fixture-completed', state => { state.tasks[0].status = 'complete'; state.tasks[0].stage = 'complete'; });
  const newer = await f.dispatch({ kind: 'code', candidates: [LEAD] }, {}, 'other');
  await f.act({ action: 'review', taskId: 'other', receipt: f.receipt(newer) });
  f.store.update(actor, f.store.read().revision, 'fixture-completed', state => { state.tasks[1].status = 'complete'; state.tasks[1].stage = 'complete'; });
  await f.act({ action: 'retrospective', evidence: 'Retrospective before late receipt import' });
  await f.act({ action: 'triage', evidence: 'Follow-ups settled' });
  const closing = f.store.read().closing;
  await f.act({ action: 'review', receipt: f.receipt(older) });
  assert.equal(f.task().status, 'complete');
  assert.deepEqual(f.store.read().closing, closing);
  assert.equal(obligationBrief(f.store.read()).assessmentApplicability.find(item => item.taskId === 'task').requestId, newer.receipt.requestId);
});

test('a late docs import respects a newer covering closing assessment', async t => {
  const f = fixture(t);
  await f.check();
  const older = await f.dispatch({ kind: 'docs', candidates: [LEAD] }, { dimensions: DIMENSIONS.docs });
  f.store.update(actor, f.store.read().revision, 'fixture-completed', state => { state.tasks[0].status = 'complete'; state.tasks[0].stage = 'complete'; });
  await f.act({ action: 'retrospective', evidence: 'Retrospective before closing assessment' });
  await f.act({ action: 'triage', evidence: 'Follow-ups settled' });
  const newer = await f.dispatch({ kind: 'docs', candidates: [LEAD] }, { dimensions: DIMENSIONS.docs }, CLOSING_TARGET);
  await f.act({ action: 'review', taskId: CLOSING_TARGET, receipt: f.receipt(newer) });
  const closing = f.store.read().closing;
  await f.act({ action: 'review', receipt: f.receipt(older) });
  assert.equal(f.task().status, 'complete');
  assert.deepEqual(f.store.read().closing, closing);
});

test('receipt maintenance preserves a blocker and never authorizes dependent work', async t => {
  const f = fixture(t);
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [finding('boundary')] });
  await f.act({ action: 'block', blocker: { kind: 'user-decision', reason: 'Consequential boundary needs the user', recoveryAttempted: 'Inspected current inputs' } });
  const blocker = f.task().blocker;
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  assert.deepEqual(f.task().blocker, blocker);
  assert.equal(f.task().findings.length, 1);
  await assert.rejects(f.act({ action: 'start-task' }), { code: 'task-blocked' });
});


test('implementation repair does not route a completed governing spec to needless fresh review', async t => {
  const f = fixture(t, [
    { id: 'spec', title: 'Governing artifact', kind: 'spec', agreement: { source: 'User', outcome: 'Assess the selected deciding input', spec: 'spec.md' } },
    { id: 'task', title: 'Implementation', agreement: { source: 'User', outcome: 'Change both paths correctly', spec: 'spec.md', specReviewTaskId: 'spec' } },
  ]);
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Governing input');
  const spec = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: ['spec.md'] }, { dimensions: DIMENSIONS.spec }, 'spec');
  await f.act({ action: 'review', taskId: 'spec', receipt: f.receipt(spec) });
  await f.act({ action: 'advance', taskId: 'spec' });
  await raiseAndRepair(f);
  const state = f.store.read();
  assert.equal(f.task('spec').status, 'complete');
  assert.equal(obligationBrief(state).assessmentApplicability.find(item => item.taskId === 'spec').current, true);
  assert.equal(reviewProgress(f.root, state, f.task()).freshTargets.some(item => item.kind === 'spec'), false);
});

for (const sibling of [false, true]) {
  test('additional code artifacts cannot omit configured ignored governing inputs, sibling=' + sibling, async t => {
    const tasks = (sibling ? ['task', 'other'] : ['task']).map(id => ({ id, title: id, agreement: { source: 'User', outcome: 'Assess current implementation' } }));
    const f = fixture(t, tasks);
    const governing = '.tmp/governing.md';
    fs.mkdirSync(path.join(f.root, '.tmp'));
    fs.writeFileSync(path.join(f.root, governing), '# Governing requirements');
    const captured = snapshot(f.root, [governing]);
    f.store.update(actor, f.store.read().revision, 'fixture-governing-input', state => {
      const owner = state.tasks.find(task => task.id === (sibling ? 'other' : 'task'));
      owner.agreement = { ...owner.agreement, spec: governing, specReviewed: true, specSnapshot: captured };
      if (sibling) { owner.status = 'complete'; owner.stage = 'complete'; }
    });
    const result = await f.dispatch({ kind: 'code', candidates: [LEAD], artifactPaths: ['README.md'] });
    assert.ok(result.receipt.contextSnapshot.files.some(file => file.path === governing));
    assert.ok(result.receipt.coveredTaskIds.includes(sibling ? 'other' : 'task'));
  });
}


for (const dialogue of [false, true]) {
  test('in-flight ' + (dialogue ? 'dialogue' : 'skeptic') + ' evidence cannot import under amended commitments', async t => {
    const f = fixture(t);
    const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [finding('boundary')] });
    await f.act({ action: 'review', receipt: f.receipt(lead) });
    const claim = f.task().findings[0];
    const review = dialogue ? { kind: 'code', resume: lead.receipt.requestId, dialogue: { findingIds: [claim.id], message: 'Check the accepted requirement' } } : { kind: 'skeptic', candidates: [COUNTERPART], findings: [claim] };
    const result = await f.dispatch(review, { findings: dialogue ? [] : [verdict(claim.id, 'refuted')], during: () => {
      f.store.update(actor, f.store.read().revision, 'fixture-material-amendment', state => {
        state.tasks[0].agreement.outcome = 'A newly accepted behavior';
        state.tasks[0].requirementsRevision = state.revision + 1;
      });
    } });
    await assert.rejects(f.act({ action: dialogue ? 'dialogue' : 'validate', findingId: claim.id, receipt: f.receipt(result) }), { code: 'stale-commitments' });
  });
}

test('an admitted validation cannot authorize disposition after a material commitment amendment', async t => {
  const f = fixture(t);
  const { findings } = await raise(f);
  await f.act({ action: 'block', blocker: { kind: 'user-decision', reason: 'The desired behavior changed', recoveryAttempted: 'Inspected the boundary' } });
  await f.act({ action: 'unblock', evidence: 'User accepted the new behavior', updatedOutcome: 'A different accepted behavior' });
  await assert.rejects(f.act({ action: 'dispose', findingId: findings[0].id, disposition: 'skip', reason: 'Cannot use the earlier validation', obligation: { classification: 'optional', basis: 'New outcome' } }), { code: 'stale-validation' });
});

test('material amendment invalidates old repair authority and legacy validation fallback', async t => {
  const f = fixture(t);
  const { findings } = await raise(f);
  await f.act({ action: 'dispose', findingId: findings[0].id, disposition: 'implement', reason: 'Authorized under the original outcome', obligation: { classification: 'required', basis: 'Original accepted outcome' } });
  f.store.update(actor, f.store.read().revision, 'fixture-legacy-validation', state => { delete state.tasks[0].findings[0].validation.commitmentBinding; });
  await f.act({ action: 'block', blocker: { kind: 'user-decision', reason: 'The desired behavior changed', recoveryAttempted: 'Inspected accepted commitments' } });
  await f.act({ action: 'unblock', evidence: 'User accepted the amended outcome', updatedOutcome: 'A different accepted behavior' });
  await assert.rejects(f.act({ action: 'repair', findingIds: [findings[0].id] }), { code: 'stale-validation' });
  assert.equal(obligationBrief(f.store.read()).next[0].unresolvedFindings[0].validationCommitmentsCurrent, false);
  assert.equal(obligationBrief(f.store.read()).next[0].review.next, 'validate-and-dispose');
});

test('a preserving spec relevance decision settles a compatible spec edit for the governed code task', async t => {
  const f = fixture(t, [
    { id: 'spec', title: 'Governing artifact', kind: 'spec', agreement: { source: 'User', outcome: 'Assess governing inputs', spec: 'spec.md' } },
    { id: 'task', title: 'Implementation', agreement: { source: 'User', outcome: 'Implement the accepted behavior', spec: 'spec.md', specReviewTaskId: 'spec' } },
  ]);
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Original governing input');
  const original = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: ['spec.md'] }, { dimensions: DIMENSIONS.spec }, 'spec');
  await f.act({ action: 'review', taskId: 'spec', receipt: f.receipt(original) });
  await f.act({ action: 'advance', taskId: 'spec' });
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Compatible corrected governing input');
  await f.act({ action: 'start-task' });
  assert.equal(f.task().status, 'active');
  assert.match(obligationBrief(f.store.read()).specReadiness[0].cause, /awaits the reviewer's applicability call after changes to spec\.md/);
  const relevance = await f.dispatch({ kind: 'spec', resume: original.receipt.requestId, relevance: { requestId: original.receipt.requestId, taskIds: ['spec'] } }, {}, 'spec');
  // Before its import, the finished call is what the readiness sentence names, as the ways do.
  assert.match(obligationBrief(f.store.read()).specReadiness[0].next, new RegExp(`import the finished applicability call ${f.receipt(relevance).replace(/[.]/g, '[.]')} with review`, 'i'));
  await f.act({ action: 'review', taskId: 'spec', receipt: f.receipt(relevance) });
  assert.equal(reviewGate(f.root, f.task('spec'), f.store.read()), true);
  assert.equal(obligationBrief(f.store.read()).specReadiness[0].ready, true);
});

test('legacy validation without a binding or worker refuses authority after a material amendment', async t => {
  // Arrange
  const f = fixture(t);
  const { findings } = await raise(f);
  await f.act({ action: 'dispose', findingId: findings[0].id, disposition: 'implement', reason: 'Original outcome', obligation: { classification: 'required', basis: 'Accepted outcome' } });
  f.store.update(actor, f.store.read().revision, 'fixture-no-worker-validation', state => {
    const validation = state.tasks[0].findings[0].validation;
    delete validation.commitmentBinding;
    state.workers = state.workers.filter(worker => worker.id !== validation.requestId);
  });
  assert.equal(obligationBrief(f.store.read()).next[0].unresolvedFindings[0].validationCommitmentsCurrent, true);

  // Act
  await f.act({ action: 'block', blocker: { kind: 'user-decision', reason: 'Changed outcome', recoveryAttempted: 'Compared commitments' } });
  await f.act({ action: 'unblock', evidence: 'User changed the accepted outcome', updatedOutcome: 'Amended behavior' });

  // Assert
  await assert.rejects(f.act({ action: 'repair', findingIds: [findings[0].id] }), { code: 'stale-validation' });
  assert.equal(obligationBrief(f.store.read()).next[0].unresolvedFindings[0].validationCommitmentsCurrent, false);
});

test('repair routing uses dispatch registration rather than a later import revision', async t => {
  // Arrange
  const f = fixture(t);
  const docs = await f.dispatch({ kind: 'docs', candidates: [LEAD] }, { dimensions: DIMENSIONS.docs });
  await f.act({ action: 'review', receipt: f.receipt(docs) });
  const { findings } = await raise(f);
  await f.act({ action: 'dispose', findingId: findings[0].id, disposition: 'implement', reason: 'Repair required', obligation: { classification: 'required', basis: 'Accepted outcome' } });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired');
  await f.act({ action: 'repair', findingIds: [findings[0].id] });

  // Act
  const state = f.store.read();
  const review = state.tasks[0].reviews.find(review => review.requestId === docs.receipt.requestId);
  review.revision = state.revision + 10;
  const progress = reviewProgress(f.root, state, state.tasks[0]);

  // Assert
  assert.equal(progress.freshTargets.some(target => target.staleAssessments.includes(review.requestId)), true);
});

test('a surviving lineage can obtain relevance after the original worker registration is unavailable', async t => {
  // Arrange
  const f = fixture(t);
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const continued = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });
  await f.act({ action: 'review', receipt: f.receipt(continued) });
  f.store.update(actor, f.store.read().revision, 'fixture-original-worker-unavailable', state => {
    state.workers = state.workers.filter(worker => worker.id !== lead.receipt.requestId);
  });
  writeNestedDoc(f, 'Later description');

  // Act
  const relevance = await f.dispatch({ kind: 'code', resume: continued.receipt.requestId, relevance: { requestId: lead.receipt.requestId, taskIds: ['task'] } });
  await f.act({ action: 'review', receipt: f.receipt(relevance) });

  // Assert
  assert.equal(relevance.receipt.relevance.originalInputsAvailable, true);
  assert.equal(f.task().reviews.at(-1).applicability[0].outcome, 'preserve');
  const cache = new (require('node:sqlite').DatabaseSync)(path.join(f.root, require('../internal/runtime/review-inputs').CACHE_PATH));
  cache.prepare('DELETE FROM inputs WHERE digest=?').run(lead.receipt.retainedInputs.digest);
  cache.close();
  const unavailable = await f.dispatch({ kind: 'code', resume: relevance.receipt.requestId, relevance: { requestId: lead.receipt.requestId, taskIds: ['task'] } }, { applicability: [{ id: 'task', outcome: 'unresolved', evidence: 'The retained source is no longer available' }] });
  assert.equal(unavailable.receipt.relevance.originalInputsAvailable, false);
  await f.act({ action: 'review', receipt: f.receipt(unavailable) });
  assert.equal(f.task().reviews.at(-1).applicability[0].outcome, 'unresolved');
  await assert.rejects(f.dispatch({ kind: 'code', resume: lead.receipt.requestId, relevance: { requestId: lead.receipt.requestId, taskIds: ['task'] } }), { code: 'unknown-dispatch' });
});

test('bare relevance imports reject malformed task bindings with a coded refusal', async t => {
  // Arrange
  const f = fixture(t);
  const original = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(original) });
  writeNestedDoc(f, 'Changed description');
  const relevance = await f.dispatch({ kind: 'code', resume: original.receipt.requestId, relevance: { requestId: original.receipt.requestId, taskIds: ['task'] } });
  const state = f.store.read();

  // Act and Assert
  for (const taskIds of [undefined, null, 17, 'task', [], ['task', 'task'], [' '], Array(1), ['task', ...Array(1)]]) {
    const malformed = structuredClone(relevance.receipt);
    malformed.relevance.taskIds = taskIds;
    assert.throws(() => transition(structuredClone(state), { action: 'review', taskId: 'task', review: malformed }), { code: 'invalid-relevance' });
  }
});

test('malformed relevance bindings in finding scans fail with a coded diagnosis', async t => {
  // Arrange
  const f = fixture(t);
  await f.check();
  const original = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(original) });
  const state = f.store.read();
  state.tasks[0].findings.push({ id: 'settled', reviewKind: 'code', reviewRevision: 123, validation: { verdict: 'refuted' }, disposition: 'skip' });
  state.tasks[0].reviews.push({ requestId: 'malformed', relevance: { requestId: original.receipt.requestId, originalHash: 'unbound', taskIds: 17 }, revision: 123 });

  // Act and Assert
  assert.throws(() => reviewGate(f.root, state.tasks[0], state), { code: 'invalid-relevance' });
  assert.throws(() => obligationBrief(state), { code: 'invalid-relevance' });
});

test('deleted spec deciding input is diagnosed before a relevance worker is registered', async t => {
  // Arrange
  const f = fixture(t, [{ id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Assess requirements', spec: 'spec.md' } }]);
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Governing');
  fs.writeFileSync(path.join(f.root, 'deciding.md'), '# Deciding context');
  const original = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: ['spec.md', 'deciding.md'] }, { dimensions: DIMENSIONS.spec }, 'spec');
  await f.act({ action: 'review', taskId: 'spec', receipt: f.receipt(original) });
  fs.unlinkSync(path.join(f.root, 'deciding.md'));
  const workers = f.store.read().workers.length;

  // Act and Assert
  assert.deepEqual(obligationBrief(f.store.read()).assessmentApplicability[0].missingPaths, ['deciding.md']);
  await assert.rejects(f.dispatch({ kind: 'spec', resume: original.receipt.requestId, relevance: { requestId: original.receipt.requestId, taskIds: ['spec'] } }, {}, 'spec'), { code: 'missing-spec' });
  assert.equal(f.store.read().workers.length, workers);
});

test('spec readiness after a deciding input of the completed spec assessment goes missing names restoring it, not an applicability call', async t => {
  // Arrange
  const f = fixture(t, [{ id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Assess requirements', spec: 'spec.md' } }, { id: 'task', title: 'Work', agreement: { source: 'User', outcome: 'Change both paths correctly', spec: 'spec.md', specReviewTaskId: 'spec' } }]);
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Governing');
  fs.writeFileSync(path.join(f.root, 'deciding.md'), '# Deciding context');
  await f.act({ action: 'start-task', taskId: 'spec' });
  await f.act({ action: 'advance', taskId: 'spec' });
  const original = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: ['spec.md', 'deciding.md'] }, { dimensions: DIMENSIONS.spec }, 'spec');
  await f.act({ action: 'review', taskId: 'spec', receipt: f.receipt(original) });
  await f.act({ action: 'advance', taskId: 'spec' });
  assert.equal(f.task('spec').status, 'complete');

  // Act
  fs.unlinkSync(path.join(f.root, 'deciding.md'));
  const [listed] = obligationBrief(f.store.read()).conditions.filter(entry => entry.code === 'spec-review-required');

  // Assert
  assert.equal(listed.ways[0].outside, true, JSON.stringify(listed.ways));
  assert.ok(!listed.ways.some(way => way.fields?.review?.relevance), JSON.stringify(listed.ways));
  assertWaysValid(f.root, f.store.read(), obligationBrief(f.store.read()));
});

test('an open spec task whose assessment lost a deciding input names restoring it ahead of a fresh assessment', async t => {
  // Arrange
  const f = fixture(t, [{ id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Assess requirements', spec: 'spec.md' } }]);
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Governing');
  fs.writeFileSync(path.join(f.root, 'deciding.md'), '# Deciding context');
  await f.act({ action: 'start-task', taskId: 'spec' });
  await f.act({ action: 'advance', taskId: 'spec' });
  const original = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: ['spec.md', 'deciding.md'] }, { dimensions: DIMENSIONS.spec }, 'spec');
  await f.act({ action: 'review', taskId: 'spec', receipt: f.receipt(original) });

  // Act
  fs.unlinkSync(path.join(f.root, 'deciding.md'));
  const [listed] = obligationBrief(f.store.read()).conditions.filter(entry => entry.code === 'review-required' && entry.subject === 'spec');
  const refused = await f.act({ action: 'advance', taskId: 'spec' }).then(() => assert.fail('advance was admitted'), error => error);

  // Assert
  assert.equal(listed.ways[0].outside, true, JSON.stringify(listed.ways));
  assert.match(listed.ways[0].step, /^Restore the missing declared spec inputs/);
  assert.match(refused.message, /restore the missing declared inputs deciding\.md/);
  assertWaysValid(f.root, f.store.read(), obligationBrief(f.store.read()));
  // With the allowance spent, the restoration, which needs no dispatch, still leads; the allowance only informs after it.
  f.store.update(actor, f.store.read().revision, 'fixture-allowance-spent', state => { state.limits = { maxDispatches: state.dispatches ?? 0 }; });
  const spent = obligationBrief(f.store.read()).conditions;
  assert.equal(spent[0].ways[0].outside, true, JSON.stringify(spent.map(entry => entry.code)));
  assert.equal(spent.at(-1).code, 'resource-limit');
});

test('a lost deciding input that a recorded check also reads is restored before the check in the ways, the message and the entry', async t => {
  // Arrange: an open spec task's check reads the deciding input its assessment declared, and both pass before it goes missing.
  const f = fixture(t, [{ id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Assess requirements', spec: 'spec.md' } }]);
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Governing');
  fs.writeFileSync(path.join(f.root, 'deciding.md'), '# Deciding context');
  await f.act({ action: 'start-task', taskId: 'spec' });
  await f.act({ action: 'check', taskId: 'spec', check: { name: 'Deciding check', executable: process.execPath, args: ['--version'], paths: ['deciding.md'] } });
  await f.act({ action: 'advance', taskId: 'spec' });
  const original = await f.dispatch({ kind: 'spec', candidates: [LEAD], artifactPaths: ['spec.md', 'deciding.md'] }, { dimensions: DIMENSIONS.spec }, 'spec');
  await f.act({ action: 'review', taskId: 'spec', receipt: f.receipt(original) });

  // Act
  fs.unlinkSync(path.join(f.root, 'deciding.md'));
  const brief = obligationBrief(f.store.read());
  const [listed] = brief.conditions.filter(entry => entry.code === 'review-required' && entry.subject === 'spec');
  const entry = brief.assessmentApplicability.find(item => item.taskId === 'spec' && item.kind === 'spec');
  const refused = await f.act({ action: 'advance', taskId: 'spec' }).then(() => assert.fail('advance was admitted'), error => error);

  // Assert
  assert.match(listed.ways[0].step ?? '', /^Restore the missing declared spec inputs/, JSON.stringify(listed.ways));
  assert.ok(listed.ways.some(way => way.operation === 'check'), JSON.stringify(listed.ways));
  assert.match(refused.message, /stale on current inputs: restore the missing declared inputs deciding\.md/);
  assert.match(entry.next, /^Restore the missing declared inputs deciding\.md/);
});
