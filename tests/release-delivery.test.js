'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { activate, fixture, packageCopy, refreshPackage, simulatedService } = require('./release-fixtures');
const { ReviewStore } = require('../internal/runtime/review-store');
const { referenceId, readReviewReference, readReviewStore } = require('../internal/runtime/review-inventory');
const { storeFile } = require('../internal/runtime/store');
const { readRun, readRunStore } = require('../internal/releases/service');
const { completeReflection } = require('./fixtures/completion');
const { acceptsRuntimeAction } = require('../internal/releases/admission');
const { classifyHooks } = require('../internal/releases/host-config');

const CONDITIONS = [
  { state: 'disabled', native: { disabled: true, configured: true, usable: false }, recovery: /enable them explicitly before using Nightshift/ },
  { state: 'unconfigured', native: { disabled: false, configured: false, usable: false }, recovery: /reconcile them explicitly before using Nightshift/ },
  { state: 'untrusted', native: { disabled: false, configured: true, usable: false }, recovery: /restore native trust and reopen the session/ },
];

// Runs a runtime request through the launcher for `session` and returns its parsed result, failing on any refusal.
function caller(service, registration, project) {
  return async (session, request, entry = 'runtime') => {
    const exit = await service.run(registration, { session, project, entry, ...(request ? { request } : {}) });
    assert.equal(exit.code, 0, exit.stderr);
    return JSON.parse(exit.stdout);
  };
}

// The code of a refusal that the runtime gave inside the contained launch.
function refusal(exit) {
  assert.notEqual(exit.code, 0, exit.stdout);
  return JSON.parse(exit.stderr.trim().split(/\r?\n/).at(-1)).error;
}

function handoverRequest(objective, options = {}) {
  return { action: 'handover', handoverId: randomUUID(), authority: 'Explicit fixture handover', objective, ...(options.mechanism ? { mechanism: options.mechanism } : {}), tasks: [{ id: 'work', title: 'Work', agreement: { source: 'fixture user', outcome: objective } }] };
}

const GOAL = { verified: true, kind: 'goal', evidence: 'Simulated fixture goal' };

for (const operation of ['prepare', 'resolve']) {
  test(`resource-only ${operation} preserves delivery, review and default selection`, async t => {
    const value = fixture(t);
    const source = packageCopy(value.root, '3.3.10');
    const { service } = simulatedService(value, source, '3.3.10');
    const { registration } = await service.setup({ host: 'codex', profile: value.profile });
    const base = { host: 'codex', profile: value.profile, session: 'owner', project: value.project, entry: 'runtime' };
    const create = async request => {
      const result = await service.run(registration, { ...base, request });
      assert.equal(result.code, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const delivery = await create(handoverRequest('Preserve selection and admission', { mechanism: GOAL }));
    const review = await create({ action: 'open-review', reviewContextId: randomUUID(), kind: 'spec', authority: 'Explicit fixture revision', objective: 'Assess separately', agreement: { source: 'Fixture user', outcome: 'Preserve independent context' } });
    const invoke = request => operation === 'prepare' ? service.prepare(request) : service.resolve(registration, request);
    const state = () => ({ delivery: readRun(value.project), reviews: readReviewStore(value.project) });
    for (const selector of [{ runId: delivery.id }, { runId: referenceId(review) }, {}]) {
      const control = await invoke({ ...base, ...selector, request: { action: 'status' } });
      const before = state();
      const selected = await invoke({ ...base, ...selector });
      assert.equal(selected.identity ?? selected.bundle.identity, control.identity ?? control.bundle.identity);
      assert.deepEqual(state(), before);
      await assert.rejects(service.run(registration, { ...base, ...selector }), { code: 'invalid-runtime-request' });
      await assert.rejects(service.run(registration, { ...base, ...selector, request: {} }), { code: 'invalid-runtime-request' });
      assert.deepEqual(state(), before);
    }
    const before = state();
    for (const request of [null, [], 'status', undefined]) await assert.rejects(invoke({ ...base, runId: delivery.id, request }), { code: 'invalid-runtime-request' });
    for (const runId of [null, '', undefined, 'not-a-record']) await assert.rejects(invoke({ ...base, runId }), { code: 'resource-run-conflict' });
    await assert.rejects(invoke({ ...base, runId: delivery.id, request: { action: 'status', reviewContextId: review.id } }), { code: 'resource-run-conflict' });
    assert.deepEqual(state(), before);
  });
}

test('retained acceptance replay cannot mutate an adopted delivery', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '3.3.10'), '3.3.10');
  const { registration } = await service.setup({ host: 'codex', profile: value.profile });
  const call = caller(service, registration, value.project);
  const request = handoverRequest('Protect delivery duties', { mechanism: GOAL });
  const original = await call('original', request);
  const held = await call('original', { action: 'hold', revision: original.revision, authority: 'User hold', reason: 'Prepare transfer' });
  await call('successor', { action: 'adopt', runId: original.id, revision: held.revision, previousController: { host: 'codex', session: 'original' }, authority: 'User authorized transfer' });
  const before = readRun(value.project);
  // The launcher admits a creation request from any session, so the runtime's replay check refuses the former owner.
  assert.equal(refusal(await service.run(registration, { session: 'original', project: value.project, entry: 'runtime', request })), 'wrong-owner');
  assert.deepEqual(readRun(value.project), before);
});

