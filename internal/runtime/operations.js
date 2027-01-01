'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { RunError, requireCondition, text } = require('./store');
const { CLOSING_TARGET } = require('./actions');
const { resolveTrustedExecutable } = require('../filesystem-primitives');
const { assertAction, sameClosingRecord, targetById } = require('./lifecycle');
const { timeLeft } = require('./limits');
const { projectFile, sameSnapshotBytes, snapshot } = require('./evidence');
const { verificationEnvironment } = require('../releases/entry');
const processes = require('../releases/processes');

// How long a check or probe's descendants may outlive its top-level command before they are named and ended.
const LINGERING_GRACE_MS = 5000;

// A bare name resolves from the check environment's PATH, outside the project, because the contained launcher performs no search.
function resolveExecutable(root, executable, env) {
  if (path.isAbsolute(executable) || /[\\/]/.test(executable)) return executable;
  const basename = process.platform === 'win32' && !path.extname(executable) ? executable + '.exe' : executable;
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH');
  try {
    return resolveTrustedExecutable({ root, basename, pathValue: pathKey ? env[pathKey] : '' });
  } catch {
    // The resolver reports only that no qualifying entry exists; the refusal below names the requested executable.
    throw new RunError('executable-not-found', `No executable named ${basename} was found on PATH outside the project; name it by path`);
  }
}

function validateCommand(check) {
  text(check?.name, 'check.name');
  text(check.executable, 'check.executable');
  requireCondition(!/\.(?:cmd|bat)$/i.test(check.executable), 'shell-required', 'Invoke command shims through an explicit shell script');
  requireCondition(Array.isArray(check.args) && check.args.every(arg => typeof arg === 'string'), 'invalid-check', 'Check arguments must be a string array');
  requireCondition(check.timeoutMs === undefined || Number.isSafeInteger(check.timeoutMs) && check.timeoutMs > 0, 'invalid-check', 'Check timeout must be positive');
  verificationEnvironment(check.resourceMode ?? 'inherit');
  requireCondition(check.resourceMode !== null, 'invalid-check-resource-mode', 'Check resource mode cannot be null');
}

// Validates a command and resolves its executable, so callers can refuse it before reserving a worker.
function prepareCommand(root, check) {
  validateCommand(check);
  return { ...check, executable: resolveExecutable(root, check.executable, verificationEnvironment(check.resourceMode ?? 'inherit')) };
}

