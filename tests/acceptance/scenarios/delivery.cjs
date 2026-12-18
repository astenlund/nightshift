'use strict';

// The differential test's operation sequence: a delivery from handover to completion, with a recorded user decision, a stop, an
// adoption by another session, a review finding that a skeptic confirms and a repair settles, the closing steps and the report's
// delivery. Every step goes through the release service's public entries, and the transcript keeps the fields that say what the
// user and the controller see: statuses, refusals, conditions and reports.

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const CANDIDATES = [{ host: 'claude', model: 'claude-fable-5-1', effort: 'high' }];
const REVIEW = { requirements: 'The source exports the agreed value', rules: 'Do not change reviewed inputs.', candidates: CANDIDATES };
const FINDING = { id: 'value', severity: 'important', consequence: 'The exported value is wrong', evidence: 'src.js exports 2', required: true, surfaces: [], basis: [] };

// The fields of a brief that the comparison leaves out, at any depth, with the reason for each:
// - revision numbers (a key named revision or ending in Revision), because commitment 9 lets v4 count revisions differently;
// - the identity of a process (pid, created, runnerPid, childPid), which differs from run to run;
// - wording (message, cause, guidance), because a reworded sentence alone is not a change of behavior.
const EXCLUDED = /^(revision|.*Revision|pid|created|runnerPid|childPid|message|cause|guidance)$/;

function without(value) {
  if (Array.isArray(value)) return value.map(without);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => !EXCLUDED.test(key)).map(([key, item]) => [key, without(item)]));

  return value;
}

// Every field of a status brief or of a mutation's brief, apart from the exclusions above.
function brief(value) {
  return without(value);
}

// A handover's result, compared without a top-level `release`. The suite proposes that a v4 handover names the release of its new run
// there (v4-contract.cjs creationRelease), and v4-deferred.test.js asserts that field, so the differential leaves it to that case instead
// of listing a difference that every correct v4 handover would show. Only the handover steps drop it, so a release field that any other
// brief gains still comes back as a difference.
function handoverBrief(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return without(value);
  const { release: _proposed, ...rest } = value;

  return without(rest);
}

function refusal(_value, outcome) {
  return outcome.ok ? undefined : without({ message: outcome.message, conditions: outcome.conditions ?? [] });
}

const briefOrRefusal = (value, outcome) => (outcome.ok ? brief(value) : refusal(value, outcome));
const handoverOrRefusal = (value, outcome) => (outcome.ok ? handoverBrief(value) : refusal(value, outcome));
const receipt = value => ({ kind: value.receipt.kind, status: value.receipt.status, findings: value.receipt.findings.map(finding => finding.verdict ?? finding.severity) });

