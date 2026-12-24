'use strict';

const { fixtureContinuation } = require('./fixtures/continuation');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const { RunStore } = require('../internal/runtime/store');
const { handleHook } = require('../internal/runtime/hook');
const { transition } = require('../internal/runtime/lifecycle');
const { PENDING_FILE, hookEvidence } = require('../internal/runtime/reminders');

const REPORT_PATH = '.nightshift/runs/reports/morning.md';

function writeReport(root, content = '# Morning report\n') {
  fs.mkdirSync(path.join(root, path.dirname(REPORT_PATH)), { recursive: true });
  fs.writeFileSync(path.join(root, REPORT_PATH), content);
  return REPORT_PATH;
}

test('malformed bundled-notice input stays silent without an identifiable owner', () => {
  const result = spawnSync(process.execPath, [path.resolve(__dirname, '../internal/runtime/hook.js')], { input: '{invalid', windowsHide: true, encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), {});
});

test('hooks recover obligations after compaction and premature yield without taking over other sessions', t => {
  const parent = path.resolve(__dirname, '../.tmp/hook-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'run-'));
  const store = new RunStore(root, { create: true });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const actor = { host: 'codex', session: 'owner' };
  store.create({ mechanism: fixtureContinuation(), objective: 'Deliver accepted work', authority: 'User handover', controller: actor, tasks: [{ id: 'work', title: 'Work', agreement: { source: 'User', outcome: 'Preserve the selection' } }] });
  const input = { cwd: root, session_id: 'owner', hook_event_name: 'Stop' };
  assert.equal(handleHook(input).decision, 'block');
  assert.deepEqual(handleHook({ ...input, session_id: 'reviewer' }), {});
  const compact = handleHook({ ...input, hook_event_name: 'SessionStart', source: 'compact' });
  assert.match(compact.hookSpecificOutput.additionalContext, /Preserve the selection/);
  assert.equal(handleHook({ ...input, stop_hook_active: true }).decision, 'block');
  assert.equal(handleHook({ ...input, stop_hook_active: true }).decision, 'block');
  assert.equal(handleHook({ ...input, stop_hook_active: true }).continue, false);
  assert.equal(store.read().status, 'running');
  // Observing the same goal again is an identical step, which restores no reminder.
  store.update(actor, store.read().revision, 'recovered-continuation', state => transition(state, { action: 'continuation', mechanism: fixtureContinuation() }));
  assert.equal(handleHook(input).continue, false);
  store.update(actor, store.read().revision, 'stop', state => transition(state, { action: 'stop', kind: 'user-stop', reason: 'User interrupted the work' }));
  assert.equal(store.read().status, 'stopped');
  assert.deepEqual(handleHook(input), {});
});

test('a SessionStart event before setup still counts for a run that the session creates after setup', t => {
  // Arrange
  const parent = path.resolve(__dirname, '../.tmp/hook-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'before-setup-'));
  let store = null;
  t.after(() => { store?.close(); fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(root, '.git'));
  const actor = { host: 'claude', session: 'owner' };

  // Act
  const started = handleHook({ cwd: root, session_id: actor.session, hook_event_name: 'SessionStart' });
  const createdFolder = fs.existsSync(path.join(root, '.nightshift'));
  store = new RunStore(root, { create: true });
  store.create({ mechanism: fixtureContinuation('claude'), objective: 'Deliver accepted work', authority: 'User handover', controller: actor, tasks: [{ id: 'work', title: 'Work', agreement: { source: 'User', outcome: 'Preserve the selection' } }] });
  const owner = hookEvidence(store.root, store.read());
  const other = hookEvidence(store.root, { ...store.read(), controller: { ...actor, session: 'other' } });

  // Assert
  assert.match(started.hookSpecificOutput.additionalContext, /Nightshift session binding: owner\./);
  assert.equal(createdFolder, false, 'the hook creates no .nightshift folder before setup');
  assert.ok(fs.existsSync(path.join(root, '.git', PENDING_FILE)));
  assert.deepEqual(owner, { state: 'unconfirmed', reason: 'no-stop-yet' });
  assert.equal(other.reason, 'no-session-start');
});

test('a Stop reminder resumes the controller at the revision the reminder wrote', t => {
  const parent = path.resolve(__dirname, '../.tmp/hook-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'revision-'));
  const store = new RunStore(root, { create: true });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const actor = { host: 'claude', session: 'owner' };
  store.create({ mechanism: fixtureContinuation('claude'), objective: 'Deliver accepted work', authority: 'User handover', controller: actor, tasks: [{ id: 'work', title: 'Work', agreement: { source: 'User', outcome: 'Preserve the selection' } }] });
  for (let reminder = 1; reminder <= 2; reminder++) {
    const result = handleHook({ cwd: root, session_id: actor.session, hook_event_name: 'Stop' });
    assert.equal(result.decision, 'block');
    const brief = JSON.parse(result.reason.slice(result.reason.indexOf('\n') + 1));
    assert.equal(brief.revision, store.read().revision, `reminder ${reminder} carries the stored revision`);
  }
});

test('delegation preserves writes, reviewer strength and controller judgment', t => {
  const parent = path.resolve(__dirname, '../.tmp/hook-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'workers-'));
  const store = new RunStore(root, { create: true });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const actor = { host: 'claude', session: 'owner' };
  store.create({ mechanism: fixtureContinuation('claude'), objective: 'Work', authority: 'User', controller: actor, tasks: [{ id: 'work', title: 'Work', agreement: { source: 'User', outcome: 'Behavior' } }] });
  assert.equal(handleHook({ cwd: root, session_id: actor.session, hook_event_name: 'Stop' }).decision, 'block');
  assert.match(handleHook({ cwd: root, session_id: actor.session, hook_event_name: 'PreCompact' }).systemMessage, /Reconcile it after compaction/);
  const update = request => store.update(actor, store.read().revision, request.action, state => transition(state, request));
  const implementer = { id: 'writer', session: 'writer-session', assignment: 'Repair component', role: 'implementer', writes: ['src/component'] };
  update({ action: 'worker', worker: implementer });
  assert.throws(() => update({ action: 'worker', worker: { ...implementer, id: 'conflict', writes: ['src/component/child.js'] } }), { code: 'writer-conflict' });
  assert.throws(() => update({ action: 'worker', worker: { ...implementer, id: 'reviewer', role: 'reviewer' } }), { code: 'reviewer-write' });
  update({ action: 'worker', worker: { id: 'lead', session: 'lead-session', assignment: 'Broad review', role: 'reviewer', writes: [], model: 'claude-fable-5-1', effort: 'high' } });
  assert.throws(() => update({ action: 'worker', worker: { id: 'peer', session: 'peer-session', assignment: 'Review sibling', role: 'peer', lead: 'lead', writes: [], model: 'claude-opus-4-7', effort: 'high' } }), { code: 'peer-mismatch' });
  assert.throws(() => store.update({ host: 'claude', session: 'supervisor' }, store.read().revision, 'accept', state => { state.status = 'complete'; }), { code: 'wrong-owner' });
});

test('Stop on a handed-over run permits a pause on user decisions and keeps resisting every other state', t => {
  const parent = path.resolve(__dirname, '../.tmp/hook-tests');
  fs.mkdirSync(parent, { recursive: true });
  const actor = { host: 'claude', session: 'owner' };
  const agreement = { source: 'User', outcome: 'Behavior' };
  const open = ids => {
    const root = fs.mkdtempSync(path.join(parent, 'pause-'));
    const store = new RunStore(root, { create: true });
    t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
    store.create({ mechanism: fixtureContinuation('claude'), objective: 'Work', authority: 'User handover', controller: actor, tasks: ids.map(id => ({ id, title: id, agreement, requires: id === 'follow' ? ['work'] : [] })) });
    const update = request => store.update(actor, store.read().revision, request.action, state => transition(state, request));
    return { store, update, report: () => update({ action: 'report', path: writeReport(root) }), stop: () => handleHook({ cwd: root, session_id: actor.session, hook_event_name: 'Stop' }) };
  };
  const block = (run, taskId, kind) => run.update({ action: 'block', taskId, blocker: { kind, reason: 'Fixture blocker', recoveryAttempted: 'Checked prior agreement' } });

  const paused = open(['work']);
  block(paused, 'work', 'user-decision');
  const revision = paused.store.read().revision;
  const pause = paused.stop();
  assert.equal(pause.decision, undefined);
  assert.match(pause.systemMessage, /paused on user decisions for work/);
  assert.match(pause.systemMessage, /Session closing remains due/);
  assert.equal(paused.store.read().revision, revision);
  paused.update({ action: 'retrospective', evidence: 'Retrospective recorded before the pause' });
  assert.equal(paused.stop().decision, undefined);
  assert.equal(paused.store.read().closing.retrospectiveEvidence, 'Retrospective recorded before the pause');
  assert.throws(() => paused.update({ action: 'triage', evidence: 'Too early' }), { code: 'report-required' });
  paused.report();
  assert.equal(paused.stop().decision, undefined);
  paused.update({ action: 'triage', evidence: 'Triage recorded' });
  assert.doesNotMatch(paused.stop().systemMessage, /closing remains due/);

  const dependents = open(['work', 'follow']);
  block(dependents, 'work', 'user-decision');
  assert.equal(dependents.stop().decision, undefined);

  const independent = open(['work', 'other']);
  block(independent, 'work', 'user-decision');
  assert.equal(independent.stop().decision, 'block');

  const capability = open(['work']);
  block(capability, 'work', 'capability');
  assert.equal(capability.stop().decision, 'block');
  capability.update({ action: 'retrospective', evidence: 'Retrospective recorded' });
  assert.equal(capability.stop().decision, 'block');
  capability.report();
  assert.equal(capability.stop().decision, 'block');
  capability.update({ action: 'triage', evidence: 'Triage recorded' });
  assert.match(capability.stop().systemMessage, /unfinished blocked work/);

  const resource = open(['work']);
  block(resource, 'work', 'resource');
  assert.equal(resource.stop().decision, 'block');

  const mixed = open(['work', 'other']);
  block(mixed, 'work', 'user-decision');
  block(mixed, 'other', 'dependency');
  assert.equal(mixed.stop().decision, 'block');

  const staffed = open(['work']);
  block(staffed, 'work', 'user-decision');
  staffed.update({ action: 'worker', worker: { id: 'lead', session: 'lead-session', assignment: 'Broad review', role: 'reviewer', writes: [] } });
  assert.equal(staffed.stop().decision, 'block');
  staffed.update({ action: 'worker-finished', workerId: 'lead', status: 'complete', evidence: 'Reviewer process exited 0' });
  assert.equal(staffed.stop().decision, undefined);
});

// A handed-over run in a repository of its own, where a docs task completes on a mechanical exemption, so the run reaches its closing
// stages with that task complete. Each name in extraTasks adds a code task, which a case blocks before closing.
function closingRun(t, extraTasks = []) {
  const parent = path.resolve(__dirname, '../.tmp/hook-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'triage-'));
  const initialized = spawnSync('git', ['init', '--quiet'], { cwd: root, windowsHide: true, encoding: 'utf8' });
  assert.equal(initialized.status, 0, initialized.stderr);
  fs.writeFileSync(path.join(root, 'notes.md'), '# Maintained notes\n');
  const store = new RunStore(root, { create: true });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const actor = { host: 'claude', session: 'owner' };
  const agreement = { source: 'User', outcome: 'Reconciled documentation' };
  store.create({ mechanism: fixtureContinuation('claude'), objective: 'Deliver accepted maintenance', authority: 'User handover', controller: actor, tasks: [{ id: 'docs', title: 'Maintenance', kind: 'docs', agreement }, ...extraTasks.map(id => ({ id, title: id, agreement }))] });
  const update = request => store.update(actor, store.read().revision, request.action, state => transition(state, request));
  update({ action: 'advance', taskId: 'docs', evidence: 'Documentation matches delivered behavior', docsExemption: 'Fixture maintenance changes no documentation by judgment' });
  return {
    store, update,
    block: (taskId, kind) => update({ action: 'block', taskId, blocker: { kind, reason: 'Fixture blocker', recoveryAttempted: 'Checked prior agreement' } }),
    followup: id => update({ action: 'followup', item: { id, context: 'Optional cleanup', recommendation: 'Track' } }),
    resolve: id => update({ action: 'resolve-followup', followupId: id, decision: 'track', authority: 'User replied: track it' }),
    retrospective: () => update({ action: 'retrospective', evidence: 'Considered' }),
    // Recording the morning report after the retrospective brings the run to the triage stage.
    report: () => update({ action: 'report', path: writeReport(root) }),
    stop: () => handleHook({ cwd: root, session_id: actor.session, hook_event_name: 'Stop' }),
  };
}

// The Stop result that lets the turn end to wait for the user's triage of the named follow-ups.
function assertTriageWait(result, followups) {
  assert.equal(result.decision, undefined, 'the wait draws no reminder');
  assert.equal(result.continue, undefined, 'the wait is not reported as a continuation failure');
  assert.ok(result.systemMessage.includes(`waiting on the user's triage decisions for ${followups}.`), result.systemMessage);
  assert.ok(result.systemMessage.includes(REPORT_PATH), result.systemMessage);
  assert.match(result.systemMessage, /completion is not established/);
}

test('Stop waits on the user while follow-ups await triage, before and after the report is delivered', t => {
  const run = closingRun(t);
  run.followup('decision');
  run.retrospective();
  // Until the report is recorded, the closing work is the controller's, so the turn is resumed.
  assert.equal(run.stop().decision, 'block');
  run.report();
  const recorded = run.store.read();
  // More turns than the reminder allowance holds: a wait spends no reminder, so it never ends in the no-progress stop.
  for (let turn = 1; turn <= 4; turn++) assertTriageWait(run.stop(), 'decision');
  assert.equal(run.store.read().revision, recorded.revision);

  run.update({ action: 'report-delivered', authority: 'User replied: I will triage these later' });
  const delivered = run.store.read().revision;
  assertTriageWait(run.stop(), 'decision');
  assert.equal(run.store.read().revision, delivered);
});

test('the triage wait names each pending follow-up and ends when the last one is resolved', t => {
  const run = closingRun(t);
  run.followup('first');
  run.followup('second');
  run.retrospective();
  run.report();
  assertTriageWait(run.stop(), 'first, second');
  run.resolve('first');
  assertTriageWait(run.stop(), 'second');
  run.resolve('second');
  // With every follow-up decided, recording triage and completing the run are the controller's work again.
  assert.equal(run.stop().decision, 'block');
});

test('the triage wait holds only while nothing is left for the controller to do', t => {
  const settled = closingRun(t);
  settled.retrospective();
  settled.report();
  assert.equal(settled.stop().decision, 'block');

  const capability = closingRun(t, ['work']);
  capability.followup('decision');
  capability.block('work', 'capability');
  capability.retrospective();
  capability.report();
  assert.equal(capability.stop().decision, 'block');

  const staffed = closingRun(t);
  staffed.followup('decision');
  staffed.retrospective();
  staffed.report();
  staffed.update({ action: 'worker', worker: { id: 'lead', session: 'lead-session', assignment: 'Closing review', role: 'reviewer', writes: [] } });
  assert.equal(staffed.stop().decision, 'block');
  staffed.update({ action: 'worker-finished', workerId: 'lead', status: 'complete', evidence: 'Reviewer process exited 0' });
  assertTriageWait(staffed.stop(), 'decision');
});

test('a pause on user decisions at the triage stage also names the pending follow-ups and the report', t => {
  const run = closingRun(t, ['work']);
  run.followup('decision');
  run.block('work', 'user-decision');
  run.retrospective();
  run.report();
  const revision = run.store.read().revision;
  const pause = run.stop();
  assert.match(pause.systemMessage, /paused on user decisions for work\./);
  assertTriageWait(pause, 'decision');
  assert.match(pause.systemMessage, /Session closing remains due/);
  assert.equal(run.store.read().revision, revision);
});

test('after /clear, SessionStart in the owner\'s process names the running run and the ways forward, and in another process it does not', t => {
  // Arrange
  const parent = path.resolve(__dirname, '../.tmp/hook-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'cleared-'));
  const store = new RunStore(root, { create: true });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const earlier = { host: 'claude', session: 'session-before-clear' };
  const ownerProcess = { pid: 5101, created: 'owner-incarnation', name: 'claude.exe' };
  const run = store.create({ mechanism: fixtureContinuation('claude'), objective: 'Deliver accepted work', authority: 'User handover', controller: earlier, controllerClaim: { controller: earlier, process: ownerProcess, reason: null, revision: 0, observedAt: new Date().toISOString() }, tasks: [{ id: 'work', title: 'Work', agreement: { source: 'User', outcome: 'Behavior' } }] });
  const event = process => handleHook({ cwd: root, session_id: 'session-after-clear', hook_event_name: 'SessionStart', ownerProcess: process });
  const start = process => event(process).hookSpecificOutput.additionalContext;

  // Act
  const { systemMessage: message, hookSpecificOutput: { additionalContext: same } } = event({ pid: ownerProcess.pid, created: ownerProcess.created });
  const other = start({ pid: 5102, created: 'other-incarnation' });
  const none = start(undefined);

  // Assert
  assert.match(same, /^Nightshift session binding: session-after-clear\./);
  assert.ok(same.includes(`Nightshift run ${run.id} is still running and is owned by this window's earlier session ${earlier.session}.`), same);
  assert.match(same, /Return to that session with \/resume, or take the run over in this session: ask the user, then adopt it/);
  for (const context of [other, none]) assert.doesNotMatch(context, /is still running/);
  assert.equal(message, `Nightshift run ${run.id} is still running and belongs to this window's earlier session ${earlier.session}. To continue it here, ask Claude to take it over. To return to that session, use /resume.`);
  for (const process of [{ pid: 5102, created: 'other-incarnation' }, undefined]) assert.equal(event(process).systemMessage, undefined);
});

test('after /clear, the notice and the user\'s message name a morning report that awaits a reply, and stop naming it once it is delivered, and offer no reply to a changed report', t => {
  // Arrange
  const parent = path.resolve(__dirname, '../.tmp/hook-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'cleared-report-'));
  const store = new RunStore(root, { create: true });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const earlier = { host: 'claude', session: 'session-before-clear' };
  const ownerProcess = { pid: 5101, created: 'owner-incarnation', name: 'claude.exe' };
  let run = store.create({ mechanism: fixtureContinuation('claude'), objective: 'Deliver accepted work', authority: 'User handover', controller: earlier, controllerClaim: { controller: earlier, process: ownerProcess, reason: null, revision: 0, observedAt: new Date().toISOString() }, tasks: [{ id: 'work', title: 'Work', agreement: { source: 'User', outcome: 'Behavior' } }] });
  const update = request => { run = store.update(earlier, run.revision, request.action, state => transition(state, request, { root })); };
  update({ action: 'block', taskId: 'work', blocker: { kind: 'user-decision', reason: 'Awaiting the user', recoveryAttempted: 'None applies' } });
  update({ action: 'retrospective', evidence: 'Reflected' });
  update({ action: 'report', path: writeReport(root) });
  const start = () => handleHook({ cwd: root, session_id: 'session-after-clear', hook_event_name: 'SessionStart', ownerProcess });

  // Act
  const awaiting = start();
  const saved = fs.readFileSync(path.join(root, REPORT_PATH));
  fs.appendFileSync(path.join(root, REPORT_PATH), 'An edit after the report was recorded.\n');
  const changed = start();
  fs.writeFileSync(path.join(root, REPORT_PATH), saved);
  update({ action: 'followup', item: { id: 'cleanup', context: 'Optional cleanup', recommendation: 'Track' } });
  const withFollowup = start();
  update({ action: 'report-delivered', authority: 'User replied' });
  const delivered = start();

  // Assert
  assert.equal(awaiting.systemMessage, `Nightshift run ${run.id} is still running and belongs to this window's earlier session ${earlier.session}. Its morning report at ${REPORT_PATH} still awaits your reply; to answer it here, ask Claude to take the run over. To return to that session, use /resume.`);
  const context = awaiting.hookSpecificOutput.additionalContext;
  assert.ok(context.includes(`Its morning report at ${REPORT_PATH} still awaits the user's reply`), context);
  assert.ok(context.indexOf('still awaits') < context.indexOf('Before the user chooses, warn them'), context);
  assert.doesNotMatch(JSON.stringify(awaiting), /triage/);
  assert.doesNotMatch(JSON.stringify(changed), /still awaits/);
  assert.ok(changed.systemMessage.includes(`Its morning report at ${REPORT_PATH} is missing or has changed`), changed.systemMessage);
  assert.match(changed.hookSpecificOutput.additionalContext, /records the report again before the user answers it/);
  assert.equal(withFollowup.systemMessage, `Nightshift run ${run.id} is still running and belongs to this window's earlier session ${earlier.session}. Its morning report at ${REPORT_PATH} still awaits your reply; to answer it and triage its follow-ups here, ask Claude to take the run over. To return to that session, use /resume.`);
  assert.match(withFollowup.hookSpecificOutput.additionalContext, /records the reply and triages the pending follow-ups/);
  assert.doesNotMatch(JSON.stringify(delivered), /still awaits/);
  assert.match(delivered.systemMessage, /To continue it here, ask Claude to take it over/);
});
