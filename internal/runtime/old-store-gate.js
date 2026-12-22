'use strict';

// The wait for the user's decision on old stores (.nightshift/specs/store-v4-cut.md, commitment 2). Every v4 handover, and every new
// review context, reads the old stores and waits while their report holds work that no earlier decision covers. The decision is recorded
// in the v4 delivery store with the user's words and the list it covered, so work that a 3.3.x session adds later is reported again.

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { requireCondition, text } = require('./errors');
const oldStores = require('./old-stores');

const REPORT_REQUIRED = 'old-work-report-required';

// The keys that earlier decisions cover, read from the v4 delivery store's connection.
function coveredKeys(db) {
  if (!db) return new Set();
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='old_store_decisions'").get();

  return new Set(table ? db.prepare('SELECT covered FROM old_store_decisions').all().flatMap(row => JSON.parse(row.covered)) : []);
}

// The decisions' connection for a store: the delivery store itself, or for a review store the project's delivery store when it exists.
function decisionsDb(store) {
  if (store.kind === 'delivery') return { db: store.db, close: () => {} };
  const { RunStore, storeFile } = require('./store');
  if (!fs.existsSync(storeFile(store.root, 'delivery'))) return { db: null, close: () => {} };
  const delivery = new RunStore(store.root);

  return { db: delivery.db, close: () => delivery.close() };
}

// The old stores' report with the entries no decision covers, for a store about to create a record.
function pending(store) {
  const found = oldStores.report(store.root);
  const decisions = decisionsDb(store);
  try { return oldStores.uncovered(found, coveredKeys(decisions.db)); } finally { decisions.close(); }
}

// Records the list a refusal shows, in the v4 delivery store, so the decision that answers it covers that list alone.
function recordShown(db, found) {
  db.prepare('INSERT INTO old_store_reports VALUES (?, ?, ?)').run(new Date().toISOString(), JSON.stringify(oldStores.shownKeys(found)), oldStores.reportId(found));
}

// The keys of the list that the user's reply answers. A request names the list by the `report` that its refusal offered. A request
// that names none is accepted only while every refusal so far showed the same list, since then it cannot cover work the user was not
// shown.
function answeredList(db, request) {
  if (request.report !== undefined) {
    text(request.report, 'report');
    const row = db.prepare('SELECT keys FROM old_store_reports WHERE digest = ? LIMIT 1').get(request.report);
    requireCondition(row, 'no-old-work', `No refusal showed the list ${request.report}: request the handover or the review context again, which reports the unfinished work`);

    return new Set(JSON.parse(row.keys));
  }
  const lists = db.prepare('SELECT digest, MIN(keys) AS keys FROM old_store_reports GROUP BY digest').all();
  requireCondition(lists.length > 0, 'no-old-work', 'No list of unfinished old work has been shown yet: request the handover or the review context first, which reports it');
  requireCondition(lists.length === 1, REPORT_REQUIRED, `More than one list of unfinished old work has been shown, so a decision that names no list could cover work the user was not shown: send with ${oldStores.LEAVE_ACTION} the report that the refusal the user answered offers`);

  return new Set(JSON.parse(lists[0].keys));
}

function requireOldStoresSettled(store) {
  const found = pending(store);
  const refusal = oldStores.refusal(found);
  if (!refusal) return;
  if (found.busy.length === 0) {
    if (store.kind === 'delivery') {
      recordShown(store.db, found);
      // The creation transaction commits the shown list although the creation itself is refused.
      refusal.keepWrites = true;
    } else {
      // The review store's transaction already holds the project's write lease, which serializes this write too.
      const { RunStore } = require('./store');
      const delivery = new RunStore(store.root, { open: true });
      try {
        delivery.db.exec('BEGIN IMMEDIATE');
        try {
          recordShown(delivery.db, found);
          delivery.db.exec('COMMIT');
        } catch (error) {
          delivery.db.exec('ROLLBACK');
          throw error;
        }
      } finally { delivery.close(); }
    }
  }
  throw refusal;
}

// Records the user's decision to leave the old stores' unfinished work as it stands: the entries of the list the user answered that the
// report still lists. A busy store is not settled by a decision, so the decision waits until it can be read.
function leaveOldWork(root, request) {
  text(request.authority, 'authority');
  const { RunStore } = require('./store');
  const store = new RunStore(root, { open: true });
  try {
    return store.transaction(() => {
      const found = oldStores.report(store.root);
      requireCondition(found.busy.length === 0, oldStores.BUSY_CODE, `An old run store stayed busy, so its work cannot be listed for the decision: ${found.busy.map(entry => entry.message).join('; ')}. Retry once the other process has finished`);
      const covered = coveredKeys(store.db);
      const shown = answeredList(store.db, request);
      // Only what the user was shown and is still unfinished is covered; anything else stays reported at the next handover.
      const open = oldStores.uncovered(found, covered);
      const visible = { items: open.items.filter(item => shown.has(item.key)), problems: open.problems.filter(problem => shown.has(problem.key)) };
      requireCondition(visible.items.length > 0 || visible.problems.length > 0, 'no-old-work', 'No unfinished work that the answered list showed waits for a decision');
      const keys = [...visible.items, ...visible.problems].map(entry => entry.key);
      const decision = { id: randomUUID(), recordedAt: new Date().toISOString(), authority: request.authority, covered: keys };
      store.db.prepare('INSERT INTO old_store_decisions VALUES (?, ?, ?, ?, ?)').run(decision.id, decision.recordedAt, decision.authority, JSON.stringify(keys), oldStores.digest(keys));

      return { decision: { id: decision.id, recordedAt: decision.recordedAt, authority: decision.authority }, left: { records: visible.items.map(({ store: file, kind, id, reason }) => ({ store: file, kind, id, reason })), stores: visible.problems.map(({ store: file, kind, message }) => ({ store: file, kind, message })) } };
    });
  } finally { store.close(); }
}

// Ready's list of the old stores' unfinished work that no decision covers, or null when there is none.
function readyList(root) {
  const found = oldStores.report(root);
  const { storeFile } = require('./store');
  let covered = new Set();
  if (fs.existsSync(storeFile(root, 'delivery'))) {
    const db = require('./store-files').openReadOnly(storeFile(root, 'delivery'));
    try { covered = coveredKeys(db); } finally { db.close(); }
  }
  const open = oldStores.uncovered(found, covered);
  const listed = open.items.length > 0 || open.problems.length > 0;
  const busy = open.busy.length > 0;
  if (!listed && !busy) return null;
  // A decision to leave the work waits for a busy store as a handover does, so the message offers one only when no store is busy.
  const sentences = [
    ...(listed ? [`${oldStores.CONTINUE_ON_3X}. A handover or a new review context waits until the user finishes it there${busy ? '' : ' or decides to leave it'}.`] : []),
    ...(busy ? ['An old store is busy, so a handover, a new review context or a decision to leave old work waits until the other process has finished; retry then.'] : []),
  ];

  return {
    unfinished: open.items.map(({ store: file, kind, id, reason, objective }) => ({ store: file, kind, id, reason, objective })),
    stores: open.problems.map(({ store: file, kind, message }) => ({ store: file, kind, message })),
    busy: open.busy,
    message: sentences.join(' '),
  };
}

module.exports = { leaveOldWork, pending, readyList, requireOldStoresSettled };
