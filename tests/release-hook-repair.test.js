'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const { capture } = require('../internal/releases/bundles');
const configuration = require('../internal/releases/host-config');
const { digest } = require('../internal/releases/io');
const { registrationKey } = require('../internal/releases/registry');
const { fixture, packageCopy, refreshPackage, settingsReader, simulatedService } = require('./release-fixtures');

const EVENTS = Object.keys(configuration.EVENTS);

// The user hook configuration of a simulated host. The service reads and plans it with its own code; only the native calls around it are
// supplied: the effective settings on Claude Code, and the configuration snapshot and write on Codex.
function simulatedHost(value, host) {
  const file = path.join(value.profile, host === 'claude' ? 'settings.json' : 'config.json');
  const state = { disabled: [], writes: 0 };
  const read = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).hooks : {});
  const write = hooks => fs.writeFileSync(file, JSON.stringify({ hooks }));
  const version = () => JSON.stringify(read());
  const readSnapshot = async () => {
    const hooks = read();
    const native = EVENTS.flatMap(event => configuration.flatten(hooks, event).map(({ definition, groupIndex, index }) => ({
      key: `${file}:${{ SessionStart: 'session_start', PreCompact: 'pre_compact', Stop: 'stop' }[event]}:${groupIndex}:${index}`,
      eventName: configuration.EVENTS[event], command: definition.command, source: 'user', sourcePath: file, currentHash: definition.command, trustStatus: 'trusted', enabled: !state.disabled.includes(event),
    })));

    return { file, version: version(), hooks, native };
  };
  const native = {
    readSnapshot,
    writeHooks: async (profile, context, snapshot, hooks) => { assert.equal(snapshot.version, version()); write(hooks); },
    get readSettings() { return settingsReader(state.disabled.length > 0 ? { disableAllHooks: true } : {}); },
  };

  return {
    state,
    read,
    write,
    readSnapshot,
    inspectHooks: (registration, cwd, options = {}) => configuration.inspectHooks(registration, cwd, { ...options, cache: undefined, readSnapshot, readSettings: native.readSettings }),
    applyHooks: (registration, cwd, remove, beforeWrite, options = {}) => configuration.applyHooks(registration, cwd, remove, journal => { state.writes++; beforeWrite?.(journal); }, { ...options, cache: undefined, readSnapshot, readSettings: native.readSettings, writeHooks: native.writeHooks }),
  };
}

// A profile whose configuration also holds a hook of the user's own, registered with v4 unless the case starts from a first upgrade.
async function registered(t, host, { upgrade = false } = {}) {
  const value = fixture(t);
  const { service, state } = simulatedService(value, packageCopy(value.root, '4.0.0'));
  const configured = simulatedHost(value, host);
  configured.write({ Stop: [{ hooks: [{ type: 'command', command: 'user-stop' }] }] });
  for (const target of [service.overrides, service.dependencies]) Object.assign(target, { inspectHooks: configured.inspectHooks, applyHooks: configured.applyHooks });
  const key = registrationKey(host, fs.realpathSync.native(value.profile));
  if (!upgrade) await service.setup({ host, profile: value.profile });
  const { definitions, bootstrap } = upgrade ? {} : service.registration(key);
  const earlierBootstrap = path.join(value.root, 'earlier-store', 'launchers', 'a'.repeat(64), 'bootstrap.js');
  const earlier = configuration.definitions(host, earlierBootstrap, key);
  configured.state.writes = 0;
  const prepare = (entry, session = entry) => service.prepare({ host, profile: value.profile, project: value.project, session, entry, ...(entry === 'runtime' ? { request: { action: 'status' } } : {}) });
  // Writes the user's hook and the given Nightshift definitions, by event, as a restored copy of the configuration holds them.
  const restore = hooks => configured.write({ Stop: [{ hooks: [{ type: 'command', command: 'user-stop' }] }], ...Object.fromEntries(Object.entries(hooks).map(([event, definition]) => [event, [...(event === 'Stop' ? [{ hooks: [{ type: 'command', command: 'user-stop' }] }] : []), { hooks: [definition] }]])) });
  // The configured Nightshift hooks by event, without the user's own.
  const configuredHooks = () => Object.fromEntries(EVENTS.flatMap(event => configuration.flatten(configured.read(), event).filter(item => item.definition.command !== 'user-stop').map(item => [event, item.definition])));

  return { value, service, state, configured, key, bootstrap, definitions, earlier, prepare, restore, configuredHooks };
}