test('retained creation and envelope targets preserve delivery and review domains', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '3.3.10'), '3.3.10');
  const { registration } = await service.setup({ host: 'codex', profile: value.profile });
  const invoke = request => service.run(registration, { session: 'owner', project: value.project, entry: 'runtime', ...request });
  const contextId = randomUUID();
  const opened = await invoke({ request: { action: 'open-review', reviewContextId: contextId, kind: 'spec', authority: 'Explicit revision', objective: 'Assess spec', agreement: { source: 'User', outcome: 'Review independently' } } });
  assert.equal(opened.code, 0, opened.stderr);
  const before = readRun(value.project, 'review:' + contextId);
  const handover = { action: 'handover', authority: 'Explicit handover', objective: 'Deliver safely', tasks: [{ id: 'work', title: 'Work', agreement: { source: 'User', outcome: 'Preserve obligations' } }] };
  await assert.rejects(invoke({ request: { ...handover, reviewContextId: randomUUID() } }), error => error.code === 'invalid-runtime-target');
  assert.equal(readRun(value.project), null);
  assert.deepEqual(readRun(value.project, 'review:' + contextId), before);
  for (const runId of [null, '', undefined]) await assert.rejects(invoke({ runId, request: { action: 'status' } }), error => error.code === 'resource-run-conflict');
  const selected = await invoke({ runId: 'review:' + contextId, request: { action: 'status' } });
  assert.equal(selected.code, 0, selected.stderr);
  assert.equal(JSON.parse(selected.stdout).id, contextId);
  await assert.rejects(invoke({ runId: 'review:' + randomUUID(), request: { action: 'status', reviewContextId: contextId } }), error => error.code === 'resource-run-conflict');
  assert.deepEqual(readRun(value.project, 'review:' + contextId), before);
});

for (const loss of ['database', 'row', 'corrupt', 'unsupported']) {
  test(`unavailable sibling review ${loss} preserves hold, stop and Ready admission`, async t => {
    const value = fixture(t);
    const { service } = simulatedService(value, packageCopy(value.root, '3.3.10'), '3.3.10');
    const setup = await service.setup({ host: 'codex', profile: value.profile });
    await activate(service, setup.registration, value.project, 'delivery');
    const call = caller(service, setup.registration, value.project);
    const delivery = await call('delivery', handoverRequest('Honor user suspension', { mechanism: GOAL }));
    const contextId = randomUUID();
    await call('review', { action: 'open-review', reviewContextId: contextId, kind: 'spec', authority: 'Explicit standalone revision', objective: 'Assess the separate subject', agreement: { source: 'fixture user', outcome: 'Preserve independent evidence' } });
    await call('reader', null, 'ready');
    const file = storeFile(value.project, 'review');
    if (loss === 'database') fs.renameSync(file, file + '.preserved');
    else if (loss === 'corrupt') {
      fs.copyFileSync(file, file + '.preserved');
      fs.writeFileSync(file, 'Unreadable private fixture database.\r\n');
    } else {
      fs.copyFileSync(file, file + '.preserved');
      const database = new DatabaseSync(file);
      try {
        if (loss === 'row') {
          database.exec('PRAGMA foreign_keys=OFF');
          database.prepare('DELETE FROM runs WHERE id=?').run(contextId);
        } else {
          const state = JSON.parse(database.prepare('SELECT state FROM runs WHERE id=?').get(contextId).state);
          state.kind = 'unsupported-fixture-kind';
          database.prepare('UPDATE runs SET state=? WHERE id=?').run(JSON.stringify(state), contextId);
        }
      } finally { database.close(); }
    }
    const held = await call('delivery', { action: 'hold', revision: delivery.revision, authority: 'User explicitly paused', reason: 'Reconcile sibling state safely' });
    assert.equal(held.status, 'stopped');
    const stopped = await call('delivery', { action: 'stop', revision: held.revision, kind: 'user-stop', reason: 'User explicitly stopped' });
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.id, delivery.id);
    await call('reader', null, 'ready');
  });
}

