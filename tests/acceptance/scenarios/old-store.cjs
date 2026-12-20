'use strict';

// Acceptance evidence, "An old store": what a v4 handover, a new review context and Ready do with a store that 3.3.x left. Records that
// predate 3.3.x accounting come from the SQL builders in harness/old-stores.cjs; every other old record comes from 3.3.58's own
// operations, in a scenario that the baseline build runs first on a shared project, before the candidate runs on what it left.

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const contract = require('../v4-contract.cjs');
const { addRecord, oldStore, unreadableStore } = require('../harness/old-stores.cjs');
const { closeRecord, handoverRequest, outcome, revision, runningDelivery, settledDelivery } = require('./common.cjs');

const decision = { action: contract.LEAVE_OLD_WORK, authority: 'User: "leave the old work, I will not finish it"' };
// The stores that 3.3.58 writes in a project, where the baseline scenarios leave their records for the candidate to find.
const STORE = api => path.join(api.project, '.nightshift/runs/state.sqlite');
const REVIEW_STORE = api => path.join(api.project, '.nightshift/runs/review-state.sqlite');
const opening = () => ({ action: 'open-review', reviewContextId: randomUUID(), kind: 'lore', authority: 'User: "review this"', objective: 'Review', agreement: { source: 'User', outcome: 'Reflect' } });

async function begin(context) {
  await context.api.setup();
  await context.api.hook('owner', 'SessionStart');
}

// Records whether each old file still exists with the bytes it had before any v4 operation.
function watchBytes(context, files) {
  const before = [files].flat().filter(file => fs.existsSync(file)).map(file => [file, fs.readFileSync(file)]);

  return () => context.fact('oldBytesUnchanged', before.length > 0 && before.every(([file, bytes]) => fs.existsSync(file) && fs.readFileSync(file).equals(bytes)));
}

// The handover over old work, Ready's list, the decision and the handover after it, which every case of unfinished work records.
async function reportAndDecide(context) {
  const { api, step, fact } = context;
  const first = await step('handover with old work', () => api.runtime('owner', handoverRequest(api)));
  fact('first', outcome(first));
  fact('unreadable', contract.unreadableStores(first));
  const ready = await step('ready', () => api.ready('owner'));
  fact('ready', ready.ok ? contract.readyOldStore(ready.value) : null);
  fact('decision', outcome(await step('decision', () => api.runtime('owner', decision))));
  fact('second', outcome(await step('handover after decision', () => api.runtime('owner', handoverRequest(api)))));
}

// Unfinished work in an old store of the version and layout the options name is reported, waits for the decision, then hands over.
async function unfinished(context) {
  const { api, fact } = context;
  const { file, id } = oldStore(api.project, { version: context.options.version, layout: context.options.layout });
  fact('oldId', id);
  const bytes = watchBytes(context, file);
  await begin(context);
  await reportAndDecide(context);
  bytes();
}

// Run by 3.3.58 first, on a shared project: one kind of unfinished work that commitment 2 names besides running and stopped runs. A
// completed delivery whose report was never delivered, a completed delivery with a pending follow-up, or an open review context.
async function writeUnfinished3x(context) {
  const { api, must, fact } = context;
  await begin(context);
  const kind = context.options.kind;
  if (kind === 'undelivered-report') fact('id', await settledDelivery(context, 'owner', 'report not delivered', { deliverReport: false }));
  else if (kind === 'pending-followup') fact('id', await settledDelivery(context, 'owner', 'follow-up pending', { followup: true }));
  else if (kind === 'open-review') fact('id', (await must('open review', () => api.runtime('owner', opening()))).id);
  else throw new Error(`Unknown kind of unfinished work ${kind}`);
}

// Run by the candidate on the project that writeUnfinished3x left.
async function unfinishedFrom3x(context) {
  const { api } = context;
  const bytes = watchBytes(context, [STORE(api), REVIEW_STORE(api)]);
  await begin(context);
  await reportAndDecide(context);
  bytes();
}

// Run by 3.3.58 first, on a shared project: a store whose records are finished, closed or retired, each written by 3.3.58's own
// operations. A completed delivery with its report delivered; a stopped delivery that the administrative close closed; and a stopped
// record that predates accounting, which the administrative retirement retired.
async function writeFinished3x(context) {
  const { api, must, fact } = context;
  await begin(context);
  const complete = await settledDelivery(context, 'owner');
  const closing = await must('handover to close', () => api.runtime('owner', handoverRequest(api)));
  await must('stop', async () => api.runtime('owner', { action: 'stop', kind: 'user-stop', reason: 'User: "stop here"', revision: await revision(context, 'owner') }));
  const closed = await closeRecord(context, 'owner', closing.id);
  if (closed.close?.ok !== true) throw new Error(`3.3.58 did not close the stopped delivery: ${JSON.stringify(closed)}`);
  const retired = addRecord(STORE(api), api.project, 'stopped', 'Work that predates accounting');
  const choices = [{ runId: retired, disposition: 'retired-stopped', report: { kind: 'waived' }, followups: [] }];
  const manifest = await must('retirement manifest', () => api.migration('owner', { action: 'manifest', ids: [retired], choices }));
  const retirement = await must('retire', () => api.migration('owner', { action: 'retire', ids: [retired], choices, manifestHash: manifest.hash, authority: 'User: "retire the old record"' }));
  // A record without a retained release identity refuses status through the release service, so the retirement's own result says
  // what it did to that record.
  const statusOf = async id => (await must(`status of ${id}`, () => api.runtime('owner', { action: 'status', runId: id }), undefined, { quiet: true })).status;
  fact('written', { complete: await statusOf(complete), closed: await statusOf(closing.id), retired: retirement.state, certificates: retirement.certificates.map(entry => entry.runId === retired) });
}

