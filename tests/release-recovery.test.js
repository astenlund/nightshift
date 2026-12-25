'use strict';

const { fixtureContinuation } = require('./fixtures/continuation');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { spawn } = require('node:child_process');
const { activate, fixture, packageCopy, refreshPackage, removeCase, repository, simulatedService } = require('./release-fixtures');
const { ReleaseService, readRun } = require('../internal/releases/service');
const { HOOK_LOCK_WAIT_MS, LOCK_WAIT_MS, Registry } = require('../internal/releases/registry');
const { processAlive } = require('../internal/releases/io');
const { ownership } = require('../internal/releases/bootstrap');
const { RUN_STORE_WAIT_MS, storeFile } = require('../internal/runtime/store');
const reminders = require('../internal/runtime/reminders');
const { completeReflection } = require('./fixtures/completion');

const HANDOVER = { action: 'handover', mechanism: fixtureContinuation(), objective: 'fixture', authority: 'test', tasks: [{ id: 'work', title: 'Work', agreement: { source: 'test', outcome: 'fixture' } }] };

function holdFirstOperation(service, observeLater = async () => {}) {
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let calls = 0;
  service.dependencies.runContained = async (executable, args, options) => {
    options.onPrepared?.({ runnerPid: process.pid });
    options.onStarted?.({ pid: process.pid, runnerPid: process.pid, contained: true });
    if (++calls === 1) { entered(); await held; }
    else await observeLater();
    const exit = { code: 0, stdout: '{}', stderr: '', descendantsReclaimed: true };
    options.onFinished?.(exit);
    return exit;
  };
  return { started, release };
}

// The delivery store of a project, which must exist before a test holds its lock, so that the hold cannot pass on a file nothing reads.
function deliveryStore(project) {
  const file = storeFile(project, 'delivery');
  assert.equal(fs.existsSync(file), true, 'the project has a v4 delivery store');

  return file;
}

for (const host of ['codex', 'claude']) test('the bundled notice warns the owner of a running run only when the host setup is missing, for ' + host, async t => {
  const value = fixture(t);
  const { service, state } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host, profile: value.profile });
  await activate(service, setup.registration, value.project, 'owner');
  const created = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: HANDOVER });
  assert.equal(created.code, 0, created.stderr);
  assert.equal(readRun(value.project).status, 'running');
  const { handleNotice } = require('../internal/releases/notice');
  const dependencies = { profile: value.profile };
  const input = { cwd: value.project, session_id: 'owner', hook_event_name: 'SessionStart' };
  assert.deepEqual(await handleNotice(input, host, dependencies), {});
  // Untrusted hooks are not a missing setup: status reports the hook evidence instead.
  state.trusted = false;
  assert.deepEqual(await handleNotice(input, host, dependencies), {});
  fs.unlinkSync(setup.locator);
  assert.match((await handleNotice(input, host, dependencies)).systemMessage, /host setup is missing for this profile/);
  assert.deepEqual(await handleNotice({ ...input, session_id: 'unrelated' }, host, dependencies), {});
});

test('an operation whose processes were not reclaimed keeps its lease until they end', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await activate(service, setup.registration, value.project, 'owner');
  const execute = service.dependencies.runContained;
  service.dependencies.runContained = (executable, args, options) => execute(executable, args, { ...options, onFinished: info => options.onFinished({ ...info, descendantsReclaimed: false }) });
  const created = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: HANDOVER });
  service.dependencies.runContained = execute;
  assert.equal(created.code, 0, created.stderr);
  const [lingering] = (await service.status()).operations;
  assert.equal(lingering.runtimeAction, 'handover');
  assert.equal(fs.existsSync(path.join(value.project, '.tmp/nightshift', lingering.key)), true, 'the unreclaimed operation keeps its files');
  const advance = () => service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'advance', revision: readRun(value.project).revision } });
  await assert.rejects(advance(), error => error.code === 'resource-operation-busy');

  const deadPid = 2147483647;
  assert.equal(processAlive(deadPid), false);
  const registry = new Registry(value.store);
  try {
    registry.transaction(current => {
      const operation = current.get('operation', lingering.key);
      current.put('operation', lingering.key, { ...operation, pid: deadPid, runnerPid: deadPid, childPid: deadPid });
    });
  } finally { registry.close(); }
  await advance();
  assert.deepEqual((await service.status()).operations, [], 'the next operation reconciles the ended lease and its own');
  assert.equal(fs.existsSync(path.join(value.project, '.tmp/nightshift', lingering.key)), false);
});

test('development verification is explicit and genuine bound helpers still inherit context', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await activate(service, setup.registration, value.project, 'owner');
  const created = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: HANDOVER });
  assert.equal(created.code, 0, created.stderr);
  fs.writeFileSync(path.join(value.project, 'subject.txt'), 'Stable check input\n');
  const resultFile = path.join(value.root, 'development-result.json');
  const child = path.join(repository, 'tests/fixtures/releases/development-check.cjs');
  const checked = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'check', taskId: 'work', revision: readRun(value.project).revision, check: { name: 'Development fixture', executable: process.execPath, args: [child, repository, path.join(value.root, 'development-project'), resultFile], paths: ['subject.txt'], resourceMode: 'development' } } });
  assert.equal(checked.code, 0, checked.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(resultFile, 'utf8')), { inheritedBinding: false, executionMode: 'development', failure: null });
  assert.equal(readRun(value.project).tasks[0].checks.at(-1).passed, true);
  const bound = await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' });
  const boundReadyCheck = async (name, args) => {
    const result = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'check', taskId: 'work', revision: readRun(value.project).revision, check: { name, executable: process.execPath, args: [path.join(bound.bundle.root, 'skills/ready/ready.js'), ...args], paths: ['subject.txt'] } } });
    assert.equal(result.code, 0, result.stderr);

    return readRun(value.project).tasks[0].checks.at(-1);
  };
  const recorded = await boundReadyCheck('Bound ready helper', [value.project]);
  assert.equal(recorded.resourceMode, 'inherit');
  assert.equal(recorded.passed, true, recorded.output);
  for (const args of [['--check', value.project], [value.project, '--check']]) {
    const clean = await boundReadyCheck('Bound ready check', args);
    assert.equal(clean.passed, true, clean.output);
  }
  fs.appendFileSync(path.join(value.project, '.nightshift/BUGS.md'), '\r\n## Current\r\n\r\n### Crash\r\n\r\nA crash without a Requires line.\r\n');
  const unchecked = await boundReadyCheck('Bound ready helper', [value.project]);
  assert.equal(unchecked.passed, true, 'without --check a structural error still exits 0');
  for (const args of [['--check', value.project], [value.project, '--check']]) {
    const failed = await boundReadyCheck('Bound ready check', args);
    assert.equal(failed.passed, false, failed.output);
    assert.equal(failed.exitCode, 1);
  }
});

