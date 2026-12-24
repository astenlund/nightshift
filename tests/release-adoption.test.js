'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { RunStore } = require('../internal/runtime/store');
const { executionResources, savedResources, validateContext, CONTEXT_ENV } = require('../internal/releases/entry');
const { sessionKey } = require('../internal/releases/registry');
const { readRun } = require('../internal/releases/service');
const { ownsRun } = require('../internal/releases/bootstrap');
const { activate, fixture, packageCopy, simulatedService } = require('./release-fixtures');

// The process that the fixture's native observation reports for every session, as one Claude Code process does after /clear.
const FIXTURE_PROCESS = { pid: process.pid, created: 'fixture-process', name: 'claude.exe' };

// A bound delivery owned by session 'original' on an `originalHost` registration, stopped unless `status` says otherwise, and a
// second session 'target' on `host`. The contained launch runs the runtime in this process with the admitted context and the
// fixture's process observations, so a test can see what the launcher admits without starting a native host.
async function setupCase(t, { host = 'codex', originalHost = 'codex', status = 'stopped' } = {}) {
  const value = fixture(t);
  const source = packageCopy(value.root, '4.0.0');
  const { service, state } = simulatedService(value, source);
  const original = await service.setup({ host: originalHost, profile: value.profile });
  await activate(service, original.registration, value.project, 'original');
  const selected = await service.resolve(original.registration, { session: 'original', project: value.project, entry: 'ready' });
  const resources = savedResources({ store: service.store, registration: original.registration, session: 'original', identity: selected.bundle.identity });
  const store = new RunStore(value.project, { create: true });
  let run;
  try {
    const controller = { host: originalHost, session: 'original' };
    run = store.create({ controller, controllerClaim: { controller, process: FIXTURE_PROCESS, reason: null, revision: 0, observedAt: new Date().toISOString() }, resources, resourceMode: 'bound', objective: 'Adoption fixture', authority: 'fixture authority', tasks: [{ id: 'work', title: 'Work', agreement: { source: 'fixture', outcome: 'Preserve work' } }] });
    if (status === 'stopped') run = store.update(run.controller, run.revision, 'stop', current => { current.status = 'stopped'; current.stop = { reason: 'fixture stop' }; });
  } finally { store.close(); }
  let target = original;
  if (host !== originalHost) {
    const profile = path.join(value.root, host + '-profile');
    fs.mkdirSync(profile);
    target = await service.setup({ host, profile });
  }
  const request = { session: 'target', project: value.project, entry: 'runtime', request: { action: 'adopt', runId: run.id, revision: run.revision, previousController: run.controller, authority: 'Resume this run in the target session' } };
  let launches = 0;
  const observations = { nativeOwner: () => ({ found: true, ...FIXTURE_PROCESS }), ownerAlive: owner => owner?.pid === process.pid };
  service.dependencies.runContained = async (executable, args, options) => {
    launches++;
    options.onPrepared({ runnerPid: process.pid });
    options.onStarted({ pid: process.pid, runnerPid: process.pid, contained: true });
    const context = JSON.parse(options.env[CONTEXT_ENV]);
    validateContext(context, path.resolve(args[0], '../../..'), value.project, true);
    const runtimeRequest = JSON.parse(fs.readFileSync(args[2], 'utf8'));
    let exit;
    // A runtime refusal ends the contained child with a nonzero exit, as the real entry does, so the launcher releases its lease.
    try {
      const result = await require('../internal/runtime/cli').execute(value.project, runtimeRequest, { resourceContext: context, ...observations });
      exit = { code: 0, stdout: JSON.stringify(result), stderr: '', descendantsReclaimed: true };
    } catch (error) {
      if (!error.code) throw error;
      exit = { code: 1, stdout: '', stderr: JSON.stringify({ error: error.code, message: error.message }), descendantsReclaimed: true };
    }
    options.onFinished(exit);
    return exit;
  };
  return { ...value, service, state, original, target, selected, run, request, observations, launches: () => launches };
}

