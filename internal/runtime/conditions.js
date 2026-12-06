'use strict';

// The shape of the conditions that status reports and that refusals carry (.nightshift/specs/status-conditions.md). The gates in
// lifecycle.js decide whether a condition holds and what it says; this module only shapes what they decide, orders the list and
// attaches it to a refusal, so status and the refusal cannot name different causes.

const { RunError } = require('./errors');

// The repair step of the operating brief. Status carries it as guidance on each condition whose way forward is a repair.
const REPAIR_RULE = 'Repair the property a finding keys on with the smallest change; before repairing a finding that reports misbehavior, run a failing check that reproduces it and rerun the same command under the same name on the same task after the repair, and again before a review once its inputs change, since only a current passing check carries its reproduction to reviewers, or, when no practical automated reproduction exists, record a reason and stand-in evidence; when a repair changes which record, status or case a decision or obligation reads, trace that state\'s readers and writers; and after a second missed case of the same kind after a repair, a repair undoing an earlier one or a repeated invariant violation, counting misses across repair attempts rather than findings one review reports together, fix the shared cause.';

// The refusal codes whose refusals carry conditions: the obligation and bookkeeping codes of the refusal-code audit that the gated
// operations raise. An ownership refusal such as active-workers keeps its message and carries none, while status still lists the
// workers it names as standing state.
const CONDITION_CODES = Object.freeze(new Set([
  'closing-before-work', 'closing-required', 'closing-review-required', 'closing-review-unresolved', 'closure-pending', 'committed-scratch',
  'continuation-observation-required', 'dependency-blocked', 'docs-review-required', 'report-required', 'retrospective-required', 'review-required',
  'spec-review-required', 'stale-review', 'task-blocked', 'unfinished-work', 'verification-required',
]));

// The operations whose refusals carry the conditions that hold their subject back.
const CONDITION_ACTIONS = Object.freeze(new Set(['advance', 'complete', 'retrospective', 'report', 'report-delivered', 'triage']));

// The marker a hook brief carries for the conditions that need a freshness read.
const UNEVALUATED = 'reconcile at acceptance';

// A way forward that is a runtime operation, with the request fields the state already determines. `about` names the findings or
// checks the way concerns where the request carries them in another shape.
function operation(name, fields = {}, about = undefined) {
  return { operation: name, fields, ...(about ? { about } : {}) };
}

// A way forward outside the runtime's operations that a shipped spec already governs, such as the administrative close.
function outside(step) {
  return { operation: null, outside: true, step };
}

// A gate's refusal, or null when the gate holds. `ways` is computed only when the refusal becomes a condition, or when another task's
// ways reach it, which passes the walk that visits each task once (lifecycle.js taskWays).
function refusal(code, cause, ways = () => []) {
  return { code, cause, ways };
}

// The delivery scope a run-wide condition stands on. Its public subject reads 'run', which a task may also be named, so the runtime tells
// the two apart by asking runWide, never by comparing the label.
const RUN = Symbol('run scope');
const runScoped = new WeakSet();
const runWide = entry => runScoped.has(entry);

// The condition a refusal stands for on its subject, a task's ID or RUN, listing each distinct way once.
function condition(found, subject, holds) {
  const listed = new Set();
  const ways = found.ways().filter(way => {
    const key = JSON.stringify(way);
    if (listed.has(key)) return false;
    listed.add(key);
    return true;
  });
  const repairs = ways.some(way => way.operation === 'repair');
  const entry = { code: found.code, subject: subject === RUN ? 'run' : subject, holds, cause: found.cause, ways, ...(repairs ? { guidance: REPAIR_RULE } : {}) };
  if (subject === RUN) runScoped.add(entry);

  return entry;
}

// Throws the first refusal of an ordered list of thunks, evaluating them lazily so a later gate never runs once an earlier one refuses.
function throwFirst(checks) {
  for (const check of checks) {
    const found = check();
    if (!found) continue;
    // The refusal travels with the error, unlisted, so a subject no derived condition holds still carries the condition its gate names.
    const error = new RunError(found.code, found.cause);
    Object.defineProperty(error, 'gate', { value: found, enumerable: false });
    throw error;
  }
}

// Every refusal of an ordered list of thunks. A thunk that throws a runtime refusal of its own is left out: the operation would refuse
// with that refusal, which carries its own message.
function collect(checks) {
  const found = [];
  for (const check of checks) {
    try {
      const result = check();
      if (result) found.push(result);
    } catch (error) {
      if (!(error instanceof RunError)) throw error;
    }
  }
  return found;
}

// One condition per code, subject and cause, in first-seen order, which the derivation builds so that a condition whose way forward
// must come first is listed first.
function deduplicated(conditions) {
  const seen = new Set();
  return conditions.filter(entry => {
    const key = JSON.stringify([entry.code, runWide(entry) ? null : entry.subject, entry.cause]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// The conditions a refusal carries: those of its code on its subject. With none there, a task's refusal carries the run's conditions of its
// code, which hold every task, but never another task's; a refusal on the run carries every condition of its code, since each of them holds
// the run. The condition whose cause the refusal states comes first, since one code can hold several steps on the same subject.
function refusalConditions(conditions, error, subject) {
  const matching = conditions.filter(entry => entry.code === error.code);
  const on = target => matching.filter(entry => (target === RUN ? runWide(entry) : !runWide(entry) && entry.subject === target));
  const own = on(subject);
  const carried = own.length > 0 ? own : subject === RUN ? matching : on(RUN);

  return [...carried.filter(entry => entry.cause === error.message), ...carried.filter(entry => entry.cause !== error.message)];
}

module.exports = { CONDITION_ACTIONS, CONDITION_CODES, REPAIR_RULE, RUN, UNEVALUATED, collect, condition, deduplicated, operation, outside, refusal, refusalConditions, runWide, throwFirst };
