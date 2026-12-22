'use strict';

// Acceptance evidence, "Releases" (commitments 13 to 17), and the points about updates that the user deferred to the suite. Updates
// install later versions of the build's own release series, which the adapter names, and the hook cases run on Claude Code, whose
// registered hook commands the adapter reads from the profile that setup writes.

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const contract = require('../v4-contract.cjs');
const { carriesRunState, closeRecord, handoverRequest, outcome, revision, runningDelivery, settledDelivery } = require('./common.cjs');

const CHECK = { name: 'unit', executable: process.execPath, args: ['--version'], paths: ['src.js'] };

// The release a run executes with, which the adapter reads from the run's saved state.
async function runRelease(context, session, runId) {
  const read = await context.step('inspect', () => context.api.runtime(session, { action: 'inspect', ...(runId ? { runId } : {}) }));

  return read.ok ? context.api.releaseOf(read.value) : null;
}

async function begin(context, session = 'owner') {
  await context.api.setup();
  await context.api.hook(session, 'SessionStart');
}

// An update during a running run changes neither the run's release nor its registered hook commands, although the update's launcher
// differs from the one that the run's release installed.
async function updateDuringRun(context) {
  const { api, step, fact } = context;
  await begin(context);
  await runningDelivery(context, 'owner');
  const release = await runRelease(context, 'owner');
  const commands = api.hookCommands();
  api.update(api.laterVersion(), { changedLauncher: true });
  await step('setup after the update', async () => ({ ok: true, value: await api.setup() }));
  fact('release', { before: release, after: await runRelease(context, 'owner') });
  fact('hooks', { before: commands, after: api.hookCommands() });
  fact('work', await served(context, 'work after the update', 'owner', { action: 'check', taskId: 'work', check: CHECK }));
}

// A continuing operation's outcome and the release that the release service launched for it, which the adapter observes.
// The session's status read is part of what is measured, since a session that cannot read the run cannot continue it either.
async function served(context, label, session, request) {
  const read = await context.step(`${label}: read`, () => context.api.runtime(session, { action: 'status' }));
  if (!read.ok) return { ...outcome(read), release: null };
  context.api.clearServed();
  const result = await context.step(label, () => context.api.runtime(session, { ...request, revision: read.value.revision }));

  return { ...outcome(result), release: context.api.servedRelease() };
}

// A session that uses another release takes over a stalled run and works with the run's release.
async function takeoverOtherRelease(context) {
  const { api, step, must, fact } = context;
  await begin(context);
  const runId = await runningDelivery(context, 'owner');
  const release = await runRelease(context, 'owner');
  await must('stop', async () => api.runtime('owner', { action: 'stop', kind: 'user-stop', reason: 'User: "stop here"', revision: await revision(context, 'owner') }));
  api.update(api.laterVersion());
  await api.setup();
  await api.hook('adopter', 'SessionStart');
  // Ready binds the new session to the installed release, which the case records, so that the takeover starts from a session that
  // really uses another release than the run's.
  api.clearServed();
  await step('ready in the new session', () => api.ready('adopter'));
  fact('adopterRelease', api.servedRelease());
  const current = await revision(context, 'owner');
  api.clearServed();
  fact('takeover', outcome(await step('take over', () => api.runtime('adopter', { action: 'adopt', runId, revision: current, previousController: { host: api.host, session: 'owner' }, authority: 'User: "take over"' }))));
  // The takeover itself is decided and written by the run's release, not by the adopter's.
  fact('adoptedBy', api.servedRelease());
  fact('release', { run: release, afterTakeover: await runRelease(context, 'adopter', runId) });
  // The operations that continue the run after the takeover, and the release that served each.
  fact('resume', await served(context, 'resume after the takeover', 'adopter', { action: 'resume', authority: 'User: "continue"' }));
  // A resumed delivery records its continuation outcome before dependent work where the build asks for one, as on Codex.
  const mechanism = api.continuationMechanism();
  if (mechanism) await served(context, 'continuation after the takeover', 'adopter', { action: 'continuation', mechanism });
  fact('continued', await served(context, 'work after the takeover', 'adopter', { action: 'check', taskId: 'work', check: CHECK }));
}

