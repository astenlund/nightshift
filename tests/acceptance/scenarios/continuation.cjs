'use strict';

// Acceptance evidence, "Continuation" (commitments 8 to 10): the Stop hook's reminders, what restores them, recorded waits and the
// write lock, observed through the hook and status of a running delivery.

const fs = require('node:fs');
const path = require('node:path');
const contract = require('../v4-contract.cjs');
const { carriesRunState, handoverRequest, outcome, readStatus, revision, runningDelivery } = require('./common.cjs');

const CHECK = { name: 'unit', executable: process.execPath, args: ['--version'], paths: ['src.js'] };
const REVIEW = { requirements: 'The source exports the agreed value', rules: 'Do not change reviewed inputs.', candidates: [{ host: 'claude', model: 'claude-fable-5-1', effort: 'high' }] };
const FINDING = { id: 'value', severity: 'important', consequence: 'The exported value is wrong', evidence: 'src.js exports 2', required: true, surfaces: [], basis: [] };

// Returns the running delivery's ID.
async function running(context) {
  await context.api.setup();
  await context.api.hook('owner', 'SessionStart');

  return runningDelivery(context, 'owner');
}

// What one end of a turn did: whether the hook blocked the yield and, when the case gives the run's status as read at the same revision
// before the Stop, whether the hook printed that run's state. When a case gives null because its status read failed, the Stop counts
// as printing no state.
async function turnEnds(context, label, before) {
  const output = await context.api.hook('owner', 'Stop');
  const ended = { blocked: output.decision === 'block', ...(before !== undefined ? { printedState: carriesRunState(output.reason, before) } : {}) };
  await context.step(label, async () => ({ ok: true, value: ended }), value => value);

  return ended;
}

const act = async (context, label, request) => context.step(label, async () => context.api.runtime('owner', { ...request, revision: await revision(context, 'owner') }));

// Three reminders without progress end continuation, and none of them writes a revision.
async function reminderCap(context) {
  await running(context);
  const before = await readStatus(context, 'owner');
  const turns = [];
  const printed = [];
  for (let index = 0; index < 4; index++) {
    // Reminders write no revision, so each one should carry the state that status reported before the first.
    const ended = await turnEnds(context, `turn end ${index + 1}`, before);
    turns.push(ended.blocked);
    printed.push(ended.printedState);
  }
  context.fact('blocked', turns);
  // A reminder gives the controller the run's state to continue from.
  context.fact('printedState', printed);
  context.fact('revisionUnchanged', (await revision(context, 'owner')) === before.revision);
}

// Ends turns until the hook stops reminding, at most four times, and says whether the reminders ran out.
async function exhaust(context, label) {
  for (let index = 0; index < 4; index++) {
    if (!(await turnEnds(context, `${label}: turn end ${index + 1}`)).blocked) return true;
  }

  return false;
}

