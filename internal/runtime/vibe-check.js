'use strict';

// The pre-launch configuration check of a Vibe candidate. Eligibility, before the dispatch reserves time or registers its reviewer,
// launches the installed Vibe once in the candidate's throwaway isolation with an invalid API key, so no model call can succeed, and
// compares the effective configuration Vibe exports with the launcher's expectation. The check is recorded as an operation worker
// before it launches and runs inside the runtime's Windows job, so a check whose process tree cannot be shown to have ended stays
// unverified and holds the run's close and resume as any unverified worker does.

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { RunError, requireCondition } = require('./store');
const { projectFile } = require('./evidence');
const processes = require('../releases/processes');
const vibe = require('./vibe');
const { VIBE_CHECK_WRITES, overDispatchWrites } = require('./dispatch-writes');

const CODE = vibe.CONFIGURATION_REFUSED;
// Never a real credential: Vibe refuses it before any model call, which is the stop the check requires.
const INVALID_KEY = 'nightshift-pre-launch-check-invalid-key';
const TIMEOUT_MS = 60000;
// How long the check's descendants may outlive Vibe before they are named and ended.
const LINGERING_GRACE_MS = 5000;

// Every refusal names the version gap when eligibility read a version newer than the verified one.
function refusal(version, reason, differing = []) {
  return { code: CODE, reason: `The Vibe pre-launch check refused the candidate: ${reason}${vibe.versionGap(version)}`, ...(differing.length ? { differing } : {}) };
}

// Passes only on positive evidence: the exit and export.json of Vibe's refused-credential stop before any model call, zero usage, the
// version eligibility read and a configuration without a differing key. Every other outcome is a refusal.
function judge(summary, exitCode, version, model, level) {
  const refuse = (reason, differing) => refusal(version, reason, differing);
  if (summary === null || typeof summary !== 'object' || Array.isArray(summary)) return refuse('Vibe wrote no readable export.json');
  if (exitCode !== 1) return refuse(`Vibe exited with code ${exitCode ?? 'none'}, not the refused-credential exit 1`);
  if (summary.outcome !== 'config_error' || summary.error?.code !== 'invalid_api_key') return refuse(`Vibe stopped with outcome ${summary.outcome ?? 'none'} and error code ${summary.error?.code ?? 'none'}, not the refused-credential stop`);
  if (summary.usage?.total_tokens !== 0) return refuse(`Vibe recorded usage ${JSON.stringify(summary.usage ?? null)}, not zero`);
  if (summary.vibe_version !== version) return refuse(`Vibe recorded version ${summary.vibe_version ?? 'none'}; eligibility read ${version}`);
  const { differing, uncompared } = vibe.configurationDifferences(summary.config ?? null, model, level);
  if (differing.length > 0) return refuse(`Vibe's effective configuration differs from the launcher's at ${differing.join(', ')}`, differing);

  return { version, uncompared };
}

