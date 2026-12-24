'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { directory, processAlive, readBytes, replaceFile, requireValue, writeNew } = require('./io');

const OLDEST_MAJOR = 4;
const OLDER_RELEASE_CODE = 'older-release-unsupported';
const PLUGIN_IDENTITY = /^nightshift@[A-Za-z0-9_.-]+$/;
const CHANGED_CONCURRENTLY = 'Nightshift preparation changed concurrently; retry the request';
const REMOVED_MESSAGE = 'Nightshift was removed from this profile or its removal is in progress; restore it explicitly before using it';

// Copies the release's bootstrap to the one path the registered hooks name, replacing an earlier v4 release's copy, so the hook text
// stays the same across v4 releases while the code it reaches comes from the installed release.
function publishBootstrap(registry, bundle) {
  requireSupportedRelease(bundle.version);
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

function isSupportedRelease(version) {
  return Number.parseInt(version, 10) >= OLDEST_MAJOR;
}

// The v4 store and its launcher serve releases of major version 4 and later. An installation that returned to 3.3.x must neither
// replace the launcher that open v4 sessions call nor run against the v4 records.
function requireSupportedRelease(version) {
  requireValue(isSupportedRelease(version), OLDER_RELEASE_CODE, `Nightshift ${version} is older than version ${OLDEST_MAJOR}, whose launcher and records it cannot serve; install ${OLDEST_MAJOR}.0.0 or later, then retry`);
}

// A live or unknown pending owner is never displaced; only a dead one can be recovered.
function ownerFree(record) {
  return !record?.pending?.ownerPid || processAlive(record.pending.ownerPid) === false;
}

module.exports = { CHANGED_CONCURRENTLY, OLDER_RELEASE_CODE, REMOVED_MESSAGE, isSupportedRelease, ownerFree, pluginIdentity, publishBootstrap, requireSupportedRelease };
