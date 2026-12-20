'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { RunStore } = require('../internal/runtime/store');
const { execute } = require('../internal/runtime/cli');
const { BOUNDS, creationAssessment } = require('../internal/runtime/creation-consistency');
const verdicts = require('../internal/runtime/settled-verdicts');
const { HistoryReader } = require('../internal/runtime/history-store');
const { completeReflection } = require('./fixtures/completion');

const actor = { host: 'codex', session: 'verdict-owner' };
const dependencies = { nativeOwner: () => ({ pid: 12345, created: 'isolated-fixture', name: 'codex.exe' }), ownerAlive: () => true };
const CODE = 'delivery-consistency-unavailable';
const EARLIER_RULE = 'settled-record-verdict-3';
const LATER_RULE = 'a-later-release-rule';

// One cleanup per test restores narrowed bounds and the rule identity, closes the stores the test opened, then removes the project,
// so a failure in one step cannot leave another test's bounds narrowed or a store open.
function isolatedProject(t, label) {
  const parent = path.resolve(__dirname, '../.tmp/settled-verdicts');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, label + '-'));
  const stores = [];
  const bounds = { ...BOUNDS };
  const identity = { ...verdicts.IDENTITY };
  t.after(() => {
    Object.assign(BOUNDS, bounds);
    Object.assign(verdicts.IDENTITY, identity);
    for (const store of stores) if (store.db.isOpen) store.close();
    assert.equal(path.dirname(root), parent);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const initialized = spawnSync('git', ['init', '--quiet'], { cwd: root, windowsHide: true, encoding: 'utf8' });
  assert.equal(initialized.status, 0, initialized.stderr);
  const open = () => {
    const store = new RunStore(root);
    stores.push(store);
    return store;
  };
  return { root, open };
}

const handover = () => ({ action: 'handover', handoverId: randomUUID(), controller: actor, authority: 'Explicit isolated fixture handover', objective: 'Reflect without proposals', mechanism: { verified: true, kind: 'goal', evidence: 'Simulated fixture continuation' }, tasks: [{ id: 'reflection', title: 'Reflection', kind: 'lore', agreement: { source: 'Fixture user', outcome: 'Reflect without instruction proposals' } }] });

// Completed deliveries, each handover replacing the one before, so every record but the last is settled and not selected.
async function completedRuns(root, count) {
  const ids = [];
  for (let i = 0; i < count; i++) {
    ids.push((await execute(root, handover(), dependencies)).id);
    await completeReflection(root, actor, execute, dependencies);
  }
  return ids;
}

// One creation pass over the store's current transaction, with the records it judged from their rows. A judgment reads each record's
// latest history row, while a usable verdict stands for its record without any read of its rows.
function pass(store) {
  const original = HistoryReader.prototype.text;
  const judged = new Set();
  HistoryReader.prototype.text = function (...args) {
    judged.add(this.runId);
    return original.apply(this, args);
  };
  try { return { result: store.transaction(() => creationAssessment(store)), error: null, judged: [...judged].sort() }; }
  catch (error) { return { result: null, error, judged: [...judged].sort() }; }
  finally { HistoryReader.prototype.text = original; }
}

// Every verdict row, and the rows of the current rule, which are the ones a pass reads.
const allSaved = store => store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settled_verdicts'").get() ? store.db.prepare('SELECT * FROM settled_verdicts ORDER BY run_id, rule').all() : [];
const saved = store => allSaved(store).filter(row => row.rule === verdicts.IDENTITY.rule);
const guards = store => store.db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND substr(name, 1, 14)='verdict_guard_' ORDER BY name").all();
const stateBytes = store => store.db.prepare('SELECT coalesce(sum(length(CAST(state AS BLOB))), 0) AS bytes FROM runs').get().bytes;

// Marks verdicts as ones an earlier rule saved, which this runtime counts as missing, as it does after a release that changes what the
// gate accepts.
function stale(store, runId = null) {
  // OR REPLACE: an earlier-rule verdict that an earlier call left stays beside the current one, and the update takes its place.
  if (runId === null) store.db.prepare('UPDATE OR REPLACE settled_verdicts SET rule=?').run(EARLIER_RULE);
  else store.db.prepare('UPDATE OR REPLACE settled_verdicts SET rule=? WHERE run_id=?').run(EARLIER_RULE, runId);
}

// Saves a record at its next revision, as later closing work on a completed one does.
function reopen(store, id) {
  const state = JSON.parse(store.db.prepare('SELECT state FROM runs WHERE id=?').get(id).state);
  store.transaction(() => {
    state.revision += 1;
    state.updatedAt = new Date().toISOString();
    store.save(state, 'fixture-reopen');
  });
}

test('the write that completes a delivery saves the gate\'s verdict on it, so a later pass judges no settled record again', async t => {
  // Arrange
  const { root, open } = isolatedProject(t, 'completion');
  const ids = await completedRuns(root, 3);
  const store = open();
  const revisions = Object.fromEntries(store.db.prepare('SELECT id, revision FROM runs').all().map(row => [row.id, row.revision]));

  // Act
  const outcome = pass(store);

  // Assert
  assert.deepEqual(saved(store).map(row => ({ run_id: row.run_id, revision: row.revision, outcome: row.outcome, rule: row.rule })), ids.sort().map(id => ({ run_id: id, revision: revisions[id], outcome: 'discharged', rule: verdicts.IDENTITY.rule })));
  assert.equal(outcome.error, null);
  assert.equal(outcome.result.replaceable, true);
  assert.deepEqual(outcome.judged, [], 'No settled record with a usable verdict is judged again');
});

test('settled records together past the input allowance are admitted once they hold verdicts, which refused passes keep', async t => {
  // Arrange: every verdict is one an earlier rule saved, and the allowance is narrower than the records' current states together.
  const { root, open } = isolatedProject(t, 'progress');
  const ids = await completedRuns(root, 4);
  const store = open();
  stale(store);
  BOUNDS.input = stateBytes(store) - 1;

  // Act
  const outcomes = [];
  for (let attempt = 0; attempt < 4 && (outcomes.at(-1)?.error ?? true); attempt++) outcomes.push({ ...pass(store), current: saved(store).filter(row => row.rule === verdicts.IDENTITY.rule).length });

  // Assert
  const [first] = outcomes;
  assert.equal(first.error?.code, CODE, 'A store past the allowance before any current verdict exists is refused at first');
  assert.match(first.error.message, /^Delivery consistency input exceeds its byte bound; the [1-9]\d* settled record\(s\) this pass judged keep their verdicts, so a later handover judges less/);
  assert.ok(first.current > 0, 'The refused pass keeps the verdicts it established');
  assert.ok(outcomes.filter(outcome => outcome.error).every(outcome => outcome.judged.length > 0), 'Every refused pass judges at least one record without a usable verdict');
  const last = outcomes.at(-1);
  assert.equal(last.error, null, 'Successive handovers re-judge the store a part at a time until it fits');
  assert.equal(last.result.replaceable, true);
  assert.deepEqual(saved(store).map(row => [row.run_id, row.rule]), ids.sort().map(id => [id, verdicts.IDENTITY.rule]));
});

test('a rule identity change stales every verdict, and re-judgment proceeds across passes', async t => {
  // Arrange
  const { root, open } = isolatedProject(t, 'rule-identity');
  const ids = await completedRuns(root, 4);
  const store = open();
  Object.assign(verdicts.IDENTITY, { rule: 'settled-record-verdict-fixture-next', earlier: [verdicts.IDENTITY.rule] });
  BOUNDS.input = stateBytes(store) - 1;

  // Act
  const first = pass(store);
  const firstRules = allSaved(store).map(row => row.rule);
  let next = pass(store);
  const judged = [...first.judged, ...next.judged];
  for (let attempt = 0; attempt < 3 && next.error; attempt++) {
    next = pass(store);
    judged.push(...next.judged);
  }

  // Assert
  assert.equal(first.error?.code, CODE);
  assert.ok(firstRules.includes('settled-record-verdict-fixture-next'), 'The refused pass replaced the verdicts it re-judged');
  assert.equal(next.error, null);
  assert.deepEqual([...new Set(judged)].sort(), ids.sort(), 'Every record under the earlier rule is judged again');
  assert.deepEqual(saved(store).map(row => row.run_id).sort(), ids.sort(), 'Every record has a verdict under the new rule');
  assert.equal(allSaved(store).filter(row => row.rule !== 'settled-record-verdict-fixture-next').length, ids.length, 'The earlier rule\'s verdicts stay beside them');
});

// A verdict under another rule counts as missing, so the current rule reaches its own decision on the same unchanged record: a record
// that an earlier rule held back is admitted when the current rule judges it discharged.
test('a verdict under another rule can lead to another decision on an unchanged record', async t => {
  // Arrange
  const { root, open } = isolatedProject(t, 'other-decision');
  const ids = await completedRuns(root, 2);
  const store = open();
  const [held] = ids.sort();
  store.db.prepare("UPDATE settled_verdicts SET rule=?, outcome='held' WHERE run_id=?").run(EARLIER_RULE, held);

  // Act
  const outcome = pass(store);

  // Assert
  assert.equal(outcome.error, null);
  assert.deepEqual(outcome.judged, [held], 'Only the record under the other rule is judged in full');
  assert.equal(saved(store).find(row => row.run_id === held).outcome, 'discharged', 'The current rule reaches its own decision');
  assert.equal(allSaved(store).find(row => row.run_id === held && row.rule === EARLIER_RULE).outcome, 'held', 'The other rule\'s decision stays as it was');
});

// Two hosts can run releases that judge by different rules. Each keeps its own verdicts, so taking turns under a read bound still
// advances both instead of each release undoing the other's progress.
test('two rules that judge in turn under a read bound both reach every record', async t => {
  // Arrange
  const { root, open } = isolatedProject(t, 'two-rules');
  const ids = await completedRuns(root, 4);
  const store = open();
  const rules = [verdicts.IDENTITY.rule, 'settled-record-verdict-fixture-other'];
  stale(store);
  BOUNDS.input = stateBytes(store) - 1;
  const judgedBy = rule => allSaved(store).filter(row => row.rule === rule).map(row => row.run_id).sort();

  // Act: the releases take turns, as two hosts do, and each turn is one attempt.
  const outcomes = [];
  for (let turn = 0; turn < 12 && rules.some(rule => judgedBy(rule).length < ids.length); turn++) {
    verdicts.IDENTITY.rule = rules[turn % 2];
    outcomes.push(pass(store));
  }

  // Assert
  for (const rule of rules) assert.deepEqual(judgedBy(rule), ids.sort(), `Every record has a verdict under ${rule}`);
  for (const rule of rules) {
    verdicts.IDENTITY.rule = rule;
    assert.deepEqual(pass(store).judged, [], `A later pass under ${rule} judges no settled record again`);
  }
  assert.ok(outcomes.some(outcome => outcome.error), 'Fixture precondition: one pass could not read every record');
});

test('a verdict table past the record bound is not read, so every record is judged and no surplus row is removed', async t => {
  // Arrange: no runtime writes more verdicts under its rule than the store holds records, so a surplus under this rule is a sign of
  // damage; rows of another rule are another release's and never count.
  const { root, open } = isolatedProject(t, 'surplus');
  const ids = await completedRuns(root, 3);
  const store = open();
  const [template] = saved(store);
  store.db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO settled_verdicts SELECT 'later-orphan-' || i, revision, state_bytes, state_digest, latest_revision, latest_bytes, acceptance, outcome, causes, ? FROM n, settled_verdicts WHERE run_id=?`).run(BOUNDS.records - ids.length + 1, verdicts.IDENTITY.rule, template.run_id);
  const count = () => store.db.prepare('SELECT count(*) AS count FROM settled_verdicts').get().count;
  const before = count();
  const installed = guards(store);
  assert.ok(before > BOUNDS.records, 'Fixture precondition: the verdict table is past the record bound');

  // Act
  const outcome = pass(store);

  // Assert
  assert.equal(outcome.error, null);
  assert.deepEqual(outcome.judged, ids.sort(), 'Every record is judged in full');
  assert.equal(count(), before, 'No verdict row is added or removed');
  assert.deepEqual(guards(store), installed);
});

// Commitment 5: a verdict saved under another rule counts as missing, a later release's included, since v4 releases judge each other's
// records; the pass judges the record again and saves its own verdict beside the other rule's, which stays.
test('a verdict under a rule identity no runtime release here knows counts as missing and is kept beside this rule\'s', async t => {
  const { root, open } = isolatedProject(t, 'later-rule');
  const ids = await completedRuns(root, 3);
  const store = open();
  const [later] = ids.sort();
  store.db.prepare('UPDATE settled_verdicts SET rule=? WHERE run_id=?').run(LATER_RULE, later);
  const before = allSaved(store).find(row => row.run_id === later && row.rule === LATER_RULE);

  const outcome = pass(store);

  assert.equal(outcome.error, null);
  assert.deepEqual(outcome.judged, [later], 'Only the record under the other rule is judged in full');
  assert.ok(saved(store).some(row => row.run_id === later && row.rule === verdicts.IDENTITY.rule), 'The pass saves its own verdict');
  assert.deepEqual(allSaved(store).find(row => row.run_id === later && row.rule === LATER_RULE), before, 'The other rule\'s verdict stays unchanged');
  assert.deepEqual(pass(store).judged, [], 'The next pass judges no settled record again');
});

test('a verdict stale by each bound value or malformed settles nothing and is replaced', async t => {
  const { root, open } = isolatedProject(t, 'stale');
  await completedRuns(root, 3);
  const store = open();
  const original = saved(store);
  const [target] = original;
  const changes = { revision: 'revision+1', state_bytes: 'state_bytes+1', latest_revision: 'latest_revision+1', latest_bytes: 'latest_bytes+1', state_digest: "'not-a-digest'", outcome: "'not-an-outcome'", causes: "'not causes'" };
  // A verdict under another rule, an empty one included, is another release's and stays beside this rule's; the rule-change and
  // later-rule cases cover it.
  for (const [column, value] of Object.entries(changes)) {
    store.db.prepare(`UPDATE settled_verdicts SET ${column}=${value} WHERE run_id=?`).run(target.run_id);
    const outcome = pass(store);
    assert.equal(outcome.error, null, column);
    assert.deepEqual(outcome.judged, [target.run_id], `A verdict stale by ${column} leads to a full judgment`);
    assert.deepEqual(saved(store), original, `A verdict stale by ${column} is replaced`);
  }
});

test('a verdict holding an integer past what JavaScript represents is malformed and replaced', async t => {
  // Arrange
  const { root, open } = isolatedProject(t, 'unrepresentable');
  await completedRuns(root, 3);
  const store = open();
  const original = saved(store);
  const [current] = original.map(row => row.run_id);
  const largest = '9223372036854775807';

  // Act and assert: each bound column of a current-rule verdict in turn.
  for (const column of ['revision', 'state_bytes', 'latest_revision', 'latest_bytes']) {
    store.db.prepare(`UPDATE settled_verdicts SET ${column}=${largest} WHERE run_id=?`).run(current);
    assert.equal(pass(store).error, null, column);
    assert.deepEqual(saved(store), original, `A verdict whose ${column} cannot be represented is replaced`);
  }
});

test('the store refuses rewriting or deleting a verdicted record\'s rows in place, and a later save verdicts the new revision', async t => {
  // Arrange: three settled records and a running one, whose rows no verdict freezes.
  const { root, open } = isolatedProject(t, 'freeze');
  const ids = await completedRuns(root, 3);
  const running = (await execute(root, handover(), dependencies)).id;
  const store = open();
  const [id] = ids;
  const revision = store.db.prepare('SELECT revision FROM runs WHERE id=?').get(id).revision;
  const completion = store.db.prepare("SELECT revision FROM history WHERE run_id=? AND kind='complete' ORDER BY revision DESC LIMIT 1").get(id).revision;
  assert.ok(revision > 0, 'Fixture precondition: the record has an earlier history row');
  const writes = {
    'current row rewrite': () => store.db.prepare('UPDATE runs SET state=state WHERE id=?').run(id),
    'current row deletion': () => store.db.prepare('DELETE FROM runs WHERE id=?').run(id),
    'completion row rewrite': () => store.db.prepare("UPDATE history SET kind='complete' WHERE run_id=? AND revision=?").run(id, completion),
    'completion row deletion': () => store.db.prepare('DELETE FROM history WHERE run_id=? AND revision=?').run(id, completion),
    'earlier history row rewrite': () => store.db.prepare('UPDATE history SET kind=kind WHERE run_id=? AND revision=0').run(id),
    'earlier history row deletion': () => store.db.prepare('DELETE FROM history WHERE run_id=? AND revision=0').run(id),
  };
  // A replacing insert's implicit delete fires no trigger, so replacing a frozen row is refused by its own guard.
  writes['latest history row replacing insert'] = () => {
    const row = { ...store.db.prepare('SELECT * FROM history WHERE run_id=? AND revision=?').get(id, revision), kind: 'replaced' };
    const columns = Object.keys(row);
    store.db.prepare(`INSERT OR REPLACE INTO history (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map(column => row[column]));
  };
  // A replacing update from an unverdicted run's row onto a frozen key is refused by the destination side of the update guard.
  writes['latest history row replacing update from another run'] = () => store.db.prepare('UPDATE OR REPLACE history SET run_id=?, revision=? WHERE run_id=? AND revision=0').run(id, revision, running);
  assert.equal(saved(store).some(row => row.run_id === running), false, 'Fixture precondition: the running record holds no verdict');
  for (const [label, write] of Object.entries(writes)) assert.throws(write, /verdicted-run/, label);

  // Act: a save to a new revision is admitted.
  reopen(store, id);

  // Assert: the same write saves the verdict on the new revision, so the next pass judges nothing again.
  assert.equal(saved(store).find(row => row.run_id === id).revision, revision + 1);
  const outcome = pass(store);
  assert.equal(outcome.error, null);
  assert.equal(outcome.result.replaceable, false, 'The running selection still holds replacement back');
  assert.deepEqual(outcome.judged, [], 'No settled record\'s rows are read, and a running record is not judged');
});

