'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { spawnSync } = require('node:child_process');
const { resolveTrustedExecutable } = require('../filesystem-primitives');
const { claudeSettings, withCodex } = require('./native-host');
const { digest, parseJson, readBytes, requireValue, writeNew } = require('./io');

const EVENTS = Object.freeze({ SessionStart: 'sessionStart', PreCompact: 'preCompact', Stop: 'stop' });
const EVENT_KEYS = Object.freeze({ SessionStart: 'session_start', PreCompact: 'pre_compact', Stop: 'stop' });
const DISABLED_MESSAGE = 'Nightshift hooks are disabled; enable them explicitly before using Nightshift';

function quotedCommandPath(value) {
  requireValue(!['"', '$', '`', '%', '!', '\r', '\n'].some(character => value.includes(character)), 'unsupported-host-command-path', 'Choose a retained store path without shell expansion characters');
  return '"' + value.split(path.sep).join('/') + '"';
}

function definitions(host, bootstrap, key) {
  return Object.fromEntries(Object.keys(EVENTS).map(event => [event, host === 'claude'
    ? { type: 'command', command: 'node', args: [bootstrap, key, '--hook'], timeout: 60 }
    : { type: 'command', command: `node ${quotedCommandPath(bootstrap)} ${key} --hook`, timeout: 60 }]));
}

function groups(value, event) {
  const result = value[event] ?? [];
  requireValue(Array.isArray(result) && result.every(group => group && Array.isArray(group.hooks)), 'unsupported-hook-configuration', `Unsupported ${event} hook configuration`);
  return result;
}

// `bare` says that the hook's group has no field of its own, such as a matcher. Codex can report an unset field as null.
function flatten(hooks, event) {
  return groups(hooks, event).flatMap((group, groupIndex) => {
    const bare = Object.entries(group).every(([field, value]) => field === 'hooks' || value === null || value === undefined);

    return group.hooks.map((definition, index) => ({ definition, groupIndex, index, bare }));
  });
}

// The launcher path that 3.3.x registered: a folder that carries a content hash and, when that folder's file had been changed, a random
// suffix. The v4 path is recognized because it equals the expected definition, and a path of any other form is the user's own.
const EARLIER_LAUNCHER = /[\\/]launchers[\\/][a-f0-9]{64}(?:-[a-f0-9-]{36})?[\\/]bootstrap\.js$/i;

// A hook an earlier release registered for the same registration: it is the definition this release writes, except that it names
// a launcher of 3.3.x. Setup replaces it (.nightshift/specs/store-v4-cut.md, commitment 17). A definition that differs in any other
// field, such as a timeout the user changed, is an edited hook, which setup reports as a conflict to reconcile.
function earlierOwned(definition, expected) {
  if (definition?.type !== 'command' || expected?.type !== 'command') return false;
  if (Array.isArray(expected.args)) {
    const bootstrap = Array.isArray(definition.args) ? definition.args[0] : undefined;

    return EARLIER_LAUNCHER.test(String(bootstrap)) && isDeepStrictEqual({ ...definition, args: [expected.args[0], ...definition.args.slice(1)] }, expected);
  }
  const key = expected.command.split(' ').at(-2);
  const pattern = /^node "([^"]+)" ([a-f0-9]{64}) --hook$/i;
  const match = pattern.exec(definition.command ?? '');

  return Boolean(match) && EARLIER_LAUNCHER.test(match[1]) && match[2] === key && isDeepStrictEqual({ ...definition, command: expected.command }, expected);
}

function hasEarlierHook(hooks, definitions) {
  return Object.entries(definitions).some(([event, expected]) => flatten(hooks, event).some(item => earlierOwned(item.definition, expected)));
}

function owned(definition, expected, previous) {
  return isDeepStrictEqual(definition, expected) || earlierOwned(definition, expected) || (Array.isArray(previous) ? previous.some(item => isDeepStrictEqual(definition, item)) : previous && isDeepStrictEqual(definition, previous));
}