// Returns the dependency eligibility calls as vibeCheck. request is the dispatch request, whose actor owns the run; helperProcess is
// the runtime process the dispatch identified, so reconciliation can tell when the check's owner ended. The check belongs to its dispatch:
// its worker names the assessment that the dispatch makes, with continues for a continued one, so status offers that assessment to nobody
// else, and its writes have kinds of their own that another dispatch continues over.
// Its writes use the run's current revision, as a reserved operation's do, so a hook or a background dispatch that writes the run
// while Vibe starts cannot leave the check's record unsettled; check.ran tells the dispatch that its registration must read the
// revision again.
function recordedCheck(store, request, helperProcess, dependencies = {}, continues = null) {
  const write = (kind, change) => {
    check.ran = true;
    overDispatchWrites(() => store.update(request.actor, store.read().revision, kind, change));
  };
  const check = async ({ candidate, file, version, level, isolation }) => {
    const id = randomUUID();
    const relative = target => path.relative(fs.realpathSync.native(store.root), target).split(path.sep).join('/');
    const isolationPath = relative(isolation.directory);
    const terminationPath = `.nightshift/runs/operations/${id}/termination.json`;
    const work = path.join(isolation.directory, 'work');
    const output = path.join(isolation.directory, 'check');
    const promptFile = path.join(isolation.directory, 'prompt.md');
    try {
      fs.mkdirSync(work);
      fs.writeFileSync(promptFile, 'Eligibility check\n', { flag: 'wx' });
      write(VIBE_CHECK_WRITES.reserved, state => {
        state.workers.push({ id, session: null, role: 'operation', assignment: 'vibe-check', action: 'vibe-check', dispatchRole: request.review.kind === 'skeptic' ? 'skeptic' : 'reviewer', reviewKind: request.review.kind ?? 'code', continues, taskId: request.taskId, operationName: `vibe-check ${candidate.model}`, writes: [], status: 'starting', phase: 'reserved', helperProcess, terminationPath, isolation: isolationPath });
      });
    } catch (error) {
      // Nothing was launched, so the throwaway isolation is removed where the filesystem allows and the original refusal stands.
      try { fs.rmSync(isolation.directory, { recursive: true, force: true }); } catch { /* the refusal below names the original cause */ }
      throw error;
    }
    // The check's progress writes no revision (commitment 9); its reservation and its result do.
    const activeWorker = state => {
      const worker = state.workers.find(item => item.id === id);
      requireCondition(worker && ['starting', 'running', 'unverified'].includes(worker.status), 'operation-not-active', 'The pre-launch check no longer owns its work');

      return worker;
    };
    const update = change => {
      const current = store.read(undefined, { hydrate: false });
      activeWorker(current);
      store.recordProgress(current.id, id, change);
    };
    const finish = (kind, fields) => write(kind, state => {
      Object.assign(activeWorker(state), fields);
    });
    let termination = null;
    const writeTermination = result => {
      termination = { runId: store.read().id, workerId: id, helperProcess, descendantsReclaimed: result.descendantsReclaimed === true, exitCode: result.code ?? null, observedAt: new Date().toISOString() };
      const target = projectFile(store.root, terminationPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(termination) + '\n', { flag: 'wx' });
    };
    const args = [...(dependencies.vibeCommandPrefix ?? []), '--workdir', work, '--agent', vibe.AGENT, '--prompt-file', promptFile, '--output', 'json', '--output-dir', output, '--max-turns', '1', '--max-price', '0', '--time-limit', String(TIMEOUT_MS / 1000), ...vibe.TOOLS.flatMap(tool => ['--enabled-tools', tool])];
    const env = { ...vibe.environment(dependencies.vibeEnvironment ?? process.env, isolation), MISTRAL_API_KEY: INVALID_KEY };
    let result = null;
    let failure = null;
    update({ phase: 'launching' });
    try {
      result = await (dependencies.runContained ?? processes.runContained)(file, args, {
        cwd: store.root, env, timeoutMs: TIMEOUT_MS + LINGERING_GRACE_MS, reclaimAfterMs: LINGERING_GRACE_MS,
        onPrepared: info => update({ runnerPid: info.runnerPid }),
        onStarted: info => update({ phase: 'contained', status: 'running', pid: info.pid, runnerPid: info.runnerPid }),
        onFinished: writeTermination,
      });
    } catch (error) {
      failure = error;
    }
    if (termination?.descendantsReclaimed !== true) {
      finish(VIBE_CHECK_WRITES.failed, { status: 'unverified', terminationEvidence: termination, evidence: failure?.message ?? 'The check did not establish that its process tree ended' });
      throw new RunError('termination-unverified', `The Vibe pre-launch check of ${candidate.model} could not establish that its process tree ended; its isolation stays at ${isolationPath}, and no other candidate was started`);
    }
    const outcome = failure ? refusal(version, `the check failed: ${failure.message}`) : judge(vibe.readJsonIfPresent(path.join(output, 'export.json')), result.code, version, candidate.model, level);
    finish(VIBE_CHECK_WRITES.completed, { status: 'complete', phase: 'terminated', terminationEvidence: termination, evidence: outcome.code ? outcome.reason : `Passed on Vibe ${version}` });
    try {
      fs.rmSync(isolation.directory, { recursive: true, force: true });
    } catch {
      // The check ended and its result is recorded; a throwaway the filesystem keeps stays like a retained isolation.
    }

    return outcome;
  };
  check.ran = false;

  return check;
}

module.exports = { CODE, INVALID_KEY, judge, recordedCheck };
