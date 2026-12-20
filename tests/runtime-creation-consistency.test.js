'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { RunStore } = require('../internal/runtime/store');
const { execute } = require('../internal/runtime/cli');
const { DIMENSIONS, commitmentsFor, reportNotice, transition } = require('../internal/runtime/lifecycle');
const { inventorySnapshot, snapshot, verifyCommand } = require('../internal/runtime/evidence');
const { BOUNDS, closingDischargedSince, judgeRecord } = require('../internal/runtime/creation-consistency');
const { artifactBody, evidenceBudget } = require('../internal/runtime/artifact-hydration');
const { HistoryReader, latestRevisionOfKind } = require('../internal/runtime/history-store');
const { completeReflection } = require('./fixtures/completion');
const { putHistory, rewriteHistory } = require('./fixtures/history');

test('an unconfirmed morning report holds replacement until any admitted session records its recipient\'s reply', async t => {
  const parent = path.resolve(__dirname, '../.tmp/creation-report-delivery');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'case-'));
  t.after(() => { assert.equal(path.dirname(root), parent); fs.rmSync(root, { recursive: true, force: true }); });
  const owner = { host: 'codex', session: 'report-owner' };
  const successor = { host: 'claude', session: 'report-successor' };
  const dependencies = { nativeOwner: () => ({ pid: 12345, created: 'isolated-fixture', name: 'codex.exe' }), ownerAlive: () => true };
  const handover = controller => ({ action: 'handover', handoverId: randomUUID(), controller, authority: 'Explicit fixture handover', objective: 'Reflect without proposals', mechanism: { verified: true, kind: 'goal', evidence: 'Simulated fixture continuation' }, tasks: [{ id: 'reflection', title: 'Reflection', kind: 'lore', agreement: { source: 'Fixture user', outcome: 'Reflect without instruction proposals' } }] });
  const tables = () => {
    const store = new RunStore(root);
    try { return ['runs', 'active', 'history'].map(table => store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n); } finally { store.close(); }
  };

  const original = handover(owner);
  await execute(root, original, dependencies);
  const withholdReply = (project, input, deps) => (input.action === 'report-delivered' ? execute(project, { action: 'inspect' }, deps) : execute(project, input, deps));
  const completed = await completeReflection(root, owner, withholdReply, dependencies);
  assert.equal(completed.status, 'complete');
  assert.equal(completed.closing.reportDelivery, null);

  const before = tables();
  // The refusal names the delivery whose report awaits its recipient.
  await assert.rejects(execute(root, handover(successor), dependencies), error => error.code === 'report-delivery-pending' && error.message.includes(completed.id));
  assert.deepEqual(tables(), before);
  assert.equal((await execute(root, original, dependencies)).revision, completed.revision);
  assert.equal(reportNotice(completed).delivered, false);

  // The successor may confirm the completed report, and only that: its other bookkeeping still needs the owner.
  await assert.rejects(execute(root, { action: 'report', path: completed.closing.reportEvidence.path, actor: successor, revision: completed.revision }, dependencies), { code: 'stale-owner' });
  const confirmed = await execute(root, { action: 'report-delivered', actor: successor, revision: completed.revision, authority: 'The user replied after the saved report was presented' }, dependencies);
  assert.equal(confirmed.report.delivered, true);
  const store = new RunStore(root);
  try { assert.deepEqual(store.read().closing.reportDelivery.recordedBy, successor); } finally { store.close(); }

  // Recording the report again owes a fresh confirmation before replacement.
  await execute(root, { action: 'report', path: completed.closing.reportEvidence.path, actor: owner, revision: confirmed.revision }, dependencies);
  await assert.rejects(execute(root, handover(successor), dependencies), error => error.code === 'report-delivery-pending' && error.message.includes(completed.id));
  const rerecorded = new RunStore(root);
  let revision;
  try { revision = rerecorded.read().revision; } finally { rerecorded.close(); }
  await execute(root, { action: 'report-delivered', actor: owner, revision, authority: 'The user replied to the rewritten report' }, dependencies);
  const next = await execute(root, handover(successor), dependencies);
  assert.notEqual(next.id, completed.id);
  assert.equal(next.status, 'running');
});

function isolatedProject(t, label) {
  const parent = path.resolve(__dirname, '../.tmp/creation-consistency');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, label + '-'));
  t.after(() => { assert.equal(path.dirname(root), parent); fs.rmSync(root, { recursive: true, force: true }); });
  return root;
}