// A bound handed-over delivery owned by session 'original' whose recorded morning report awaits its recipient, with a second
// session 'target' on the given host.
async function completedReportCase(t, host = 'codex', status = 'complete') {
  const value = await setupCase(t, { host });
  const report = '.nightshift/runs/reports/fixture.md';
  fs.mkdirSync(path.join(value.project, '.nightshift/runs/reports'), { recursive: true });
  fs.writeFileSync(path.join(value.project, report), '# Fixture report\r\n');
  const sha256 = require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(value.project, report))).digest('hex');
  const run = changeRun(value, current => {
    current.status = status;
    current.handover = { authority: 'fixture handover', revision: 0 };
    current.closing = { retrospectiveEvidence: 'fixture retrospective', reportEvidence: { path: report, sha256 }, reportDelivery: null, triageEvidence: 'fixture triage' };
  });
  const confirm = (overrides = {}) => value.service.run(value.target.registration, { session: 'target', project: value.project, entry: 'runtime', request: { action: 'report-delivered', revision: readRun(value.project).revision, authority: 'The user replied after the saved report was presented', ...overrides } });
  return { ...value, completed: run, report, sha256, confirm };
}

// The code of a refusal that the runtime gave inside the contained launch.
function refusal(exit) {
  assert.equal(exit.code, 1, exit.stdout);
  return JSON.parse(exit.stderr).error;
}

function binding(value, registration, session) {
  return value.service.registry(registry => registry.get('session', sessionKey(registration, session)));
}

function changeRun(value, change) {
  const store = new RunStore(value.project);
  try {
    const run = store.read();
    return store.update(run.controller, run.revision, 'fixture', change);
  } finally { store.close(); }
}

for (const host of ['codex', 'claude']) test(`another ${host} session confirms a completed delivery's report through the launcher without taking it over`, async t => {
  const value = await completedReportCase(t, host);
  const exit = await value.confirm();
  assert.equal(exit.code, 0);
  const run = readRun(value.project);
  assert.deepEqual(run.closing.reportDelivery, { authority: 'The user replied after the saved report was presented', revision: value.completed.revision + 1, sha256: value.sha256, recordedBy: { host, session: 'target' } });
  assert.deepEqual(run.controller, value.completed.controller);
  assert.deepEqual(run.executionResources, value.completed.executionResources);
  assert.equal(run.status, 'complete');
  assert.equal(binding(value, value.target.registration, 'target').identity, value.selected.bundle.identity);
});

test('the confirmation of a completed delivery\'s report uses the installed release after an update', async t => {
  const value = await completedReportCase(t);
  value.state.source = packageCopy(value.root, '4.0.1');
  value.state.version = '4.0.1';
  assert.equal((await value.confirm()).code, 0);
  assert.equal(readRun(value.project).closing.reportDelivery.sha256, value.sha256);
  const used = binding(value, value.target.registration, 'target');
  assert.notEqual(used.identity, value.selected.bundle.identity);
  assert.match(used.identity, /^4\.0\.1-/);
  assert.deepEqual(readRun(value.project).executionResources, value.completed.executionResources);
  assert.ok(fs.existsSync(value.selected.bundle.root), 'the release that the run used stays retained');
});

test('report confirmation from another session stays refused outside a current completed delivery in this store', async t => {
  const stopped = await completedReportCase(t, 'codex', 'stopped');
  await assert.rejects(stopped.confirm(), error => error.code === 'resource-owner-mismatch');

  const value = await completedReportCase(t);
  await assert.rejects(value.service.run(value.target.registration, { session: 'target', project: value.project, entry: 'runtime', request: { action: 'report', path: value.report, revision: value.completed.revision } }), error => error.code === 'resource-owner-mismatch');
  await assert.rejects(value.confirm({ actor: value.completed.controller }), error => error.code === 'resource-actor-conflict');
  assert.equal(refusal(await value.confirm({ revision: value.completed.revision - 1 })), 'stale-state');
  changeRun(value, run => { run.executionResources = { ...run.executionResources, store: value.root }; });
  await assert.rejects(value.confirm(), error => error.code === 'report-confirmation-unavailable');
  assert.equal(readRun(value.project).closing.reportDelivery, null);
});