// Each kind of recorded step that restores the reminders in 3.3.58, and identical steps that do not, in the order a delivery takes
// them. For each row the reminders run out first, then the step is recorded, and the next end of a turn shows whether they came back.
// Steps that must come first but are not measured, such as a dispatch whose receipt a measured import reads, run before the reminders
// run out.
async function restoringKinds(context) {
  const { api } = context;
  const plan = path.join(context.work, 'reviewer-plan.json');
  fs.writeFileSync(plan, JSON.stringify([{ kind: 'code', findings: [FINDING] }]) + '\n');
  process.env.ACCEPTANCE_REVIEWER_PLAN = plan;
  await api.setup();
  await api.hook('owner', 'SessionStart');
  await context.must('handover', () => api.runtime('owner', handoverRequest(api)));
  const rows = [];
  const step = async (label, request) => context.must(label, async () => api.runtime('owner', { ...request, revision: await revision(context, 'owner') }));
  const measure = async (label, expected, record) => {
    const capped = await exhaust(context, label);
    await record();
    rows.push({ label, expected, capped, restored: (await turnEnds(context, `${label}: turn end after the step`)).blocked });
  };
  const relative = file => path.relative(api.project, file).split(path.sep).join('/');
  const dispatch = async (label, review) => relative((await step(label, { action: 'dispatch', taskId: 'work', review: { ...REVIEW, baseSha: api.baseSha, ...review } })).receiptFile);
  const findingId = async () => (await context.must('read finding', () => api.runtime('owner', { action: 'inspect' }), undefined, { quiet: true })).tasks.find(task => task.id === 'work').findings[0].id;

  // The user's decision changes the task's agreement: blocking alone changes no commitment, and unblocking with the user's words and a
  // changed outcome does.
  await measure('changed agreement', true, async () => {
    await step('block for a decision', { action: 'block', taskId: 'work', blocker: { kind: 'user-decision', reason: 'The value to export is the user\'s choice', recoveryAttempted: 'Asked the user' } });
    await step('record the decision', { action: 'unblock', taskId: 'work', evidence: 'User: "export 3 instead"', updatedOutcome: 'src.js exports 3' });
  });
  await measure('task start', true, () => step('start', { action: 'start-task', taskId: 'work' }));
  api.write('src.js', 'module.exports = 2;\n');
  await measure('verification', true, () => step('check', { action: 'check', taskId: 'work', check: CHECK }));
  await measure('an identical verification', false, () => step('identical check', { action: 'check', taskId: 'work', check: CHECK }));
  await measure('task stage', true, () => step('advance', { action: 'advance', taskId: 'work' }));
  const lead = await dispatch('code review', { kind: 'code' });
  await measure('fresh assessment', true, () => step('import code review', { action: 'review', taskId: 'work', receipt: lead }));
  const id = await findingId();
  const skeptic = await dispatch('skeptic', { kind: 'skeptic', findings: [{ ...FINDING, id }] });
  await measure('finding validated', true, () => step('validate', { action: 'validate', taskId: 'work', findingId: id, receipt: skeptic }));
  await measure('finding disposed', true, () => step('dispose', { action: 'dispose', taskId: 'work', findingId: id, disposition: 'implement', reason: 'The agreed value is 3', obligation: { classification: 'required', basis: 'The agreement says 3' } }));
  api.write('src.js', 'module.exports = 3;\n');
  await measure('finding repaired', true, () => step('repair', { action: 'repair', taskId: 'work', findingIds: [id] }));
  await step('check after repair', { action: 'check', taskId: 'work', check: CHECK });
  const pending = await context.must('status before closure', () => api.runtime('owner', { action: 'status' }), undefined, { quiet: true });
  const way = pending.conditions.flatMap(condition => condition.ways).find(candidate => candidate.operation === 'dispatch');
  if (!way) throw new Error('No condition offered the closure dispatch');
  const closure = relative((await step('closure dispatch', { action: 'dispatch', taskId: 'work', review: { requirements: REVIEW.requirements, rules: REVIEW.rules, baseSha: api.baseSha, ...way.fields.review } })).receiptFile);
  await measure('repair assessment and closure', true, () => step('import closure', { action: 'review', taskId: 'work', receipt: closure }));
  await measure('hold and resume', true, async () => {
    await step('hold', { action: 'hold', authority: 'User: "pause"', reason: 'The user pauses the run' });
    await step('resume', { action: 'resume', authority: 'User: "continue"' });
    await step('continuation after resume', { action: 'continuation', mechanism: api.continuationMechanism() });
  });
  await measure('identical controller claims', false, async () => {
    await step('claim', { action: 'claim-controller' });
    await step('identical claim', { action: 'claim-controller' });
  });
  const fresh = await dispatch('fresh code review', { kind: 'code' });
  await step('import fresh code review', { action: 'review', taskId: 'work', receipt: fresh });
  await step('advance to documentation', { action: 'advance', taskId: 'work' });
  const docs = await dispatch('docs review', { kind: 'docs' });
  await step('import docs review', { action: 'review', taskId: 'work', receipt: docs });
  await step('advance after docs review', { action: 'advance', taskId: 'work' });
  await step('advance to completion', { action: 'advance', taskId: 'work', evidence: 'No documentation describes the value' });
  await step('follow-up', { action: 'followup', item: { id: 'later', context: 'A later idea', recommendation: 'Track it' } });
  await measure('follow-up resolved', true, () => step('resolve follow-up', { action: 'resolve-followup', followupId: 'later', decision: 'Track it in the backlog', authority: 'User: "track it"' }));
  await measure('retrospective', true, () => step('retrospective', { action: 'retrospective', evidence: 'Nothing to change' }));
  api.write('.nightshift/runs/reports/kinds.md', '# Report\n\nThe value is exported.\n');
  await measure('report', true, () => step('report', { action: 'report', path: '.nightshift/runs/reports/kinds.md' }));
  await measure('report delivered', true, () => step('report delivered', { action: 'report-delivered', authority: 'User: "thanks"' }));
  await measure('triage', true, () => step('triage', { action: 'triage', evidence: 'No pending follow-ups' }));
  context.fact('rows', rows);
}

// A wait that the controller records does not make a request stamped before it stale.
async function waitStamped(context) {
  await running(context);
  const stamped = await revision(context, 'owner');
  context.fact('recorded', outcome(await act(context, 'record a wait', { action: contract.RECORD_WAIT, reason: 'user', detail: 'Waiting for the user\'s answer' })));
  context.fact('admitted', outcome(await context.step('request stamped before the wait', () => context.api.runtime('owner', { action: 'check', taskId: 'work', check: CHECK, revision: stamped }))));
}