// A later release closes a run that its own release cannot close.
async function laterReleaseCloses(context) {
  const { api, must, fact } = context;
  api.update(api.laterVersion(), { withoutClose: true });
  await begin(context);
  const runId = await runningDelivery(context, 'owner');
  await must('stop', async () => api.runtime('owner', { action: 'stop', kind: 'user-stop', reason: 'User: "stop here"', revision: await revision(context, 'owner') }));
  // The guard: while the run's own release is the installed one, the close is refused, so the case shows that only the later release
  // can close it. The release that answered the first attempt is recorded beside its outcome, so the case can require that the run's
  // own release refused for want of its close entry.
  fact('runRelease', await runRelease(context, 'owner', runId));
  api.clearServed();
  fact('ownRelease', { ...(await closeRecord(context, 'owner', runId)), servedBy: api.servedRelease() });
  const later = api.laterVersion(2);
  api.update(later);
  await api.setup();
  fact('laterRelease', later);
  api.clearServed();
  fact('close', { ...(await closeRecord(context, 'owner', runId)), servedBy: api.servedRelease() });
}

// What a 3.3.x installation leaves in the store and the profile: its registry and the copies it retained, by content.
function inventory(folder) {
  if (!fs.existsSync(folder)) return {};
  const files = fs.readdirSync(folder, { recursive: true }).filter(file => fs.statSync(path.join(folder, file)).isFile()).sort();

  return Object.fromEntries(files.map(file => [file.split(path.sep).join('/'), createHash('sha256').update(fs.readFileSync(path.join(folder, file))).digest('hex')]));
}

// Run by 3.3.58 first: an installation with a settled delivery and its hooks registered in the profile, as a user's machine has before
// the update.
async function install3x(context) {
  await begin(context);
  await settledDelivery(context, 'owner');
  // The folder is saved with its inventory, so the candidate looks at the 3.3.x folder again even when its own adapter keeps its
  // records in another one.
  fs.writeFileSync(path.join(context.api.paths.shared, 'installed-3x.json'), JSON.stringify({ folder: context.api.paths.store, store: inventory(context.api.paths.store), hooks: context.api.hookCommands() }) + '\n');
}

// Run by the candidate on the same profile, store and project: setup replaces the hooks of 3.3.x and leaves its records and copies
// unchanged, and a copy that no run uses any more is still there after later operations. A candidate run starts on the installed copy
// and is still active when an update installs a later release; it then completes on its own copy, so that copy loses its last run
// while another release is installed, and a run on the later release and Ready follow.
async function replace3x(context) {
  const { api, step, fact } = context;
  const before = JSON.parse(fs.readFileSync(path.join(api.paths.shared, 'installed-3x.json'), 'utf8'));
  await begin(context);
  fact('hooks', { before: before.hooks, after: api.hookCommands() });
  const after = inventory(before.folder);
  fact('changed3x', Object.keys(before.store).filter(file => after[file] !== before.store[file]));
  let copies = [];
  const update = async () => {
    copies = ((await api.releaseStatus()).bundles ?? []).filter(bundle => typeof bundle.identity === 'string' && bundle.identity.split('-')[0] === api.version).map(bundle => bundle.root);
    api.update(api.laterVersion());
    await api.setup();
    api.clearServed();
  };
  await settledDelivery(context, 'owner', 'across the update', { beforeComplete: update });
  // The release that served the first run's completion, after the update, and the run's own release, the build's version.
  fact('usedCopy', { release: api.servedRelease(), ownRelease: api.version, copies: copies.length });
  await settledDelivery(context, 'owner', 'after update');
  await step('ready', () => api.ready('owner'));
  fact('copiesKept', copies.length > 0 && copies.every(root => fs.existsSync(root)));
}

