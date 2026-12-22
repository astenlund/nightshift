'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { RunStore } = require('../internal/runtime/store');
const oldStores = require('../internal/runtime/old-stores');
const { leaveOldWork, pending, readyList, requireOldStoresSettled } = require('../internal/runtime/old-store-gate');
const { addRecord, oldStore } = require('./acceptance/harness/old-stores.cjs');
const { DatabaseSync } = require('node:sqlite');

const scratch = path.resolve(__dirname, '../.tmp/runtime-old-stores');
const OLD_STORE = '.nightshift/runs/state.sqlite';

function fixture(t) {
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(scratch, 'case-')));
  t.after(() => { assert.equal(path.dirname(root), scratch); fs.rmSync(root, { recursive: true, force: true }); });

  return root;
}

// The refusal that a handover's creation check raises over the project's old stores, with the list it showed recorded.
function refuse(root) {
  const store = new RunStore(root, { open: true });
  try {
    requireOldStoresSettled({ kind: 'delivery', db: store.db, root: store.root });
  } catch (error) {
    assert.equal(error.code, oldStores.WAIT_CODE, `the creation check waits for the decision: ${error.stack}`);

    return error;
  } finally { store.close(); }
  throw new Error('The creation check did not refuse');
}

function reportOf(refusal) {
  const reports = new Set(refusal.conditions.flatMap(condition => condition.ways).filter(way => way.operation === oldStores.LEAVE_ACTION).map(way => way.fields.report));
  assert.equal(reports.size, 1, `every leave way of one refusal names the same list: ${JSON.stringify(refusal.conditions)}`);

  return [...reports][0];
}

function pendingIds(root) {
  const store = new RunStore(root, { open: true });
  try { return pending({ kind: 'delivery', db: store.db, root: store.root }).items.map(item => item.id).sort(); } finally { store.close(); }
}

test('a reply names the list it answers and covers none of the work that a later refusal showed', t => {
  // Arrange
  const root = fixture(t);
  const { file, id: first } = oldStore(root, { version: 2, kinds: ['stopped'] });
  const shown = reportOf(refuse(root));
  const later = addRecord(file, root, 'stopped');
  // Another session's refusal shows the later work beside the first before the user's reply arrives.
  refuse(root);

  // Act
  const decision = leaveOldWork(root, { authority: 'User: "leave it"', report: shown });

  // Assert
  assert.deepEqual(decision.left.records.map(record => record.id), [first]);
  assert.deepEqual(pendingIds(root), [later]);
});

test('a reply that names no list is refused once refusals have shown different lists', t => {
  // Arrange
  const root = fixture(t);
  const { file } = oldStore(root, { version: 2, kinds: ['stopped'] });
  refuse(root);
  addRecord(file, root, 'stopped');
  refuse(root);

  // Act and Assert
  assert.throws(() => leaveOldWork(root, { authority: 'User: "leave it"' }), error => error.code === 'old-work-report-required');
  assert.equal(pendingIds(root).length, 2);
});

test('a reply that names no list covers the one list that every refusal showed', t => {
  // Arrange
  const root = fixture(t);
  const { id } = oldStore(root, { version: 2, kinds: ['stopped'] });
  refuse(root);

  // Act
  const decision = leaveOldWork(root, { authority: 'User: "leave it"' });

  // Assert
  assert.deepEqual(decision.left.records.map(record => record.id), [id]);
  assert.deepEqual(pendingIds(root), []);
});

test('an old store whose path the filesystem refuses to describe is an unreadable store that the decision settles', t => {
  // Arrange
  const root = fixture(t);
  oldStore(root, { version: 2, kinds: ['stopped'] });
  const denied = path.join(root, OLD_STORE);
  const denial = (syscall, file) => Object.assign(new Error(`EPERM: operation not permitted, ${syscall} '${file}'`), { code: 'EPERM', errno: -4048, syscall, path: file });
  const { lstatSync, statSync } = fs;
  fs.lstatSync = (file, ...rest) => { if (path.resolve(String(file)) === denied) throw denial('lstat', file); return lstatSync(file, ...rest); };
  fs.statSync = (file, ...rest) => { if (path.resolve(String(file)) === denied) throw denial('stat', file); return statSync(file, ...rest); };
  t.after(() => { fs.lstatSync = lstatSync; fs.statSync = statSync; });

  // Act
  const refusal = refuse(root);
  const decision = leaveOldWork(root, { authority: 'User: "leave the store I cannot read"', report: reportOf(refusal) });

  // Assert
  const condition = refusal.conditions.find(entry => entry.code === oldStores.UNREADABLE_CODE);
  assert.equal(condition?.subject, OLD_STORE, `the refusal names the store it could not read: ${JSON.stringify(refusal.conditions)}`);
  assert.match(condition.cause, /EPERM/);
  assert.deepEqual(decision.left.stores.map(store => [store.store, store.kind]), [[OLD_STORE, 'unreadable']]);
  const store = new RunStore(root, { open: true });
  try { assert.equal(oldStores.refusal(pending({ kind: 'delivery', db: store.db, root: store.root })), null); } finally { store.close(); }
});