// Run by the candidate on the project that writeFinished3x left: an old store whose records are all finished, retired or closed hands
// over without a question and keeps its bytes.
async function finishedOnly(context) {
  const { api, step, fact } = context;
  const bytes = watchBytes(context, STORE(api));
  await begin(context);
  fact('first', outcome(await step('handover', () => api.runtime('owner', handoverRequest(api)))));
  bytes();
}

// Work added after a decision takes four processes on one shared project. 3.3.58 leaves a stopped delivery; the candidate reports it
// and records the user's decision; a 3.3.x session then opens a review context, a write that 3.3.58 makes beside a stopped delivery; and
// the candidate's next handover must report that new work.
async function stoppedWork3x(context) {
  await begin(context);
  const id = await runningDelivery(context, 'owner');
  await context.must('stop', async () => context.api.runtime('owner', { action: 'stop', kind: 'user-stop', reason: 'User: "stop here"', revision: await revision(context, 'owner') }));
  context.fact('id', id);
}

async function decideOldWork(context) {
  const { api, step, fact } = context;
  await begin(context);
  fact('first', outcome(await step('handover with old work', () => api.runtime('owner', handoverRequest(api)))));
  fact('decision', outcome(await step('decision', () => api.runtime('owner', decision))));
}

// The list that a refusal offers to leave, which the user's reply to that refusal names.
const offeredReport = result => (result.conditions ?? []).flatMap(condition => condition.ways ?? []).find(way => way.operation === contract.LEAVE_OLD_WORK)?.fields?.report ?? null;

// Run by the candidate: a handover that shows the old work, and later the user's reply to that list, as two separate visits. The reply
// names the list when the options carry the report that the showing refusal offered.
async function showOldWork(context) {
  const { api, step, fact } = context;
  await begin(context);
  const first = await step('handover with old work', () => api.runtime('owner', handoverRequest(api)));
  fact('first', outcome(first));
  fact('report', offeredReport(first));
}

async function replyToList(context) {
  const { api, step, fact } = context;
  await begin(context);
  const report = context.options.report;
  fact('decision', outcome(await step('decision', () => api.runtime('owner', report ? { ...decision, report } : decision))));
}

// A decision made at one entry point covers the same unchanged list at the other: a handover's decision admits a new review
// context, and a review context's decision admits a handover (commitment 2).
async function decisionAcrossEntries(context) {
  const { api, step, fact } = context;
  const { id } = oldStore(api.project, { version: 2, kinds: ['stopped'] });
  fact('oldId', id);
  await begin(context);
  const first = context.options.first;
  const request = kind => (kind === 'handover' ? handoverRequest(api) : opening());
  fact('first', outcome(await step(`${first} with old work`, () => api.runtime('owner', request(first)))));
  fact('decision', outcome(await step('decision', () => api.runtime('owner', decision))));
  const other = first === 'handover' ? 'review' : 'handover';
  fact('other', outcome(await step(`${other} after the decision`, () => api.runtime('owner', request(other)))));
}

async function laterWork3x(context) {
  await begin(context);
  context.fact('id', (await context.must('open review later', () => context.api.runtime('owner', opening()))).id);
}

async function nextHandover(context) {
  const { api, step, fact } = context;
  await begin(context);
  fact('first', outcome(await step('handover after work added later', () => api.runtime('owner', handoverRequest(api)))));
}

// An unreadable store is reported and settled by the decision.
async function unreadable(context) {
  const { api, fact } = context;
  const { file } = unreadableStore(api.project);
  fact('oldId', null);
  const bytes = watchBytes(context, file);
  await begin(context);
  await reportAndDecide(context);
  bytes();
}

// Run by 3.3.58 first: compact-history of an old store whose stopped record predates accounting, with the rename that moves the
// verified build into place blocked, as another open handle blocks it. 3.3.58 refuses with compaction-swap-incomplete and leaves the
// original as its backup beside the verified version 3 build, with no store under the usual name. Only the baseline runs this
// scenario, so it names the 3.3.x fault file directly and needs no v4 version of it.
async function interruptCompaction3x(context) {
  const { api, step, fact } = context;
  const { file, id } = oldStore(api.project, { version: 2, kinds: ['stopped'] });
  await begin(context);
  api.preloadMigration(path.join(__dirname, '../harness/blocked-swap.cjs'));
  const compaction = await step('compact-history with a blocked swap', () => api.migration('owner', { action: 'compact-history', store: 'delivery' }));
  api.preloadMigration(null);
  const versionOf = target => {
    if (!fs.existsSync(target)) return null;
    const db = new DatabaseSync(target, { readOnly: true });
    try { return db.prepare('PRAGMA user_version').get().user_version; } finally { db.close(); }
  };
  fact('left', { id, compaction: compaction.ok ? null : compaction.code, store: fs.existsSync(file), backup: versionOf(file + '.pre-compaction'), build: versionOf(file + '.compacting') });
}