// Whether the user edited an event's Nightshift hook: its definition carries the registration key but differs from every definition that
// Nightshift writes, or its group has a field such as a matcher, which Nightshift never writes. Removal takes the whole hook away, so it
// ignores the group.
function editedHook(hooks, event, expected, previous, remove = false) {
  const marker = expected.args?.[1] ?? expected.command.split(' ').at(-2);

  return flatten(hooks, event).some(item => (owned(item.definition, expected, previous) ? !remove && !item.bare : JSON.stringify(item.definition).includes(marker)));
}

function hasEditedHook(hooks, definitions) {
  return Object.entries(definitions).some(([event, expected]) => editedHook(hooks, event, expected));
}

// Without `restoreMissing`, the plan replaces the hooks an earlier release registered and leaves an event that has no Nightshift hook
// without one, because the user may have removed it.
function planHooks(currentHooks, desired, previous, remove, sourcePath, nativeHooks = [], restoreMissing = true) {
  const hooks = structuredClone(currentHooks ?? {});
  const states = structuredClone(hooks.state ?? {});
  const survivors = [];
  // Every definition the plan treats as Nightshift's own, which the write keeps or replaces.
  const ownedDefinitions = [];
  // The events whose hook the planned configuration holds.
  const registered = [];
  for (const event of Object.keys(EVENTS)) {
    const before = flatten(hooks, event);
    const expected = desired[event];
    const oldExpected = Array.isArray(previous) ? previous.map(value => value?.[event]).filter(Boolean) : previous?.[event];
    const matches = before.filter(item => owned(item.definition, expected, oldExpected));
    ownedDefinitions.push(...matches.map(item => item.definition));
    requireValue(matches.filter(item => isDeepStrictEqual(item.definition, expected)).length <= 1, 'hook-configuration-conflict', `Multiple owned ${event} hook entries require reconciliation`);
    requireValue(!editedHook(hooks, event, expected, oldExpected, remove), 'hook-configuration-conflict', `An owned ${event} hook was edited`);
    if ((remove || !restoreMissing) && matches.length === 0) continue;
    if (!remove) registered.push(event);
    const maps = [];
    const afterGroups = [];
    for (const [groupIndex, group] of groups(hooks, event).entries()) {
      const after = [];
      for (const [index, definition] of group.hooks.entries()) {
        if (owned(definition, expected, oldExpected)) {
          if (sourcePath) delete states[`${sourcePath}:${EVENT_KEYS[event]}:${groupIndex}:${index}`];
          if (!remove && isDeepStrictEqual(definition, expected)) after.push(definition);
          continue;
        }
        maps.push({ oldGroup: groupIndex, oldIndex: index, newGroup: afterGroups.length, newIndex: after.length });
        after.push(definition);
      }
      if (after.length > 0 || group.hooks.length === 0) afterGroups.push({ ...group, hooks: after });
    }
    if (!remove && !matches.some(item => isDeepStrictEqual(item.definition, expected))) afterGroups.push({ hooks: [expected] });
    hooks[event] = afterGroups;
    if (sourcePath) {
      const originalStates = currentHooks?.state ?? {};
      for (const item of before) delete states[`${sourcePath}:${EVENT_KEYS[event]}:${item.groupIndex}:${item.index}`];
      for (const mapping of maps) {
        const oldKey = `${sourcePath}:${EVENT_KEYS[event]}:${mapping.oldGroup}:${mapping.oldIndex}`;
        const key = `${sourcePath}:${EVENT_KEYS[event]}:${mapping.newGroup}:${mapping.newIndex}`;
        const native = nativeHooks.find(item => item.key === oldKey && item.source === 'user');
        requireValue(native, 'hook-trust-unverified', 'Native hook listing does not cover every surviving affected hook');
        if (Object.hasOwn(originalStates, oldKey)) states[key] = structuredClone(originalStates[oldKey]);
        survivors.push({ key, currentHash: native.currentHash, trustStatus: native.trustStatus, enabled: native.enabled });
      }
      const retained = !remove && matches.find(item => isDeepStrictEqual(item.definition, expected));
      if (retained) {
        const oldKey = `${sourcePath}:${EVENT_KEYS[event]}:${retained.groupIndex}:${retained.index}`;
        const newEntry = flatten(hooks, event).find(item => isDeepStrictEqual(item.definition, expected));
        const key = `${sourcePath}:${EVENT_KEYS[event]}:${newEntry.groupIndex}:${newEntry.index}`;
        if (Object.hasOwn(originalStates, oldKey)) states[key] = structuredClone(originalStates[oldKey]);
      } else if (!remove) {
        const item = flatten(hooks, event).find(entry => isDeepStrictEqual(entry.definition, expected));
        delete states[`${sourcePath}:${EVENT_KEYS[event]}:${item.groupIndex}:${item.index}`];
      }
    }
  }
  if (sourcePath && (!remove || Object.hasOwn(currentHooks ?? {}, 'state') || Object.keys(states).length > 0)) hooks.state = states;
  return { hooks, survivors, owned: ownedDefinitions, registered };
}