test('execution resources retain the historical fallback without treating explicit null as absent', () => {
  const original = { schema: 1, session: 'original' };
  const target = { schema: 1, session: 'target' };
  assert.equal(executionResources({ resources: original }), original);
  assert.equal(executionResources({ resources: original, executionResources: target }), target);
  assert.equal(executionResources({ resources: original, executionResources: null }), null);
});

for (const host of ['codex', 'claude']) test(`adoption to ${host} through the launcher moves the execution binding and keeps the creating resources`, async t => {
  const value = await setupCase(t, { host });
  const exit = await value.service.run(value.target.registration, value.request);
  assert.equal(exit.code, 0);
  const run = readRun(value.project);
  assert.deepEqual(run.resources, value.run.resources);
  assert.equal(run.executionResources.session, 'target');
  assert.equal(run.executionResources.registration, value.target.registration);
  assert.equal(run.executionResources.identity, value.run.resources.identity);
  assert.equal(run.controller.host, host);
  assert.equal(run.status, 'stopped');
  assert.equal(value.launches(), 1);
  const retried = await value.service.run(value.target.registration, value.request);
  assert.equal(JSON.parse(retried.stdout).revision, run.revision);
  assert.equal(readRun(value.project).adoptions.length, 1);
  await assert.rejects(value.service.run(value.original.registration, { session: 'original', project: value.project, entry: 'runtime', request: { action: 'stop', runId: run.id, revision: run.revision } }), error => error.code === 'resource-owner-mismatch');
  const diagnostic = await value.service.run(value.original.registration, { session: 'original', project: value.project, entry: 'runtime', request: { action: 'inspect', runId: run.id } });
  assert.equal(JSON.parse(diagnostic.stdout).controller.session, 'target');
  assert.ok(fs.existsSync(value.selected.bundle.root));
});

test('adoption needs no SessionStart record and still refuses while the plugin is disabled', async t => {
  const value = await setupCase(t);
  value.state.enabled = false;
  await assert.rejects(value.service.run(value.target.registration, value.request), /disabled fixture plugin/);
  assert.equal(binding(value, value.target.registration, 'target'), null);
  assert.equal(readRun(value.project).controller.session, 'original');
  assert.equal(value.launches(), 0);
  value.state.enabled = true;
  // The target session never sent a SessionStart hook, so only the hook evidence in status can say that its hooks did not run.
  assert.equal((await value.service.run(value.target.registration, value.request)).code, 0);
  assert.equal(readRun(value.project).controller.session, 'target');
});

test('adoption refuses a different retained store without changing ownership or the target binding', async t => {
  const value = await setupCase(t);
  changeRun(value, run => { run.executionResources.store = value.root; });
  const run = readRun(value.project);
  await assert.rejects(value.service.run(value.target.registration, { ...value.request, request: { ...value.request.request, revision: run.revision } }), error => error.code === 'adoption-resource-conflict');
  assert.equal(binding(value, value.target.registration, 'target'), null);
  assert.equal(readRun(value.project).controller.session, 'original');
  assert.equal(value.launches(), 0);
});

test('a target session that used a newer release takes over with the run\'s release', async t => {
  const value = await setupCase(t);
  value.state.source = packageCopy(value.root, '4.0.1');
  value.state.version = '4.0.1';
  const newer = await value.service.resolve(value.target.registration, { session: 'target', project: value.project, entry: 'ready' });
  assert.notEqual(newer.bundle.identity, value.selected.bundle.identity);
  assert.equal(binding(value, value.target.registration, 'target').identity, newer.bundle.identity);
  assert.equal((await value.service.run(value.target.registration, value.request)).code, 0);
  assert.equal(readRun(value.project).controller.session, 'target');
  assert.equal(binding(value, value.target.registration, 'target').identity, value.selected.bundle.identity);
  // The adopted run stays unfinished, so the target's next operation on it is served by the run's release as well.
  const run = readRun(value.project);
  const next = await value.service.resolve(value.target.registration, { session: 'target', project: value.project, entry: 'runtime', request: { action: 'resume', runId: run.id, revision: run.revision } });
  assert.equal(next.bundle.identity, value.selected.bundle.identity);
  assert.deepEqual(next.boundBy, { kind: 'run', runId: run.id });
});