test('an active worker preserves exact handover replay and blocks a new handover as overlap', async t => {
  // Arrange
  const root = isolatedProject(t, 'active-worker-replay');
  const actor = { host: 'codex', session: 'worker-owner' };
  const dependencies = { nativeOwner: () => ({ pid: 12345, created: 'isolated-fixture', name: 'codex.exe' }), ownerAlive: () => true };
  const request = { action: 'handover', handoverId: randomUUID(), controller: actor, authority: 'Explicit fixture handover', objective: 'Keep this work', mechanism: { verified: true, kind: 'goal', evidence: 'Simulated continuation' }, tasks: [{ id: 'work', title: 'Work', agreement: { source: 'Fixture user', outcome: 'Keep this work' } }] };
  const accepted = await execute(root, request, dependencies);
  const store = new RunStore(root);
  try { store.update(actor, accepted.revision, 'fixture-worker', state => { state.workers.push({ id: 'active-worker', status: 'running', role: 'reviewer', taskId: 'work', writes: [] }); }); }
  finally { store.close(); }

  // Act
  const replay = await execute(root, request, dependencies);

  // Assert
  assert.equal(replay.id, accepted.id);
  await assert.rejects(execute(root, { ...request, handoverId: randomUUID(), objective: 'Different work' }, dependencies), { code: 'overlapping-run' });
});

const owner = { host: 'codex', session: 'creation-owner' };
const dependencies = { nativeOwner: () => ({ pid: 12345, created: 'isolated-fixture', name: 'codex.exe' }), ownerAlive: () => true, information: pid => ({ found: true, pid, created: 'fixture-helper', name: 'node.exe' }), runContained: async (_executable, _args, options) => { options.onFinished({ code: 0, descendantsReclaimed: true }); return { code: 0, stdout: 'Simulated passing command', stderr: '', descendantsReclaimed: true }; } };
const reflection = () => ({ action: 'handover', handoverId: randomUUID(), controller: owner, authority: 'Explicit fixture handover', objective: 'Reflect without proposals', mechanism: { verified: true, kind: 'goal', evidence: 'Simulated fixture continuation' }, tasks: [{ id: 'reflection', title: 'Reflection', kind: 'lore', agreement: { source: 'Fixture user', outcome: 'Reflect without instruction proposals' } }] });

function withStore(root, work) {
  const store = new RunStore(root);
  try { return work(store); } finally { store.close(); }
}

// Marks every saved verdict as one an earlier rule wrote, which this runtime counts as missing and judges again, as it does after a
// release that changes what the gate accepts.
function staleVerdicts(store) {
  // OR REPLACE: verdicts are keyed by record and rule, so an earlier-rule verdict left by an earlier call gives way to the update.
  store.db.prepare("UPDATE OR REPLACE settled_verdicts SET rule='settled-record-verdict-3'").run();
}

test('creation bounds each completed record\'s completion row on its own, while the shared input allowance only defers records', async t => {
  // Arrange: four completed deliveries whose verdicts a rule change made stale, so the next handover judges each of them again.
  const root = isolatedProject(t, 'completion-rows');
  const defaults = { ...BOUNDS };
  t.after(() => Object.assign(BOUNDS, defaults));
  const ids = [];
  for (let i = 0; i < 4; i++) {
    ids.push((await execute(root, reflection(), dependencies)).id);
    await completeReflection(root, owner, execute, dependencies);
  }
  const { rows, stateBytes } = withStore(root, store => ({
    rows: ids.map(id => ({ id, bytes: new HistoryReader(store.db, id).meta(latestRevisionOfKind(store.db, id, 'complete')).bytes })),
    stateBytes: store.db.prepare('SELECT sum(length(CAST(state AS BLOB))) AS bytes FROM runs').get().bytes,
  }));
  const largest = Math.max(...rows.map(row => row.bytes));
  assert.ok(rows.reduce((total, row) => total + row.bytes, 0) > largest, 'Fixture precondition: the completion rows together must pass the per-record bound');

  // Act and Assert: one record whose own completion row passes its bound is refused, naming that record. The gate judges records in
  // id order, so the refusal names the first of the records whose row is the largest.
  withStore(root, staleVerdicts);
  BOUNDS.completionRow = largest - 1;
  const over = rows.filter(row => row.bytes === largest).map(row => row.id).sort()[0];
  await assert.rejects(execute(root, reflection(), dependencies), error => error.code === 'delivery-consistency-unavailable' && error.message.includes(`Delivery ${over} is unavailable.`));

  // Act: every row is inside its own bound, and the shared allowance holds only the records' current states, so the completion rows
  // the judgments read leave it short and the handover is retried until the kept verdicts let it through.
  withStore(root, staleVerdicts);
  BOUNDS.completionRow = largest;
  BOUNDS.input = stateBytes;
  const refusals = [];
  let next = null;
  for (let attempt = 0; attempt < 6 && !next; attempt++) {
    try { next = await execute(root, reflection(), dependencies); }
    catch (error) { refusals.push(error); }
  }

  // Assert: a record the allowance cannot hold is deferred to a later pass, never counted unavailable.
  assert.ok(refusals.length > 0, 'The completion rows are charged to the shared allowance');
  assert.ok(refusals.every(error => error.code === 'delivery-consistency-unavailable' && error.message.startsWith('Delivery consistency input exceeds its byte bound') && !error.message.includes('is unavailable.')), refusals.map(error => error.message).join('\n'));
  assert.equal(ids.includes(next?.id), false);
  assert.equal(next.status, 'running');
});

