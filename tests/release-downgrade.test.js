'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { capture } = require('../internal/releases/bundles');
const { fixture, packageCopy, refreshPackage, simulatedService } = require('./release-fixtures');

const older = error => error.code === 'older-release-unsupported' && /3\.3\.58 is older than version 4/.test(error.message);

// An installation that returned to 3.3.58, whose bootstrap differs from the v4 one.
function earlierRelease(value) {
  const source = packageCopy(value.root, '3.3.58');
  fs.appendFileSync(path.join(source, 'internal/releases/bootstrap.js'), '// 3.3.58\n');
  refreshPackage(source);

  return source;
}

async function downgraded(t) {
  const value = fixture(t);
  const current = packageCopy(value.root, '4.0.0');
  const { service, state } = simulatedService(value, current);
  const setup = await service.setup({ host: 'codex', profile: value.profile });
  const saved = service.registration(setup.registration);
  const bootstrap = fs.readFileSync(saved.bootstrap, 'utf8');
  state.source = earlierRelease(value);
  state.version = '3.3.58';

  return { value, service, state, current, key: setup.registration, saved, bootstrap, request: { host: 'codex', profile: value.profile, project: value.project, session: 'open' } };
}

test('a v4 session refuses an installation that returned to 3.3.x and keeps the v4 launcher', async t => {
  // Arrange
  const f = await downgraded(t);
  let writes = 0;
  f.service.overrides.applyHooks = async () => { writes++; };

  // Act and assert
  for (const entry of ['ready', 'runtime', 'setup']) await assert.rejects(f.service.prepare({ ...f.request, entry }), older, entry);
  await assert.rejects(f.service.setup({ host: 'codex', profile: f.value.profile }), older);
  await assert.rejects(f.service.resolve(f.key, { ...f.request, entry: 'ready' }), older);
  await assert.rejects(f.service.resolve(f.key, { ...f.request, entry: 'runtime', request: { action: 'handover' } }), older);
  assert.equal(fs.readFileSync(f.saved.bootstrap, 'utf8'), f.bootstrap);
  assert.deepEqual(f.service.registration(f.key), f.saved);
  assert.equal(writes, 0);
  assert.equal((await f.service.status()).bundles.some(bundle => bundle.identity.startsWith('3.3.58-')), false, 'the older release is not retained');
});

test('maintenance of a finished record uses the saved v4 copy while 3.3.x is installed', async t => {
  // Arrange
  const f = await downgraded(t);
  const runId = randomUUID();
  f.service.dependencies.readRun = () => ({ id: runId, status: 'complete', controller: { host: 'codex', session: 'open' } });

  // Act
  const resolved = await f.service.resolve(f.key, { ...f.request, entry: 'runtime', request: { action: 'status', runId } }, true);

  // Assert
  assert.equal(resolved.bundle.version, '4.0.0');
  assert.equal(resolved.bundle.key, f.saved.baseBundle);
});

test('a registration whose saved copy 4.0.0 replaced with 3.3.x runs none of it, and preparing v4 again repairs it', async t => {
  // Arrange
  const f = await downgraded(t);
  f.service.registry(registry => {
    const bundle = capture(registry, f.state.source, { version: '3.3.58' });
    registry.put('registration', f.key, { ...f.saved, baseBundle: bundle.key });
  });
  fs.writeFileSync(f.saved.bootstrap, `${f.bootstrap}// 3.3.58\n`);

  // Act
  const hook = await f.service.hook(f.key, { cwd: f.value.project, session_id: 'open', hook_event_name: 'SessionStart', source: 'startup' });
  const maintenance = f.service.resolve(f.key, { ...f.request, entry: 'runtime', request: { action: 'status' } }, true);

  // Assert
  assert.deepEqual(hook, {});
  await assert.rejects(maintenance, older);
  f.state.source = f.current;
  f.state.version = '4.0.0';
  assert.equal((await f.service.prepare({ ...f.request, entry: 'ready' })).version, '4.0.0');
  assert.equal(fs.readFileSync(f.saved.bootstrap, 'utf8'), f.bootstrap);
  assert.equal(f.service.registration(f.key).baseBundle, f.saved.baseBundle);
});

test('the v4 bootstrap refuses a saved 3.3.x copy before it loads that copy\'s launcher', async t => {
  // Arrange
  const f = await downgraded(t);
  fs.writeFileSync(path.join(f.state.source, 'internal/releases/launcher.js'), "process.stdout.write('3.3.58 ran');\nmodule.exports.route = async () => {};\n");
  refreshPackage(f.state.source);
  const request = path.join(f.value.project, 'request.json');
  fs.writeFileSync(request, JSON.stringify({ ...f.request, action: 'status' }));
  f.service.registry(registry => {
    const bundle = capture(registry, f.state.source, { version: '3.3.58' });
    registry.put('registration', f.key, { ...f.saved, baseBundle: bundle.key });
  });
  const start = (argument, input) => spawnSync(process.execPath, [f.saved.bootstrap, f.key, argument], { cwd: f.value.project, windowsHide: true, encoding: 'utf8', timeout: 30000, input });

  // Act
  const refused = start(request);
  const hook = start('--hook', JSON.stringify({ session_id: 'open', cwd: f.value.project, hook_event_name: 'SessionStart' }));

  // Assert
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, '');
  const { error, message } = JSON.parse(refused.stderr.trim().split('\n').findLast(line => line.startsWith('{')));
  assert.ok(older({ code: error, message }), refused.stderr);
  assert.deepEqual([hook.status, JSON.parse(hook.stdout)], [0, {}]);
  assert.deepEqual(f.service.registry(registry => registry.list('operation')), [], 'a refused start leaves no lease');
});
