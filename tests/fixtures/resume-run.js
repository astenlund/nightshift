'use strict';

// Helpers that several runtime-resume test files share.
const { fixtureReport } = require('./report');
const { fixtureContinuation } = require('./continuation');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CLOSING_TARGET } = require('../../internal/runtime/actions');
const { DIMENSIONS, commitmentsFor, transition } = require('../../internal/runtime/lifecycle');
const { RunStore } = require('../../internal/runtime/store');
const { inventorySnapshot, snapshot, verifyCommand } = require('../../internal/runtime/evidence');
const { fixtureControllerClaim } = require('./controller-claim');
const { COUNTERPART, LEAD, actor, git } = require('./review-run');

// Gives a saved finding the repair revision that the import of an earlier release copied from a report. That import reset only the
// repaired marker, and that release's validate cleared the revision, so such a revision sits on a finding without a validation.
const copyReportedRevision = (f, select) => f.store.update(actor, f.store.read().revision, 'fixture-earlier-import', state => { select(state).repairRevision = Number.MAX_SAFE_INTEGER; });

// Direct lifecycle transitions over assessments built in place, as earlier releases and the docs-review tests record them.
function lifecycleFixture(t, tasks) {
  const parent = path.resolve(__dirname, '../../.tmp/resume-tests');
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

const routing = review => ({ next: review.next, resumeTargets: review.resumeTargets.map(target => target.reason), freshDue: review.freshDue });

// Records the report of the reviewer that raised a repaired finding, which confirms its repair.
const confirmRepair = (f, target, kind, covered, repaired) => f.review(target, f.continued(kind, covered, { lineage: repaired.raisedBy.lineage, closures: [{ id: repaired.id, closed: true, evidence: 'The repair resolves it' }] }));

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

const refusalOf = promise => promise.then(() => assert.fail('Expected a refusal'), error => error);

module.exports = { copyReportedRevision, lifecycleFixture, repairLatestFinding, routing, confirmRepair, completeWithDocs, refusalOf };
