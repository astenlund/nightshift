'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { registrationKey } = require('./registry');
const { normalizeRuntimeTarget, projectRoot, requireConsistentRunId, requireValue, text } = require('./io');
const { CHANGED_CONCURRENTLY, REMOVED_MESSAGE, ownerFree, pluginIdentity, publishBootstrap, supportsPreparation } = require('./administration');
const { classifyHooks } = require('./host-config');
const { earlierLocator } = require('./service');

async function prepare(service, request, locatorState) {
  request = normalizeRuntimeTarget(request);
  const profile = fs.realpathSync.native(text(request.profile, 'host profile'));
  const project = projectRoot(request.project);
  const session = text(request.session, 'native session');
  const key = registrationKey(request.host, profile);
  // A retained bootstrap authenticates the registration before dispatching here; a request
  // naming a different installation must not be prepared under the authenticated lease.
  requireValue(!request.registration || request.registration === key, 'configuration-conflict', 'The request names a different registration than the one this launcher authenticated');
  const pluginId = pluginIdentity(request);
  requireConsistentRunId(request);
  const locator = locatorState(profile).value;
  requireValue(!locator || ['registered', 'removed'].includes(locator.state), 'configuration-conflict', 'Nightshift configuration has an unrecognized state; preserve it for recovery');
  // A 3.3.x locator names its own store, which v4 never opens; v4 setup replaces its hooks and leaves its records as they are
  // (commitment 17), also when another host has already created the v4 registry.
  const earlier = earlierLocator(locator);
  requireValue(!locator || earlier || locator.store === service.store && locator.registration === key, 'configuration-conflict', 'Nightshift configuration points to a different installation; reconcile it before continuing');
  requireValue(locator?.state !== 'removed', 'nightshift-disabled', REMOVED_MESSAGE);
  const exists = fs.existsSync(path.join(service.store, 'registry.sqlite'));
  requireValue(exists || !locator || earlier, 'configuration-conflict', 'Nightshift configuration exists but its saved resources are missing; recover them before continuing');
  let current = exists ? service.registry(registry => registry.get('registration', key)) : null;
  requireValue(!locator || earlier || current, 'configuration-conflict', 'Nightshift configuration has no matching saved registration; reconcile it before continuing');
  requireValue(current?.state !== 'removed' && current?.pending?.remove !== true, 'nightshift-disabled', REMOVED_MESSAGE);
  requireValue(!current || current.host === request.host && current.profile === profile && current.pluginId === pluginId, 'configuration-conflict', 'Nightshift registration does not match the selected installation');
  requireValue(ownerFree(current), 'release-setup-busy', 'Another Nightshift preparation is still active or needs recovery; retry after it finishes');
  text(session, 'native session');
  await service.dependencies.isEnabled(request.host, profile, pluginId, project);
  // Only a deliberate opt-out of the hooks refuses preparation, and never for runtime work, which runs without them (commitment 11);
  // missing trust or registration is what setup repairs.
  const inspect = async registration => {
    const inspection = registration ? { ...registration, definitions: registration.definitions ?? registration.pending?.definitions ?? {} } : { host: request.host, profile, definitions: {} };
    try {
      const hooks = await service.dependencies.inspectHooks(inspection, project, { cache: service.settingsCache });
      const verdict = classifyHooks(hooks);
      if (verdict.state === 'disabled' && request.entry !== 'runtime') requireValue(false, verdict.code, verdict.message);
      return verdict;
    } catch (error) {
      if (error.code === 'nightshift-disabled') throw error;
      return { state: 'unavailable', code: error.code ?? 'native-hook-unavailable', message: error.message };
    }
  };
  let verdict = await inspect(current);
  if (current?.pending) {
    current = await service.recoverPending(key, project);
    verdict = await inspect(current);
  }
  // Setup runs only for a registration that is missing or unfinished, which covers a first setup and the replacement of 3.3.x
  // hooks, because a 3.3.x installation has no v4 registration for this key. Hooks that a user removed or edited in a committed
  // registration are left for an explicit setup to reconcile: runtime work runs without them, and Ready refuses them.
  if (!current || current.pending || current.state === 'preparing') {
    await service.setup({ host: request.host, profile, pluginId, automatic: true, runtimeWork: request.entry === 'runtime', project });
    current = service.registration(key);
  }
  await service.captureCurrent(current, undefined, (registry, bundle) => {
    requireValue(supportsPreparation(bundle.root), 'preparation-unavailable', 'The enabled Nightshift release does not support automatic preparation; use its matching installed skill');
    const saved = registry.get('registration', key);
    requireValue(saved?.state === 'registered' && !saved.pending, 'release-registration-changed', CHANGED_CONCURRENTLY);
    // The bootstrap keeps its one path, so the registered hooks need no renewed trust.
    const bootstrap = publishBootstrap(registry, bundle);
    registry.put('registration', key, { ...saved, ...bootstrap, baseBundle: bundle.key });
  }, project);
  // Bind before returning the launcher: an older session can change its shared
  // administrative fallback, but cannot redirect a session with an exact binding.
  const resolved = await service.resolve(key, { ...request, project }, false);
  const registration = service.registration(key);
  requireValue(registration.state === 'registered' && !registration.pending, 'release-registration-changed', CHANGED_CONCURRENTLY);
  service.publishLocator(registration);
  const base = service.registry(registry => require('./bundles').verifiedRecord(registry, registration.baseBundle));
  const warning = olderReleaseWarning(resolved, base);
  return { state: 'prepared', registration: key, bootstrap: registration.bootstrap, root: resolved.bundle.root, identity: resolved.bundle.identity, version: resolved.bundle.version, ...(warning ? { warning } : {}) };
}

function olderVersion(version, than) {
  const [a, b] = [version, than].map(value => value.split('.').map(Number));
  const index = a.findIndex((part, position) => part !== b[position]);
  return index !== -1 && a[index] < b[index];
}

// The result's version is otherwise the only sign that the work runs on an older release than the one installed: an unfinished run
// keeps the release that created it.
function olderReleaseWarning(resolved, current) {
  if (!resolved.boundBy || !olderVersion(resolved.bundle.version, current.version)) return null;

  return { code: 'older-release-bound', boundVersion: resolved.bundle.version, currentVersion: current.version, cause: resolved.boundBy, message: `This work uses Nightshift ${resolved.bundle.version}, older than the current ${current.version}, because unfinished run ${resolved.boundBy.runId} uses that release` };
}

module.exports = { prepare };