async function reservedOperation(store, request, work, dependencies = {}) {
  const id = randomUUID();
  let inspectionFailure = null;
  const helperProcess = (dependencies.information ?? processes.information)(process.pid, null, store.root, { onFailure: cause => { inspectionFailure = cause; } });
  requireCondition(helperProcess?.found === true, 'operation-owner-unavailable', 'Cannot reserve execution without its actual helper process identity' + processes.inspectionFailureDetail(inspectionFailure));
  const terminationPath = `.nightshift/runs/operations/${id}/termination.json`;
  const pending = request.action === 'check' ? { attemptId: id, name: request.check.name, executable: request.check.executable, args: request.check.args, passed: false, pending: true, error: 'Reserved execution has no collected result', snapshot: snapshot(store.root, request.check.paths) } : null;
  const registered = store.update(request.actor, request.revision, 'operation-reserved', state => {
    assertAction(state, request);
    state.workers.push({ id, session: null, role: 'operation', assignment: request.action, action: request.action, taskId: request.taskId, operationName: request.check?.name ?? request.probeId, writes: [], status: 'starting', phase: 'reserved', helperProcess, terminationPath });
    if (pending) {
      const target = targetById(state, request.taskId);
      if (target.kind === 'closing') pending.closingOccurrence = target.occurrence ?? null;
      target.checks.push(pending);
    }
  });
  // A command's progress writes no revision (commitment 9); its reservation and its result do.
  const update = change => {
    const worker = store.read(registered.id, { hydrate: false }).workers.find(item => item.id === id);
    requireCondition(worker && ['starting', 'running', 'unverified'].includes(worker.status), 'operation-not-active', 'The reserved execution no longer owns work');
    store.recordProgress(registered.id, id, change);
  };
  let termination = null;
  let launchAttempted = false;
  const writeTermination = result => {
    termination = { runId: registered.id, workerId: id, helperProcess, descendantsReclaimed: result.descendantsReclaimed === true, exitCode: result.code ?? null, observedAt: new Date().toISOString() };
    const file = projectFile(store.root, terminationPath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(termination) + '\n', { flag: 'wx' });
  };
  const run = async (root, requested) => {
    const check = prepareCommand(root, requested);
    // Preparation such as snapshots and private copies takes time, so the deadlines bound the command from its launch.
    const timeoutMs = timeLeft({ deadlineUtc: store.read().limits?.deadlineUtc, operationDeadlineUtc: dependencies.resourceContext?.operationDeadlineUtc }, check.timeoutMs ?? 120000);
    update({ phase: 'launching' });
    const startedAt = new Date().toISOString();
    try {
      launchAttempted = true;
      const result = await (dependencies.runContained ?? processes.runContained)(check.executable, check.args, {
        cwd: root, env: verificationEnvironment(check.resourceMode ?? 'inherit'), timeoutMs, reclaimAfterMs: LINGERING_GRACE_MS,
        onPrepared: info => update({ runnerPid: info.runnerPid, runnerProcess: (dependencies.information ?? processes.information)(info.runnerPid, null, root) }),
        onStarted: info => update({ phase: 'contained', status: 'running', pid: info.pid, runnerPid: info.runnerPid, childProcess: (dependencies.information ?? processes.information)(info.pid, null, root) }),
        onFinished: writeTermination,
      });

      update({ phase: 'finalizing' });

      return { ...check, timeoutMs, resourceMode: check.resourceMode ?? 'inherit', startedAt, finishedAt: new Date().toISOString(), exitCode: result.code, error: result.error ?? null, output: (result.stdout ?? '') + (result.stderr ?? ''), lingeringDescendants: result.lingering ?? null };
    } catch (error) {
      if (!termination && error.descendantsReclaimed === true) writeTermination({ descendantsReclaimed: true, code: null });
      throw error;
    }
  };
  try {
    update({ phase: 'preparing' });
    const evidence = await work(run);
    requireCondition(termination?.descendantsReclaimed === true, 'operation-termination-unverified', 'The reserved command did not establish descendant termination');

    return store.update(request.actor, store.read().revision, 'operation-completed', state => {
      const worker = state.workers.find(item => item.id === id);
      const task = request.taskId === CLOSING_TARGET ? state.closing?.docs : state.tasks.find(item => item.id === request.taskId);
      requireCondition(worker && task, 'operation-not-active', 'Execution ownership or task is missing');
      if (request.action === 'check') {
        // Completion order must not replace a newer invocation's result.
        const index = task.checks.findIndex(check => check.attemptId === id);
        requireCondition(index >= 0, 'operation-not-active', 'The reserved check attempt is missing');
        const pinned = task.checks[index];
        requireCondition(task.kind !== 'closing' || sameClosingRecord(task, pinned), 'closing-origin-changed', 'Check belongs to a replaced closing record');
        task.checks[index] = { ...evidence, attemptId: id, ...(task.kind === 'closing' ? { closingOccurrence: pinned.closingOccurrence ?? null } : {}) };
      }
      else task.probeEvidence = [...(task.probeEvidence ?? []), evidence];
      Object.assign(worker, { status: 'complete', phase: 'terminated', terminationEvidence: termination, evidence: 'Command result and terminal worker state committed together' });
    });
  } catch (error) {
    // A refusal before the contained launch leaves no process to account for; only an attempted launch without termination evidence is uncertain.
    const settled = !launchAttempted || termination?.descendantsReclaimed === true;
    store.update(request.actor, store.read().revision, 'operation-failed', state => {
      const worker = state.workers.find(item => item.id === id);
      Object.assign(worker, { status: settled ? 'failed' : 'unverified', terminationEvidence: termination, evidence: error.message });
    });
    throw error;
  }
}

// What a recorded check must satisfy beyond a probe's command, since its result is evidence. An empty argument makes some test runners
// run nothing and succeed. A probe may bring its executable along, so its path cannot be judged before its copy exists.
function requireTestingCommand(root, check) {
  requireCondition(!check.args.includes(''), 'invalid-check', 'A check cannot pass an empty argument, which can make a test runner run nothing and succeed; remove it, or run a command that needs one through a script');
  let missing = false;
  try {
    // A path starts as given, relative to the project root and without an implied extension.
    fs.statSync(path.resolve(root, check.executable));
  } catch (error) {
    missing = ['ENOENT', 'ENOTDIR'].includes(error.code);
  }
  requireCondition(!missing, 'executable-not-found', `No file exists at the check's executable path ${check.executable}`);
}

async function reservedCheck(store, request, dependencies) {
  const check = prepareCommand(store.root, request.check);
  requireTestingCommand(store.root, check);
  const before = snapshot(store.root, check.paths);

  // The reserved run records the resolved command, so a run that never collects a result still says what it ran.
  return reservedOperation(store, { ...request, check }, async run => {
    const result = await run(store.root, check);
    const after = snapshot(store.root, check.paths);
    const inputsUnchanged = sameSnapshotBytes(before, after);

    return { ...result, snapshot: after, inputsUnchanged, passed: !result.error && result.exitCode === 0 && inputsUnchanged };
  }, dependencies);
}

module.exports = { prepareCommand, reservedCheck, reservedOperation };
