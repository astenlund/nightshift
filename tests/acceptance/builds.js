'use strict';

// The two builds the acceptance suite drives: the published 3.3.58 release, extracted from its commit into a cache, and the
// candidate, which is this working tree. Each scenario runs in a child process that loads only one build's modules.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const repository = path.resolve(__dirname, '../..');
const BASELINE_COMMIT = '48ea0e2ac71c698509cb3d520828faa0cc1c5331';
const cache = path.join(repository, '.tmp/acceptance');
const COMPLETE_MARKER = '.acceptance-complete';

function run(executable, args, options = {}) {
  const result = spawnSync(executable, args, { windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
  assert.equal(result.status, 0, `${executable} ${args.join(' ')} failed: ${result.stderr || result.error?.message}`);

  return result.stdout;
}

// Extracts the baseline commit once. A folder without its completion marker is an interrupted extraction and is rebuilt. Parallel
// test files extract into folders of their own and keep whichever rename lands first.
function baselineRoot() {
  const target = path.join(cache, BASELINE_COMMIT);
  if (fs.existsSync(path.join(target, COMPLETE_MARKER))) return target;
  fs.mkdirSync(cache, { recursive: true });
  const staging = path.join(cache, `${BASELINE_COMMIT}.partial-${process.pid}`);
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging);
  const archive = path.join(staging, 'baseline.tar');
  run('git', ['-C', repository, 'archive', '--format=tar', '-o', archive, BASELINE_COMMIT]);
  // GNU tar reads a drive letter as a remote host, so the archive is named relative to the folder it extracts into.
  run('tar', ['-xf', path.basename(archive)], { cwd: staging });
  fs.rmSync(archive);
  fs.writeFileSync(path.join(staging, COMPLETE_MARKER), BASELINE_COMMIT + '\n');
  if (fs.existsSync(target) && !fs.existsSync(path.join(target, COMPLETE_MARKER))) fs.rmSync(target, { recursive: true, force: true });
  try {
    fs.renameSync(staging, target);
  } catch (error) {
    // Another test file finished its extraction first; its copy is identical.
    if (!fs.existsSync(path.join(target, COMPLETE_MARKER))) throw error;
    fs.rmSync(staging, { recursive: true, force: true });
  }

  return target;
}

const builds = {
  baseline: () => ({ name: 'baseline', root: baselineRoot() }),
  candidate: () => ({ name: 'candidate', root: repository }),
};

// A scratch folder for one test, removed when the test ends.
function workFolder(t, label) {
  const parent = path.join(cache, 'work');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, `${label}-`));
  t.after(() => { assert.equal(path.dirname(root), parent); fs.rmSync(root, { recursive: true, force: true }); });

  return root;
}

// Runs one scenario of a scenario module against one build in a child process and returns its transcript. A scenario that throws
// outside an expected refusal is a setup failure, reported with the step it reached so that it cannot pass for a v4 assertion.
function runScenario(build, scenario, work, options = {}) {
  const script = path.join(__dirname, 'harness/child.cjs');
  const folder = path.join(work, build.name);
  fs.mkdirSync(folder, { recursive: true });
  const input = path.join(folder, `${scenario.name}-input.json`);
  fs.writeFileSync(input, JSON.stringify({ build: build.root, buildName: build.name, module: scenario.module, name: scenario.name, work: folder, options }) + '\n');

  return new Promise(resolve => {
    const child = spawn(process.execPath, [script, input], { cwd: folder, windowsHide: true, env: { ...process.env, NODE_OPTIONS: '' } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => {
      let transcript = null;
      try { transcript = JSON.parse(stdout); } catch { /* A child that printed no transcript is reported below with its stderr. */ }
      resolve({ code, transcript, stderr });
    });
  });
}

// Asserts that the scenario's setup and steps ran, so that a later assertion failure is the v4 expectation and not a broken fixture.
function requireTranscript(result) {
  assert.ok(result.transcript, `the scenario printed no transcript (exit ${result.code}): ${result.stderr}`);
  assert.equal(result.transcript.setupFailure ?? null, null, `SETUP FAILED, not a v4 assertion: ${JSON.stringify(result.transcript.setupFailure)}`);

  return result.transcript;
}

// Runs one scenario of a v4 case against the candidate and returns the facts it recorded, once its setup is known to have worked.
async function candidateFacts(t, module, name, options = {}) {
  const work = workFolder(t, name);
  const transcript = requireTranscript(await runScenario(builds.candidate(), { module, name }, work, options));

  return transcript.facts;
}

// The message of a v4 assertion: what the spec expects, and what the candidate did instead.
function expected(statement, actual) {
  return `v4 expectation not met: ${statement}. The candidate gave: ${JSON.stringify(actual)}`;
}

module.exports = { BASELINE_COMMIT, baselineRoot, builds, candidateFacts, expected, repository, requireTranscript, runScenario, workFolder };