test('private probes isolate controller bindings and preserve the parent environment', t => {
  const value = fixture(t);
  fs.writeFileSync(path.join(value.project, 'subject.txt'), 'Probe input\n');
  const { runProbe } = require('../internal/runtime/probes');
  const { snapshot } = require('../internal/runtime/evidence');
  const { randomUUID } = require('node:crypto');
  const { CONTEXT_ENV, MODE_ENV, WORKER_ENV } = require('../internal/releases/entry');
  const keys = [CONTEXT_ENV, MODE_ENV, WORKER_ENV];
  const saved = new Map(keys.map(key => [key, process.env[key]]));
  process.env[CONTEXT_ENV] = 'controller-capability';
  process.env[MODE_ENV] = 'bound';
  process.env[WORKER_ENV] = 'worker-reference';
  try {
    const receipt = { requestId: randomUUID(), runId: 'fixture', taskId: 'work', snapshot: snapshot(value.project, ['subject.txt']) };
    const reference = runProbe(value.project, receipt, { id: 'environment', purpose: 'Observe private verification environment', executable: process.execPath, args: ['probe.cjs'], files: [{ path: 'probe.cjs', content: "console.log(JSON.stringify({ context: process.env.NIGHTSHIFT_RESOURCE_CONTEXT ?? null, mode: process.env.NIGHTSHIFT_EXECUTION_MODE ?? null, worker: process.env.NIGHTSHIFT_WORKER_BINDING ?? null }));" }] });
    const result = JSON.parse(fs.readFileSync(path.join(value.project, reference.path), 'utf8'));
    assert.equal(result.resourceMode, 'development');
    assert.equal(result.exitCode, 0, result.output);
    assert.deepEqual(JSON.parse(result.output), { context: null, mode: 'development', worker: null });
    assert.equal(process.env[CONTEXT_ENV], 'controller-capability');
    assert.equal(process.env[MODE_ENV], 'bound');
  } finally {
    for (const key of keys) {
      if (saved.get(key) === undefined) delete process.env[key];
      else process.env[key] = saved.get(key);
    }
  }
});

test('configuration written before registration commit can be reconciled on setup retry', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  service.overrides.applyHooks = async (plan, profile, remove, record) => {
    record({ type: 'codex', marker: 'written-before-commit' });
    throw new Error('after configuration write');
  };
  await assert.rejects(service.setup({ host: 'codex', profile: value.profile }), /after configuration write/);
  const pending = (await service.status()).registrations[0];
  assert.equal(pending.state, 'preparing');
  assert.equal(pending.pending.journal.marker, 'written-before-commit');
  await assert.rejects(service.resolve(pending.key, { session: 'owner', project: value.project }), /Complete host setup/);
  let recovered = false;
  service.overrides.reconcileCodexJournal = async registration => { assert.equal(registration.pending.journal.marker, 'written-before-commit'); recovered = true; return 'written'; };
  service.overrides.applyHooks = async () => {};
  const result = await service.setup({ host: 'codex', profile: value.profile });
  assert.equal(recovered, true);
  assert.equal((await service.status()).registrations[0].state, 'registered');
  assert.equal(JSON.parse(fs.readFileSync(result.locator, 'utf8')).state, 'registered');
});

test('a failed locator publication preserves registration and is repaired by setup retry', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const publish = service.publishLocator;
  service.publishLocator = () => { throw new Error('locator unavailable'); };
  await assert.rejects(service.setup({ host: 'codex', profile: value.profile }), /locator unavailable/);
  assert.equal((await service.status()).registrations[0].state, 'registered');
  assert.equal(fs.existsSync(path.join(value.profile, 'nightshift-resources.json')), false);
  service.publishLocator = publish;
  const result = await service.setup({ host: 'codex', profile: value.profile });
  assert.equal(JSON.parse(fs.readFileSync(result.locator, 'utf8')).registration, result.registration);
});

for (const retry of ['remove', 'setup']) test('an interrupted removal is completed when recovered through ' + retry, async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await activate(service, setup.registration, value.project, 'owner');
  const apply = service.dependencies.applyHooks;
  service.dependencies.applyHooks = async (plan, profile, remove, record) => {
    assert.equal(remove, true);
    record({ type: 'codex', marker: 'removed-before-commit' });
    throw new Error('after hook removal');
  };
  await assert.rejects(service.remove(setup.registration), /after hook removal/);
  service.dependencies.applyHooks = apply;
  let reconciled = 0;
  service.overrides.reconcileCodexJournal = async registration => { assert.equal(registration.pending.remove, true); reconciled++; return 'written'; };
  if (retry === 'remove') {
    await service.remove(setup.registration);
    assert.equal(service.registration(setup.registration).state, 'removed');
    await assert.rejects(service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' }), error => error.code === 'nightshift-disabled');
  } else {
    await service.setup({ host: 'codex', profile: value.profile });
    assert.equal(service.registration(setup.registration).state, 'registered');
    assert.equal(service.registration(setup.registration).pending, null);
    await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' });
  }
  assert.equal(reconciled, 1, 'the retry first finishes the interrupted removal from its journal');
});

test('removing an absent profile marks the registration removed and its hooks inert', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await activate(service, setup.registration, value.project, 'owner');
  assert.equal(path.dirname(fs.realpathSync.native(value.profile)), value.root);
  fs.rmSync(value.profile, { recursive: true });
  const result = await service.remove(setup.registration);
  assert.equal(result.profileAbsent, true);
  assert.equal(service.registration(setup.registration).state, 'removed');
  await assert.rejects(service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' }), error => error.code === 'nightshift-disabled');
  assert.deepEqual(await service.hook(setup.registration, { cwd: value.project, session_id: 'owner', hook_event_name: 'Stop' }), {});
});