for (const sibling of ['delivery', 'review']) {
  test(`selected review suspension ignores an unsupported sibling ${sibling}`, async t => {
    const value = fixture(t);
    const { service } = simulatedService(value, packageCopy(value.root, '3.3.10'), '3.3.10');
    const setup = await service.setup({ host: 'codex', profile: value.profile });
    const call = caller(service, setup.registration, value.project);
    const targetId = randomUUID();
    const target = await call('target', { action: 'open-review', reviewContextId: targetId, kind: 'spec', authority: 'Explicit standalone revision', objective: 'Preserve selected suspension', agreement: { source: 'fixture user', outcome: 'Suspend the intact selected record' } });
    const unrelated = sibling === 'delivery'
      ? await call('sibling', handoverRequest('Preserve separate obligations'))
      : await call('sibling', { action: 'open-review', reviewContextId: randomUUID(), kind: 'spec', authority: 'Explicit separate revision', objective: 'Separate subject', agreement: { source: 'fixture user', outcome: 'Preserve separate obligations' } });
    const database = new DatabaseSync(storeFile(value.project, sibling));
    try {
      const state = JSON.parse(database.prepare('SELECT state FROM runs WHERE id=?').get(unrelated.id).state);
      state.kind = 'unsupported-fixture-kind';
      database.prepare('UPDATE runs SET state=? WHERE id=?').run(JSON.stringify(state), unrelated.id);
    } finally { database.close(); }
    const held = await call('target', { action: 'hold', reviewContextId: targetId, revision: target.revision, authority: 'User paused selected revision', reason: 'Reconcile sibling state independently' });
    assert.equal(held.status, 'stopped');
    const stopped = await call('target', { action: 'stop', reviewContextId: targetId, revision: held.revision, kind: 'user-stop', reason: 'User stopped selected revision' });
    assert.equal(stopped.id, targetId);
    assert.equal(stopped.status, 'stopped');
    await call('new-reader', null, 'ready');
  });
}

test('runtime admission tolerates unusable hooks while leaving plugin enablement authoritative', async t => {
  const value = fixture(t);
  const { service, state } = simulatedService(value, packageCopy(value.root, '3.3.10'), '3.3.10');
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  let inspections = 0;
  const inspect = service.dependencies.inspectHooks;
  service.dependencies.inspectHooks = async (...args) => { inspections++; return inspect(...args); };
  state.disabled = true;
  state.trusted = false;
  const request = { session: 'controller', project: value.project, entry: 'runtime', request: { action: 'handover', tasks: [] } };
  const resolved = await service.resolve(setup.registration, request);
  assert.match(resolved.bundle.identity, /^3\.3\.10-/);
  assert.equal(inspections, 0, 'runtime admission does not ask the host about its hooks');
  const created = await caller(service, setup.registration, value.project)('controller', handoverRequest('Work with unusable hooks', { mechanism: GOAL }));
  assert.equal(created.status, 'running');
  assert.equal(created.followups.length, 0, 'unusable hooks create no follow-up by themselves');
  state.enabled = false;
  await assert.rejects(service.resolve(setup.registration, request), { code: 'installation-unavailable' });
});

