'use strict';

// Status names every condition that holds a record back, with its cause and ways forward, and the refusals of the gated operations carry
// the same conditions (.nightshift/specs/status-conditions.md).

const { fixtureContinuation } = require('./fixtures/continuation');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { RunStore } = require('../internal/runtime/store');
const { REPAIR_RULE } = require('../internal/runtime/conditions');
const { DIMENSIONS, commitmentsFor, obligationBrief, transition } = require('../internal/runtime/lifecycle');
const { inventorySnapshot, snapshot, verifyCommand } = require('../internal/runtime/evidence');
const { fixtureControllerClaim, executeWithFixtureController } = require('./fixtures/controller-claim');
const { fixtureReport } = require('./fixtures/report');
const { assertWaysValid } = require('./fixtures/conditions');
const { CLOSING_TARGET } = require('../internal/runtime/actions');

const actor = { host: 'codex', session: 'controller' };
const BACKLOG = '.nightshift/BUGS.md';
const CODE_TASK = { id: 'code', title: 'Code change', agreement: { source: 'User', outcome: 'Accepted behavior' } };

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

// A committed project with code and backlog files, and a handed-over run over the given tasks; `observed: false` leaves the run's
// continuation outcome unrecorded.
function fixture(t, tasks = [CODE_TASK], { observed = true } = {}) {
  const parent = path.resolve(__dirname, '../.tmp/conditions-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'case-'));
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  };
  git(root, ['init', '--quiet']);
  write('src.js', 'module.exports = 1;\n');
  write('README.md', '# Project\n');
  write(BACKLOG, '# Bugs\n');
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Nightshift fixture', '-c', 'user.email=a.stenlund@gmail.com', 'commit', '--quiet', '-m', 'test(fixture): establish conditions baseline']);
  const store = new RunStore(root, { create: true });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  store.create({ ...(observed ? { mechanism: fixtureContinuation() } : {}), objective: 'Deliver accepted work', authority: 'User agreed the scope', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks });
  const act = request => {
    fixtureReport(store, actor, request);
    return store.update(actor, store.read().revision, request.action, state => transition(state, request));
  };
  // A request through the runtime command, which admits it before its transition, as the released command does.
  const cli = request => executeWithFixtureController(root, { actor, revision: store.read().revision, ...request });
  const cliRefusal = request => cli(request).then(() => assert.fail(`${request.action} was admitted`), error => error);
  // The refusal an operation raises, or a failure when it is admitted.
  const refusal = request => {
    try {
      act(request);
    } catch (error) {
      return error;
    }
    return assert.fail(`${request.action} was admitted`);
  };
  let sequence = 0;
  const review = (taskId, kind, covered = [taskId], findings = [], overrides = {}) => {
    sequence++;
    const coveredTasks = store.read().tasks.filter(task => covered.includes(task.id));
    const inputs = inventorySnapshot(root, [], []);
    return act({ action: 'review', taskId, review: { requestId: `${kind}-${sequence}`, kind, session: `${kind}-reviewer-${sequence}`, attributionVerified: true, status: 'complete', strength: 'strong', independent: true, broad: true, dimensions: [...DIMENSIONS[kind]], coverageEvidence: 'Assessed the complete change', coveredTaskIds: covered, commitments: commitmentsFor(coveredTasks), snapshot: inputs, contextSnapshot: inputs, findings, ...overrides } });
  };
  const check = (taskId, name = 'Fixture check') => act({ action: 'check', taskId, evidence: verifyCommand(root, { name, executable: process.execPath, args: ['--version'], paths: ['src.js'] }) });
  const owner = taskId => (taskId === CLOSING_TARGET ? store.read().closing.docs : store.read().tasks.find(task => task.id === taskId));
  const findingId = (localId, taskId = 'code') => owner(taskId).findings.findLast(item => item.localId === localId).id;
  const confirm = (taskId, id, disposition = 'implement') => {
    act({ action: 'validate', taskId, findingId: id, validation: { session: `skeptic-${id}`, attributionVerified: true, verdict: 'confirmed', evidence: 'Checked against the change', repairProposal: 'Correct the passage the finding names', snapshot: snapshot(root, ['src.js']) } });
    return act({ action: 'dispose', taskId, findingId: id, disposition, reason: 'Decided against the accepted scope', obligation: { classification: 'required', basis: 'The accepted outcome' } });
  };
  const status = () => obligationBrief(store.read());
  // Every way of the current status passes its operation's request validation once the controller completes it.
  const waysValid = (brief = status()) => assertWaysValid(root, store.read(), brief);
  const task = id => store.read().tasks.find(item => item.id === id);
  return { root, store, act, cli, cliRefusal, refusal, review, check, confirm, findingId, status, task, waysValid, write };
}

function finding(id, consequence = 'The change misstates the boundary') {
  return { id, severity: 'important', required: true, consequence, evidence: 'Concrete passage compared with the change', surfaces: [], basis: [] };
}

// The status conditions of a code on a subject.
function conditionsOf(brief, code, subject) {
  return brief.conditions.filter(entry => entry.code === code && entry.subject === subject);
}

// Asserts that a refusal carries the status condition of its code on its subject, read before the operation was attempted.
function assertParity(before, error, code, subject) {
  assert.equal(error.code, code);
  const listed = conditionsOf(before, code, subject).find(entry => entry.cause === error.message);
  assert.ok(listed, `status lists no ${code} condition on ${subject} with the refusal's cause`);
  assert.deepEqual(error.conditions[0], listed);
}

function toReview(f, id = 'code') {
  f.act({ action: 'start-task', taskId: id });
  f.check(id);
  f.act({ action: 'advance', taskId: id });
  assert.equal(f.task(id).stage, 'review');
}

function toDocumentation(f, id = 'code') {
  toReview(f, id);
  f.review(id, 'code');
  f.act({ action: 'advance', taskId: id });
  assert.equal(f.task(id).stage, 'documentation');
}

test('status lists conditions in place of the rules string, and an advance refusal carries the condition status lists for it', t => {
  // Arrange
  const f = fixture(t);
  f.act({ action: 'start-task', taskId: 'code' });
  const before = f.status();

  // Act
  const error = f.refusal({ action: 'advance', taskId: 'code' });

  // Assert
  assert.equal(before.rules, undefined);
  assertParity(before, error, 'verification-required', 'code');
  assert.deepEqual(error.conditions[0].ways, [{ operation: 'check', fields: { taskId: 'code', check: {} } }]);
  assert.equal(error.conditions[0].holds, 'completion of code');
});

test('complete refuses unfinished work naming the open tasks, with the condition status lists on the run', t => {
  // Arrange
  const f = fixture(t, [CODE_TASK, { ...CODE_TASK, id: 'second' }]);
  const before = f.status();

  // Act
  const error = f.refusal({ action: 'complete' });

  // Assert
  assertParity(before, error, 'unfinished-work', 'run');
  assert.match(error.message, /incomplete work: code, second$/);
  assert.deepEqual(error.conditions[0].ways.map(way => way.fields.taskId), ['code', 'second']);
});

test('the retrospective refusal names the task left in documentation, as status does', t => {
  // Arrange
  const f = fixture(t);
  toDocumentation(f);
  const before = f.status();

  // Act
  const error = f.refusal({ action: 'retrospective', evidence: 'Too early' });

  // Assert
  assertParity(before, error, 'closing-before-work', 'run');
  assert.match(error.message, /before session retrospective: task code$/);
  // The holding task's way is its own next work, the docs review its completion gate needs, not an advance that gate would refuse.
  // The docs assessment leads, with the mechanical exemption the advance guard admits for a task in documentation after it.
  assert.deepEqual(error.conditions[0].ways, [{ operation: 'dispatch', fields: { taskId: 'code', review: { kind: 'docs' } } }, { operation: 'advance', fields: { taskId: 'code', docsExemption: null } }]);
});

test('the report, delivery and triage refusals carry the closing conditions status lists while every open task is blocked', t => {
  // Arrange
  const f = fixture(t);
  f.act({ action: 'block', taskId: 'code', blocker: { kind: 'user-decision', reason: 'The scope needs the user\'s answer', recoveryAttempted: 'Asked the user' } });
  const before = f.status();

  // Act
  const report = f.refusal({ action: 'report', path: '.nightshift/runs/reports/report.md' });
  const delivered = f.refusal({ action: 'report-delivered', authority: 'Delivered' });
  const triage = f.refusal({ action: 'triage', evidence: 'Triaged' });

  // Assert
  assertParity(before, report, 'retrospective-required', 'run');
  assertParity(before, delivered, 'report-required', 'run');
  assertParity(before, triage, 'retrospective-required', 'run');
  assert.deepEqual(report.conditions[0].ways, [{ operation: 'retrospective', fields: {} }]);
  assert.deepEqual(conditionsOf(before, 'task-blocked', 'code')[0].ways, [{ operation: 'unblock', fields: { taskId: 'code' } }]);
});

test('a blocked or dependent task\'s refusal carries the condition that holds all its dependent work', t => {
  // Arrange
  const f = fixture(t, [CODE_TASK, { ...CODE_TASK, id: 'later', requires: ['code'] }]);
  const before = f.status();

  // Act
  const error = f.refusal({ action: 'advance', taskId: 'later' });

  // Assert
  assertParity(before, error, 'dependency-blocked', 'later');
  assert.equal(error.conditions[0].holds, 'all dependent work on later');
  // The upstream task's way is its own next work, the check its implementation gate needs, not an advance that gate would refuse.
  assert.deepEqual(error.conditions[0].ways, [{ operation: 'check', fields: { taskId: 'code', check: {} } }]);
});

test('a confirmed finding awaiting repair is named with the repair way and carries the repair rule as guidance', t => {
  // Arrange
  const f = fixture(t);
  toReview(f);
  f.review('code', 'code', ['code'], [finding('boundary')]);
  const id = f.findingId('boundary');
  f.confirm('code', id);
  const before = f.status();

  // Act
  const error = f.refusal({ action: 'advance', taskId: 'code' });

  // Assert
  assertParity(before, error, 'review-required', 'code');
  assert.deepEqual(error.conditions[0].ways, [{ operation: 'repair', fields: { taskId: 'code', findingIds: [id] } }]);
  assert.equal(error.conditions[0].guidance, REPAIR_RULE);
});

test('an unvalidated finding is named with the skeptic dispatch, ahead of the disposition it waits on', t => {
  // Arrange
  const f = fixture(t);
  toReview(f);
  f.review('code', 'code', ['code'], [finding('boundary')]);
  const id = f.findingId('boundary');

  // Act
  const [listed] = conditionsOf(f.status(), 'review-required', 'code');

  // Assert
  assert.deepEqual(listed.ways, [{ operation: 'dispatch', fields: { taskId: 'code', review: { kind: 'skeptic' } }, about: [id] }]);
  assert.equal(listed.guidance, undefined);
  // The cause names the finding that holds the gate, not only unmet assurance.
  assert.ok(listed.cause.includes(id), listed.cause);
});

