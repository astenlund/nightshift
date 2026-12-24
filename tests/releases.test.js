'use strict';

const { fixtureContinuation } = require('./fixtures/continuation');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { BOOTSTRAP, Registry, registrationKey, sessionKey } = require('../internal/releases/registry');
const { capture } = require('../internal/releases/bundles');
const { MANIFEST_PATH, loadManifest, validateManifest, verifyBundle } = require('../internal/releases/manifest');
const { validateDependencies } = require('../tools/release-manifest');
const { activate, claudeInspection, fixture, packageCopy, refreshPackage, settingsReader, simulatedService } = require('./release-fixtures');
const { inspectionContext } = require('../internal/releases/host-config');
const { CONTEXT_ENV } = require('../internal/releases/entry');
const { HOOK_INSPECTION_BUDGET_MS, INSPECTION_BUDGET_MS, MAX_OPERATION_TIMEOUT_MS } = require('../internal/releases/processes');
const { ReleaseService } = require('../internal/releases/service');
const { STORES } = require('../internal/runtime/store-files');
const { spawn, spawnSync } = require('node:child_process');
const hostConfiguration = require('../internal/releases/host-config');

// A launcher request that hands over one task from the given session on the given host.
function handover(session, project, host = 'codex') {
  return { session, project, entry: 'runtime', request: { action: 'handover', mechanism: fixtureContinuation(host), objective: 'fixture', authority: 'test', tasks: [{ id: 'work', title: 'Work', agreement: { source: 'test', outcome: 'fixture' } }] } };
}

test('Codex pending recovery uses the current snapshot reader while retaining the owner comparison', async t => {
  const value = fixture(t);
  const source = packageCopy(value.root, '4.0.0');
  const { service } = simulatedService(value, source);
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  const registration = service.registration(setup.registration);
  const context = path.join(value.root, 'recorded-project-junction');
  fs.symlinkSync(value.project, context, 'junction');
  const original = hostConfiguration.codexSnapshot;
  t.after(() => { hostConfiguration.codexSnapshot = original; });
  let read;
  hostConfiguration.codexSnapshot = async (profile, cwd, options) => {
    read = { profile, cwd, options };
    return { version: 'before-write', hooks: {}, native: [] };
  };
  service.registry(registry => registry.put('registration', setup.registration, { ...registration, pending: { ...registration, ownerPid: null, journal: { type: 'codex', expectedVersion: 'before-write', survivors: [], context } } }));
  await service.recoverPending(setup.registration, value.project);
  assert.deepEqual(read, { profile: value.profile, cwd: context, options: { project: value.project } });
  assert.equal(service.registration(setup.registration).pending.journal.expectedVersion, 'before-write');
  assert.equal(service.registration(setup.registration).pending.ownerPid, null);
});

test('profile-scoped release capture carries the requested project exclusion into discovery', async t => {
  const value = fixture(t);
  const source = packageCopy(value.root, '4.0.0');
  const { service } = simulatedService(value, source);
  const discover = service.dependencies.discover;
  const calls = [];
  service.dependencies.discover = async (...args) => { calls.push(args); return discover(...args); };
  await service.setup({ host: 'codex', profile: value.profile, project: value.project });
  assert.equal(calls[0][3], value.profile);
  assert.deepEqual(calls[0][4], { profileScoped: true, project: value.project });
  calls.length = 0;
  await service.captureCurrent(service.registration(registrationKey('codex', value.profile)), undefined, undefined, value.profile);
  assert.deepEqual(calls[0][4], { profileScoped: false, project: value.profile });
});

test('manifest validation rejects omissions, alias paths and stale bytes', t => {
  const value = fixture(t);
  const source = packageCopy(value.root, '4.0.0');
  const { manifest } = loadManifest(source);
  const omitted = structuredClone(manifest);
  omitted.files = omitted.files.filter(file => file.path !== 'skills/ready/ready.js');
  assert.throws(() => validateManifest(omitted), /Missing required/);
  // The bootstrap is read by literal path, so no require() makes the dependency scan reach it.
  const withoutBootstrap = structuredClone(manifest);
  withoutBootstrap.files = withoutBootstrap.files.filter(file => file.path !== 'internal/releases/bootstrap.js');
  assert.throws(() => validateManifest(withoutBootstrap), /Missing required runtime resource: internal\/releases\/bootstrap\.js/);
  const recased = structuredClone(manifest);
  recased.files.find(file => file.path === 'internal/releases/bootstrap.js').path = 'internal/releases/Bootstrap.js';
  assert.throws(() => validateManifest(recased), /Missing required runtime resource: internal\/releases\/bootstrap\.js/);
  const alias = structuredClone(manifest);
  alias.files.push({ ...alias.files[0], path: alias.files[0].path.toUpperCase() });
  assert.throws(() => validateManifest(alias), /Unexpected or duplicate/);
  assert.throws(() => validateDependencies(['internal/a.js'], () => Buffer.from("require('../outside.js')")), /outside the declared payload/);
  const registry = new Registry(value.store, { create: true });
  const bundle = registry.transaction(() => capture(registry, source));
  fs.appendFileSync(path.join(bundle.root, 'skills/ready/ready.js'), '\nchanged');
  assert.throws(() => verifyBundle(bundle.root, bundle.identity), /failed verification/);
  registry.close();
});

test('deletion during copying never publishes a partial bundle', t => {
  const value = fixture(t);
  const source = packageCopy(value.root, '4.0.0');
  const registry = new Registry(value.store, { create: true });
  try {
    assert.throws(() => registry.transaction(() => capture(registry, source, { afterCopy: file => { if (file === '.claude-plugin/plugin.json') fs.unlinkSync(path.join(source, '.codex-plugin/plugin.json')); } })), /Cannot read complete/);
    assert.equal(registry.list('bundle').length, 0);
    assert.equal(fs.existsSync(path.join(value.store, 'bundles')), false);
  } finally { registry.close(); }
});

