'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { activate, fixture, packageCopy, simulatedService } = require('./release-fixtures');
const { completeReflection } = require('./fixtures/completion');
const { storeFile } = require('../internal/runtime/store');
const { WRITE_LEASE } = require('../internal/runtime/store-files');
const { acquireLock } = require('../internal/unwrap-lock');

const EARLIER = '4.0.0';
const CURRENT = '4.0.1';
const CLAIMS_RUNNER = path.join(__dirname, 'fixtures/releases/runtime-with-claims.cjs');
const closer = { host: 'codex', session: 'closer' };

// Starts its arguments as a child and exits with it. A runtime started through it records this relay as its native owner, so the
// recorded owner process has ended by the time anything inspects it.
const RELAY_SOURCE = [
  "'use strict';",
  "const { spawnSync } = require('node:child_process');",
  "const result = spawnSync(process.execPath, process.argv.slice(2), { stdio: 'inherit', windowsHide: true });",
  'process.exitCode = result.status ?? 1;',
  '',
].join('\n');

function reviewStates(project) {
  const db = new DatabaseSync(storeFile(project, 'review'), { readOnly: true });
  try { return new Map(db.prepare('SELECT id, state FROM runs').all().map(row => [row.id, JSON.parse(row.state)])); } finally { db.close(); }
}