test('new-session creation selects the installed release after a completed run', async t => {
  const value = fixture(t);
  const { service, state } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await activate(service, setup.registration, value.project, 'previous');
  const original = await service.resolve(setup.registration, { session: 'previous', project: value.project, entry: 'ready' });
  service.dependencies.readRun = () => ({ id: 'completed-run', controller: { session: 'previous' }, status: 'complete', workers: [], resources: { identity: original.binding.identity } });
  state.source = packageCopy(value.root, '4.0.1');
  state.version = '4.0.1';
  await activate(service, setup.registration, value.project, 'next');
  const next = await service.resolve(setup.registration, { session: 'next', project: value.project, entry: 'ready' });
  assert.notEqual(next.binding.identity, original.binding.identity);
  const created = await service.resolve(setup.registration, { session: 'next', project: value.project, entry: 'runtime', request: { action: 'handover', tasks: [], mechanism: fixtureContinuation() } });
  assert.equal(created.binding.identity, next.binding.identity);
  assert.equal(created.boundBy, null);
});

test('bound runtime observations remain admitted while a dispatch holds its lease', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await activate(service, setup.registration, value.project, 'owner');
  await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' });
  const held = holdFirstOperation(service);
  const dispatch = service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'dispatch' } });
  await held.started;
  try {
    for (const action of ['status', 'inspect', 'history', 'wait']) {
      const result = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action } });
      assert.equal(result.code, 0);
    }
    await assert.rejects(service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'advance' } }), error => error.code === 'resource-operation-busy');
  } finally { held.release(); await dispatch; }
});

test('a review dispatch waits while another operation of the same run writes to the project', async t => {
  // Arrange
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await activate(service, setup.registration, value.project, 'owner');
  const { binding } = await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' });
  const resources = { schema: 1, identity: binding.identity, store: fs.realpathSync.native(value.store), registration: setup.registration, session: 'owner' };
  service.dependencies.readRun = () => ({ id: 'reviewed-run', kind: 'delivery', controller: { host: 'codex', session: 'owner' }, status: 'running', workers: [], resourceMode: 'bound', resources });
  const held = holdFirstOperation(service);
  const act = action => service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action } });
  const first = act('advance');
  await held.started;

  // Act
  const refused = await act('dispatch').then(() => null, error => error);
  held.release();
  await first;
  const admitted = await act('dispatch');

  // Assert
  assert.equal(refused?.code, 'resource-operation-busy');
  assert.equal(admitted.code, 0);
});

test('a review dispatch is admitted beside a running one of the same run and session, and nothing else is', async t => {
  // Arrange
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await activate(service, setup.registration, value.project, 'owner');
  const { binding } = await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' });
  const resources = { schema: 1, identity: binding.identity, store: fs.realpathSync.native(value.store), registration: setup.registration, session: 'owner' };
  let run = { id: 'reviewed-run', kind: 'delivery', controller: { host: 'codex', session: 'owner' }, status: 'running', workers: [], resourceMode: 'bound', resources };
  service.dependencies.readRun = () => run;
  const held = holdFirstOperation(service);
  const act = action => service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action } });
  const first = act('dispatch');
  await held.started;
  try {
    // Act
    const second = await act('dispatch');

    // Assert: the second dispatch ran while the first still held its lease; engineering and another run's dispatch wait.
    assert.equal(second.code, 0);
    await assert.rejects(act('advance'), { code: 'resource-operation-busy' });
    await assert.rejects(act('repair'), { code: 'resource-operation-busy' });
    run = { ...run, id: 'other-run' };
    await assert.rejects(act('dispatch'), { code: 'resource-operation-busy' });
  } finally { held.release(); await first; }
});

test('a run whose retained release registers one dispatch at a time gets no overlapping dispatch from a newer launcher', async t => {
  // Arrange: the retained release has the action list of 4.0.1, which names no overlapping action.
  const value = fixture(t);
  const source = packageCopy(value.root, '4.0.1');
  const actions = path.join(source, 'internal/runtime/actions.js');
  const text = fs.readFileSync(actions, 'utf8');
  const older = text.replace('isRuntimeAction, mayOverlap, unknownActionMessage', 'isRuntimeAction, unknownActionMessage');
  assert.notEqual(older, text);
  fs.writeFileSync(actions, older);
  refreshPackage(source);
  const { service } = simulatedService(value, source, '4.0.1');
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await activate(service, setup.registration, value.project, 'owner');
  const { binding } = await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' });
  const resources = { schema: 1, identity: binding.identity, store: fs.realpathSync.native(value.store), registration: setup.registration, session: 'owner' };
  service.dependencies.readRun = () => ({ id: 'reviewed-run', kind: 'delivery', controller: { host: 'codex', session: 'owner' }, status: 'running', workers: [], resourceMode: 'bound', resources });
  const held = holdFirstOperation(service);
  const dispatch = () => service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'dispatch' } });
  const first = dispatch();
  await held.started;

  // Act
  const refused = await dispatch().then(() => null, error => error);
  held.release();
  await first;
  const admitted = await dispatch();

  // Assert
  assert.equal(refused?.code, 'resource-operation-busy');
  assert.equal(admitted.code, 0);
});

const lockHolder = path.join(__dirname, 'fixtures/releases/hold-sqlite-lock.cjs');

// The time the lock holder stamped as its hold's start, so a hold is measured from the holder's clock rather than from when a
// possibly late observer noticed it; null until the stamped line is complete.
function heldAt(output) {
  const stamp = /held (\d+)\n/.exec(output);
  return stamp ? Number(stamp[1]) : null;
}

// Holds a fixture database's write lock from another process, immediate or exclusive. Resolves once the lock is held, with the
// holder's exit as a separate promise, so awaiting the hold does not wait for its release.
async function holdDatabase(file, milliseconds, mode = 'immediate') {
  const child = spawn(process.execPath, [lockHolder, file, String(milliseconds), mode], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise(resolve => child.on('close', code => resolve(code)));
  let output = '';
  const started = await new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { output += chunk; if (heldAt(output) !== null) resolve(heldAt(output)); });
    child.on('close', code => reject(new Error(`lock holder exited ${code} before holding the lock`)));
  });
  return { heldAt: started, exited, child };
}

