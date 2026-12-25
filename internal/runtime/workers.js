'use strict';

function workerIsActive(worker) {
  // Unknown or unverified activity retains ownership until it is reconciled.
  // An entry that is not an object cannot show a terminal status, so it reads as active too.
  return !(worker && typeof worker === 'object' && ['complete', 'failed', 'stopped'].includes(worker.status));
}

// The purposes a continued assessment records: finishing a fresh assessment that returned incomplete, or answering for the repairs of
// its reviewer's findings. Relevance calls, dialogue turns and answers on changed inputs record none.
const PURPOSES = Object.freeze({ assessment: 'assessment', repairs: 'repairs' });

// What a refusal of a resume advises. A replacement's report is no fresh assessment, so it cannot finish one.
const OTHER_REVIEWER = 'continue with another reviewer: a fresh dispatch, without review.resume and review.replaces, when the resume only finishes a fresh assessment, and review.replaces otherwise';

// A reviewer's lineage: the request id of the fresh dispatch it began with. Resumed and replacement dispatches carry the lineage of
// the dispatch they continue, so a reviewer and its replacements own the same findings. A receipt or imported review names its dispatch
// as requestId, and an assignment or worker as id; records from earlier releases carry no lineage and are fresh dispatches of their own.
function lineageOf(record) {
  return record.lineage ?? record.requestId ?? record.id;
}

// Whether a review, receipt or worker is a fresh assessment of its own: a fresh dispatch, or a resume that only finishes one.
function isFreshAssessment(record) {
  return !record.continues || record.continues.purpose === PURPOSES.assessment;
}

// The role of the assessment a worker makes, also while its dispatch still runs the Vibe pre-launch check, or undefined for other work.
function assessmentRole(worker) {
  return worker.dispatchRole ?? (['reviewer', 'skeptic'].includes(worker.role) ? worker.role : undefined);
}

// The active worker that already does what a dispatch of the given review kind on a task would do, or undefined. Only a fresh assessment
// or an applicability call, which can spare one, stands in for a fresh reviewer; a reviewer that answers for repairs, takes part in a
// dialogue or answers for changed inputs works beside it. `continued` names the dispatch a continuation continues. A worker without a
// recorded review kind, as an earlier release saved it, matches every kind of its role.
function inFlightAssessment(state, taskId, kind, continued = undefined) {
  const role = kind === 'skeptic' ? 'skeptic' : 'reviewer';
  const active = state.workers.filter(worker => worker.taskId === taskId && assessmentRole(worker) === role && workerIsActive(worker));
  if (role === 'skeptic') return active[0];
  if (continued !== undefined) return active.find(worker => worker.continues?.requestId === continued);

  return active.find(worker => (worker.reviewKind ?? kind) === kind && (isFreshAssessment(worker) || Boolean(worker.relevance)));
}

module.exports = { OTHER_REVIEWER, PURPOSES, assessmentRole, inFlightAssessment, isFreshAssessment, lineageOf, workerIsActive };