test('creation accepts a record whose state agrees with its latest history row and refuses one that contradicts it or was rolled back', async t => {
  // The gate relies on the agreement between a record's current state and its latest history row, not on detecting a controller that
  // rewrites both together (.nightshift/specs/store-v4-cut.md, commitment 6). Each form first removes the record's verdict, which
  // otherwise freezes the rows it covers, so the next handover judges the damaged rows.
  const forms = {
    intact: () => {},
    contradicted: (store, id) => store.db.prepare("UPDATE runs SET state=json_set(state, '$.objective', 'Contradicted objective') WHERE id=?").run(id),
    // History that runs past the current row: the record's row went back while a later revision survived.
    'rolled-back': (store, id) => {
      const { revision, state } = store.db.prepare('SELECT revision, state FROM runs WHERE id=?').get(id);
      putHistory(store.db, id, revision + 1, 'fixture-later', new Date().toISOString(), JSON.stringify({ ...JSON.parse(state), revision: revision + 1 }));
    },
    substituted: (store, id) => {
      store.db.prepare("UPDATE runs SET state=json_set(state, '$.objective', 'Substituted objective') WHERE id=?").run(id);
      const { revision } = store.db.prepare('SELECT revision FROM runs WHERE id=?').get(id);
      rewriteHistory(store.db, text => JSON.stringify({ ...JSON.parse(text), objective: 'Substituted objective' }), { runId: id, revision });
    },
  };
  const outcomes = {};
  for (const [form, damage] of Object.entries(forms)) {
    const root = isolatedProject(t, form);
    await execute(root, reflection(), dependencies);
    const completed = await completeReflection(root, owner, execute, dependencies);
    withStore(root, store => {
      store.db.prepare('DELETE FROM settled_verdicts WHERE run_id=?').run(completed.id);
      damage(store, completed.id);
    });
    const tables = () => withStore(root, store => ['runs', 'active', 'history', 'artifacts'].map(table => store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n));
    const before = tables();
    try {
      outcomes[form] = (await execute(root, reflection(), dependencies)).id !== completed.id ? 'accepted' : 'replayed';
    } catch (error) {
      // The refusal names the record, and the verdict the refused pass saved on it gives the cause.
      const verdict = withStore(root, store => store.db.prepare('SELECT outcome, causes FROM settled_verdicts WHERE run_id=?').get(completed.id));
      assert.ok(error.message.includes(`Delivery ${completed.id} is unavailable.`), error.message);
      outcomes[form] = `${error.code}: ${verdict.outcome}: ${JSON.parse(verdict.causes).map(cause => cause.message).join('; ')}`;
      assert.deepEqual(tables(), before, form);
    }
  }
  assert.equal(outcomes.intact, 'accepted');
  assert.equal(outcomes.substituted, 'accepted');
  assert.equal(outcomes.contradicted, 'delivery-consistency-unavailable: unavailable: Current delivery contradicts its committed state');
  assert.equal(outcomes['rolled-back'], 'delivery-consistency-unavailable: unavailable: Current delivery was rolled back behind surviving revision evidence');
});