// A dispatch's progress reports write no revision: the dispatch adds only its worker's registration and its result to the history.
// A request stamped before a progress report cannot reach the runtime while the dispatch runs, since the dispatch holds the
// project's lease and the launcher refuses every other change meanwhile, so the history is where the progress reports show.
async function dispatchProgress(context) {
  const { api } = context;
  await running(context);
  api.write('src.js', 'module.exports = 2;\n');
  await context.must('check', async () => api.runtime('owner', { action: 'check', taskId: 'work', check: CHECK, revision: await revision(context, 'owner') }));
  await context.must('advance', async () => api.runtime('owner', { action: 'advance', taskId: 'work', revision: await revision(context, 'owner') }));
  const kinds = async () => (await context.must('history', () => api.runtime('owner', { action: 'history' }), undefined, { quiet: true })).map(entry => entry.kind);
  const before = (await kinds()).length;
  await context.must('dispatch', async () => api.runtime('owner', { action: 'dispatch', taskId: 'work', revision: await revision(context, 'owner'), review: { ...REVIEW, baseSha: api.baseSha, kind: 'code' } }));
  context.fact('added', (await kinds()).slice(before));
}

// A request stamped before a reminder is still admitted after it.
async function concurrentRequest(context) {
  await running(context);
  const stamped = await revision(context, 'owner');
  await turnEnds(context, 'turn end');
  context.fact('admitted', outcome(await context.step('request stamped before the reminder', () => context.api.runtime('owner', { action: 'check', taskId: 'work', check: CHECK, revision: stamped }))));
}

// While another writer holds the project's write lock, a turn that ends with work remaining still draws a reminder.
async function writeLock(context) {
  await running(context);
  // The holder keeps the lock until the hook has answered, with a deadline that ends a hook that waits for the lock instead. The case
  // records whether the lock was still held when the answer came.
  const release = path.join(context.work, 'release-the-lease');
  const lock = context.api.holdLock(context.api.paths.writeLease, 60000, 'immediate', { release });
  let released = false;
  lock.exited.then(() => { released = true; });
  await lock.held;
  const ended = await turnEnds(context, 'turn end while another writer holds the lock');
  context.fact('heldDuringHook', !released);
  fs.writeFileSync(release, '');
  context.fact('holder', await lock.exited);
  context.fact('blocked', ended.blocked);
}

// A recorded wait shows in status and silences one end of a turn; the next one, without a new wait, draws a reminder.
async function recordedWait(context) {
  await running(context);
  context.fact('recorded', outcome(await act(context, 'record a wait', { action: contract.RECORD_WAIT, reason: 'user', detail: 'Waiting for the user\'s answer' })));
  const status = await context.step('status', () => context.api.runtime('owner', { action: 'status' }));
  context.fact('wait', status.ok ? contract.statusWait(status.value) : null);
  // The two ends of a turn follow each other with no controller step between them, so the second shows whether the wait covered one
  // turn only. A status read between them records nothing; it shows that the Stop that used the wait up wrote no revision.
  const stamped = status.ok ? status.value.revision : null;
  context.fact('waited', await turnEnds(context, 'turn end after the wait', status.ok ? status.value : null));
  context.fact('revisions', { beforeStop: stamped, afterStop: await revision(context, 'owner') });
  context.fact('next', await turnEnds(context, 'next turn end'));
  // Only after both ends of the turn, a request stamped before the first of them is still admitted.
  context.fact('admittedAcrossStop', outcome(await context.step('request stamped before the Stop that used the wait', () => context.api.runtime('owner', { action: 'check', taskId: 'work', check: CHECK, revision: stamped }))));
}

// Other steps recorded after the wait use it up, while a worker's result that arrives after the wait leaves it standing.
async function waitUsedUp(context) {
  await running(context);
  // Each write's outcome is kept, so the case judges the two ends of a turn only when the writes before them were recorded in order.
  const writes = {};
  const write = async (name, request) => { writes[name] = outcome(await act(context, name, request)); };
  await write('record a wait', { action: contract.RECORD_WAIT, reason: 'user', detail: 'Waiting for the user\'s answer' });
  await write('check after the wait', { action: 'check', taskId: 'work', check: CHECK });
  context.fact('afterStep', await turnEnds(context, 'turn end after a step that followed the wait'));
  await write('register a worker', { action: 'worker', worker: { id: 'helper', session: 'helper-session', assignment: 'Observe', role: 'reviewer', writes: [] } });
  await write('record another wait', { action: contract.RECORD_WAIT, reason: 'unobservable', detail: 'Waiting for an in-host subagent' });
  await write('worker result', { action: 'worker-finished', workerId: 'helper', status: 'complete', evidence: 'The subagent returned its result' });
  context.fact('afterWorker', await turnEnds(context, 'turn end after a worker result that followed the wait'));
  context.fact('writes', writes);
}

module.exports = { concurrentRequest, dispatchProgress, recordedWait, reminderCap, restoringKinds, waitStamped, waitUsedUp, writeLock };
