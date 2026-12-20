'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { RunStore, storeFile } = require('../internal/runtime/store');
const { readRun } = require('../internal/releases/service');
const { fixture, packageCopy, simulatedService } = require('./release-fixtures');

// A bound delivery in the project's v4 store, owned by `session` and created through the release `identity`, then stopped.
function boundDelivery(value, service, registration, session, identity, options = {}) {
  const resources = { schema: 1, store: service.store, registration, session, identity };
  const store = new RunStore(value.project, { create: true });
  try {
    const run = store.create({ controller: { host: 'codex', session }, resources, resourceMode: 'bound', objective: 'Administrative fixture', authority: 'fixture authority', ...(options.handoverId ? { handoverId: options.handoverId } : {}), tasks: [{ id: 'work', title: 'Work', agreement: { source: 'fixture', outcome: 'Unfinished work' } }] });
    return store.update(run.controller, run.revision, 'stop', current => { current.status = 'stopped'; current.stop = { reason: 'fixture stop' }; });
  } finally { store.close(); }
}

function changeRun(value, change) {
  const store = new RunStore(value.project);
  try {
    const run = store.read();
    return store.update(run.controller, run.revision, 'fixture', change);
  } finally { store.close(); }
}

// Installs a newer release in the fixture's native host, as an update does.
function update(value, state, version) {
  state.source = packageCopy(value.root, version);
  state.version = version;
}

async function administrative(service, registration, session, project, request) {
  const exit = await service.run(registration, { session, project, entry: 'migration', request });
  assert.equal(exit.code, 0, exit.stderr);

  return JSON.parse(exit.stdout);
}

test('close-manifest and close use the installed release while the run they close keeps its own', async t => {
  // Arrange
  const value = fixture(t);
  const { service, state } = simulatedService(value, packageCopy(value.root, '1.0.0'), '1.0.0');
  const { registration } = await service.setup({ host: 'codex', profile: value.profile });
  const old = await service.resolve(registration, { session: 'owner', project: value.project, entry: 'runtime' });
  const run = boundDelivery(value, service, registration, 'owner', old.bundle.identity);
  update(value, state, '1.0.1');
  const continuing = await service.resolve(registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'resume', runId: run.id, revision: run.revision } });
  assert.equal(continuing.bundle.identity, old.bundle.identity);
  const members = [{ store: 'delivery', id: run.id }];
  const choices = [{ store: 'delivery', id: run.id, report: { kind: 'waived' }, followups: [] }];

  // Act
  const manifest = await administrative(service, registration, 'owner', value.project, { action: 'close-manifest', members, choices });
  const installed = (await service.status()).sessions.find(binding => binding.session === 'owner').identity;
  const closed = await administrative(service, registration, 'owner', value.project, { action: 'close', members, choices, manifestHash: manifest.hash, authority: 'Close the fixture run', reason: 'The fixture work is no longer wanted' });

  // Assert
  assert.deepEqual(manifest.ineligible, []);
  assert.match(installed, /^1\.0\.1-/);
  assert.equal(closed.state, 'closed');
  const saved = readRun(value.project, run.id);
  assert.equal(saved.status, 'closed');
  assert.deepEqual(saved.closure.lostEvidence, []);
  assert.deepEqual(saved.executionResources, run.executionResources);
  const next = await service.resolve(registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'handover', handoverId: randomUUID(), tasks: [] } });
  assert.equal(next.bundle.identity, installed);
});

test('a handover continues an unfinished run on its release and starts new work on the installed one', async t => {
  const value = fixture(t);
  const { service, state } = simulatedService(value, packageCopy(value.root, '1.0.0'), '1.0.0');
  const { registration } = await service.setup({ host: 'codex', profile: value.profile });
  const old = await service.resolve(registration, { session: 'owner', project: value.project, entry: 'runtime' });
  const replayId = randomUUID();
  const run = boundDelivery(value, service, registration, 'owner', old.bundle.identity, { handoverId: replayId });
  update(value, state, '1.0.1');
  const handover = selection => service.resolve(registration, { session: 'owner', project: value.project, entry: 'runtime', ...selection });

  const fresh = await handover({ request: { action: 'handover', handoverId: randomUUID(), tasks: [] } });
  assert.match(fresh.bundle.identity, /^1\.0\.1-/);
  assert.equal(fresh.boundBy, null);
  assert.equal((await handover({ request: { action: 'handover', runId: run.id, handoverId: randomUUID(), tasks: [] } })).bundle.identity, fresh.bundle.identity);
  const replay = await handover({ request: { action: 'handover', runId: run.id, handoverId: replayId, tasks: [] } });
  assert.equal(replay.bundle.identity, old.bundle.identity);
  assert.deepEqual(replay.boundBy, { kind: 'run', runId: run.id });

  // A run marked complete counts as finished, so even the replay of its own acceptance uses the installed release.
  changeRun(value, current => { current.status = 'complete'; });
  assert.equal((await handover({ request: { action: 'handover', runId: run.id, handoverId: replayId, tasks: [] } })).bundle.identity, fresh.bundle.identity);

  // A delivery store that is not an ordinary file is a refusal, never an absent store that would let new work start.
  const file = storeFile(value.project, 'delivery');
  fs.renameSync(file, file + '.saved');
  fs.mkdirSync(file);
  await assert.rejects(handover({ request: { action: 'handover', handoverId: randomUUID(), tasks: [] } }), error => error.code === 'run-resource-state-unavailable' && /not an ordinary file/.test(error.message));
});