test('a closing record opened after completion holds replacement until the delivery completes again', async t => {
  const git = (root, ...args) => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
  };
  const edit = root => fs.appendFileSync(path.join(root, 'README.md'), '\nTracked after delivery.\n');
  const scenario = async (label, reopen) => {
    const root = isolatedProject(t, label);
    fs.writeFileSync(path.join(root, '.gitignore'), '/.nightshift/runs/\n');
    fs.writeFileSync(path.join(root, 'README.md'), '# Fixture\n');
    git(root, 'init', '--quiet');
    git(root, 'add', '.gitignore', 'README.md');
    git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=.disabled-hooks', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'fixture');
    await execute(root, reflection(), dependencies);
    const completed = await completeReflection(root, owner, execute, dependencies);
    const call = request => execute(root, { ...request, actor: owner, revision: withStore(root, store => store.read().revision) }, dependencies);
    await reopen(root, call, completed);
    try {
      const next = await execute(root, reflection(), dependencies);

      return next.id !== completed.id ? 'replaced' : 'replayed';
    } catch (error) {
      return error.code;
    }
  };
  const hold = call => call({ action: 'hold', authority: 'The fixture user asked for a hold', reason: 'Reconsider follow-up tracking' });

  // Later drift alone keeps the historical completion.
  assert.equal(await scenario('drift', async root => edit(root)), 'replaced');
  // A held completion triaged again after a tracking edit owes its new closing record a review.
  assert.equal(await scenario('edited', async (root, call) => { await hold(call); edit(root); await call({ action: 'triage', evidence: 'A follow-up was tracked after delivery' }); }), 'overlapping-run');
  assert.equal(await scenario('reset', async (root, call, completed) => {
    await hold(call);
    edit(root);
    await call({ action: 'retrospective', evidence: 'Renewed reflection' });
    await call({ action: 'report', path: completed.closing.reportEvidence.path });
    await call({ action: 'report-delivered', authority: 'The fixture recipient acknowledged the renewed report' });
    await call({ action: 'triage', evidence: 'Renewed triage' });
  }), 'overlapping-run');
  // Without a tracking edit the reopened record still awaits the transition that discharges it: completing again.
  assert.equal(await scenario('unchanged', async (root, call) => { await hold(call); await call({ action: 'triage', evidence: 'No tracking edit' }); }), 'overlapping-run');
  assert.equal(await scenario('recompleted', async (root, call) => {
    await hold(call);
    await call({ action: 'triage', evidence: 'No tracking edit' });
    await call({ action: 'resume', authority: 'The fixture user resumed the delivery' });
    await call({ action: 'continuation', mechanism: { verified: true, kind: 'goal', evidence: 'Simulated fixture goal' } });
    assert.equal((await call({ action: 'complete' })).status, 'complete');
    edit(root);
  }), 'replaced');
  // A passing closing check recorded on the completed record after a tracking edit owes that record its closing review.
  const contained = { ...dependencies, runContained: async (executable, args, options) => {
    const result = spawnSync(executable, args, { cwd: options.cwd, encoding: 'utf8', windowsHide: true, timeout: 5000 });
    options.onFinished({ code: result.status, descendantsReclaimed: true });

    return { code: result.status, stdout: result.stdout, stderr: result.stderr, descendantsReclaimed: true };
  } };
  assert.equal(await scenario('checked', async root => {
    edit(root);
    const revision = withStore(root, store => store.read().revision);
    await execute(root, { action: 'check', taskId: '#closing', actor: owner, revision, check: { name: 'post-delivery tracking check', executable: process.execPath, args: ['--version'], paths: ['README.md'], timeoutMs: 5000 } }, contained);
    assert.equal(withStore(root, store => store.read().closing.docs.checks.at(-1).passed), true);
  }), 'overlapping-run');
});