test('an unfinished run keeps its release after an update while other work uses the installed release', async t => {
  // Arrange
  const value = fixture(t);
  const first = packageCopy(value.root, '4.0.0');
  const second = packageCopy(value.root, '4.0.1');
  const { service, state } = simulatedService(value, first);
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  const created = await service.run(setup.registration, handover('owner', value.project));
  assert.equal(created.code, 0, created.stderr);
  const status = session => ({ session, project: value.project, entry: 'runtime', request: { action: 'status' } });
  const original = await service.resolve(setup.registration, status('owner'));
  assert.equal(original.bundle.version, '4.0.0');

  // Act
  fs.rmSync(first, { recursive: true });
  state.source = second; state.version = '4.0.1';
  const owner = await service.resolve(setup.registration, status('owner'));
  const other = await service.resolve(setup.registration, status('other'));
  const ready = await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' });
  const creation = await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'handover', tasks: [] } });

  // Assert
  assert.equal(owner.bundle.identity, original.bundle.identity);
  assert.deepEqual(owner.boundBy, { kind: 'run', runId: JSON.parse(created.stdout).id });
  assert.equal(other.bundle.identity, original.bundle.identity, 'work on the run uses its release whichever session performs it');
  assert.equal(ready.bundle.version, '4.0.1');
  assert.equal(ready.boundBy, null);
  assert.equal(creation.bundle.version, '4.0.1', 'a new run uses the installed release');
  assert.equal(service.registry(registry => registry.get('session', sessionKey(setup.registration, 'owner'))).identity, creation.bundle.identity, 'the session lookup keeps the identity it last used');
  assert.ok(fs.existsSync(original.bundle.root), 'the copy that the run uses stays retained');
});

test('Ready runs on untrusted hooks, runtime work needs no SessionStart and a disabled plugin refuses both', async t => {
  // Arrange
  const value = fixture(t);
  const source = packageCopy(value.root, '4.0.0');
  const { service, state } = simulatedService(value, source);
  const setup = await service.setup({ host: 'codex', profile: value.profile });

  // Act
  const resolved = await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'status' } });
  const exit = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'ready' });
  state.trusted = false;
  const untrustedReady = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'ready' });
  const untrustedHandover = await service.run(setup.registration, handover('owner', value.project));

  // Assert
  assert.equal(resolved.bundle.version, '4.0.0');
  assert.equal(exit.code, 0, exit.stderr);
  assert.deepEqual(JSON.parse(exit.stdout).structuralErrors, []);
  assert.deepEqual(JSON.parse(exit.stdout).release, { mode: 'bound', version: '4.0.0' });
  assert.equal(untrustedReady.code, 0, untrustedReady.stderr);
  assert.equal(untrustedHandover.code, 0, untrustedHandover.stderr);
  state.trusted = true; state.enabled = false;
  await assert.rejects(service.run(setup.registration, { session: 'owner', project: value.project, entry: 'ready' }), /disabled fixture plugin/);
  await assert.rejects(service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'status' } }), /disabled fixture plugin/);
});

test('first-use preparation admits the real Ready parser and records only the session lookup', async t => {
  const value = fixture(t);
  const { service, state } = simulatedService(value, packageCopy(value.root, '4.1.1'), '4.1.1');
  state.trusted = false;
  let writes = 0;
  service.overrides.applyHooks = async () => { writes++; };
  const request = { host: 'codex', profile: value.profile, project: value.project, session: 'owner', entry: 'ready' };
  const prepared = await service.prepare(request);
  const first = await service.run(prepared.registration, request);
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout).structuralErrors, []);
  const before = await service.status();
  // The reduced registry keeps registrations, sessions, bundles and operations, and no activation records.
  assert.deepEqual(Object.keys(before).sort(), ['bundles', 'operations', 'registrations', 'sessions', 'state', 'store']);
  assert.deepEqual(await service.prepare(request), prepared);
  const after = await service.status();
  assert.equal(after.sessions[0].identity, before.sessions[0].identity);
  assert.equal(after.registrations.length, 1);
  assert.equal(writes, 1);
});

test('preparation repairs a missing locator without rewriting registered hooks', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  fs.unlinkSync(setup.locator);
  service.overrides.applyHooks = async () => { throw new Error('unexpected configuration write'); };
  const result = await service.prepare({ host: 'codex', profile: value.profile, project: value.project, session: 'new', entry: 'ready' });
  assert.equal(result.bootstrap, setup.bootstrap);
  assert.equal(JSON.parse(fs.readFileSync(setup.locator, 'utf8')).registration, setup.registration);
});

test('preparation after an update keeps the hook text and moves a session without an unfinished run to the installed release', async t => {
  // Arrange
  const value = fixture(t);
  const { service, state } = simulatedService(value, packageCopy(value.root, '4.1.0'), '4.1.0');
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  const original = service.registration(setup.registration);
  await service.resolve(setup.registration, { session: 'old', project: value.project, entry: 'ready' });
  state.source = packageCopy(value.root, '4.1.1');
  state.version = '4.1.1';
  service.overrides.applyHooks = async () => { throw new Error('upgrade must preserve hooks'); };
  const request = { host: 'codex', profile: value.profile, project: value.project, session: 'new', entry: 'ready' };

  // Act
  const prepared = await service.prepare(request);
  const old = await service.resolve(prepared.registration, { ...request, session: 'old' });

  // Assert
  assert.equal(prepared.bootstrap, setup.bootstrap);
  assert.equal(path.relative(service.store, prepared.bootstrap).split(path.sep).join('/'), BOOTSTRAP);
  assert.equal(prepared.version, '4.1.1');
  assert.equal(old.bundle.version, '4.1.1');
  const registration = service.registration(setup.registration);
  assert.deepEqual(registration.definitions, original.definitions, 'the hook text does not change between releases');
  assert.equal(registration.baseBundle, old.bundle.key);
  for (const field of ['generation', 'bootstrapHash', 'routes']) assert.equal(Object.hasOwn(registration, field), false, field);
});

test('automatic preparation respects removal even if the locator was lost', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await service.remove(setup.registration);
  const request = { host: 'codex', profile: value.profile, project: value.project, session: 'new', entry: 'ready' };
  await assert.rejects(service.prepare(request), /removed/);
  fs.unlinkSync(setup.locator);
  await assert.rejects(service.prepare(request), /removed/);
  assert.equal(service.registration(setup.registration).state, 'removed');
});

test('a disabled plugin, disabled hooks or an unknown entry never trigger automatic setup, while a failed hook inspection does not refuse it', async t => {
  const value = fixture(t);
  const { service, state } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const request = { host: 'codex', profile: value.profile, project: value.project, session: 'new', entry: 'ready' };
  state.enabled = false;
  await assert.rejects(service.prepare(request), /disabled fixture plugin/);
  assert.equal(fs.existsSync(value.store), false);
  state.enabled = true;
  service.dependencies.inspectHooks = async () => ({ disabled: true, usable: false, entries: [] });
  await assert.rejects(service.prepare(request), /hooks are disabled/);
  assert.equal(fs.existsSync(value.store), false);
  await assert.rejects(service.prepare({ ...request, entry: 'unknown' }), /Choose ready/);
  assert.equal(fs.existsSync(value.store), false);
  // Only a deliberate opt-out of the hooks refuses preparation: an inspection that fails leaves the hooks for setup to register.
  let inspections = 0;
  service.dependencies.inspectHooks = async () => { if (++inspections === 1) throw new Error('inspection unavailable'); return { configured: true, disabled: false, usable: true, entries: [] }; };
  assert.equal((await service.prepare(request)).state, 'prepared');
});

