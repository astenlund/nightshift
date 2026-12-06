'use strict';

// Checks that a status condition's ways forward, completed with the fields only the controller can supply, pass the request validation of
// the operations they name (.nightshift/specs/status-conditions.md, acceptance evidence).

const assert = require('node:assert/strict');
const { CLOSING_TARGET, RUNTIME_ACTIONS } = require('../../internal/runtime/actions');
const { CONDITION_CODES } = require('../../internal/runtime/conditions');
const { prepareImport, transition } = require('../../internal/runtime/lifecycle');
const { prepareCommand } = require('../../internal/runtime/operations');
const { snapshot } = require('../../internal/runtime/evidence');
const { pollable } = require('../../internal/runtime/wait');
const { validateRequest } = require('../../internal/runtime/review');
const { resolveContinuation } = require('../../internal/runtime/continuation');

// The refusals a well-formed request can still meet: the gates and standing state an operation checks after its request's shape.
// A way that meets any other refusal names an operation its subject cannot take, or a request the operation cannot read.
const GATE_CODES = Object.freeze(new Set([
  ...CONDITION_CODES, 'run-stopped', 'active-workers', 'resource-limit', 'stale-validation', 'unvalidated-finding', 'undisposed-findings',
  'unauthorized-repair', 'required-obligation', 'repair-proposal-required', 'report-not-due', 'report-stale', 'no-condition',
  'not-settleable', 'condition-changed', 'writer-conflict',
]));

// The fields a controller supplies to complete a way's request: its judgment, which the state cannot determine, and its observation of
// its own host's continuation mechanism.
function controllerFields(state, way) {
  const supplied = {
    // A field a way leaves null is a judgment the controller supplies, such as a mechanical exemption's reason.
    advance: { evidence: 'Reviewed and documented', ...(way.fields.docsExemption === null ? { docsExemption: 'Only mechanical changes' } : {}) },
    block: { blocker: { ...way.fields.blocker, reason: 'Waiting on the user', recoveryAttempted: 'Asked the user' } },
    dispose: { disposition: 'skip', reason: 'Accepted', obligation: { classification: 'optional', basis: 'The accepted outcome' } },
    retrospective: { evidence: 'Retrospective recorded' },
    triage: { evidence: 'Follow-ups triaged' },
    report: { path: way.fields.path ?? '.nightshift/runs/reports/fixture.md' },
    'report-delivered': { authority: 'The user read the report' },
    continuation: { mechanism: { verified: false, kind: state.controller.host === 'codex' ? 'goal' : 'stop-hook', reason: 'Not observed in the fixture' } },
    'record-decision': { authority: 'The user decided', reason: 'Accepted' },
    unblock: { evidence: 'The blocker is resolved' },
    resume: { authority: 'The user authorized resumption' },
    'worker-finished': { status: 'stopped', evidence: 'Process inspection found the worker ended' },
  };
  return supplied[way.operation] ?? {};
}

function assertValidWay(root, state, way) {
  if (way.outside) {
    assert.ok(way.operation === null && typeof way.step === 'string' && way.step.trim(), JSON.stringify(way));
    return;
  }
  assert.ok(RUNTIME_ACTIONS.has(way.operation), JSON.stringify(way));
  if (way.operation === 'dispatch') {
    // The base a run recorded at its first dispatch is carried, since the changed-base guard refuses any other; before it, the
    // controller supplies one.
    assert.equal(way.fields.review.baseSha, state.baseSha, JSON.stringify(way));
    // The closing record takes docs reviews and their skeptics only, as the dispatch command refuses any other kind there.
    if (way.fields.taskId === CLOSING_TARGET) assert.ok(['docs', 'skeptic'].includes(way.fields.review.kind), JSON.stringify(way));
    const review = { baseSha: 'a'.repeat(40), ...way.fields.review, requirements: 'The accepted outcome', rules: 'Project conventions' };
    if (review.resume === undefined && review.replaces === undefined) review.candidates = [{ host: 'claude', model: 'claude-opus-5-5', effort: 'high' }];
    if (review.kind === 'skeptic') review.findings = way.about.map(id => [...state.tasks, state.closing?.docs].filter(Boolean).flatMap(owner => owner.findings).find(item => item.id === id));
    validateRequest(review);
    // A continuation resolves against the saved state as the dispatch command resolves it, so a held session or a wrong kind fails here.
    const target = way.fields.taskId === CLOSING_TARGET ? state.closing?.docs : state.tasks.find(task => task.id === way.fields.taskId);
    if (review.resume !== undefined || review.replaces !== undefined) resolveContinuation(root, state, target, review);
    return;
  }
  if (way.operation === 'check') {
    // A recorded command is carried whole, and its declared paths are snapshotted as reservedCheck snapshots them before it reserves; a
    // check never recorded leaves its command and paths to the controller.
    const check = way.fields.check.executable ? way.fields.check : { name: 'Fixture check', executable: process.execPath, args: ['--version'], paths: ['README.md'], ...way.fields.check };
    prepareCommand(root, check);
    snapshot(root, check.paths);
    return;
  }
  if (way.operation === 'review' || way.operation === 'validate') {
    // An import is prepared as the command prepares it and its transition runs on a copy of the state, so every check the command applies
    // decides it.
    transition(Object.assign(structuredClone(state), { root }), prepareImport(root, Object.assign(structuredClone(state), { root }), { action: way.operation, ...way.fields }));
    return;
  }
  if (way.operation === 'wait') {
    // wait names a saved worker and observes it only while it can poll it; otherwise it returns at once with the worker still active.
    const worker = state.workers.find(candidate => candidate.id === way.fields.workerId);
    assert.ok(pollable(state, worker) && way.fields.timeoutMs === undefined, JSON.stringify(way));
    return;
  }
  const request = { action: way.operation, ...way.fields, ...controllerFields(state, way) };
  try {
    transition(Object.assign(structuredClone(state), { root }), request);
  } catch (error) {
    assert.ok(GATE_CODES.has(error.code), `${JSON.stringify(request)}: ${error.code} ${error.message}`);
  }
}

// Asserts that every way of every condition in a brief, read from the given state, passes its operation's request validation.
function assertWaysValid(root, state, brief) {
  for (const way of brief.conditions.flatMap(entry => entry.ways)) assertValidWay(root, state, way);
}

module.exports = { assertWaysValid };
