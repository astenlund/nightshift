'use strict';

// Steps that several scenarios share, each through the public operations.

const { randomUUID } = require('node:crypto');

// A handover carries the continuation outcome that the build's adapter says the build asks for, unless the case tests its absence.
function handoverRequest(api, { tasks, mechanism = true, objective = 'Deliver the agreed work' } = {}) {
  const observed = mechanism ? api.continuationMechanism() : null;

  return {
    action: 'handover', handoverId: randomUUID(), objective, authority: 'User: "go ahead"',
    ...(observed ? { mechanism: observed } : {}),
    tasks: tasks ?? [{ id: 'work', title: 'Change the source', agreement: { source: 'User', outcome: 'src.js exports 2' } }],
  };
}

const LORE = [{ id: 'reflect', title: 'Reflect', kind: 'lore', agreement: { source: 'User', outcome: 'Reflect without instruction proposals' } }];

async function revision(context, session) {
  return (await context.must('read revision', () => context.api.runtime(session, { action: 'status' }), undefined, { quiet: true })).revision;
}

// Hands over a delivery of one lore task and carries it to completion with its report delivered, as a settled record. A completed
// delivery can also leave work open: `followup` records a follow-up that stays pending, and `deliverReport: false` leaves the morning
// report undelivered. `beforeComplete` runs before the last step, so a case can let something happen while the run is still active.
async function settledDelivery(context, session, label = 'settled delivery', { followup = false, deliverReport = true, beforeComplete = null } = {}) {
  const { api, must } = context;
  const act = async (name, request) => must(`${label}: ${name}`, async () => api.runtime(session, { ...request, revision: await revision(context, session) }));
  const created = await must(`${label}: handover`, () => api.runtime(session, handoverRequest(api, { tasks: LORE, objective: label })));
  await act('start', { action: 'start-task', taskId: 'reflect' });
  await act('advance', { action: 'advance', taskId: 'reflect', evidence: 'No instruction proposal is worth making' });
  if (followup) await act('follow-up', { action: 'followup', item: { id: 'later', context: 'An idea for later work', recommendation: 'Track it in the backlog' } });
  await act('retrospective', { action: 'retrospective', evidence: 'Nothing to change' });
  const report = `.nightshift/runs/reports/${created.id}.md`;
  api.write(report, `# ${label}\n\nThe reflection found nothing to change.\n`);
  await act('report', { action: 'report', path: report });
  if (deliverReport) await act('report delivered', { action: 'report-delivered', authority: 'User: "thanks"' });
  await act('triage', { action: 'triage', evidence: followup ? 'One follow-up stays pending for later' : 'No follow-ups' });
  if (beforeComplete) await beforeComplete();
  await act('complete', { action: 'complete' });

  return created.id;
}

// A running delivery whose code task has started, owned by the session.
async function runningDelivery(context, session, options = {}) {
  const { api, must } = context;
  const created = await must('handover', () => api.runtime(session, handoverRequest(api, options)));
  await must('start', async () => api.runtime(session, { action: 'start-task', taskId: 'work', revision: await revision(context, session) }));

  return created.id;
}

// What a step's result tells the user: success, or the refusal's code and message with the operations or outside steps that its
// conditions offer as ways forward.
const outcome = result => (result.ok ? { ok: true } : { ok: false, code: result.code, message: result.message, ways: (result.conditions ?? []).flatMap(condition => (condition.ways ?? []).map(way => way.operation ?? way.step ?? null)) });

// Closes one delivery through the administrative entry: the manifest the user is shown, then the close with the user's reply. Returns
// both outcomes and the closure of the closed record.
async function closeRecord(context, session, id, report = 'waived') {
  const { api, step } = context;
  const members = [{ store: 'delivery', id }];
  const choices = [{ store: 'delivery', id, report: { kind: report }, followups: [] }];
  const manifest = await step('close manifest', () => api.migration(session, { action: 'close-manifest', members, choices }), value => value && { hash: Boolean(value.hash) });
  if (!manifest.ok || !manifest.value.hash) return { manifest: manifest.ok ? { ok: true, ineligible: manifest.value.ineligible ?? manifest.value.refusals ?? null } : outcome(manifest), close: null, closure: null };
  const closed = await step('close', () => api.migration(session, { action: 'close', members, choices, manifestHash: manifest.value.hash, authority: 'User: "close it as it stands"', reason: 'The user drops the remaining work' }));

  return { manifest: { ok: true }, close: outcome(closed), closure: closed.ok ? closed.value.members?.[0]?.closure ?? null : null };
}

// Whether a Stop reminder carries the state of the given run: the reason's second line is the run's brief, as JSON, and the brief names
// the run's ID and its current revision. A Stop without a reason, or a reason whose second line is not that JSON, carries no state.
function carriesRunState(reason, run) {
  if (typeof reason !== 'string') return false;
  try {
    const brief = JSON.parse(reason.split('\n')[1] ?? '');

    return brief?.id === run.id && brief?.revision === run.revision;
  } catch {
    // A reason that does not hold the brief as JSON carries no state.
    return false;
  }
}

module.exports = { LORE, carriesRunState, closeRecord, handoverRequest, outcome, revision, runningDelivery, settledDelivery };