test('Ready refuses explicitly disabled or missing registered hooks', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  // A removed registration and a deliberate opt-out are refused for different reasons and
  // recovered differently, so the read-only view names them separately too.
  const cases = [
    { hooks: { configured: true, disabled: true }, expected: /are disabled; enable them explicitly/ },
    { hooks: { configured: false, disabled: false }, expected: /were removed or changed; reconcile them explicitly/ },
  ];
  for (const { hooks, expected } of cases) {
    service.dependencies.inspectHooks = async () => hooks;
    await assert.rejects(service.run(setup.registration, { session: 'owner', project: value.project, entry: 'ready' }), expected);
  }
  assert.deepEqual((await service.status()).sessions, []);
});

test('automatic preparation does not reinstall hooks that a user removed from a committed registration', async t => {
  // Arrange
  const value = fixture(t);
  const { service, state } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  const applied = [];
  service.overrides.applyHooks = async pending => { applied.push(pending); };
  state.configured = false;
  const request = { host: 'codex', profile: value.profile, project: value.project, session: 'new' };

  // Act
  const prepared = await service.prepare({ ...request, entry: 'runtime', request: { action: 'status' } });
  const ready = service.prepare({ ...request, entry: 'ready' });

  // Assert
  assert.equal(prepared.state, 'prepared');
  await assert.rejects(ready, error => error.code === 'nightshift-disabled' && /were removed or changed; reconcile them explicitly/.test(error.message));
  assert.deepEqual(applied, [], 'preparation leaves the removed hooks for an explicit setup');
  assert.equal(service.registration(setup.registration).pending, null);
});

test('a concurrent removal prevents automatic registration from reviving Nightshift', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  const discover = service.dependencies.discover;
  service.dependencies.discover = async (...args) => {
    await service.remove(setup.registration);
    return discover(...args);
  };
  await assert.rejects(service.setup({ host: 'codex', profile: value.profile, automatic: true }), /changed concurrently/);
  assert.equal(service.registration(setup.registration).state, 'removed');
});

test('automatic preparation resumes a first registration with real Claude hook inspection', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  service.overrides.applyHooks = async () => { throw new Error('interrupted before hooks'); };
  await assert.rejects(service.setup({ host: 'claude', profile: value.profile }), /interrupted before hooks/);
  const registration = (await service.status()).registrations[0];
  assert.equal(service.registration(registration.key).definitions, undefined);
  service.dependencies.inspectHooks = claudeInspection(require('../internal/releases/host-config'), settingsReader());
  service.overrides.applyHooks = async current => {
    const hooks = Object.fromEntries(Object.entries(current.definitions).map(([event, definition]) => [event, [{ hooks: [definition] }]]));
    fs.writeFileSync(path.join(value.profile, 'settings.json'), JSON.stringify({ hooks }));
  };
  const prepared = await service.prepare({ host: 'claude', profile: value.profile, project: value.project, session: 'recovery', entry: 'ready' });
  const exit = await service.run(prepared.registration, { session: 'recovery', project: value.project, entry: 'ready' });
  assert.equal(exit.code, 0, exit.stderr);
  assert.equal(service.registration(prepared.registration).pending, null);
});

for (const interruption of ['applied-write', 'no-op']) test(`automatic recovery preserves native configuration after ${interruption}`, async t => {
  const value = fixture(t);
  const first = packageCopy(value.root, '4.1.0');
  const second = packageCopy(value.root, '4.1.1');
  const { service, state } = simulatedService(value, first, '4.1.0');
  const configuration = require('../internal/releases/host-config');
  const read = settingsReader();
  service.dependencies.inspectHooks = claudeInspection(configuration, read);
  service.overrides.inspectHooks = claudeInspection(configuration, read);
  service.overrides.applyHooks = (registration, cwd, remove, beforeWrite, options = {}) => configuration.applyHooks(registration, cwd, remove, beforeWrite, { ...options, readSettings: read });
  const settings = path.join(value.profile, 'settings.json');
  fs.writeFileSync(settings, JSON.stringify({ theme: 'preserve', permissions: { deny: ['Bash(private)'] } }));
  if (interruption === 'no-op') await service.setup({ host: 'claude', profile: value.profile });
  service.overrides.applyHooks = async (...args) => {
    await configuration.applyHooks(...args);
    throw new Error('Interrupted after hook application');
  };
  await assert.rejects(service.setup({ host: 'claude', profile: value.profile }), /Interrupted after hook application/);
  const key = (await service.status()).registrations[0].key;
  const pending = structuredClone(service.registration(key).pending);
  assert.equal(!!pending.journal, interruption === 'applied-write');
  const appliedBytes = fs.readFileSync(settings);
  state.source = second; state.version = '4.1.1';
  service.overrides.applyHooks = async () => { throw new Error('Recovery must not rewrite applied native hooks'); };
  const prepared = await service.prepare({ host: 'claude', profile: value.profile, project: value.project, session: 'recovery', entry: 'ready' });
  const recovered = service.registration(key);
  assert.equal(recovered.pending, null);
  assert.deepEqual(recovered.definitions, pending.definitions);
  assert.deepEqual(fs.readFileSync(settings), appliedBytes);
  assert.equal(prepared.bootstrap, pending.bootstrap, 'the bootstrap keeps its one path across releases');
  assert.equal(recovered.baseBundle, (await service.resolve(key, { session: 'recovery', project: value.project, entry: 'ready' })).bundle.key);
});

test('bound runtime state carries identity and blocks development mutations', async t => {
  const value = fixture(t);
  const source = packageCopy(value.root, '4.0.0');
  const { service } = simulatedService(value, source);
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await activate(service, setup.registration, value.project, 'owner');
  await assert.rejects(service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'handover', tasks: [], mechanism: fixtureContinuation(), controller: { host: 'codex', session: 'different-owner' } } }), /must match the admitted native session/);
  const created = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'handover', mechanism: fixtureContinuation(), objective: 'fixture', authority: 'test', tasks: [{ id: 'work', title: 'Work', agreement: { source: 'test', outcome: 'fixture' } }] } });
  assert.equal(created.code, 0, created.stderr);
  const run = JSON.parse(created.stdout);
  assert.equal(run.resourceMode, 'bound');
  assert.equal(run.resources.session, 'owner');
  const { execute } = require('../internal/runtime/cli');
  await assert.rejects(execute(value.project, { action: 'start-task', taskId: 'work', actor: run.controller, revision: run.revision }), /exact retained resource binding/);
});