// Leaves the pending setup or removal that an interrupted 4.0.0 session saved with a copy of the given older release as its base.
async function interruptedDowngrade(f, host, source, { remove, written }) {
  const saved = f.service.registration(f.key);
  const bundle = f.service.registry(registry => capture(registry, source, { version: '3.3.58' }));
  let journal = null;
  if (written) {
    const stop = new Error('interrupted');
    // The Claude Code write follows its journal, so recovery finishes it; the Codex write has reached the host.
    await f.configured.applyHooks(saved, f.value.profile, remove, value => { journal = value; if (host === 'claude') throw stop; }).catch(error => { if (error !== stop) throw error; });
    assert.ok(journal);
  }
  f.service.overrides.reconcileCodexJournal = registration => configuration.reconcileCodexJournal(registration, f.value.profile, { readSnapshot: f.configured.readSnapshot });
  const { definitions, bootstrap, profile, pluginId } = saved;
  f.service.registry(registry => registry.put('registration', f.key, { ...saved, pending: { schema: 1, key: f.key, host, profile, pluginId, bootstrap, baseBundle: bundle.key, definitions, ownerPid: null, ownerToken: 'ended', remove, journal } }));

  return saved;
}

// A hook of the user's own that is added while Nightshift works.
const NOTIFICATION = [{ hooks: [{ type: 'command', command: 'user-notification' }] }];
const addNotification = f => f.configured.write({ ...f.configured.read(), Notification: NOTIFICATION });

const pick = (hooks, ...events) => Object.fromEntries(events.map(event => [event, hooks[event]]));

