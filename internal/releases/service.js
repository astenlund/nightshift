'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { HOOK_LOCK_WAIT_MS, Registry, registrationKey, sessionKey } = require('./registry');
const bundles = require('./bundles');
const native = require('./native-host');
const configuration = require('./host-config');
const processes = require('./processes');
const { CHANGED_CONCURRENTLY, OLDER_RELEASE_CODE, REMOVED_MESSAGE, isSupportedRelease, ownerFree, pluginIdentity, publishBootstrap, requireSupportedRelease } = require('./administration');
const { CONTEXT_ENV, MODE_ENV, executionResources } = require('./entry');
const { isCreationRequest, requiresOwnershipInventory, isReadOnlyAction, isRuntimeAction, unknownActionMessage } = require('../runtime/actions');
const { isMigrationAction, isReadOnlyMigrationAction, unknownMigrationMessage } = require('../runtime/migration-actions');
const { workerIsActive } = require('../runtime/workers');
const { RUN_STORE_WAIT_MS } = require('../runtime/store');
const reminders = require('../runtime/reminders');
const { parseRunState, runDatabase } = require('../runtime/run-overview');
const { referenceId, reviewDatabase, reviewId, requestedReferenceId, readReviewStore, readReviewReference } = require('../runtime/review-inventory');
const { acceptsRuntimeAction, admitReady, overlapsRuntimeAction } = require('./admission');
const { digest, directory, hostProfile, normalizeRuntimeTarget, parseJson, processAlive, projectRoot, readBytes, replaceFile, requireConsistentRunId, requireValue, text, writeNew } = require('./io');
const { defaultStore } = require('./store-location');

const ENTRIES = Object.freeze({ ready: 'skills/ready/ready.js', unwrap: 'skills/init-backlog/unwrap.js', setup: 'skills/init-backlog/init-backlog.js', runtime: 'internal/runtime/cli.js', migration: 'internal/runtime/migration-cli.js' });
const MAINTENANCE = new Set(['worker-finished', 'review', 'validate', 'dialogue', 'stop']);
// Runtime mutations that belong to the project rather than to a run, so any admitted session may make them under the project's write
// lease, whoever owns the project's delivery.
const PROJECT_ACTIONS = new Set(['leave-old-work']);
const ENTRY_CHOICE = 'Choose ready, unwrap, setup, runtime or migration';
// The registered hooks of every v4 release name this one bootstrap path (commitment 15), which tells a v4 locator from a 3.3.x one.
const V4_BOOTSTRAP = require('./registry').BOOTSTRAP;

function readRun(root, id, waitMs = RUN_STORE_WAIT_MS) {
  if (id !== undefined) requireValue(typeof id === 'string' && id.length > 0, 'run-resource-state-unavailable', 'Record selection cannot be empty or null');
  if (reviewId(id)) return readReviewReference(root, id, waitMs);
  const database = runDatabase(root, waitMs);
  if (!database) return null;
  try {
    const row = id !== undefined ? database.prepare('SELECT id, state FROM runs WHERE id=?').get(id) : database.prepare('SELECT r.id, r.state FROM runs r JOIN active a ON a.id=r.id WHERE a.singleton=1').get();
    if (!row) return null;
    return parseRunState(row, root);
  } finally { database.close(); }
}

// Every saved run of a project, or null when the project has no run database.
function readRunStore(root) {
  requireValue(fs.realpathSync.native(root) === root, 'run-resource-state-unavailable', 'Registered project root changed');
  const reviews = readReviewStore(root);
  const database = runDatabase(root);
  if (!database) return reviews;
  try {
    const rows = database.prepare('SELECT id, state FROM runs LIMIT 10001').all();
    requireValue(rows.length <= 10000, 'run-resource-state-unavailable', 'Registered run inventory exceeds the reconciliation bound');
    const records = [...rows.map(row => parseRunState(row, root)), ...(reviews ?? [])];
    requireValue(records.length <= 10000, 'run-resource-state-unavailable', 'Registered activity inventory exceeds the reconciliation bound');
    return records;
  } finally { database.close(); }
}

// A running record that a Claude Code session other than the given one owns. SQLite picks it out, so no record is loaded.
const OTHER_CLAUDE_OWNER = "SELECT 1 FROM runs WHERE json_extract(state, '$.status')='running' AND json_extract(state, '$.controller.host')='claude' AND json_extract(state, '$.controller.session')<>? LIMIT 1";

function activeWorkers(run) { return (run?.workers ?? []).some(workerIsActive); }

// Whether SQLite refused a read or a write because another connection held the database past the wait, which is transient contention
// rather than a defect of the saved state.
function isBusy(error) {
  return [5, 6].includes(error?.errcode) || /database (?:table )?is locked|database is busy/i.test(error?.message ?? '');
}

// The run and progress token that a contended Stop counts against: read now when the store allows it, otherwise as the bootstrap read
// them before it routed the hook, and null when neither names the run.
function contendedRun(project, runId, bootstrapRun) {
  if (!project || !runId) return null;
  try {
    const token = reminders.currentToken(project, runId);
    if (token) return { id: runId, token };
  } catch { /* A store that contention still holds leaves the bootstrap's earlier read. */ }

  return bootstrapRun?.id === runId ? bootstrapRun : null;
}

// The Stop decision for a session known to own the running run when another Nightshift process kept the hook from its saved state
// after the hook established that Nightshift is enabled (commitment 13). The turn continues, since another writer never ends
// continuation (commitment 10), but the block is a reminder: it counts against the run's current progress token as an ordinary
// reminder does, and once the reminders are spent the turn ends as an ordinary Stop would (commitment 8). This Stop also uses up the
// session's recorded wait, which covers only the next observed Stop (commitment 10). Only a count that cannot be taken leaves the block
// uncounted.
function contendedStop(project, run, error, bootstrap, key, session) {
  const block = { decision: 'block', reason: `Nightshift could not read its saved state because another Nightshift process held it: ${error.message}. This session owns the project's running run, whose work remains incomplete. Read the run's status again through the retained launcher ${bootstrap} with registration ${key}, then continue the remaining work.` };
  if (!run) return block;
  let counted;
  try {
    reminders.spendWait(project, run.id, session);
    counted = reminders.remind(project, run.id, run.token);
  } catch {
    return block;
  }

  return counted.issued ? block : { continue: false, stopReason: reminders.EXHAUSTED_REASON };
}