test('the fixture cleanup waits for a database that another process holds briefly', async t => {
  // Arrange
  const value = fixture(t);
  const held = await holdDatabase(path.join(value.project, 'held.sqlite'), 1000);

  // Act
  removeCase(value.root);

  // Assert
  assert.equal(fs.existsSync(value.root), false);
  assert.equal(await held.exited, 0);
});

const sqlTrace = path.join(__dirname, 'fixtures/releases/trace-sqlite.cjs');

// Runs one native hook through the real retained bootstrap in its own process, as the host does, tracing the statements it runs
// through node:sqlite into the given file.
function hookThroughBootstrap(value, setup, input, trace) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--require', sqlTrace, setup.bootstrap, setup.registration, '--hook'], { cwd: value.project, windowsHide: true, env: { ...process.env, NIGHTSHIFT_FIXTURE_OWNER_PID: String(process.pid), NIGHTSHIFT_FIXTURE_SQL_TRACE: trace } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ code, output: stdout.trim() ? JSON.parse(stdout) : null, stderr }));
    child.stdin.end(JSON.stringify({ cwd: value.project, ...input }));
  });
}

function readTrace(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}

// The bootstrap's own registry transaction as traced: the busy timeout it set first, and how its BEGIN IMMEDIATE started and
// ended. The release service's own transactions spell the statement without the semicolon, so they are not counted.
function bootstrapTransaction(file) {
  const entries = readTrace(file);
  return { busyTimeout: entries[0]?.sql, begin: entries.filter(entry => entry.sql === 'BEGIN IMMEDIATE;').map(entry => entry.event) };
}

async function untilTraced(file, sql) {
  for (const deadline = Date.now() + 30000; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 10))) {
    if (readTrace(file).some(entry => entry.sql === sql)) return;
  }
  throw new Error(`the traced process never ran ${sql}`);
}

// Runs one runtime request through the real retained bootstrap in its own process.
function throughBootstrap(value, setup, name, request) {
  const file = path.join(value.root, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify({ action: 'run', entry: 'runtime', session: 'owner', project: value.project, request }));
  return new Promise(resolve => {
    const child = spawn(process.execPath, [setup.bootstrap, setup.registration, file], { cwd: value.project, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ name, code, stdout, stderr }));
  });
}

test('read-only runtime calls wait out a registry write lock held past the earlier five-second bound', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await activate(service, setup.registration, value.project, 'owner');
  await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' });
  const run = request => service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request });
  const created = await run(HANDOVER);
  assert.equal(created.code, 0, created.stderr);
  const registered = await run({ action: 'worker', revision: JSON.parse(created.stdout).revision, worker: { id: 'observed', session: 'observed-session', assignment: 'Observe', role: 'reviewer', writes: [] } });
  assert.equal(registered.code, 0, registered.stderr);

  const registry = path.join(value.store, 'registry.sqlite');
  const observations = () => Promise.all([
    throughBootstrap(value, setup, 'status', { action: 'status' }),
    throughBootstrap(value, setup, 'inspect', { action: 'inspect' }),
    throughBootstrap(value, setup, 'wait', { action: 'wait', workerId: 'observed', timeoutMs: 1000 }),
  ]);
  // A reserved lock makes the real bootstrap's own transaction wait; an exclusive one, which every registry commit takes while it
  // writes, also keeps out the bootstrap's first read; and a commit to the project's run store keeps out the launcher's run reads.
  for (const [file, milliseconds, mode] of [[registry, 7000, 'immediate'], [registry, 7000, 'exclusive'], [deliveryStore(value.project), 3000, 'exclusive']]) {
    const held = await holdDatabase(file, milliseconds, mode);
    const calls = await observations();
    assert.equal(await held.exited, 0);
    for (const call of calls) assert.equal(call.code, 0, `${path.basename(file)} ${mode}, ${call.name}: ${call.stderr}`);
    assert.ok(Date.now() - held.heldAt >= milliseconds, `every call outlasted the ${mode} lock on ${path.basename(file)}`);
    assert.equal(JSON.parse(calls[2].stdout).workerId, 'observed');
  }

  // The release service's own registry connections wait in turn.
  const serviceHeld = await holdDatabase(registry, 7000);
  const status = await run({ action: 'status' });
  assert.equal(await serviceHeld.exited, 0);
  assert.equal(status.code, 0, status.stderr);
  assert.ok(Date.now() - serviceHeld.heldAt >= 7000, 'the in-process call outlasted the held lock');
});

// A notice in a session that owns no run does not wait while another process commits to the project's run store. A v4 Stop has no
// record of which sessions own runs, so the release hook reads the store and may wait out the commit; it still does nothing for that
// session.
for (const caller of ['release hook', 'bundled notice']) test(`the ${caller} of an unrelated session ${caller === 'bundled notice' ? 'does not wait for' : 'does nothing during'} a run store commit`, async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await activate(service, setup.registration, value.project, 'owner');
  await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' });
  const created = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: HANDOVER });
  assert.equal(created.code, 0, created.stderr);
  const { handleNotice } = require('../internal/releases/notice');

  const held = await holdDatabase(deliveryStore(value.project), 6000, 'exclusive');
  const started = Date.now();
  const output = caller === 'release hook'
    ? await service.hook(setup.registration, { cwd: value.project, session_id: 'unrelated', hook_event_name: 'Stop' })
    : await handleNotice({ cwd: value.project, session_id: 'unrelated' }, 'codex', { profile: value.profile });
  const elapsed = Date.now() - started;
  assert.equal(await held.exited, 0);

  if (caller === 'bundled notice') assert.ok(elapsed < 3000, `the ${caller} returned after ${elapsed} ms while the run store was locked`);
  assert.deepEqual(output, {});
  assert.equal(readRun(value.project).id, JSON.parse(created.stdout).id, 'the run is readable once the lock is released');
});