test('the docs-review-required refusal names each unsettled docs finding behind it', t => {
  // Arrange
  const f = fixture(t);
  toDocumentation(f);
  f.review('code', 'docs', ['code'], [finding('claim', 'The documentation misstates the change')]);
  const id = f.findingId('claim');
  f.act({ action: 'validate', taskId: 'code', findingId: id, validation: { session: 'skeptic-claim', attributionVerified: true, verdict: 'confirmed', evidence: 'Checked against the change', repairProposal: 'Correct the passage', snapshot: snapshot(f.root, ['src.js']) } });
  const before = f.status();

  // Act
  const error = f.refusal({ action: 'advance', taskId: 'code', evidence: 'Documented' });

  // Assert
  assertParity(before, error, 'docs-review-required', 'code');
  assert.match(error.message, new RegExp(`unsettled findings ${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.deepEqual(error.conditions[0].ways, [{ operation: 'dispose', fields: { taskId: 'code', findingId: id } }]);
});

test('a docs repair on one task that stales another task\'s docs review is named on the other task', t => {
  // Arrange
  const f = fixture(t, [{ ...CODE_TASK, id: 'first' }, { ...CODE_TASK, id: 'second' }]);
  toDocumentation(f, 'first');
  f.review('first', 'docs', ['first']);
  f.act({ action: 'advance', taskId: 'first', evidence: 'Documented' });
  toDocumentation(f, 'second');
  f.review('second', 'docs', ['second'], [finding('entry', 'The backlog entry misstates the change')]);
  f.confirm('second', f.findingId('entry', 'second'));

  // Act
  f.write(BACKLOG, '# Bugs\n\nCorrected entry.\n');
  f.act({ action: 'repair', taskId: 'second', findingIds: [f.findingId('entry', 'second')] });

  // Assert
  const named = f.status().conditions.filter(entry => entry.code === 'docs-review-required' && /\bfirst: /.test(entry.cause));
  assert.ok(named.length > 0, JSON.stringify(f.status().conditions.map(entry => [entry.code, entry.subject, entry.cause])));
  for (const entry of named) assert.ok(entry.ways.some(way => way.operation === 'dispatch' && way.fields.review.kind === 'docs'), JSON.stringify(entry.ways));
});

test('a docs repair that stales its own assessment names the closure first in both the message and the first way', t => {
  // Arrange: an important docs finding is confirmed and repaired, which stales the assessment that raised it.
  const f = fixture(t);
  toDocumentation(f);
  f.review('code', 'docs', ['code'], [finding('entry', 'The backlog entry misstates the change')]);
  const id = f.findingId('entry');
  f.confirm('code', id);
  f.write(BACKLOG, '# Bugs\n\nCorrected entry.\n');
  f.act({ action: 'repair', taskId: 'code', findingIds: [id] });

  // Act
  const error = f.refusal({ action: 'advance', taskId: 'code', evidence: 'Documented' });

  // Assert
  assert.equal(error.code, 'docs-review-required');
  assert.match(error.message, /record the closure of the repaired findings first/);
  assert.ok(error.message.includes(id), error.message);
  // The fixture's review saved no dispatch receipt, so the closure's first way names restoring one rather than a resume.
  assert.match(error.conditions[0].ways[0].step ?? '', /No dispatch with a saved receipt remains in lineage/, JSON.stringify(error.conditions[0].ways));
});

test('a closing docs refusal over a failed closing check also names the finding its review left unsettled', t => {
  // Arrange: after triage a tracking edit draws a closing docs review with a finding, and a closing check fails.
  const f = fixture(t);
  completeTask(f);
  close(f);
  f.write(BACKLOG, '# Bugs: tracking edit after triage\n');
  f.review(CLOSING_TARGET, 'docs', ['code'], [finding('tracking')]);
  const id = f.findingId('tracking', CLOSING_TARGET);
  f.act({ action: 'check', taskId: CLOSING_TARGET, evidence: verifyCommand(f.root, { name: 'Closing check', executable: process.execPath, args: ['-e', 'process.exit(1)'], paths: [BACKLOG] }) });
  // A resource blocker reopens the task and, once cleared, keeps the closing record whose docs review the task's gate then reads.
  f.act({ action: 'block', taskId: 'code', blocker: { kind: 'resource', reason: 'A tool was unavailable', recoveryAttempted: 'Retried' } });
  f.act({ action: 'unblock', taskId: 'code', evidence: 'The tool is available again' });

  // Act
  const error = f.refusal({ action: 'advance', taskId: 'code' });

  // Assert
  assert.equal(error.code, 'docs-review-required');
  assert.ok(error.message.includes(id), error.message);
  assert.match(error.message, /Closing check/);
});

test('a review-gate refusal stands when the receipt its ways would read is unreadable', t => {
  // Arrange: a repaired important code finding awaits closure while a fresh assessment holds, and the raising receipt cannot be read.
  const f = fixture(t);
  toReview(f);
  f.review('code', 'code', ['code'], [finding('boundary')]);
  const id = f.findingId('boundary');
  f.confirm('code', id);
  f.write('src.js', 'module.exports = 2;\n');
  f.act({ action: 'repair', taskId: 'code', findingIds: [id] });
  f.check('code');
  f.review('code', 'code');
  // The raising dispatch's worker names its artifact directory, whose receipt the closure route reads; a directory in its place makes
  // that read fail with an operating-system error rather than a missing file.
  const raising = f.task('code').findings.find(item => item.id === id);
  const requestId = f.task('code').reviews.find(item => item.revision === raising.reviewRevision).requestId;
  fs.mkdirSync(path.join(f.root, '.nightshift/runs/reviews/raising/receipt.json'), { recursive: true });
  f.store.update(actor, f.store.read().revision, 'fixture-receipt-unreadable', state => { state.workers.push({ id: requestId, role: 'reviewer', taskId: 'code', status: 'complete', session: null, writes: [], assignment: 'Assess', artifactDirectory: '.nightshift/runs/reviews/raising' }); });

  // Act
  const error = f.refusal({ action: 'advance', taskId: 'code' });

  // Assert: the refusal stands, and carries a condition from itself whose step names what stopped the derivation.
  assert.equal(error.code, 'review-required');
  assert.deepEqual([error.conditions.length, error.conditions[0].code, error.conditions[0].subject, error.conditions[0].cause], [1, 'review-required', 'code', error.message]);
  assert.equal(error.conditions[0].ways[0].outside, true);
  assert.match(error.conditions[0].ways[0].step, /then read status again: EISDIR/);
});

test('a hook brief carries only the conditions that read no freshness and marks the rest', t => {
  // Arrange
  const f = fixture(t);
  f.act({ action: 'start-task', taskId: 'code' });

  // Act
  const brief = obligationBrief(f.store.read(), f.root, { verifyFreshness: false });

  // Assert
  assert.equal(brief.conditionsUnevaluated, 'reconcile at acceptance');
  assert.deepEqual(conditionsOf(brief, 'verification-required', 'code'), []);
  assert.equal(conditionsOf(brief, 'unfinished-work', 'run').length, 1);
  assert.equal(conditionsOf(f.status(), 'verification-required', 'code').length, 1);
});

test('spec readiness held by a completed spec task names its assessment, not an advance of the completed task', t => {
  // Arrange
  const spec = 'SPEC.md';
  const f = fixture(t, [{ id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Agreed spec', spec } }, { ...CODE_TASK, agreement: { ...CODE_TASK.agreement, spec, specReviewTaskId: 'spec' } }]);
  f.write(spec, '# Spec\n');
  f.act({ action: 'start-task', taskId: 'spec' });
  f.act({ action: 'advance', taskId: 'spec' });
  f.review('spec', 'spec');
  f.act({ action: 'advance', taskId: 'spec' });
  assert.equal(f.task('spec').status, 'complete');

  // Act
  f.write(spec, '# Spec\n\nAmended.\n');
  const [listed] = conditionsOf(f.status(), 'spec-review-required', 'run');

  // Assert
  assert.ok(listed, 'status lists the spec readiness condition');
  assert.ok(!listed.ways.some(way => way.operation === 'advance' && way.fields.taskId === 'spec'), JSON.stringify(listed.ways));
  assert.deepEqual(listed.ways.at(-1), { operation: 'dispatch', fields: { taskId: 'spec', review: { kind: 'spec' } } });
});

test('a closed record carries neither conditions nor a rules string', t => {
  // Arrange
  const f = fixture(t);
  const closed = { ...f.store.read(), status: 'closed', closure: { authority: 'User', reason: 'Settled' } };

  // Act
  const brief = obligationBrief(closed, f.root);

  // Assert
  assert.equal(brief.conditions, undefined);
  assert.equal(brief.rules, undefined);
});

// Completes a code task through its review, documentation and docs review.
function completeTask(f, id = 'code') {
  toDocumentation(f, id);
  f.review(id, 'docs');
  f.act({ action: 'advance', taskId: id });
  f.act({ action: 'advance', taskId: id, evidence: 'Documentation reconciled' });
  assert.equal(f.task(id).status, 'complete');
}

// Records the retrospective and triage; the report fixture records the morning report before triage.
function close(f) {
  f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
}

const SPEC = 'SPEC.md';
const SPEC_TASKS = [{ id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Agreed spec', spec: SPEC } }, { ...CODE_TASK, agreement: { ...CODE_TASK.agreement, spec: SPEC, specReviewTaskId: 'spec' } }];

function completeSpecTask(f) {
  f.write(SPEC, '# Spec\n');
  f.act({ action: 'start-task', taskId: 'spec' });
  f.act({ action: 'advance', taskId: 'spec' });
  f.review('spec', 'spec');
  f.act({ action: 'advance', taskId: 'spec' });
  assert.equal(f.task('spec').status, 'complete');
}

// Each case reaches a gated refusal through states the runtime's own writers produce, and the command's refusal must carry the condition
// a status read listed before the operation: the same code, cause and ways.
const COMMAND_CASES = [
  ['dependency-blocked', [{ ...CODE_TASK, id: 'later', requires: ['code'] }, CODE_TASK], {}, () => {}, { action: 'advance', taskId: 'later' }, 'later'],
  ['task-blocked', [CODE_TASK], {}, f => f.act({ action: 'block', taskId: 'code', blocker: { kind: 'capability', reason: 'A tool is missing', recoveryAttempted: 'Looked for it' } }), { action: 'advance', taskId: 'code' }, 'code'],
  ['continuation-observation-required', [CODE_TASK], { observed: false }, () => {}, { action: 'advance', taskId: 'code' }, 'run'],
  ['verification-required', [CODE_TASK], {}, f => f.act({ action: 'start-task', taskId: 'code' }), { action: 'advance', taskId: 'code' }, 'code'],
  ['closing-required', [CODE_TASK], {}, f => completeTask(f), { action: 'complete' }, 'run'],
  ['stale-review', [CODE_TASK], {}, f => { completeTask(f); f.write('src.js', 'module.exports = 2;\n'); }, { action: 'complete' }, 'run'],
  ['closing-review-required', [CODE_TASK], {}, f => { completeTask(f); close(f); f.write(BACKLOG, '# Bugs\n\nTracked after triage.\n'); }, { action: 'complete' }, 'run'],
  ['closing-review-unresolved', [CODE_TASK], {}, f => {
    completeTask(f);
    close(f);
    f.write(BACKLOG, '# Bugs\n\nTracked after triage.\n');
    f.review(CLOSING_TARGET, 'docs', ['code']);
    f.act({ action: 'check', taskId: CLOSING_TARGET, evidence: verifyCommand(f.root, { name: 'Tracking check', executable: process.execPath, args: ['--eval', 'process.exit(1)'], paths: [BACKLOG] }) });
  }, { action: 'complete' }, 'run'],
  // committed-scratch needs the run's review base, which only a dispatch records, so tests/runtime-scratch.test.js covers it.
  ['spec-review-required', SPEC_TASKS, {}, f => { completeSpecTask(f); completeTask(f); f.write(SPEC, '# Spec\n\nAmended after completion.\n'); }, { action: 'complete' }, 'run'],
  ['closure-pending', [CODE_TASK], {}, f => {
    completeTask(f);
    close(f);
    f.write(BACKLOG, '# Bugs\n\nTracked after triage.\n');
    f.review(CLOSING_TARGET, 'docs', ['code'], [finding('entry', 'The entry misstates the change')]);
    const id = f.findingId('entry', CLOSING_TARGET);
    f.confirm(CLOSING_TARGET, id);
    f.write(BACKLOG, '# Bugs\n\nCorrected after triage.\n');
    f.act({ action: 'repair', taskId: CLOSING_TARGET, findingIds: [id] });
    // A new retrospective resets the closing record, which carries the finding still pending closure.
    f.act({ action: 'retrospective', evidence: 'A new retrospective' });
  }, { action: 'complete' }, 'run'],
];

for (const [code, tasks, options, arrange, request, subject] of COMMAND_CASES) {
  test(`the runtime command's ${code} refusal carries the condition a status read listed`, async t => {
    // Arrange
    const f = fixture(t, tasks, options);
    arrange(f);
    const before = f.status();

    // Act
    const error = await f.cliRefusal(request);

    // Assert
    assertParity(before, error, code, subject);
    f.waysValid(before);
  });
}

test('an advance on a completed dependent whose upstream task reopened carries the condition its own gate names', t => {
  // Arrange: both tasks complete, then a block reopens the upstream task and leaves its dependent complete.
  const f = fixture(t, [CODE_TASK, { ...CODE_TASK, id: 'later', requires: ['code'] }]);
  completeTask(f, 'code');
  completeTask(f, 'later');
  f.act({ action: 'block', taskId: 'code', blocker: { kind: 'user-decision', reason: 'The scope needs the user\'s answer', recoveryAttempted: 'Asked the user' } });

  // Act
  const error = f.refusal({ action: 'advance', taskId: 'later' });

  // Assert
  assert.equal(error.code, 'dependency-blocked');
  assert.equal(error.conditions.length, 1, JSON.stringify(error.conditions));
  assert.deepEqual([error.conditions[0].subject, error.conditions[0].cause], ['later', error.message]);
  assert.deepEqual(error.conditions[0].ways[0], { operation: 'unblock', fields: { taskId: 'code' } });
});

test('a completed dependent\'s refusal carries its own gate\'s condition, not another task\'s dependency of the same code', t => {
  // Arrange: later requires code and waiting requires other; code, other and later complete, waiting stays open, then blocks reopen
  // code and other, so status lists waiting's dependency on other but nothing for the completed later.
  // A second open task on the same prerequisite gives a condition with the refusal's very cause, which must not be carried either.
  const f = fixture(t, [CODE_TASK, { ...CODE_TASK, id: 'other' }, { ...CODE_TASK, id: 'later', requires: ['code'] }, { ...CODE_TASK, id: 'waiting', requires: ['other'] }, { ...CODE_TASK, id: 'sharing', requires: ['code'] }]);
  completeTask(f, 'code');
  completeTask(f, 'other');
  completeTask(f, 'later');
  const blocker = { kind: 'user-decision', reason: 'The scope needs the user\'s answer', recoveryAttempted: 'Asked the user' };
  f.act({ action: 'block', taskId: 'code', blocker });
  f.act({ action: 'block', taskId: 'other', blocker });
  assert.ok(conditionsOf(f.status(), 'dependency-blocked', 'waiting').length > 0, 'the fixture lists another task\'s dependency of the same code');

  // Act
  const error = f.refusal({ action: 'advance', taskId: 'later' });

  // Assert
  assert.equal(error.code, 'dependency-blocked');
  assert.deepEqual(error.conditions.map(entry => [entry.subject, entry.cause]), [['later', error.message]]);
  assert.deepEqual(error.conditions[0].ways[0], { operation: 'unblock', fields: { taskId: 'code' } });
});

test('an unsettled closing finding is named in the closing refusal\'s cause, in the message and the condition alike', t => {
  // Arrange: after triage, a complete closing docs review raises one finding, and nothing else holds completion.
  const f = fixture(t);
  completeTask(f);
  close(f);
  f.write(BACKLOG, '# Bugs\n\nTracked after triage.\n');
  f.review(CLOSING_TARGET, 'docs', ['code'], [finding('entry', 'The entry misstates the change')]);
  const id = f.findingId('entry', CLOSING_TARGET);
  const before = f.status();

  // Act
  const error = f.refusal({ action: 'complete' });

  // Assert
  assert.equal(error.code, 'closing-review-unresolved');
  assert.match(error.message, new RegExp(`Findings ${id} are not settled`));
  assert.ok(!/latest review is not a complete/.test(error.message), error.message);
  assertParity(before, error, 'closing-review-unresolved', 'run');
});

test('a prerequisite\'s conditions come before the dependency that names it, whatever the queue order', t => {
  // Arrange
  const f = fixture(t, [{ ...CODE_TASK, id: 'later', requires: ['code'] }, CODE_TASK]);
  f.act({ action: 'start-task', taskId: 'code' });

  // Act
  const subjects = f.status().conditions.map(entry => entry.subject);

  // Assert
  assert.ok(subjects.indexOf('code') < subjects.indexOf('later'), JSON.stringify(subjects));
});

test('spec readiness after the governing spec goes missing names restoring it, not an assessment', t => {
  // Arrange
  const f = fixture(t, SPEC_TASKS);
  completeSpecTask(f);

  // Act
  fs.rmSync(path.join(f.root, SPEC));
  const [listed] = conditionsOf(f.status(), 'spec-review-required', 'run');

  // Assert
  assert.equal(listed.ways[0].outside, true);
  assert.match(listed.ways[0].step, /^Restore SPEC\.md/);
  assert.ok(!listed.ways.some(way => way.operation === 'dispatch'), JSON.stringify(listed.ways));
});

test('a confirmed verdict that an edit made stale is routed back to a skeptic, not to a disposition dispose would refuse', t => {
  // Arrange
  const f = fixture(t);
  toReview(f);
  f.review('code', 'code', ['code'], [finding('boundary')]);
  const id = f.findingId('boundary');
  f.act({ action: 'validate', taskId: 'code', findingId: id, validation: { session: 'skeptic-boundary', attributionVerified: true, verdict: 'confirmed', evidence: 'Checked against the change', repairProposal: 'Correct the boundary', snapshot: snapshot(f.root, ['src.js']) } });

  // Act
  f.write('src.js', 'module.exports = 3;\n');
  const [listed] = conditionsOf(f.status(), 'review-required', 'code');

  // Assert
  assert.deepEqual(listed.ways, [{ operation: 'dispatch', fields: { taskId: 'code', review: { kind: 'skeptic' } }, about: [id] }]);
  assert.equal(f.refusal({ action: 'dispose', taskId: 'code', findingId: id, disposition: 'skip', reason: 'Accepted', obligation: { classification: 'optional', basis: 'The accepted outcome' } }).code, 'stale-validation');
});

test('a complete delivery whose report awaits its recipient lists that on the judged status read, not on a mutation\'s brief', async t => {
  // Arrange
  const f = fixture(t);
  completeTask(f);
  close(f);
  const completed = f.act({ action: 'complete' });

  // Act
  const read = await f.cli({ action: 'status' });
  const mutation = await f.cli({ action: 'followup', item: { id: 'later', context: 'Optional cleanup', recommendation: 'Track' } });

  // Assert
  assert.equal(completed.status, 'complete');
  const [pending] = conditionsOf(read, 'report-delivery-pending', 'run');
  assert.deepEqual([pending.holds, pending.ways], ['the next handover', [{ operation: 'report-delivered', fields: {} }]]);
  assert.deepEqual(mutation.conditions, []);
  f.waysValid(read);
});

test('a complete delivery whose saved report changed before its delivery names recording the report again first', async t => {
  // Arrange
  const f = fixture(t);
  completeTask(f);
  close(f);
  f.act({ action: 'complete' });
  const recorded = f.store.read().closing.reportEvidence.path;

  // Act
  f.write(recorded, '# Edited after it was recorded\n');
  const read = await f.cli({ action: 'status' });

  // Assert
  const [pending] = conditionsOf(read, 'report-delivery-pending', 'run');
  assert.deepEqual(pending.ways.slice(0, 2), [{ operation: 'report', fields: { path: recorded } }, { operation: 'report-delivered', fields: {} }]);
  assert.match(pending.cause, /missing or changed: the delivery's owner rewrites it/);
  // A successor cannot record a report, so the condition also names the steps it can take: restoring the recorded bytes, or the close.
  const sha256 = f.store.read().closing.reportEvidence.sha256;
  assert.deepEqual(pending.ways.slice(2).map(way => way.outside), [true, true]);
  assert.ok(pending.ways[2].step.includes(`restore ${recorded} to the recorded bytes (sha256 ${sha256})`), pending.ways[2].step);
  assert.match(pending.ways[3].step, /administrative close, waiving its report/);
  assert.match(pending.cause, /not the delivery's owner cannot record a report/);
  f.waysValid(read);
});

test('the hook brief leaves the saved report unread, while the full status still compares it and the report notice still sees the change', t => {
  // Arrange
  const f = fixture(t);
  completeTask(f);
  close(f);
  f.act({ action: 'complete' });
  const recorded = f.store.read().closing.reportEvidence.path;
  f.write(recorded, '# Edited after it was recorded\n');
  const reads = [];
  const readFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    reads.push(String(file));
    return readFileSync.call(fs, file, ...rest);
  });

  // Act
  const hook = obligationBrief(f.store.read(), f.root, { verifyFreshness: false, conditions: false });
  const hookReads = reads.splice(0);
  const full = obligationBrief(f.store.read(), f.root);

  // Assert
  assert.equal(hook.report.current, 'reconcile at acceptance');
  assert.ok(!hookReads.some(file => file.endsWith(path.basename(recorded))), JSON.stringify(hookReads));
  assert.equal(full.report.current, false);
  assert.ok(reads.some(file => file.endsWith(path.basename(recorded))), 'the tracker sees the full status read the report');
  assert.equal(require('../internal/runtime/lifecycle').reportNotice(f.store.read(), f.root).current, false);
});

test('a stopped delivery lists its stop first, with resumption as the way, before any gated work', t => {
  // Arrange
  const f = fixture(t);
  f.act({ action: 'start-task', taskId: 'code' });

  // Act
  f.act({ action: 'stop', kind: 'user-stop', reason: 'The user paused the run' });
  const brief = f.status();

  // Assert
  assert.deepEqual([brief.conditions[0].code, brief.conditions[0].holds, brief.conditions[0].ways.map(way => way.operation)], ['run-stopped', 'all work on the run except bookkeeping', [null, 'resume']]);
  assert.match(brief.conditions[0].cause, /The user paused the run/);
  assert.equal(f.refusal({ action: 'advance', taskId: 'code' }).message, 'The run is stopped; explicit resumption is required before more work');
  f.waysValid(brief);
});

test('a stopped run with a worker still recorded as running names its reconciliation before resumption, not a wait that cannot end it', async t => {
  // Arrange
  const f = fixture(t);
  await f.cli({ action: 'worker', worker: { id: 'helper', session: 'helper-session', assignment: 'Fixture work', role: 'implementer', writes: [] } });

  // Act
  f.act({ action: 'stop', kind: 'user-stop', reason: 'The user paused the run' });
  const brief = f.status();

  // Assert
  const ways = brief.conditions[0].ways;
  assert.deepEqual(ways.map(way => way.operation), [null, 'worker-finished', null, 'resume']);
  assert.ok(!brief.conditions.flatMap(entry => entry.ways).some(way => way.operation === 'wait'), JSON.stringify(brief.conditions));
  f.waysValid(brief);
});

test('a worker registered in the host is observed there and recorded with worker-finished, never awaited with wait, which cannot see it end', async t => {
  // Arrange: on a running delivery the controller registers a native reviewer, which holds the run's completion.
  const f = fixture(t);
  await f.cli({ action: 'worker', worker: { id: 'native', session: 'native-session', assignment: 'Review the change', role: 'reviewer', writes: [] } });

  // Act
  const brief = f.status();

  // Assert
  const ways = brief.conditions.flatMap(entry => entry.ways).filter(way => way.fields?.workerId === 'native' || way.outside && way.step.includes('native'));
  assert.ok(ways.some(way => way.operation === 'worker-finished'), JSON.stringify(brief.conditions));
  assert.ok(!brief.conditions.flatMap(entry => entry.ways).some(way => way.operation === 'wait'), JSON.stringify(brief.conditions));
  f.waysValid(brief);
});

test('a running delivery past its deadline lists the limit first, with its stop, and no wait for a worker the deadline ends', async t => {
  // Arrange
  const f = fixture(t);
  f.act({ action: 'start-task', taskId: 'code' });
  await f.cli({ action: 'worker', worker: { id: 'helper', session: 'helper-session', assignment: 'Fixture work', role: 'implementer', writes: [] } });

  // Act: the deadline passes while the run is still running, before any stop is recorded.
  f.store.update(actor, f.store.read().revision, 'fixture-deadline-passed', state => { state.limits = { deadlineUtc: '2020-01-01T00:00:00Z' }; });
  const brief = f.status();

  // Assert
  assert.deepEqual([brief.conditions[0].code, brief.conditions[0].holds, brief.conditions[0].ways.map(way => way.operation)], ['resource-limit', 'all work on the run except bookkeeping', [null, 'worker-finished', null, 'stop']]);
  assert.ok(!brief.conditions.flatMap(entry => entry.ways).some(way => way.operation === 'wait'), JSON.stringify(brief.conditions));
  assert.equal(f.refusal({ action: 'advance', taskId: 'code' }).message, 'The authorized run deadline has been reached');
  f.waysValid(brief);
});

test('a spent dispatch allowance comes after the work and recovery it does not hold, even when the next due way is a dispatch', t => {
  // Arrange: the first queued task waits on a review dispatch, and an independent second one on a check.
  const f = fixture(t, [{ ...CODE_TASK, id: 'reviewed' }, CODE_TASK]);
  toReview(f, 'reviewed');
  f.act({ action: 'start-task', taskId: 'code' });

  // Act
  f.store.update(actor, f.store.read().revision, 'fixture-allowance-spent', state => { state.limits = { maxDispatches: 0 }; state.dispatches = 0; });
  const conditions = f.status().conditions;

  // Assert: the first way is one the runtime admits, the check; the allowance follows the work it does not hold, and the review the
  // spent allowance holds stays listed after it.
  assert.equal(conditions[0].ways[0].operation, 'check');
  const allowance = conditions.findIndex(entry => entry.code === 'resource-limit');
  const review = conditions.findIndex(entry => entry.subject === 'reviewed' && entry.ways[0].operation === 'dispatch');
  assert.deepEqual([conditions[allowance].holds, conditions[allowance].ways.map(way => way.operation)], ['model dispatches', [null, 'stop']]);
  assert.ok(allowance > 0 && review > allowance, JSON.stringify(conditions.map(entry => entry.code)));
  assert.equal(conditions.filter(entry => entry.code === 'resource-limit').length, 1);
  f.waysValid();
});

test('a task whose ID is run is a task, not the delivery: with the allowance spent its check still precedes the limit', t => {
  // Arrange: the first queued task waits on a review dispatch, and an independent second one, named run, on a check.
  const f = fixture(t, [{ ...CODE_TASK, id: 'reviewed' }, { ...CODE_TASK, id: 'run' }]);
  toReview(f, 'reviewed');
  f.act({ action: 'start-task', taskId: 'run' });

  // Act
  f.store.update(actor, f.store.read().revision, 'fixture-allowance-spent', state => { state.limits = { maxDispatches: 0 }; state.dispatches = 0; });
  const conditions = f.status().conditions;

  // Assert
  assert.deepEqual([conditions[0].subject, conditions[0].ways[0].operation], ['run', 'check'], JSON.stringify(conditions.map(entry => [entry.code, entry.subject])));
  assert.ok(conditions.findIndex(entry => entry.code === 'resource-limit') > 0, JSON.stringify(conditions.map(entry => entry.code)));
});

test('a completed task whose ID is run carries its own gate\'s condition, not another task\'s dependency', t => {
  // Arrange: run requires code and waiting requires other; code, other and run complete, waiting stays open, then blocks reopen code
  // and other, so status lists waiting's dependency on other but nothing for the completed run.
  const f = fixture(t, [CODE_TASK, { ...CODE_TASK, id: 'other' }, { ...CODE_TASK, id: 'run', requires: ['code'] }, { ...CODE_TASK, id: 'waiting', requires: ['other'] }]);
  completeTask(f, 'code');
  completeTask(f, 'other');
  completeTask(f, 'run');
  const blocker = { kind: 'user-decision', reason: 'The scope needs the user\'s answer', recoveryAttempted: 'Asked the user' };
  f.act({ action: 'block', taskId: 'code', blocker });
  f.act({ action: 'block', taskId: 'other', blocker });

  // Act
  const error = f.refusal({ action: 'advance', taskId: 'run' });

  // Assert
  assert.equal(error.code, 'dependency-blocked');
  assert.deepEqual(error.conditions.map(entry => [entry.subject, entry.cause]), [['run', error.message]]);
  assert.deepEqual(error.conditions[0].ways[0], { operation: 'unblock', fields: { taskId: 'code' } });
});

test('on a bound run, observing the operation that holds the project lease comes before a mutation the launcher would refuse', t => {
  // Arrange: two independent tasks; the first waits on its check in implementation, while a bound dispatch for the second is running.
  const f = fixture(t, [CODE_TASK, { ...CODE_TASK, id: 'other' }]);
  f.act({ action: 'start-task', taskId: 'code' });
  f.act({ action: 'start-task', taskId: 'other' });
  f.store.update(actor, f.store.read().revision, 'fixture-bound-dispatch', state => {
    state.resourceMode = 'bound';
    state.resources = { schema: 1, store: fs.realpathSync.native(f.root), registration: 'a'.repeat(64), session: actor.session, identity: '3.3.51-' + 'b'.repeat(64) };
    state.executionResources = state.resources;
    state.workers.push({ id: 'bound-lead', role: 'reviewer', taskId: 'other', status: 'running', phase: 'launched', session: null, writes: [], assignment: 'Assess', runnerPid: process.pid });
  });
  const development = fixture(t, [CODE_TASK, { ...CODE_TASK, id: 'other' }]);
  development.act({ action: 'start-task', taskId: 'code' });
  development.store.update(actor, development.store.read().revision, 'fixture-dispatch', state => {
    state.workers.push({ id: 'lead', role: 'reviewer', taskId: 'other', status: 'running', phase: 'launched', session: null, writes: [], assignment: 'Assess', runnerPid: process.pid });
  });
  // A worker the controller registers holds no launcher operation once its registration returns.
  const registered = fixture(t, [CODE_TASK, { ...CODE_TASK, id: 'other' }]);
  registered.act({ action: 'start-task', taskId: 'code' });
  registered.store.update(actor, registered.store.read().revision, 'fixture-bound', state => {
    state.resourceMode = 'bound';
    state.resources = { schema: 1, store: fs.realpathSync.native(registered.root), registration: 'a'.repeat(64), session: actor.session, identity: '3.3.51-' + 'b'.repeat(64) };
    state.executionResources = state.resources;
  });
  registered.act({ action: 'worker', worker: { id: 'supervising', session: 'supervisor-session', assignment: 'Supervise', role: 'supervisor', writes: [] } });

  // Act
  const conditions = f.status().conditions;
  const unbound = development.status().conditions;
  const supervised = registered.status().conditions;

  // Assert: the lease leads with the worker's ways, and the task's check stays listed after it.
  assert.equal(conditions[0].code, 'resource-operation-busy', JSON.stringify(conditions.map(entry => entry.code)));
  assert.equal(conditions[0].ways[0].fields.workerId, 'bound-lead', JSON.stringify(conditions[0].ways));
  assert.ok(conditions.some(entry => entry.subject === 'code' && entry.ways[0].operation === 'check'), JSON.stringify(conditions.map(entry => [entry.code, entry.subject])));
  assert.ok(!unbound.some(entry => entry.code === 'resource-operation-busy'), JSON.stringify(unbound.map(entry => entry.code)));
  assert.equal(registered.store.read().workers.find(worker => worker.id === 'supervising')?.status, 'running');
  assert.ok(!supervised.some(entry => entry.code === 'resource-operation-busy'), JSON.stringify(supervised.map(entry => entry.code)));
});

test('a spent dispatch allowance comes first when the only open work needs a dispatch, ahead of the closing steps that wait on it', t => {
  // Arrange: one task awaits its first review, and nothing else can proceed.
  const f = fixture(t);
  toReview(f);

  // Act
  f.store.update(actor, f.store.read().revision, 'fixture-allowance-spent', state => { state.limits = { maxDispatches: 0 }; state.dispatches = 0; });
  const conditions = f.status().conditions;

  // Assert
  assert.equal(conditions[0].code, 'resource-limit');
  assert.ok(conditions.findIndex(entry => entry.code === 'retrospective-required') > 0, JSON.stringify(conditions.map(entry => entry.code)));
  assert.ok(conditions.some(entry => entry.subject === 'code' && entry.ways[0].operation === 'dispatch'), JSON.stringify(conditions.map(entry => entry.code)));
});

test('a stale code assessment beside an unvalidated docs finding opens with settling it, in the message and the first way alike', t => {
  // Arrange: a docs review raises a finding on a documented task, an edit then stales the code assessment, and the check is rerun.
  const f = fixture(t);
  toDocumentation(f);
  f.review('code', 'docs', ['code'], [finding('wording')]);
  f.write('lib.js', 'module.exports = 2;\n');
  f.check('code');

  // Act
  const error = f.refusal({ action: 'advance', taskId: 'code', evidence: 'Documentation reconciled' });

  // Assert
  assert.equal(error.code, 'review-required');
  assert.match(error.message, /stale on current inputs: settle the unsettled findings first/);
  assert.deepEqual(error.conditions[0].ways[0].fields.review, { kind: 'skeptic' });
});

test('a stale code assessment while a skeptic validates a docs finding names that skeptic in the message and the first way', t => {
  // Arrange: a docs finding awaits the skeptic already dispatched for it, and an edit stales the code assessment.
  const f = fixture(t);
  toDocumentation(f);
  f.review('code', 'docs', ['code'], [finding('wording')]);
  f.write('lib.js', 'module.exports = 2;\n');
  f.check('code');
  f.store.update(actor, f.store.read().revision, 'fixture-skeptic-running', state => { state.workers.push({ id: 'validating', role: 'skeptic', taskId: 'code', status: 'running', session: null, writes: [], assignment: 'Validate', runnerPid: process.pid }); });

  // Act
  const error = f.refusal({ action: 'advance', taskId: 'code', evidence: 'Documentation reconciled' });

  // Assert
  assert.equal(error.code, 'review-required');
  assert.match(error.message, /observe or reconcile worker validating, the skeptic validating the unsettled findings, first/);
  assert.deepEqual(error.conditions[0].ways[0], { operation: 'wait', fields: { workerId: 'validating' } });
});

test('a refused advance makes no process inspection while its write is open, for a helper-owned check worker', t => {
  // Arrange: an edit stales the code assessment, and a check reservation is known only by its helper, which only an inspection can judge.
  const f = fixture(t);
  toReview(f);
  f.review('code', 'code');
  f.write('lib.js', 'module.exports = 2;\n');
  f.store.update(actor, f.store.read().revision, 'fixture-check-reserved', state => {
    state.tasks.find(task => task.id === 'code').checks.push({ attemptId: 'reserved-check', name: 'Fixture check', passed: false, pending: true, error: 'Reserved execution has no collected result', snapshot: snapshot(f.root, ['src.js']) });
    state.workers.push({ id: 'reserved-check', session: null, role: 'operation', assignment: 'check', action: 'check', taskId: 'code', operationName: 'Fixture check', writes: [], status: 'starting', phase: 'reserved', helperProcess: { pid: 2147483646, created: '1', name: 'node.exe', found: true } });
  });
  const processes = require('../internal/releases/processes');
  const original = processes.ownerAlive;
  let inspections = 0;
  processes.ownerAlive = (...args) => { inspections += 1; return original(...args); };
  t.after(() => { processes.ownerAlive = original; });

  // Act
  const error = f.refusal({ action: 'advance', taskId: 'code' });
  const duringWrite = inspections;

  // Assert: the message names the worker without inspecting it; the conditions, read afterwards, may inspect.
  assert.equal(error.code, 'review-required');
  assert.equal(duringWrite, 0);
  assert.match(error.message, /observe or reconcile worker reserved-check/);
});

test('a stale assessment whose check is still running names that worker, not a rerun, in its message and its first way', t => {
  // Arrange: an edit stales the code assessment, and the task's check has been reserved and is still running.
  const f = fixture(t);
  toReview(f);
  f.review('code', 'code');
  f.write('lib.js', 'module.exports = 2;\n');
  f.store.update(actor, f.store.read().revision, 'fixture-check-running', state => {
    state.tasks.find(task => task.id === 'code').checks.push({ attemptId: 'running-check', name: 'Fixture check', passed: false, pending: true, error: 'Reserved execution has no collected result', snapshot: snapshot(f.root, ['src.js']) });
    state.workers.push({ id: 'running-check', session: null, role: 'operation', assignment: 'check', action: 'check', taskId: 'code', operationName: 'Fixture check', writes: [], status: 'running', phase: 'launched', runnerPid: process.pid });
  });

  // Act
  const error = f.refusal({ action: 'advance', taskId: 'code' });

  // Assert
  assert.equal(error.code, 'review-required');
  assert.match(error.message, /observe or reconcile worker running-check, whose check is still active first/);
  assert.doesNotMatch(error.message, /rerun check/);
  assert.deepEqual(error.conditions[0].ways[0], { operation: 'wait', fields: { workerId: 'running-check' } });
});

test('a stale assessment with a fresh one in flight names that worker in its message, its applicability entry and its first way', t => {
  // Arrange: an edit stales the code assessment, no applicability call is available, and the fresh assessment has started.
  const f = fixture(t);
  toReview(f);
  f.review('code', 'code');
  f.write('lib.js', 'module.exports = 2;\n');
  f.store.update(actor, f.store.read().revision, 'fixture-fresh-in-flight', state => { state.workers.push({ id: 'fresh-lead', role: 'reviewer', taskId: 'code', status: 'running', session: null, writes: [], assignment: 'Assess', runnerPid: process.pid }); });

  // Act
  const error = f.refusal({ action: 'advance', taskId: 'code' });
  const brief = f.status();

  // Assert
  assert.equal(error.code, 'review-required');
  assert.match(error.message, /observe worker fresh-lead, the fresh assessment already in flight/);
  assert.match(brief.assessmentApplicability.find(item => item.taskId === 'code').next, /^Observe worker fresh-lead, the fresh assessment already in flight/);
  assert.deepEqual(error.conditions[0].ways[0], { operation: 'wait', fields: { workerId: 'fresh-lead' } });
});

test('a run stopped past its deadline offers no resumption, which would restore no work', t => {
  // Arrange
  const f = fixture(t);
  f.act({ action: 'start-task', taskId: 'code' });
  f.store.update(actor, f.store.read().revision, 'fixture-deadline-passed', state => { state.limits = { deadlineUtc: '2020-01-01T00:00:00Z' }; });

  // Act
  f.act({ action: 'stop', kind: 'resource-limit', reason: 'The authorized run deadline has been reached' });
  const [stopped] = f.status().conditions;

  // Assert
  assert.equal(stopped.code, 'run-stopped');
  assert.ok(!stopped.ways.some(way => way.operation === 'resume'), JSON.stringify(stopped.ways));
  assert.match(stopped.ways.at(-1).step, /resumption cannot restore work/);
  f.waysValid();
});

test('findings carried across a reset closing record name the step that creates the next record before the closing review', t => {
  // Arrange: the closure-pending state, whose new retrospective cleared the closing record and its report.
  const f = fixture(t);
  COMMAND_CASES.find(([code]) => code === 'closure-pending')[3](f);

  // Act: before and after the replacement report is recorded.
  const [beforeReport] = conditionsOf(f.status(), 'closure-pending', 'run');
  f.write('.nightshift/runs/reports/replacement.md', '# Replacement report\n');
  f.act({ action: 'report', path: '.nightshift/runs/reports/replacement.md' });
  const afterReport = f.status().conditions;

  // Assert
  assert.equal(beforeReport.ways[0].operation, 'report', JSON.stringify(beforeReport.ways));
  assert.deepEqual([afterReport[0].code, afterReport[0].subject, afterReport[0].ways[0]], ['closure-pending', 'run', { operation: 'triage', fields: {} }]);
  assert.ok(![...beforeReport.ways, ...afterReport[0].ways].some(way => way.operation === 'dispatch'), JSON.stringify(afterReport[0].ways));
  f.waysValid();
  // Past triage the new closing record carries the finding but no review of its lineage; the closure way names no code dispatch on the
  // closing record, and with no dispatch receipt in the lineage it names restoring that receipt.
  f.act({ action: 'triage', evidence: 'Follow-ups triaged again' });
  const afterTriage = f.status().conditions.flatMap(entry => entry.ways);
  assert.ok(!afterTriage.some(way => way.operation === 'dispatch' && way.fields.taskId === CLOSING_TARGET && way.fields.review.kind === 'code'), JSON.stringify(afterTriage));
  assert.ok(afterTriage.some(way => way.outside && /No dispatch with a saved receipt remains in lineage/.test(way.step)), JSON.stringify(afterTriage));
  f.waysValid();
  // With the raising dispatch's receipt saved, the closure way resumes it as the docs review the closing record takes.
  const lineage = f.store.read().closing.docs.findings.find(item => item.pendingClosure).pendingClosure.lineage;
  f.write('.nightshift/runs/reviews/closing-lead/receipt.json', JSON.stringify({ session: 'closing-lead-session', host: 'claude' }));
  f.store.update(actor, f.store.read().revision, 'fixture-closing-dispatch', state => { state.workers.push({ id: lineage, role: 'reviewer', taskId: CLOSING_TARGET, status: 'complete', session: null, writes: [], assignment: 'Assess', artifactDirectory: '.nightshift/runs/reviews/closing-lead' }); });
  const resumed = f.status().conditions.flatMap(entry => entry.ways).find(way => way.operation === 'dispatch' && way.fields.review.resume === lineage);
  // The fixture's imported reviews carry readable ids rather than dispatch UUIDs, so this resume is checked by its fields alone.
  assert.deepEqual(resumed?.fields, { taskId: CLOSING_TARGET, review: { kind: 'docs', resume: lineage } });
});

test('an open governing spec task holding a code task names its own next work, not an advance it would refuse', t => {
  // Arrange: the code task is queued first, without a requires edge to its spec task, which waits in review without an assessment.
  const f = fixture(t, [{ ...CODE_TASK, agreement: { ...CODE_TASK.agreement, spec: SPEC, specReviewTaskId: 'spec' } }, { id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Agreed spec', spec: SPEC } }]);
  f.write(SPEC, '# Spec\n');
  toDocumentation(f);
  f.review('code', 'docs');
  f.act({ action: 'advance', taskId: 'code' });
  f.act({ action: 'start-task', taskId: 'spec' });
  f.act({ action: 'advance', taskId: 'spec' });

  // Act
  const [listed] = conditionsOf(f.status(), 'spec-review-required', 'code');

  // Assert
  assert.deepEqual(listed.ways[0], { operation: 'dispatch', fields: { taskId: 'spec', review: { kind: 'spec' } } });
  f.waysValid();
});

test('an open governing spec task waiting on upstream work names that work\'s own next step, not an advance it would refuse', t => {
  // Arrange: the spec task requires prep, which is still in implementation without its check.
  const f = fixture(t, [{ ...CODE_TASK, agreement: { ...CODE_TASK.agreement, spec: SPEC, specReviewTaskId: 'spec' } }, { id: 'spec', title: 'Spec', kind: 'spec', requires: ['prep'], agreement: { source: 'User', outcome: 'Agreed spec', spec: SPEC } }, { ...CODE_TASK, id: 'prep' }]);
  f.write(SPEC, '# Spec\n');
  toDocumentation(f);
  f.review('code', 'docs');
  f.act({ action: 'advance', taskId: 'code' });
  f.act({ action: 'start-task', taskId: 'prep' });

  // Act
  const [listed] = conditionsOf(f.status(), 'spec-review-required', 'code');

  // Assert
  assert.deepEqual(listed.ways[0], { operation: 'check', fields: { taskId: 'prep', check: {} } });
  f.waysValid();
});

test('a hook brief names upstream work by its advance, reading no gate that needs freshness', t => {
  // Arrange: the upstream task waits on a check, which only a verified read can establish.
  const f = fixture(t, [CODE_TASK, { ...CODE_TASK, id: 'later', requires: ['code'] }]);
  f.act({ action: 'start-task', taskId: 'code' });

  // Act
  const hook = obligationBrief(f.store.read(), f.root, { verifyFreshness: false });
  const verified = f.status();

  // Assert
  assert.deepEqual(conditionsOf(hook, 'dependency-blocked', 'later')[0].ways, [{ operation: 'advance', fields: { taskId: 'code' } }]);
  assert.deepEqual(conditionsOf(verified, 'dependency-blocked', 'later')[0].ways, [{ operation: 'check', fields: { taskId: 'code', check: {} } }]);
});

test('a prerequisite reached through two paths adds its way once', t => {
  // Arrange: top requires left and right, which both require code, which waits on a check.
  const f = fixture(t, [CODE_TASK, { ...CODE_TASK, id: 'left', requires: ['code'] }, { ...CODE_TASK, id: 'right', requires: ['code'] }, { ...CODE_TASK, id: 'top', requires: ['left', 'right'] }]);
  f.act({ action: 'start-task', taskId: 'code' });

  // Act
  const [listed] = conditionsOf(f.status(), 'dependency-blocked', 'top');

  // Assert
  assert.deepEqual(listed.ways, [{ operation: 'check', fields: { taskId: 'code', check: {} } }]);
  f.waysValid();
});

test('a prerequisite reached through a shared governing spec adds its way once', t => {
  // Arrange: join requires left and right, both ready to complete but for their shared governing spec, which requires prep's check.
  const governed = id => ({ ...CODE_TASK, id, agreement: { ...CODE_TASK.agreement, spec: SPEC, specReviewTaskId: 'spec' } });
  const f = fixture(t, [governed('left'), governed('right'), { id: 'spec', title: 'Spec', kind: 'spec', requires: ['prep'], agreement: { source: 'User', outcome: 'Agreed spec', spec: SPEC } }, { ...CODE_TASK, id: 'prep' }, { ...CODE_TASK, id: 'join', requires: ['left', 'right'] }]);
  f.write(SPEC, '# Spec\n');
  for (const id of ['left', 'right']) {
    toDocumentation(f, id);
    f.review(id, 'docs');
    f.act({ action: 'advance', taskId: id });
  }
  f.act({ action: 'start-task', taskId: 'prep' });

  // Act
  const [listed] = conditionsOf(f.status(), 'dependency-blocked', 'join');

  // Assert
  assert.deepEqual(listed.ways, [{ operation: 'check', fields: { taskId: 'prep', check: {} } }]);
  f.waysValid();
});

test('a review-gate cause names a finding that a relevance decision raised on another task', t => {
  // Arrange: a cumulative code assessment covers both tasks, and a relevance response on its owner raises a finding that covers the other.
  const f = fixture(t, [CODE_TASK, { ...CODE_TASK, id: 'second' }]);
  toReview(f);
  toReview(f, 'second');
  f.review('code', 'code', ['code', 'second']);
  const original = f.task('code').reviews.at(-1);
  f.review('code', 'code', ['second'], [finding('relevance-raised')], {
    relevance: { requestId: original.requestId, originalHash: require('../internal/runtime/applicability').identity(original), taskIds: ['second'], originalInputsAvailable: true },
    continues: { kind: 'resumed', requestId: original.requestId, session: original.session }, lineage: original.requestId, session: original.session,
    dimensions: [], broad: false, applicability: [{ id: 'second', outcome: 'preserve', evidence: 'The change preserves the assessed behavior' }],
  });
  const raised = f.findingId('relevance-raised');

  // Act
  const [listed] = conditionsOf(f.status(), 'review-required', 'second');

  // Assert
  assert.ok(listed.cause.includes(raised), listed.cause);
});

test('a worker whose recorded runner is gone is named for reconciliation, not a wait that returns at once', async t => {
  // Arrange: an operation worker records its runner before its terminal update, and the runner then ends without that update.
  const f = fixture(t);
  await f.cli({ action: 'worker', worker: { id: 'helper', session: 'helper-session', assignment: 'Fixture work', role: 'implementer', writes: [] } });
  f.store.update(actor, f.store.read().revision, 'fixture-runner-lost', state => { Object.assign(state.workers.find(worker => worker.id === 'helper'), { status: 'running', runnerPid: 2147483646 }); });

  // Act
  const ways = f.status().conditions.flatMap(entry => entry.ways);

  // Assert
  assert.ok(ways.some(way => way.operation === 'worker-finished' && way.fields.workerId === 'helper'), JSON.stringify(ways));
  assert.ok(!ways.some(way => way.operation === 'wait'), JSON.stringify(ways));
  f.waysValid();
});

test('a pending check whose reserving worker is still running is named with that worker, not a rerun that would supersede it', t => {
  // Arrange: a check reservation saves its pending record and its worker, whose runner is this live process.
  const f = fixture(t);
  f.act({ action: 'start-task', taskId: 'code' });
  f.store.update(actor, f.store.read().revision, 'fixture-check-reserved', state => {
    state.tasks.find(task => task.id === 'code').checks.push({ attemptId: 'reserved-check', name: 'Fixture check', passed: false, pending: true, error: 'Reserved execution has no collected result', snapshot: snapshot(f.root, ['src.js']) });
    state.workers.push({ id: 'reserved-check', session: null, role: 'operation', assignment: 'check', action: 'check', taskId: 'code', operationName: 'Fixture check', writes: [], status: 'running', phase: 'launched', runnerPid: process.pid });
  });

  // Act
  const [listed] = conditionsOf(f.status(), 'verification-required', 'code');

  // Assert
  assert.deepEqual(listed.ways, [{ operation: 'wait', fields: { workerId: 'reserved-check' } }]);
  f.waysValid();
});

test('a stale docs assessment with an undisposed finding names that finding, and its message the order of its first way', t => {
  // Arrange: a docs assessment raises a finding, and an edit stales the assessment before the finding is validated.
  const f = fixture(t);
  toDocumentation(f);
  f.review('code', 'docs', ['code'], [finding('wording')]);
  const id = f.findingId('wording');
  f.write('README.md', '# Project, edited\n');

  // Act
  const error = f.refusal({ action: 'advance', taskId: 'code', evidence: 'Documentation reconciled' });

  // Assert
  assert.equal(error.code, 'docs-review-required');
  assert.ok(error.message.includes(id), error.message);
  assert.match(error.message, /settle the unsettled findings first/);
  assert.deepEqual(error.conditions[0].ways[0], { operation: 'dispatch', fields: { taskId: 'code', review: { kind: 'skeptic' } }, about: [id] });
});

test('an assessment already in flight is named in place of another dispatch that would duplicate it', t => {
  // Arrange: a task awaits its first code assessment, whose dispatch has reserved its worker.
  const f = fixture(t);
  toReview(f);
  f.store.update(actor, f.store.read().revision, 'fixture-assessment-reserved', state => { state.workers.push({ id: 'lead-in-flight', role: 'reviewer', taskId: 'code', status: 'starting', session: null, writes: [], assignment: 'Assess', runnerPid: process.pid }); });

  // Act
  const [listed] = conditionsOf(f.status(), 'review-required', 'code');

  // Assert
  assert.deepEqual(listed.ways, [{ operation: 'wait', fields: { workerId: 'lead-in-flight' } }]);
});

test('a refusal derives its conditions after its write, reading a helper-owned reservation as status does', t => {
  // Arrange: work remains, and a reservation whose helper ended is known only by its identity, which an inspection establishes.
  const f = fixture(t);
  f.store.update(actor, f.store.read().revision, 'fixture-helper-lost', state => { state.workers.push({ id: 'helper', role: 'operation', taskId: 'code', status: 'starting', session: null, writes: [], assignment: 'check', helperProcess: { pid: 2147483646, created: '1', name: 'node.exe', found: true } }); });
  const before = f.status();

  // Act
  const error = f.refusal({ action: 'retrospective', evidence: 'Too early' });

  // Assert: the conditions are an accessor that derives when first read, after the refused write released its lock, and they name the
  // reservation's reconciliation as status does.
  assert.equal(error.code, 'closing-before-work');
  assert.equal(typeof Object.getOwnPropertyDescriptor(error, 'conditions').get, 'function');
  assertParity(before, error, 'closing-before-work', 'run');
  assert.ok(error.conditions[0].ways.some(way => way.operation === 'worker-finished' && way.fields.workerId === 'helper'), JSON.stringify(error.conditions[0].ways));
});

test('a dispatch way carries the base the run recorded at its first dispatch', t => {
  // Arrange: dispatch records the base of the run's first review, and every later dispatch must repeat it.
  const f = fixture(t);
  toReview(f);
  const baseSha = 'b'.repeat(40);
  f.store.update(actor, f.store.read().revision, 'fixture-first-dispatch-base', state => { state.baseSha = baseSha; });

  // Act
  const dispatches = f.status().conditions.flatMap(entry => entry.ways).filter(way => way.operation === 'dispatch');

  // Assert
  assert.ok(dispatches.length > 0);
  assert.ok(dispatches.every(way => way.fields.review.baseSha === baseSha), JSON.stringify(dispatches));
  f.waysValid();
});

test('a reservation whose helper ended before recording its runner is named for reconciliation, not a wait until timeout', async t => {
  // Arrange: an operation reservation saves its helper process before its runner, and the helper then ends without either update.
  const f = fixture(t);
  await f.cli({ action: 'worker', worker: { id: 'helper', session: 'helper-session', assignment: 'Fixture work', role: 'implementer', writes: [] } });
  f.store.update(actor, f.store.read().revision, 'fixture-helper-lost', state => { Object.assign(state.workers.find(worker => worker.id === 'helper'), { status: 'starting', helperProcess: { pid: 2147483646, created: '1', name: 'node.exe', found: true } }); });

  // Act
  const ways = f.status().conditions.flatMap(entry => entry.ways);

  // Assert
  assert.ok(ways.some(way => way.operation === 'worker-finished' && way.fields.workerId === 'helper'), JSON.stringify(ways));
  assert.ok(!ways.some(way => way.operation === 'wait'), JSON.stringify(ways));
  f.waysValid();
});

for (const [label, confirmed] of [['changed before its delivery', false], ['already confirmed', true]]) {
  test(`a report refused on a complete delivery while a closing worker holds the closing state names that worker, as status does, with the report ${label}`, t => {
    // Arrange: a closing check's worker lost its termination evidence after completion; report also records a replacement after confirmation.
    const f = fixture(t);
    completeTask(f);
    close(f);
    f.act({ action: 'complete' });
    if (confirmed) f.act({ action: 'report-delivered', authority: 'The user read the report' });
    f.store.update(actor, f.store.read().revision, 'fixture-closing-worker', state => { state.workers.push({ id: 'closing-check', session: null, role: 'operation', assignment: 'check', action: 'check', taskId: CLOSING_TARGET, writes: [], status: 'unverified' }); });
    f.write('.nightshift/runs/reports/fixture.md', '# Changed report\n');
    const before = f.status();

    // Act
    const error = f.refusal({ action: 'report', path: '.nightshift/runs/reports/fixture.md' });

    // Assert
    assert.equal(error.code, 'retrospective-required');
    assert.match(error.message, /worker closing-check$/);
    assert.deepEqual(error.conditions[0], before.conditions[0]);
    assert.ok(error.conditions[0].ways.some(way => way.operation === 'worker-finished' && way.fields.workerId === 'closing-check'), JSON.stringify(error.conditions[0].ways));
  });
}

for (const [label, timeoutMs, inspected] of [['with no time left makes no helper inspection', 0, false], ['bounds a helper inspection by the time left', 1000, true]]) {
  test(`wait ${label}`, async t => {
    // Arrange: a reservation whose helper is known only by its identity, and an inspection that uses its whole budget.
    const f = fixture(t);
    const state = { ...f.store.read(), workers: [{ id: 'helper', role: 'operation', status: 'starting', helperProcess: { pid: 2147483646, created: '1', name: 'node.exe', found: true } }] };
    let clock = 0;
    const budgets = [];
    const ownerAlive = (owner, cwd, options) => {
      budgets.push(options?.budgetMs);
      clock += options?.budgetMs ?? 30000;
      return null;
    };

    // Act
    const observed = await require('../internal/runtime/wait').awaitWorker({ root: f.root, read: () => state }, { workerId: 'helper', timeoutMs }, { now: () => clock, sleep: async () => {}, ownerAlive });

    // Assert
    assert.equal(observed.reason, 'timeout');
    assert.equal(budgets.length > 0, inspected);
    assert.ok(budgets.every(budget => budget <= timeoutMs), JSON.stringify(budgets));
    assert.ok(observed.elapsedMs <= timeoutMs, String(observed.elapsedMs));
  });
}

for (const [label, deadlineAheadMs, inspected] of [['past its run deadline makes no helper inspection', -1000, false], ['bounds a helper inspection by the run deadline', 2000, true]]) {
  test(`wait ${label}`, async t => {
    // Arrange: a helper-owned reservation on a run with a deadline, waited on with the default timeout.
    const f = fixture(t);
    let clock = Date.parse('2026-12-07T00:00:00Z');
    const state = { ...f.store.read(), limits: { deadlineUtc: new Date(clock + deadlineAheadMs).toISOString() }, workers: [{ id: 'helper', role: 'operation', status: 'starting', helperProcess: { pid: 2147483646, created: '1', name: 'node.exe', found: true } }] };
    const budgets = [];
    const ownerAlive = (owner, cwd, options) => {
      budgets.push(options?.budgetMs);
      clock += options?.budgetMs ?? 30000;
      return null;
    };

    // Act
    const observed = await require('../internal/runtime/wait').awaitWorker({ root: f.root, read: () => state }, { workerId: 'helper' }, { now: () => clock, sleep: async () => {}, ownerAlive });

    // Assert
    assert.equal(observed.reason, 'deadline');
    assert.equal(budgets.length > 0, inspected);
    assert.ok(budgets.every(budget => budget <= deadlineAheadMs), JSON.stringify(budgets));
  });
}

test('a hook brief makes no process identity inspection for a helper-owned reservation, and a caller can skip conditions', async t => {
  // Arrange: a reservation whose helper ended before it recorded a runner, which only an identity inspection can establish.
  const f = fixture(t);
  await f.cli({ action: 'worker', worker: { id: 'helper', session: 'helper-session', assignment: 'Fixture work', role: 'implementer', writes: [] } });
  f.store.update(actor, f.store.read().revision, 'fixture-helper-lost', state => { Object.assign(state.workers.find(worker => worker.id === 'helper'), { status: 'starting', helperProcess: { pid: 2147483646, created: '1', name: 'node.exe', found: true } }); });

  // Act
  const hookWays = obligationBrief(f.store.read(), f.root, { verifyFreshness: false }).conditions.flatMap(entry => entry.ways);
  const skipped = obligationBrief(f.store.read(), f.root, { verifyFreshness: false, conditions: false });

  // Assert: the hook names wait, which observes the worker itself, while the status read names reconciliation.
  assert.ok(hookWays.some(way => way.operation === 'wait' && way.fields.workerId === 'helper'), JSON.stringify(hookWays));
  assert.ok(!hookWays.some(way => way.operation === 'worker-finished'), JSON.stringify(hookWays));
  assert.equal('conditions' in skipped, false);
});

test('a triage refused while a closing worker holds the recorded retrospective names that worker, as status does', t => {
  // Arrange: the retrospective, report and triage are recorded, and a closing check then starts.
  const f = fixture(t);
  completeTask(f);
  close(f);
  f.store.update(actor, f.store.read().revision, 'fixture-closing-check', state => { state.workers.push({ id: 'closing-check', session: null, role: 'operation', assignment: 'check', action: 'check', taskId: CLOSING_TARGET, writes: [], status: 'running', runnerPid: process.pid }); });
  const before = f.status();

  // Act
  const error = f.refusal({ action: 'triage', evidence: 'Triaged again' });

  // Assert
  assert.equal(error.code, 'retrospective-required');
  assert.match(error.message, /the recorded one does not count while work remains: worker closing-check$/);
  assert.deepEqual(error.conditions[0].ways, [{ operation: 'wait', fields: { workerId: 'closing-check' } }]);
  assertParity(before, error, 'retrospective-required', 'run');
});

test('a closing refusal names the work that holds the step it would recommend, not a step that would refuse', t => {
  // Arrange: one run whose task is still open, so the retrospective would refuse; another whose retrospective is recorded but whose
  // report is not, so triage would refuse.
  const open = fixture(t);
  open.act({ action: 'start-task', taskId: 'code' });
  const reported = fixture(t);
  completeTask(reported);
  reported.act({ action: 'retrospective', evidence: 'Retrospective recorded' });

  // Act
  const report = open.refusal({ action: 'report', path: '.nightshift/runs/reports/report.md' });
  const complete = reported.refusal({ action: 'complete' });

  // Assert
  assert.equal(report.code, 'retrospective-required');
  assert.deepEqual(report.conditions[0].ways[0], { operation: 'check', fields: { taskId: 'code', check: {} } });
  assert.equal(complete.code, 'closing-required');
  assert.equal(complete.conditions[0].ways[0].operation, 'report');
});

test('the unfinished-work refusal names a prerequisite\'s own work first when a dependent task is queued before it', t => {
  // Arrange: later requires code and is queued first; code waits on its check.
  const f = fixture(t, [{ ...CODE_TASK, id: 'later', requires: ['code'] }, CODE_TASK]);
  f.act({ action: 'start-task', taskId: 'code' });

  // Act
  const error = f.refusal({ action: 'complete' });

  // Assert
  assert.equal(error.code, 'unfinished-work');
  assert.deepEqual(error.conditions[0].ways[0], { operation: 'check', fields: { taskId: 'code', check: {} } });
  assert.ok(!error.conditions[0].ways.some(way => way.operation === 'advance' && way.fields.taskId === 'later'), JSON.stringify(error.conditions[0].ways));
});

test('spec readiness after its completed spec task went stale names the assessment, not a check that cannot clear it', t => {
  // Arrange: the spec task completed with a check over the spec file, and an edit to the spec then stales both.
  const f = fixture(t, SPEC_TASKS);
  f.write(SPEC, '# Spec\n');
  f.act({ action: 'start-task', taskId: 'spec' });
  f.act({ action: 'check', taskId: 'spec', evidence: verifyCommand(f.root, { name: 'Spec check', executable: process.execPath, args: ['--version'], paths: [SPEC] }) });
  f.act({ action: 'advance', taskId: 'spec' });
  f.review('spec', 'spec');
  f.act({ action: 'advance', taskId: 'spec' });
  toDocumentation(f);
  f.review('code', 'docs');
  f.act({ action: 'advance', taskId: 'code' });
  f.write(SPEC, '# Spec, edited\n');

  // Act
  const [listed] = conditionsOf(f.status(), 'spec-review-required', 'code');

  // Assert
  assert.ok(listed.ways.length > 0 && !listed.ways.some(way => way.operation === 'check'), JSON.stringify(listed.ways));
});

test('a complete delivery saved without its kind takes the complete-delivery route on the status read', async t => {
  // Arrange: an earlier release saved deliveries without the kind field.
  const f = fixture(t);
  completeTask(f);
  close(f);
  f.act({ action: 'complete' });
  f.store.update(actor, f.store.read().revision, 'fixture-legacy-kind', state => { delete state.kind; });

  // Act
  const read = await f.cli({ action: 'status' });

  // Assert
  assert.deepEqual(read.conditions.map(entry => entry.code), ['report-delivery-pending']);
});

test('a failed or stale check is named with the command its latest record holds', t => {
  // Arrange
  const f = fixture(t);
  f.act({ action: 'start-task', taskId: 'code' });
  f.check('code');

  // Act
  f.write('src.js', 'module.exports = 4;\n');
  const [listed] = conditionsOf(f.status(), 'verification-required', 'code');

  // Assert
  const { check } = listed.ways[0].fields;
  assert.deepEqual([check.name, check.executable, check.args, check.paths], ['Fixture check', process.execPath, ['--version'], ['src.js']]);
  f.waysValid();
});

test('a stale check whose declared input became a directory names restoring it before the rerun, which the runtime would refuse', async t => {
  // Arrange
  const f = fixture(t);
  f.act({ action: 'start-task', taskId: 'code' });
  f.check('code');

  // Act
  fs.rmSync(path.join(f.root, 'src.js'));
  fs.mkdirSync(path.join(f.root, 'src.js'));
  const [listed] = conditionsOf(f.status(), 'verification-required', 'code');
  const rerun = listed.ways.find(way => way.operation === 'check');
  const refused = await f.cli({ action: 'check', taskId: 'code', check: rerun.fields.check }).then(() => null, error => error);

  // Assert: the rerun the condition lists is refused while the directory stands, so restoring the file comes first.
  assert.equal(refused?.code, 'unsafe-path', String(refused));
  assert.equal(listed.ways[0].outside, true, JSON.stringify(listed.ways));
  assert.match(listed.ways[0].step, /^Restore src\.js as regular files reached through no link, or rerun check Fixture check with its paths revised/);
});

test('a check input whose inspection fails leaves status to name restoring it, rather than failing status', t => {
  // Arrange
  const f = fixture(t);
  f.act({ action: 'start-task', taskId: 'code' });
  f.check('code');
  f.write('src.js', 'module.exports = 7;\n');
  const lstatSync = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, ...rest) => {
    if (String(file).endsWith(`${path.sep}src.js`)) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    return lstatSync.call(fs, file, ...rest);
  });

  // Act
  const read = f.status();

  // Assert
  const [listed] = conditionsOf(read, 'verification-required', 'code');
  assert.equal(listed.ways[0].outside, true, JSON.stringify(listed.ways));
  assert.match(listed.ways[0].step, /^Restore src\.js as regular files reached through no link/);
});

test('a stale check whose declared input gained a hard link names restoring it before the rerun, which the runtime would refuse', async t => {
  // Arrange
  const f = fixture(t);
  f.act({ action: 'start-task', taskId: 'code' });
  f.check('code');

  // Act: the input's content changes and a second link to it appears, as a tool that hard-links files can leave it.
  f.write('src.js', 'module.exports = 6;\n');
  fs.linkSync(path.join(f.root, 'src.js'), path.join(f.root, 'linked.js'));
  const [listed] = conditionsOf(f.status(), 'verification-required', 'code');
  const rerun = listed.ways.find(way => way.operation === 'check');
  const refused = await f.cli({ action: 'check', taskId: 'code', check: rerun.fields.check }).then(() => null, error => error);

  // Assert
  assert.equal(refused?.code, 'unsafe-path', String(refused));
  assert.equal(listed.ways[0].outside, true, JSON.stringify(listed.ways));
  assert.match(listed.ways[0].step, /^Restore src\.js as regular files reached through no link/);
});

test('the outside-documentation hold does not name its settling assessment on a task whose upstream task is blocked', t => {
  // Arrange: the dependent task is queued first and waits on a blocked upstream task; the independent task completes and closes.
  const f = fixture(t, [{ ...CODE_TASK, id: 'dependent', requires: ['upstream'] }, { ...CODE_TASK, id: 'independent' }, { ...CODE_TASK, id: 'upstream' }]);
  f.act({ action: 'block', taskId: 'upstream', blocker: { kind: 'resource', reason: 'A tool was unavailable', recoveryAttempted: 'Retried' } });
  completeTask(f, 'independent');
  close(f);

  // Act
  f.write('src.js', 'module.exports = 5;\n');
  const read = f.status();
  const listed = conditionsOf(read, 'closing-review-required', 'run').find(entry => /outside the documentation paths/.test(entry.cause));

  // Assert
  assert.ok(listed, JSON.stringify(read.conditions.map(entry => [entry.code, entry.cause])));
  assert.deepEqual(listed.ways[0], { operation: 'dispatch', fields: { taskId: 'independent', review: { kind: 'code', artifactPaths: ['src.js'] } } }, JSON.stringify(listed.ways));
});

test('a lost triage baseline names Git recovery outside, then the whole-inventory assessment and triage as runtime operations, with no revert', t => {
  // Arrange
  const f = fixture(t);
  completeTask(f);
  close(f);
  f.store.update(actor, f.store.read().revision, 'fixture-lost-baseline', state => { state.closing.docs.baseline = null; });

  // Act
  const read = f.status();
  const listed = read.conditions.filter(entry => /cannot be established/.test(entry.cause));

  // Assert
  assert.ok(listed.length > 0, JSON.stringify(read.conditions.map(entry => [entry.code, entry.cause])));
  for (const entry of listed) {
    assert.equal(entry.ways[0].outside, true, JSON.stringify(entry.ways));
    assert.match(entry.ways[0].step, /Restore Git's ability to inspect the project/);
    assert.deepEqual(entry.ways.slice(1).map(way => way.operation), ['dispatch', 'triage'], JSON.stringify(entry.ways));
    assert.deepEqual(entry.ways[1].fields, { taskId: 'code', review: { kind: 'code' } });
    assert.ok(!entry.ways.some(way => /[Rr]evert/.test(way.step ?? '')), JSON.stringify(entry.ways));
  }
  f.waysValid(read);
});

test('the outside-documentation hold names its settling assessment on a task that can dispatch, not on a blocked one queued first', t => {
  // Arrange: the blocked task is queued first, and the second task completes and closes before a source file changes.
  const f = fixture(t, [{ ...CODE_TASK, id: 'first' }, { ...CODE_TASK, id: 'second' }]);
  f.act({ action: 'block', taskId: 'first', blocker: { kind: 'resource', reason: 'A tool was unavailable', recoveryAttempted: 'Retried' } });
  completeTask(f, 'second');
  close(f);

  // Act
  f.write('src.js', 'module.exports = 5;\n');
  const read = f.status();
  const listed = conditionsOf(read, 'closing-review-required', 'run').find(entry => /outside the documentation paths/.test(entry.cause));

  // Assert
  assert.ok(listed, JSON.stringify(read.conditions.map(entry => [entry.code, entry.cause])));
  assert.deepEqual(listed.ways[0], { operation: 'dispatch', fields: { taskId: 'second', review: { kind: 'code', artifactPaths: ['src.js'] } } }, JSON.stringify(listed.ways));
});

test('the outside-documentation hold names the settling code assessment with the changed paths it must select', t => {
  // Arrange
  const f = fixture(t);
  completeTask(f);
  close(f);

  // Act
  f.write('src.js', 'module.exports = 5;\n');
  const listed = conditionsOf(f.status(), 'closing-review-required', 'run').find(entry => /outside the documentation paths/.test(entry.cause));

  // Assert
  assert.deepEqual(listed.ways[0], { operation: 'dispatch', fields: { taskId: 'code', review: { kind: 'code', artifactPaths: ['src.js'] } } });
  f.waysValid();
});

test('the docs-gate refusal names the copy of a still-open finding that a resumed docs lead left', t => {
  // Arrange
  const f = fixture(t);
  toDocumentation(f);
  f.review('code', 'docs', ['code'], [finding('claim', 'The documentation misstates the change')]);
  const original = f.store.read().tasks[0].reviews.at(-1);
  f.confirm('code', f.findingId('claim'));
  f.write(BACKLOG, '# Bugs\n\nCorrected claim.\n');
  f.act({ action: 'repair', taskId: 'code', findingIds: [f.findingId('claim')] });
  // The resumed lead closes the original and reports the same problem again, which the import records as a new finding.
  f.review('code', 'docs', ['code'], [finding('claim', 'The documentation still misstates the change')], { continues: { kind: 'resumed', requestId: original.requestId, session: original.session }, lineage: original.requestId, session: original.session, closures: [{ id: f.findingId('claim'), closed: true, evidence: 'Repaired' }] });
  const copy = f.findingId('claim');

  // Act
  const error = f.refusal({ action: 'advance', taskId: 'code', evidence: 'Documented' });

  // Assert
  assert.equal(error.code, 'docs-review-required');
  assert.ok(error.message.includes(copy), error.message);
});

test('complete keeps the ownership refusal for active workers unchanged, while status names each worker', async t => {
  // Arrange
  const f = fixture(t);
  completeTask(f);
  await f.cli({ action: 'worker', worker: { id: 'helper', session: 'helper-session', assignment: 'Fixture work', role: 'implementer', writes: [] } });
  const before = f.status();

  // Act
  const error = await f.cliRefusal({ action: 'complete' });

  // Assert
  assert.deepEqual([error.code, error.message, error.conditions], ['active-workers', 'Workers remain active', undefined]);
  const [listed] = conditionsOf(before, 'active-workers', 'run');
  // The worker was registered in the host, where wait cannot see it end, so it is observed there and recorded with worker-finished.
  assert.deepEqual([listed.cause, listed.ways.map(way => way.operation)], ['Workers remain active', [null, 'worker-finished']]);
  assert.deepEqual(listed.ways[1], { operation: 'worker-finished', fields: { workerId: 'helper' } });
});

test('every way forward, completed with the controller\'s fields, passes its operation\'s request validation', t => {
  // Arrange
  const f = fixture(t, [{ ...CODE_TASK, id: 'later', requires: ['code'] }, CODE_TASK, { ...CODE_TASK, id: 'held' }]);
  f.act({ action: 'block', taskId: 'held', blocker: { kind: 'user-decision', reason: 'Waiting on the user', recoveryAttempted: 'Asked the user' } });
  toReview(f);
  f.review('code', 'code', ['code'], [finding('boundary'), finding('other')]);
  f.confirm('code', f.findingId('boundary'));

  // Act
  const ways = f.status().conditions.flatMap(entry => entry.ways);

  // Assert
  assert.ok(ways.length > 5);
  f.waysValid();
});

test('a completed delivery whose superseded review snapshots together pass the artifact allowance is still judged discharged', t => {
  // Arrange: enough files that each inventory snapshot is sizable, and repeated code reviews of a changing file, each with a snapshot of
  // its own; only the latest assessments and checks decide discharge, while every superseded snapshot stays referenced.
  const progress = require('../internal/runtime/progress');
  const outcomes = require('../internal/runtime/delivery-outcome');
  const f = fixture(t);
  for (let i = 0; i < 200; i++) f.write(`pad/file-${i}.txt`, `padding ${i}\n`);
  f.act({ action: 'start-task', taskId: 'code' });
  for (let i = 0; i < 6; i++) {
    f.write('src.js', `module.exports = ${10 + i};\n`);
    f.check('code');
    f.review('code', 'code');
  }
  // A rerun of the check on unchanged inputs stores the same snapshot as the invocation it supersedes.
  f.check('code');
  f.act({ action: 'advance', taskId: 'code' });
  f.review('code', 'docs');
  f.act({ action: 'advance', taskId: 'code' });
  f.act({ action: 'advance', taskId: 'code', evidence: 'Documentation reconciled' });
  close(f);
  f.act({ action: 'complete' });
  // The stored row keeps each snapshot as an artifact reference, which a read hydrates.
  const state = JSON.parse(f.store.db.prepare('SELECT state FROM runs WHERE id=?').get(f.store.read().id).state);
  const checks = state.tasks[0].checks;
  assert.equal(checks.at(-1).snapshot.$artifact, checks.at(-2).snapshot.$artifact, 'Fixture precondition: the rerun shares its snapshot');
  const sizes = new Map();
  const collect = value => {
    if (!value || typeof value !== 'object') return;
    if (typeof value.$artifact === 'string') sizes.set(value.$artifact, Buffer.byteLength(f.store.db.prepare('SELECT body FROM artifacts WHERE id=?').get(value.$artifact).body));
    for (const child of Object.values(value)) collect(child);
  };
  for (const task of state.tasks) collect(task.reviews);
  const referenced = [...sizes.values()].reduce((total, bytes) => total + bytes, 0);
  const largest = Math.max(...sizes.values());
  const limit = referenced - largest;
  assert.ok(sizes.size >= 6 && limit > 3 * largest, `Fixture precondition: ${sizes.size} distinct review snapshots of ${referenced} bytes, the largest ${largest}`);

  const judge = (allowance = limit) => {
    const original = progress.MAX_FRONTIER_BYTES;
    try {
      progress.MAX_FRONTIER_BYTES = allowance;
      return outcomes.readOutcomes(f.store.db, f.root, { ids: [state.id] }).byId.get(state.id).judgment;
    } finally {
      progress.MAX_FRONTIER_BYTES = original;
    }
  };

  // Act: judge the record under an allowance its referenced review snapshots together pass, then again once the first, superseded
  // review's snapshot can no longer be read.
  const judged = judge();
  // A body two check invocations share, the latest one read and the earlier one verified, is named once; the body is then restored.
  const sharedId = checks.at(-1).snapshot.$artifact;
  const sharedBody = f.store.db.prepare('SELECT body FROM artifacts WHERE id=?').get(sharedId).body;
  f.store.db.prepare('DELETE FROM artifacts WHERE id=?').run(sharedId);
  const shared = judge();
  f.store.db.prepare('INSERT INTO artifacts (id, body) VALUES (?, ?)').run(sharedId, sharedBody);
  const superseded = state.tasks[0].reviews[0].snapshot.$artifact;
  f.store.db.prepare('DELETE FROM artifacts WHERE id=?').run(superseded);
  const damaged = judge();
  // An allowance the record's accounting fits but the first snapshot the judgment reads passes ends the judgment on the bound there.
  const bounded = judge(largest - 1);
  // Retirement's preflight converts no error and tolerates a record's evidence failure, so the missing body must come before the bound.
  const { creationAssessment } = require('../internal/runtime/creation-consistency');
  const preflight = () => {
    const original = progress.MAX_FRONTIER_BYTES;
    try {
      progress.MAX_FRONTIER_BYTES = largest - 1;
      return f.store.transaction(() => creationAssessment(f.store, { resourceOnly: true }));
    } finally {
      progress.MAX_FRONTIER_BYTES = original;
    }
  };
  // A superseded body past the verification's own bound, met before the missing one, does not hide it.
  const hydration = require('../internal/runtime/artifact-hydration');
  const { requireCondition } = require('../internal/runtime/errors');
  const verify = hydration.verifyArtifacts;
  const oversized = checks[0].snapshot.$artifact;
  t.mock.method(hydration, 'verifyArtifacts', (db, value, pass, ...rest) => {
    requireCondition(value?.$artifact !== oversized, 'migration-evidence-bound', 'Referenced evidence exceeds the per-body read bound');
    return verify(db, value, pass, ...rest);
  });
  const passedOver = judge();
  hydration.verifyArtifacts.mock.restore();

  // Assert: superseded evidence is not charged, but it is still verified, also when the bound ends the judgment.
  const unreadable = entry => entry.kind === 'evidence' && /Referenced evidence could not be read: Referenced immutable evidence is missing/.test(entry.message);
  assert.deepEqual([judged.outcome, judged.causes], ['discharged', []], JSON.stringify(judged));
  assert.notEqual(damaged.outcome, 'discharged', JSON.stringify(damaged));
  assert.ok(damaged.causes.some(unreadable), JSON.stringify(damaged.causes));
  assert.ok(bounded.causes.some(entry => entry.code === 'progress-history-limit'), JSON.stringify(bounded.causes));
  assert.ok(bounded.causes.some(unreadable), JSON.stringify(bounded.causes));
  assert.doesNotThrow(preflight, 'The preflight meets the missing body, a record-local evidence failure, before the bound');
  assert.ok(passedOver.causes.some(unreadable), JSON.stringify(passedOver.causes));
  assert.ok(passedOver.causes.some(entry => entry.code === 'migration-evidence-bound'), JSON.stringify(passedOver.causes));
  assert.deepEqual(shared.causes.filter(entry => /could not be read/.test(entry.message)).map(entry => entry.message), ['Referenced evidence could not be read: Accounting artifact is missing or changed'], JSON.stringify(shared.causes));
});