test('a closing check recorded after completion needs a fresh docs review that saw the content it checked', () => {
  const file = (sha256, filePath = 'README.md') => ({ path: filePath, sha256 });
  const record = (checks = [], reviews = [], occurrence = 'occurrence') => ({ closing: { docs: { occurrence, checks, reviews, findings: [] } } });
  const check = (attemptId, files, name = attemptId) => ({ attemptId, name, passed: true, snapshot: { files } });
  const review = (requestId, revision, files, overrides = {}) => ({ requestId, revision, kind: 'docs', status: 'complete', strength: 'strong', independent: true, broad: true, coverageEvidence: 'Assessed the tracking edits', attributionVerified: true, dimensions: [...DIMENSIONS.docs], snapshot: { files }, ...overrides });
  const resolve = value => value;
  const first = review('first', 5, [file('a')]);
  const completed = record([check('before', [file('a')])], [first]);

  // Unchanged closing state keeps the completion; a replaced or missing record does not.
  assert.equal(closingDischargedSince(completed, completed, resolve), true);
  assert.equal(closingDischargedSince(record([], [], 'later'), completed, resolve), false);
  assert.equal(closingDischargedSince({ closing: {} }, completed, resolve), false);
  assert.equal(closingDischargedSince({ closing: {} }, { closing: {} }, resolve), true);
  // A check of changed content needs the latest assessment to have seen it, never an older one or a continued or partial latest one.
  const changed = [...completed.closing.docs.checks, check('after', [file('b')])];
  assert.equal(closingDischargedSince(record(changed, [first]), completed, resolve), false);
  assert.equal(closingDischargedSince(record(changed, [first, review('second', 9, [file('b')])]), completed, resolve), true);
  assert.equal(closingDischargedSince(record(changed, [first, review('second', 9, [file('c')])]), completed, resolve), false);
  assert.equal(closingDischargedSince(record(changed, [review('second', 9, [file('c')]), review('third', 12, [file('b')], { continues: { kind: 'resumed', requestId: 'second', session: 'reviewer' } })]), completed, resolve), false);
  assert.equal(closingDischargedSince(record(changed, [first, review('second', 9, [file('b')], { dimensions: ['claim-accuracy'] })]), completed, resolve), false);
  // Content a superseded assessment saw stays uncovered once a later assessment saw other bytes.
  const restored = [...completed.closing.docs.checks, check('restored', [file('a')])];
  assert.equal(closingDischargedSince(record(restored, [first, review('second', 9, [file('b')])]), completed, resolve), false);
  // A rerun of a named check supersedes its earlier attempt, while a check of another name keeps its own obligation.
  const rerun = [...completed.closing.docs.checks, check('draft', [file('b')], 'tracking'), check('final', [file('c')], 'tracking')];
  assert.equal(closingDischargedSince(record(rerun, [first, review('second', 9, [file('c')])]), completed, resolve), true);
  const distinct = [...completed.closing.docs.checks, check('draft', [file('b')], 'draft-check'), check('final', [file('c')], 'final-check')];
  assert.equal(closingDischargedSince(record(distinct, [first, review('second', 9, [file('c')])]), completed, resolve), false);
  // A check of content the latest assessment saw adds no debt, and a path absent at check time matches one that also lacks it.
  assert.equal(closingDischargedSince(record([...completed.closing.docs.checks, check('again', [file('a')])], [first]), completed, resolve), true);
  assert.equal(closingDischargedSince(record([...completed.closing.docs.checks, check('after', [file(null, 'NOTES.md')])], [first]), completed, resolve), true);
});