function codexOperationOptions(profile, cwd, options = {}) {
  const profileContext = path.relative(fs.realpathSync.native(profile), fs.realpathSync.native(cwd)) === '';
  return { profileScoped: profileContext, project: options.project ?? (profileContext ? undefined : cwd) };
}

async function codexSnapshot(profile, cwd, options = {}) {
  return withCodex(profile, cwd, async request => {
    const configuration = await request('config/read', { includeLayers: true, cwd: null });
    const file = path.join(profile, 'config.toml');
    const layer = configuration.layers?.find(layer => layer.name?.type === 'user' && !layer.name.profile && path.relative(file, layer.name.file) === '');
    requireValue(layer && !layer.disabledReason && typeof layer.version === 'string', 'host-configuration-unavailable', 'Native Codex did not expose the selected writable user config layer');
    const listing = await request('hooks/list', { cwds: [cwd] });
    requireValue(Array.isArray(listing.data) && listing.data.every(entry => Array.isArray(entry.hooks) && entry.errors?.length === 0), 'hook-trust-unverified', 'Native Codex hook listing is incomplete');
    return { file: layer.name.file, version: layer.version, hooks: layer.config.hooks ?? {}, native: listing.data.flatMap(entry => entry.hooks).filter(hook => hook.source === 'user' && path.relative(layer.name.file, hook.sourcePath) === '') };
  }, codexOperationOptions(profile, cwd, options));
}

function writeCodexHooks(profile, context, snapshot, hooks, options) {
  return withCodex(profile, context, request => request('config/batchWrite', { filePath: snapshot.file, expectedVersion: snapshot.version, reloadUserConfig: true, edits: [{ keyPath: 'hooks', value: hooks, mergeStrategy: 'replace' }] }), codexOperationOptions(profile, context, options));
}

function claudeSnapshot(profile) {
  const file = path.join(profile, 'settings.json');
  const bytes = fs.existsSync(file) ? readBytes(profile, 'settings.json', 4 * 1024 * 1024) : null;
  const value = bytes ? parseJson(bytes, 'Claude settings') : {};
  requireValue(value && typeof value === 'object' && !Array.isArray(value), 'host-configuration-unavailable', 'Claude settings must be a JSON object');
  return { file, bytes, value, hooks: value.hooks ?? {} };
}

// The directory host settings resolve against. Every inspection resolves it once, so two
// admission paths cannot consult different roots for the same session.
function inspectionContext(cwd, options = {}) {
  return options.project ?? cwd;
}