test('the hook bootstrap waits out a busy registry for a running run\'s owner, while other hooks do not wait', async t => {
  const value = fixture(t);
  const source = packageCopy(value.root, '4.0.0');
  fs.copyFileSync(path.join(__dirname, 'fixtures/releases/hook-launcher.cjs'), path.join(source, 'internal/releases/launcher.js'));
  refreshPackage(source);
  const { service } = simulatedService(value, source);
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  const registry = path.join(value.store, 'registry.sqlite');
  const trace = name => path.join(value.root, `${name}.trace.jsonl`);
  const hold = async () => {
    const held = await holdDatabase(registry, 60000);
    t.after(() => held.child.kill());
    return held;
  };
  // A hook in a session that owns no running run makes a single attempt at its lease, which fails while the registry is still held, and
  // reads its records past the lock, so it answers as it does once the registry is free.
  const unwaited = async (name, input) => {
    const held = await hold();
    const hook = await hookThroughBootstrap(value, setup, input, trace(name));
    const stillHeld = held.child.exitCode === null;
    held.child.kill();
    await held.exited;
    const free = await hookThroughBootstrap(value, setup, input, trace(`${name}-free`));
    assert.equal(hook.code, 0, hook.stderr);
    assert.deepEqual(hook.output, free.output);
    assert.equal(stillHeld, true, 'the registry was still held when the hook returned');
    assert.deepEqual(bootstrapTransaction(trace(name)), { busyTimeout: 'PRAGMA busy_timeout=0;', begin: ['start', 'failed'] });
  };
  await unwaited('fresh-start', { session_id: 'owner', hook_event_name: 'SessionStart', source: 'startup' });

  // The owner of a running run keeps its Stop protection: the bootstrap waits until the registry is released and the hook blocks
  // the yield. The hold is released once the hook's bootstrap has started its transaction, so the hook finishes only if it waited.
  await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' });
  const created = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: HANDOVER });
  assert.equal(created.code, 0, created.stderr);
  const held = await hold();
  const hook = hookThroughBootstrap(value, setup, { session_id: 'owner', hook_event_name: 'Stop' }, trace('owner-stop'));
  await untilTraced(trace('owner-stop'), 'BEGIN IMMEDIATE;');
  held.child.kill();
  await held.exited;
  const stopped = await hook;
  assert.equal(stopped.code, 0, stopped.stderr);
  assert.deepEqual(bootstrapTransaction(trace('owner-stop')), { busyTimeout: `PRAGMA busy_timeout=${HOOK_LOCK_WAIT_MS};`, begin: ['start', 'done'] });
  assert.equal(stopped.output.decision, 'block');

  await unwaited('bystander', { session_id: 'bystander', hook_event_name: 'Stop' });
});

// Another writer never ends continuation (commitment 10): a commit that keeps readers out of the run store while the owner's Stop reads
// it must not make the bootstrap read the owner as nobody, which would skip the registry wait and end the turn with no output. A hold
// longer than the hook's five-second bound must still be waited out in the Stop's one long wait.
for (const holdMs of [3000, 8000]) test(`the hook bootstrap waits out a run store commit of ${holdMs / 1000} seconds for the owner's Stop, so a busy registry still gets its wait and the turn its reminder`, async t => {
  // Arrange
  const value = fixture(t);
  const source = packageCopy(value.root, '4.0.0');
  fs.copyFileSync(path.join(__dirname, 'fixtures/releases/hook-launcher.cjs'), path.join(source, 'internal/releases/launcher.js'));
  refreshPackage(source);
  const { service } = simulatedService(value, source);
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' });
  const created = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: HANDOVER });
  assert.equal(created.code, 0, created.stderr);
  const trace = path.join(value.root, 'owner-stop.trace.jsonl');
  const runStoreHeld = await holdDatabase(deliveryStore(value.project), holdMs, 'exclusive');
  const registryHeld = await holdDatabase(path.join(value.store, 'registry.sqlite'), 60000);
  t.after(() => { runStoreHeld.child.kill(); registryHeld.child.kill(); });

  // Act: the registry is released once the bootstrap has started its transaction, so the hook can finish only if that transaction waited.
  const hook = hookThroughBootstrap(value, setup, { session_id: 'owner', hook_event_name: 'Stop' }, trace);
  await untilTraced(trace, 'BEGIN IMMEDIATE;');
  registryHeld.child.kill();
  await registryHeld.exited;
  const stopped = await hook;
  assert.equal(await runStoreHeld.exited, 0);

  // Assert
  assert.equal(stopped.code, 0, stopped.stderr);
  assert.deepEqual(bootstrapTransaction(trace), { busyTimeout: `PRAGMA busy_timeout=${HOOK_LOCK_WAIT_MS};`, begin: ['start', 'done'] });
  assert.equal(stopped.output.decision, 'block');
});

// The release service's preliminary read chooses the release that serves the owner's hook and whether a failure names the run, so a
// Stop waits out a run store commit there too, while the other hooks keep the single attempt.
test('the release hook gives a Stop\'s ownership read the run store wait and other hooks none', async t => {
  // Arrange
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  const waits = {};
  let event;
  service.dependencies.readRun = (project, id, waitMs) => { waits[event] = waitMs; return null; };

  // Act
  for (event of ['SessionStart', 'PreCompact', 'Stop']) await service.hook(setup.registration, { cwd: value.project, session_id: 'owner', hook_event_name: event });

  // Assert
  assert.deepEqual(waits, { SessionStart: 0, PreCompact: 0, Stop: RUN_STORE_WAIT_MS });
});