// Run by the candidate on the files that interruptCompaction3x left: the interrupted swap is reported with the work its backup holds,
// settled by the decision, and the old files keep their bytes.
async function interruptedFrom3x(context) {
  const { api } = context;
  const bytes = watchBytes(context, [STORE(api) + '.pre-compaction', STORE(api) + '.compacting']);
  await begin(context);
  await reportAndDecide(context);
  bytes();
}

// Run by 3.3.58 first: compact-history of a store that holds only a finished record, with the first rename of the swap blocked, so the
// original stays under its usual name beside the verified build. The interruption is then the only reason for a v4 handover to wait.
async function interruptFirstRename3x(context) {
  const { api, step, fact } = context;
  const { file } = oldStore(api.project, { version: 2, kinds: ['complete'] });
  await begin(context);
  process.env.ACCEPTANCE_BLOCKED_RENAME = 'first';
  api.preloadMigration(path.join(__dirname, '../harness/blocked-swap.cjs'));
  const compaction = await step('compact-history with the first rename blocked', () => api.migration('owner', { action: 'compact-history', store: 'delivery' }));
  api.preloadMigration(null);
  delete process.env.ACCEPTANCE_BLOCKED_RENAME;
  fact('left', { compaction: compaction.ok ? null : compaction.code, store: fs.existsSync(file), backup: fs.existsSync(file + '.pre-compaction'), build: fs.existsSync(file + '.compacting') });
}

// Run by 3.3.58 after interruptCompaction3x: a 3.3.58 handover after the interrupted second rename creates a fresh store beside the
// backup and the build, so the backup's unfinished record no longer sits under the usual name.
async function freshStoreAfterSwap3x(context) {
  const { api, must, fact } = context;
  await begin(context);
  fact('fresh', (await must('handover beside the interrupted swap', () => api.runtime('owner', handoverRequest(api)))).id);
  fact('store', fs.existsSync(STORE(api)));
}

// A store that is busy for a moment is read again once the lock goes, so its unfinished work is reported as for a store that was never
// busy, and the busy moment itself is not reported.
async function busy(context) {
  const { api, step, fact } = context;
  // Unfinished work, so that a handover that read the store reports it and one that took the busy store for an absent one does not.
  const { id } = oldStore(api.project, { version: 2, kinds: ['stopped'] });
  fact('oldId', id);
  await begin(context);
  // The holder keeps the old store locked until the handover has started a statement on it, so the outcome is that of a read that
  // met the lock, however long the runtime takes to start. The trace then shows whether a read of the store's rows succeeded after
  // the holder let the lock go.
  const relative = '.nightshift/runs/state.sqlite';
  const trace = path.join(context.work, 'busy.trace.jsonl');
  api.traceSql(trace);
  const lock = api.holdLock(relative, 60000, 'exclusive', { trace });
  await lock.held;
  fact('first', outcome(await step('handover while the old store is busy', () => api.runtime('owner', handoverRequest(api)))));
  api.traceSql(null);
  fact('lockMet', (await lock.exited) === 0);
  fact('reads', api.lockedReads(trace, relative));
}

// An old store that stays locked through every retry: the holder keeps the lock until the handover has answered.
async function busyThroughRetries(context) {
  const { api, step, fact } = context;
  const { id } = oldStore(api.project, { version: 2, kinds: ['stopped'] });
  fact('oldId', id);
  await begin(context);
  const done = path.join(context.work, 'busy-through-retries.done');
  const lock = api.holdLock('.nightshift/runs/state.sqlite', 120000, 'exclusive', { release: done });
  await lock.held;
  fact('first', outcome(await step('handover while the old store stays busy', () => api.runtime('owner', handoverRequest(api)))));
  fs.writeFileSync(done, '');
  fact('heldThrough', (await lock.exited) === 0);
}

// A new review context waits for the decision as a handover does.
async function reviewContext(context) {
  const { api, step, fact } = context;
  const { id } = oldStore(api.project, { version: 1 });
  fact('oldId', id);
  await begin(context);
  fact('first', outcome(await step('open review with old work', () => api.runtime('owner', opening()))));
  fact('decision', outcome(await step('decision', () => api.runtime('owner', decision))));
  fact('second', outcome(await step('open review after decision', () => api.runtime('owner', opening()))));
}

module.exports = { busy, busyThroughRetries, decideOldWork, decisionAcrossEntries, replyToList, showOldWork, finishedOnly, freshStoreAfterSwap3x, interruptCompaction3x, interruptFirstRename3x, interruptedFrom3x, laterWork3x, nextHandover, reviewContext, stoppedWork3x, unfinished, unfinishedFrom3x, unreadable, writeFinished3x, writeUnfinished3x };