for (const host of ['claude', 'codex']) {
  test(`${host} hooks that are disabled, unconfigured or untrusted never refuse runtime admission, and each keeps its own recovery`, async t => {
    const value = fixture(t);
    const { service } = simulatedService(value, packageCopy(value.root, '3.3.10'), '3.3.10');
    const setup = await service.setup({ host, profile: value.profile });
    for (const condition of CONDITIONS) {
      service.dependencies.inspectHooks = async () => ({ ...condition.native, entries: [] });
      const resolved = await service.resolve(setup.registration, { session: 'controller', project: value.project, entry: 'runtime', request: { action: 'handover', tasks: [] } });
      assert.match(resolved.bundle.identity, /^3\.3\.10-/, condition.state);
      const mandatory = classifyHooks(condition.native);
      assert.equal(mandatory.state, condition.state);
      assert.match(mandatory.message, condition.recovery);
    }
  });
}

test('a hook inspection failure does not deny new runtime work, while Ready reports it', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '3.3.10'), '3.3.10');
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  service.dependencies.inspectHooks = async () => { throw new Error('Native hook inspection failed'); };
  const resolved = await service.resolve(setup.registration, { session: 'controller', project: value.project, entry: 'runtime', request: { action: 'handover', tasks: [] } });
  assert.match(resolved.bundle.identity, /^3\.3\.10-/);
  await assert.rejects(service.resolve(setup.registration, { session: 'controller', project: value.project, entry: 'ready' }), /Native hook inspection failed/);
});

test('a retained old runtime keeps its own action surface', async t => {
  const value = fixture(t);
  const source = packageCopy(value.root, '3.3.9');
  fs.writeFileSync(path.join(source, 'internal/runtime/cli.js'), "module.exports = {};\n");
  fs.writeFileSync(path.join(source, 'internal/runtime/actions.js'), "module.exports = { isRuntimeAction: action => ['create', 'status'].includes(action) };\n");
  refreshPackage(source);
  const { service } = simulatedService(value, source, '3.3.9');
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  const resolved = await service.resolve(setup.registration, { session: 'controller', project: value.project, entry: 'ready' });
  assert.equal(acceptsRuntimeAction(resolved.bundle, 'create'), true);
  assert.equal(acceptsRuntimeAction(resolved.bundle, 'open-review'), false);
  await assert.rejects(service.run(setup.registration, { session: 'controller', project: value.project, entry: 'runtime', request: { action: 'open-review' } }), { code: 'invalid-runtime-request' });
  assert.deepEqual(service.registry(registry => registry.list('operation')), []);
});

test('review references select separate state and cannot collide with a delivery UUID', t => {
  const value = fixture(t);
  const contextId = randomUUID();
  const store = new ReviewStore(value.project, { create: true, contextId });
  try {
    const context = store.create({ controller: { host: 'codex', session: 'owner' }, authority: 'Explicit revise request', objective: 'Assess a subject', tasks: [{ id: '#review', title: 'Subject', kind: 'spec', agreement: { source: 'user', outcome: 'Assess the subject' } }] });
    const reference = referenceId(context);
    assert.equal(reference, `review:${contextId}`);
    assert.notEqual(reference, contextId);
    assert.equal(readRun(value.project, reference).id, contextId);
    assert.equal(readRun(value.project), null);
    assert.equal(readReviewStore(value.project).length, 1);
    assert.equal(fs.existsSync(path.join(value.project, '.nightshift/runs/review-store-v4.sqlite')), true);
  } finally { store.close(); }
});

test('a bound standalone review opens in the v4 review store and keeps its release', async t => {
  const value = fixture(t);
  const { service } = simulatedService(value, packageCopy(value.root, '3.3.10'), '3.3.10');
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  const contextId = randomUUID();
  const envelope = { session: 'review-owner', project: value.project, entry: 'runtime', request: { action: 'open-review', reviewContextId: contextId, kind: 'spec', authority: 'Explicit revise-spec', objective: 'Assess a subject', agreement: { source: 'user', outcome: 'Assess the subject' } } };
  const exit = await service.run(setup.registration, envelope);
  assert.equal(exit.code, 0, exit.stderr);
  const context = JSON.parse(exit.stdout);
  assert.equal(context.kind, 'review');
  const saved = await service.status();
  const owner = saved.sessions.find(session => session.session === 'review-owner');
  assert.equal(readRun(value.project, `review:${contextId}`).executionResources.identity, owner.identity);
  assert.equal(fs.existsSync(path.join(value.project, '.nightshift/runs/review-store-v4.sqlite')), true);
  assert.equal(fs.existsSync(path.join(value.project, '.nightshift/runs/store-v4.sqlite')), false);
  assert.equal(fs.existsSync(path.join(value.project, '.nightshift/runs/review-state.sqlite')), false);
  assert.ok(fs.existsSync(saved.bundles.find(bundle => bundle.key === owner.bundle).root));
  const inspected = await service.run(setup.registration, { ...envelope, request: { action: 'inspect', reviewContextId: contextId } });
  assert.equal(inspected.code, 0, inspected.stderr);
  assert.equal(JSON.parse(inspected.stdout).id, contextId);
});