// A run store that stays busy through the release service's read leaves unknown whether the session owns a running run, so a later
// failure must not end that turn silently (commitment 10), while a session known to own nothing still gets no output.
test('the release hook reports a failure to a Stop whose ownership read failed and stays quiet for a known non-owner', async t => {
  // Arrange
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  const base = service.registry(registry => registry.get('bundle', registry.get('registration', setup.registration).baseBundle));
  fs.appendFileSync(path.join(base.root, 'internal/runtime/hook.js'), '\n');
  const stop = { cwd: value.project, session_id: 'owner', hook_event_name: 'Stop' };

  // Act
  service.dependencies.readRun = () => { throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' }); };
  const unknown = await service.hook(setup.registration, stop);
  service.dependencies.readRun = () => null;
  const nobody = await service.hook(setup.registration, stop);

  // Assert
  assert.match(unknown.systemMessage, /could not read this project's run store or its registration: .*If this session owns a running run, its work remains incomplete/);
  assert.deepEqual(nobody, {});
});

// Another writer never ends continuation (commitment 10): when contention keeps the release hook from its saved state after it checked
// enablement, a Stop of a session that the bootstrap found to own the running run continues the turn. A registration read that failed
// leaves enablement unchecked, so the owner then gets a message rather than a block, which could continue a disabled plugin
// (commitment 13). An owner that stays unknown gets a message as well, and a known non-owner nothing.
test('the release hook continues a known owner\'s Stop that contention kept from its saved state only once enablement is checked', async t => {
  // Arrange
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  const stop = { cwd: value.project, session_id: 'owner', hook_event_name: 'Stop' };
  const locked = () => { throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }); };
  const registration = service.registration.bind(service);
  const hookWith = async (ownsRun, failing) => {
    service.context = { ...service.context, ownsRun };
    service.registration = failing === 'registration' ? locked : registration;
    service.dependencies.readRun = failing === 'run store' ? locked : () => null;
    return service.hook(setup.registration, stop);
  };
  const base = service.registry(registry => registry.get('bundle', registry.get('registration', setup.registration).baseBundle));

  // Act
  const byRegistration = { owner: await hookWith(true, 'registration'), unknown: await hookWith(null, 'registration'), nobody: await hookWith(false, 'registration') };
  fs.appendFileSync(path.join(base.root, 'internal/runtime/hook.js'), '\n');
  const byRunStore = await hookWith(true, 'run store');

  // Assert
  assert.equal(byRunStore.decision, 'block', JSON.stringify(byRunStore));
  assert.match(byRunStore.reason, /another Nightshift process held it: database is locked\. This session owns the project's running run/);
  assert.ok(byRunStore.reason.includes(setup.bootstrap), 'the reason names the retained launcher');
  assert.equal(byRegistration.owner.decision, undefined, JSON.stringify(byRegistration.owner));
  assert.match(byRegistration.owner.systemMessage, /Saved work remains incomplete/);
  assert.equal(byRegistration.unknown.decision, undefined);
  assert.match(byRegistration.unknown.systemMessage, /If this session owns a running run, its work remains incomplete/);
  assert.deepEqual(byRegistration.nobody, {});
});

// A package copy whose launcher routes a native hook into its real release service as tests/fixtures/releases/hook-launcher.cjs does,
// with the plugin enabled or, when `enabled` is false, disabled, so that the service's enablement check refuses the hook.
function hookLauncherCopy(value, enabled = true) {
  const source = packageCopy(value.root, '4.0.0');
  const launcher = fs.readFileSync(path.join(__dirname, 'fixtures/releases/hook-launcher.cjs'), 'utf8');
  const enablement = 'discover: async () => ({}),';
  assert.ok(launcher.includes(enablement), 'the hook launcher fixture stubs discovery, which the enablement check uses');
  fs.writeFileSync(path.join(source, 'internal/releases/launcher.js'), enabled ? launcher : launcher.replace(enablement, 'discover: async () => { throw Object.assign(new Error(\'Nightshift is disabled\'), { code: \'installation-unavailable\' }); },'));
  refreshPackage(source);

  return source;
}

// Runs a Stop of the running run's owner through the real bootstrap while another process holds the registry's write lock past the
// hook's wait, and returns the hook's output with the bootstrap's traced registry transaction.
async function ownerStopWithRegistryHeld(t, enabled) {
  const value = fixture(t);
  const { service } = simulatedService(value, hookLauncherCopy(value, enabled));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' });
  const created = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: HANDOVER });
  assert.equal(created.code, 0, created.stderr);
  const trace = path.join(value.root, 'owner-stop.trace.jsonl');
  const held = await holdDatabase(path.join(value.store, 'registry.sqlite'), 60000);
  t.after(() => held.child.kill());
  const stopped = await hookThroughBootstrap(value, setup, { session_id: 'owner', hook_event_name: 'Stop' }, trace);
  const stillHeld = held.child.exitCode === null;
  held.child.kill();
  await held.exited;
  assert.equal(stopped.code, 0, stopped.stderr);
  assert.equal(stillHeld, true, 'the registry was still held when the hook returned');

  return { output: stopped.output, transaction: bootstrapTransaction(trace) };
}

// The bootstrap's own registry transaction is the other place contention can end an owner's turn: a hook reads its records past another
// process's write lock and goes on without its lease, so a registry held past the hook's five-second bound still lets the release
// service check enablement and give the owner's Stop its ordinary reminder.
test('the hook bootstrap reads a registry that another process holds past its wait, so the owner\'s Stop gets its reminder', async t => {
  // Arrange and Act
  const stopped = await ownerStopWithRegistryHeld(t, true);

  // Assert
  assert.deepEqual(stopped.transaction, { busyTimeout: `PRAGMA busy_timeout=${HOOK_LOCK_WAIT_MS};`, begin: ['start', 'failed'] });
  assert.equal(stopped.output.decision, 'block', JSON.stringify(stopped.output));
  assert.match(stopped.output.reason, /^Nightshift continuation\./);
});

// A disabled plugin's registered hooks do nothing (commitment 13), also when another process holds the registry past the hook's wait:
// the bootstrap never continues a turn itself, and the release service it still reaches finds the plugin disabled.
test('the hook bootstrap leaves a disabled plugin\'s Stop inert while the registry stays held past its wait', async t => {
  // Arrange and Act
  const stopped = await ownerStopWithRegistryHeld(t, false);

  // Assert
  assert.deepEqual(stopped.transaction, { busyTimeout: `PRAGMA busy_timeout=${HOOK_LOCK_WAIT_MS};`, begin: ['start', 'failed'] });
  assert.deepEqual(stopped.output, {});
});