// Claude applies managed, command-line, project local, shared project and user settings
// in that order. A project opt-out therefore overrides the user profile, and a project
// can equally re-enable hooks the user profile disabled, so the layers cannot simply be
// combined. Only the host resolves that precedence, and it alone can see the managed and
// command-line layers. An inspection that cannot run is a distinct recoverable condition,
// never an enabled result.
async function claudeHooksDisabled(profile, context, options = {}) {
  const readSettings = options.readSettings ?? claudeSettings;
  // The separator is built rather than written literally: a raw control byte in source
  // makes the whole module read as binary to content search and byte sweeps.
  const key = profile + String.fromCharCode(0) + context;
  if (options.cache?.has(key)) return options.cache.get(key);
  const settings = await readSettings(profile, context);
  requireValue(settings?.effective && typeof settings.effective === 'object' && !Array.isArray(settings.effective), 'host-configuration-unavailable', 'Native Claude did not expose its effective settings');
  const value = settings.effective.disableAllHooks;
  // An absent key is the host reporting that nothing set it. A value the host does report
  // but that is not boolean is an inspection that did not run, never an enabled result.
  requireValue(value === undefined || typeof value === 'boolean', 'host-configuration-unavailable', 'Native Claude reported an unrecognized disableAllHooks value');
  const disabled = value === true;
  options.cache?.set(key, disabled);
  return disabled;
}

// Hook classification is shared; recovery guidance reflects the caller's admission contract.
function classifyHooks(nativeState) {
  const failure = (state, code, cause, message, guidance) => ({ state, code, message, guidance });
  if (nativeState.disabled === true) {
    return failure('disabled', 'nightshift-disabled', 'Nightshift hooks are disabled', DISABLED_MESSAGE, 'Nightshift hooks are disabled for this profile or project; enable them explicitly, then open or reopen a native session.');
  }
  if (nativeState.configured === false) {
    return failure('unconfigured', 'nightshift-disabled', 'Nightshift hooks were removed or changed', 'Nightshift hooks were removed or changed; reconcile them explicitly before using Nightshift', 'Reconcile the registered hook definitions, then open or reopen a native session.');
  }
  if (!nativeState.usable) {
    return failure('untrusted', 'hook-activation-required', 'Nightshift hooks are not trusted on this host', 'Nightshift hooks are not trusted on this host; restore native trust and reopen the session', 'Review and trust the installed hook definitions, then open or reopen a native session.');
  }
  return { state: 'usable', code: null, message: null, guidance: 'The hooks are registered; a session opened before they were registered sees them after it restarts.' };
}

async function inspectHooks(registration, cwd, options = {}) {
  const context = inspectionContext(cwd, options);
  if (registration.host === 'codex') {
    const snapshot = await (options.readSnapshot ?? codexSnapshot)(registration.profile, context, options);
    const entries = Object.entries(registration.definitions).map(([event, definition]) => snapshot.native.filter(item => item.eventName === EVENTS[event] && item.command === definition.command));
    return { configured: entries.every(items => items.length === 1), earlier: hasEarlierHook(snapshot.hooks, registration.definitions), edited: hasEditedHook(snapshot.hooks, registration.definitions), disabled: entries.some(items => items.some(item => item.enabled === false)), usable: entries.every(items => items.length === 1 && items[0].enabled && items[0].trustStatus === 'trusted'), entries: entries.flat().map(item => ({ key: item.key, currentHash: item.currentHash, trustStatus: item.trustStatus, enabled: item.enabled })) };
  }
  const snapshot = claudeSnapshot(registration.profile);
  const configured = Object.entries(registration.definitions).every(([event, definition]) => flatten(snapshot.hooks, event).filter(item => isDeepStrictEqual(item.definition, definition)).length === 1);
  const disabled = await claudeHooksDisabled(registration.profile, context, options);
  return { configured, earlier: hasEarlierHook(snapshot.hooks, registration.definitions), edited: hasEditedHook(snapshot.hooks, registration.definitions), disabled, usable: !disabled && configured, entries: [] };
}