test('the list reports the follow-ups and recorded report of an unfinished record, and no report a run has not recorded yet', t => {
  // Arrange: a stopped delivery that recorded a pending follow-up and its report before it stopped, and a running delivery that has
  // recorded neither, as 3.3.x leaves them.
  const root = fixture(t);
  const { file, id: stopped } = oldStore(root, { version: 2, kinds: ['stopped'] });
  const running = addRecord(file, root, 'running');
  const db = new DatabaseSync(file);
  try {
    const state = JSON.parse(db.prepare('SELECT state FROM runs WHERE id=?').get(stopped).state);
    state.followups = [{ id: 'old-followup', status: 'pending', summary: 'Recorded before the stop' }];
    state.closing = { reportEvidence: { path: `.nightshift/runs/reports/old-${stopped}.md`, sha256: 'a'.repeat(64) } };
    db.prepare('UPDATE runs SET state=? WHERE id=?').run(JSON.stringify(state), stopped);
  } finally { db.close(); }

  // Act
  const found = oldStores.report(root);

  // Assert
  const reasons = id => found.items.filter(item => item.id === id).map(item => item.reason).sort();
  assert.deepEqual(reasons(stopped), ['1 pending follow-up', 'morning report not delivered', 'stopped delivery']);
  assert.deepEqual(reasons(running), ['running delivery']);
});

test('an old store with a row whose saved state does not parse is an unreadable store that the decision settles', t => {
  // Arrange: a finished record beside one whose saved text was damaged, so the damaged one is the only work left to report.
  const root = fixture(t);
  const { file } = oldStore(root, { version: 2, kinds: ['complete'] });
  const damaged = addRecord(file, root, 'stopped');
  const db = new DatabaseSync(file);
  try { db.prepare('UPDATE runs SET state=? WHERE id=?').run('{"id": "' + damaged + '", "status": ', damaged); } finally { db.close(); }

  // Act
  const refusal = refuse(root);
  const decision = leaveOldWork(root, { authority: 'User: "leave the record that cannot be read"', report: reportOf(refusal) });

  // Assert
  const condition = refusal.conditions.find(entry => entry.code === oldStores.UNREADABLE_CODE);
  assert.equal(condition?.subject, OLD_STORE, `the refusal names the store whose row it could not read: ${JSON.stringify(refusal.conditions)}`);
  assert.match(condition.cause, new RegExp(damaged));
  assert.deepEqual(decision.left.stores.map(store => [store.store, store.kind]), [[OLD_STORE, 'unreadable']]);
  const store = new RunStore(root, { open: true });
  try { assert.equal(oldStores.refusal(pending({ kind: 'delivery', db: store.db, root: store.root })), null); } finally { store.close(); }
});

// Holds an exclusive lock on an old store, as a 3.3.x process that is writing it does, until the returned function releases it.
function holdBusy(file) {
  const holder = new DatabaseSync(file);
  holder.exec('BEGIN EXCLUSIVE');

  return () => { holder.exec('ROLLBACK'); holder.close(); };
}

for (const beside of [false, true]) {
  test(`Ready's message for a busy old store ${beside ? 'beside listed work' : 'alone'} offers no decision to leave the work`, t => {
    // Arrange
    const root = fixture(t);
    if (beside) oldStore(root, { version: 2, kinds: ['stopped'] });
    const { file } = oldStore(root, { version: 2, layout: 'claude', kinds: ['running'] });
    const release = holdBusy(file);
    let list;

    // Act
    try { list = readyList(root); } finally { release(); }

    // Assert
    assert.equal(list.busy.length, 1, `the locked store is reported busy: ${JSON.stringify(list)}`);
    assert.equal(list.unfinished.length, beside ? 1 : 0);
    assert.match(list.message, /An old store is busy, so a handover, a new review context or a decision to leave old work waits until the other process has finished/);
    assert.doesNotMatch(list.message, /decides to leave it/);
    assert.equal(list.message.includes('can be continued only on 3.3.x'), beside);
  });
}
