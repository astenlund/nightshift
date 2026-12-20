'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { activate, fixture, packageCopy, simulatedService } = require('./release-fixtures');
const { readRun } = require('../internal/releases/service');
const { storeFile } = require('../internal/runtime/store');

const EARLIER = '4.0.0';
const LATER = '4.0.1';
const agreement = { source: 'Fixture user', outcome: 'Leave work unfinished before an upgrade' };

function handoverRequest() {
  return { action: 'handover', handoverId: randomUUID(), authority: 'Explicit fixture handover', objective: 'Leave work unfinished', mechanism: { verified: true, kind: 'goal', evidence: 'Simulated fixture goal' }, tasks: [{ id: 'work', title: 'Work', agreement }] };
}

// Rewrites one saved delivery state in place, giving it the status and closure that the runtime's close action writes.
function rewriteRun(project, id, change) {
  const database = new DatabaseSync(storeFile(project, 'delivery'));
  try {
    const row = database.prepare('SELECT state FROM runs WHERE id=?').get(id);
    const state = JSON.parse(row.state);
    change(state);
    database.prepare('UPDATE runs SET state=? WHERE id=?').run(JSON.stringify(state), id);
  } finally { database.close(); }
}

function close(state) {
  state.closure = { authority: 'Fixture user approved closing', reason: 'Fixture obligations dropped', manifestHash: 'a'.repeat(64), approval: null, reconciledWorkers: [], previousStatus: state.status, previousRevision: state.revision, recordedAt: new Date().toISOString(), actor: { host: 'codex', session: 'owner' }, lostEvidence: [] };
  state.status = 'closed';
}

// A stopped delivery with an incomplete task, made on the earlier release by session `owner`, followed by an installed later release.
async function stoppedThenUpgraded(t) {
  const value = fixture(t);
  const { service, state: native } = simulatedService(value, packageCopy(value.root, EARLIER), EARLIER);
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  const call = async request => {
    const result = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request });
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  let run = await call(handoverRequest());
  run = await call({ action: 'hold', revision: run.revision, authority: 'Fixture user hold', reason: 'Pause before the upgrade' });
  assert.equal(run.status, 'stopped');
  assert.ok(readRun(value.project).tasks.some(task => task.status !== 'complete'));
  const owner = (await service.status()).sessions.find(session => session.session === 'owner');
  native.source = packageCopy(value.root, LATER);
  native.version = LATER;
  await service.setup({ host: 'codex', profile: value.profile });
  return { value, service, registration: setup.registration, run, oldBundle: owner.bundle, oldIdentity: owner.identity };
}

for (const variant of ['bound to an earlier release', 'without retained resources']) {
  test(`a closed current selection ${variant} admits a handover served by the installed release`, async t => {
    const { value, service, registration, run, oldIdentity } = await stoppedThenUpgraded(t);
    await activate(service, registration, value.project, 'fresh');
    const ready = await service.resolve(registration, { session: 'fresh', project: value.project, entry: 'ready' });
    assert.notEqual(ready.bundle.identity, oldIdentity);
    rewriteRun(value.project, run.id, state => {
      close(state);
      if (variant === 'without retained resources') { delete state.executionResources; delete state.resources; delete state.resourceMode; }
    });
    const admitted = await service.resolve(registration, { session: 'fresh', project: value.project, entry: 'runtime', request: handoverRequest() });
    assert.equal(admitted.bundle.identity, ready.bundle.identity);
    assert.equal(admitted.boundBy, null);
  });
}

test('the copy of a release that only a closed record used stays in the store after later operations', async t => {
  // Arrange: the stopped run made on the earlier release is closed, so no unfinished run uses that release any more.
  const { value, service, registration, run, oldBundle, oldIdentity } = await stoppedThenUpgraded(t);
  rewriteRun(value.project, run.id, close);
  const bundleRoot = (await service.status()).bundles.find(bundle => bundle.key === oldBundle).root;

  // Act: a later session works on the installed release.
  await activate(service, registration, value.project, 'later');
  const admitted = await service.resolve(registration, { session: 'later', project: value.project, entry: 'runtime', request: handoverRequest() });

  // Assert: the earlier copy is neither retired nor deleted.
  assert.notEqual(admitted.bundle.identity, oldIdentity);
  assert.ok((await service.status()).bundles.some(bundle => bundle.key === oldBundle && bundle.identity === oldIdentity));
  assert.equal(fs.existsSync(bundleRoot), true);
});