for (const host of ['claude', 'codex']) {
  for (const entry of ['ready', 'runtime', 'setup']) {
    test(`on ${host}, preparation for ${entry} replaces the 3.3.x hooks of a restored configuration although the v4 store is registered`, async t => {
      // Arrange
      const f = await registered(t, host);
      f.restore(f.earlier);

      // Act
      const prepared = await f.prepare(entry);

      // Assert
      assert.equal(prepared.state, 'prepared');
      assert.equal(prepared.hookRepair, undefined);
      assert.deepEqual(f.configuredHooks(), f.definitions);
      assert.equal(configuration.flatten(f.configured.read(), 'Stop').filter(item => item.definition.command === 'user-stop').length, 1, 'the user\'s own hook stays');
      assert.equal(f.service.registration(f.key).pending, null);
      await f.prepare(entry);
      assert.equal(f.configured.state.writes, 1, 'matching hooks are not written again');
    });
  }

  test(`on ${host}, preparation replaces 3.3.x hooks without restoring one that the user removed, which only an explicit setup does`, async t => {
    // Arrange
    const f = await registered(t, host);
    f.restore(pick(f.earlier, 'SessionStart', 'PreCompact'));

    // Act
    await f.prepare('runtime');
    const afterRuntime = f.configuredHooks();
    const ready = f.prepare('ready');
    await assert.rejects(ready, error => error.code === 'nightshift-disabled' && /removed or changed/.test(error.message));
    const afterReady = f.configuredHooks();
    await f.prepare('setup');

    // Assert
    assert.deepEqual(afterRuntime, pick(f.definitions, 'SessionStart', 'PreCompact'));
    assert.deepEqual(afterReady, afterRuntime);
    assert.deepEqual(f.configuredHooks(), f.definitions);
  });

  test(`on ${host}, an edited hook is a conflict that preparation never overwrites, and runtime work goes on and names it`, async t => {
    // Arrange
    const f = await registered(t, host);
    const mixed = { ...f.earlier, Stop: { ...f.definitions.Stop, timeout: 5 } };
    f.restore(mixed);
    const saved = f.service.registration(f.key);
    const conflict = error => error.code === 'hook-configuration-conflict' && /Stop hook was edited/.test(error.message);

    // Act
    const runtime = await f.prepare('runtime');

    // Assert
    assert.equal(runtime.state, 'prepared');
    assert.deepEqual(runtime.hookRepair, { code: 'hook-configuration-conflict', message: 'An owned Stop hook was edited' });
    for (const entry of ['ready', 'setup']) await assert.rejects(f.prepare(entry), conflict, entry);
    assert.deepEqual(f.configuredHooks(), mixed);
    assert.deepEqual(f.service.registration(f.key), saved, 'a refused repair leaves the registration as it was');
  });

  test(`on ${host}, a matcher that the user added to a Nightshift hook is an edit that preparation never drops`, async t => {
    // Arrange
    for (const release of ['earlier', 'definitions']) {
      const f = await registered(t, host);
      f.restore(f[release]);
      const edited = { ...f.configured.read(), SessionStart: [{ matcher: 'startup', hooks: [f[release].SessionStart] }] };
      f.configured.write(edited);
      f.configured.state.writes = 0;

      // Act
      const runtime = await f.prepare('runtime');

      // Assert
      assert.deepEqual(runtime.hookRepair, { code: 'hook-configuration-conflict', message: 'An owned SessionStart hook was edited' }, release);
      for (const entry of ['ready', 'setup']) await assert.rejects(f.prepare(entry), { code: 'hook-configuration-conflict' }, entry);
      assert.deepEqual(f.configured.read(), edited);
      assert.equal(f.configured.state.writes, 0);
    }
  });

  test(`on ${host}, an edit of a current v4 hook is reported although no 3.3.x hook needs a repair`, async t => {
    // Arrange
    const f = await registered(t, host);
    const edited = { ...f.definitions, Stop: { ...f.definitions.Stop, timeout: 5 } };
    f.restore(edited);

    // Act
    const runtime = await f.prepare('runtime');

    // Assert
    assert.equal(runtime.state, 'prepared');
    assert.deepEqual(runtime.hookRepair, { code: 'hook-configuration-conflict', message: 'An owned Stop hook was edited' });
    for (const entry of ['ready', 'setup', 'migration']) await assert.rejects(f.prepare(entry), { code: 'hook-configuration-conflict' }, entry);
    assert.deepEqual(f.configuredHooks(), edited);
    assert.equal(f.configured.state.writes, 0);
  });

  test(`on ${host}, an edited 3.3.x hook does not stop runtime work on the first upgrade`, async t => {
    // Arrange
    const f = await registered(t, host, { upgrade: true });
    const mixed = { ...f.earlier, Stop: { ...f.earlier.Stop, timeout: 5 } };
    f.restore(mixed);

    // Act
    const first = await f.prepare('runtime');
    const second = await f.prepare('runtime');

    // Assert
    for (const prepared of [first, second]) {
      assert.equal(prepared.state, 'prepared');
      assert.deepEqual(prepared.hookRepair, { code: 'hook-configuration-conflict', message: 'An owned Stop hook was edited' });
    }
    assert.deepEqual([f.service.registration(f.key).state, f.service.registration(f.key).pending], ['registered', null]);
    for (const entry of ['ready', 'setup']) await assert.rejects(f.prepare(entry), { code: 'hook-configuration-conflict' }, entry);
    assert.deepEqual(f.configuredHooks(), mixed);
    f.restore(f.earlier);
    assert.equal((await f.prepare('ready')).state, 'prepared', 'the repair goes on once the user has undone the edit');
    assert.deepEqual(f.configuredHooks(), configuration.definitions(host, f.service.registration(f.key).bootstrap, f.key));
  });

  test(`on ${host}, recovery of a setup that 4.0.0 began with 3.3.58 runs none of its code and never keeps it`, async t => {
    // Arrange
    for (const interrupted of ['before the write', 'during the write']) {
      const f = await registered(t, host);
      const current = f.state.source;
      const source = packageCopy(f.value.root, '3.3.58');
      fs.appendFileSync(path.join(source, 'internal/releases/host-config.js'), "throw new Error('3.3.58 code ran');\n");
      refreshPackage(source);
      f.restore(f.earlier);
      const saved = await interruptedDowngrade(f, host, source, { remove: false, written: interrupted === 'during the write' });
      Object.assign(f.state, { source, version: '3.3.58' });

      // Act
      const downgraded = f.prepare('runtime');
      await assert.rejects(downgraded, { code: 'older-release-unsupported' }, interrupted);
      const whileOlder = f.service.registration(f.key);
      Object.assign(f.state, { source: current, version: '4.0.0' });
      const prepared = await f.prepare('runtime');

      // Assert
      assert.equal(whileOlder.baseBundle, saved.baseBundle, 'the older copy never becomes the installed release');
      assert.equal(prepared.version, '4.0.0');
      assert.deepEqual([f.service.registration(f.key).baseBundle, f.service.registration(f.key).pending], [saved.baseBundle, null]);
      assert.deepEqual(f.configuredHooks(), f.definitions);
    }
  });

  for (const removal of ['of an unfinished setup', 'after its own interruption', 'of a deleted profile']) {
    test(`on ${host}, a removal ${removal} keeps the saved v4 copy when 4.0.0 had begun with 3.3.58`, async t => {
      // Arrange
      const f = await registered(t, host);
      const source = packageCopy(f.value.root, '3.3.58');
      const saved = await interruptedDowngrade(f, host, source, { remove: removal === 'after its own interruption', written: removal === 'after its own interruption' });
      if (removal === 'of a deleted profile') fs.rmSync(f.value.profile, { recursive: true });

      // Act
      const removed = await f.service.remove(f.key);

      // Assert
      assert.equal(removed.removed, true);
      const registration = f.service.registration(f.key);
      assert.deepEqual([registration.state, registration.pending, registration.baseBundle], ['removed', null, saved.baseBundle]);
      const resolved = await f.service.resolve(f.key, { session: 'open', project: f.value.project, entry: 'runtime', request: { action: 'status' } }, true);
      assert.equal(resolved.bundle.version, '4.0.0', 'maintenance still uses the saved v4 copy');
    });
  }

  for (const folder of ['tools', 'tools/launchers/v4']) test(`on ${host}, a hook that the user pointed at their own ${folder}/bootstrap.js is an edit that preparation never replaces`, async t => {
    // Arrange
    const f = await registered(t, host);
    const custom = configuration.definitions(host, path.join(f.value.root, folder, 'bootstrap.js'), f.key);
    const edited = { ...f.definitions, SessionStart: custom.SessionStart };
    f.restore(edited);

    // Act
    const runtime = await f.prepare('runtime');

    // Assert
    assert.deepEqual(runtime.hookRepair, { code: 'hook-configuration-conflict', message: 'An owned SessionStart hook was edited' });
    for (const entry of ['ready', 'setup']) await assert.rejects(f.prepare(entry), { code: 'hook-configuration-conflict' }, entry);
    assert.deepEqual(f.configuredHooks(), edited);
    assert.equal(f.configured.state.writes, 0);
  });

  test(`on ${host}, a configuration that changes during a hook repair blocks no runtime work, and the next preparation finishes the repair`, async t => {
    // Arrange
    const f = await registered(t, host);
    f.restore(f.earlier);
    const { applyHooks } = f.configured;
    f.service.overrides.applyHooks = (registration, cwd, remove, beforeWrite, options) => applyHooks(registration, cwd, remove, journal => { beforeWrite(journal); addNotification(f); }, options);

    // Act
    const first = await f.prepare('runtime');
    const afterFirst = f.service.registration(f.key);
    const kept = f.configuredHooks();
    f.service.overrides.applyHooks = applyHooks;
    const second = await f.prepare('runtime');

    // Assert
    assert.equal(first.state, 'prepared');
    assert.ok(first.hookRepair, 'the user hears that the repair failed');
    if (host === 'claude') assert.equal(first.hookRepair.code, 'configuration-conflict');
    assert.deepEqual([afterFirst.state, afterFirst.pending], ['registered', null]);
    assert.deepEqual(kept, f.earlier, 'the refused write changes no hook');
    assert.deepEqual([second.state, second.hookRepair], ['prepared', undefined]);
    assert.deepEqual(f.configuredHooks(), f.definitions);
    assert.deepEqual(f.configured.read().Notification, NOTIFICATION, 'the edit of the user stays');
  });

  test(`on ${host}, runtime work restores no hook that the user removed after an interrupted explicit setup`, async t => {
    // Arrange
    const f = await registered(t, host);
    f.restore(f.earlier);
    const { applyHooks } = f.configured;
    const ended = new Error('the process ended');
    f.service.overrides.applyHooks = (registration, cwd, remove, beforeWrite, options) => applyHooks(registration, cwd, remove, journal => { beforeWrite(journal); throw ended; }, options);
    await assert.rejects(f.service.setup({ host, profile: f.value.profile, project: f.value.project }), ended);
    f.service.overrides.applyHooks = applyHooks;
    f.service.overrides.reconcileCodexJournal = registration => configuration.reconcileCodexJournal(registration, f.value.profile, { readSnapshot: f.configured.readSnapshot });
    f.restore(pick(f.earlier, 'SessionStart', 'PreCompact'));

    // Act
    const prepared = await f.prepare('runtime');

    // Assert
    assert.deepEqual([prepared.state, prepared.hookRepair], ['prepared', undefined]);
    assert.deepEqual(f.configuredHooks(), pick(f.definitions, 'SessionStart', 'PreCompact'));
  });

  test(`on ${host}, runtime work goes on during a first upgrade while the host refuses the hook write`, async t => {
    // Arrange
    const f = await registered(t, host, { upgrade: true });
    f.restore(f.earlier);
    const settings = path.join(f.value.profile, 'settings.json');
    const { applyHooks } = f.configured;
    if (host === 'claude') fs.chmodSync(settings, 0o444);
    else f.service.overrides.applyHooks = (registration, cwd, remove, beforeWrite, options) => applyHooks(registration, cwd, remove, journal => { beforeWrite(journal); throw Object.assign(new Error('The native write failed'), { code: 'native-host-request-failed' }); }, options);

    // Act
    const refused = [await f.prepare('runtime'), await f.prepare('runtime')];
    const kept = f.configuredHooks();
    const staged = fs.readdirSync(f.value.profile).filter(name => name.startsWith('.nightshift-'));
    await assert.rejects(f.prepare('ready'));
    if (host === 'claude') fs.chmodSync(settings, 0o666);
    f.service.overrides.applyHooks = applyHooks;
    const repaired = await f.prepare('runtime');

    // Assert
    const code = host === 'claude' ? 'configuration-conflict' : 'native-host-request-failed';
    assert.deepEqual(refused.map(prepared => [prepared.state, prepared.hookRepair?.code]), [['prepared', code], ['prepared', code]]);
    if (host === 'claude') assert.equal(refused[0].hookRepair.message, 'Claude settings could not be safely written');
    assert.deepEqual(kept, f.earlier);
    assert.deepEqual(staged, [], 'a write that never happened leaves no copy of the settings behind');
    assert.deepEqual([repaired.state, repaired.hookRepair], ['prepared', undefined]);
    assert.deepEqual(f.configuredHooks(), f.service.registration(f.key).definitions);
  });

  for (const journaled of host === 'codex' ? [true, false] : [false]) {
    test(`on ${host}, runtime work goes on when the hooks cannot be read after a setup that ended ${journaled ? 'during' : 'before'} its write`, async t => {
      // Arrange
      const f = await registered(t, host);
      f.restore(f.earlier);
      const { applyHooks, inspectHooks } = f.configured;
      const ended = new Error('the process ended');
      if (journaled) {
        f.service.overrides.applyHooks = (registration, cwd, remove, beforeWrite, options) => applyHooks(registration, cwd, remove, journal => { beforeWrite(journal); throw ended; }, options);
        await assert.rejects(f.service.setup({ host, profile: f.value.profile, project: f.value.project }), ended);
      } else {
        const saved = f.service.registration(f.key);
        const { definitions, bootstrap, baseBundle, profile, pluginId } = saved;
        f.service.registry(registry => registry.put('registration', f.key, { ...saved, pending: { schema: 1, key: f.key, host, profile, pluginId, bootstrap, baseBundle, definitions, ownerPid: null, ownerToken: 'ended', remove: false, journal: null } }));
      }
      const unreadable = async () => { throw Object.assign(new Error('The hook listing failed'), { code: 'native-host-request-failed' }); };
      Object.assign(f.service.overrides, { applyHooks: unreadable, inspectHooks: unreadable, reconcileCodexJournal: unreadable });
      f.service.dependencies.inspectHooks = unreadable;

      // Act
      const during = await f.prepare('runtime');
      const registration = f.service.registration(f.key);
      Object.assign(f.service.overrides, { applyHooks, inspectHooks });
      f.service.dependencies.inspectHooks = inspectHooks;
      const after = await f.prepare('runtime');

      // Assert
      assert.deepEqual([during.state, during.hookRepair], ['prepared', { code: 'native-host-request-failed', message: 'The hook listing failed' }]);
      assert.deepEqual([registration.state, registration.pending], ['registered', null]);
      assert.deepEqual([after.state, after.hookRepair], ['prepared', undefined]);
      assert.deepEqual(f.configuredHooks(), f.definitions);
    });
  }

  test(`on ${host}, a staged file that cannot be deleted fails no finished repair`, async t => {
    // Arrange
    const f = await registered(t, host);
    f.restore(f.earlier);
    f.service.dependencies.discardJournal = () => { throw Object.assign(new Error('The file is in use'), { code: 'EBUSY' }); };

    // Act
    const prepared = await f.prepare('ready');

    // Assert
    assert.deepEqual([prepared.state, prepared.hookRepair], ['prepared', undefined]);
    assert.deepEqual(f.configuredHooks(), f.definitions);
    assert.equal(f.service.registration(f.key).pending, null);
  });

  for (const [state, upgrade] of [['a finished registration', false], ['a first upgrade', true]]) {
    test(`on ${host}, a configuration that changed after an interrupted hook write of ${state} is planned again`, async t => {
      // Arrange
      const f = await registered(t, host, { upgrade });
      f.restore(f.earlier);
      const { applyHooks } = f.configured;
      const ended = new Error('the process ended');
      f.service.overrides.applyHooks = (registration, cwd, remove, beforeWrite, options) => applyHooks(registration, cwd, remove, journal => { beforeWrite(journal); throw ended; }, options);
      await f.service.setup({ host, profile: f.value.profile, project: f.value.project }).catch(error => { if (error !== ended) throw error; });
      assert.ok(f.service.registration(f.key).pending.journal, 'the interrupted write is on record');
      f.service.overrides.applyHooks = applyHooks;
      f.service.overrides.reconcileCodexJournal = registration => configuration.reconcileCodexJournal(registration, f.value.profile, { readSnapshot: f.configured.readSnapshot });
      const before = fs.readdirSync(f.value.profile).filter(name => name.startsWith('.nightshift-'));
      addNotification(f);

      // Act
      const prepared = await f.prepare('runtime');

      // Assert
      const registration = f.service.registration(f.key);
      assert.deepEqual([prepared.state, prepared.hookRepair, registration.state, registration.pending], ['prepared', undefined, 'registered', null]);
      assert.deepEqual(f.configuredHooks(), registration.definitions);
      assert.deepEqual(f.configured.read().Notification, NOTIFICATION, 'the edit of the user stays');
      assert.deepEqual(fs.readdirSync(f.value.profile).filter(name => name.startsWith('.nightshift-')), before, 'the recovery files of the unresolved write stay');
      assert.equal(before.length, host === 'claude' ? 2 : 0);
    });
  }

  test(`on ${host}, preparation replaces hooks that name the suffixed launcher folder of 3.3.x`, async t => {
    // Arrange
    const f = await registered(t, host);
    f.restore(configuration.definitions(host, path.join(f.value.root, 'earlier-store', 'launchers', `${'a'.repeat(64)}-${randomUUID()}`, 'bootstrap.js'), f.key));

    // Act
    const prepared = await f.prepare('ready');

    // Assert
    assert.equal(prepared.hookRepair, undefined);
    assert.deepEqual(f.configuredHooks(), f.definitions);
  });

  test(`on ${host}, an explicit setup says when it could not check the hooks`, async t => {
    // Arrange
    const f = await registered(t, host);
    f.restore(pick(f.definitions, 'SessionStart', 'PreCompact'));
    f.service.dependencies.inspectHooks = async () => { throw Object.assign(new Error('The native hook listing failed'), { code: 'native-host-request-failed' }); };

    // Act
    const setup = await f.prepare('setup');

    // Assert
    assert.equal(setup.state, 'prepared');
    assert.deepEqual(setup.hookRepair, { code: 'native-host-request-failed', message: 'The native hook listing failed' });
    assert.equal(f.configured.state.writes, 0);
    f.service.dependencies.inspectHooks = f.configured.inspectHooks;
    assert.equal((await f.prepare('setup')).hookRepair, undefined);
    assert.deepEqual(f.configuredHooks(), f.definitions, 'a repeated setup restores the hook');
  });

  test(`on ${host}, hooks that the user disabled stay as they are, and runtime work goes on`, async t => {
    // Arrange
    const f = await registered(t, host);
    f.restore(f.earlier);
    f.configured.state.disabled = EVENTS;

    // Act
    const runtime = await f.prepare('runtime');

    // Assert
    assert.equal(runtime.state, 'prepared');
    for (const entry of ['ready', 'setup']) await assert.rejects(f.prepare(entry), error => error.code === 'nightshift-disabled' && /are disabled/.test(error.message), entry);
    assert.deepEqual(f.configuredHooks(), f.earlier);
    assert.equal(f.configured.state.writes, 0);
    assert.equal(f.service.registration(f.key).pending, null);
  });

  test(`on ${host}, a repair that ended before it wrote anything is finished without restoring a removed hook`, async t => {
    // Arrange
    const f = await registered(t, host);
    f.restore(pick(f.earlier, 'SessionStart', 'PreCompact'));
    const saved = f.service.registration(f.key);
    const { definitions, bootstrap, baseBundle, profile, pluginId } = saved;
    f.service.registry(registry => registry.put('registration', f.key, { ...saved, pending: { schema: 1, key: f.key, host, profile, pluginId, bootstrap, baseBundle, definitions, ownerPid: null, ownerToken: 'ended', remove: false, journal: null } }));

    // Act
    await f.prepare('runtime');

    // Assert
    assert.deepEqual(f.configuredHooks(), pick(f.definitions, 'SessionStart', 'PreCompact'));
    assert.equal(f.service.registration(f.key).pending, null);
  });
}

