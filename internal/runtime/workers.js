'use strict';

function workerIsActive(worker) {
  // Unknown or unverified activity retains ownership until it is reconciled.
  // An entry that is not an object cannot show a terminal status, so it reads as active too.
  return !(worker && typeof worker === 'object' && ['complete', 'failed', 'stopped'].includes(worker.status));
}

// The active worker already assessing a task in the role a dispatch of the given review kind takes, a skeptic or a reviewer, or
// undefined. Worker records do not keep their review kind, so task and role decide.
function inFlightAssessment(state, taskId, kind) {
  const role = kind === 'skeptic' ? 'skeptic' : 'reviewer';

  return state.workers.find(worker => worker.taskId === taskId && worker.role === role && workerIsActive(worker));
}

module.exports = { inFlightAssessment, workerIsActive };