// With the plugin disabled, the registered hooks do nothing, also for the owner of a running run.
async function disabledPlugin(context) {
  const { api, fact } = context;
  await begin(context);
  await runningDelivery(context, 'owner');
  // The run's hook evidence before and after the disabled events: a hook that records an event while it returns nothing would change it.
  // Status is read with the plugin enabled, since a disabled plugin admits no operation.
  const evidence = async (label, session = 'owner') => {
    const read = await context.step(label, () => api.runtime(session, { action: 'status' }));

    return read.ok ? contract.hookEvidence(read.value) : { refused: read.code };
  };
  const before = await evidence('status before the disabled hooks');
  const runId = (await context.must('read the run', () => api.runtime('owner', { action: 'status' }), undefined, { quiet: true })).id;
  api.native.enabled = false;
  api.native.disabled = true;
  fact('stop', await api.hook('owner', 'Stop'));
  fact('sessionStart', await api.hook('other', 'SessionStart'));
  api.native.enabled = true;
  api.native.disabled = false;
  fact('evidence', { before, after: await evidence('status after the disabled hooks') });
  // The disabled SessionStart went to the session 'other', so its effect is observed there: 'other' takes the run over without a fresh
  // SessionStart, and its hook evidence must still say that no SessionStart was recorded.
  await context.must('stop for the takeover', async () => api.runtime('owner', { action: 'stop', kind: 'user-stop', reason: 'User: "hand it over"', revision: await revision(context, 'owner') }));
  const current = await revision(context, 'owner');
  fact('takeover', outcome(await context.step('take over in the other session', () => api.runtime('other', { action: 'adopt', runId, revision: current, previousController: { host: api.host, session: 'owner' }, authority: 'User: "take over"' }))));
  fact('otherEvidence', await evidence('status in the other session', 'other'));
}

// A Codex controller's native goal, once it is supplied as the observed outcome of the attempt, is recorded and shown in status. The
// attempt itself is an instruction to the controller that no case can drive without a model.
async function codexGoal(context) {
  const { api, step, fact } = context;
  await begin(context);
  await runningDelivery(context, 'owner');
  const status = await step('status', () => api.runtime('owner', { action: 'status' }));
  fact('continuation', status.ok ? { verified: status.value.continuation?.verified, kind: status.value.continuation?.kind } : null);
}

// A run marked complete whose report awaits its confirmation and whose follow-up awaits triage, then an update: the owner's closing
// work and the confirmation of the report use the installed release (commitment 16).
async function completeRunAfterUpdate(context) {
  const { api, fact } = context;
  await begin(context);
  await settledDelivery(context, 'owner', 'complete with closing left', { followup: true, deliverReport: false });
  fact('before', await runRelease(context, 'owner'));
  const installed = api.laterVersion();
  api.update(installed);
  await api.setup();
  fact('installed', installed);
  fact('closing', await served(context, 'resolve the follow-up after the update', 'owner', { action: 'resolve-followup', followupId: 'later', decision: 'Track it in the backlog', authority: 'User: "track it"' }));
  fact('confirmation', await served(context, 'confirm the report after the update', 'owner', { action: 'report-delivered', authority: 'User: "thanks"' }));
}

// The next new run after an update uses the updated release, and its handover says which release that is, since the session may have
// loaded the skills of the earlier release.
async function nextRunAfterUpdate(context) {
  const { api, step, fact } = context;
  await begin(context);
  await settledDelivery(context, 'owner');
  const installed = api.laterVersion();
  api.update(installed);
  await api.setup();
  fact('installed', installed);
  // The bundle that served the handover is read before any later operation launches another one.
  api.clearServed();
  const created = await step('handover after the update', () => api.runtime('owner', handoverRequest(api)));
  fact('servedBy', api.servedRelease());
  fact('handover', outcome(created));
  fact('release', created.ok ? await runRelease(context, 'owner') : null);
  fact('announced', created.ok ? contract.creationRelease(created.value) : null);
}

// A run that outlasts an update stays protected: its registered Stop hook still reminds the controller and prints the run's state.
async function stopAfterUpdate(context) {
  const { api, fact } = context;
  await begin(context);
  const runId = await runningDelivery(context, 'owner');
  api.update(api.laterVersion());
  await api.setup();
  const current = await revision(context, 'owner');
  const stop = await api.hook('owner', 'Stop');
  fact('runId', runId);
  fact('stop', { blocked: stop.decision === 'block', printedState: carriesRunState(stop.reason, { id: runId, revision: current }) });
}

module.exports = { codexGoal, completeRunAfterUpdate, stopAfterUpdate, disabledPlugin, install3x, laterReleaseCloses, nextRunAfterUpdate, replace3x, takeoverOtherRelease, updateDuringRun };
