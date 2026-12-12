'use strict';

const { fixtureReport } = require('./fixtures/report');
const { fixtureContinuation } = require('./fixtures/continuation');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { CLOSING_TARGET } = require('../internal/runtime/actions');
const { settlingCandidates } = require('../internal/runtime/closing-hold');
const { execute } = require('../internal/runtime/cli');
const { DIMENSIONS, commitmentsFor, completeAssessment, dischargeCauses, obligationBrief, reviewGate, reviewProgress, transition } = require('../internal/runtime/lifecycle');
const { RunError, RunStore } = require('../internal/runtime/store');
const { fresh, hash, inventorySnapshot, snapshot, verifyCommand } = require('../internal/runtime/evidence');
const { assertWaysValid } = require('./fixtures/conditions');
const { dispatchReview, readReceipt, schemaFor } = require('../internal/runtime/review');
const { runAgent } = require('../internal/runtime/hosts');
const { artifactFailure } = require('./fixtures/artifact-failure');
const { writeJson } = require('../internal/runtime/artifacts');
const { fixtureControllerClaim, executeWithFixtureController } = require('./fixtures/controller-claim');

const actor = { host: 'codex', session: 'controller' };
const LEAD = { host: 'claude', model: 'claude-fable-5-1', effort: 'high' };
const COUNTERPART = { host: 'codex', model: 'gpt-6-astra', effort: 'high' };

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

// Markdown below the project root stays a code-assessment input, unlike the root README, which a code assessment ignores.
const NESTED_DOC = 'guide/README.md';

function writeNestedDoc(f, content) {
  fs.mkdirSync(path.join(f.root, path.dirname(NESTED_DOC)), { recursive: true });
  fs.writeFileSync(path.join(f.root, NESTED_DOC), content);
}

const withoutChanges = targets => (Array.isArray(targets) ? targets.map(({ staleChanges: _staleChanges, ...target }) => target) : targets);

function finding(id, severity = 'important') {
  return { id, severity, required: severity !== 'minor', consequence: 'The fixture boundary fails', evidence: 'Concrete branch through the boundary', surfaces: [], basis: [] };
}

function verdict(id, outcome = 'confirmed', repairProposal = outcome === 'confirmed' ? 'Correct the boundary where both branches meet' : '') {
  return { id, verdict: outcome, evidence: 'Reproduced against the change', value: 'Worth deciding', repairProposal };
}

let sessions = 0;