test('the launcher refuses an unknown runtime action before launch and passes its operation deadline', async t => {
  const value = fixture(t);
  const source = packageCopy(value.root, '4.0.0');
  const { service } = simulatedService(value, source);
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await activate(service, setup.registration, value.project, 'owner');
  const created = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'handover', mechanism: fixtureContinuation(), objective: 'fixture', authority: 'test', tasks: [{ id: 'work', title: 'Work', agreement: { source: 'test', outcome: 'fixture' } }] } });
  assert.equal(created.code, 0, created.stderr);
  const launches = [];
  service.dependencies.runContained = async (executable, args, options) => {
    options.onPrepared({ runnerPid: process.pid });
    options.onStarted({ pid: process.pid, runnerPid: process.pid, contained: true });
    launches.push({ context: JSON.parse(options.env[CONTEXT_ENV]), timeoutMs: options.timeoutMs });
    const exit = { code: 0, stdout: '{}\n', stderr: '', descendantsReclaimed: true };
    options.onFinished(exit);
    return exit;
  };
  const request = runtime => ({ session: 'owner', project: value.project, entry: 'runtime', request: runtime });
  await assert.rejects(service.run(setup.registration, request({ action: 'statuss' })), { code: 'invalid-runtime-request', message: /"statuss" is not a runtime action; accepted actions: status, / });
  await assert.rejects(service.run(setup.registration, request({ operation: 'status' })), { code: 'invalid-runtime-request', message: /action is missing/ });
  assert.equal(launches.length, 0);
  for (const timeoutMs of [undefined, 1500000]) {
    const before = Date.now();
    await service.run(setup.registration, { ...request({ action: 'status' }), timeoutMs });
    const after = Date.now();
    const launch = launches.at(-1);
    const bound = timeoutMs ?? MAX_OPERATION_TIMEOUT_MS;
    assert.equal(launch.timeoutMs, timeoutMs);
    const deadline = Date.parse(launch.context.operationDeadlineUtc);
    assert.ok(deadline >= before + bound && deadline <= after + bound, `${deadline} outside ${before + bound}..${after + bound}`);
  }
});

test('initial capture may select a newer complete release after a missing-file failure', async t => {
  const value = fixture(t);
  const first = packageCopy(value.root, '4.0.0');
  const broken = packageCopy(value.root, '4.0.1');
  const current = packageCopy(value.root, '4.0.2');
  const { service } = simulatedService(value, first);
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await activate(service, setup.registration, value.project, 'owner');
  fs.unlinkSync(path.join(broken, 'skills/ready/ready.js'));
  let attempts = 0;
  service.dependencies.discover = async () => ++attempts === 1 ? { root: broken, version: '4.0.1' } : { root: current, version: '4.0.2' };
  const result = await service.resolve(setup.registration, { session: 'owner', project: value.project });
  assert.equal(attempts, 2);
  assert.equal(result.bundle.version, '4.0.2');
  assert.ok(fs.existsSync(path.join(result.bundle.root, MANIFEST_PATH)));
});

test('removed registration preserves existing resources and prevents new admission', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await activate(service, setup.registration, value.project, 'owner');
  const original = await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' });
  await service.remove(setup.registration);
  assert.equal(JSON.parse(fs.readFileSync(setup.locator, 'utf8')).state, 'removed');
  await assert.rejects(service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' }), error => error.code === 'nightshift-disabled' && /was removed from this profile/.test(error.message));
  // Copies are never deleted automatically.
  assert.ok(fs.existsSync(original.bundle.root));
  assert.ok(fs.existsSync(setup.bootstrap));
});

test('a conflicting host locator is preserved before setup writes anything', async t => {
  const value = fixture(t);
  const file = path.join(value.profile, 'nightshift-resources.json');
  const original = JSON.stringify({ schema: 1, store: path.join(value.root, 'other-store'), registration: 'another-registration', state: 'registered' });
  fs.writeFileSync(file, original);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  await assert.rejects(service.setup({ host: 'codex', profile: value.profile }), /already attached to another/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(fs.existsSync(value.store), false);
});

test('Ready inspects host settings for its own project and runtime admission does not consult the hooks', async t => {
  // Arrange
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'claude', profile: value.profile });
  // Record the directory the shared resolver actually chooses, rather than restating its
  // rule here: a copy of the rule cannot fail when the rule itself regresses.
  const seen = [];
  service.dependencies.inspectHooks = async (registration, cwd, options = {}) => {
    seen.push(inspectionContext(cwd, options));
    return { configured: true, disabled: false, usable: true, entries: [] };
  };

  // Act
  await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'ready' });
  const readyContexts = seen.splice(0);
  await service.resolve(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'status' } });

  // Assert
  assert.ok(readyContexts.length > 0);
  assert.ok(readyContexts.every(project => project === value.project), `Ready inspected ${JSON.stringify(readyContexts)}`);
  assert.deepEqual(seen, []);
});

test('runtime admission is not refused for the state of the hooks, while Ready refuses only disabled or removed hooks', async t => {
  // Arrange
  const value = fixture(t);
  const { service, state } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  const runtime = { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'handover' } };
  const ready = { session: 'owner', project: value.project, entry: 'ready' };
  const cases = [
    { hooks: { disabled: true }, ready: error => error.code === 'nightshift-disabled' && /enable them explicitly/.test(error.message) },
    { hooks: { configured: false }, ready: error => error.code === 'nightshift-disabled' && /removed or changed/.test(error.message) },
    { hooks: { trusted: false }, ready: null },
  ];

  for (const { hooks, ready: refusal } of cases) {
    // Act
    Object.assign(state, { disabled: false, configured: true, trusted: true }, hooks);
    const resolved = await service.resolve(setup.registration, runtime);

    // Assert
    assert.equal(resolved.bundle.version, '4.0.0', JSON.stringify(hooks));
    if (refusal) await assert.rejects(service.resolve(setup.registration, ready), refusal);
    else assert.equal((await service.resolve(setup.registration, ready)).bundle.version, '4.0.0');
  }
});