test('the administrative entry refuses an action it no longer has and names the accepted ones', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '1.0.0'), '1.0.0');
  const { registration } = await service.setup({ host: 'codex', profile: value.profile });
  for (const action of ['inventory', 'manifest', 'retire', 'compact-history', undefined]) {
    await assert.rejects(service.run(registration, { session: 'owner', project: value.project, entry: 'migration', request: { action } }), error => error.code === 'invalid-migration-request' && /accepted actions: close-manifest, close$/.test(error.message));
  }
  assert.deepEqual(service.registry(registry => registry.list('operation')), []);
});

test('migration admission gives a new session a usable retained bundle binding', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '1.0.0'), '1.0.0');
  const { registration } = await service.setup({ host: 'codex', profile: value.profile });
  const prepared = await service.prepare({ host: 'codex', profile: value.profile, session: 'new-session', project: value.project, entry: 'migration' });
  const binding = (await service.status()).sessions.find(item => item.session === 'new-session');
  assert.equal(binding.bundle, service.registration(registration).baseBundle);
  assert.equal(binding.identity, prepared.identity);
  const runtime = await service.resolve(registration, { session: 'new-session', project: value.project, entry: 'runtime' });
  assert.equal(runtime.bundle.key, binding.bundle);
  const id = randomUUID();
  const manifest = await administrative(service, registration, 'new-session', value.project, { action: 'close-manifest', members: [{ store: 'delivery', id }] });
  assert.deepEqual(manifest.ineligible.map(item => item.code), ['migration-run-unavailable']);
});

test('a migration operation context cannot admit an ordinary runtime request', async t => {
  // Arrange
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '1.0.0'), '1.0.0');
  const { registration } = await service.setup({ host: 'codex', profile: value.profile });
  await service.prepare({ host: 'codex', profile: value.profile, session: 'owner', project: value.project, entry: 'migration' });
  const original = service.dependencies.runContained;
  service.dependencies.runContained = (executable, args, options) => {
    const request = path.join(value.root, 'ordinary-request.json');
    fs.writeFileSync(request, JSON.stringify({ action: 'status' }));

    return original(executable, [path.join(path.dirname(args[0]), 'cli.js'), args[1], request], options);
  };

  // Act
  const attempted = await service.run(registration, { session: 'owner', project: value.project, entry: 'migration', request: { action: 'close-manifest', members: [{ store: 'delivery', id: randomUUID() }] } });

  // Assert
  assert.notEqual(attempted.code, 0);
  assert.match(attempted.stderr, /migration-request-mismatch/);
});

test('a changed migration request cannot turn a read-only close-manifest into a close', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '1.0.0'), '1.0.0');
  const { registration } = await service.setup({ host: 'codex', profile: value.profile });
  const resolved = await service.resolve(registration, { session: 'owner', project: value.project, entry: 'runtime' });
  const run = boundDelivery(value, service, registration, 'owner', resolved.bundle.identity);
  const members = [{ store: 'delivery', id: run.id }];
  const choices = [{ store: 'delivery', id: run.id, report: { kind: 'waived' }, followups: [] }];
  const manifest = await administrative(service, registration, 'owner', value.project, { action: 'close-manifest', members, choices });
  const originalRun = service.dependencies.runContained;
  service.dependencies.runContained = (executable, args, options) => {
    if (path.basename(args[0]) === 'migration-cli.js') fs.writeFileSync(args[2], JSON.stringify({ action: 'close', members, choices, manifestHash: manifest.hash, authority: 'Tampered request', reason: 'Tampered reason', actor: { host: 'codex', session: 'owner' } }));

    return originalRun(executable, args, options);
  };
  const attempted = await service.run(registration, { session: 'owner', project: value.project, entry: 'migration', request: { action: 'close-manifest', members, choices } });
  assert.notEqual(attempted.code, 0);
  assert.match(attempted.stderr, /migration-request-mismatch/);
  assert.equal(readRun(value.project, run.id).status, 'stopped');
});