// Whether an interrupted write reached settings.json. A write that never did is planned again rather than replayed, as on Codex, because
// the release that staged it may have missed an edit that this release reports as a conflict.
function reconcileClaudeJournal(journal) {
  requireClaudeJournal(journal);
  const { bytes } = claudeSnapshot(journal.profile);
  const current = bytes ? digest(bytes) : null;
  if (current === journal.nextHash) return 'written';
  requireValue(current === journal.expectedHash, 'configuration-conflict', 'Claude settings differ from both saved states; retained recovery files preserve the original and planned bytes');

  return 'not-written';
}

async function reconcileCodexJournal(registration, cwd, options = {}) {
  const pending = registration.pending;
  requireValue(pending?.journal?.type === 'codex', 'invalid-settings-journal', 'No Codex configuration journal is available');
  // Survivors were listed against the writing operation's directory, so the comparison
  // prefers that directory over the recovering caller's, which can differ: recovery runs
  // from the next skill invocation's project, or from none at all during removal. When
  // that directory no longer exists, or the journal predates recording it, the caller's
  // context is used instead: survivors are keyed by the user configuration file, so the
  // comparison below still decides, and removal never waits on a deleted checkout.
  const recorded = pending.journal.context;
  const readSnapshot = options.readSnapshot ?? codexSnapshot;
  const snapshot = await readSnapshot(registration.profile, recorded && fs.existsSync(recorded) ? recorded : inspectionContext(cwd, options), options);
  if (snapshot.version === pending.journal.expectedVersion) return 'not-written';
  // A journal without `registered` was written by 4.0.0, whose setup always registered every hook.
  const registered = pending.remove ? [] : pending.journal.registered ?? Object.keys(pending.definitions);
  const matches = Object.entries(pending.definitions).every(([event, definition]) => {
    const count = flatten(snapshot.hooks, event).filter(item => isDeepStrictEqual(item.definition, definition)).length;

    return count === (registered.includes(event) ? 1 : 0);
  });
  requireValue(matches, 'configuration-conflict', 'Interrupted Codex configuration does not match its prepared result');
  for (const survivor of pending.journal.survivors) {
    const current = snapshot.native.find(item => item.key === survivor.key);
    requireValue(current && current.currentHash === survivor.currentHash && current.trustStatus === survivor.trustStatus && current.enabled === survivor.enabled, 'configuration-conflict', 'Interrupted configuration cannot establish surviving hook identity and trust');
  }
  return 'written';
}

