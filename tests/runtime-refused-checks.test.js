'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { replacedFailure } = require('../internal/runtime/check-history');
const { obligationBrief } = require('../internal/runtime/lifecycle');
const { LEAD, fixture } = require('./fixtures/review-run');

// Runs one recorded check of the given name through the runtime.
function checkOf(f, name, args, executable = process.execPath, fields = {}) {
  return f.act({ action: 'check', check: { name, executable, args, paths: ['subject.txt'], ...fields } });
}

// The replaced checks that status lists, and what a dispatched reviewer receives: the saved list, the passing checks and its prompt.
async function notices(f) {
  const status = obligationBrief(f.store.read()).replacedChecks;
  const calls = [];
  const { receiptFile } = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { calls });
  const { checks, replacedChecks } = JSON.parse(fs.readFileSync(path.join(path.dirname(receiptFile), 'request.json'), 'utf8'));
  return {
    status: status?.map(entry => [entry.failedCommand, entry.latestCommand]),
    reviewer: replacedChecks.map(entry => [entry.failed.command, entry.latest.command]),
    outcomes: replacedChecks.map(entry => [entry.failed.exitCode, entry.latest.exitCode]),
    evidence: checks.map(check => check.command),
    prompted: calls[0].prompt.includes('Replaced checks:'),
  };
}

test('an empty argument refuses a check before anything is recorded', async t => {
  // Arrange
  const f = fixture(t);
  const before = f.store.read();

  // Act
  const refusal = await checkOf(f, 'Suite', ['--test', '']).then(() => null, error => error);

  // Assert
  assert.equal(refusal?.code, 'invalid-check');
  assert.match(refusal.message, /cannot pass an empty argument/);
  assert.deepEqual(f.store.read(), before);
});

test('a path to a missing executable refuses a check before anything is recorded, absolute, relative to the project or behind a link', async t => {
  // Arrange
  const f = fixture(t);
  fs.symlinkSync(path.join(f.root, 'removed.exe'), path.join(f.root, 'linked.exe'), 'file');
  const before = f.store.read();

  for (const executable of [path.join(f.root, 'absent', 'tool.exe'), 'tools/absent.exe', 'subject.txt/tool.exe', './linked.exe']) {
    // Act
    const refusal = await checkOf(f, 'Suite', ['--test'], executable).then(() => null, error => error);

    // Assert
    assert.equal(refusal?.code, 'executable-not-found', executable);
    assert.equal(refusal.message, `No file exists at the check's executable path ${executable}`);
    assert.deepEqual(f.store.read(), before);
  }
});

test('status and reviewers see both commands while a failed check is replaced by another command, until the failed command passes', async t => {
  // Arrange: the script passes only once the marker file exists.
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'suite.js'), "process.exit(require('node:fs').existsSync('.nightshift/runs/marker') ? 0 : 1);\n");

  // Act
  await checkOf(f, 'Suite', ['suite.js']);
  const failing = await notices(f);
  await checkOf(f, 'Suite', ['--version']);
  const passing = await notices(f);
  const stale = obligationBrief(f.store.read()).staleChecks;
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'edited after the check\r\n');
  const outdated = await notices(f);
  await checkOf(f, 'Suite', ['absent.js']);
  const failed = await notices(f);
  fs.writeFileSync(path.join(f.root, '.nightshift/runs/marker'), '');
  await checkOf(f, 'Suite', ['suite.js']);
  const answered = await notices(f);

  // Assert
  const [original, other, absent] = ['suite.js', '--version', 'absent.js'].map(argument => [process.execPath, argument]);
  const none = { status: undefined, reviewer: [], outcomes: [], prompted: false };
  const replacement = { status: [[original, other]], reviewer: [[original, other]], outcomes: [[1, 0]], prompted: true };
  assert.deepEqual(failing, { ...none, evidence: [] });
  assert.deepEqual(passing, { ...replacement, evidence: [other] });
  assert.deepEqual(stale, []);
  assert.deepEqual(outdated, { ...replacement, evidence: [] });
  assert.deepEqual(failed, { status: [[original, absent]], reviewer: [[original, absent]], outcomes: [[1, 1]], prompted: true, evidence: [] });
  assert.deepEqual(answered, { ...none, evidence: [original] });
});

test('a check that exceeded its time limit is shown both as the replacement of a failed check and as the check that was replaced', async t => {
  // Arrange
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'hang.js'), 'setInterval(() => {}, 1000);\n');
  const exceed = name => checkOf(f, name, ['hang.js'], process.execPath, { timeoutMs: 1500 }).then(() => null, error => error.code);

  // Act
  await checkOf(f, 'Replacing', ['absent.js']);
  const codes = [await exceed('Replacing'), await exceed('Replaced')];
  await checkOf(f, 'Replaced', ['--version']);
  const shown = await notices(f);

  // Assert
  const [absent, hang, version] = ['absent.js', 'hang.js', '--version'].map(argument => [process.execPath, argument]);
  const commands = [[absent, hang], [hang, version]];
  assert.deepEqual(codes, ['operation-timeout', 'operation-timeout']);
  assert.deepEqual(shown, { status: commands, reviewer: commands, outcomes: [[1, null], [null, 0]], evidence: [version], prompted: true });
});

test('the command that failed first is the one to answer for, whatever other commands ran after it', () => {
  // Arrange
  const run = (command, exitCode, extra = {}) => ({ name: 'Suite', executable: 'node', args: [command], exitCode, error: null, passed: exitCode === 0, ...extra });
  const named = history => {
    const result = replacedFailure(history, 'Suite');
    return result && [result.failed.args[0], result.latest.args[0]];
  };

  // Act and assert
  assert.deepEqual(named([run('a', 1), run('b', 0)]), ['a', 'b']);
  assert.deepEqual(named([run('a', 1), run('b', 1), run('c', 0)]), ['a', 'c']);
  assert.equal(named([run('a', 1), run('b', 1), run('a', 0)]), null);
  assert.equal(named([run('a', 1), run('b', 0), run('a', 1)]), null);
  assert.equal(named([run('a', 0), run('b', 0)]), null);
  assert.equal(named([run('a', 1), { ...run('b', 0), name: 'Other' }]), null);
  // A run whose inputs changed while it passed answers for nothing, and a run of an earlier release without a result records no command.
  assert.deepEqual(named([run('a', 1), run('a', 0, { passed: false }), run('b', 0)]), ['a', 'b']);
  assert.equal(named([run('a', 1), { name: 'Suite', passed: false, pending: true }]), null);
});