test('the SessionStart owner lookup after /clear uses the full inspection budget and other hooks inspect no process', async t => {
  // Arrange
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'claude', profile: value.profile });
  const created = await service.run(setup.registration, handover('former', value.project, 'claude'));
  assert.equal(created.code, 0, created.stderr);
  const budgets = [];
  const overrides = {
    ...service.overrides,
    nativeOwner: (host, profile, options) => { budgets.push(['nativeOwner', options.budgetMs]); return service.overrides.nativeOwner(host, profile); },
    ownerAlive: (owner, profile, options) => { budgets.push(['ownerAlive', options.budgetMs]); return service.overrides.ownerAlive(owner, profile); },
  };
  const hook = new ReleaseService(value.store, overrides, { nativeHook: true });

  // Act
  await activate(hook, setup.registration, value.project, 'cleared');
  const sessionStart = budgets.splice(0);
  await activate(hook, setup.registration, value.project, 'former');
  const ownerStart = budgets.splice(0);
  await hook.hook(setup.registration, { cwd: value.project, session_id: 'former', hook_event_name: 'Stop' });

  // Assert
  assert.deepEqual(sessionStart, [['nativeOwner', INSPECTION_BUDGET_MS]], 'a SessionStart beside another session\'s running run looks up its process');
  assert.deepEqual(ownerStart, [], 'the run owner\'s own SessionStart needs no lookup');
  assert.deepEqual(budgets, [], 'a Stop hook inspects no process');
  assert.ok(HOOK_INSPECTION_BUDGET_MS < INSPECTION_BUDGET_MS);
});

test('Ready looks up the asking process only beside another Claude Code session\'s running run, and then offers this window\'s run after /clear', async t => {
  // Arrange
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'claude', profile: value.profile });
  let lookups = 0;
  let owner = { pid: process.pid, created: 'fixture-native-controller', name: 'claude.exe' };
  service.dependencies.nativeOwner = () => { lookups++; if (!owner) throw new Error('inspection failed'); return owner; };
  const ready = async session => {
    const exit = await service.run(setup.registration, { session, project: value.project, entry: 'ready' });
    assert.equal(exit.code, 0, exit.stderr);

    return { record: JSON.parse(exit.stdout).runState.records[0], lookups: [lookups, lookups = 0][0] };
  };

  // Act
  const empty = await ready('former');
  const created = await service.run(setup.registration, handover('former', value.project, 'claude'));
  assert.equal(created.code, 0, created.stderr);
  lookups = 0;
  const own = await ready('former');
  const cleared = await ready('cleared');
  owner = { ...owner, created: 'another-window' };
  const other = await ready('cleared');
  owner = null;
  const unknown = await ready('cleared');
  owner = { pid: process.pid, created: 'fixture-native-controller', name: 'claude.exe' };
  fs.writeFileSync(path.join(value.project, '.nightshift/runs', STORES.review), 'not a database');
  const besideUnreadable = await ready('cleared');

  // Assert
  assert.deepEqual([besideUnreadable.record.pickup, besideUnreadable.record.clearedOwner, besideUnreadable.lookups], [{ offer: 'adopt' }, true, 1], 'an unreadable review store hides no running delivery');
  assert.deepEqual([empty.record, empty.lookups], [undefined, 0]);
  assert.deepEqual([own.record.pickup.reason, own.record.clearedOwner, own.lookups], ['owned-by-this-session', undefined, 0]);
  assert.deepEqual([cleared.record.pickup, cleared.record.close, cleared.record.clearedOwner, cleared.lookups], [{ offer: 'adopt' }, { offer: 'close' }, true, 1]);
  // The fixture's claim names no live process, so the ordinary liveness check, which run-overview.test.js covers, still offers the run.
  for (const result of [other, unknown]) assert.deepEqual([result.record.clearedOwner, result.lookups], [undefined, 1]);
});

test('SessionStart names the release that serves the session: its unfinished run\'s release, otherwise the installed one', async t => {
  // Arrange
  const value = fixture(t);
  const { service, state } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  const created = await service.run(setup.registration, handover('owner', value.project));
  assert.equal(created.code, 0, created.stderr);
  state.source = packageCopy(value.root, '4.0.1'); state.version = '4.0.1';
  await service.resolve(setup.registration, { session: 'other', project: value.project, entry: 'ready' });
  const hook = new ReleaseService(value.store, service.overrides, { nativeHook: true });
  const start = session => hook.hook(setup.registration, { cwd: value.project, session_id: session, hook_event_name: 'SessionStart', source: 'startup' });

  // Act
  const owner = await start('owner');
  const other = await start('other');

  // Assert
  const named = (session, version) => new RegExp(`Nightshift native session: ${session}\\. Release: ${version.replaceAll('.', '[.]')}\\. Retained launcher: .+\\. Registration: ${setup.registration}\\.`);
  assert.match(owner.hookSpecificOutput.additionalContext, named('owner', '4.0.0'));
  assert.match(other.hookSpecificOutput.additionalContext, named('other', '4.0.1'));
  assert.ok(owner.hookSpecificOutput.additionalContext.includes(setup.bootstrap));
});

test('a hook whose working directory reaches the project through a junction routes by the canonical project root', async t => {
  // Arrange
  const value = fixture(t);
  const { service, state } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'claude', profile: value.profile });
  const created = await service.run(setup.registration, handover('former', value.project, 'claude'));
  assert.equal(created.code, 0, created.stderr);
  state.source = packageCopy(value.root, '4.0.1'); state.version = '4.0.1';
  await service.resolve(setup.registration, { session: 'other', project: value.project, entry: 'ready' });
  const linked = path.join(value.root, 'project-junction');
  fs.symlinkSync(value.project, linked, 'junction');
  const lookups = [];
  const hook = new ReleaseService(value.store, { ...service.overrides, nativeOwner: (host, profile) => { lookups.push(host); return service.overrides.nativeOwner(host, profile); } }, { nativeHook: true });
  const start = session => hook.hook(setup.registration, { cwd: linked, session_id: session, hook_event_name: 'SessionStart', source: 'startup' });

  // Act
  const owner = await start('former');
  const ownerLookups = lookups.splice(0);
  await start('cleared');

  // Assert
  assert.match(owner.hookSpecificOutput.additionalContext, /Nightshift native session: former\. Release: 4[.]0[.]0\./, 'the owner keeps the run\'s release');
  assert.deepEqual(ownerLookups, []);
  assert.deepEqual(lookups, ['claude'], 'a cleared session beside the running run looks up its process');
});