// A run that its own release continues: marked running or stopped. A run marked complete counts as finished (commitment 16).
function unfinished(run) {
  return Boolean(run) && ['running', 'stopped'].includes(run.status);
}

function operationEnded(value) {
  return processAlive(value.pid) === false && (value.phase === 'prepared' || value.contained === true && processAlive(value.runnerPid) === false && processAlive(value.childPid) === false);
}

function projectOperationActive(registry, project, ignoreEnded = false) {
  return registry.list('operation').some(entry => entry.value.kind === 'entry' && entry.value.project === project && !(entry.value.entry === 'migration' ? isReadOnlyMigrationAction(entry.value.migrationAction) : isReadOnlyAction(entry.value.runtimeAction)) && (!ignoreEnded || !operationEnded(entry.value)));
}

// Whether every active operation of the project is a review dispatch of the run and session that a further dispatch names. Dispatches only
// read the project and record their own workers, so a release that says so admits them beside each other; every other mutation still waits.
function besideDispatches(registry, { bundle, project }, request, key, runId) {
  if (request.entry !== 'runtime' || request.request.action !== 'dispatch' || !runId || !overlapsRuntimeAction(bundle, 'dispatch')) return false;

  return registry.list('operation').map(entry => entry.value)
    .filter(value => value.kind === 'entry' && value.project === project && !(value.entry === 'migration' ? isReadOnlyMigrationAction(value.migrationAction) : isReadOnlyAction(value.runtimeAction)))
    .every(value => value.entry === 'runtime' && value.runtimeAction === 'dispatch' && value.registration === key && value.session === request.session && value.admittedRunId === runId);
}

// Recording the recipient's reply to the project's completed delivery report is the one mutation another admitted session may make,
// because a completed delivery cannot be adopted and its owning session may be gone.
function completedReportConfirmation(request, run, host, session) {
  return request.entry === 'runtime' && request.request?.action === 'report-delivered' && Boolean(run) && (run.kind ?? 'delivery') === 'delivery' && run.status === 'complete' && !(run.controller?.host === host && run.controller?.session === session);
}

function requireConfirmableReport(run, current, store) {
  requireValue(run.id === current?.id && run.resourceMode === 'bound' && executionResources(run)?.store === store, 'report-confirmation-unavailable', 'Another session can confirm only the report of the project\'s current completed delivery in this retained store');
}

function cleanOperationFiles(project, operation) {
  const relative = `.tmp/nightshift/${operation}`;
  const temporary = path.join(project, relative);
  if (!fs.existsSync(temporary)) return;
  directory(project, relative);
  for (const file of fs.readdirSync(temporary)) fs.unlinkSync(path.join(temporary, file));
  fs.rmdirSync(temporary);
}

function configurationFields(value) {
  return Object.fromEntries(['schema', 'key', 'host', 'profile', 'pluginId', 'bootstrap', 'baseBundle', 'definitions'].map(key => [key, value[key]]));
}

// The fields that a finished pending operation leaves on its registration. 4.0.0 could begin one with a 3.3.x copy after a downgrade; such
// a copy never replaces the saved v4 copy, which maintenance of finished records may still need.
function pendingFields(registry, registration) {
  const fields = configurationFields({ ...registration, ...(registration.pending ?? {}) });
  const supported = isSupportedRelease(registry.get('bundle', fields.baseBundle)?.version);

  return supported || !registration.baseBundle ? fields : { ...fields, baseBundle: registration.baseBundle };
}

function locatorState(profile) {
  const file = path.join(profile, 'nightshift-resources.json');
  if (!fs.existsSync(file)) return { file, bytes: null, value: null };
  const bytes = readBytes(profile, 'nightshift-resources.json', 65536);
  const value = parseJson(bytes, 'Nightshift host locator');
  requireValue(value?.schema === 1 && typeof value.store === 'string' && path.isAbsolute(value.store) && typeof value.registration === 'string', 'configuration-conflict', 'The host resource locator is not a recognized Nightshift file');
  return { file, bytes, value };
}

// Whether a locator names a 3.3.x installation, whose store v4 never opens and whose hooks v4 setup replaces (commitment 17): its
// bootstrap is a launcher under launchers/<hash>/, where every v4 locator names its store's one v4 bootstrap path.
function earlierLocator(value) {
  return Boolean(value) && typeof value.bootstrap === 'string' && path.relative(value.store, value.bootstrap).split(path.sep).join('/') !== V4_BOOTSTRAP;
}

class ReleaseService {
  constructor(store = defaultStore(), dependencies = {}, context = {}) {
    this.store = fs.existsSync(store) ? fs.realpathSync.native(store) : path.resolve(store);
    this.overrides = dependencies;
    this.dependencies = { discover: native.discover, isEnabled: dependencies.discover ? async (...args) => { await dependencies.discover(...args); return true; } : native.isEnabled, inspectHooks: configuration.inspectHooks, applyHooks: configuration.applyHooks, reconcileCodexJournal: configuration.reconcileCodexJournal, discardJournal: configuration.discardJournal, nativeOwner: processes.nativeOwner, ownerAlive: processes.ownerAlive, runContained: processes.runContained, readRun, readReviewStore, ...dependencies };
    this.context = context;
    // One operation asks the host the same Claude settings question several times; the answer cannot change within it.
    this.settingsCache = new Map();
  }

  // Process inspection options for this operation: a registered hook keeps the shorter budget that fits its host timeout.
  inspection(onFailure, budgetMs = this.context.nativeHook ? processes.HOOK_INSPECTION_BUDGET_MS : processes.INSPECTION_BUDGET_MS) {
    return { budgetMs, onFailure };
  }

