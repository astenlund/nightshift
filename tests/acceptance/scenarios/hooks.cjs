'use strict';

// Acceptance evidence, "Hook evidence" and "After /clear" (commitments 11 and 12). The hook-evidence scenarios run on either host and
// hand over without a continuation outcome on Claude Code, which commitment 11 no longer asks for there, and with the native goal on
// Codex, which still records it.

const contract = require('../v4-contract.cjs');
const { closeRecord, handoverRequest, outcome, revision, settledDelivery } = require('./common.cjs');

async function status(context, session) {
  const read = await context.step('status', () => context.api.runtime(session, { action: 'status' }));

  return read.ok ? contract.hookEvidence(read.value) : { refused: read.code };
}

// A session whose hooks never ran: no SessionStart, so no activation either.
async function noSessionStart(context) {
  const { api, step, fact } = context;
  await api.setup();
  fact('handover', outcome(await step('handover', () => api.runtime('owner', handoverRequest(api, { mechanism: api.host !== 'claude' })))));
  fact('evidence', await status(context, 'owner'));
}

// A session whose SessionStart ran but whose Stop hook has not, and the same session after its first turn ends with a Stop event.
async function stopHook(context) {
  const { api, step, fact } = context;
  await api.setup();
  await api.hook('owner', 'SessionStart');
  fact('handover', outcome(await step('handover', () => api.runtime('owner', handoverRequest(api, { mechanism: api.host !== 'claude' })))));
  fact('beforeStop', await status(context, 'owner'));
  await api.hook('owner', 'Stop');
  fact('afterStop', await status(context, 'owner'));
}

// A session opened before setup registered the hooks: its SessionStart found nothing to run.
async function openedBeforeRegistration(context) {
  const { api, step, fact } = context;
  await api.hook('owner', 'SessionStart');
  await api.setup();
  fact('handover', outcome(await step('handover', () => api.runtime('owner', handoverRequest(api, { mechanism: api.host !== 'claude' })))));
  fact('evidence', await status(context, 'owner'));
}

// On Claude Code, work starts after a handover that recorded no continuation outcome.
async function workWithoutContinuation(context) {
  const { api, step, fact } = context;
  await api.setup();
  await api.hook('owner', 'SessionStart');
  fact('handover', outcome(await step('handover', () => api.runtime('owner', handoverRequest(api, { mechanism: false })))));
  fact('start', outcome(await step('start', async () => api.runtime('owner', { action: 'start-task', taskId: 'work', revision: await revision(context, 'owner') }))));
}

// After /clear, one Claude Code process continues in a new session.
async function clear(context, session) {
  return context.api.hook(session, 'SessionStart', { source: 'clear' });
}

// With a complete previous run whose report is delivered, the session after /clear starts a new run that the Stop hook protects.
async function clearAfterComplete(context) {
  const { api, step, fact } = context;
  await api.setup();
  await api.hook('first', 'SessionStart');
  await settledDelivery(context, 'first');
  await clear(context, 'second');
  fact('handover', outcome(await step('handover after /clear', () => api.runtime('second', handoverRequest(api)))));
  fact('stop', (await api.hook('second', 'Stop')).decision ?? null);
  fact('evidence', await status(context, 'second'));
}

// With an unfinished previous run, the notice after /clear names it, and the new session can take it over.
async function clearTakeover(context) {
  const { api, step, must, fact } = context;
  await api.setup();
  await api.hook('first', 'SessionStart');
  const created = await must('handover', () => api.runtime('first', handoverRequest(api)));
  fact('runId', created.id);
  const notice = await clear(context, 'second');
  fact('notice', notice?.hookSpecificOutput?.additionalContext ?? notice?.systemMessage ?? null);
  const current = await must('read for takeover', () => api.runtime('second', { action: 'status' }), undefined, { quiet: true });
  fact('takeover', outcome(await step('take over', () => api.runtime('second', { action: 'adopt', runId: created.id, revision: current.revision, previousController: { host: api.host, session: 'first' }, authority: 'User: "carry on after /clear"' }))));
}

// With an unfinished previous run, the new session after /clear can close it and then start a new run.
async function clearClose(context) {
  const { api, step, must, fact } = context;
  await api.setup();
  await api.hook('first', 'SessionStart');
  const created = await must('handover', () => api.runtime('first', handoverRequest(api)));
  await clear(context, 'second');
  fact('close', await closeRecord(context, 'second', created.id));
  fact('handover', outcome(await step('handover after close', () => api.runtime('second', handoverRequest(api)))));
}

// With an unfinished previous run that recorded a worker, whose end nothing established, the session after /clear can neither take
// the run over nor close it: the exception after /clear changes only the test of the former controller (commitment 12).
async function clearWithWorker(context) {
  const { api, step, must, fact } = context;
  await api.setup();
  await api.hook('first', 'SessionStart');
  const created = await must('handover', () => api.runtime('first', handoverRequest(api)));
  await must('register a worker', async () => api.runtime('first', { action: 'worker', revision: await revision(context, 'first'), worker: { id: 'helper', session: 'helper-session', assignment: 'Edit the sources', role: 'implementer', writes: ['src'] } }));
  await clear(context, 'second');
  const current = await must('read for takeover', () => api.runtime('second', { action: 'status' }), undefined, { quiet: true });
  fact('takeover', outcome(await step('take over', () => api.runtime('second', { action: 'adopt', runId: created.id, revision: current.revision, previousController: { host: api.host, session: 'first' }, authority: 'User: "carry on after /clear"' }))));
  fact('close', await closeRecord(context, 'second', created.id));
}

// A session whose earlier run saw a Stop event starts a new run: the hook evidence counts only Stop events since the session took
// this run (commitment 11).
async function stopBeforeNextRun(context) {
  const { api, step, fact } = context;
  await api.setup();
  await api.hook('owner', 'SessionStart');
  await settledDelivery(context, 'owner', 'first run', { beforeComplete: () => api.hook('owner', 'Stop') });
  fact('handover', outcome(await step('next handover', () => api.runtime('owner', handoverRequest(api, { mechanism: api.host !== 'claude' })))));
  fact('beforeStop', await status(context, 'owner'));
  await api.hook('owner', 'Stop');
  fact('afterStop', await status(context, 'owner'));
}

module.exports = { clearAfterComplete, clearClose, clearTakeover, clearWithWorker, stopBeforeNextRun, noSessionStart, openedBeforeRegistration, stopHook, workWithoutContinuation };