// A fixture host that returns the report fields a test chooses, as native Claude events. A resumed attempt continues the session it
// was asked to resume; a continued lead closes every pending finding unless told otherwise; a lead's dialogue turn maintains each.
// A launched one reports a host process, as a real runner does, and its proven termination.
function fakeAgent(options, { findings = [], probes = [], closures, positions, status = 'complete', session, dimensions = DIMENSIONS.code, calls, during, launched = false, threadTokens, applicability } = {}) {
  calls?.push(options);
  if (launched) options.onProcess(999999);
  fs.mkdirSync(options.artifacts, { recursive: true });
  // The request record beside the attempt folder names what the schema no longer binds: the request and the findings to close or answer.
  const request = JSON.parse(fs.readFileSync(path.join(options.artifacts, '..', 'request.json'), 'utf8'));
  const report = { requestId: request.id, status, coverage: dimensions.map(dimension => ({ dimension, evidence: 'Assessed the change' })), findings, probes, summary: 'Fixture report', toolFailure: '' };
  if (request.kind !== 'skeptic') {
    report.closures = request.continues && !request.dialogue ? closures ?? request.pendingClosures.map(finding => ({ id: finding.id, closed: true, evidence: 'The repair resolves it' })) : [];
    report.applicability = [];
    report.positions = request.dialogue ? positions ?? request.dialogue.findingIds.map(id => ({ id, position: 'maintain', evidence: 'The finding still holds' })) : [];
  }
  if (request.relevance) {
    report.coverage = [];
    report.closures = [];
    report.applicability = applicability ?? request.relevance.taskIds.map(id => ({ id, outcome: 'preserve', evidence: 'The changed description does not alter the assessed behavior' }));
  }
  const actual = options.session ?? session ?? `session-${++sessions}`;
  const events = options.host === 'codex'
    ? [{ id: 2, result: { thread: { id: actual }, model: options.model } }, { method: 'item/completed', params: { threadId: actual, item: { type: 'agentMessage', text: JSON.stringify(report) } } }, { method: 'turn/completed', params: { threadId: actual, turn: { status: 'completed' } } }]
    : [{ type: 'assistant', session_id: actual, message: { model: options.model, content: [] } }, { type: 'result', session_id: actual, subtype: 'success', is_error: false, structured_output: report }];
  fs.writeFileSync(path.join(options.artifacts, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n');
  during?.(options);
  return { host: options.host, model: options.model, effort: options.effort, session: actual, attributionVerified: true, status: 'complete', output: report, tokens: 0, ...(threadTokens === undefined ? {} : { threadTokens }), ...(launched ? { exit: { descendantsReclaimed: true } } : {}) };
}

// A committed project with an uncommitted change, and a run whose operations go through the actual runtime boundary.
function fixture(t, tasks = [{ id: 'task', title: 'Work', agreement: { source: 'User', outcome: 'Change both paths correctly' } }]) {
  const parent = path.resolve(__dirname, '../.tmp/resume-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'case-'));
  git(root, ['init', '--quiet']);
  fs.writeFileSync(path.join(root, 'subject.txt'), 'before\r\n');
  fs.writeFileSync(path.join(root, 'README.md'), '# Project\r\n');
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Nightshift fixture', '-c', 'user.email=a.stenlund@gmail.com', 'commit', '--quiet', '-m', 'test(fixture): establish resume baseline']);
  const baseSha = git(root, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(root, 'subject.txt'), 'after\r\n');
  const store = new RunStore(root, { create: true });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  store.create({ mechanism: fixtureContinuation(), objective: 'Deliver the accepted change', authority: 'User agreed the scope', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks });
  const base = { baseSha, requirements: 'Change both paths correctly', rules: 'Do not mutate reviewed inputs.' };
  const act = (request, overrides) => executeWithFixtureController(root, { actor, revision: store.read().revision, taskId: 'task', ...request }, overrides);
  const receipt = result => path.relative(root, result.receiptFile).split(path.sep).join('/');
  const dispatch = (review, agent = {}, taskId = 'task') => act({ action: 'dispatch', taskId, review: { ...base, ...review } }, { runAgent: options => fakeAgent(options, agent) });
  const task = (id = 'task') => store.read().tasks.find(item => item.id === id);
  const brief = (id = 'task') => obligationBrief(store.read()).next.find(item => item.id === id);
  const check = (taskId = 'task') => act({ action: 'check', taskId, check: { name: 'Fixture check', executable: process.execPath, args: ['--version'], paths: ['subject.txt'] } });
  return { root, store, base, act, receipt, dispatch, task, brief, check };
}

// A fresh lead raises findings, important unless `severities` names another severity for an id, and a fresh skeptic confirms them with
// a repair proposal.
async function raise(f, ids = ['boundary'], severities = {}) {
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: ids.map(id => finding(id, severities[id])) });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const findings = f.task().findings.filter(item => item.raisedBy.requestId === lead.receipt.requestId);
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings }, { findings: findings.map(item => verdict(item.id)) });
  for (const item of findings) await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: item.id });
  return { lead, skeptic, findings };
}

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

// A fresh lead raises findings, a fresh skeptic confirms them with a repair proposal, and the controller repairs them.
async function raiseAndRepair(f, ids, severities) {
  const raised = await raise(f, ids, severities);
  for (const item of raised.findings) await f.act({ action: 'dispose', findingId: item.id, disposition: 'implement', reason: 'Required outcome', obligation: { classification: 'required', basis: 'The accepted outcome' } });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: raised.findings.map(item => item.id) });
  await f.check();
  return raised;
}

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

  // Assert: the first way imports it, and the advance refusal's message names the same import.
  assert.deepEqual(listed.ways[0], { operation: 'review', fields: { taskId: 'task', receipt: f.receipt(resumed) } });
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

test('the run-level closure condition names a due disposition, not triage, while a closing closure receipt awaits import', async t => {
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
  await f.dispatch({ kind: 'docs', resume: raising.receipt.requestId }, { dimensions: DIMENSIONS.docs }, CLOSING_TARGET);
  const again = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [f.store.read().closing.docs.findings[0]] }, { findings: [verdict(claim.id)] }, CLOSING_TARGET);
  await f.act({ action: 'validate', taskId: CLOSING_TARGET, receipt: f.receipt(again), findingId: claim.id });

  // Act
  const pending = obligationBrief(f.store.read()).conditions.find(entry => entry.code === 'closure-pending');

  // Assert
  assert.ok(pending, JSON.stringify(obligationBrief(f.store.read()).conditions.map(entry => entry.code)));
  assert.equal(pending.ways[0].operation, 'dispose', JSON.stringify(pending.ways));
  assert.ok(!pending.ways.some(way => way.operation === 'triage'), JSON.stringify(pending.ways));
});