test('a closing check after completion hydrates only the applicability decisions that can cover it', () => {
  // Arrange: the latest closing review covers task code; its applicability decisions on that task are recorded as a dispatch records
  // them, with each snapshot stored as a content-addressed artifact reference. Three preserve its coverage on later snapshots, one of
  // them overruled by a later decision on the same stored snapshot that requires reassessment, and three more require reassessment.
  const { commitment, identity } = require('../internal/runtime/applicability');
  const task = { id: 'code', agreement: { source: 'User', outcome: 'Agreed outcome' } };
  const file = (sha256, filePath = 'README.md') => ({ path: filePath, sha256 });
  const bodies = new Map();
  const stored = files => {
    const id = createHash('sha256').update(JSON.stringify(files)).digest('hex');
    bodies.set(id, { files });
    return { $artifact: id };
  };
  const record = (checks = [], reviews = []) => ({ tasks: [task], workers: [], closing: { docs: { occurrence: 'occurrence', checks, reviews, findings: [] } } });
  const check = (attemptId, files) => ({ attemptId, name: attemptId, passed: true, snapshot: stored(files) });
  const review = (requestId, revision, files, overrides = {}) => ({ requestId, revision, kind: 'docs', status: 'complete', strength: 'strong', independent: true, broad: true, coverageEvidence: 'Assessed the tracking edits', attributionVerified: true, dimensions: [...DIMENSIONS.docs], snapshot: stored(files), ...overrides });
  const first = review('first', 5, [file('a')]);
  const latest = review('latest', 9, [file('b')], { coveredTaskIds: ['code'] });
  const originalHash = identity({ ...latest, snapshot: bodies.get(latest.snapshot.$artifact) });
  const decision = (requestId, revision, sha256, outcome, context = 'context') => review(requestId, revision, [file(sha256)], { contextSnapshot: stored([file(context, 'CONTEXT.md')]), relevance: { requestId: 'latest', originalHash, taskIds: ['code'], originalInputsAvailable: true }, commitments: { code: commitment(task) }, applicability: [{ id: 'code', outcome, evidence: 'Compared the changed paths' }] });
  const decisions = [
    ...['c', 'd', 'e', 'f'].map((sha256, index) => decision(`preserving-${index}`, 10 + index, sha256, 'preserve')),
    decision('overruling', 14, 'd', 'reassess'),
    // A later decision on the same snapshot but another context forms a group of its own, so it overrules nothing.
    decision('other-context', 15, 'f', 'reassess', 'other context'),
    ...['x', 'y', 'z'].map((sha256, index) => decision(`reassessing-${index}`, 16 + index, sha256, 'reassess')),
  ];
  const completed = record([check('before', [file('a')])], [first]);
  const judge = later => {
    const hydrated = [];
    const resolve = value => {
      const body = value?.$artifact ? bodies.get(value.$artifact) : value;
      // Every snapshot but the checked one's is a candidate or the record's own review; the first two versions are those reviews'.
      if (value !== later.snapshot) hydrated.push(body?.files?.[0]?.sha256);
      return body;
    };
    const discharged = closingDischargedSince(record([...completed.closing.docs.checks, later], [first, latest, ...decisions]), completed, resolve);
    return { discharged, hydrated: hydrated.filter(version => !['a', 'b'].includes(version)) };
  };

  // Act: a check the latest review saw directly, one only the first preserving decision covers, and one whose snapshot a later
  // decision overruled.
  const direct = judge(check('after', [file('b')]));
  const preserved = judge(check('after', [file('c')]));
  const overruled = judge(check('after', [file('d')]));
  const otherContext = judge(check('after', [file('f')]));

  // Assert: hydration stops at the first candidate that saw the check, and decisions group by their stored snapshot and context.
  assert.deepEqual(direct, { discharged: true, hydrated: [] }, 'A direct match hydrates no decision snapshot');
  assert.deepEqual(preserved, { discharged: true, hydrated: ['c'] }, 'Only the covering decision\'s snapshot is hydrated');
  assert.deepEqual(overruled, { discharged: false, hydrated: ['c', 'e', 'f'] }, 'A snapshot a later decision overruled covers nothing');
  assert.deepEqual(otherContext, { discharged: true, hydrated: ['c', 'e', 'f'] }, 'A later decision in another context overrules nothing');
});