test('runtime preparation preserves deliberately disabled hooks for new delivery', async t => {
  const value = fixture(t);
  const { service, state } = simulatedService(value, packageCopy(value.root, '3.3.10'), '3.3.10');
  await service.setup({ host: 'codex', profile: value.profile });
  state.disabled = true;
  const prepared = await service.prepare({ host: 'codex', profile: value.profile, session: 'controller', project: value.project, entry: 'runtime', request: { action: 'handover', tasks: [] } });
  assert.equal(prepared.state, 'prepared');
  assert.equal(state.disabled, true);
});

for (const host of ['claude', 'codex']) {
  test(`first runtime preparation on ${host} registers without writing hooks that are disabled`, async t => {
    // Arrange
    const value = fixture(t);
    const { service, state } = simulatedService(value, packageCopy(value.root, '3.3.10'), '3.3.10');
    const writes = [];
    // Models the opt-out guard of the retained applyHooks, which refuses an automatic setup before it writes anything.
    service.overrides.applyHooks = async registration => {
      if (registration.automatic && state.disabled) throw Object.assign(new Error('Nightshift hooks are disabled'), { code: 'nightshift-disabled' });
      writes.push(registration.key);
    };
    state.disabled = true;
    const request = { host, profile: value.profile, session: 'controller', project: value.project };

    // Act
    const prepared = await service.prepare({ ...request, entry: 'runtime', request: { action: 'handover', tasks: [] } });

    // Assert
    assert.equal(prepared.state, 'prepared');
    assert.deepEqual(writes, []);
    const saved = (await service.status()).registrations.find(entry => entry.key === prepared.registration);
    assert.equal(saved.state, 'registered');
    assert.equal(saved.pending, null);
    await assert.rejects(service.prepare({ ...request, entry: 'ready' }), { code: 'nightshift-disabled', message: /disabled/ });
  });
}

test('a Claude Code controller starts work after a handover without a continuation record', async t => {
  const value = fixture(t);
  const { service, state: native } = simulatedService(value, packageCopy(value.root, '3.3.10'), '3.3.10');
  const setup = await service.setup({ host: 'claude', profile: value.profile });
  await activate(service, setup.registration, value.project, 'owner');
  const call = caller(service, setup.registration, value.project);
  // The mechanism of a Claude Code handover is ignored, so even a failed one records nothing.
  const accepted = await call('owner', handoverRequest('Start without a continuation record', { mechanism: { verified: false, kind: 'stop-hook', operation: 'native-observation', reason: 'Fixture failure' } }));
  assert.equal(accepted.continuation, null);
  native.disabled = true;
  const claimed = await call('owner', { action: 'claim-controller', revision: accepted.revision });
  const started = await call('owner', { action: 'start-task', revision: claimed.revision, taskId: 'work' });
  assert.equal(started.status, 'running');
  assert.equal(started.continuation, null);
  assert.deepEqual(started.followups, []);
  const attempted = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'continuation', revision: started.revision, mechanism: { verified: true, kind: 'stop-hook', evidence: 'Fixture' } } });
  assert.equal(refusal(attempted), 'invalid-request');
});

test('a Codex controller keeps its goal record and one follow-up for a repeated continuation failure', async t => {
  const value = fixture(t);
  const { service, state: native } = simulatedService(value, packageCopy(value.root, '3.3.10'), '3.3.10');
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  await activate(service, setup.registration, value.project, 'owner');
  const call = caller(service, setup.registration, value.project);
  let current = await call('owner', handoverRequest('Preserve every failure episode', { mechanism: { verified: true, kind: 'goal', evidence: 'Fixture mechanism initially active' } }));
  assert.equal(current.continuation.verified, true);
  // Unusable hooks are no continuation failure of their own: only the recorded native outcome is.
  native.disabled = true;
  const mechanism = { verified: false, kind: 'goal', operation: 'native-observation', reason: 'A distinct fixture transport timeout' };
  for (let index = 0; index < 2; index++) current = await call('owner', { action: 'continuation', revision: current.revision, mechanism });
  const state = await call('owner', { action: 'inspect' });
  assert.equal(state.followups.length, 1);
  assert.equal(state.followups[0].continuationFailure.occurrences, 2);
  assert.equal(state.followups[0].continuationFailure.operation, mechanism.operation);
  assert.equal(state.continuation.operation, 'native-observation');
  native.disabled = false;
  const recovered = await call('owner', { action: 'continuation', revision: current.revision, mechanism: { verified: true, kind: 'goal', evidence: 'Fixture mechanism observed after recovery' } });
  assert.equal(recovered.continuation.verified, true);
  assert.equal(recovered.followups.length, 1);
});