test('the hooks of a disabled plugin do nothing', async t => {
  // Arrange
  const value = fixture(t);
  const { service, state } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  const created = await service.run(setup.registration, handover('owner', value.project));
  assert.equal(created.code, 0, created.stderr);
  const hook = new ReleaseService(value.store, service.overrides, { nativeHook: true });
  state.enabled = false;

  // Act
  const results = [];
  for (const event of ['SessionStart', 'Stop', 'PreCompact']) results.push(await hook.hook(setup.registration, { cwd: value.project, session_id: 'owner', hook_event_name: event, source: 'startup' }));

  // Assert
  assert.deepEqual(results, [{}, {}, {}]);
});

test('the launcher admits only cache-independent actions without a registration and validates the status project', async t => {
  const value = fixture(t);
  const { route } = require('../internal/releases/launcher');
  const base = { host: 'claude', profile: value.profile, store: value.store, session: 'owner', project: value.project };

  await assert.rejects(route({ ...base, action: 'resolve' }), error => error.code === 'retained-launcher-required');
  await assert.rejects(route({ ...base, action: 'hook' }), error => error.code === 'native-hook-required');
  await assert.rejects(route({ ...base, action: 'nonsense' }), error => error.code === 'retained-launcher-required');

  // prepare, setup and status are the cache-independent entries a first invocation uses:
  // they pass this guard and fail later on their own prerequisites, never on it.
  for (const action of ['prepare', 'setup']) {
    await assert.rejects(route({ ...base, action }), error => error.code !== 'retained-launcher-required');
  }

  // Status resolves a project like every admission path, so it validates one like them.
  const file = path.join(value.root, 'not-a-directory');
  fs.writeFileSync(file, 'x');
  await assert.rejects(route({ ...base, action: 'status', project: file }), error => error.code === 'invalid-release-project');
});

test('the bootstrap at its one path starts the installed release\'s launcher after an update, for requests and hooks', async t => {
  // Arrange
  const value = fixture(t);
  const first = packageCopy(value.root, '4.1.0');
  const second = packageCopy(value.root, '4.1.1');
  // Each release's launcher only reports its version, so the output shows which release the bootstrap started.
  for (const [source, version] of [[first, '4.1.0'], [second, '4.1.1']]) {
    fs.writeFileSync(path.join(source, 'internal/releases/launcher.js'), `module.exports.route = async () => process.stdout.write(JSON.stringify({ routedVersion: '${version}' }));\n`);
    refreshPackage(source);
  }
  const { service, state } = simulatedService(value, first, '4.1.0');
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  const request = path.join(value.project, 'request.json');
  const route = (payload, input) => {
    fs.writeFileSync(request, JSON.stringify(payload));
    const args = input === undefined ? [setup.bootstrap, setup.registration, request] : [setup.bootstrap, setup.registration, '--hook'];
    const result = spawnSync(process.execPath, args, { cwd: value.project, windowsHide: true, encoding: 'utf8', timeout: 30000, input });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const before = route({ action: 'resolve', session: 'old', project: value.project, entry: 'ready' }).routedVersion;

  // Act
  state.source = second; state.version = '4.1.1';
  await service.prepare({ host: 'codex', profile: value.profile, project: value.project, session: 'new', entry: 'ready' });

  // Assert
  assert.equal(before, '4.1.0');
  assert.equal(service.registration(setup.registration).bootstrap, setup.bootstrap);
  assert.equal(path.relative(service.store, setup.bootstrap).split(path.sep).join('/'), BOOTSTRAP);
  assert.equal(route({ action: 'resolve', session: 'old', project: value.project, entry: 'ready' }).routedVersion, '4.1.1');
  assert.equal(route({ action: 'resolve', session: 'old', project: value.project, entry: 'runtime' }).routedVersion, '4.1.1');
  assert.equal(route({}, JSON.stringify({ session_id: 'old', cwd: value.project, hook_event_name: 'SessionStart' })).routedVersion, '4.1.1');
});

// Commitment 18: the bootstrap names a missing or unreadable request file without waiting for the caller to close a standard input it
// leaves open, as a process caller that awaits the result before closing the child's input does.
test('the bootstrap refuses a missing or unreadable request file while the caller keeps standard input open', async t => {
  // Arrange
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  const refuse = bootstrapRefusal(t, setup.bootstrap, value.project);
  const piped = JSON.stringify({ action: 'run', entry: 'runtime', session: 'owner', project: value.project, request: { action: 'status' } });

  // Act
  const missing = await refuse([setup.registration]);
  const unreadable = await refuse([setup.registration, path.join(value.root, 'absent-request.json')]);
  const carried = await refuse([setup.registration], piped);

  // Assert
  for (const [what, outcome, problem, input] of [['missing', missing, 'missing', undefined], ['unreadable', unreadable, 'malformed', undefined], ['missing with a request written', carried, 'missing', 'standard-input']]) {
    assert.equal(outcome.code, 1, `${what}: the bootstrap exited on its own with a refusal: ${JSON.stringify(outcome)}`);
    assert.ok(outcome.elapsed < 15000, `${what}: the refusal arrived after ${outcome.elapsed} ms`);
    assert.equal(outcome.refusal.error, 'launcher-arguments-invalid');
    assert.equal(outcome.refusal.argument, 'request-file');
    assert.equal(outcome.refusal.problem, problem);
    assert.equal(outcome.refusal.input, input);
  }
});

// The carried launcher fix: a request piped to a call whose registration key is missing or malformed is reported as well, while hook
// mode, whose input belongs on standard input, never reports it.
test('the bootstrap reports a request on standard input when the registration key is missing or malformed, outside hook mode', async t => {
  // Arrange
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  const refuse = bootstrapRefusal(t, setup.bootstrap, value.project);
  const piped = JSON.stringify({ action: 'run', entry: 'runtime', session: 'owner', project: value.project, request: { action: 'status' } });
  const hookInput = JSON.stringify({ session_id: 'owner', cwd: value.project, hook_event_name: 'Stop' });

  // Act
  const missing = await refuse([], piped);
  const malformed = await refuse(['not-a-key', path.join(value.root, 'request.json')], piped);
  const hook = await refuse(['not-a-key', '--hook'], hookInput);

  // Assert
  for (const [what, outcome, problem, input] of [['missing', missing, 'missing', 'standard-input'], ['malformed', malformed, 'malformed', 'standard-input'], ['malformed in hook mode', hook, 'malformed', undefined]]) {
    assert.equal(outcome.code, 1, `${what}: the bootstrap exited on its own with a refusal: ${JSON.stringify(outcome)}`);
    assert.equal(outcome.refusal.error, 'launcher-arguments-invalid');
    assert.equal(outcome.refusal.argument, 'registration-key');
    assert.equal(outcome.refusal.problem, problem);
    assert.equal(outcome.refusal.input, input, what);
  }
});

// Spawns the bootstrap with `args` after its path, writes `written` to a standard input that stays open, and resolves with the exit code,
// the elapsed time and the refusal that the bootstrap printed last on standard error.
function bootstrapRefusal(t, bootstrap, cwd) {
  return (args, written) => new Promise(resolve => {
    const child = spawn(process.execPath, [bootstrap, ...args], { cwd, windowsHide: true });
    t.after(() => child.kill());
    const started = Date.now();
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), 20000);
    child.on('close', code => { clearTimeout(timer); resolve({ code, elapsed: Date.now() - started, refusal: stderr.trim() ? JSON.parse(stderr.trim().split('\n').at(-1)) : null }); });
    if (written) child.stdin.write(written);
  });
}

