'use strict';

const path = require('node:path');
const { requireCondition } = require('./store');
const { workerIsActive } = require('./workers');
const { CLOSING_TARGET } = require('./actions');

const POLLING_STATUSES = ['starting', 'running'];
const DEFAULT_WAIT_MS = 300000;
const POLL_INTERVAL_MS = 1000;

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another principal.
    return error.code === 'EPERM';
  }
}

function projectRelative(root, file) {
  if (typeof file !== 'string' || !file) return null;
  return (path.isAbsolute(file) ? path.relative(root, file) : file).split(path.sep).join('/');
}

function deadlineReached(state, now) {
  return Boolean(state.limits?.deadlineUtc) && now >= Date.parse(state.limits.deadlineUtc);
}

// A stopped or closed run has ended its work, and so has a complete one, except for the closing record, whose work a complete run still admits.
function runEnded(state, worker) {
  return state.status === 'stopped' || state.status === 'closed' || state.status === 'complete' && worker.taskId !== CLOSING_TARGET;
}

// Whether the process that currently owns a polling worker may still live: its recorded runner, or before one is recorded, the
// reservation's helper, matched on its saved identity so that a reused process ID does not count. Only positive evidence that the owner
// is gone returns false; a failed inspection keeps the worker observable.
function ownerMayLive(worker, root, dependencies = {}, budgetMs = undefined) {
  if (Number.isSafeInteger(worker.runnerPid)) return (dependencies.processExists ?? processExists)(worker.runnerPid);
  if (worker.helperProcess) return (dependencies.ownerAlive ?? require('../releases/processes').ownerAlive)(worker.helperProcess, root, budgetMs === undefined ? undefined : { budgetMs }) !== false;

  return true;
}

// Whether waiting can observe a worker reach its result: it is starting or running on a run whose work has not ended and whose deadline
// has not passed, and its owning process may still live. Status conditions name waiting only for such a worker; a missing owner
// proves nothing about the worker's own descendants, so their termination is established separately.
function pollable(state, worker, now = Date.now(), dependencies = {}) {
  if (!worker || !POLLING_STATUSES.includes(worker.status) || runEnded(state, worker) || deadlineReached(state, now)) return false;

  return ownerMayLive(worker, state.root, dependencies);
}

// Read-only: observes the saved worker until it leaves its polling statuses, its runner process is gone,
// the run stops, the run deadline passes or the requested time elapses. It never changes ownership.
async function awaitWorker(store, request, dependencies = {}) {
  const timeoutMs = request.timeoutMs ?? DEFAULT_WAIT_MS;
  requireCondition(typeof request.workerId === 'string' && request.workerId.length > 0, 'invalid-request', 'wait names the saved workerId to observe');
  requireCondition(Number.isSafeInteger(timeoutMs) && timeoutMs >= 0, 'invalid-request', 'timeoutMs must be a nonnegative integer');
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const exists = dependencies.processExists ?? processExists;
  const initial = store.read(request.runId, { hydrate: false });
  requireCondition(initial, 'missing-state', 'No saved Nightshift run to observe');
  const runId = initial.id;
  const startedAt = now();
  const observe = () => {
    const state = store.read(runId, { hydrate: false });
    requireCondition(state, 'missing-state', 'The observed run is no longer saved');
    const worker = state.workers.find(candidate => candidate.id === request.workerId);
    requireCondition(worker, 'unknown-worker', 'No saved worker with this identity');
    return { state, worker };
  };
  while (true) {
    let { state, worker } = observe();
    let runnerAlive = null;
    // A helper's identity inspection can take seconds, so it runs only before the run has ended and within the time both the caller and
    // the run deadline leave, bounded by the smaller.
    const deadlineMs = state.limits?.deadlineUtc ? Date.parse(state.limits.deadlineUtc) - now() : Infinity;
    const remainingMs = Math.min(timeoutMs - (now() - startedAt), deadlineMs);
    const probe = Number.isSafeInteger(worker.runnerPid) || worker.helperProcess && remainingMs > 0 && !runEnded(state, worker);
    if (POLLING_STATUSES.includes(worker.status) && probe) {
      runnerAlive = ownerMayLive(worker, store.root, { processExists: exists, ownerAlive: dependencies.ownerAlive }, Number.isSafeInteger(worker.runnerPid) ? undefined : remainingMs);
      // Completion may have committed between the read and the probe; re-read before reporting a missing runner.
      if (runnerAlive === false) ({ state, worker } = observe());
    }
    const polling = POLLING_STATUSES.includes(worker.status);
    const elapsedMs = now() - startedAt;
    const reason = !polling ? 'worker-result'
      : runnerAlive === false ? 'runner-missing'
      : runEnded(state, worker) ? 'run-stopped'
      : deadlineReached(state, now()) ? 'deadline'
      : elapsedMs >= timeoutMs ? 'timeout'
      : null;
    if (reason) {
      return {
        runId, revision: state.revision, runStatus: state.status,
        workerId: worker.id, workerStatus: worker.status, active: workerIsActive(worker), runnerAlive,
        receipt: projectRelative(store.root, worker.receipt), evidence: worker.evidence ?? null,
        elapsedMs, reason,
      };
    }
    await sleep(Math.max(1, Math.min(POLL_INTERVAL_MS, timeoutMs - elapsedMs)));
  }
}

module.exports = { awaitWorker, pollable, processExists };