test('a closing check restoring content a superseded assessment saw holds replacement back, unlike one the latest assessment saw', async t => {
  const git = (root, ...args) => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
  };
  const defective = '# Fixture\nThe runtime always permits replacement of unfinished deliveries.\n';
  const repaired = '# Fixture\nThe runtime refuses replacement of unfinished deliveries.\n';
  const scenario = async (label, mode) => {
    const root = isolatedProject(t, label);
    const write = content => fs.writeFileSync(path.join(root, 'README.md'), content);
    fs.writeFileSync(path.join(root, '.gitignore'), '/.nightshift/runs/\n');
    write('# Baseline\n');
    git(root, 'init', '--quiet');
    git(root, 'add', '.gitignore', 'README.md');
    git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=.disabled-hooks', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'fixture');
    await execute(root, reflection(), dependencies);
    // Closing is reviewed before completion here, so completion is the owner's own step below.
    const withoutCompletion = (project, request, deps) => execute(project, request.action === 'complete' ? { action: 'inspect' } : request, deps);
    await completeReflection(root, owner, withoutCompletion, dependencies);
    const read = () => withStore(root, store => store.read());
    const act = request => withStore(root, store => store.update(owner, store.read().revision, request.action, state => transition(state, request)));
    const assessment = (requestId, findings, extra = {}) => ({ requestId, kind: 'docs', session: requestId + '-session', attributionVerified: true, status: 'complete', strength: 'strong', independent: true, broad: true, dimensions: [...DIMENSIONS.docs], coverageEvidence: 'Assessed the tracking edits', coveredTaskIds: ['reflection'], commitments: commitmentsFor(read().tasks), snapshot: inventorySnapshot(root), contextSnapshot: inventorySnapshot(root), findings, ...extra });
    write(defective);
    act({ action: 'review', taskId: '#closing', review: assessment('finding-review', [{ id: 'F1', severity: 'important', required: false, consequence: 'The text permits replacing unfinished deliveries', evidence: 'The fixture requirement forbids it', surfaces: [], basis: [] }]) });
    const findingId = read().closing.docs.findings[0].id;
    act({ action: 'validate', taskId: '#closing', findingId, validation: { session: 'fixture-skeptic', attributionVerified: true, verdict: 'confirmed', evidence: 'Compared with the requirement', repairProposal: 'State that the replacement is refused', snapshot: snapshot(root, ['README.md']) } });
    act({ action: 'dispose', taskId: '#closing', findingId, disposition: 'implement', reason: 'Correct the documentation', obligation: { classification: 'required', basis: 'The fixture requires accurate documentation' } });
    write(repaired);
    act({ action: 'repair', taskId: '#closing', findingIds: [findingId] });
    act({ action: 'review', taskId: '#closing', review: assessment('repair-closure', [], { session: 'finding-review-session', lineage: 'finding-review', continues: { kind: 'resumed', requestId: 'finding-review', session: 'finding-review-session' }, closures: [{ id: findingId, closed: true, evidence: 'The statement is now accurate' }] }) });
    act({ action: 'review', taskId: '#closing', review: assessment('fresh-review', []) });
    await execute(root, { action: 'complete', actor: owner, revision: read().revision }, dependencies);
    const completed = read();
    assert.equal(completed.status, 'complete');
    const check = () => act({ action: 'check', taskId: '#closing', evidence: verifyCommand(root, { name: 'post-completion closing check', executable: process.execPath, args: ['--version'], paths: ['README.md'], timeoutMs: 5000 }) });
    if (mode === 'restored') write(defective);
    // A draft checked and then put back to the reviewed content is superseded by the rerun of the same named check.
    if (mode === 'superseded') {
      write('# Fixture\nA draft that was never reviewed.\n');
      check();
      write(repaired);
    }
    check();
    const tables = () => withStore(root, store => ['runs', 'active', 'history'].map(table => store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n));
    const before = tables();
    try {
      const next = await execute(root, reflection(), dependencies);

      return next.id !== completed.id ? 'replaced' : 'replayed';
    } catch (error) {
      assert.deepEqual(tables(), before);

      return error.code;
    }
  };

  assert.equal(await scenario('equivalent', 'equivalent'), 'replaced');
  assert.equal(await scenario('superseded', 'superseded'), 'replaced');
  assert.equal(await scenario('restored', 'restored'), 'overlapping-run');
});

test('a judgment\'s evidence allowance charges each body once and refuses a body past it before reading it', async t => {
  // Arrange: two stored bodies, and an allowance that holds the first but not both.
  const root = isolatedProject(t, 'evidence-allowance');
  await execute(root, reflection(), dependencies);
  withStore(root, store => {
    const put = value => {
      const body = JSON.stringify(value);
      const id = createHash('sha256').update(body).digest('hex');
      store.db.prepare('INSERT OR IGNORE INTO artifacts VALUES (?, ?)').run(id, body);
      return { id, bytes: Buffer.byteLength(body) };
    };
    const first = put({ files: [{ path: 'first.md', sha256: null }] });
    const second = put({ files: [{ path: 'second.md', sha256: null }] });
    const budget = evidenceBudget(first.bytes + second.bytes - 1);

    // Act
    const read = artifactBody(store.db, first.id, budget);
    const again = artifactBody(store.db, first.id, budget);

    // Assert: a body read again is not charged again, and one past the remaining allowance is refused with a resource limit.
    assert.deepEqual(read, again);
    assert.equal(budget.bytes, first.bytes);
    assert.throws(() => artifactBody(store.db, second.id, budget), error => error.code === 'evidence-bound' && error.limitExceeded === true && error.evidenceId === second.id);
    assert.equal(budget.bytes, first.bytes);
  });
});

