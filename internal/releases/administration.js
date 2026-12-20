'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { directory, processAlive, readBytes, replaceFile, requireValue, writeNew } = require('./io');

const PLUGIN_IDENTITY = /^nightshift@[A-Za-z0-9_.-]+$/;
const CHANGED_CONCURRENTLY = 'Nightshift preparation changed concurrently; retry the request';
const REMOVED_MESSAGE = 'Nightshift was removed from this profile or its removal is in progress; restore it explicitly before using it';

// Copies the release's bootstrap to the one path the registered hooks name, replacing an earlier v4 release's copy, so the hook text
// stays the same across v4 releases while the code it reaches comes from the installed release.
function publishBootstrap(registry, bundle) {
  const bytes = readBytes(bundle.root, 'internal/releases/bootstrap.js');
  const folder = directory(registry.root, path.dirname(require('./registry').BOOTSTRAP), true);
  const bootstrap = path.join(folder, path.basename(require('./registry').BOOTSTRAP));
  if (!fs.existsSync(bootstrap)) writeNew(bootstrap, bytes);
  else {
    const current = readBytes(folder, path.basename(bootstrap));
    if (!current.equals(bytes)) replaceFile(bootstrap, bytes, current);
  }

  return { bootstrap };
}

function pluginIdentity(request) {
  const pluginId = request.pluginId ?? 'nightshift@astenlund';
  requireValue(PLUGIN_IDENTITY.test(pluginId), 'invalid-plugin-identity', 'Select the exact installed Nightshift marketplace identity');
  return pluginId;
}

// Automatic preparation depends on the administrative module this release introduced; an
// older bundle's applyHooks has no deliberate-disabling guard at all.
function supportsPreparation(bundleRoot) {
  return fs.existsSync(path.join(bundleRoot, 'internal/releases/administration.js'));
}

// A live or unknown pending owner is never displaced; only a dead one can be recovered.
function ownerFree(record) {
  return !record?.pending?.ownerPid || processAlive(record.pending.ownerPid) === false;
}

module.exports = { CHANGED_CONCURRENTLY, REMOVED_MESSAGE, ownerFree, pluginIdentity, publishBootstrap, supportsPreparation };