async function applyHooks(registration, cwd, remove = false, beforeWrite = () => {}, options = {}) {
  const context = inspectionContext(cwd, options);
  if (registration.host === 'codex') {
    const readSnapshot = options.readSnapshot ?? codexSnapshot;
    const snapshot = await readSnapshot(registration.profile, context, options);
    const plan = planHooks(snapshot.hooks, registration.definitions, registration.previousDefinitions, remove, snapshot.file, snapshot.native, registration.restoreMissing);
    if (registration.automatic) {
      // The opt-out guard sees every definition the write treats as Nightshift's own, a 3.3.x hook that it replaces included (commitment 13).
      const commands = [...[registration.definitions, ...(registration.previousDefinitions ?? [])].flatMap(definitions => Object.values(definitions)), ...plan.owned].map(definition => definition.command);
      requireValue(!snapshot.native.some(item => commands.includes(item.command) && item.enabled === false), 'nightshift-disabled', DISABLED_MESSAGE);
    }
    if (isDeepStrictEqual(snapshot.hooks, plan.hooks)) return;
    beforeWrite({ type: 'codex', expectedVersion: snapshot.version, survivors: plan.survivors, registered: plan.registered, context });
    await (options.writeHooks ?? writeCodexHooks)(registration.profile, context, snapshot, plan.hooks, options);
    // The survivor comparison is only meaningful against the same listing scope.
    const after = await readSnapshot(registration.profile, context, options);
    for (const survivor of plan.survivors) {
      const current = after.native.find(item => item.key === survivor.key);
      requireValue(current && current.currentHash === survivor.currentHash && current.trustStatus === survivor.trustStatus && current.enabled === survivor.enabled, 'hook-trust-conflict', 'A surviving user hook changed identity or trust during configuration');
    }
    return;
  }
  const snapshot = claudeSnapshot(registration.profile);
  if (registration.automatic) requireValue(await claudeHooksDisabled(registration.profile, context, options) === false, 'nightshift-disabled', DISABLED_MESSAGE);
  const plan = planHooks(snapshot.hooks, registration.definitions, registration.previousDefinitions, remove, null, [], registration.restoreMissing);
  if (isDeepStrictEqual(snapshot.hooks, plan.hooks)) return;
  const bytes = Buffer.from(JSON.stringify({ ...snapshot.value, hooks: plan.hooks }, null, 2) + '\r\n');
  const nonce = randomUUID();
  const prefix = `.nightshift-${nonce}`;
  const next = path.join(registration.profile, prefix + '.next');
  const backup = path.join(registration.profile, prefix + '.backup');
  writeNew(next, bytes);
  if (snapshot.bytes) writeNew(backup, snapshot.bytes);
  const journal = { type: 'claude', profile: registration.profile, target: snapshot.file, next, backup: snapshot.bytes ? backup : null, expectedHash: snapshot.bytes ? digest(snapshot.bytes) : null, nextHash: digest(bytes) };
  beforeWrite(journal);
  recoverClaude(journal, cwd);
}

function requireClaudeJournal(journal) {
  requireValue(journal.type === 'claude' && path.dirname(journal.target) === journal.profile && path.basename(journal.target) === 'settings.json', 'invalid-settings-journal', 'Invalid Claude settings recovery journal');
  for (const file of [journal.next, journal.backup].filter(Boolean)) requireValue(path.dirname(file) === journal.profile && /^\.nightshift-[a-f0-9-]{36}\.(?:next|backup)$/.test(path.basename(file)), 'invalid-settings-journal', 'Recovery file escaped its profile');
}

function recoverClaude(journal, cwd) {
  requireClaudeJournal(journal);
  const request = path.join(journal.profile, `.nightshift-${randomUUID()}.request.json`);
  writeNew(request, JSON.stringify(journal) + '\r\n');
  try {
    const pwsh = resolveTrustedExecutable({ root: cwd, basename: 'pwsh.exe' });
    const result = spawnSync(pwsh, ['-NoProfile', '-File', path.join(__dirname, 'settings-write.ps1'), '-RequestFile', request], { windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024 });
    requireValue(!result.error && result.status === 0, 'configuration-conflict', 'Claude settings could not be safely written');
  } finally { fs.unlinkSync(request); }
}

function discardJournal(journal) {
  if (journal?.type !== 'claude') return;
  for (const [file, expected] of [[journal.next, journal.nextHash], [journal.backup, journal.expectedHash]]) {
    if (!file || !fs.existsSync(file)) continue;
    requireValue(path.dirname(file) === journal.profile && /^\.nightshift-[a-f0-9-]{36}\.(?:next|backup)$/.test(path.basename(file)), 'invalid-settings-journal', 'Recovery cleanup escaped its profile');
    requireValue(digest(readBytes(journal.profile, path.basename(file), 4 * 1024 * 1024)) === expected, 'configuration-conflict', 'Recovery bytes changed; preserve them for inspection');
    fs.unlinkSync(file);
  }
}

module.exports = { EVENTS, applyHooks, classifyHooks, claudeHooksDisabled, claudeSnapshot, codexSnapshot, definitions, discardJournal, flatten, inspectHooks, inspectionContext, planHooks, reconcileClaudeJournal, reconcileCodexJournal, recoverClaude };