test('a Claude Code write that 4.0.0 staged but never made is planned again, so it drops no matcher that the user added', async t => {
  // Arrange
  const f = await registered(t, 'claude');
  f.restore(f.earlier);
  // The 4.0.0 plan drops the matcher that is added below, so it equals the plan for the hooks without that matcher.
  const planned = Buffer.from(JSON.stringify({ hooks: configuration.planHooks(f.configured.read(), f.definitions, []).hooks }));
  const edited = { ...f.configured.read(), SessionStart: [{ matcher: 'startup', hooks: [f.earlier.SessionStart] }] };
  f.configured.write(edited);
  // 4.0.0 ended between saving its journal and writing the settings.
  const target = path.join(f.value.profile, 'settings.json');
  const original = fs.readFileSync(target);
  const prefix = path.join(f.value.profile, `.nightshift-${randomUUID()}`);
  const journal = { type: 'claude', profile: f.value.profile, target, next: `${prefix}.next`, backup: `${prefix}.backup`, expectedHash: digest(original), nextHash: digest(planned) };
  fs.writeFileSync(journal.next, planned);
  fs.writeFileSync(journal.backup, original);
  const saved = f.service.registration(f.key);
  const { definitions, bootstrap, baseBundle, profile, pluginId } = saved;
  f.service.registry(registry => registry.put('registration', f.key, { ...saved, pending: { schema: 1, key: f.key, host: 'claude', profile, pluginId, bootstrap, baseBundle, definitions, ownerPid: null, ownerToken: 'ended', remove: false, journal } }));

  // Act
  const runtime = await f.prepare('runtime');

  // Assert
  assert.deepEqual(runtime.hookRepair, { code: 'hook-configuration-conflict', message: 'An owned SessionStart hook was edited' });
  assert.deepEqual(fs.readFileSync(target), original);
  assert.deepEqual(fs.readdirSync(f.value.profile).filter(name => name.startsWith('.nightshift-')), [], 'the staged files are gone');
  assert.equal(f.service.registration(f.key).pending, null);
});