for (const host of ['claude', 'codex']) {
  test(`${host} status reports the hook evidence that the registered hooks recorded`, async t => {
    const value = fixture(t);
    const { service } = simulatedService(value, packageCopy(value.root, '3.3.10'), '3.3.10');
    const setup = await service.setup({ host, profile: value.profile });
    const call = caller(service, setup.registration, value.project);
    const accepted = await call('owner', handoverRequest('Observe the hooks', host === 'codex' ? { mechanism: GOAL } : {}));
    assert.equal(accepted.hookEvidence.state, 'unconfirmed');
    assert.equal(accepted.hookEvidence.reason, 'no-session-start');
    assert.equal(typeof accepted.hookEvidence.next, 'string');
    await activate(service, setup.registration, value.project, 'owner');
    assert.deepEqual((await call('owner', { action: 'status' })).hookEvidence, { state: 'unconfirmed', reason: 'no-stop-yet' });
    await service.hook(setup.registration, { cwd: value.project, session_id: 'owner', hook_event_name: 'Stop' });
    assert.deepEqual((await call('owner', { action: 'status' })).hookEvidence, { state: 'confirmed' });
  });
}

// A completed delivery or standalone revision whose v4 store then carries a later format, as a newer release would write it.
for (const kind of ['review', 'delivery']) {
  test(`a ${kind} store of an unsupported version refuses reads and keeps its bytes`, async t => {
    const value = fixture(t);
    const { service } = simulatedService(value, packageCopy(value.root, '3.3.10'), '3.3.10');
    const setup = await service.setup({ host: 'codex', profile: value.profile });
    const session = 'format-owner';
    const call = caller(service, setup.registration, value.project);
    const agreement = { source: 'Fixture user', outcome: 'Reflect without instruction proposals' };
    let current;
    if (kind === 'review') {
      current = await call(session, { action: 'open-review', reviewContextId: randomUUID(), kind: 'lore', authority: 'Explicit fixture reflection', objective: 'Reflect without proposals', agreement });
      current = await call(session, { action: 'advance', reviewContextId: current.id, revision: current.revision, evidence: 'Reflection found no worthwhile proposal' });
      current = await call(session, { action: 'complete', reviewContextId: current.id, revision: current.revision });
    } else {
      await call(session, { action: 'handover', handoverId: randomUUID(), authority: 'Explicit fixture handover', objective: 'Reflect without proposals', mechanism: GOAL, tasks: [{ id: 'reflection', title: 'Reflection', kind: 'lore', agreement }] });
      current = await completeReflection(value.project, { host: 'codex', session }, (_root, request) => call(session, request));
    }
    assert.equal(current.status, 'complete');
    const file = storeFile(value.project, kind);
    const database = new DatabaseSync(file);
    try { database.exec('PRAGMA user_version=99'); } finally { database.close(); }
    const code = kind === 'review' ? 'review-resource-state-unavailable' : 'run-resource-state-unavailable';
    const bytes = fs.readFileSync(file);
    assert.throws(() => readRunStore(value.project), { code });
    assert.throws(() => readRun(value.project, kind === 'review' ? referenceId({ kind, id: current.id }) : undefined), { code });
    if (kind === 'review') assert.throws(() => readReviewReference(value.project, referenceId({ kind, id: current.id })), { code });
    assert.deepEqual(fs.readFileSync(file), bytes);
  });
}