  // Runs `action` in a registry write transaction, or with `read`, outside one, so that another process's write transaction does not
  // keep it from the records.
  registry(action, options = {}) {
    const registry = new Registry(this.store, this.context.nativeHook && !options.nonblocking ? { ...options, busyTimeoutMs: HOOK_LOCK_WAIT_MS } : options);
    this.store = registry.root;
    try { return options.read ? action(registry) : registry.transaction(action); }
    finally { registry.close(); }
  }

  registration(key, options = {}) {
    return this.registry(registry => {
      const value = registry.get('registration', text(key, 'registration'));
      requireValue(value?.schema === 1 && value.key === key && ['codex', 'claude'].includes(value.host) && path.isAbsolute(value.profile), 'release-setup-required', 'Nightshift host registration is missing or invalid');
      return value;
    }, options);
  }

  publishLocator(registration) {
    const previous = locatorState(registration.profile);
    requireValue(!previous.value || previous.value.store === this.store || previous.value.state === 'removed' || earlierLocator(previous.value), 'configuration-conflict', 'This profile points to another retained store; remove that registration before replacing it');
    const value = { schema: 1, store: this.store, registration: registration.key, bootstrap: registration.bootstrap, state: registration.state };
    replaceFile(previous.file, Buffer.from(JSON.stringify(value, null, 2) + '\r\n'), previous.bytes);
    return previous.file;
  }

