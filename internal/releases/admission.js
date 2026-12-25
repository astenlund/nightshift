'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { requireValue } = require('./io');

function runtimeActions(bundle) {
  const file = path.join(bundle.root, 'internal/runtime/actions.js');
  return fs.existsSync(file) ? require(file) : null;
}

function acceptsRuntimeAction(bundle, action) {
  const actions = runtimeActions(bundle);
  return actions ? actions.isRuntimeAction(action) : false;
}

// Whether the release that serves a run lets operations of an action overlap; one that names no such action does not.
function overlapsRuntimeAction(bundle, action) {
  return runtimeActions(bundle)?.mayOverlap?.(action) === true;
}

// Ready reads without native trust, but a deliberate opt-out or removed hooks still refuse it.
async function admitReady(service, registration, project) {
  const hooks = await service.dependencies.inspectHooks(registration, registration.profile, { project, cache: service.settingsCache });
  const verdict = require('./host-config').classifyHooks(hooks);
  if (!['usable', 'untrusted'].includes(verdict.state)) requireValue(false, verdict.code, verdict.message);
}

module.exports = { acceptsRuntimeAction, admitReady, overlapsRuntimeAction };