test('a judgment reports the history rows and evidence bodies it read, which its pass charges to the shared allowance', async t => {
  // Arrange: a completed delivery with a closing check recorded after completion, whose snapshot of many missing paths is stored as an
  // evidence body that the judgment reads.
  const root = isolatedProject(t, 'judgment-reads');
  await execute(root, reflection(), dependencies);
  const completed = await completeReflection(root, owner, execute, dependencies);
  const paths = ['README.md', ...Array.from({ length: 200 }, (_, index) => `inventory/${'e'.repeat(200)}-${index}.txt`)];
  await execute(root, { action: 'check', taskId: '#closing', actor: owner, revision: completed.revision, check: { name: 'large project', executable: process.execPath, args: ['--version'], paths, timeoutMs: 5000 } }, dependencies);

  withStore(root, store => {
    const { revision, state } = store.db.prepare('SELECT revision, state FROM runs WHERE id=?').get(completed.id);
    const snapshotId = JSON.parse(state).closing.docs.checks.at(-1).snapshot.$artifact;
    const history = new HistoryReader(store.db, completed.id);
    const rows = history.meta(revision).bytes + history.meta(latestRevisionOfKind(store.db, completed.id, 'complete')).bytes;
    const snapshotBytes = store.db.prepare('SELECT length(CAST(body AS BLOB)) AS bytes FROM artifacts WHERE id=?').get(snapshotId).bytes;
    const reads = { bytes: 0 };

    // Act
    judgeRecord(store.db, store.root, completed.id, reads);

    // Assert
    assert.ok(reads.bytes >= rows + snapshotBytes, `The judgment reported ${reads.bytes} bytes read, its rows hold ${rows} and the snapshot ${snapshotBytes}`);
  });
});

test('a judgment reads a body that several checks share once, as often as it charges it', async t => {
  // Arrange: a completed delivery with two closing checks of different names recorded after completion over the same files, so both
  // checks reference one stored snapshot body. The judgment's database counts each read of that body.
  const root = isolatedProject(t, 'shared-snapshot');
  await execute(root, reflection(), dependencies);
  const completed = await completeReflection(root, owner, execute, dependencies);
  const revision = () => withStore(root, store => store.read().revision);
  for (const name of ['first check', 'second check']) {
    await execute(root, { action: 'check', taskId: '#closing', actor: owner, revision: revision(), check: { name, executable: process.execPath, args: ['--version'], paths: ['README.md'], timeoutMs: 5000 } }, dependencies);
  }

  withStore(root, store => {
    const checks = JSON.parse(store.db.prepare('SELECT state FROM runs WHERE id=?').get(completed.id).state).closing.docs.checks.slice(-2);
    const snapshotId = checks[0].snapshot.$artifact;
    assert.equal(checks[1].snapshot.$artifact, snapshotId, 'Both checks reference the same snapshot body');
    let bodyReads = 0;
    const counted = new Proxy(store.db, { get(target, key) {
      if (key !== 'prepare') return typeof target[key] === 'function' ? target[key].bind(target) : target[key];
      return sql => {
        const statement = target.prepare(sql);
        if (!/^SELECT body FROM artifacts WHERE id=\?$/.test(sql)) return statement;
        return { get: (...args) => {
          if (args[0] === snapshotId) bodyReads += 1;
          return statement.get(...args);
        } };
      };
    } });
    const reads = { bytes: 0 };

    // Act
    judgeRecord(counted, store.root, completed.id, reads);

    // Assert
    assert.equal(bodyReads, 1);
  });
});

test('closing checks are collected on an unchanged record, never on a replaced one', async t => {
  const root = isolatedProject(t, 'closing');
  await execute(root, reflection(), dependencies);
  const keepRunning = (project, input, deps) => (input.action === 'complete' ? execute(project, { action: 'inspect' }, deps) : execute(project, input, deps));
  await completeReflection(root, owner, keepRunning, dependencies);
  fs.writeFileSync(path.join(root, 'subject.txt'), 'Stable fixture subject\r\n');
  const read = () => withStore(root, store => store.read());
  const check = (name, deps = dependencies) => execute(root, { action: 'check', taskId: '#closing', actor: owner, revision: read().revision, check: { name, executable: process.execPath, args: ['--version'], paths: ['subject.txt'], timeoutMs: 5000 } }, deps);
  await check('unchanged-record');
  const collected = read().closing.docs.checks.at(-1);
  assert.equal(collected.name, 'unchanged-record');
  assert.equal(collected.passed, true);
  assert.equal(collected.pending, undefined);

  // A closing record replaced while the check runs, under the same context and binding, mints a new occurrence identity.
  const replacing = { ...dependencies, runContained: async (executable, args, options) => {
    withStore(root, store => store.update(owner, store.read().revision, 'fixture-closing-replacement', state => { state.closing.docs = { ...state.closing.docs, occurrence: randomUUID() }; }));
    return dependencies.runContained(executable, args, options);
  } };
  const occurrence = read().closing.docs.occurrence;
  await assert.rejects(check('replaced-record', replacing), { code: 'closing-origin-changed' });
  assert.notEqual(read().closing.docs.occurrence, occurrence);
});