  async captureCurrent(registration, identity, consume, cwd, options = {}) {
    let failure;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const source = await this.dependencies.discover(registration.host, registration.profile, registration.pluginId, cwd ?? registration.profile, { profileScoped: cwd === undefined, project: options.project ?? cwd });
        requireSupportedRelease(source.version);
        return this.registry(registry => { const bundle = bundles.capture(registry, source.root, { identity, version: source.version }); return consume ? consume(registry, bundle) : bundle; });
      } catch (error) {
        failure = error;
        if (!['ENOENT', 'release-read-failed', 'release-content-mismatch', 'release-inventory-mismatch', 'release-version-mismatch', 'installation-unavailable', 'native-host-request-failed'].includes(error.code)) throw error;
      }
    }
    throw failure;
  }

  // What became of an interrupted hook write: `written`, `not-written`, or `unknown` when the configuration matches neither saved state or
  // cannot be read. Setup then plans again from the current configuration, which keeps every edit; an unfinished removal refuses instead.
  async reconcileJournal(registration, project) {
    const { journal, remove } = registration.pending;
    try {
      if (journal.type === 'claude') return configuration.reconcileClaudeJournal(journal);
      requireValue(journal.type === 'codex', 'invalid-settings-journal', 'Unknown host configuration recovery format');

      return await (this.overrides.reconcileCodexJournal ?? configuration.reconcileCodexJournal)(registration, registration.profile, { project, cache: this.settingsCache, readSnapshot: (profile, context) => configuration.codexSnapshot(profile, context, { project }) });
    } catch (error) {
      if (remove || error.code === 'invalid-settings-journal') throw error;

      return 'unknown';
    }
  }

  // Deletes the staged copies of the Claude Code settings. The operation's result is saved elsewhere, so a file that stays harms nothing.
  discardStagedFiles(journal) {
    try { this.dependencies.discardJournal(journal); } catch { /* Another process can hold the file open, and changed bytes are kept. */ }
  }

  // Does the same after a failed write, but keeps the copies when the settings match neither saved state.
  discardSettledFiles(journal) {
    if (journal?.type !== 'claude') return;
    try { configuration.reconcileClaudeJournal(journal); } catch { return; }
    this.discardStagedFiles(journal);
  }

  async recoverPending(key, project) {
    let registration = this.registration(key);
    if (!registration.pending || !registration.pending.journal && registration.pending.remove) return registration;
    requireValue(['key', 'host', 'profile', 'pluginId'].every(field => registration.pending[field] === registration[field]), 'configuration-conflict', 'Pending Nightshift preparation belongs to a different registration');
    const token = randomUUID();
    registration = this.registry(registry => {
      const value = registry.get('registration', key);
      requireValue(ownerFree(value), 'release-setup-busy', 'Another process owns configuration recovery');
      value.pending.ownerPid = process.pid;
      value.pending.ownerToken = token;
      registry.put('registration', key, value);
      return value;
    });
    const journal = registration.pending.journal;
    try {
      const bundle = this.registry(registry => bundles.verifiedRecord(registry, registration.pending.baseBundle));
      // 4.0.0 could begin a setup with a 3.3.x copy after a downgrade. v4 runs no code of such a copy and never commits it: the
      // registration stays unfinished until setup captures the installed v4 release.
      const older = !isSupportedRelease(bundle.version);
      let outcome;
      if (!journal && older) outcome = 'not-written';
      else if (!journal) {
        const pending = registration.pending;
        requireValue(isDeepStrictEqual(pending.definitions, require(path.join(bundle.root, 'internal/releases/host-config.js')).definitions(registration.host, pending.bootstrap, key)), 'invalid-settings-journal', 'Pending Nightshift hook definitions are incomplete or changed');
        // Hooks that cannot be read now are read again by the setup that finishes this one, which lets runtime work continue without them.
        const nativeState = await this.dependencies.inspectHooks({ ...registration, ...configurationFields(pending) }, registration.profile, { project, cache: this.settingsCache }).catch(() => null);
        outcome = nativeState?.configured === true ? 'written' : 'not-written';
      } else outcome = await this.reconcileJournal(registration, project);
      // The files of a write that never happened go first: an interruption here finds the same outcome again.
      if (outcome === 'not-written') this.discardStagedFiles(journal);
      this.registry(registry => {
        const value = registry.get('registration', key);
        requireValue(value.pending?.ownerToken === token, 'release-setup-conflict', 'Configuration recovery ownership changed');
        if (outcome === 'written' && older && !value.pending.remove) registry.put('registration', key, { ...value, pending: { ...value.pending, ownerPid: null, journal: null } });
        else if (outcome === 'written') registry.put('registration', key, { ...value, ...pendingFields(registry, value), state: value.pending.remove ? 'removed' : 'registered', pending: null });
        else registry.put('registration', key, { ...value, pending: { ...value.pending, ownerPid: null, journal: outcome === 'not-written' && journal?.type === 'codex' ? journal : null } });
      });
      if (outcome === 'written') this.discardStagedFiles(journal);
    } catch (error) {
      this.registry(registry => { const value = registry.get('registration', key); if (value.pending?.ownerToken === token) { value.pending.ownerPid = null; value.pending.error = error.code ?? 'configuration-recovery-failed'; registry.put('registration', key, value); } });
      throw error;
    }
    return this.registration(key);
  }

  async prepare(request) {
    requireValue(Object.hasOwn(ENTRIES, request.entry), 'unknown-release-entry', ENTRY_CHOICE);
    return require('./preparation').prepare(this, request, locatorState);
  }

  async setup(request) {
    const host = request.host;
    const automatic = request.automatic === true;
    const profile = projectRoot(hostProfile(host, request.profile));
    const project = request.project === undefined ? undefined : projectRoot(request.project);
    const key = registrationKey(host, profile);
    const locator = locatorState(profile);
    requireValue(!locator.value || locator.value.store === this.store || locator.value.state === 'removed' || earlierLocator(locator.value), 'configuration-conflict', 'This profile is already attached to another retained store');
    const pluginId = pluginIdentity(request);
    this.registry(() => {}, { create: true });
    let current = this.registry(registry => registry.get('registration', key));
    if (automatic) requireValue(locator.value?.state !== 'removed' && current?.state !== 'removed' && current?.pending?.remove !== true, 'nightshift-disabled', REMOVED_MESSAGE);
    requireValue(ownerFree(current), 'release-setup-busy', 'Another host configuration operation is active or unreconciled');
    if (current?.pending?.journal) current = await this.recoverPending(key, project);
    const reservation = randomUUID();
    const bundle = await this.captureCurrent({ host, profile, pluginId }, undefined, (registry, captured) => {
      registry.put('operation', reservation, { schema: 1, kind: 'capture', state: 'running', pid: process.pid, registration: key, bundle: captured.key });
      return captured;
    }, undefined, { project });
    // The installed release supplies the hook definitions; this release plans and writes them, so an older v4 release's planner cannot
    // overwrite an edit or restore a hook that the user removed.
    const retainedConfiguration = require(path.join(bundle.root, 'internal/releases/host-config.js'));
    const applyHooks = this.overrides.applyHooks ?? configuration.applyHooks;
    const inspectHooks = this.overrides.inspectHooks ?? configuration.inspectHooks;
    const nonce = randomUUID();
    const pending = this.registry(registry => {
      const previous = registry.get('registration', key);
      if (automatic) requireValue(JSON.stringify(previous) === JSON.stringify(current), 'release-registration-changed', CHANGED_CONCURRENTLY);
      requireValue(ownerFree(previous), 'release-setup-busy', 'Another host configuration operation owns this registration');
      const { bootstrap } = publishBootstrap(registry, bundle);
      const definitions = retainedConfiguration.definitions(host, bootstrap, key);
      const value = { schema: 1, key, host, profile, pluginId, bootstrap, baseBundle: bundle.key, definitions, ownerPid: process.pid, ownerToken: nonce, remove: false, journal: null };
      registry.put('registration', key, { ...(previous ?? { schema: 1, key, host, profile, pluginId, state: 'preparing' }), pending: value });
      registry.remove('operation', reservation);
      // The hooks a 3.3.x installation registered for this profile are replaced (commitment 17): host-config recognizes them by the
      // registration key and hook flag they carry.
      return { ...value, automatic, restoreMissing: request.restoreMissing !== false, replacesEarlier: true, previousDefinitions: [previous?.definitions, previous?.pending?.definitions].filter(Boolean) };
    });
    let journal;
    const commit = () => this.registry(registry => {
      const value = registry.get('registration', key);
      requireValue(value.pending?.ownerToken === nonce, 'release-setup-conflict', 'Host configuration ownership changed');
      registry.put('registration', key, { ...value, ...value.pending, state: 'registered', pending: null, ownerPid: undefined, ownerToken: undefined, journal: undefined, remove: undefined });
    });
    let hookRepair = null;
    try {
      await applyHooks(pending, profile, false, value => {
        journal = value;
        this.registry(registry => { const saved = registry.get('registration', key); requireValue(saved.pending?.ownerToken === nonce, 'release-setup-conflict', 'Host configuration ownership changed'); saved.pending.journal = journal; registry.put('registration', key, saved); });
      }, { project, cache: this.settingsCache });
      commit();
      this.discardStagedFiles(journal);
    } catch (error) {
      const committed = current?.state === 'registered';
      if (automatic && (committed || request.runtimeWork === true)) {
        // Runtime work runs without hooks (commitment 11), so a failed hook write never blocks it: a committed registration returns to its
        // committed state, and a first preparation registers the resources. The next preparation reads the configuration again.
        this.discardSettledFiles(journal);
        if (committed) this.registry(registry => { requireValue(registry.get('registration', key)?.pending?.ownerToken === nonce, 'release-setup-conflict', 'Host configuration ownership changed'); registry.put('registration', key, { ...current, pending: null }); });
        else commit();
        if (request.runtimeWork !== true) throw error;
        if (error.code !== 'nightshift-disabled') hookRepair = { code: error.code ?? 'configuration-failed', message: error.message };
      } else {
        this.registry(registry => { const value = registry.get('registration', key); if (value?.pending?.ownerToken === nonce) { value.pending.ownerPid = null; value.pending.error = error.code ?? 'configuration-failed'; registry.put('registration', key, value); } });
        throw error;
      }
    }
    const registration = this.registration(key);
    let nativeState;
    try { nativeState = await inspectHooks(registration, profile, { project, cache: this.settingsCache }); }
    catch (error) { nativeState = { configured: false, disabled: false, usable: false, cause: error.message, entries: [] }; }
    const locatorFile = this.publishLocator(registration);
    return { registration: key, bootstrap: registration.bootstrap, locator: locatorFile, native: nativeState, next: configuration.classifyHooks(nativeState).guidance, ...(hookRepair ? { hookRepair } : {}) };
  }

  async status(key, session, project) {
    let saved;
    try {
      saved = this.registry(registry => ({ registrations: registry.list('registration').map(entry => ({ key: entry.key, host: entry.value.host, profile: entry.value.profile, state: entry.value.state, bootstrap: entry.value.bootstrap, baseBundle: entry.value.baseBundle ?? null, pending: entry.value.pending ? { remove: entry.value.pending.remove, error: entry.value.pending.error, journal: entry.value.pending.journal, baseBundle: entry.value.pending.baseBundle ?? null } : null })), sessions: registry.list('session').map(entry => ({ key: entry.key, ...entry.value })), operations: registry.list('operation').map(entry => ({ key: entry.key, ...entry.value })), bundles: registry.list('bundle').map(entry => ({ key: entry.key, identity: entry.value.identity, root: entry.value.root })) }));
    } catch (error) {
      if (error.code === 'release-setup-required') return { state: 'not-configured', store: this.store };
      throw error;
    }
    if (key) {
      const registration = this.registration(key);
      saved.native = await this.dependencies.inspectHooks(registration, registration.profile, { project, cache: this.settingsCache });
    }
    return { state: 'configured', store: this.store, ...saved };
  }

  // The registration's saved copy of the installed release. 4.0.0 could save a 3.3.x copy there after a downgrade, which v4 never runs;
  // preparing the installed v4 release again replaces it.
  savedBase(registry, registration) {
    const bundle = bundles.verifiedRecord(registry, registration.baseBundle);
    requireSupportedRelease(bundle.version);

    return bundle;
  }

  // The installed release, captured from the enabled installation; it becomes the registration's base, which the bootstrap starts.
  // A maintenance operation that bears on no saved record reuses that base without capturing it again.
  // `reuseBase` serves the saved base without discovering the installed release; `baseOnFailure` falls back to it only when discovery
  // fails or finds a release older than v4, so maintenance of a finished record keeps working while the plugin is disabled, removed or
  // returned to 3.3.x.
  async installed(registration, project, reuseBase, baseOnFailure = false) {
    const base = () => this.registry(registry => this.savedBase(registry, registration));
    if (reuseBase && registration.baseBundle) return base();
    if (baseOnFailure && registration.baseBundle) {
      try { return await this.installed(registration, project, false); } catch (error) {
        if (!['installation-unavailable', OLDER_RELEASE_CODE].includes(error?.code)) throw error;
        return base();
      }
    }

    return this.captureCurrent(registration, undefined, (registry, bundle) => {
      const current = registry.get('registration', registration.key);
      if (current?.state === 'registered' && !current.pending && current.baseBundle !== bundle.key) {
        const { bootstrap } = publishBootstrap(registry, bundle);
        registry.put('registration', registration.key, { ...current, bootstrap, baseBundle: bundle.key });
      }
      return bundle;
    }, project);
  }

  // Chooses the release that serves an operation (commitment 16): an operation that continues an unfinished run uses the release that
  // created it, whichever session performs it, and anything else uses the installed release. The session's lookup records what it used.
  async resolve(key, request, maintenance = false) {
    request = normalizeRuntimeTarget(request);
    requireConsistentRunId(request);
    requireValue(request.entry === undefined || Object.hasOwn(ENTRIES, request.entry), 'unknown-release-entry', ENTRY_CHOICE);
    const registration = this.registration(key);
    const session = text(request.session, 'native session');
    const project = projectRoot(request.project);
    const skey = sessionKey(key, session);
    requireValue(maintenance || registration.state === 'registered' && !registration.pending, registration.state === 'removed' ? 'nightshift-disabled' : 'release-setup-required', registration.state === 'removed' ? REMOVED_MESSAGE : 'Complete host setup and resource registration before Nightshift work');
    const adoption = request.entry === 'runtime' && request.request?.action === 'adopt';
    if (adoption) {
      requireValue(!maintenance, 'adoption-admission-required', 'Adoption requires current authenticated runtime admission');
      requireValue(typeof requestedReferenceId(request.request) === 'string' && Number.isSafeInteger(request.request.revision) && request.request.revision >= 0, 'invalid-adoption-request', 'Adoption must identify its record and observed revision');
      text(request.request.authority, 'adoption authority');
    }
    if (request.entry === 'ready' && !maintenance) await admitReady(this, registration, project);
    if (!maintenance) await this.dependencies.isEnabled(registration.host, registration.profile, registration.pluginId, project);
    const runId = request.entry === 'runtime' ? requestedReferenceId(request.request) ?? request.runId : undefined;
    const requestedRun = request.entry === 'runtime' ? (runId ? this.dependencies.readRun(project, runId) : this.dependencies.readRun(project)) : null;
    const creating = request.entry === 'runtime' && isCreationRequest(request.request);
    // A creation that replays its own record continues that record: a handover that repeats the current run's acceptance, or an opening
    // that names an existing review context. Any other creation is new work.
    const replay = creating && (request.request.action === 'open-review'
      ? reviewId(runId) !== null && Boolean(requestedRun)
      : typeof request.request.handoverId === 'string' && request.request.handoverId === requestedRun?.acceptance?.handoverId);
    // A project decision continues no run, so it never takes the release of the run that happens to be active.
    const projectAction = request.entry === 'runtime' && PROJECT_ACTIONS.has(request.request?.action);
    const continuing = !projectAction && (!creating || replay);
    // Every operation on a finished record uses the installed release, a replay of its creation included; the runtime accepts such a
    // replay when only the executing release differs from the saved one (commitment 16).
    const runResources = continuing && unfinished(requestedRun) ? executionResources(requestedRun) : null;
    if (continuing && unfinished(requestedRun) && !runResources) requireValue(false, 'legacy-release-reconciliation', 'This run has no retained release identity');
    if (adoption) {
      const current = requestedRun?.kind === 'review' ? this.dependencies.readRun(project, referenceId(requestedRun)) : this.dependencies.readRun(project);
      requireValue(requestedRun && requestedRun.id === current?.id && unfinished(requestedRun), 'adoption-run-unavailable', 'Only a current unfinished record can be adopted');
      requireValue(requestedRun.resourceMode === 'bound' && runResources?.store === this.store, 'adoption-resource-conflict', 'Adoption requires the same retained store and bound resource mode');
    }
    // Operations on a finished record use the installed release (commitment 16), so they capture it, as an update may have changed it.
    const bundle = runResources
      ? this.registry(registry => bundles.availableIdentity(registry, runResources.identity))
      : await this.installed(registration, project, maintenance && request.entry !== 'migration' && !requestedRun, maintenance && request.entry !== 'migration');
    requireValue(bundle, 'release-unavailable', `The release ${runResources?.identity ?? ''} that this run uses is no longer retained in this store`);
    const binding = this.registry(registry => {
      const value = { ...(registry.get('session', skey) ?? { schema: 1, registration: key, session, projects: [], createdAt: new Date().toISOString() }), state: 'bound', identity: bundle.identity, bundle: bundle.key };
      if (!value.projects.includes(project)) value.projects.push(project);
      registry.put('session', skey, value);
      registry.put('project', digest(project), { schema: 1, root: project });
      return value;
    });

    return { binding, bundle, registration, project, administrative: request.entry === 'migration', boundBy: runResources ? { kind: 'run', runId: referenceId(requestedRun) } : null };
  }

  reconcileOperations(registry) {
    for (const { key, value } of registry.list('operation')) {
      if (key === this.context.bootstrapOperation || processAlive(value.pid) !== false) continue;
      if (['bootstrap', 'capture'].includes(value.kind) || value.phase === 'prepared' || value.contained === true && processAlive(value.runnerPid) === false && processAlive(value.childPid) === false) {
        if (value.kind === 'entry') cleanOperationFiles(value.project, key);
        registry.remove('operation', key);
      }
    }
  }

  // The requesting session's native process, which the administrative close and Ready compare with a former controller's claim for the
  // takeover rule after /clear (commitment 12). An observation that fails leaves the rule unmet, which keeps the ordinary liveness check.
  requesterProcess(registration) {
    try {
      const owner = this.dependencies.nativeOwner(registration.host, registration.profile, this.inspection(() => {}));

      return owner && Number.isSafeInteger(owner.pid) && typeof owner.created === 'string' ? { pid: owner.pid, created: owner.created, name: owner.name ?? null } : null;
    } catch {
      return null;
    }
  }

  // Whether another Claude Code session owns a running record, the only case in which Ready needs the requester's process, so that every
  // other Ready starts no process inspection. Each store is judged on its own, because Ready still describes the records of a readable
  // store when it reports the other one as unavailable.
  ownedByOtherClaudeSession({ registration, project }, session) {
    if (registration.host !== 'claude') return false;

    return [runDatabase, reviewDatabase].some(open => {
      let database;
      try {
        database = open(project, RUN_STORE_WAIT_MS);

        return database?.prepare(OTHER_CLAUDE_OWNER).get(session) !== undefined;
      } catch {
        return false;
      } finally { database?.close(); }
    });
  }

  async run(key, request) {
    request = normalizeRuntimeTarget(request, true);
    requireValue(Object.hasOwn(ENTRIES, request.entry), 'unknown-release-entry', ENTRY_CHOICE);
    requireValue(request.timeoutMs === undefined || Number.isSafeInteger(request.timeoutMs) && request.timeoutMs > 0 && request.timeoutMs <= processes.MAX_OPERATION_TIMEOUT_MS, 'invalid-operation-timeout', 'Operation timeout must be a positive integer no greater than one hour');
    if (request.entry === 'runtime') requireValue(request.request && typeof request.request === 'object' && !Array.isArray(request.request) && isRuntimeAction(request.request.action), 'invalid-runtime-request', unknownActionMessage(request.request?.action));
    if (request.entry === 'migration') requireValue(request.request && typeof request.request === 'object' && !Array.isArray(request.request) && isMigrationAction(request.request.action), 'invalid-migration-request', unknownMigrationMessage(request.request?.action));
    if (request.entry === 'setup') requireValue(request.options === undefined || request.options && typeof request.options === 'object' && !Array.isArray(request.options), 'invalid-setup-options', 'Setup options must be an object');
    if (request.entry === 'unwrap') requireValue((request.target === undefined || typeof request.target === 'string' && request.target.length > 0) && (request.write === undefined || typeof request.write === 'boolean'), 'invalid-unwrap-options', 'Unwrap target and write options have invalid types');
    requireConsistentRunId(request);
    const readOnly = request.entry === 'runtime' && isReadOnlyAction(request.request.action) || request.entry === 'migration' && isReadOnlyMigrationAction(request.request.action);
    const maintenance = readOnly || request.entry === 'runtime' && MAINTENANCE.has(request.request.action);
    const canonical = request.entry === 'runtime' ? requiresOwnershipInventory(request.request) : request.entry === 'migration' ? !readOnly : request.entry === 'unwrap' && request.write === true || request.entry === 'setup';
    const resolved = await this.resolve(key, request, maintenance);
    if (request.entry === 'runtime') requireValue(acceptsRuntimeAction(resolved.bundle, request.request.action), 'invalid-runtime-request', unknownActionMessage(request.request.action));
    const requesterProcess = request.entry === 'migration' || request.entry === 'ready' && this.ownedByOtherClaudeSession(resolved, request.session) ? this.requesterProcess(resolved.registration) : null;
    const operation = randomUUID();
    const context = this.registry(registry => {
      const run = request.entry === 'runtime' ? this.dependencies.readRun(resolved.project, requestedReferenceId(request.request)) : null;
      this.reconcileOperations(registry);
      requireValue(readOnly || !projectOperationActive(registry, resolved.project, !canonical) || besideDispatches(registry, resolved, request, key, run?.id), 'resource-operation-busy', 'A project operation is active or its termination is uncertain');
      if (!readOnly && request.entry === 'runtime' && !isCreationRequest(request.request) && !PROJECT_ACTIONS.has(request.request.action) && request.request.action !== 'adopt' && run && run.status !== 'closed') {
        if (completedReportConfirmation(request, run, resolved.registration.host, request.session)) requireConfirmableReport(run, this.dependencies.readRun(resolved.project), registry.root);
        else {
          const resources = executionResources(run);
          requireValue(resources?.store === registry.root && resources.registration === key && resources.session === request.session && run.controller.host === resolved.registration.host && run.controller.session === request.session, 'resource-owner-mismatch', 'Only the current execution binding and controller can mutate this run');
        }
      }
      // Taken before the contained launch starts its timer, so the runtime sees a deadline no later than the actual one.
      const operationDeadlineUtc = new Date(Date.now() + (request.timeoutMs ?? processes.MAX_OPERATION_TIMEOUT_MS)).toISOString();
      const value = { schema: 1, mode: 'bound', store: registry.root, registration: key, host: resolved.registration.host, session: request.session, identity: resolved.bundle.identity, bundle: resolved.bundle.key, project: resolved.project, operation, operationDeadlineUtc, release: { version: resolved.bundle.version, identity: resolved.bundle.identity }, ...(resolved.administrative ? { administrative: true } : {}), ...(requesterProcess ? { requesterProcess } : {}) };
      registry.put('operation', operation, { ...value, kind: 'entry', entry: request.entry, state: 'running', phase: 'prepared', pid: process.pid, implementationBundle: this.context.implementationBundle ?? resolved.bundle.key, maintenance, runtimeAction: request.entry === 'runtime' ? request.request.action : null, migrationAction: request.entry === 'migration' ? request.request.action : null, runId: request.entry === 'runtime' ? requestedReferenceId(request.request) ?? null : null, admittedRunId: run?.id ?? null });
      return value;
    });
    let temporary;
    let terminated = false;
    let launchAttempted = false;
    try {
      temporary = directory(resolved.project, `.tmp/nightshift/${operation}`, true);
      let args;
      if (request.entry === 'ready') args = [resolved.project];
      else if (request.entry === 'unwrap') {
        const target = path.resolve(resolved.project, request.target ?? '.nightshift');
        const relative = path.relative(resolved.project, target);
        requireValue(relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative), 'resource-project-mismatch', 'Unwrap target escaped its admitted project');
        args = [...(request.write === true ? ['--write'] : []), target];
      } else {
        const file = path.join(temporary, 'request.json');
        const value = structuredClone(['runtime', 'migration'].includes(request.entry) ? request.request : request.options ?? {});
        if (request.entry === 'runtime') {
          const identityField = isCreationRequest(value) ? 'controller' : !isReadOnlyAction(value.action) ? 'actor' : null;
          if (identityField) {
            const identity = { host: resolved.registration.host, session: request.session };
            const supplied = value[identityField];
            requireValue(supplied === undefined || supplied?.host === identity.host && supplied?.session === identity.session, 'resource-actor-conflict', 'Runtime identity must match the admitted native session');
            value[identityField] = identity;
          }
        }
        if (request.entry === 'migration' && !readOnly) {
          const identity = { host: resolved.registration.host, session: request.session };
          const supplied = value.actor;
          requireValue(supplied === undefined || supplied?.host === identity.host && supplied?.session === identity.session, 'resource-actor-conflict', 'Administrative actor must match the admitted native session');
          value.actor = identity;
        }
        writeNew(file, JSON.stringify(value) + '\r\n');
        if (request.entry === 'migration') this.registry(registry => {
          const running = registry.get('operation', operation);
          requireValue(running?.state === 'running' && running.migrationAction === value.action, 'migration-request-mismatch', 'Administrative admission changed before launch');
          running.migrationRequestHash = digest(Buffer.from(JSON.stringify(value)));
          registry.put('operation', operation, running);
        });
        args = ['runtime', 'migration'].includes(request.entry) ? [resolved.project, file] : [request.setupAction ?? 'inspect', resolved.project, file];
      }
      this.registry(registry => { const value = registry.get('operation', operation); value.phase = 'launching'; registry.put('operation', operation, value); });
      launchAttempted = true;
      return await this.dependencies.runContained(process.execPath, [path.join(resolved.bundle.root, ENTRIES[request.entry]), ...args], {
        cwd: resolved.project, env: { ...process.env, [CONTEXT_ENV]: JSON.stringify(context), [MODE_ENV]: 'bound' }, timeoutMs: request.timeoutMs,
        onPrepared: info => this.registry(registry => { const value = registry.get('operation', operation); value.runnerPid = info.runnerPid; registry.put('operation', operation, value); }),
        onStarted: info => this.registry(registry => { const value = registry.get('operation', operation); value.phase = 'contained'; value.childPid = info.pid; value.runnerPid = info.runnerPid; value.contained = info.contained; registry.put('operation', operation, value); }),
        onFinished: info => { terminated = info.descendantsReclaimed; },
      });
    } finally {
      if (terminated || !launchAttempted) {
        if (temporary) cleanOperationFiles(resolved.project, operation);
        this.registry(registry => registry.remove('operation', operation));
      }
    }
  }

  // A registered hook. A disabled plugin's hooks do nothing (commitment 13). An unfinished run that the hook's session owns is served
  // by the run's own release; anything else by the installed release. The hook reads the registry outside a write transaction, so that
  // another process's write transaction does not keep it from checking enablement.
  async hook(key, input) {
    let ownerRun = null;
    // Whether this service read the run store, and the error of a read that failed. Until the read succeeds, the bootstrap's own
    // ownership read (true, false, or null when it could not read the store) says whether this session owns a running run.
    let ownerRead = false;
    let readError = null;
    let registration;
    let project = null;
    // Only a hook that has established that Nightshift is enabled may continue a turn on contention (commitment 13).
    let enabled = false;
    try {
      project = require('../runtime/hook').projectRoot(input.cwd);
      registration = this.registration(key, { read: true });
      if (registration.state !== 'registered' || registration.pending) return {};
      try { await this.dependencies.isEnabled(registration.host, registration.profile, registration.pluginId, project ?? input.cwd); } catch { return {}; }
      enabled = true;
      // A Stop waits out a commit in the run store, as the bootstrap's ownership read does, so its owner keeps the run's own release and
      // the recovery message; other hooks do not wait.
      try {
        ownerRun = project ? this.dependencies.readRun(project, undefined, input.hook_event_name === 'Stop' ? RUN_STORE_WAIT_MS : 0) : null;
        ownerRead = true;
      } catch (error) { readError = error; }
      const owned = ownerRun?.controller?.host === registration.host && ownerRun.controller.session === input.session_id;
      const runResources = owned && unfinished(ownerRun) ? executionResources(ownerRun) : null;
      const bundle = this.registry(registry => (runResources ? bundles.availableIdentity(registry, runResources.identity) : this.savedBase(registry, registration)), { read: true });
      requireValue(bundle, 'release-unavailable', 'The release of the owned run is no longer retained in this store');
      // After /clear on Claude Code a new session starts in the same process: the notice names the run when its owner's saved claim
      // is this process (commitment 12).
      const ownerProcess = input.hook_event_name === 'SessionStart' && registration.host === 'claude' && ownerRun?.status === 'running' && !owned ? this.dependencies.nativeOwner(registration.host, registration.profile, this.inspection(() => {}, processes.INSPECTION_BUDGET_MS)) : null;
      const result = require(path.join(bundle.root, 'internal/runtime/hook.js')).handleHook({ ...input, ...(ownerProcess ? { ownerProcess } : {}) });
      if (input.hook_event_name === 'SessionStart' && project && fs.existsSync(path.join(project, '.nightshift'))) {
        const existing = result.hookSpecificOutput?.additionalContext ?? '';
        result.hookSpecificOutput = { hookEventName: 'SessionStart', additionalContext: `${existing ? `${existing}\n` : ''}Nightshift native session: ${input.session_id}. Release: ${bundle.version}. Retained launcher: ${registration.bootstrap}. Registration: ${key}. Resolve resources through this launcher before using Nightshift.` };
      }
      return result;
    } catch (error) {
      const recovery = registration ? ` Recovery launcher: ${registration.bootstrap}. Registration: ${key}.` : '';
      const owner = ownerRead ? ownerRun?.controller?.session === input.session_id && ownerRun.status === 'running' : this.context.ownsRun ?? null;
      if (owner === true) {
        if (enabled && input.hook_event_name === 'Stop' && (isBusy(error) || isBusy(readError))) {
          const run = contendedRun(project, ownerRead ? ownerRun?.id : this.context.ownedRun?.id, this.context.ownedRun);

          return contendedStop(project, run, isBusy(error) ? error : readError, registration.bootstrap, key, input.session_id);
        }
        return { systemMessage: `Nightshift could not reach its retained resources: ${error.message}. Saved work remains incomplete.${recovery}` };
      }
      // An owner that stays unknown gets a message rather than a block, which could keep a non-owner's turn going, and an owner's turn
      // must not end silently (commitment 10).
      if (owner === null) return { systemMessage: `Nightshift could not read this project's run store or its registration: ${(readError ?? error).message}. If this session owns a running run, its work remains incomplete.${recovery}` };

      return {};
    }
  }

  async remove(key) {
    let registration = this.registration(key);
    requireValue(ownerFree(registration), 'release-setup-busy', 'Host setup/removal still has an active owner');
    if (!fs.existsSync(registration.profile)) {
      this.registry(registry => {
        const current = registry.get('registration', key);
        requireValue(ownerFree(current), 'release-setup-busy', 'Host configuration ownership changed');
        registry.put('registration', key, { ...current, ...pendingFields(registry, current), state: 'removed', pending: null });
      });
      return { removed: true, profileAbsent: true };
    }
    if (registration.pending?.journal) registration = await this.recoverPending(key);
    const nonce = randomUUID();
    const pending = this.registry(registry => {
      const current = registry.get('registration', key);
      requireValue(ownerFree(current), 'release-setup-busy', 'Host configuration ownership changed');
      const value = { ...pendingFields(registry, current), remove: true, ownerPid: process.pid, ownerToken: nonce, journal: null };
      registry.put('registration', key, { ...current, pending: value });
      return { ...value, previousDefinitions: [current.definitions, current.pending?.definitions].filter(Boolean) };
    });
    let journal;
    try {
      await this.dependencies.applyHooks(pending, registration.profile, true, value => {
        journal = value;
        this.registry(registry => { const current = registry.get('registration', key); requireValue(current.pending?.ownerToken === nonce, 'release-setup-conflict', 'Host removal ownership changed'); current.pending.journal = value; registry.put('registration', key, current); });
      });
      this.registry(registry => {
        const value = registry.get('registration', key);
        requireValue(value.pending?.ownerToken === nonce, 'release-setup-conflict', 'Host removal ownership changed');
        registry.put('registration', key, { ...value, ...configurationFields(value.pending), state: 'removed', pending: null });
      });
      this.discardStagedFiles(journal);
      this.publishLocator(this.registration(key));
      return { removed: true, storePreserved: true };
    } catch (error) {
      this.registry(registry => { const value = registry.get('registration', key); if (value.pending?.ownerToken === nonce) { value.pending.ownerPid = null; value.pending.error = error.code ?? 'configuration-failed'; registry.put('registration', key, value); } });
      throw error;
    }
  }
}

module.exports = { ENTRIES, MAINTENANCE, ReleaseService, activeWorkers, defaultStore, earlierLocator, locatorState, readRun, readRunStore };