async function delivery({ api, step, must, work }) {
  const plan = path.join(work, 'reviewer-plan.json');
  fs.writeFileSync(plan, JSON.stringify([{ kind: 'code', findings: [FINDING] }]) + '\n');
  process.env.ACCEPTANCE_REVIEWER_PLAN = plan;

  await api.setup();
  await api.hook('owner', 'SessionStart');
  let session = 'owner';
  const quiet = { quiet: true };
  const revision = async () => (await must('read revision', () => api.runtime(session, { action: 'status' }), undefined, quiet)).revision;
  const act = async (label, request, pick = briefOrRefusal) => step(label, async () => api.runtime(session, { ...request, revision: await revision() }), pick);
  const required = async (label, request, pick = briefOrRefusal) => must(label, async () => api.runtime(session, { ...request, revision: await revision() }), pick);

  // A handover carries the continuation outcome that the build's adapter says the build asks for, as common.cjs does, so that a build
  // which no longer asks for one on Claude Code is not sent a 3.3.x request shape.
  const handoverMechanism = () => {
    const observed = api.continuationMechanism();

    return observed ? { mechanism: observed } : {};
  };
  // The continuation step, unlike the handovers, deliberately sends the 3.3.x request on both hosts: the native goal on Codex and the
  // Stop hook on Claude Code. The intended difference claude-continuation-action names the candidate's answer to exactly this request.
  const mechanism = evidence => ({ verified: true, kind: api.host === 'claude' ? 'stop-hook' : 'goal', evidence });
  await must('handover', () => api.runtime(session, { action: 'handover', handoverId: randomUUID(), objective: 'Deliver the agreed value', authority: 'User: "deliver it"', ...handoverMechanism(), tasks: [{ id: 'work', title: 'Export the value', agreement: { source: 'User', outcome: 'src.js exports 2' } }] }), handoverBrief);
  await step('status after handover', () => api.runtime(session, { action: 'status' }), brief);
  await required('block for a decision', { action: 'block', taskId: 'work', blocker: { kind: 'user-decision', reason: 'The value to export is the user\'s choice', recoveryAttempted: 'Asked the user' } });
  await required('record the decision', { action: 'unblock', taskId: 'work', evidence: 'User: "export 3 instead"', updatedOutcome: 'src.js exports 3' });
  await act('advance before start', { action: 'advance', taskId: 'work' });
  await required('start', { action: 'start-task', taskId: 'work' });
  api.write('src.js', 'module.exports = 2;\n');
  const check = { name: 'unit', executable: process.execPath, args: ['--version'], paths: ['src.js'] };
  await required('check', { action: 'check', taskId: 'work', check });
  await required('stop', { action: 'stop', kind: 'user-stop', reason: 'User: "stop for today"' });
  await step('status when stopped', () => api.runtime(session, { action: 'status' }), brief);
  await step('owner hook when stopped', async () => ({ ok: true, value: await api.hook('owner', 'Stop') }), value => ({ decision: value.decision ?? null }));

  await api.hook('adopter', 'SessionStart');
  const stopped = await must('read for adoption', () => api.runtime('adopter', { action: 'status' }), undefined, quiet);
  await step('adopt before resume refused for the wrong owner', () => api.runtime('adopter', { action: 'start-task', taskId: 'work', revision: stopped.revision }), refusal);
  await must('adopt', () => api.runtime('adopter', { action: 'adopt', runId: stopped.id, revision: stopped.revision, previousController: { host: api.host, session: 'owner' }, authority: 'User: "take over the run"' }), brief);
  session = 'adopter';
  await required('resume', { action: 'resume', authority: 'User: "continue"' });
  // Only the outcome of these two steps is kept, since commitment 11 changes them on Claude Code and an intended difference should name
  // exactly that outcome.
  const outcomeOnly = () => undefined;
  await act('check before continuation', { action: 'check', taskId: 'work', check }, outcomeOnly);
  await act('continuation', { action: 'continuation', mechanism: mechanism('Simulated native continuation after adoption') }, outcomeOnly);
  await required('rerun check', { action: 'check', taskId: 'work', check });
  await required('advance to review', { action: 'advance', taskId: 'work' });

  const relative = file => path.relative(api.project, file).split(path.sep).join('/');
  const dispatch = async (label, review, base = { ...REVIEW, baseSha: api.baseSha }) => {
    const value = await must(label, async () => api.runtime(session, { action: 'dispatch', taskId: 'work', revision: await revision(), review: { ...base, ...review } }), receipt);

    return { receiptFile: relative(value.receiptFile) };
  };
  const lead = await dispatch('code review', { kind: 'code' });
  await required('import code review', { action: 'review', taskId: 'work', receipt: lead.receiptFile });
  const findingId = (await must('read finding', () => api.runtime(session, { action: 'inspect' }), undefined, quiet)).tasks.find(task => task.id === 'work').findings[0].id;
  await act('advance with an open finding', { action: 'advance', taskId: 'work' });
  const skeptic = await dispatch('skeptic', { kind: 'skeptic', findings: [{ ...FINDING, id: findingId }] });
  await required('validate', { action: 'validate', taskId: 'work', findingId, receipt: skeptic.receiptFile });
  await required('dispose', { action: 'dispose', taskId: 'work', findingId, disposition: 'implement', reason: 'The agreed value is 3', obligation: { classification: 'required', basis: 'The recorded decision says 3' } });
  api.write('src.js', 'module.exports = 3;\n');
  await required('repair', { action: 'repair', taskId: 'work', findingIds: [findingId] });
  await required('check after repair', { action: 'check', taskId: 'work', check });
  const pending = await must('status before closure', () => api.runtime(session, { action: 'status' }), brief);
  const way = pending.conditions.flatMap(condition => condition.ways).find(candidate => candidate.operation === 'dispatch');
  if (!way) throw new Error('No condition offered the closure dispatch');
  // A resumed dispatch continues its session's host and model, so it names no candidates of its own.
  const closure = await dispatch('closure dispatch', way.fields.review, { requirements: REVIEW.requirements, rules: REVIEW.rules, baseSha: api.baseSha });
  await required('import closure', { action: 'review', taskId: 'work', receipt: closure.receiptFile });
  await step('status after closure', () => api.runtime(session, { action: 'status' }), brief);
  const fresh = await dispatch('fresh code review', { kind: 'code' });
  await required('import fresh code review', { action: 'review', taskId: 'work', receipt: fresh.receiptFile });
  await required('advance to documentation', { action: 'advance', taskId: 'work' });
  const docs = await dispatch('docs review', { kind: 'docs' });
  await required('import docs review', { action: 'review', taskId: 'work', receipt: docs.receiptFile });
  await act('complete before the task', { action: 'complete' });
  await required('advance after docs review', { action: 'advance', taskId: 'work' });
  await required('advance to completion', { action: 'advance', taskId: 'work', evidence: 'No documentation describes the value' });

  await act('report before retrospective', { action: 'report', path: '.nightshift/runs/reports/morning.md' });
  await required('retrospective', { action: 'retrospective', evidence: 'Nothing worth an instruction change' });
  await act('triage before report', { action: 'triage', evidence: 'No follow-ups' });
  api.write('.nightshift/runs/reports/morning.md', '# Morning report\n\nThe value is exported as the user decided.\n');
  await required('report', { action: 'report', path: '.nightshift/runs/reports/morning.md' });
  await required('report delivered', { action: 'report-delivered', authority: 'User: "read it, thanks"' });
  await required('triage', { action: 'triage', evidence: 'No follow-ups' });
  await required('complete', { action: 'complete' });
  await step('status when complete', () => api.runtime(session, { action: 'status' }), briefOrRefusal);
  await step('stop hook when complete', async () => ({ ok: true, value: await api.hook(session, 'Stop') }), value => ({ decision: value.decision ?? null }));
  // Ready's compaction listing leaves out the store's size in bytes, which depends on how SQLite placed the same rows.
  await step('ready when complete', () => api.ready(session), value => ({ records: without(value.runState.records), notices: without(value.runState.notices), release: value.release, compaction: value.runState.compaction?.map(entry => ({ store: entry.store, version: entry.version, due: entry.due, finishDue: entry.finishDue })), unavailable: value.runState.unavailable }));
  await step('next handover', () => api.runtime(session, { action: 'handover', handoverId: randomUUID(), objective: 'Next', authority: 'User: "next"', ...handoverMechanism(), tasks: [{ id: 'next', title: 'Next', agreement: { source: 'User', outcome: 'Next' } }] }), handoverOrRefusal);
}

module.exports = { brief, delivery, refusal };