// A contended Stop is a reminder (commitment 8): it counts against the run's current progress token as an ordinary reminder does, and
// once three reminders are spent it ends the turn as an ordinary Stop would. The token comes from the store when contention leaves the
// store readable, and otherwise from the bootstrap's ownership read before it routed the hook.
test('the release hook counts a contended Stop as a reminder and ends the turn once the reminders are spent', async t => {
  // Arrange
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' });
  const created = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: HANDOVER });
  assert.equal(created.code, 0, created.stderr);
  const stop = { cwd: value.project, session_id: 'owner', hook_event_name: 'Stop' };
  const owner = ownership(stop, setup.registration, service.store);
  assert.equal(owner.owned, true);
  assert.equal(owner.run?.id, JSON.parse(created.stdout).id);
  // The run store stays held from another process through the contended Stops, so neither the service nor the runtime can read it.
  const contended = async () => {
    const held = await holdDatabase(deliveryStore(value.project), 60000, 'exclusive');
    try {
      service.context = { ...service.context, ownsRun: true, ownedRun: owner.run };
      return await service.hook(setup.registration, stop);
    } finally {
      service.context = { ...service.context, ownsRun: undefined, ownedRun: undefined };
      held.child.kill();
      await held.exited;
    }
  };
  const ordinary = () => service.hook(setup.registration, stop);

  // Act
  const outputs = [await ordinary(), await ordinary(), await contended(), await contended(), await ordinary()];

  // Assert
  const [first, second, third, fourth, fifth] = outputs;
  for (const reminder of [first, second]) assert.match(reminder.reason, /^Nightshift continuation\./);
  assert.equal(third.decision, 'block', JSON.stringify(third));
  assert.match(third.reason, /another Nightshift process held it: database is locked/);
  assert.equal(fifth.continue, false, JSON.stringify(fifth));
  assert.match(fifth.stopReason, /no recorded progress after three reminders/);
  assert.deepEqual(fourth, fifth, 'the contended Stop after three reminders ends the turn as an ordinary one does');
});

// A recorded wait covers the next observed Stop and nothing after it (commitment 10). A contended Stop is observed, so it uses up the
// wait, and the Stop after it gets a reminder rather than ending the turn silently on that wait.
test('a contended Stop uses up the owner\'s recorded wait, so the next Stop is reminded', async t => {
  // Arrange
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' });
  const created = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: HANDOVER });
  assert.equal(created.code, 0, created.stderr);
  const stop = { cwd: value.project, session_id: 'owner', hook_event_name: 'Stop' };
  const owner = ownership(stop, setup.registration, service.store);
  reminders.recordWait(value.project, readRun(value.project), 'owner', 'Waiting for the user\'s answer');
  assert.equal(reminders.latestWait(value.project, owner.run.id)?.used, false);

  // Act
  const held = await holdDatabase(deliveryStore(value.project), 60000, 'exclusive');
  let contended;
  try {
    service.context = { ...service.context, ownsRun: true, ownedRun: owner.run };
    contended = await service.hook(setup.registration, stop);
  } finally {
    service.context = { ...service.context, ownsRun: undefined, ownedRun: undefined };
    held.child.kill();
    await held.exited;
  }
  const usedByContention = reminders.latestWait(value.project, owner.run.id)?.used;
  const next = await service.hook(setup.registration, stop);

  // Assert
  assert.match(contended.reason, /another Nightshift process held it: database is locked/);
  assert.equal(usedByContention, true);
  assert.equal(next.decision, 'block', JSON.stringify(next));
  assert.match(next.reason, /^Nightshift continuation\./);
});

test('the release hook counts contended Stops against the token it reads from a store that contention left readable', async t => {
  // Arrange
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' });
  const created = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: HANDOVER });
  assert.equal(created.code, 0, created.stderr);
  const stop = { cwd: value.project, session_id: 'owner', hook_event_name: 'Stop' };
  const run = readRun(value.project);
  // The service's ownership read fails busy, and a base release that no longer verifies keeps the runtime from answering, while the
  // store itself stays readable. The bootstrap's read names the run with a token that progress has since replaced, so the reminders
  // reach the allowance only when the service counts them against the token it reads now.
  service.dependencies.readRun = () => { throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }); };
  service.context = { ...service.context, ownsRun: true, ownedRun: { id: run.id, token: 'replaced-token' } };
  const base = service.registry(registry => registry.get('bundle', registry.get('registration', setup.registration).baseBundle));
  fs.appendFileSync(path.join(base.root, 'internal/runtime/hook.js'), '\n');

  // Act
  const outputs = [];
  for (let attempt = 0; attempt < 4; attempt++) outputs.push(await service.hook(setup.registration, stop));

  // Assert
  for (const reminder of outputs.slice(0, 3)) assert.match(reminder.reason, /another Nightshift process held it/, JSON.stringify(reminder));
  assert.deepEqual(outputs[3], { continue: false, stopReason: 'Nightshift continuation made no recorded progress after three reminders. Work remains incomplete. Reconcile the saved state before resumption.' });
  assert.equal(readRun(value.project).revision, run.revision, 'the reminders write no revision');
});

test('an operation reads only its own project\'s runs, however many bindings name other projects', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  // Every binding names a second project too, which the operation cannot change.
  const other = path.join(value.root, 'other');
  fs.mkdirSync(path.join(other, '.git'), { recursive: true });
  fs.mkdirSync(path.join(other, '.nightshift'));
  for (const session of ['owner', 'first', 'second', 'third']) {
    await activate(service, setup.registration, value.project, session);
    for (const project of [value.project, other]) await service.resolve(setup.registration, { session, project, entry: 'ready' });
  }
  const run = request => service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request });
  const created = await run(HANDOVER);
  assert.equal(created.code, 0, created.stderr);

  const reads = [];
  for (const method of ['readReviewStore', 'readRun']) {
    const read = service.dependencies[method];
    service.dependencies[method] = (root, ...rest) => { reads.push(`${method} ${path.basename(root)}`); return read(root, ...rest); };
  }
  const status = await run({ action: 'status' });
  assert.equal(status.code, 0, status.stderr);
  const claimed = await run({ action: 'claim-controller', revision: JSON.parse(status.stdout).revision });
  assert.equal(claimed.code, 0, claimed.stderr);
  assert.ok(reads.length > 0);
  assert.deepEqual(reads.filter(read => read !== 'readRun project'), [], 'no operation reads a run store inventory or another project');
});