test('a finished closure resume whose inputs changed since it ran is not offered as the way to record the closure', async t => {
  // Arrange: an important finding is repaired, the raising reviewer's resume finishes unimported, and an assessed input then changes.
  const f = fixture(t);
  const { lead } = await raiseAndRepair(f);
  const resumed = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed after the closure\r\n');

  // Act
  const listed = obligationBrief(f.store.read()).conditions.find(entry => entry.code === 'review-required' && entry.subject === 'task');
  const advance = await refusalOf(f.act({ action: 'advance' }));

  // Assert
  assert.ok(!listed.ways.some(way => way.operation === 'review' && way.fields.receipt === f.receipt(resumed)), JSON.stringify(listed.ways));
  assert.doesNotMatch(advance.message, /finished closure receipt/);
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
  assert.deepEqual(resumed.receipt.continues, { kind: 'resumed', requestId: lead.receipt.requestId, session: lead.receipt.session });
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

test('a repaired minor finding owes no closure, and only a fresh assessment after its repair settles it, also when that assessment raised it', async t => {
  // Arrange
  const f = fixture(t);
  await f.check();
  const { findings } = await raise(f, ['wording'], { wording: 'minor' });
  await repairInDocumentation(f, [findings[0].id], '# Project, reworded\r\n');
  const gate = () => reviewGate(f.root, f.task(), f.store.read());
  const reading = () => ({ next: f.brief().review.next, resumeTargets: f.brief().review.resumeTargets, freshDue: f.brief().review.freshDue, gate: gate() });

  // Act
  const repaired = f.task().findings.find(item => item.id === findings[0].id);
  const afterRepair = reading();
  const refused = await f.act({ action: 'advance' }).then(() => null, error => error);
  const fresh = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [finding('again', 'minor')] });
  await f.act({ action: 'review', receipt: f.receipt(fresh) });
  const again = f.task().findings.filter(item => item.raisedBy.requestId === fresh.receipt.requestId);
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: again }, { findings: again.map(item => verdict(item.id)) });
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: again[0].id });
  await repairInDocumentation(f, [again[0].id], '# Project, reworded again\r\n');
  const afterSecondRepair = reading();
  const last = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(last) });

  // Assert
  assert.equal(f.store.read().minorClosureAtFreshGate, true);
  assert.deepEqual({ repaired: repaired.repaired, pendingClosure: repaired.pendingClosure }, { repaired: true, pendingClosure: undefined });
  // The lead assessment stays current through the documentation-path repair, so only the repair withholds the gate.
  const due = { next: 'fresh-assessment', resumeTargets: [], freshDue: ['code'], gate: false };
  assert.deepEqual({ afterRepair, afterSecondRepair }, { afterRepair: due, afterSecondRepair: due });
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
    const { skeptic, findings } = await raise(f, ['wording'], { wording: 'minor' });
    await repairInDocumentation(f, [findings[0].id], '# Project, reworded\r\n');
    const gate = () => reviewGate(f.root, f.task(), f.store.read());
    const afterRepair = gate();

    // Act
    await revalidateAndSettle(f, skeptic, findings[0].id, disposition);
    const settled = f.task().findings.find(item => item.id === findings[0].id);
    const afterSettlement = { next: f.brief().review.next, freshDue: f.brief().review.freshDue, gate: gate() };
    const fresh = await f.dispatch({ kind: 'code', candidates: [LEAD] });
    await f.act({ action: 'review', receipt: f.receipt(fresh) });

    // Assert
    assert.equal(afterRepair, false);
    assert.equal(settled.disposition, disposition);
    // The lead assessment stays current through the documentation-path repair, so only the repair withholds the gate, and neither a
    // new verdict nor a new disposition makes the assessment from before the repair one that saw it.
    assert.deepEqual(afterSettlement, { next: 'fresh-assessment', freshDue: ['code'], gate: false });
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
  const { skeptic, findings } = await raise(f, ['wording'], { wording: 'minor' });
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

  // Assert
  // An earlier release counts a repair only while the marker stands, and it can judge this release's records, so the marker returns once
  // the finding is settled without an edit. A later implement disposition awaits its edit again.
  assert.deepEqual({ revalidated, skipped }, { revalidated: { repaired: false, repairRevision: repairedAt }, skipped: { repaired: true, repairRevision: repairedAt } });
  // While the marker is cleared, the kept revision still tells status that the repair needs a fresh assessment.
  assert.deepEqual({ awaitingDisposition, implementAgain }, { awaitingDisposition: { next: 'validate-and-dispose', freshDue: ['code'] }, implementAgain: { repaired: false, next: 'repair', freshDue: ['code'] } });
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

