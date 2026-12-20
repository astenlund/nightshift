'use strict';

const { locatorState, readRun } = require('./service');
const { registrationKey } = require('./registry');
const { hostProfile } = require('./io');

// The bundled setup notice: it warns a session that owns a running run only when the host setup is missing, since the registered hooks
// record their own events and status says whether the Stop hook protects the run (.nightshift/specs/store-v4-cut.md, commitment 11).
async function handleNotice(input, host, dependencies = {}) {
  if (!input?.cwd || !input.session_id || !['codex', 'claude'].includes(host)) return {};
  try {
    const root = require('../runtime/hook').projectRoot(input.cwd);
    // A hook's preliminary run read keeps its earlier bound and does not wait for a commit in progress.
    const run = root && readRun(root, undefined, 0);
    if (run?.controller?.session !== input.session_id || run.status !== 'running') return {};
    const profile = hostProfile(host, dependencies.profile);
    const locator = locatorState(profile).value;
    if (locator?.state === 'registered' && locator.registration === registrationKey(host, profile)) return {};

    return { systemMessage: 'Nightshift host setup is missing for this profile, so its registered hooks do not run. Saved work remains incomplete; prepare Nightshift through any of its skills to register them. Bundled notices do not provide continuation.' };
  } catch {
    // The notice is advisory; a failed check stays silent rather than announcing anything.
    return {};
  }
}

module.exports = { handleNotice };