test('bound current resources reject explicit null, partial, empty and noncanonical values', async t => {
  const value = await setupCase(t);
  for (const resources of [null, {}, { ...value.run.resources, schema: 2 }, { ...value.run.resources, session: '' }, { ...value.run.resources, registration: '' }, { ...value.run.resources, identity: '' }, { ...value.run.resources, store: value.service.store + path.sep + '.' }]) {
    assert.throws(() => executionResources({ ...value.run, executionResources: resources }), error => error.code === 'invalid-execution-resources');
  }
  const historical = { ...value.run };
  delete historical.executionResources;
  assert.deepEqual(executionResources(historical), value.run.resources);
});

test('an interrupted launch leaves original ownership and a lease that a retry waits out', async t => {
  const value = await setupCase(t);
  const execute = value.service.dependencies.runContained;
  value.service.dependencies.runContained = async () => { throw new Error('fixture before child launch'); };
  await assert.rejects(value.service.run(value.target.registration, value.request), /fixture before child launch/);
  assert.equal(readRun(value.project).controller.session, 'original');
  value.service.dependencies.runContained = execute;
  // The lease's process is this live test process, so the launcher cannot tell that the interrupted operation ended.
  await assert.rejects(value.service.run(value.target.registration, value.request), error => error.code === 'resource-operation-busy');
  value.service.registry(registry => {
    for (const { key, value: operation } of registry.list('operation')) {
      operation.pid = 2147483647;
      operation.phase = 'prepared';
      registry.put('operation', key, operation);
    }
  });
  await value.service.run(value.target.registration, value.request);
  assert.equal(readRun(value.project).adoptions.length, 1);
  assert.deepEqual(value.service.registry(registry => registry.list('operation')), []);
});

test('the bootstrap\'s owner check follows the current execution registration after adoption', async t => {
  const value = await setupCase(t, { host: 'claude' });
  await value.service.run(value.target.registration, value.request);
  changeRun(value, current => { current.status = 'running'; });
  const input = { cwd: value.project, session_id: 'target' };
  assert.equal(ownsRun(input, value.target.registration, value.service.store), true);
  assert.equal(ownsRun(input, value.original.registration, value.service.store), false);
  assert.equal(ownsRun({ ...input, session_id: 'original' }, value.original.registration, value.service.store), false);
});

test('after /clear a new Claude Code session in the same process takes over the running run', async t => {
  const value = await setupCase(t, { host: 'claude', originalHost: 'claude', status: 'running' });
  assert.equal((await value.service.run(value.target.registration, value.request)).code, 0);
  const run = readRun(value.project);
  assert.deepEqual(run.controller, { host: 'claude', session: 'target' });
  assert.equal(run.status, 'stopped');
  assert.deepEqual(run.adoption.eligibility.controller.process, FIXTURE_PROCESS);
});

test('a live former Claude Code controller in another process still refuses adoption', async t => {
  const value = await setupCase(t, { host: 'claude', originalHost: 'claude', status: 'running' });
  // The target session observes a different process than the one in the former controller's claim, which stays alive.
  value.observations.nativeOwner = () => ({ found: true, ...FIXTURE_PROCESS, created: 'another-process' });
  value.observations.ownerAlive = () => true;
  assert.equal(refusal(await value.service.run(value.target.registration, value.request)), 'controller-not-inactive');
  assert.equal(readRun(value.project).controller.session, 'original');
  assert.deepEqual(value.service.registry(registry => registry.list('operation')), []);
});