// Gives a saved finding the repair revision that the import of an earlier release copied from a report. That import reset only the
// repaired marker, and that release's validate cleared the revision, so such a revision sits on a finding without a validation.
const copyReportedRevision = (f, select) => f.store.update(actor, f.store.read().revision, 'fixture-earlier-import', state => { select(state).repairRevision = Number.MAX_SAFE_INTEGER; });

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

test('a mixed batch resumes only the lineage that raised its important finding, and its minor finding owes no closure', async t => {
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
  assert.deepEqual({ boundary: byLocal.boundary.pendingClosure?.lineage, wording: byLocal.wording.pendingClosure, wordingRepaired: byLocal.wording.repaired }, { boundary: first.receipt.lineage ?? first.receipt.requestId, wording: undefined, wordingRepaired: true });
  const review = f.brief().review;
  assert.deepEqual({ next: review.next, targets: review.resumeTargets.map(item => item.requestId) }, { next: 'resume', targets: [first.receipt.requestId] });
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
  assert.deepEqual(replacement.receipt.continues, { kind: 'replacement', requestId: lead.receipt.requestId });
  assert.equal(replacement.receipt.lineage, lead.receipt.requestId);
  assert.notEqual(replacement.receipt.session, lead.receipt.session);
  assert.equal(f.task().findings.find(item => item.id === findings[0].id).pendingClosure, undefined);
  assert.equal(reviewGate(f.root, f.task(), f.store.read()), false);
  assert.equal(resumedReplacement.receipt.lineage, lead.receipt.requestId);
  assert.equal(resumedReplacement.receipt.session, replacement.receipt.session);
});

test('closures name each pending finding once, and a finding left open is reported again and stays pending', async t => {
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
  assert.equal(original.pendingClosure.lineage, lead.receipt.requestId);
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

test('pending closure survives an incomplete report, a dialogue reply, historical import, re-validation and a later disposition', async t => {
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
  const stale = await f.dispatch({ kind: 'code', resume: dialogue.receipt.requestId });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'changed before import\r\n');
  const failedImport = await f.act({ action: 'review', receipt: f.receipt(stale) }).then(() => null, error => error.code);
  const afterImport = pending();
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [f.task().findings.find(item => item.id === id)] }, { findings: [verdict(id)] });
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: id });
  const afterValidation = pending();
  await f.act({ action: 'dispose', findingId: id, disposition: 'implement', reason: 'Still required', obligation: { classification: 'required', basis: 'The accepted outcome' } });
  const afterDisposition = pending();

  // Assert
  for (const lineage of [afterIncomplete, afterDialogue, afterImport, afterValidation, afterDisposition]) assert.equal(lineage, lead.receipt.requestId);
  assert.equal(failedImport, null);
  assert.equal(f.task().findings.find(item => item.id === id).dialogue[0].position, 'maintain');
  assert.equal(obligationBrief(f.store.read()).next[0].unresolvedFindings.find(item => item.id === id).pendingClosure, true);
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
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [adjacent] }, { findings: [verdict(adjacent.id)] });
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: adjacent.id });
  await f.act({ action: 'dispose', findingId: adjacent.id, disposition: 'implement', reason: 'Required outcome', obligation: { classification: 'required', basis: 'The accepted outcome' } });

  // Act
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired again\r\n');
  await f.act({ action: 'repair', findingIds: [adjacent.id] });
  const progress = f.brief().review;

  // Assert
  assert.deepEqual(progress.resumeTargets.map(item => [item.requestId, item.reason]), [[leadResumed.receipt.requestId, 'pending-closure']]);
  assert.deepEqual(withoutChanges(progress.freshTargets), [{ kind: 'docs', taskId: 'task', covers: ['task'], staleAssessments: [docsResumed.receipt.requestId], reopens: false }]);
  assert.deepEqual(progress.freshDue, ['code', 'docs']);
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
  assert.deepEqual(withoutChanges(f.brief().review.freshTargets), [{ kind: 'code', taskId: 'task', covers: ['task'], staleAssessments: [leadResumed.receipt.requestId], reopens: false }]);
  // A continued assessment is no complete fresh one, so no applicability call can settle it.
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
      if (!injected && kind === 'dispatch-progress' && state.workers.at(-1)?.status === 'complete') {
        injected = true;
        throw new RunError('stale-state', 'Injected conflict while recording the completed worker');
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
  assert.deepEqual({ failed, injected, status: worker.status }, { failed: 'stale-state', injected: true, status: 'failed' });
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

test('repairs come first, and the fresh lead follows once important findings of a continued assessment are settled without an edit', async t => {
  // Arrange
  const f = fixture(t);
  const { lead } = await raiseAndRepair(f);
  const resumed = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId }, { findings: [finding('adjacent')] });
  await f.act({ action: 'review', receipt: f.receipt(resumed) });
  const adjacent = f.task().findings.at(-1);
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: [adjacent] }, { findings: [verdict(adjacent.id)] });
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: adjacent.id });

  // Act
  const undecided = f.brief().review.next;
  await f.act({ action: 'dispose', findingId: adjacent.id, disposition: 'implement', reason: 'Worth doing', obligation: { classification: 'optional', basis: 'Within the repair authority' } });
  const repairFirst = f.brief().review.next;
  await f.act({ action: 'dispose', findingId: adjacent.id, disposition: 'skip', reason: 'An accepted tradeoff', obligation: { classification: 'optional', basis: 'Within the repair authority' } });
  const settled = f.brief().review;

  // Assert
  assert.equal(undecided, 'validate-and-dispose');
  assert.equal(repairFirst, 'repair');
  assert.deepEqual({ next: settled.next, freshDue: settled.freshDue }, { next: 'fresh-assessment', freshDue: ['code'] });
  assert.equal(reviewGate(f.root, f.task(), f.store.read()), false);
});