// Commitment 14: the cleanup guidance tells the user to keep every copy a registration starts from, so status names that copy for each
// registration, and for a pending one the copy that its interrupted setup would start.
test('status names the copy that each registration starts from', async t => {
  // Arrange
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  service.overrides.applyHooks = async () => { throw new Error('interrupted before hooks'); };
  await assert.rejects(service.setup({ host: 'claude', profile: value.profile }), /interrupted before hooks/);

  // Act
  const status = await service.status();

  // Assert
  const registered = status.registrations.find(entry => entry.key === setup.registration);
  const pending = status.registrations.find(entry => entry.key !== setup.registration);
  assert.equal(registered.baseBundle, service.registration(setup.registration).baseBundle);
  assert.equal(pending.pending.baseBundle, service.registration(pending.key).pending.baseBundle);
  const listed = new Set(status.bundles.map(bundle => bundle.key));
  for (const key of [registered.baseBundle, pending.pending.baseBundle]) assert.ok(listed.has(key), `status lists the copy ${key} among its bundles`);
});

test('preparation reports a bounded busy condition while a live owner holds the registration', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  service.registry(registry => {
    const registration = registry.get('registration', setup.registration);
    registry.put('registration', setup.registration, { ...registration, pending: { ...registration, ownerPid: process.pid, ownerToken: 'live-owner', remove: false, journal: null } });
  });
  // Pinned by preparation's own message: recovery has a sibling owner check that reports
  // the same code later, after native inspection has already been started.
  await assert.rejects(service.prepare({ host: 'codex', profile: value.profile, project: value.project, session: 'new', entry: 'ready' }), error => error.code === 'release-setup-busy' && /Another Nightshift preparation is still active/.test(error.message));
});

test('preparation refuses malformed and conflicting configuration before writing anything', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const key = registrationKey('codex', fs.realpathSync.native(value.profile));
  const locatorFile = path.join(value.profile, 'nightshift-resources.json');
  const request = { host: 'codex', profile: value.profile, project: value.project, session: 'new', entry: 'ready' };
  let writes = 0;
  service.overrides.applyHooks = async () => { writes++; };
  const locator = extra => fs.writeFileSync(locatorFile, JSON.stringify({ schema: 1, store: value.store, registration: key, bootstrap: path.join(value.store, BOOTSTRAP), state: 'registered', ...extra }));
  const refused = async (attempt, code, pattern) => {
    await assert.rejects(attempt(), error => error.code === code && pattern.test(error.message), `${code}: ${pattern}`);
    assert.equal(writes, 0, 'a refused preparation never writes host configuration');
  };

  // A request naming a registration other than the one the launcher authenticated.
  await refused(() => service.prepare({ ...request, registration: 'b'.repeat(64) }), 'configuration-conflict', /different registration/);

  // Locator shapes that must be preserved for explicit recovery rather than overwritten.
  locator({ state: 'unrecognized' });
  await refused(() => service.prepare(request), 'configuration-conflict', /unrecognized state/);
  // A v4 locator of another store names that store's one bootstrap path; only a 3.3.x locator is replaced.
  const another = path.join(value.root, 'another-store');
  locator({ store: another, bootstrap: path.join(another, BOOTSTRAP) });
  await refused(() => service.prepare(request), 'configuration-conflict', /points to a different installation/);
  locator({});
  await refused(() => service.prepare(request), 'configuration-conflict', /saved resources are missing/);
  assert.equal(fs.existsSync(path.join(value.store, 'registry.sqlite')), false, 'a conflicting locator never creates a store');

  // A registry that exists but records no registration for this locator.
  service.registry(() => {}, { create: true });
  await refused(() => service.prepare(request), 'configuration-conflict', /no matching saved registration/);
  fs.unlinkSync(locatorFile);

  // A registration whose recorded installation differs from the one requested.
  await service.setup({ host: 'codex', profile: value.profile });
  writes = 0;
  await refused(() => service.prepare({ ...request, pluginId: 'nightshift@another' }), 'configuration-conflict', /does not match the selected installation/);
});

// Writes the locator and store files that a 3.3.x installation leaves in the fixture's profile: its own store with a launcher under
// launchers/<hash>/.
function earlierInstallation(value) {
  const earlier = path.join(value.root, 'earlier-store');
  fs.mkdirSync(path.join(earlier, 'launchers', 'a'.repeat(64)), { recursive: true });
  const bootstrap = path.join(earlier, 'launchers', 'a'.repeat(64), 'bootstrap.js');
  fs.writeFileSync(bootstrap, '// 3.3.x bootstrap\n');
  fs.writeFileSync(path.join(earlier, 'registry.sqlite'), 'earlier registry bytes');
  const locatorFile = path.join(value.profile, 'nightshift-resources.json');
  const locator = { schema: 1, store: earlier, registration: 'b'.repeat(64), bootstrap, generation: 'c'.repeat(64), state: 'registered' };
  fs.writeFileSync(locatorFile, JSON.stringify(locator));

  return { earlier, bootstrap, locatorFile, locator };
}