test('the store refuses moving a verdicted run back to an earlier revision', async t => {
  const { root, open } = isolatedProject(t, 'revision-back');
  const ids = await completedRuns(root, 3);
  const store = open();
  const [id] = ids;
  store.db.prepare('UPDATE runs SET revision=revision+1 WHERE id=?').run(id);
  assert.throws(() => store.db.prepare('UPDATE runs SET revision=revision-1 WHERE id=?').run(id), /verdicted-run/);
  // Every other route back to the verdicted revision is refused as well, whatever revision the run is at: deleting the row, renaming
  // it away or another row onto its id, inserting it again, and a replacing insert, whose implicit delete fires no trigger.
  store.db.exec('PRAGMA foreign_keys=OFF');
  const [other] = ids.slice(1);
  const row = store.db.prepare('SELECT revision, state FROM runs WHERE id=?').get(id);
  const routes = {
    deletion: () => store.db.prepare('DELETE FROM runs WHERE id=?').run(id),
    'rename away': () => store.db.prepare("UPDATE runs SET id='renamed-away' WHERE id=?").run(id),
    'rename onto': () => store.db.prepare('UPDATE runs SET id=? WHERE id=?').run(id, other),
    'replacing insert': () => store.db.prepare('INSERT OR REPLACE INTO runs VALUES (?, ?, ?)').run(id, row.revision - 1, row.state),
    'same-revision rewrite': () => store.db.prepare('UPDATE runs SET state=state WHERE id=?').run(id),
    'rename to NULL': () => store.db.prepare('UPDATE runs SET id=NULL, revision=revision+1 WHERE id=?').run(id),
    'rename from NULL onto its id': () => {
      store.db.prepare("INSERT INTO runs VALUES (NULL, ?, 'nulled')").run(row.revision + 5);
      try { store.db.prepare('UPDATE runs SET id=? WHERE id IS NULL').run(id); }
      finally { store.db.prepare('DELETE FROM runs WHERE id IS NULL').run(); }
    },
  };
  for (const [label, write] of Object.entries(routes)) assert.throws(write, /verdicted-run/, label);
  // A replacing insert below the run's current revision is refused even while it stays above the verdict's.
  store.db.prepare('UPDATE runs SET revision=revision+1 WHERE id=?').run(id);
  assert.throws(() => store.db.prepare('INSERT OR REPLACE INTO runs VALUES (?, ?, ?)').run(id, row.revision, row.state), /verdicted-run/, 'replacing insert below the current revision');
});