// A project with a completed delivery and two running review contexts, all made on the earlier release, whose review owners have ended.
// The installed release is then the current one, and session `closer` has started on it.
async function settledOnEarlierRelease(t) {
  const value = fixture(t);
  const { service, state: native } = simulatedService(value, packageCopy(value.root, EARLIER), EARLIER);
  const { registration } = await service.setup({ host: 'codex', profile: value.profile });
  const call = async (session, request) => {
    const result = await service.run(registration, { session, project: value.project, entry: 'runtime', request });
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const agreement = { source: 'Fixture user', outcome: 'Reflect without instruction proposals' };
  await call('owner', { action: 'handover', handoverId: randomUUID(), authority: 'Explicit fixture handover', objective: 'Reflect without proposals', mechanism: { verified: true, kind: 'goal', evidence: 'Simulated fixture goal' }, tasks: [{ id: 'reflection', title: 'Reflection', kind: 'lore', agreement }] });
  const delivery = await completeReflection(value.project, { host: 'codex', session: 'owner' }, (_root, request) => call('owner', request));
  assert.equal(delivery.status, 'complete');
  const relay = path.join(value.root, 'relay.js');
  fs.writeFileSync(relay, RELAY_SOURCE);
  const runContained = service.dependencies.runContained;
  service.dependencies.runContained = (executable, args, options) => runContained(executable, path.basename(args[0]) === 'cli.js' ? [relay, CLAIMS_RUNNER, ...args] : args, options);
  const reviews = [];
  for (const session of ['reviewer-a', 'reviewer-b']) {
    reviews.push(await call(session, { action: 'open-review', reviewContextId: randomUUID(), kind: 'code', authority: 'Explicit standalone revision', objective: `Fixture review by ${session}`, agreement: { source: 'Fixture user', outcome: 'Assess the subject' } }));
  }
  service.dependencies.runContained = runContained;
  const before = reviewStates(value.project);
  for (const review of reviews) {
    const saved = before.get(review.id);
    assert.equal(saved.status, 'running');
    assert.equal(saved.resourceMode, 'bound');
    assert.match(saved.executionResources.identity, new RegExp(`^${EARLIER.replaceAll('.', '[.]')}-[a-f0-9]{64}$`));
    assert.notEqual(saved.ownerObservation.process.pid, process.pid);
    assert.throws(() => process.kill(saved.ownerObservation.process.pid, 0), { code: 'ESRCH' });
  }
  native.source = packageCopy(value.root, CURRENT);
  native.version = CURRENT;
  await service.setup({ host: 'codex', profile: value.profile });
  const prepared = await service.prepare({ host: 'codex', profile: value.profile, session: closer.session, project: value.project, entry: 'migration' });
  assert.equal(prepared.version, CURRENT);
  await activate(service, registration, value.project, closer.session);
  const migrate = request => service.run(registration, { session: closer.session, project: value.project, entry: 'migration', request });
  const invoke = async request => {
    const result = await migrate(request);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const members = reviews.map(review => ({ store: 'review', id: review.id }));

  return { value, service, reviews, members, migrate, invoke };
}

function refusalCode(result) {
  assert.notEqual(result.code, 0);
  // Node's experimental-feature warnings share stderr with the entry's one-line JSON refusal.
  return JSON.parse(result.stderr.split(/\r?\n/).filter(line => line.startsWith('{')).at(-1)).error;
}

async function approvedClose(invoke, members) {
  const proposal = await invoke({ action: 'close-manifest', members });
  const choices = proposal.records.map(record => ({ store: record.store, id: record.id, report: { kind: 'none' }, followups: record.followups.map(item => ({ id: item.id, disposition: 'dismissed' })) }));
  const manifest = await invoke({ action: 'close-manifest', members, choices });

  return { manifest, request: { action: 'close', members, choices, manifestHash: manifest.hash, authority: 'Yes, close both review contexts as shown', reason: 'Their owners ended and the reviews are settled', actor: closer } };
}

test('close through the administrative entry, served by the installed release, closes two ended review contexts of an earlier release', async t => {
  const { value, service, reviews, members, migrate, invoke } = await settledOnEarlierRelease(t);
  // The service admits only close-manifest and close to the entry.
  await assert.rejects(migrate({ action: 'compact-history', store: 'review' }), error => error.code === 'invalid-migration-request' && error.message.endsWith('accepted actions: close-manifest, close'));

  const { manifest, request } = await approvedClose(invoke, members);
  assert.deepEqual(manifest.records.map(record => [record.store, record.id, record.status]), reviews.map(review => ['review', review.id, 'running']));
  assert.ok(manifest.records.every(record => record.identity.startsWith(`${EARLIER}-`)), 'Each member names the release that made it');
  assert.deepEqual(manifest.ineligible, []);
  assert.equal(Object.hasOwn(manifest, 'guard'), false);
  assert.match(manifest.hash, /^[a-f0-9]{64}$/);

  const closed = await invoke(request);
  assert.equal(closed.state, 'closed');
  assert.equal(closed.manifestHash, manifest.hash);
  assert.deepEqual(closed.members.map(member => [member.store, member.id]).sort(), members.map(member => [member.store, member.id]).sort());
  const after = reviewStates(value.project);
  for (const review of reviews) {
    const saved = after.get(review.id);
    assert.equal(saved.status, 'closed');
    assert.equal(saved.closure.reason, request.reason);
    assert.equal(saved.closure.authority, request.authority);
    assert.equal(saved.closure.manifestHash, manifest.hash);
    assert.equal(saved.closure.previousStatus, 'running');
    assert.deepEqual(saved.closure.actor, closer);
  }
  // The closing session used the installed release, not the one that made the records.
  const session = (await service.status()).sessions.find(entry => entry.session === closer.session);
  assert.match(session.identity, new RegExp(`^${CURRENT.replaceAll('.', '[.]')}-[a-f0-9]{64}$`));
});

test('close through the administrative entry refuses while another connection holds the project write lease', async t => {
  const { value, reviews, members, migrate, invoke } = await settledOnEarlierRelease(t);
  const { request } = await approvedClose(invoke, members);
  const lock = acquireLock(path.join(value.project, '.nightshift/runs'), { name: WRITE_LEASE, label: 'runtime project', codePrefix: 'runtime-ownership' });
  try { assert.equal(refusalCode(await migrate(request)), 'runtime-ownership-busy'); } finally { lock.close(); }
  for (const review of reviews) assert.equal(reviewStates(value.project).get(review.id).status, 'running');
  assert.equal((await invoke(request)).state, 'closed');
});