// Direct lifecycle transitions over assessments built in place, as earlier releases and the docs-review tests record them.
function lifecycleFixture(t, tasks) {
  const parent = path.resolve(__dirname, '../.tmp/resume-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'lifecycle-'));
  git(root, ['init', '--quiet']);
  for (const [file, content] of [['src.js', 'module.exports = 1;\n'], ['spec.md', '# Spec\n'], ['.nightshift/BUGS.md', '# Bugs\n']]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Nightshift fixture', '-c', 'user.email=a.stenlund@gmail.com', 'commit', '--quiet', '-m', 'test(fixture): establish lifecycle baseline']);
  const store = new RunStore(root, { create: true });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  store.create({ mechanism: fixtureContinuation(), objective: 'Deliver accepted work', authority: 'User agreed the scope', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks });
  let sequence = 0;
  const act = request => {
    fixtureReport(store, actor, request);
    return store.update(actor, store.read().revision, request.action, state => transition(state, request));
  };
  const assessment = (kind, covered, overrides = {}) => {
    sequence++;
    const coveredTasks = store.read().tasks.filter(task => covered.includes(task.id));
    const inventory = inventorySnapshot(root);
    return { requestId: `${kind}-${sequence}`, kind, session: `${kind}-reviewer-${sequence}`, attributionVerified: true, status: 'complete', strength: 'strong', independent: true, broad: true, dimensions: [...DIMENSIONS[kind]], coverageEvidence: 'Assessed the complete change', coveredTaskIds: covered, commitments: commitmentsFor(coveredTasks), snapshot: kind === 'spec' ? snapshot(root, ['spec.md']) : inventory, contextSnapshot: inventory, findings: [], ...overrides };
  };
  const continued = (kind, covered, overrides = {}) => assessment(kind, covered, { continues: { kind: 'resumed', requestId: 'earlier', session: 'earlier-session' }, lineage: 'earlier', closures: [], ...overrides });
  const review = (taskId, review) => act({ action: 'review', taskId, review });
  const check = taskId => act({ action: 'check', taskId, evidence: verifyCommand(root, { name: 'Fixture check', executable: process.execPath, args: ['--version'], paths: ['src.js'] }) });
  const write = (file, content) => fs.writeFileSync(path.join(root, file), content);
  const task = id => store.read().tasks.find(item => item.id === id);
  return { root, store, act, assessment, continued, review, check, write, task };
}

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

// Validates, disposes and repairs the latest finding of a task or of the closing record through the transitions, returning it repaired.
function repairLatestFinding(f, taskId, file, content) {
  const target = () => (taskId === CLOSING_TARGET ? f.store.read().closing.docs : f.task(taskId));
  const latest = target().findings.at(-1);
  f.act({ action: 'validate', taskId, findingId: latest.id, validation: { session: `${taskId}-skeptic`, attributionVerified: true, verdict: 'confirmed', evidence: 'The wording misleads a reader', repairProposal: 'Reword the sentence', snapshot: snapshot(f.root, [file]) } });
  f.act({ action: 'dispose', taskId, findingId: latest.id, disposition: 'implement', reason: 'Worth fixing', obligation: { classification: 'optional', basis: 'Clarity' } });
  f.write(file, content);
  f.act({ action: 'repair', taskId, findingIds: [latest.id] });
  return target().findings.find(item => item.id === latest.id);
}

const routing = review => ({ next: review.next, resumeTargets: review.resumeTargets, freshDue: review.freshDue });

// Records the dispatch of a fixture assessment at the current revision, as a real dispatch registers its reviewer before it assesses.
const registerDispatch = (f, assessment) => f.store.update(actor, f.store.read().revision, 'fixture-dispatch-registration', state => {
  state.workers.push({ id: assessment.requestId, session: assessment.session, assignment: 'Fixture assessment', role: 'reviewer', writes: [], host: 'claude', status: 'complete', registeredRevision: state.revision + 1 });
});

test('a repaired minor finding of a spec task owes no closure and goes to a fresh whole-spec assessment', t => {
  // Arrange
  const f = lifecycleFixture(t, [{ id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Accepted behavior', spec: 'spec.md' } }]);
  f.review('spec', f.assessment('spec', ['spec'], { findings: [finding('wording', 'minor')] }));

  // Act
  const repaired = repairLatestFinding(f, 'spec', 'spec.md', '# Spec\n\nReworded.\n');
  const route = routing(obligationBrief(f.store.read()).next.find(item => item.id === 'spec').review);
  f.review('spec', f.assessment('spec', ['spec']));

  // Assert
  assert.deepEqual({ pendingClosure: repaired.pendingClosure, route }, { pendingClosure: undefined, route: { next: 'fresh-assessment', resumeTargets: [], freshDue: ['spec'] } });
  assert.equal(reviewGate(f.root, f.task('spec'), f.store.read()), true);
});

test('a repaired minor finding of the closing record owes no closure and holds completion until a fresh closing review', t => {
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
  const beforeFresh = attempt();
  f.review(CLOSING_TARGET, f.assessment('docs', ['code']));
  const afterFresh = attempt();

  // Assert
  assert.deepEqual({ pendingClosure: repaired.pendingClosure, route, beforeFresh, afterFresh }, { pendingClosure: undefined, route: { next: 'fresh-assessment', resumeTargets: [], freshDue: ['docs'] }, beforeFresh: 'closing-review-unresolved', afterFresh: 'complete' });
});

test('a raising docs reviewer answering an undisposed closing finding on changed inputs keeps the closing accounting current', t => {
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
  assert.equal(f.store.read().progress?.status, 'current');
  assert.equal(answered.closures.length, 1);
  assert.equal(answered.closures[0].inputsChanged, true);
  assert.ok(answered.closures[0].progressBinding, 'a closing closure carries its progress binding');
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
  const beforeFresh = attempt();
  f.review(CLOSING_TARGET, f.assessment('docs', ['lore']));
  const afterFresh = attempt();

  // Assert
  assert.deepEqual({ carried: Boolean(carried?.repaired), route, beforeFresh, afterFresh }, { carried: true, route: { next: 'fresh-assessment', resumeTargets: [], freshDue: ['docs'] }, beforeFresh: 'closing-review-unresolved', afterFresh: 'complete' });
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
  f.review('spec', f.assessment('spec', ['spec']));

  // Assert
  assert.deepEqual(route, { next: 'fresh-assessment', resumeTargets: [], freshDue: ['spec'] });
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
  const { f, attempt } = revalidatedClosingRepair(t);

  // Act
  const route = routing(obligationBrief(f.store.read()).closing.docsReview.review);
  const beforeFresh = attempt();
  f.review(CLOSING_TARGET, f.assessment('docs', ['code']));
  const afterFresh = attempt();

  // Assert
  assert.deepEqual({ route, beforeFresh, afterFresh }, { route: { next: 'fresh-assessment', resumeTargets: [], freshDue: ['docs'] }, beforeFresh: 'closing-review-unresolved', afterFresh: 'complete' });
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
  assert.deepEqual(causes, [`Closing finding ${repaired.id} is unsettled`, `Closing finding ${repaired.id} was repaired after every complete closing review`]);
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
  repairLatestFinding(f, 'code', '.nightshift/BUGS.md', '# Bugs\n\nReworded operating note.\n');
  const gate = () => reviewGate(f.root, f.task('code'), f.store.read());

  // Act
  f.review('code', stale);
  const afterStale = { gate: gate(), route: routing(obligationBrief(f.store.read()).next.find(item => item.id === 'code').review) };
  const fresh = f.assessment('code', ['code']);
  registerDispatch(f, fresh);
  f.review('code', fresh);

  // Assert
  assert.deepEqual(afterStale, { gate: false, route: { next: 'fresh-assessment', resumeTargets: [], freshDue: ['code'] } });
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
  assert.deepEqual({ gate: reviewGate(f.root, f.task('code'), f.store.read()), route: routing(obligationBrief(f.store.read()).next.find(item => item.id === 'code').review) }, { gate: false, route: { next: 'fresh-assessment', resumeTargets: [], freshDue: ['code'] } });
});

test('a mixed closing batch whose resumed review saw every repair is not carried across a replaced closing record', t => {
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
  f.review(CLOSING_TARGET, f.continued('docs', ['lore'], { lineage: dating.raisedBy.lineage, closures: [{ id: dating.id, closed: true, evidence: 'The entry is dated' }] }));
  const closedByResume = f.store.read().closing.docs.findings.find(item => item.id === dating.id);
  const attempt = () => { try { return f.act({ action: 'complete' }).status; } catch (error) { return error.code; } };

  // Act
  // A clean lore assessment fresh against the whole inventory lets the re-recorded triage take a new baseline.
  f.review('lore', f.assessment('code', ['lore']));
  f.act({ action: 'triage', evidence: 'Triage recorded again' });
  const carried = f.store.read().closing.docs.findings.filter(item => item.repaired).map(item => item.localId).sort();
  const completed = attempt();

  // Assert
  // The resumed review closed the critical repair and reassessed the minor one with the rest of the change, so the replaced record, whose
  // new baseline the whole-inventory assessment covers, carries neither and owes no further closing review.
  assert.deepEqual({ pendingClosure: closedByResume.pendingClosure, closed: closedByResume.closures?.at(-1)?.closed }, { pendingClosure: undefined, closed: true });
  assert.deepEqual({ carried, completed }, { carried: [], completed: 'complete' });
});

test('on a complete delivery, an authorized closing repair comes before the closing docs review that must see it', async t => {
  // Arrange: the delivery completes; a post-completion closing review is incomplete and raises a finding that is validated and disposed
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
  f.review(CLOSING_TARGET, f.assessment('docs', ['code'], { status: 'incomplete', findings: [finding('date-order')] }));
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
  test(`a closing record whose repaired tracking edit restored the baseline needs no further review after triage again, reset=${reset}`, t => {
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
    // The continued closing review is never accepted: with every tracking edit reverted, nothing remains that a closing review must cover.
    assert.equal(beforeTriage, 'closing-review-unresolved');
    assert.equal(complete(), 'complete');
  });

  test(`an unsettled closing finding survives the closing record's replacement and completion waits for its disposition, reset=${reset}`, t => {
    // Arrange
    const { f, unsettled, complete } = closingWithUnsettledFinding(t);

    // Act
    if (reset) f.act({ action: 'retrospective', evidence: 'Retrospective re-recorded after the correction' });
    const carried = reset ? obligationBrief(f.store.read()).closing.carriedFindings : null;
    f.act({ action: 'triage', evidence: 'Triage re-recorded after the correction' });
    const beforeDisposition = complete();
    f.act({ action: 'validate', taskId: CLOSING_TARGET, findingId: unsettled.id, validation: { session: 'closing-skeptic-2', attributionVerified: true, verdict: 'refuted', evidence: 'The reverted entry left nothing untracked', repairProposal: null, snapshot: snapshot(f.root, ['.nightshift/BUGS.md']) } });
    f.act({ action: 'dispose', taskId: CLOSING_TARGET, findingId: unsettled.id, disposition: 'refuted', reason: 'The skeptic refuted it' });

    // Assert
    if (reset) assert.deepEqual(carried, [unsettled.id]);
    assert.ok(f.store.read().closing.docs.findings.some(item => item.id === unsettled.id));
    assert.equal(beforeDisposition, 'closing-review-unresolved');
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
  return { f, unsettled, continued, complete };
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

test('after a repaired minor spec finding, a lost deciding input that a check reads is still restored first in the ways, the message and the entry', async t => {
  // Arrange: the spec lead raises a minor finding, which is validated, disposed and repaired, so a fresh assessment is owed; then the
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
  assert.match(refused.message, /stale on current inputs: restore the missing declared inputs deciding\.md/);
  assert.match(entry.next, /^Restore the missing declared inputs deciding\.md/);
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
  const way = obligationBrief(f.store.read()).conditions.flatMap(entry => entry.ways).find(item => item.operation === 'dispatch' && item.fields.review.kind === 'spec');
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
  assert.match(refused.message, /stale on current inputs: restore the missing declared inputs deciding\.md/);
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
  assert.deepEqual(listed.ways.find(way => way.operation === 'dispatch')?.fields.review.artifactPaths, ['deciding.md', 'spec.md'], JSON.stringify(listed.ways));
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

async function completeWithDocs(f, taskId = 'task') {
  await f.act({ action: 'start-task', taskId });
  await f.check(taskId);
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, {}, taskId);
  await f.act({ action: 'review', taskId, receipt: f.receipt(lead) });
  await f.act({ action: 'advance', taskId });
  const docs = await f.dispatch({ kind: 'docs', candidates: [COUNTERPART] }, { dimensions: DIMENSIONS.docs }, taskId);
  await f.act({ action: 'review', taskId, receipt: f.receipt(docs) });
  await f.act({ action: 'advance', taskId });
  await f.act({ action: 'advance', taskId, evidence: 'Documented' });
  assert.equal(f.task(taskId).status, 'complete');

  return { lead, docs };
}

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
const refusalOf = promise => promise.then(() => assert.fail('Expected a refusal'), error => error);

function evictOriginalInputs(f, result) {
  const cache = new (require('node:sqlite').DatabaseSync)(path.join(f.root, require('../internal/runtime/review-inputs').CACHE_PATH));
  cache.prepare('DELETE FROM inputs WHERE digest=?').run(result.receipt.retainedInputs.digest);
  cache.close();
}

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

test('a closing docs receipt finished before a closure that was imported later is not offered, since the closing gate ranks the closure first', async t => {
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
  assert.ok(!ways.some(way => way.operation === 'review' && way.fields.receipt === f.receipt(early)), JSON.stringify(ways));
  assert.ok(ways.some(way => way.operation === 'dispatch' && way.fields.taskId === CLOSING_TARGET && way.fields.review.kind === 'docs'), JSON.stringify(ways));
});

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

test('a fresh assessment finished before a closure dispatch is not offered for import, before or after the closure, since the closure outranks it', async t => {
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

  // Assert: the early receipt is offered at neither point, and importing it anyway leaves the fresh assessment due.
  assert.ok(!importsFresh(beforeClosure), JSON.stringify(beforeClosure));
  assert.ok(!importsFresh(afterClosure), JSON.stringify(afterClosure));
  assert.equal(afterClosure[0].operation, 'dispatch', JSON.stringify(afterClosure));
  assert.deepEqual(progress.freshDue, ['code']);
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
  f.store.update(actor, f.store.read().revision, 'fixture-resume-started', state => { state.workers.push({ id: 'holding-resume', role: 'reviewer', taskId: 'task', status: 'starting', session: receipt.session, host: receipt.host, writes: [], assignment: 'Resume for closure', continues: { kind: 'resumed', requestId: lead.receipt.requestId, session: receipt.session } }); });

  // Act
  const [listed] = obligationBrief(f.store.read()).conditions.filter(entry => entry.code === 'review-required' && entry.subject === 'task');

  // Assert
  assert.ok(['wait', 'worker-finished'].includes(listed.ways[0].operation) || listed.ways[0].outside, JSON.stringify(listed.ways));
  assert.ok(!listed.ways.some(way => way.operation === 'dispatch' && way.fields.review.resume === lead.receipt.requestId), JSON.stringify(listed.ways));
  assert.ok(listed.ways.some(way => way.fields?.workerId === 'holding-resume'), JSON.stringify(listed.ways));
});

test('a repaired minor finding names the fresh assessment first and offers no applicability call that cannot settle the gate', async t => {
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
  assert.match(entry.next, /^Obtain a fresh cumulative assessment/);
  assert.deepEqual(advance.conditions[0].ways, [{ operation: 'dispatch', fields: { taskId: 'task', review: { kind: 'code', baseSha: f.store.read().baseSha } } }]);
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

test('a minor docs repair outside the documentation paths names the fresh docs assessment first in the message and the first way', async t => {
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
  assert.deepEqual(advance.conditions[0].ways[0].fields.review, { kind: 'docs', baseSha: f.store.read().baseSha });
  assert.match(advance.message, /obtain a fresh docs assessment on task first/);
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