test('a missing guard is reinstalled by the next verdict save, and an altered one is left as a later release\'s', async t => {
  // Arrange
  const { root, open } = isolatedProject(t, 'protection');
  const ids = await completedRuns(root, 3);
  const store = open();
  const installed = guards(store);
  store.db.exec(`DROP TRIGGER ${installed[0].name}`);
  stale(store, ids[0]);

  // Act
  const repaired = pass(store);

  // Assert
  assert.equal(repaired.error, null);
  assert.deepEqual(guards(store), installed, 'The pass that saved a verdict reinstalled the missing guard');

  // An altered guard is a later release's, and a save leaves it as it is.
  store.db.exec(`DROP TRIGGER ${installed[0].name}`);
  const altered = installed[0].sql.replace("'verdicted-run'", "'later-release'");
  store.db.exec(altered);
  stale(store, ids[0]);
  assert.equal(pass(store).error, null);
  assert.equal(guards(store).find(guard => guard.name === installed[0].name).sql, altered, 'A later release\'s protection is left unchanged');
});

test('a pass refused by a per-record bound names the record and keeps its unavailable verdict', async t => {
  // Arrange: a completion row over its own bound makes one record judged in full unavailable.
  const { root, open } = isolatedProject(t, 'other-refusal');
  const ids = await completedRuns(root, 3);
  const store = open();
  const [target] = ids.sort();
  const installed = guards(store);
  stale(store, target);
  BOUNDS.completionRow = 1;

  // Act
  const refused = pass(store);

  // Assert
  assert.equal(refused.error?.code, CODE);
  assert.ok(refused.error.message.includes(`Delivery ${target} is unavailable.`), refused.error.message);
  assert.deepEqual(refused.judged, [target]);
  const verdict = saved(store).find(row => row.run_id === target);
  assert.equal(verdict.rule, verdicts.IDENTITY.rule);
  assert.equal(verdict.outcome, 'unavailable');
  assert.deepEqual(JSON.parse(verdict.causes).map(cause => cause.kind), ['bound']);
  assert.deepEqual(guards(store), installed);
});