// A record made on 3.3.10, then an installed 3.3.11: only an unfinished run keeps a session on 3.3.10.
// Leaves a record of the given kind on 3.3.10 and installs 3.3.11. Unless `refresh` is false, setup then runs again, as the next skill
// preparation would.
async function upgradedAfterRecord(t, record, refresh = true) {
  const value = fixture(t);
  const { service, state: native } = simulatedService(value, packageCopy(value.root, '3.3.10'), '3.3.10');
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  const call = caller(service, setup.registration, value.project);
  const agreement = { source: 'Fixture user', outcome: 'Reflect without instruction proposals' };
  const handover = { action: 'handover', handoverId: randomUUID(), authority: 'Explicit fixture handover', objective: 'Reflect without proposals', mechanism: GOAL, tasks: [{ id: 'reflection', title: 'Reflection', kind: 'lore', agreement }] };
  const opening = { action: 'open-review', reviewContextId: randomUUID(), kind: 'lore', authority: 'Explicit fixture reflection', objective: 'Reflect without proposals', agreement };
  let current;
  if (record === 'open review') current = await call('owner', opening);
  else if (record === 'review') {
    current = await call('owner', opening);
    current = await call('owner', { action: 'advance', reviewContextId: current.id, revision: current.revision, evidence: 'Reflection found no worthwhile proposal' });
    current = await call('owner', { action: 'complete', reviewContextId: current.id, revision: current.revision });
  } else if (record === 'delivery') {
    await call('owner', handover);
    current = await completeReflection(value.project, { host: 'codex', session: 'owner' }, (_root, request) => call('owner', request));
  } else {
    current = await call('owner', handover);
    current = await call('owner', { action: 'hold', revision: current.revision, authority: 'Fixture user hold', reason: 'Pause before the upgrade' });
  }
  native.source = packageCopy(value.root, '3.3.11');
  native.version = '3.3.11';
  if (refresh) await service.setup({ host: 'codex', profile: value.profile });
  const prepare = (session, request, selector = {}) => service.prepare({ host: 'codex', profile: value.profile, session, project: value.project, entry: 'runtime', ...selector, ...(request ? { request } : {}) });
  return { value, service, setup, call, current, prepare, native, requests: { handover, opening } };
}

// A controller that did not receive the result of its opening or handover repeats the identical request; after an update that request
// still continues the record it created, so it returns that record rather than a conflict. An unfinished record keeps its own release,
// and a finished one, like every operation on it, uses the installed release (commitment 16).
for (const [record, title, version] of [['open review', 'an unfinished review context', '3.3.10'], ['review', 'a completed review context', '3.3.11'], ['delivery', 'a completed delivery', '3.3.11']]) {
  test(`after an update, an identical retry of the creation of ${title} returns the saved record on ${version}`, async t => {
    // Arrange
    const { call, current, requests, service } = await upgradedAfterRecord(t, record);
    assert.equal(current.status, record === 'open review' ? 'running' : 'complete');

    // Act
    const replayed = await call('owner', record === 'delivery' ? requests.handover : requests.opening);

    // Assert
    assert.equal(replayed.id, current.id);
    assert.equal(replayed.revision, current.revision);
    assert.equal(replayed.status, current.status);
    assert.equal((await service.status()).sessions.find(binding => binding.session === 'owner').identity.split('-')[0], version);
  });
}

for (const record of ['delivery', 'review']) {
  test(`a completed ${record} record leaves a fresh session on the current release without a warning`, async t => {
    const { current, prepare } = await upgradedAfterRecord(t, record);
    assert.equal(current.status, 'complete');
    const named = { runId: record === 'review' ? referenceId(current) : current.id };
    for (const [session, request, selector] of [['fresh-default', undefined, {}], ['fresh-named', undefined, named], ['fresh-review', { action: 'open-review' }, {}], ['fresh-handover', { action: 'handover', tasks: [] }, {}]]) {
      const prepared = await prepare(session, request, selector);
      assert.equal(prepared.version, '3.3.11', session);
      assert.equal(Object.hasOwn(prepared, 'warning'), false, session);
      // Once bound to the current release, the session meets the completed record again without a conflict.
      for (const again of [{}, named]) assert.equal((await prepare(session, undefined, again)).version, '3.3.11', session);
    }
  });
}