test('blocking registry connections wait the longer bound while hook connections keep theirs', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  await service.setup({ host: 'codex', profile: value.profile });
  const timeout = (target, options) => target.registry(registry => registry.db.prepare('PRAGMA busy_timeout').get().timeout, options);
  const hookService = new ReleaseService(value.store, service.overrides, { nativeHook: true });
  assert.deepEqual([timeout(service), timeout(service, { nonblocking: true }), timeout(hookService), timeout(hookService, { nonblocking: true })], [LOCK_WAIT_MS, 0, HOOK_LOCK_WAIT_MS, 0]);
  assert.ok(LOCK_WAIT_MS > 5000 && HOOK_LOCK_WAIT_MS === 5000);
  const bootstrap = fs.readFileSync(path.join(repository, 'internal/releases/bootstrap.js'), 'utf8');
  assert.equal(Number(bootstrap.match(/const LOCK_WAIT_MS = (\d+);/)[1]), LOCK_WAIT_MS, 'the import-free bootstrap mirrors the registry bound');
  assert.equal(Number(bootstrap.match(/const HOOK_LOCK_WAIT_MS = (\d+);/)[1]), HOOK_LOCK_WAIT_MS);
});

test('an operation that continues an unfinished run uses its release, and every other operation the installed one', async t => {
  const previousId = '11111111-1111-1111-1111-111111111111';
  const creation = { action: 'handover', tasks: [], mechanism: fixtureContinuation() };
  for (const scenario of [
    { name: 'creation after completion', status: 'complete', request: creation, pinned: false },
    { name: 'creation after a stop', status: 'stopped', request: creation, pinned: false },
    { name: 'creation by the previous owner after completion', status: 'complete', session: 'previous', request: creation, pinned: false },
    { name: 'creation beside a running run', status: 'running', request: creation, pinned: false },
    { name: 'a replay of the running run\'s acceptance', status: 'running', request: { ...creation, handoverId: 'accepted' }, pinned: true },
    { name: 'work on a running run by another session', status: 'running', request: { action: 'advance' }, pinned: true },
    { name: 'work on a stopped run', status: 'stopped', request: { action: 'resume' }, pinned: true },
    { name: 'work on a stopped run with an uncertain worker', status: 'stopped', workers: [{ status: 'unverified' }], request: { action: 'resume' }, pinned: true },
    { name: 'closing work on a run marked complete', status: 'complete', session: 'previous', request: { action: 'advance' }, pinned: false },
    { name: 'work on an explicitly selected stopped run', status: 'stopped', runId: previousId, request: { action: 'resume' }, pinned: true },
    { name: 'work on an explicitly selected completed run', status: 'complete', runId: previousId, request: { action: 'advance' }, pinned: false },
  ]) {
    await t.test(scenario.name, async t => {
      const value = fixture(t);
      const { service, state } = simulatedService(value, packageCopy(value.root, '4.0.0'));
      const setup = await service.setup({ host: 'codex', profile: value.profile });
      await activate(service, setup.registration, value.project, 'previous');
      const original = await service.resolve(setup.registration, { session: 'previous', project: value.project, entry: 'ready' });
      const selections = [];
      service.dependencies.readRun = (root, id) => { selections.push(id); return { id: previousId, controller: { session: 'previous' }, status: scenario.status, acceptance: { handoverId: 'accepted' }, tasks: [{ status: 'complete' }], workers: scenario.workers ?? [], resources: { identity: original.binding.identity } }; };
      state.source = packageCopy(value.root, '4.0.1');
      state.version = '4.0.1';
      const session = scenario.session ?? 'next';
      const selected = await service.resolve(setup.registration, { session, project: value.project, entry: 'runtime', ...(scenario.runId !== undefined ? { runId: scenario.runId } : {}), request: scenario.request });
      assert.equal(selected.bundle.identity === original.binding.identity, scenario.pinned);
      assert.deepEqual(selected.boundBy, scenario.pinned ? { kind: 'run', runId: previousId } : null);
      assert.equal(selected.binding.identity, selected.bundle.identity, 'the session record keeps the identity it last used');
      if (scenario.runId !== undefined) assert.equal(selections[0], scenario.runId);
    });
  }
});

test('a waiting observer does not prevent a later writer and both retain leases', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await activate(service, setup.registration, value.project, 'owner');
  await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' });
  const held = holdFirstOperation(service, async () => {
    const operations = (await service.status()).operations;
    assert.equal(operations.length, 2);
    assert.ok(operations.every(operation => operation.bundle));
  });
  const wait = service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'wait' } });
  await held.started;
  try {
    const mutation = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'advance' } });
    assert.equal(mutation.code, 0);
  } finally { held.release(); await wait; }
  assert.deepEqual((await service.status()).operations, []);
});

test('bound creation after admitted completion saves the new release, keeps history and leaves the old copy in place', async t => {
  const value = fixture(t);
  const { service, state } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await activate(service, setup.registration, value.project, 'previous');
  const create = { action: 'handover', mechanism: fixtureContinuation(), objective: 'fixture', authority: 'test', tasks: [{ id: 'reflection', title: 'Reflection', kind: 'lore', agreement: { source: 'test', outcome: 'Reflect without instruction proposals' } }] };
  const first = await service.run(setup.registration, { session: 'previous', project: value.project, entry: 'runtime', request: create });
  assert.equal(first.code, 0, first.stderr);
  await completeReflection(value.project, readRun(value.project).controller, async (root, request) => {
    const result = await service.run(setup.registration, { session: 'previous', project: root, entry: 'runtime', request });
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  });
  const original = readRun(value.project);
  const originalCopy = (await service.status()).bundles.find(bundle => bundle.identity === original.resources.identity);
  state.source = packageCopy(value.root, '4.0.1');
  state.version = '4.0.1';
  await activate(service, setup.registration, value.project, 'next');
  const next = await service.resolve(setup.registration, { session: 'next', project: value.project, entry: 'ready' });
  const second = await service.run(setup.registration, { session: 'next', project: value.project, entry: 'runtime', request: create });
  assert.equal(second.code, 0, second.stderr);
  const current = readRun(value.project);
  assert.notEqual(current.id, original.id);
  assert.equal(current.resources.identity, next.binding.identity);
  assert.notEqual(current.resources.identity, original.resources.identity);
  assert.deepEqual(readRun(value.project, original.id).resources, original.resources);
  assert.equal(fs.existsSync(originalCopy.root), true, 'no operation deletes a copy that no run uses any more');
});
