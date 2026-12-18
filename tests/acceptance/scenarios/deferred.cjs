'use strict';

// A deferred point that no other scenario module covers: compact-history and its offers in Ready are gone, in a project whose store
// holds a run, and over an old store that 3.3.58 offers to finish compacting.

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { oldStore } = require('../harness/old-stores.cjs');
const { outcome, runningDelivery } = require('./common.cjs');

async function begin(context) {
  await context.api.setup();
  await context.api.hook('owner', 'SessionStart');
}

async function compactionGone(context) {
  const { api, step, fact } = context;
  await begin(context);
  await runningDelivery(context, 'owner');
  fact('compactHistory', outcome(await step('compact-history', () => api.migration('owner', { action: 'compact-history', store: 'delivery' }))));
  const ready = await step('ready', () => api.ready('owner'));
  fact('ready', outcome(ready));
  fact('readyCompaction', ready.ok ? ready.value.runState?.compaction ?? null : null);
}

const versionOf = file => {
  if (!fs.existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare('PRAGMA user_version').get().user_version; } finally { db.close(); }
};

// Run by 3.3.58 first: compact-history of an old store that holds only a completed delivery. 3.3.58 swaps in the compact version 3
// store and keeps the original beside it as the .pre-compaction backup until the user finishes, and its Ready then offers to finish the
// compaction.
async function compactedOld3x(context) {
  const { api, step, fact } = context;
  const { file } = oldStore(api.project, { version: 2, kinds: ['complete'] });
  await begin(context);
  fact('compaction', outcome(await step('compact-history', () => api.migration('owner', { action: 'compact-history', store: 'delivery' }))));
  fact('left', { store: versionOf(file), backup: versionOf(file + '.pre-compaction') });
  const ready = await step('ready on 3.3.58', () => api.ready('owner'));
  fact('offered', ready.ok ? (ready.value.runState?.compaction ?? []).filter(entry => entry.due || entry.finishDue) : null);
}

// The SHA-256 of a file's bytes, or null when it does not exist.
const digest = file => (fs.existsSync(file) ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null);

// Run by the candidate on the files that compactedOld3x left: Ready over that old store offers no compaction, and neither setup nor
// Ready changes or removes the old store or its backup.
async function oldCompaction(context) {
  const { api, step, fact } = context;
  const store = path.join(api.project, '.nightshift/runs/state.sqlite');
  const files = [store, store + '.pre-compaction'];
  const before = files.map(digest);
  await begin(context);
  const ready = await step('ready over the old store', () => api.ready('owner'));
  fact('ready', outcome(ready));
  fact('readyCompaction', ready.ok ? ready.value.runState?.compaction ?? null : null);
  const after = files.map(digest);
  fact('oldFiles', { present: before.every(Boolean), unchanged: before.every((value, index) => value === after[index]), backupKept: after[1] !== null });
}

module.exports = { compactedOld3x, compactionGone, oldCompaction };