test('a stopped unfinished delivery keeps every session on its release and the warning names that run', async t => {
  const { current, prepare } = await upgradedAfterRecord(t, 'stopped');
  assert.equal(current.status, 'stopped');
  const prepared = await prepare('fresh');
  assert.equal(prepared.version, '3.3.10');
  assert.deepEqual(prepared.warning, { code: 'older-release-bound', boundVersion: '3.3.10', currentVersion: '3.3.11', cause: { kind: 'run', runId: current.id }, message: `This work uses Nightshift 3.3.10, older than the current 3.3.11, because unfinished run ${current.id} uses that release` });
  for (const session of ['fresh', 'another-fresh', 'owner']) {
    assert.deepEqual((await prepare(session)).warning, prepared.warning, session);
  }
  // A new handover is new work, so it uses the installed release without a warning.
  const handover = await prepare('owner', { action: 'handover', handoverId: randomUUID(), tasks: [] });
  assert.equal(handover.version, '3.3.11');
  assert.equal(Object.hasOwn(handover, 'warning'), false);
});

test('the owner\'s closing work on its completed delivery uses the installed release', async t => {
  const { value, service, call, current, prepare } = await upgradedAfterRecord(t, 'delivery');
  const prepared = await prepare('owner');
  assert.equal(prepared.version, '3.3.11');
  assert.equal(Object.hasOwn(prepared, 'warning'), false);
  const report = '.nightshift/runs/reports/fixture-' + current.id + '.md';
  fs.appendFileSync(path.join(value.project, report), 'Corrected after completion.\r\n');
  const recorded = await call('owner', { action: 'report', revision: current.revision, path: report });
  assert.equal(recorded.status, 'complete');
  assert.deepEqual([recorded.report.recorded, recorded.report.delivered], [true, false]);
  const delivered = await call('owner', { action: 'report-delivered', revision: recorded.revision, authority: 'Fixture recipient acknowledged the corrected report' });
  assert.equal(delivered.status, 'complete');
  assert.deepEqual([delivered.report.delivered, delivered.report.current], [true, true]);
  assert.match((await service.status()).sessions.find(binding => binding.session === 'owner').identity, /^3\.3\.11-/);
});

test('another session records the old-work decision on the installed release beside a stopped run of an earlier release', async t => {
  // Arrange: the active delivery is stopped on 3.3.10, and the update installed 3.3.11.
  const { setup, service, value } = await upgradedAfterRecord(t, 'stopped', false);

  // Act
  const exit = await service.run(setup.registration, { session: 'fresh', project: value.project, entry: 'runtime', request: { action: 'leave-old-work', authority: 'Fixture user left the old work' } });

  // Assert: the decision continues no run, so it takes the installed release, not the stopped run's.
  assert.equal(refusal(exit), 'no-old-work');
  assert.equal((await service.status()).sessions.find(binding => binding.session === 'fresh').identity.split('-')[0], '3.3.11');
});

test('status on a completed delivery falls back to the saved release while the plugin is disabled', async t => {
  // Arrange
  const { setup, service, value, native } = await upgradedAfterRecord(t, 'delivery');
  native.enabled = false;

  // Act
  const exit = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'status' } });

  // Assert
  assert.equal(exit.code, 0, exit.stderr);
});

for (const [record, version] of [['delivery', '3.3.11'], ['stopped', '3.3.10']]) {
  test(`after an update, status on a ${record === 'delivery' ? 'completed' : 'stopped'} delivery uses ${record === 'delivery' ? 'the installed release' : 'the run\'s own release'} before any new setup`, async t => {
    // Arrange
    const { setup, service, value } = await upgradedAfterRecord(t, record, false);

    // Act
    const exit = await service.run(setup.registration, { session: 'owner', project: value.project, entry: 'runtime', request: { action: 'status' } });

    // Assert
    assert.equal(exit.code, 0, exit.stderr);
    assert.equal((await service.status()).sessions.find(binding => binding.session === 'owner').identity.split('-')[0], version);
  });
}

test('another session records the old-work decision beside a completed delivery that it does not own', async t => {
  // Arrange
  const { setup, service, value, current } = await upgradedAfterRecord(t, 'delivery');
  assert.equal(current.status, 'complete');

  // Act
  const exit = await service.run(setup.registration, { session: 'fresh', project: value.project, entry: 'runtime', request: { action: 'leave-old-work', authority: 'Fixture user left the old work' } });

  // Assert: the runtime itself answers, and with no old store in the project nothing waits for a decision.
  assert.equal(refusal(exit), 'no-old-work');
});