for (const registryExists of [false, true]) {
  test(`preparation replaces a 3.3.x locator and its hooks and leaves the earlier store as it was${registryExists ? ' after another host created the v4 registry' : ''}`, async t => {
    // Arrange
    const value = fixture(t);
    const { earlier, bootstrap, locatorFile } = earlierInstallation(value);
    const { service } = simulatedService(value, packageCopy(value.root, '4.0.0'));
    const applied = [];
    service.overrides.applyHooks = async pending => { applied.push(pending); };
    if (registryExists) {
      const other = path.join(value.root, 'claude-profile');
      fs.mkdirSync(other);
      await service.setup({ host: 'claude', profile: other });
      applied.length = 0;
    }

    // Act
    const prepared = await service.prepare({ host: 'codex', profile: value.profile, project: value.project, session: 'new', entry: 'ready' });

    // Assert
    assert.equal(applied.length, 1);
    assert.equal(applied[0].replacesEarlier, true);
    const locator = JSON.parse(fs.readFileSync(locatorFile, 'utf8'));
    assert.equal(locator.store, service.store);
    assert.equal(locator.bootstrap, prepared.bootstrap);
    assert.equal(fs.readFileSync(path.join(earlier, 'registry.sqlite'), 'utf8'), 'earlier registry bytes');
    assert.equal(fs.readFileSync(bootstrap, 'utf8'), '// 3.3.x bootstrap\n');
  });
}

test('the launcher prepares under the v4 store when the profile\'s locator names a 3.3.x store', t => {
  // Arrange
  const value = fixture(t);
  const { locator } = earlierInstallation(value);
  const { requestStore } = require('../internal/releases/launcher');
  const { defaultStore } = require('../internal/releases/store-location');
  const v4 = { schema: 1, store: value.store, registration: 'b'.repeat(64), bootstrap: path.join(value.store, BOOTSTRAP), state: 'registered' };

  // Act
  const stores = { earlier: requestStore({}, {}, locator), v4: requestStore({}, {}, v4), none: requestStore({}, {}, null), named: requestStore({ store: value.store }, {}, locator) };

  // Assert
  assert.deepEqual(stores, { earlier: defaultStore(), v4: value.store, none: defaultStore(), named: value.store });
});

// A first setup that stops between creating registry.sqlite and committing its schema leaves version 0 with no tables. Any open
// initializes it, so ordinary preparation does not keep refusing; a version-0 file that holds tables is still refused.
test('a registry file that an interrupted first setup left is initialized by the next open, and one with tables is refused', t => {
  // Arrange
  const value = fixture(t);
  const empty = path.join(value.root, 'interrupted-store');
  fs.mkdirSync(empty, { recursive: true });
  new (require('node:sqlite').DatabaseSync)(path.join(empty, 'registry.sqlite')).close();
  const foreign = path.join(value.root, 'foreign-store');
  fs.mkdirSync(foreign, { recursive: true });
  const db = new (require('node:sqlite').DatabaseSync)(path.join(foreign, 'registry.sqlite'));
  db.exec('CREATE TABLE other (id TEXT)');
  db.close();

  // Act
  const registry = new Registry(empty);
  const version = registry.db.prepare('PRAGMA user_version').get().user_version;
  registry.close();

  // Assert
  assert.equal(version, 1, 'the next open initializes the empty registry');
  assert.throws(() => new Registry(foreign), { code: 'unsupported-release-store' });
});

// A 3.3.x registry uses the same protocol version as a v4 one, so a request that names the old store explicitly must still not open it
// as v4's own (commitment 17), whether its registration is this profile's or one that another profile left there, and also when an
// interrupted 3.3.x first setup left only its captured bundle and capture operation, or only the empty schema.
for (const owner of ['this profile', 'another profile', 'a captured bundle', 'an empty schema']) {
  const holding = owner.endsWith('profile') ? `${owner}'s registration` : `only ${owner}`;
  test(`setup and preparation refuse an explicit store that holds a 3.3.x registry with ${holding} and leave it unchanged`, async t => {
    // Arrange
    const value = fixture(t);
    const earlier = path.join(value.root, 'earlier-store');
    const launcher = path.join(earlier, 'launchers', 'a'.repeat(64), 'bootstrap.js');
    fs.mkdirSync(path.dirname(launcher), { recursive: true });
    fs.writeFileSync(launcher, '// 3.3.x bootstrap\n');
    let profile = value.profile;
    if (owner === 'another profile') {
      profile = path.join(value.root, 'another-profile');
      fs.mkdirSync(profile);
    }
    const key = registrationKey('codex', fs.realpathSync.native(profile));
    const registryFile = path.join(earlier, 'registry.sqlite');
    const db = new (require('node:sqlite').DatabaseSync)(registryFile);
    db.exec('CREATE TABLE records (kind TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(kind,key)); PRAGMA user_version=1;');
    const bundle = '00000000-0000-4000-8000-000000000000';
    if (owner === 'a captured bundle') {
      db.prepare('INSERT INTO records(kind,key,value) VALUES(?,?,?)').run('bundle', bundle, JSON.stringify({ schema: 1, key: bundle, identity: `3.3.58-${'d'.repeat(64)}`, manifestDigest: 'e'.repeat(64), root: path.join(earlier, 'bundles', bundle) }));
      db.prepare('INSERT INTO records(kind,key,value) VALUES(?,?,?)').run('operation', '11111111-1111-4111-8111-111111111111', JSON.stringify({ schema: 1, kind: 'capture', state: 'running', pid: 2147483646, bundle }));
    } else if (owner !== 'an empty schema') {
      db.prepare('INSERT INTO records(kind,key,value) VALUES(?,?,?)').run('registration', key, JSON.stringify({ schema: 1, key, host: 'codex', profile: fs.realpathSync.native(profile), pluginId: 'nightshift@astenlund', state: 'registered', bootstrap: launcher, bootstrapHash: 'b'.repeat(64), generation: 'c'.repeat(64), baseBundle: bundle }));
    }
    db.close();
    const bytes = fs.readFileSync(registryFile);
    const { service } = simulatedService({ ...value, store: earlier }, packageCopy(value.root, '4.0.0'));
    let writes = 0;
    service.overrides.applyHooks = async () => { writes++; };

    // Act and Assert
    await assert.rejects(service.setup({ host: 'codex', profile: value.profile, store: earlier }), { code: 'earlier-release-store' });
    await assert.rejects(service.prepare({ host: 'codex', profile: value.profile, project: value.project, session: 'new', entry: 'ready' }), { code: 'earlier-release-store' });
    assert.equal(writes, 0, 'no hooks are registered against the old store');
    assert.deepEqual(fs.readFileSync(registryFile), bytes);
    assert.equal(fs.existsSync(path.join(earlier, BOOTSTRAP)), false, 'no v4 bootstrap is published into the old store');
  });
}