test('this release plans the hooks itself when the installed v4 release would plan them differently', async t => {
  // Arrange
  const f = await registered(t, 'claude');
  const source = packageCopy(f.value.root, '4.0.2');
  fs.appendFileSync(path.join(source, 'internal/releases/host-config.js'), "module.exports.applyHooks = async () => { throw new Error('the installed release planned the hooks'); };\n");
  refreshPackage(source);
  Object.assign(f.state, { source, version: '4.0.2' });
  delete f.service.overrides.applyHooks;
  // The effective settings that the native host would report.
  f.service.settingsCache.set([f.value.profile, f.value.project].map(folder => fs.realpathSync.native(folder)).join(String.fromCharCode(0)), false);
  f.restore(pick(f.earlier, 'SessionStart', 'PreCompact'));

  // Act
  const prepared = await f.prepare('runtime');

  // Assert
  assert.deepEqual([prepared.version, prepared.hookRepair], ['4.0.2', undefined]);
  assert.deepEqual(f.configuredHooks(), pick(f.definitions, 'SessionStart', 'PreCompact'));
});

test('an interrupted Codex repair that left out a removed hook is recognized as written', async t => {
  // Arrange
  const f = await registered(t, 'codex');
  f.restore(pick(f.earlier, 'SessionStart', 'PreCompact'));
  let journal;
  await configuration.applyHooks({ ...f.service.registration(f.key), restoreMissing: false }, f.value.profile, false, value => { journal = value; }, { readSnapshot: f.configured.readSnapshot, writeHooks: async (profile, context, snapshot, hooks) => f.configured.write(hooks) });
  const pending = { definitions: f.definitions, remove: false, journal };
  const reconcile = change => configuration.reconcileCodexJournal({ host: 'codex', profile: f.value.profile, pending: { ...pending, journal: { ...journal, ...change } } }, f.value.profile, { readSnapshot: f.configured.readSnapshot });

  // Act
  const outcome = await reconcile({});

  // Assert
  assert.deepEqual(journal.registered, ['SessionStart', 'PreCompact']);
  assert.equal(outcome, 'written');
  await assert.rejects(reconcile({ registered: undefined }), error => error.code === 'configuration-conflict', 'a journal of 4.0.0 expects every hook');
});
