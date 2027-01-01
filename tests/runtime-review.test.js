'use strict';

const { fixtureContinuation } = require('./fixtures/continuation');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const { attachedChecks, buildPrompt, dispatchReview, schemaFor, validateBase } = require('../internal/runtime/review');
const { readReceipt, validateReport } = require('../internal/runtime/review-receipt');
const { isAdmittedModel, roleFor } = require('../internal/runtime/models');
const { DIMENSIONS, obligationBrief, reviewGate } = require('../internal/runtime/lifecycle');
const { REPAIR_RULE } = require('../internal/runtime/conditions');
const { fileIdentity, fresh, hash } = require('../internal/runtime/evidence');
const { runAgent } = require('../internal/runtime/hosts');
const { RunError, RunStore } = require('../internal/runtime/store');
const { fixtureControllerClaim, executeWithFixtureController } = require('./fixtures/controller-claim');
const { completeReflection } = require('./fixtures/completion');

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function fixture(t) {
  const parent = path.resolve(__dirname, '../.tmp/review-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'case-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '--quiet']);
  fs.writeFileSync(path.join(root, 'subject.txt'), 'before\r\n');
  git(root, ['add', 'subject.txt']);
  git(root, ['-c', 'user.name=Nightshift fixture', '-c', 'user.email=a.stenlund@gmail.com', 'commit', '--quiet', '-m', 'test(fixture): establish review baseline']);
  const baseSha = git(root, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(root, 'subject.txt'), 'after\r\n');
  fs.writeFileSync(path.join(root, 'new.txt'), 'new sibling\r\n');
  return { root, baseSha, runId: 'run', taskId: 'task', requirements: 'Change both paths correctly', rules: 'Do not mutate reviewed inputs.', candidates: [{ host: 'claude', model: 'claude-fable-5-1', effort: 'high' }] };
}

function validateSchemas(cases, directory) {
  fs.mkdirSync(directory, { recursive: true });
  const manifest = cases.map((item, index) => {
    const schema = path.join(directory, index + '-schema.json');
    const document = path.join(directory, index + '-document.json');
    fs.writeFileSync(schema, JSON.stringify(item.schema) + '\r\n');
    fs.writeFileSync(document, JSON.stringify(item.document) + '\r\n');
    return { name: item.name, schema, document };
  });
  const manifestFile = path.join(directory, 'cases.json');
  fs.writeFileSync(manifestFile, JSON.stringify(manifest) + '\r\n');
  const checked = spawnSync('pwsh', ['-NoProfile', '-File', path.join(__dirname, 'fixtures/validate-review-schema.ps1'), '-Manifest', manifestFile], { windowsHide: true, encoding: 'utf8', timeout: 30000 });
  assert.equal(checked.status, 0, checked.stderr);
  return JSON.parse(checked.stdout);
}

// The fixture reviewer reads its request record beside its attempt folder, as a real one reads its prompt, since the schema names
// neither the request nor the findings pending closure; by default a continued lead closes each of them.
function requestOf(options) {
  return JSON.parse(fs.readFileSync(path.join(options.artifacts, '..', 'request.json'), 'utf8'));
}

function assessment(options, dimensions = DIMENSIONS.code, findings = [], closures) {
  const request = requestOf(options);
  const stated = request.kind === 'skeptic' ? findings.map(item => ({ surfaces: [], ...item })) : findings;
  const report = { requestId: request.id, status: 'complete', coverage: dimensions.map(dimension => ({ dimension, evidence: 'Assessed both concrete paths' })), findings: stated, probes: [], summary: 'Fixture assessment completed', toolFailure: '' };
  if (request.kind !== 'skeptic') {
    report.closures = request.continues && !request.dialogue ? closures ?? request.pendingClosures.map(finding => ({ id: finding.id, closed: true, evidence: 'The repair resolves the fixture finding' })) : [];
    report.positions = [];
    report.applicability = [];
  }
  return report;
}

function mockAgent(options, dimensions = DIMENSIONS.code, { findings = [], session = 'fresh-session', closures } = {}) {
  fs.mkdirSync(options.artifacts, { recursive: true });
  assert.match(options.prompt, /complete supplied artifact and cumulative change/);
  assert.match(fs.readFileSync(path.join(options.cwd, 'context/diff.patch'), 'utf8'), /new sibling/);
  // A resumed attempt continues the session it was asked to resume.
  session = options.session ?? session;
  const report = assessment(options, dimensions, findings, closures);
  if (process.platform === 'win32') assert.deepEqual(validateSchemas([{ name: 'host-report', schema: options.schema, document: report }], path.join(options.artifacts, 'schema-check')), [{ name: 'host-report', valid: true }]);
  const events = options.host === 'codex'
    ? [{ id: 2, result: { thread: { id: session }, model: options.model } }, { method: 'item/completed', params: { threadId: session, item: { type: 'agentMessage', text: JSON.stringify(report) } } }, { method: 'turn/completed', params: { threadId: session, turn: { status: 'completed' } } }]
    : [{ type: 'assistant', session_id: session, message: { model: options.model, content: [] } }, { type: 'result', session_id: session, subtype: 'success', is_error: false, structured_output: report }];
  fs.writeFileSync(path.join(options.artifacts, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n');
  return { host: options.host, model: options.model, effort: options.effort, session, attributionVerified: true, status: 'complete', output: report, tokens: 0 };
}

test('one report schema serves every dispatch of a kind, and the consumer checks what it no longer binds', { skip: process.platform !== 'win32' }, t => {
  const f = fixture(t);
  const directory = path.join(f.root, '.tmp/schema');
  const ids = ['first-request:claim', 'second-request:claim'];
  const verdict = (id, evidence = 'Deciding fixture evidence') => ({ id, verdict: 'confirmed', evidence, value: 'Required behavior assessed independently', repairProposal: 'Correct the fixture boundary at its single caller', surfaces: [] });
  const report = (findings, requestId = 'schema-request') => ({ requestId, status: 'complete', coverage: [], findings, probes: [], summary: 'Assigned claims evaluated', toolFailure: '' });
  const skeptic = schemaFor('skeptic');
  const lead = schemaFor('code');
  // The schema names no request, finding or dialogue identity, so a reviewer's first and last dispatch send the same bytes.
  assert.deepEqual([schemaFor('docs'), schemaFor('spec')], [lead, lead]);
  assert.equal(JSON.stringify([skeptic, lead]).includes('Items'), false);
  assert.deepEqual([skeptic.properties.requestId, lead.properties.requestId, skeptic.properties.findings.items.properties.id, lead.properties.closures.items.properties.id], Array(4).fill({ type: 'string' }));
  const leadFields = ['applicability', 'closures', 'coverage', 'findings', 'positions', 'probes', 'requestId', 'status', 'summary', 'toolFailure'];
  assert.deepEqual([Object.keys(lead.properties).sort(), [...lead.required].sort()], [leadFields, leadFields]);
  assert.deepEqual(Object.keys(skeptic.properties).sort(), leadFields.filter(field => !['applicability', 'closures', 'positions'].includes(field)));
  const duplicate = report([verdict(ids[0]), verdict(ids[0], 'Different evidence for the repeated id')]);
  const blank = report([verdict(ids[0], '')]);
  const probe = { ...report([{ ...verdict(ids[0]), verdict: 'unverified' }]), status: 'incomplete', probes: [{ id: 'deciding-probe', purpose: 'Resolve missing evidence', executable: process.execPath, args: ['--version'], paths: [], timeoutMs: 10000, files: [] }] };
  const secondsTimeout = { ...probe, probes: [{ ...probe.probes[0], timeoutMs: 240 }] };
  const leadReport = { ...report([]), closures: [], positions: [], applicability: [] };
  const cases = [
    { name: 'empty-assignment', schema: skeptic, document: report([]), valid: true },
    { name: 'other-request-needs-consumer-check', schema: skeptic, document: report([], 'another-request'), valid: true },
    { name: 'unassigned-id-needs-consumer-check', schema: skeptic, document: report([verdict('unassigned-readme-note')]), valid: true },
    { name: 'unverified-with-probe', schema: skeptic, document: probe, valid: true },
    { name: 'probe-timeout-in-seconds', schema: skeptic, document: secondsTimeout, valid: false },
    { name: 'complete-batch', schema: skeptic, document: report(ids.map(id => verdict(id))), valid: true },
    { name: 'duplicate-id-needs-consumer-check', schema: skeptic, document: duplicate, valid: true },
    { name: 'blank-evidence-needs-consumer-check', schema: skeptic, document: blank, valid: true },
    { name: 'skeptic-refuses-closures', schema: skeptic, document: { ...report([]), closures: [] }, valid: false },
    { name: 'lead-empty-closures-and-positions', schema: lead, document: leadReport, valid: true },
    { name: 'lead-missing-closures', schema: lead, document: { ...leadReport, closures: undefined }, valid: false },
    { name: 'lead-closure-and-position-shapes', schema: lead, document: { ...leadReport, closures: [{ id: 'f1', closed: true, evidence: 'Resolved' }], positions: [{ id: 'f2', position: 'maintain', evidence: 'Still holds' }] }, valid: true },
    { name: 'lead-unknown-position', schema: lead, document: { ...leadReport, positions: [{ id: 'f2', position: 'ignore', evidence: 'No' }] }, valid: false },
  ];
  assert.deepEqual(validateSchemas(cases, directory), cases.map(item => ({ name: item.name, valid: item.valid })));
  const request = count => ({ id: 'schema-request', kind: 'skeptic', findings: ids.slice(0, count).map(id => ({ id })), dimensions: DIMENSIONS.code });
  assert.throws(() => validateReport(report([], 'another-request'), request(0)), { code: 'wrong-result' });
  assert.throws(() => validateReport(report([verdict('unassigned-readme-note')]), request(1)), { code: 'missing-validation' });
  assert.throws(() => validateReport(report([]), request(1)), { code: 'missing-validation' });
  assert.throws(() => validateReport(report([verdict(ids[0]), verdict('unassigned-readme-note')]), request(1)), { code: 'missing-validation' });
  assert.throws(() => validateReport(duplicate, request(2)), { code: 'duplicate-finding' });
  assert.throws(() => validateReport(blank, request(1)), { code: 'invalid-request' });
  assert.throws(() => validateReport(report([{ ...verdict(ids[0]), repairProposal: ' ' }]), request(1)), { code: 'invalid-request', message: /repairProposal/ });
  assert.equal(validateReport(report([{ ...verdict(ids[0]), verdict: 'refuted', repairProposal: '' }]), request(1)).findings[0].verdict, 'refuted');
  assert.equal(validateReport(probe, request(1)).findings[0].verdict, 'unverified');
  // What the schema stopped binding for leads, the validators refuse: entries nobody asked for, and the wrong or missing ones.
  const coverage = DIMENSIONS.code.map(dimension => ({ dimension, evidence: 'Assessed' }));
  const leadDocument = extra => ({ requestId: 'schema-request', status: 'complete', coverage, findings: [], probes: [], summary: 'Assessed', toolFailure: '', closures: [], positions: [], applicability: [], ...extra });
  const leadRequest = extra => ({ id: 'schema-request', kind: 'code', dimensions: DIMENSIONS.code, continues: null, dialogue: null, pendingClosures: [], ...extra });
  const closure = id => ({ id, closed: true, evidence: 'Resolved' });
  const position = (id, value = 'maintain') => ({ id, position: value, evidence: 'Still holds' });
  const continued = leadRequest({ continues: { kind: 'resumed', requestId: 'earlier' }, pendingClosures: [{ id: 'earlier:F1', localId: 'F1' }] });
  const dialogue = leadRequest({ continues: { kind: 'resumed', requestId: 'earlier' }, dialogue: { findingIds: ['earlier:F1'], message: 'Why' } });
  assert.throws(() => validateReport(leadDocument({ closures: {} }), leadRequest()), { code: 'invalid-result', message: /arrays/ });
  assert.throws(() => validateReport(leadDocument({ closures: [closure('earlier:F1')] }), leadRequest()), { code: 'invalid-result', message: /Closures/ });
  assert.throws(() => validateReport(leadDocument({ positions: [position('earlier:F1')] }), leadRequest()), { code: 'invalid-result', message: /Positions/ });
  assert.throws(() => validateReport(leadDocument({ closures: [closure('earlier:F1')] }), dialogue), { code: 'invalid-result', message: /Closures/ });
  assert.throws(() => validateReport(leadDocument({ positions: [position('earlier:F1')] }), continued), { code: 'invalid-result', message: /Positions/ });
  assert.throws(() => validateReport(leadDocument({ closures: [closure('earlier:F2')] }), continued), { code: 'missing-closure' });
  assert.equal(validateReport(leadDocument({ closures: [closure('earlier:F1')] }), continued).closures.length, 1);
  assert.throws(() => validateReport(leadDocument({ positions: [position('earlier:F1')], findings: [{ id: 'new', severity: 'minor', consequence: 'Raised', evidence: 'Seen', required: false, surfaces: [], basis: [] }] }), dialogue), { code: 'invalid-dialogue-reply' });
  assert.throws(() => validateReport(leadDocument({ positions: [position('earlier:F2')] }), dialogue), { code: 'missing-position' });
  assert.throws(() => validateReport(leadDocument({}), dialogue), { code: 'missing-position' });
  assert.throws(() => validateReport(leadDocument({ positions: [position('earlier:F1', 'ignore')] }), dialogue), { code: 'invalid-position' });
  assert.equal(validateReport(leadDocument({ positions: [position('earlier:F1')] }), dialogue).positions.length, 1);
  // A skeptic, in a dialogue turn or not, and a replacement lead are held to the same rules.
  const skepticRequest = extra => ({ ...request(1), continues: null, dialogue: null, ...extra });
  assert.throws(() => validateReport({ ...report([verdict(ids[0])]), closures: [closure(ids[0])] }, skepticRequest()), { code: 'invalid-result', message: /Closures/ });
  assert.throws(() => validateReport({ ...report([verdict(ids[0])]), positions: [position(ids[0])] }, skepticRequest({ continues: { kind: 'resumed', requestId: 'earlier' }, dialogue: { findingIds: [ids[0]], message: 'Why' } })), { code: 'invalid-result', message: /Positions/ });
  assert.equal(validateReport(report([verdict(ids[0])]), skepticRequest({ continues: { kind: 'resumed', requestId: 'earlier' }, dialogue: { findingIds: [ids[0]], message: 'Why' } })).findings.length, 1);
  const replacement = leadRequest({ continues: { kind: 'replacement', requestId: 'earlier' }, pendingClosures: [{ id: 'earlier:F1', localId: 'F1' }] });
  assert.equal(validateReport(leadDocument({ closures: [closure('earlier:F1')] }), replacement).closures.length, 1);
  assert.throws(() => validateReport(leadDocument({}), replacement), { code: 'missing-closure' });
  assert.throws(() => validateReport(leadDocument({ closures: [closure('earlier:F1')], positions: [position('earlier:F1')] }), replacement), { code: 'invalid-result', message: /Positions/ });
});

test('injected native observations do not grant a missing or mismatched controller claim', async t => {
  const f = fixture(t);
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
  let calls = 0;
  const dispatch = dependencies => executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: f.taskId, review: { ...f, kind: 'code' } }, { runAgent: () => { calls++; throw new Error('Unexpected model call'); }, ...dependencies });
  try {
    await assert.rejects(dispatch(), { code: 'controller-claim-required' });
    assert.equal(store.read().revision, 0);
    store.update(actor, 0, 'fixture-claim', state => { state.controllerClaim = fixtureControllerClaim(actor); });
    const claimed = store.read();
    await assert.rejects(dispatch({ nativeOwner: () => ({ ...claimed.controllerClaim.process, created: 'different-incarnation' }) }), { code: 'controller-claim-required' });
    await assert.rejects(dispatch({ ownerAlive: () => null }), { code: 'controller-claim-required' });
    assert.deepEqual(store.read(), claimed);
    assert.equal(calls, 0);
    assert.equal(store.read().workers.length, 0);
  } finally { store.close(); }
});

test('a dispatch whose helper inspection fails names the cause and reserves nothing', async t => {
  const f = fixture(t);
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
  store.update(actor, 0, 'fixture-claim', state => { state.controllerClaim = fixtureControllerClaim(actor); });
  let calls = 0;
  const information = (pid, host, root, options) => { options?.onFailure?.('PowerShell exited with code 1: Get-CimInstance failed; retry: timed out after 29600 ms'); return null; };
  try {
    const before = store.read();
    const refused = await executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: before.revision, taskId: f.taskId, review: { ...f, kind: 'code' } }, { runAgent: () => { calls++; throw new Error('Unexpected model call'); }, information }).catch(error => error);
    assert.equal(refused.code, 'operation-owner-unavailable');
    assert.equal(refused.message, 'Cannot dispatch without identifying its actual helper process: process inspection failed (PowerShell exited with code 1: Get-CimInstance failed; retry: timed out after 29600 ms); nothing was granted, and the request can be retried');
    assert.deepEqual(store.read(), before);
    assert.equal(calls, 0);
  } finally { store.close(); }
});

for (const owner of ['docs', 'code']) {
  test(`a cumulative dispatch on a ${owner} task covers completed code and docs tasks but not spec or lore tasks`, async t => {
    const f = fixture(t);
    const store = new RunStore(f.root, { create: true });
    const actor = { host: 'codex', session: 'controller' };
    const other = owner === 'docs' ? 'code' : 'docs';
    const tasks = [
      { id: 'finished', title: 'Finished ' + other, kind: other },
      { id: 'plan', title: 'Governing spec', kind: 'spec' },
      { id: 'lessons', title: 'Retrospective proposal', kind: 'lore' },
      { id: f.taskId, title: 'Current ' + owner, kind: owner },
    ].map(task => ({ ...task, agreement: { source: 'User', outcome: task.title, ...(task.id === 'finished' ? { reviewModelOverride: 'Cover imported handwritten records for this task.' } : {}) } }));
    fs.mkdirSync(path.join(f.root, '.nightshift'), { recursive: true });
    fs.writeFileSync(path.join(f.root, '.nightshift/REVIEW.md'), 'Project model for cumulative assessment.');
    store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks });
    store.update(actor, store.read().revision, 'fixture-completed-tasks', state => { for (const task of state.tasks) if (task.id !== f.taskId) task.status = 'complete'; });
    let requirements;
    try {
      const { receipt } = await executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: f.taskId, review: { ...f, kind: 'code' } }, { runAgent: options => { requirements = options.prompt; return mockAgent(options); } });
      assert.deepEqual([...receipt.coveredTaskIds].sort(), ['finished', f.taskId].sort());
      assert.deepEqual(Object.keys(receipt.commitments).sort(), ['finished', f.taskId].sort());
      assert.equal(receipt.reviewModel.current.source, 'project');
      assert.deepEqual(receipt.reviewModel.current.scopes.map(({ taskId, override }) => ({ taskId, override })), [{ taskId: 'finished', override: 'Cover imported handwritten records for this task.' }, { taskId: f.taskId, override: null }]);
      assert.notEqual(receipt.reviewModel.current.scopes[0].sha256, receipt.reviewModel.current.scopes[1].sha256);
      assert.match(requirements, /Project model for cumulative assessment/);
      assert.match(requirements, /Finished /);
      assert.doesNotMatch(requirements, /Governing spec|Retrospective proposal/);
    } finally { store.close(); }
  });
}

test('a clean lead loses coverage when its ignored project review model widens', async t => {
  const f = fixture(t);
  const model = path.join(f.root, '.nightshift/REVIEW.md');
  fs.mkdirSync(path.dirname(model), { recursive: true });
  const lf = String.fromCharCode(10);
  fs.appendFileSync(path.join(f.root, '.git/info/exclude'), lf + '/.nightshift/REVIEW.md' + lf);
  fs.writeFileSync(model, 'Review supported imports only.');
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
  const act = (request, overrides) => executeWithFixtureController(f.root, { actor, revision: store.read().revision, taskId: f.taskId, ...request }, overrides);
  const current = () => { const state = store.read(); return reviewGate(f.root, state.tasks[0], state); };
  try {
    await act({ action: 'check', check: { name: 'Fixture verification', executable: process.execPath, args: ['--version'], paths: ['subject.txt'] } });
    const lead = await act({ action: 'dispatch', review: { ...f, kind: 'code' } }, { runAgent: mockAgent });
    await act({ action: 'review', receipt: path.relative(f.root, lead.receiptFile).split(path.sep).join('/') });
    assert.equal(current(), true);
    assert.equal(lead.receipt.snapshot.files.some(file => file.path === '.nightshift/REVIEW.md'), false);
    fs.writeFileSync(model, 'Review supported imports including hand-edited inputs.');
    assert.equal(current(), false);
    fs.writeFileSync(model, 'Review supported imports only.');
    assert.equal(current(), true);
  } finally { store.close(); }
});

for (const shared of [false, true]) {
  test(`governing spec dispatch includes all governed review model scopes with shared=${shared}`, async t => {
    const f = fixture(t);
    const spec = 'scope.md';
    const nextSpec = shared ? 'shared-spec' : f.taskId + '-governing-spec';
    fs.writeFileSync(path.join(f.root, spec), 'Agreed governing specification.');
    const actor = { host: 'codex', session: 'controller' };
    const override = 'Include restoration of hand-edited user records for this scope.';
    const codeTask = id => ({ id, title: id, agreement: { source: 'User', outcome: 'Support ' + id, spec, reviewModelOverride: id === f.taskId ? override : 'Consider previous releases of the auxiliary data.' } });
    const tasks = shared ? [{ id: nextSpec, title: 'Shared spec', kind: 'spec', agreement: { source: 'User', outcome: 'Review both tasks', spec } }, codeTask(f.taskId), codeTask('auxiliary')] : [codeTask(f.taskId)];
    const store = new RunStore(f.root, { create: true });
    store.create({ objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), mechanism: fixtureContinuation(), tasks });
    const act = (request, overrides) => executeWithFixtureController(f.root, { actor, revision: store.read().revision, taskId: nextSpec, ...request }, overrides);
    try {
      if (!shared) await act({ action: 'add-spec-review', taskId: f.taskId });
      let prompt;
      const { receipt } = await act({ action: 'dispatch', review: { ...f, kind: 'spec' } }, { runAgent: options => {
        prompt = options.prompt;
        return mockAgent(options, DIMENSIONS.spec);
      } });
      const scopes = new Map(receipt.reviewModel.current.scopes.map(scope => [scope.taskId, scope.override]));
      assert.equal(scopes.get(f.taskId), override);
      assert.equal(scopes.get(nextSpec), null);
      if (shared) assert.equal(scopes.get('auxiliary'), 'Consider previous releases of the auxiliary data.');
      for (const task of tasks.filter(item => item.kind !== 'spec')) {
        assert.ok(prompt.includes(JSON.stringify({ id: task.id, title: task.title, agreement: task.agreement })));
      }
      assert.deepEqual(receipt.coveredTaskIds, [nextSpec]);
    } finally { store.close(); }
  });
}

test('a model-excluded confirmed observation settles as advisory without repair or tracking', async t => {
  const f = fixture(t);
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
  const act = (request, overrides) => executeWithFixtureController(f.root, { actor, revision: store.read().revision, taskId: f.taskId, ...request }, overrides);
  const relative = result => path.relative(f.root, result.receiptFile).split(path.sep).join('/');
  try {
    const observation = { id: 'advisory', severity: 'minor', required: false, consequence: 'An owned record is unreadable after a manual edit.', evidence: 'Only hand editing creates the invalid state.', surfaces: [], basis: [] };
    const lead = await act({ action: 'dispatch', review: { ...f, kind: 'code' } }, { runAgent: options => mockAgent(options, DIMENSIONS.code, { findings: [observation], session: 'lead' }) });
    await act({ action: 'review', receipt: relative(lead) });
    const findings = store.read().tasks[0].findings;
    const findingId = findings[0].id;
    const verdict = { id: findingId, verdict: 'confirmed', evidence: 'The manually edited record is unreadable.', value: 'The model excludes the trigger.', repairProposal: 'Reject manually edited records with a dedicated diagnostic.' };
    const skeptic = await act({ action: 'dispatch', review: { ...f, kind: 'skeptic', findings } }, { runAgent: options => mockAgent(options, DIMENSIONS.code, { findings: [verdict], session: 'skeptic' }) });
    await act({ action: 'validate', receipt: relative(skeptic), findingId });
    const dispose = { action: 'dispose', findingId, reason: 'Advisory only', obligation: { classification: 'out-of-scope', basis: 'The review model excludes the trigger, and the agreed outcome does not require it.' } };
    await assert.rejects(act({ ...dispose, disposition: 'implement' }), { code: 'unauthorized-repair' });
    await assert.rejects(act({ ...dispose, disposition: 'defer', route: 'Backlog' }), { code: 'advisory-finding' });
    await act({ ...dispose, disposition: 'skip' });
    const settled = store.read();
    assert.equal(settled.tasks[0].findings[0].disposition, 'skip');
    assert.equal(settled.tasks[0].findings[0].route, null);
    assert.deepEqual(settled.followups, []);
  } finally { store.close(); }
});

test('approved override amendments change new assignments while preserving each finding model', async t => {
  const f = fixture(t);
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  const original = 'Exclude imported edits';
  const amended = 'Include imported edits';
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor),
    tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements, reviewModelOverride: original } }] });
  const act = (request, overrides) => executeWithFixtureController(f.root, { actor, revision: store.read().revision, taskId: f.taskId, ...request }, overrides);
  const block = kind => act({ action: 'block', blocker: { kind, reason: 'The scope needs resolution', recoveryAttempted: 'Presented the decision' } });
  const relative = result => path.relative(f.root, result.receiptFile).split(path.sep).join('/');
  const lead = async id => {
    const observation = { id, severity: 'minor', required: false, consequence: 'The imported record is unreadable.', evidence: 'Checked the import boundary.', surfaces: [], basis: [] };
    const result = await act({ action: 'dispatch', review: { ...f, kind: 'code' } }, { runAgent: options => mockAgent(options, DIMENSIONS.code, { findings: [observation], session: id }) });
    await act({ action: 'review', receipt: relative(result) });
    return result.receipt.reviewModel.current;
  };
  try {
    const originalModel = await lead('first-lead');
    assert.equal(originalModel.scopes[0].override, original);
    await block('user-decision');
    await act({ action: 'unblock', evidence: 'User approved the new boundary', updatedReviewModelOverride: amended });
    const amendedModel = await lead('second-lead');
    assert.equal(amendedModel.scopes[0].override, amended);
    assert.notEqual(amendedModel.scopes[0].sha256, originalModel.scopes[0].sha256);

    const findings = store.read().tasks[0].findings;
    const { receipt } = await act({ action: 'dispatch', review: { ...f, kind: 'skeptic', findings } }, { runAgent: options => mockAgent(options, DIMENSIONS.code, {
      findings: findings.map(({ id }) => ({ id, verdict: 'confirmed', evidence: 'Verified claim', value: 'Relevant', repairProposal: 'Handle the import' })), session: 'amendment-skeptic',
    }) });
    assert.deepEqual(receipt.reviewModel.current, amendedModel);
    assert.deepEqual(receipt.reviewModel.originals.map(({ model }) => model), [originalModel, amendedModel]);

    await block('capability');
    await assert.rejects(act({ action: 'unblock', evidence: 'Tool is available', updatedReviewModelOverride: null }), { code: 'invalid-request' });
    await act({ action: 'unblock', evidence: 'Tool is available' });
    assert.equal(store.read().tasks[0].agreement.reviewModelOverride, amended);
    await block('user-decision');
    await assert.rejects(act({ action: 'unblock', evidence: 'User attempted an update', updatedReviewModelOverride: ' ' }), { code: 'invalid-request' });
    await act({ action: 'unblock', evidence: 'User withdrew the override', updatedReviewModelOverride: null });
    const cleared = await lead('third-lead');
    assert.equal(cleared.scopes[0].override, null);
    assert.equal(Object.hasOwn(store.read().tasks[0].agreement, 'reviewModelOverride'), false);
  } finally { store.close(); }
});

test('invalid skeptic assignments reject before workers or model attempts are created', async t => {
  const f = fixture(t);
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
  let calls = 0;
  try {
    for (const [findings, code] of [['not-an-array', 'invalid-skeptic-assignment'], [[{ id: 'same' }, { id: 'same' }], 'invalid-skeptic-assignment'], [[{ id: '' }], 'invalid-request']]) {
      await assert.rejects(executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: f.taskId, review: { ...f, kind: 'skeptic', findings } }, { runAgent: () => { calls++; throw new Error('Unexpected model call'); } }), { code });
    }
    assert.equal(calls, 0);
    assert.equal(store.read().workers.length, 0);
    assert.equal(fs.existsSync(path.join(f.root, '.nightshift/runs/reviews')), false);
  } finally { store.close(); }
});

test('a skeptic assignment holding finding ids instead of saved records is refused with a message naming that cause', async t => {
  // Arrange
  const f = fixture(t);
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
  let calls = 0;
  try {
    // Act
    const refusal = executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: f.taskId, review: { ...f, kind: 'skeptic', findings: ['lead:boundary'] } }, { runAgent: () => { calls++; throw new Error('Unexpected model call'); } });

    // Assert
    await assert.rejects(refusal, { code: 'invalid-request', message: /holds finding ids; a skeptic assignment needs the saved finding records/ });
    assert.equal(calls, 0);
  } finally { store.close(); }
});

test('dispatch refuses an abbreviated, symbolic or uppercase base and names the accepted form', async t => {
  const f = fixture(t);
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
  let calls = 0;
  try {
    assert.doesNotThrow(() => validateBase(f.root, f.baseSha));
    for (const baseSha of [f.baseSha.slice(0, 7), 'HEAD', f.baseSha.toUpperCase()]) {
      await assert.rejects(executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: f.taskId, review: { ...f, kind: 'code', baseSha } }, { runAgent: () => { calls++; throw new Error('Unexpected model call'); } }), { code: 'invalid-base', message: /full 40- or 64-digit lowercase hexadecimal object name, not an abbreviation or ref/ }, baseSha);
    }
    assert.equal(calls, 0);
    assert.equal(store.read().workers.length, 0);
  } finally { store.close(); }
});

for (const adoptionCase of ['historical-import', 'adopter-authored', 'already-imported']) {
  test(`review attribution survives adoption: ${adoptionCase}`, async t => {
    const f = fixture(t);
    const store = new RunStore(f.root, { create: true });
    const actor = { host: 'codex', session: 'controller' };
    const adopter = { host: 'claude', session: adoptionCase === 'historical-import' ? 'adopter' : 'fresh-session' };
    const created = store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Work', kind: 'docs', agreement: { source: 'User', outcome: f.requirements } }] });
    const act = (request, owner = store.read().controller) => executeWithFixtureController(f.root, { actor: owner, revision: store.read().revision, taskId: f.taskId, ...request });
    try {
      const lead = await executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: f.taskId, review: { ...f, kind: 'code' } }, { runAgent: options => mockAgent(options) });
      const receipt = path.relative(f.root, lead.receiptFile).split(path.sep).join('/');
      if (adoptionCase === 'already-imported') await act({ action: 'review', receipt });
      await act({ action: 'stop', kind: 'user-stop', reason: 'User switches host' });
      await act({ action: 'adopt', runId: created.id, previousController: actor, authority: 'User adopts preserved fixture work' }, adopter);
      // A Claude Code adopter records no continuation outcome before dependent work (store v4, commitment 11).
      await act({ action: 'resume', authority: 'User resumes adopted work' });
      if (adoptionCase === 'adopter-authored') {
        await assert.rejects(act({ action: 'review', receipt }), { code: 'wrong-result' });
      } else {
        if (adoptionCase === 'historical-import') await act({ action: 'review', receipt });
        const state = store.read();
        assert.equal(state.tasks[0].reviews.length, 1);
        assert.equal(reviewGate(f.root, state.tasks[0], state), true);
        assert.equal(state.tasks[0].reviews[0].session, 'fresh-session');
      }
      await assert.rejects(executeWithFixtureController(f.root, { action: 'dispatch', actor: adopter, revision: store.read().revision, taskId: f.taskId, review: { ...f, kind: 'code' } }, { runAgent: options => mockAgent(options, DIMENSIONS.code, { session: actor.session }) }), { code: 'nonindependent-worker' });
    } finally { store.close(); }
  });
}

test('receipt maintenance can import produced evidence without acquiring a new engineering claim', async t => {
  const f = fixture(t);
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
  const relative = result => path.relative(f.root, result.receiptFile).split(path.sep).join('/');
  const invoke = (request, overrides) => executeWithFixtureController(f.root, { actor, revision: store.read().revision, taskId: f.taskId, ...request }, overrides);
  const unavailable = { nativeOwner: () => { throw new Error('Maintenance must not require native controller inspection'); } };
  try {
    const finding = { id: 'fixture-finding', severity: 'minor', required: false, consequence: 'Alleged fixture issue', evidence: 'Concrete fixture claim', surfaces: [], basis: [] };
    const lead = await invoke({ action: 'dispatch', review: { ...f, kind: 'code' } }, { runAgent: options => mockAgent(options, DIMENSIONS.code, { findings: [finding], session: 'lead' }) });
    const claim = store.read().controllerClaim;
    await invoke({ action: 'review', receipt: relative(lead) }, unavailable);
    const assigned = store.read().tasks[0].findings;
    const skeptic = await invoke({ action: 'dispatch', review: { ...f, kind: 'skeptic', findings: assigned } }, { runAgent: options => mockAgent(options, DIMENSIONS.code, { session: 'skeptic', findings: assigned.map(item => ({ id: item.id, verdict: 'refuted', evidence: 'Deciding fixture evidence', value: 'No repair needed', repairProposal: '' })) }) });
    await invoke({ action: 'validate', receipt: relative(skeptic), findingId: assigned[0].id }, unavailable);
    assert.equal(store.read().tasks[0].findings[0].validation.verdict, 'refuted');
    assert.deepEqual(store.read().controllerClaim, claim);
    await assert.rejects(invoke({ action: 'start-task' }, unavailable), { code: 'controller-claim-required' });
    await assert.rejects(invoke({ action: 'review', receipt: relative(lead), actor: { host: 'codex', session: 'intruder' } }, unavailable), { code: 'stale-owner' });
  } finally { store.close(); }
});

for (const hasFinding of [false, true]) {
  test(`receipt replay preserves imported evidence and progress with findings=${hasFinding}`, async t => {
    const f = fixture(t);
    const store = new RunStore(f.root, { create: true });
    const actor = { host: 'codex', session: 'controller' };
    store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
    const act = request => executeWithFixtureController(f.root, { actor, revision: store.read().revision, taskId: f.taskId, ...request });
    const receiptPath = result => path.relative(f.root, result.receiptFile).split(path.sep).join('/');
    const dispatch = (kind, assigned, output) => executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: f.taskId, review: { ...f, kind, ...(assigned ? { findings: assigned } : {}) } }, { runAgent: options => mockAgent(options, DIMENSIONS.code, { findings: output, session: kind === 'skeptic' ? 'skeptic' : 'lead' }) });
    try {
      const claims = hasFinding ? [{ id: 'boundary', severity: 'minor', required: false, consequence: 'Alleged boundary issue', evidence: 'Concrete claim for validation', surfaces: [], basis: [] }] : [];
      const lead = await dispatch('code', null, claims);
      const review = { action: 'review', receipt: receiptPath(lead) };
      await act(review);
      const imported = store.read();
      const historyCount = store.history(imported.id).length;
      await act(review);
      await act(review);
      assert.deepEqual(store.read(), imported);
      assert.equal(store.history(imported.id).length, historyCount);
      if (hasFinding) {
        const findings = store.read().tasks[0].findings;
        const skeptic = await dispatch('skeptic', findings, findings.map(finding => ({ id: finding.id, verdict: 'refuted', evidence: 'Deciding fixture control refutes the claim', value: 'No repair required', repairProposal: '' })));
        await act({ action: 'validate', receipt: receiptPath(skeptic), findingId: findings[0].id });
        await act({ action: 'dispose', findingId: findings[0].id, disposition: 'refuted', reason: 'Deciding independent evidence' });
        const resolved = store.read();
        await act(review);
        assert.deepEqual(store.read(), resolved);
        assert.equal(store.read().tasks[0].findings.length, 1);
      }
      const saved = store.read();
      await assert.rejects(act({ ...review, revision: saved.revision - 1 }), { code: 'stale-owner' });
      const bytes = fs.readFileSync(lead.receiptFile);
      const tampered = JSON.parse(bytes);
      tampered.findings.push({ id: 'not-in-native-report' });
      fs.writeFileSync(lead.receiptFile, JSON.stringify(tampered));
      await assert.rejects(act(review), { code: 'changed-result' });
      fs.writeFileSync(lead.receiptFile, bytes);
      fs.writeFileSync(path.join(f.root, 'subject.txt'), 'New unreviewed source\r\n');
      await act(review);
      assert.deepEqual(store.read(), saved);
    } finally { store.close(); }
  });
}

for (const fallback of [false, true]) {
  test(`dispatched leads retain actual identity for matching peer registration with fallback=${fallback}`, async t => {
    const f = fixture(t);
    const store = new RunStore(f.root, { create: true });
    const actor = { host: 'codex', session: 'controller' };
    store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
    try {
      const candidates = fallback ? [{ host: 'codex', model: 'gpt-6-astra', effort: 'medium' }, ...f.candidates] : f.candidates;
      const result = await executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: f.taskId, review: { ...f, kind: 'code', candidates, substitutionReason: 'First permitted host unavailable in fixture' } }, { runAgent: options => {
        if (fallback && options.host === 'codex') throw new Error('Fixture host unavailable before process launch');
        return mockAgent(options);
      } });
      const lead = store.read().workers.find(worker => worker.id === result.receipt.requestId);
      assert.equal(lead.host, 'claude');
      assert.equal(lead.model, 'claude-fable-5-1');
      assert.equal(lead.effort, 'high');
      await executeWithFixtureController(f.root, { action: 'worker', actor, revision: store.read().revision, worker: { id: 'peer', session: 'peer-session', role: 'peer', assignment: 'Investigate a bounded part of the assessment', lead: lead.id, host: lead.host, model: lead.model, effort: lead.effort, writes: [] } });
      assert.equal(store.read().workers.at(-1).id, 'peer');
      await assert.rejects(executeWithFixtureController(f.root, { action: 'worker', actor, revision: store.read().revision, worker: { id: 'wrong-peer', session: 'wrong-session', role: 'peer', assignment: 'Different effort', lead: lead.id, model: lead.model, effort: 'low', writes: [] } }), { code: 'peer-mismatch' });
    } finally { store.close(); }
  });
}

test('review receives cumulative tracked and new content; imported result preserves native evidence and its original inventory', async t => {
  const f = fixture(t);
  const { receiptFile, receipt } = await dispatchReview(f.root, f, { runAgent: mockAgent });
  assert.equal(receipt.strength, 'strong');
  const relative = path.relative(f.root, receiptFile).split(path.sep).join('/');
  const state = { id: f.runId, controller: { session: 'controller' } };
  assert.equal(readReceipt(f.root, relative, state, f.taskId).session, 'fresh-session');
  fs.writeFileSync(path.join(f.root, 'late-sibling.txt'), 'unreviewed\r\n');
  assert.doesNotThrow(() => readReceipt(f.root, relative, state, f.taskId));
  assert.equal(fresh(f.root, receipt.snapshot), false);
});

test('the review copy sits one short segment below the run directory while its evidence stays with the dispatch', async t => {
  const f = fixture(t);
  const canonical = fs.realpathSync.native(f.root);
  let workspace;
  const { receiptFile } = await dispatchReview(f.root, f, { runAgent: options => { workspace = path.relative(canonical, options.cwd).split(path.sep).join('/'); return mockAgent(options); } });
  // 27 characters below the project root, against 71 when the copy lived under the dispatch directory.
  assert.match(workspace, /^\.nightshift\/runs\/c\/[0-9a-f]{8}$/);
  const dispatch = path.dirname(receiptFile);
  assert.equal(path.relative(path.join(canonical, '.nightshift/runs/reviews'), dispatch).includes(path.sep), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dispatch, 'request.json'), 'utf8')).workspace, workspace);
  assert.equal(fs.existsSync(path.join(canonical, workspace, 'project')), false);
  // The diff and manifest the reviewer read stay with the receipt, so clearing the copies loses no evidence.
  for (const file of ['diff.patch', 'manifest.json']) assert.deepEqual(fs.readFileSync(path.join(dispatch, 'context', file)), fs.readFileSync(path.join(canonical, workspace, 'context', file)));
  fs.rmSync(path.join(canonical, '.nightshift/runs/c'), { recursive: true });
  assert.match(fs.readFileSync(path.join(dispatch, 'context/diff.patch'), 'utf8'), /new sibling/);
});

test('a receipt cannot change the findings in the native report', async t => {
  const f = fixture(t);
  const { receiptFile, receipt } = await dispatchReview(f.root, f, { runAgent: mockAgent });
  receipt.findings.push({ id: 'fabricated' });
  fs.writeFileSync(receiptFile, JSON.stringify(receipt));
  assert.throws(() => readReceipt(f.root, path.relative(f.root, receiptFile).split(path.sep).join('/'), { id: f.runId, controller: { session: 'controller' } }, f.taskId), { code: 'changed-result' });
});

test('Codex rerouting prevents receipt issuance even after a completed native turn', async t => {
  const f = fixture(t);
  f.candidates = [{ host: 'codex', model: 'gpt-6-astra', effort: 'high' }];
  await assert.rejects(dispatchReview(f.root, f, { runAgent: options => runAgent({ ...options, executable: process.execPath, commandPrefix: [path.join(__dirname, 'fixtures/runtime-host.cjs')], directProcess: false, timeoutMs: 10000, env: { ...process.env, NIGHTSHIFT_TEST_HOST_MODE: 'reroute-back', NIGHTSHIFT_TEST_HOST_REPORT: JSON.stringify(assessment(options)) } }) }), { code: 'unusable-review' });
});

for (const scoped of [true, false]) {
  test(`Codex receipt import independently rejects model rerouting in its own thread: ${scoped}`, async t => {
    const f = fixture(t);
    f.candidates = [{ host: 'codex', model: 'gpt-6-astra', effort: 'high' }];
    const { receiptFile, receipt } = await dispatchReview(f.root, f, { runAgent: mockAgent });
    const eventFile = path.join(f.root, receipt.eventFile);
    const events = fs.readFileSync(eventFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const session = scoped ? receipt.session : 'unrelated-session';
    const route = (fromModel, toModel) => ({ method: 'model/rerouted', params: { threadId: session, turnId: 'fixture-turn', fromModel, toModel, reason: 'highRiskCyberActivity' } });
    events.splice(1, 0, route('gpt-6-astra', 'other-model'), route('other-model', 'gpt-6-astra'));
    fs.writeFileSync(eventFile, events.map(event => JSON.stringify(event)).join('\n') + '\n');
    receipt.eventHash = hash(fs.readFileSync(eventFile));
    fs.writeFileSync(receiptFile, JSON.stringify(receipt));
    const read = () => readReceipt(f.root, path.relative(f.root, receiptFile).split(path.sep).join('/'), { id: f.runId, controller: { session: 'controller' } }, f.taskId);
    if (scoped) assert.throws(read, { code: 'unattributed-review' });
    else assert.equal(read().session, receipt.session);
  });
}

test('dispatch refuses a filter-equivalent rewrite during copying before launching a reviewer', async t => {
  const f = fixture(t);
  const lf = String.fromCharCode(10);
  const subject = path.join(f.root, 'subject.txt');
  const first = ['job: a', 'state: 1', ''].join(lf);
  const second = ['job: a', 'state: 2', ''].join(lf);
  fs.writeFileSync(path.join(f.root, '.gitattributes'), 'subject.txt filter=strip' + lf);
  fs.writeFileSync(path.join(f.root, 'strip.cjs'), [
    "const fs = require('node:fs');",
    "const text = fs.readFileSync(0, 'utf8');",
    'const lf = String.fromCharCode(10);',
    "process.stdout.write(text.split(lf).filter(line => !line.startsWith('state:')).join(lf));",
  ].join(lf) + lf);
  git(f.root, ['config', 'filter.strip.clean', `"${process.execPath.split(path.sep).join('/')}" strip.cjs`]);
  fs.writeFileSync(subject, first);
  const firstBlob = git(f.root, ['hash-object', 'subject.txt']);
  const copyFileSync = fs.copyFileSync;
  let rewrote = false;
  let launched = false;
  t.mock.method(fs, 'copyFileSync', (source, destination, flags) => {
    if (!rewrote && path.relative(subject, source) === '') {
      fs.writeFileSync(subject, second);
      rewrote = true;
    }
    return copyFileSync(source, destination, flags);
  });

  await assert.rejects(dispatchReview(f.root, f, { runAgent: options => {
    launched = true;
    return mockAgent(options);
  } }), { code: 'snapshot-drift', message: 'Private copy differs from the assignment for subject.txt' });

  assert.equal(rewrote, true);
  assert.equal(launched, false);
  assert.equal(fs.readFileSync(subject, 'utf8'), second);
  assert.equal(git(f.root, ['hash-object', 'subject.txt']), firstBlob);
});

for (const kind of ['code', 'spec']) {
  test(`review input writes and stale inputs are rejected without restoring another writer over their changes: ${kind}`, async t => {
    const f = fixture(t);
    fs.writeFileSync(path.join(f.root, 'spec.md'), '# Accepted behavior\r\n');
    await assert.rejects(dispatchReview(f.root, { ...f, kind, artifactPaths: ['spec.md'] }, { runAgent: options => {
      const result = mockAgent(options, DIMENSIONS[kind]);
      fs.writeFileSync(path.join(options.cwd, 'project/subject.txt'), 'reviewer wrote input\r\n');
      return result;
    } }), { code: 'review-input-drift' });
    assert.equal(fs.readFileSync(path.join(f.root, 'subject.txt'), 'utf8'), 'after\r\n');
  });
}

// What a skeptic is assigned and answers in a dispatch without a run; the other kinds are assigned nothing.
const assignment = kind => (kind === 'skeptic' ? { findings: [{ id: 'claim', severity: 'important', required: true, consequence: 'The boundary fails', evidence: 'Concrete branch', surfaces: [], basis: [] }] } : {});
const verdicts = kind => (kind === 'skeptic' ? [{ id: 'claim', verdict: 'refuted', evidence: 'Deciding fixture control', value: 'None', repairProposal: '' }] : []);

for (const kind of ['spec', 'code', 'docs', 'skeptic']) {
  test(`a project edit outside the governing artifacts while a ${kind} assessment runs ${kind === 'skeptic' ? 'discards' : 'keeps'} its result`, async t => {
    const f = fixture(t);
    fs.writeFileSync(path.join(f.root, 'spec.md'), '# Accepted behavior\r\n');
    let attempts = 0;
    const fallback = { candidates: [...f.candidates, { host: 'codex', model: 'gpt-6-astra', effort: 'high' }], substitutionReason: 'Fixture fallback that input drift must not reach' };
    const dispatched = dispatchReview(f.root, { ...f, ...fallback, kind, ...assignment(kind), artifactPaths: ['spec.md'] }, { runAgent: options => {
      attempts++;
      const result = mockAgent(options, DIMENSIONS[kind === 'skeptic' ? 'code' : kind], { findings: verdicts(kind) });
      fs.writeFileSync(path.join(f.root, 'subject.txt'), 'Controller edit during assessment\r\n');
      return result;
    } });
    if (kind !== 'skeptic') {
      const { receiptFile } = await dispatched;
      assert.doesNotThrow(() => readReceipt(f.root, path.relative(f.root, receiptFile).split(path.sep).join('/'), { id: f.runId, controller: { session: 'controller' } }, f.taskId));
    } else {
      await assert.rejects(dispatched, { code: 'review-input-drift' });
    }
    assert.equal(attempts, 1);
  });
}

test('fallback remains strong, honors explicit model requirements, and records its reason', async t => {
  const f = fixture(t);
  f.candidates.unshift({ host: 'codex', model: 'gpt-6-astra', effort: 'high' });
  f.substitutionReason = 'Counterpart host unavailable; fresh qualified same-host review selected';
  const result = await dispatchReview(f.root, f, { runAgent: options => {
    if (options.host === 'codex') throw new Error('simulated unavailable host');
    return mockAgent(options);
  } });
  assert.equal(result.receipt.substitution, f.substitutionReason);
  assert.equal(result.receipt.attempts[0].status, 'failed');
  await assert.rejects(dispatchReview(f.root, { ...f, requiredModel: 'gpt-6-astra' }, { runAgent: mockAgent }), { code: 'model-requirement' });
  await assert.rejects(dispatchReview(f.root, { ...f, candidates: [{ host: 'codex', model: 'gpt-5.6-luna' }] }, { runAgent: mockAgent }), { code: 'review-strength' });
});

const ADMITTED_MODELS = [['claude', 'claude-opus-5-5'], ['codex', 'gpt-6-sol'], ['codex', 'gpt-6.1-sol'], ['claude', 'claude-opus-5-6']];
const REFUSED_MODELS = [
  ['codex', 'gpt-5.6-sol', 'below its family floor'], ['claude', 'claude-opus-4-7', 'below its family floor'], ['claude', 'claude-fable-5-0', 'below its family floor'],
  ['claude', 'claude-sonnet-5-5', 'an unlisted family'], ['codex', 'gpt-6-luna', 'an unlisted family'], ['codex', 'gpt-6-constructor', 'an unlisted family'],
  ['codex', 'gpt-6-sol-mini', 'a variant suffix'], ['claude', 'claude-opus-5-5-20261001', 'a dated suffix'], ['claude', 'claude-opus-4-20250514', 'a dated snapshot'],
  ['claude', 'claude-opus-5-5[1m]', 'a context suffix'], ['claude', 'claude-opus-05-5', 'a leading zero'], ['claude', 'gpt-6-sol', 'another host'], ['codex', 'claude-opus-5-5', 'another host'],
  ['gemini', 'gpt-6-sol', 'an unknown host'],
];

test('the strong floor of each listed family admits its later versions for both roles and nothing outside the plain form', () => {
  // Arrange
  const later = [['claude', 'claude-opus-6'], ['claude', 'claude-fable-5-1'], ['claude', 'claude-fable-6-0'], ['codex', 'gpt-6-astra'], ['codex', 'gpt-6.2-astra'], ['codex', 'gpt-7-sol']];

  // Act
  const admitted = role => [...ADMITTED_MODELS, ...later].filter(([host, model]) => isAdmittedModel(host, model, role));
  const refused = role => REFUSED_MODELS.filter(([host, model]) => isAdmittedModel(host, model, role));

  // Assert
  for (const role of ['lead', 'skeptic']) {
    assert.deepEqual(admitted(role), [...ADMITTED_MODELS, ...later], role);
    assert.deepEqual(refused(role), [], role);
  }
  assert.equal(isAdmittedModel('codex', undefined, 'lead'), false);
  assert.equal(isAdmittedModel('__proto__', 'gpt-6-sol', 'lead'), false);
  assert.equal(isAdmittedModel('codex', 'gpt-6-sol', 'peer'), false);
});

test('GLM on Vibe is admitted for both roles from 5.3 on, a bare major included', () => {
  // Arrange
  const admitted = ['glm-5-3', 'glm-5-4', 'glm-6', 'glm-6-0', 'glm-12-1'];
  const refused = ['glm-5-2', 'glm-5', 'glm-5-3-air', 'glm-05-3', 'GLM-5-3', 'glm', 'qwen-5-3', 'zai-glm-5-3', 'deepseek-4-1', 'mistral-large-4'];

  // Act and Assert
  for (const role of ['lead', 'skeptic']) {
    assert.deepEqual(admitted.filter(model => isAdmittedModel('vibe', model, role)), admitted, role);
    assert.deepEqual(refused.filter(model => isAdmittedModel('vibe', model, role)), [], role);
  }
  assert.equal(isAdmittedModel('claude', 'glm-5-3', 'lead'), false);
  assert.equal(isAdmittedModel('vibe', 'claude-opus-5-5', 'lead'), false);
  assert.deepEqual([roleFor('skeptic'), roleFor('code'), roleFor('spec'), roleFor('docs'), roleFor(undefined)], ['skeptic', 'lead', 'lead', 'lead', 'lead']);
});

for (const [host, model] of ADMITTED_MODELS) {
  test(`a strong ${model} reviewer is admitted at dispatch and at receipt import`, async t => {
    // Arrange
    const f = fixture(t);
    f.candidates = [{ host, model, effort: 'xhigh' }];

    // Act
    const { receiptFile, receipt } = await dispatchReview(f.root, f, { runAgent: mockAgent });
    const imported = readReceipt(f.root, path.relative(f.root, receiptFile).split(path.sep).join('/'), { id: f.runId, controller: { session: 'controller' } }, f.taskId);

    // Assert
    assert.equal(receipt.strength, 'strong');
    assert.equal(imported.model, model);
    assert.equal(imported.effort, 'xhigh');
  });
}

test('a model outside the strong floors is refused at dispatch for each reason', async t => {
  // Arrange
  const f = fixture(t);
  let calls = 0;

  // Act
  const outcomes = [];
  for (const [host, model, reason] of REFUSED_MODELS) {
    outcomes.push(await dispatchReview(f.root, { ...f, candidates: [{ host, model, effort: 'high' }] }, { runAgent: () => { calls++; throw new Error('Unexpected model call'); } }).then(() => `${reason}: admitted`, error => `${reason}: ${error.code}`));
  }

  // Assert
  assert.deepEqual(outcomes, REFUSED_MODELS.map(([, , reason]) => `${reason}: review-strength`));
  assert.equal(calls, 0);
});

test('receipt import applies the same strong floors to the model the host reported', async t => {
  // Arrange
  const f = fixture(t);
  f.candidates = [{ host: 'claude', model: 'claude-opus-5-5', effort: 'high' }];
  const { receiptFile, receipt } = await dispatchReview(f.root, f, { runAgent: mockAgent });
  const eventFile = path.join(f.root, receipt.eventFile);
  const events = fs.readFileSync(eventFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  for (const event of events) if (event.message) event.message.model = 'claude-opus-4-7';
  fs.writeFileSync(eventFile, events.map(event => JSON.stringify(event)).join('\n') + '\n');
  fs.writeFileSync(receiptFile, JSON.stringify({ ...receipt, model: 'claude-opus-4-7', eventHash: hash(fs.readFileSync(eventFile)) }));

  // Act
  const read = () => readReceipt(f.root, path.relative(f.root, receiptFile).split(path.sep).join('/'), { id: f.runId, controller: { session: 'controller' } }, f.taskId);

  // Assert
  assert.throws(read, { code: 'invalid-receipt' });
});

test('dispatch refuses reviewer effort at max or above before reserving a worker', async t => {
  // Arrange
  const f = fixture(t);
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
  let calls = 0;
  const dispatch = effort => executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: f.taskId, review: { ...f, kind: 'code', candidates: [{ host: 'claude', model: 'claude-opus-5-5', ...(effort === undefined ? {} : { effort }) }] } }, { runAgent: options => { calls++; return mockAgent(options); } });
  try {
    // Act
    const refused = [];
    for (const effort of ['max', 'ultra', 'minimal', null, 'XHIGH']) refused.push(await dispatch(effort).then(() => 'admitted', error => error.code));
    const workersAfterRefusals = store.read().workers.length;
    const omitted = await dispatch(undefined);

    // Assert
    assert.deepEqual(refused, Array(5).fill('effort-not-permitted'));
    assert.equal(workersAfterRefusals, 0);
    assert.equal(calls, 1);
    assert.equal(omitted.receipt.model, 'claude-opus-5-5');
  } finally { store.close(); }
});

test('a session recorded at a refused effort is replaced rather than resumed', async t => {
  // Arrange
  const f = fixture(t);
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
  const dispatch = review => executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: f.taskId, review: { ...f, kind: 'code', ...review } }, { runAgent: options => mockAgent(options) });
  try {
    const lead = await dispatch({ candidates: [{ host: 'claude', model: 'claude-fable-5-1', effort: 'high' }] });
    // A receipt from before the cap could record max; the dispatch path can no longer produce one.
    fs.writeFileSync(lead.receiptFile, JSON.stringify({ ...lead.receipt, effort: 'max' }));
    const workers = store.read().workers.length;

    // Act
    const resumed = await dispatch({ resume: lead.receipt.requestId, candidates: undefined }).then(() => null, error => error);
    const workersAfterRefusal = store.read().workers.length;
    const replacement = await dispatch({ replaces: lead.receipt.requestId, candidates: [{ host: 'claude', model: 'claude-opus-5-5', effort: 'xhigh' }] });

    // Assert
    assert.equal(resumed?.code, 'effort-not-permitted');
    assert.match(resumed.message, /review\.replaces/);
    assert.equal(workersAfterRefusal, workers);
    assert.equal(replacement.receipt.continues.kind, 'replacement');
    assert.equal(replacement.receipt.effort, 'xhigh');
  } finally { store.close(); }
});

for (const failure of ['returned-failed', 'unattributed', 'malformed', 'thrown-error']) {
  test(`fallback records each candidate once with known or unknown usage: ${failure}`, async t => {
    const f = fixture(t);
    const store = new RunStore(f.root, { create: true });
    const actor = { host: 'codex', session: 'controller' };
    store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
    let calls = 0;
    try {
      const result = await executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: 0, taskId: f.taskId, review: { ...f, candidates: [...f.candidates, { host: 'codex', model: 'gpt-6-astra', effort: 'high' }], substitutionReason: 'First permitted candidate failed' } }, { runAgent: options => {
        calls++;
        if (options.host === 'claude' && failure === 'thrown-error') throw new Error('Host failed without a usage result');
        const response = mockAgent(options, DIMENSIONS.code, { session: options.host + '-session' });
        response.tokens = options.host === 'claude' ? 7 : 11;
        if (options.host === 'claude') {
          if (failure === 'returned-failed') response.status = 'failed';
          else if (failure === 'unattributed') response.attributionVerified = false;
          else response.output = '{invalid';
        }
        return response;
      } });
      assert.equal(calls, 2);
      assert.equal(store.read().dispatches, 2);
      assert.equal(result.receipt.attempts.length, 2);
      assert.deepEqual(result.receipt.attempts.map(attempt => ({ host: attempt.host, status: attempt.status, tokens: attempt.tokens })), [
        { host: 'claude', status: 'failed', tokens: failure === 'thrown-error' ? null : 7 },
        { host: 'codex', status: 'complete', tokens: 11 },
      ]);
      assert.ok(result.receipt.attempts[0].error);
      const relative = path.relative(f.root, result.receiptFile).split(path.sep).join('/');
      await executeWithFixtureController(f.root, { action: 'review', actor, revision: store.read().revision, taskId: f.taskId, receipt: relative });
      assert.equal(store.read().tasks[0].reviews[0].host, 'codex');
    } finally { store.close(); }
  });
}

for (const mode of ['exhausted', 'aborting', 'failure-record-unwritable']) {
  test('eligibility metadata survives a terminal dispatch failure: ' + mode, async t => {
    // Arrange
    const f = fixture(t);
    const ineligible = [{ host: 'vibe', model: 'glm-5-3', code: 'vibe-version-unsupported', reason: 'Fixture Vibe version is below the supported floor' }];
    const terminalCode = mode === 'aborting' ? 'review-input-drift' : 'unusable-review';
    let requestId;
    let calls = 0;
    const dependencies = {
      runAgent: () => {
        calls++;
        throw Object.assign(new RunError(terminalCode, 'Fixture host unavailable'), { tokens: 7 });
      },
      ...(mode === 'failure-record-unwritable' ? { writeJson: () => { throw new Error('Fixture failure record is unwritable'); } } : {}),
    };

    // Act
    await assert.rejects(dispatchReview(f.root, { ...f, candidates: [...f.candidates, { host: 'codex', model: 'gpt-6-sol', effort: 'high' }], substitutionReason: 'Fixture Vibe candidate was ineligible', ineligibleCandidates: ineligible, onPrepared: request => { requestId = request.id; } }, dependencies), { code: terminalCode });

    // Assert
    const directory = path.join(f.root, '.nightshift/runs/reviews', requestId);
    const failureFile = path.join(directory, 'failure.json');
    assert.equal(calls, mode === 'aborting' ? 1 : 2);
    if (mode === 'failure-record-unwritable') {
      assert.equal(fs.existsSync(failureFile), false);
    } else {
      const failure = JSON.parse(fs.readFileSync(failureFile, 'utf8'));
      assert.deepEqual(failure.ineligible, ineligible);
      assert.equal(failure.attempts.length, calls);
      assert.ok(failure.attempts.every(attempt => attempt.tokens === 7));
    }
    const prepared = JSON.parse(fs.readFileSync(path.join(directory, 'request.json'), 'utf8'));
    assert.deepEqual(prepared.ineligible, ineligible);
    assert.equal(fs.existsSync(path.join(directory, 'receipt.json')), false);
  });
}

test('exhausted returned failures retain one failure record per candidate', async t => {
  const f = fixture(t);
  let requestId;
  let calls = 0;
  await assert.rejects(dispatchReview(f.root, { ...f, candidates: [...f.candidates, { host: 'codex', model: 'gpt-6-astra', effort: 'high' }], substitutionReason: 'First permitted candidate failed', onPrepared: request => { requestId = request.id; } }, { runAgent: options => {
    calls++;
    return { ...mockAgent(options), status: 'failed', tokens: 7 };
  } }), { code: 'unusable-review' });
  const directory = path.join(f.root, '.nightshift/runs/reviews', requestId);
  const failure = JSON.parse(fs.readFileSync(path.join(directory, 'failure.json'), 'utf8'));
  assert.equal(calls, 2);
  assert.equal(failure.attempts.length, 2);
  assert.ok(failure.attempts.every(attempt => attempt.status === 'failed' && attempt.tokens === 7 && attempt.error));
  assert.equal(fs.existsSync(path.join(directory, 'receipt.json')), false);
});

test('an attempt ended as an output loop passes to the listed fallback and keeps its evidence and usage', async t => {
  const f = fixture(t);
  const loop = 'Reviewer streamed only whitespace for 120 s (1000 deltas) after its last text at 2026-09-24T00:00:00.000Z; the attempt was ended as an output loop';
  const hosts = [];
  const result = await dispatchReview(f.root, { ...f, candidates: [{ host: 'codex', model: 'gpt-6-astra', effort: 'high' }, ...f.candidates], substitutionReason: 'Preferred candidate ended in an output loop' }, { runAgent: options => {
    hosts.push(options.host);
    if (options.host === 'codex') throw Object.assign(new RunError('output-loop', loop), { tokens: 1387915 });
    return mockAgent(options);
  } });
  assert.deepEqual(hosts, ['codex', 'claude']);
  assert.deepEqual(result.receipt.attempts.map(attempt => ({ host: attempt.host, status: attempt.status, error: attempt.error, tokens: attempt.tokens })), [
    { host: 'codex', status: 'failed', error: loop, tokens: 1387915 },
    { host: 'claude', status: 'complete', error: undefined, tokens: 0 },
  ]);
});

test('a dispatch whose only attempt ended as an output loop records the attempt\'s usage in its failure record', async t => {
  // Arrange
  const f = fixture(t);
  let requestId;

  // Act
  const failure = await dispatchReview(f.root, { ...f, candidates: [{ host: 'codex', model: 'gpt-6-astra', effort: 'high' }], onPrepared: request => { requestId = request.id; } }, { runAgent: () => {
    throw Object.assign(new RunError('output-loop', 'Reviewer streamed only whitespace; the attempt was ended as an output loop'), { tokens: 30 });
  } }).then(() => null, error => error.code);
  const record = JSON.parse(fs.readFileSync(path.join(f.root, '.nightshift/runs/reviews', requestId, 'failure.json'), 'utf8'));

  // Assert
  assert.equal(failure, 'output-loop');
  assert.deepEqual(record.attempts.map(attempt => ({ status: attempt.status, tokens: attempt.tokens })), [{ status: 'failed', tokens: 30 }]);
});

const TOOL_FAILURE = 'Failed to create unified exec process: helper_unknown_error: setup refresh had errors';

// A reviewer whose own tools failed, reporting it with the given status.
function toolFailedAgent(options, status = 'incomplete') {
  const result = mockAgent(options);

  return { ...result, output: { ...result.output, status, toolFailure: TOOL_FAILURE } };
}

test('a reviewer reporting a tool failure passes the dispatch to the next candidate, whatever its status', async t => {
  for (const status of ['incomplete', 'complete']) {
    // Arrange
    const f = fixture(t);
    const hosts = [];

    // Act
    const result = await dispatchReview(f.root, { ...f, candidates: [{ host: 'codex', model: 'gpt-6-sol', effort: 'high' }, ...f.candidates], substitutionReason: 'Preferred reviewer could not use its tools' }, { runAgent: options => {
      hosts.push(options.host);
      return options.host === 'codex' ? toolFailedAgent(options, status) : mockAgent(options);
    } });

    // Assert
    assert.deepEqual(hosts, ['codex', 'claude'], status);
    assert.deepEqual(result.receipt.attempts.map(attempt => ({ host: attempt.host, status: attempt.status, error: attempt.error, hostFailure: attempt.hostFailure })), [
      { host: 'codex', status: 'failed', error: `The reviewer reported that its tools failed: ${TOOL_FAILURE}`, hostFailure: null },
      { host: 'claude', status: 'complete', error: undefined, hostFailure: undefined },
    ], status);
  }
});

test('a tool failure on the last candidate fails the dispatch with reviewer-tools-unavailable and no receipt', async t => {
  // Arrange
  const f = fixture(t);
  let requestId;

  // Act
  const failure = await dispatchReview(f.root, { ...f, onPrepared: request => { requestId = request.id; } }, { runAgent: options => toolFailedAgent(options) }).then(() => null, error => error);
  const directory = path.join(f.root, '.nightshift/runs/reviews', requestId);
  const record = JSON.parse(fs.readFileSync(path.join(directory, 'failure.json'), 'utf8'));

  // Assert
  assert.equal(failure?.code, 'reviewer-tools-unavailable');
  assert.match(failure.message, /setup refresh had errors/);
  assert.deepEqual({ code: record.code, sessionFailed: record.sessionFailed, attempts: record.attempts.length }, { code: 'reviewer-tools-unavailable', sessionFailed: undefined, attempts: 1 });
  assert.equal(fs.existsSync(path.join(directory, 'receipt.json')), false);
});

test('a reported tool failure is named before any content check of the report', () => {
  // Arrange
  const lead = { id: 'request', kind: 'code', dimensions: DIMENSIONS.code };
  const skeptic = { id: 'request', kind: 'skeptic', findings: [{ id: 'a' }], dimensions: DIMENSIONS.code };
  const base = { requestId: 'request', summary: 'Could not read the copy', coverage: [], findings: [], probes: [], toolFailure: TOOL_FAILURE };
  const cases = {
    partialCoverage: [{ ...base, status: 'complete' }, lead],
    blankSummary: [{ ...base, status: 'incomplete', summary: ' ' }, lead],
    blankSkepticEvidence: [{ ...base, status: 'complete', findings: [{ id: 'a', verdict: 'unverified', evidence: '', value: '', repairProposal: '' }] }, skeptic],
  };

  // Act and assert
  for (const [name, [report, request]] of Object.entries(cases)) assert.throws(() => validateReport(report, request), { code: 'reviewer-tools-unavailable', message: new RegExp(`tools failed: ${TOOL_FAILURE}`) }, name);
});

test('a resumed reviewer whose tool-failed report is also incomplete in content is resume-failed naming the failure', async t => {
  // Arrange
  const f = fixture(t);
  const continuation = { kind: 'resumed', requestId: '00000000-0000-4000-8000-000000000001', lineage: '00000000-0000-4000-8000-000000000001', session: 'earlier-session' };

  // Act
  const failure = await dispatchReview(f.root, { ...f, continuation }, { runAgent: options => {
    const result = mockAgent(options);
    return { ...result, output: { ...result.output, status: 'complete', coverage: [], toolFailure: TOOL_FAILURE } };
  } }).then(() => null, error => error);

  // Assert
  assert.equal(failure?.code, 'resume-failed');
  assert.match(failure.message, new RegExp(`^Resuming session earlier-session failed: The reviewer reported that its tools failed: ${TOOL_FAILURE}`));
});

test('a report without its toolFailure statement is refused', () => {
  // Arrange
  const request = { id: 'request', kind: 'code', dimensions: DIMENSIONS.code };
  const report = { requestId: 'request', status: 'incomplete', summary: 'Fixture', coverage: [], findings: [], probes: [] };

  // Act and assert
  for (const toolFailure of [undefined, null, 7]) assert.throws(() => validateReport({ ...report, toolFailure }, request), { code: 'invalid-result' }, String(toolFailure));
  assert.equal(validateReport({ ...report, toolFailure: '' }, request).status, 'incomplete');
});

test('a failed attempt names the failure its host reported, once, in its error and record', async t => {
  // Arrange
  const f = fixture(t);
  let requestId;
  const reported = 'unexpected status 401 Unauthorized: Incorrect API key provided';

  // Act
  const failure = await dispatchReview(f.root, { ...f, onPrepared: request => { requestId = request.id; } }, { runAgent: options => ({ ...mockAgent(options), status: 'failed', hostFailure: reported }) }).then(() => null, error => error);
  const record = JSON.parse(fs.readFileSync(path.join(f.root, '.nightshift/runs/reviews', requestId, 'failure.json'), 'utf8'));

  // Assert
  assert.equal(failure?.code, 'unusable-review');
  assert.equal(failure.message, `Host did not return an attributable completed assessment; the host reported: ${reported}`);
  assert.deepEqual({ error: record.attempts[0].error, hostFailure: record.attempts[0].hostFailure }, { error: failure.message, hostFailure: reported });
});

test('a host failure carried on a thrown runner error reaches the attempt error once, on a fresh dispatch and a resume', async t => {
  // Arrange
  const reported = 'fixture request rejected: thread not found';
  // A started runner whose request the host rejected, as runCodex throws it: the host's text rides on the error, not in its message.
  const rejected = method => options => {
    options.onProcess(999999);
    throw Object.assign(new Error(`Host request ${method} failed`), { descendantsReclaimed: true, hostFailure: reported });
  };
  const outcomes = {};

  // Act
  for (const [name, continuation, method] of [['fresh', undefined, 'thread/start'], ['resumed', { kind: 'resumed', requestId: '00000000-0000-4000-8000-000000000002', lineage: '00000000-0000-4000-8000-000000000002', session: 'earlier-session' }, 'thread/resume']]) {
    const f = fixture(t);
    let requestId;
    const failure = await dispatchReview(f.root, { ...f, candidates: [{ host: 'codex', model: 'gpt-6-sol', effort: 'high' }], continuation, onPrepared: request => { requestId = request.id; } }, { runAgent: rejected(method) }).then(() => null, error => error);
    const record = JSON.parse(fs.readFileSync(path.join(f.root, '.nightshift/runs/reviews', requestId, 'failure.json'), 'utf8'));
    outcomes[name] = { failure, record };
  }

  // Assert
  assert.equal(outcomes.fresh.failure.message, `Host request thread/start failed; the host reported: ${reported}`);
  assert.equal(outcomes.resumed.failure.code, 'resume-failed');
  assert.equal(outcomes.resumed.failure.message, `Resuming session earlier-session failed: Host request thread/resume failed; the host reported: ${reported}`);
  assert.deepEqual(outcomes.fresh.record.attempts.map(attempt => ({ error: attempt.error, hostFailure: attempt.hostFailure })), [{ error: outcomes.fresh.failure.message, hostFailure: reported }]);
  assert.deepEqual(outcomes.resumed.record.attempts.map(attempt => ({ error: attempt.error, hostFailure: attempt.hostFailure })), [{ error: `Host request thread/resume failed; the host reported: ${reported}`, hostFailure: reported }]);
  for (const { failure } of Object.values(outcomes)) assert.equal(failure.message.split('the host reported:').length, 2);
});

test('a failed failure.json write keeps the dispatch\'s own error and names the write failure', async t => {
  // Arrange
  const f = fixture(t);

  // Act
  const failure = await dispatchReview(f.root, f, { runAgent: options => ({ ...mockAgent(options), status: 'failed' }), writeJson: () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); } }).then(() => null, error => error);

  // Assert
  assert.equal(failure?.code, 'unusable-review');
  assert.match(failure.message, /^Host did not return an attributable completed assessment; recording failure\.json failed: ENOSPC/);
});

test('receipt import refuses a native report that names a tool failure', async t => {
  // Arrange
  const f = fixture(t);
  const { receiptFile, receipt } = await dispatchReview(f.root, f, { runAgent: mockAgent });
  const eventFile = path.join(f.root, receipt.eventFile);
  const events = fs.readFileSync(eventFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const result = events.findLast(event => event.type === 'result');
  result.structured_output = { ...result.structured_output, toolFailure: TOOL_FAILURE };
  fs.writeFileSync(eventFile, events.map(event => JSON.stringify(event)).join('\n') + '\n');
  fs.writeFileSync(receiptFile, JSON.stringify({ ...receipt, eventHash: hash(fs.readFileSync(eventFile)) }));

  // Act and assert
  assert.throws(() => readReceipt(f.root, path.relative(f.root, receiptFile).split(path.sep).join('/'), { id: f.runId, controller: { session: 'controller' } }, f.taskId), { code: 'changed-result', message: /names a tool failure/ });
});

test('skeptic reports must address every finding; missing evidence stays unverified', () => {
  const request = { id: 'request', kind: 'skeptic', findings: [{ id: 'a' }, { id: 'b' }] };
  const report = { requestId: 'request', status: 'complete', summary: 'Evidence unavailable for one claim', toolFailure: '', coverage: [], findings: [{ id: 'a', verdict: 'refuted', evidence: 'Concrete counterexample', value: 'Skip false claim' }] };
  assert.throws(() => validateReport(report, request), { code: 'missing-validation' });
  report.findings.push({ id: 'b', verdict: 'unverified', evidence: 'Missing executable dependency', value: 'Need evidence before disposition' });
  assert.equal(validateReport(report, request).findings[1].verdict, 'unverified');
});

test('dispatch is durable before the agent starts, and its phases add no history between its start and its finish', async t => {
  const f = fixture(t);
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User handover', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Review fixture', agreement: { source: 'User', outcome: f.requirements } }] });
  let release;
  let started;
  const startedPromise = new Promise(resolve => { started = resolve; });
  const paused = new Promise(resolve => { release = resolve; });
  try {
    const dispatch = executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: 0, taskId: f.taskId, review: f }, { runAgent: async options => {
      started();
      await paused;
      return mockAgent(options);
    } });
    await startedPromise;
    const inFlight = store.read();
    assert.equal(inFlight.workers.length, 1);
    assert.equal(inFlight.workers[0].status, 'starting');
    assert.ok(inFlight.workers[0].snapshotDigest);
    assert.ok(fs.existsSync(path.join(f.root, inFlight.workers[0].artifactDirectory, 'request.json')));
    release();
    await dispatch;
    assert.equal(store.read().workers[0].status, 'complete');
    // Progress ticks between the phases write no revision, so the dispatch adds exactly its start and its finish to the history.
    const kinds = store.history(store.read().id).map(entry => entry.kind);
    assert.deepEqual(kinds.filter(kind => kind.startsWith('dispatch-')), ['dispatch-started', 'dispatch-finished']);
    assert.equal(store.read().workers[0].phase, 'finalizing');
  } finally { release?.(); store.close(); }
});

test('missing required dispatch text is rejected before workers or copies are created', async t => {
  const f = fixture(t);
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
  try {
    for (const field of ['requirements', 'rules']) await assert.rejects(executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: 0, taskId: f.taskId, review: { ...f, [field]: undefined } }, { runAgent: mockAgent }), { code: 'invalid-request' });
    assert.equal(store.read().workers.length, 0);
    assert.equal(store.read().revision, 0);
    assert.equal(fs.existsSync(path.join(f.root, '.nightshift/runs/reviews')), false);
  } finally { store.close(); }
});

test('a Codex-shaped native receipt imports through the actual controller boundary', async t => {
  const f = fixture(t);
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'claude', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
  try {
    const result = await executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: 0, taskId: f.taskId, review: { ...f, candidates: [{ host: 'codex', model: 'gpt-6-astra' }] } }, { runAgent: options => {
      assert.equal(options.protectedRoot, fs.realpathSync.native(f.root));
      return mockAgent(options);
    } });
    await executeWithFixtureController(f.root, { action: 'review', actor, revision: store.read().revision, taskId: f.taskId, receipt: path.relative(f.root, result.receiptFile).split(path.sep).join('/') });
    assert.equal(store.read().tasks[0].reviews[0].model, 'gpt-6-astra');
  } finally { store.close(); }
});

test('dispatch allowance counts attempts and prevents an otherwise valid fallback', async t => {
  const f = fixture(t);
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), limits: { maxDispatches: 1 }, tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
  let calls = 0;
  try {
    await assert.rejects(executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: 0, taskId: f.taskId, review: { ...f, candidates: [{ host: 'codex', model: 'gpt-6-astra' }, ...f.candidates], substitutionReason: 'First host unavailable' } }, { runAgent: () => { calls++; throw new Error('Host unavailable'); } }), { code: 'resource-limit' });
    assert.equal(calls, 1);
    assert.equal(store.read().dispatches, 1);
  } finally { store.close(); }
});

test('an attempt that an interrupted dispatch left uncharged still counts against the allowance after its worker is reconciled', async t => {
  const f = fixture(t);
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), limits: { maxDispatches: 1 }, tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
  let calls = 0;
  try {
    // The dispatch registered its worker and recorded its launched attempt as progress; its helper then ended before dispatch-finished.
    const registered = store.update(actor, 0, 'dispatch-started', state => { state.workers.push({ id: 'interrupted', role: 'reviewer', taskId: f.taskId, writes: [], status: 'starting', phase: 'reserved' }); });
    store.recordProgress(registered.id, 'interrupted', { attemptsLaunched: 1, phase: 'launching' });
    await executeWithFixtureController(f.root, { action: 'worker-finished', actor, revision: store.read().revision, workerId: 'interrupted', status: 'failed', evidence: 'The dispatch helper ended before it recorded a result' });
    assert.equal(store.read().dispatches, 0);
    await assert.rejects(executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: f.taskId, review: f }, { runAgent: () => { calls++; throw new Error('Unexpected model call'); } }), { code: 'resource-limit', message: 'The authorized model-dispatch allowance has been reached' });
    assert.equal(calls, 0);
  } finally { store.close(); }
});

test('two dispatches in flight cannot both pass the allowance', async t => {
  const f = fixture(t);
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), limits: { maxDispatches: 1 }, tasks: [f.taskId, 'second'].map(id => ({ id, title: 'Work ' + id, agreement: { source: 'User', outcome: f.requirements } })) });
  let release;
  const released = new Promise(resolve => { release = resolve; });
  let entered;
  const launched = new Promise(resolve => { entered = resolve; });
  const calls = [];
  // The first attempt stays in flight until the second dispatch has been answered; any later attempt finishes at once.
  const runAgent = async options => {
    calls.push(options.host);
    if (calls.length === 1) {
      entered();
      await released;
    }
    return mockAgent(options);
  };
  try {
    const first = executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: 0, taskId: f.taskId, review: f }, { runAgent });
    await launched;
    await assert.rejects(executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: 'second', review: f }, { runAgent }), { code: 'resource-limit', message: 'The authorized model-dispatch allowance has been reached' });
    assert.equal(calls.length, 1);
    release();
    await first;
    assert.equal(store.read().dispatches, 1);
  } finally {
    release();
    store.close();
  }
});

test('fallback prerequisites and the attempt timeout are refused before any worker is reserved', async t => {
  const f = fixture(t);
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
  const withFallback = [{ host: 'codex', model: 'gpt-6-astra', effort: 'high' }, ...f.candidates];
  let calls = 0;
  try {
    for (const [review, code] of [
      [{ candidates: withFallback }, 'invalid-request'],
      [{ candidates: withFallback, substitutionReason: '  ' }, 'invalid-request'],
      [{ timeoutMs: 0 }, 'invalid-request'],
      [{ timeoutMs: 1.5 }, 'invalid-request'],
      [{ timeoutMs: '600000' }, 'invalid-request'],
      [{ candidates: [null] }, 'invalid-model-selection'],
    ]) {
      await assert.rejects(executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: 0, taskId: f.taskId, review: { ...f, ...review } }, { runAgent: () => { calls++; throw new Error('Unexpected model call'); } }), { code });
    }
    assert.equal(calls, 0);
    assert.equal(store.read().workers.length, 0);
    assert.equal(store.read().revision, 0);
    assert.equal(fs.existsSync(path.join(f.root, '.nightshift/runs/reviews')), false);
  } finally { store.close(); }
});

function boundRun(t, f, operationDeadlineUtc) {
  const directory = fs.mkdtempSync(f.root + '-store-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const resources = { schema: 1, store: fs.realpathSync.native(directory), registration: 'a'.repeat(64), session: 'controller', identity: '1.0.0-' + 'b'.repeat(64) };
  const actor = { host: 'codex', session: 'controller' };
  const store = new RunStore(f.root, { create: true });
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), resources, resourceMode: 'bound', tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
  return { store, actor, context: { ...resources, mode: 'bound', bundle: 'fixture-bundle', operation: 'fixture-operation', operationDeadlineUtc } };
}

test('a dispatch whose attempts cannot fit the launcher operation bound is refused before reservation', async t => {
  const f = fixture(t);
  const { store, actor, context } = boundRun(t, f, new Date(Date.now() + 600000).toISOString());
  const candidates = [{ host: 'codex', model: 'gpt-6-astra', effort: 'high' }, ...f.candidates];
  const timeouts = [];
  const dispatch = timeoutMs => executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: f.taskId, review: { ...f, candidates, substitutionReason: 'First host unavailable', timeoutMs } }, { resourceContext: context, runAgent: options => {
    timeouts.push(options.timeoutMs);
    if (options.host === 'codex') throw new Error('Fixture host unavailable before process launch');
    return mockAgent(options);
  } });
  try {
    await assert.rejects(dispatch(300000), { code: 'operation-time-limit', message: /2 attempt\(s\) of up to 300000 ms each, needing 660000 ms including a 60000 ms exit margin/ });
    assert.equal(store.read().workers.length, 0);
    assert.equal(fs.existsSync(path.join(f.root, '.nightshift/runs/reviews')), false);
    assert.deepEqual(timeouts, []);
    const result = await dispatch(240000);
    assert.equal(result.receipt.attempts.length, 2);
    assert.deepEqual(timeouts, [240000, 240000]);
  } finally { store.close(); }
});

test('a closing dispatch on a run marked complete records the installed release that admitted it', async t => {
  // Arrange
  const f = fixture(t);
  const directory = fs.mkdtempSync(f.root + '-store-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const actor = { host: 'codex', session: 'controller' };
  const context = { schema: 1, store: fs.realpathSync.native(directory), registration: 'a'.repeat(64), session: actor.session, identity: '1.0.0-' + 'b'.repeat(64), mode: 'bound', bundle: 'fixture-bundle', operation: 'fixture-operation', operationDeadlineUtc: new Date(Date.now() + 3600000).toISOString() };
  const created = (root, request) => executeWithFixtureController(root, request, { resourceContext: context });
  await created(f.root, { action: 'handover', handoverId: randomUUID(), controller: actor, authority: 'Explicit fixture handover', objective: 'Reflect, then close', mechanism: { verified: true, kind: 'goal', evidence: 'Simulated fixture goal' }, tasks: [{ id: 'reflection', title: 'Reflection', kind: 'lore', agreement: { source: 'Fixture user', outcome: 'Reflect without instruction proposals' } }] });
  await completeReflection(f.root, actor, created);
  // An update after completion: the installed release keeps the run's store, registration and session but has another identity.
  const installed = { ...context, identity: '1.0.1-' + 'c'.repeat(64) };
  const admitted = { schema: 1, store: installed.store, registration: installed.registration, session: installed.session, identity: installed.identity };
  const store = new RunStore(f.root);

  try {
    assert.equal(store.read().status, 'complete');
    // Act
    const { receipt } = await executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: '#closing', review: { ...f, kind: 'docs' } }, { resourceContext: installed, runAgent: options => mockAgent(options, DIMENSIONS.docs) });

    // Assert
    const saved = store.read();
    assert.deepEqual(saved.workers.at(-1).resources, admitted);
    assert.deepEqual(receipt.resources, admitted);
    assert.equal(saved.resources.identity, context.identity);
  } finally { store.close(); }
});

test('each attempt ends before the launcher operation deadline and a spent bound stops the fallback', async t => {
  const f = fixture(t);
  const timeouts = [];
  const { receipt } = await dispatchReview(f.root, { ...f, timeoutMs: 900000, operationDeadlineUtc: new Date(Date.now() + 160000).toISOString() }, { runAgent: options => {
    timeouts.push(options.timeoutMs);
    return mockAgent(options);
  } });
  assert.equal(receipt.status, 'complete');
  assert.equal(timeouts.length, 1);
  assert.ok(timeouts[0] <= 100000 && timeouts[0] > 90000, String(timeouts[0]));
  let requestId;
  let calls = 0;
  await assert.rejects(dispatchReview(f.root, { ...f, candidates: [{ host: 'codex', model: 'gpt-6-astra', effort: 'high' }, ...f.candidates], substitutionReason: 'First candidate failed', operationDeadlineUtc: new Date(Date.now() + 30000).toISOString(), onPrepared: request => { requestId = request.id; } }, { runAgent: () => { calls++; throw new Error('Unexpected model call'); } }), { code: 'operation-time-limit' });
  assert.equal(calls, 0);
  const failure = JSON.parse(fs.readFileSync(path.join(f.root, '.nightshift/runs/reviews', requestId, 'failure.json'), 'utf8'));
  assert.equal(failure.attempts.length, 1);
});

test('spec assurance preserves declared deciding scope through unrelated implementation changes', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'spec.md'), '# Accepted behavior\n');
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: 'spec', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: f.requirements, spec: 'spec.md' } }, { id: 'code', title: 'Code', agreement: { source: 'User', outcome: f.requirements, spec: 'spec.md', specReviewTaskId: 'spec' } }] });
  const act = request => executeWithFixtureController(f.root, { actor, revision: store.read().revision, ...request });
  const dispatch = artifactPaths => executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: 'spec', review: { ...f, kind: 'spec', ...(artifactPaths ? { artifactPaths } : {}) } }, { runAgent: options => mockAgent(options, DIMENSIONS.spec) });
  try {
    const stale = await dispatch();
    fs.writeFileSync(path.join(f.root, 'spec.md'), '# Amended behavior\n');
    await act({ action: 'review', taskId: 'spec', receipt: path.relative(f.root, stale.receiptFile).split(path.sep).join('/') });
    assert.equal(reviewGate(f.root, store.read().tasks[0], store.read()), false);
    const current = await dispatch();
    fs.writeFileSync(path.join(f.root, 'subject.txt'), 'Independent context edit\n');
    await act({ action: 'review', taskId: 'spec', receipt: path.relative(f.root, current.receiptFile).split(path.sep).join('/') });
    await act({ action: 'advance', taskId: 'spec' });

    assert.equal(store.read().tasks[0].status, 'complete');
    assert.equal(store.read().tasks[0].documentationEvidence, undefined);
    fs.writeFileSync(path.join(f.root, 'subject.txt'), 'Later implementation edit\n');
    await act({ action: 'start-task', taskId: 'code' });
    assert.equal(store.read().tasks[1].status, 'active');
    assert.equal(reviewGate(f.root, store.read().tasks[0], store.read()), true);
    await assert.rejects(dispatch(['subject.txt']), { code: 'missing-governing-spec' });
    const declared = await dispatch(['spec.md', 'subject.txt']);
    await act({ action: 'review', taskId: 'spec', receipt: path.relative(f.root, declared.receiptFile).split(path.sep).join('/') });
    assert.equal(reviewGate(f.root, store.read().tasks[0], store.read()), true);
    fs.writeFileSync(path.join(f.root, 'subject.txt'), 'Changed explicitly selected deciding input');
    assert.equal(reviewGate(f.root, store.read().tasks[0], store.read()), false);
  } finally { store.close(); }
});

for (const interleaved of [true, false]) {
  test(`durable skeptic batches preserve disposition freshness: interleaved=${interleaved}`, async t => {
    const f = fixture(t);
    const store = new RunStore(f.root, { create: true });
    const actor = { host: 'codex', session: 'controller' };
    store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
    const act = request => executeWithFixtureController(f.root, { actor, revision: store.read().revision, taskId: f.taskId, ...request });
    const receiptPath = result => path.relative(f.root, result.receiptFile).split(path.sep).join('/');
    const dispatch = (kind, assigned, output, { review = {}, session } = {}) => executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: f.taskId, review: { ...f, kind, ...(assigned ? { findings: assigned } : {}), ...review } }, { runAgent: options => mockAgent(options, DIMENSIONS[kind === 'docs' ? 'docs' : 'code'], { findings: output, session: session ?? { skeptic: 'skeptic-session', docs: 'docs-session' }[kind] ?? 'lead-session' }) });
    try {
      const claims = ['first', 'second'].map(id => ({ id, severity: 'important', required: true, consequence: 'Fixture boundary needs correction', evidence: 'Concrete fixture branch', surfaces: [], basis: [] }));
      const lead = await dispatch('code', null, claims);
      await act({ action: 'review', receipt: receiptPath(lead) });
      const findings = store.read().tasks[0].findings;
      const skeptic = await dispatch('skeptic', findings, findings.map(finding => ({ id: finding.id, verdict: 'confirmed', evidence: 'Fixture counterexample checked', value: 'Required accepted behavior', repairProposal: 'Correct the fixture boundary where both branches meet' })));
      for (const finding of findings) await act({ action: 'validate', receipt: receiptPath(skeptic), findingId: finding.id });
      const dispose = finding => act({ action: 'dispose', findingId: finding.id, disposition: 'implement', reason: 'Required accepted behavior', obligation: { classification: 'required', basis: 'The accepted fixture outcome' } });
      await dispose(findings[0]);
      if (interleaved) {
        fs.writeFileSync(path.join(f.root, 'subject.txt'), 'Repair edit\n');
        await assert.rejects(dispose(findings[1]), { code: 'stale-validation' });
        return;
      }
      await dispose(findings[1]);
      fs.writeFileSync(path.join(f.root, 'subject.txt'), 'Repair edit\n');
      const repaired = await act({ action: 'repair', findingIds: findings.map(finding => finding.id) });
      assert.equal(repaired.next[0].review.next, 'resume');
      assert.deepEqual(repaired.next[0].review.resumeTargets.map(target => target.requestId), [lead.receipt.requestId]);
      await act({ action: 'check', check: { name: 'Fixture verification', executable: process.execPath, args: ['--version'], paths: ['subject.txt', 'new.txt'] } });
      // The reviewer that raised the findings verifies their repair in its own session; its clean result still needs a fresh lead.
      const resumed = await dispatch('code', null, [], { review: { resume: lead.receipt.requestId, candidates: undefined } });
      const closed = await act({ action: 'review', receipt: receiptPath(resumed) });
      assert.equal(store.read().tasks[0].findings.some(finding => finding.pendingClosure), false);
      assert.equal(closed.next[0].review.next, 'fresh-assessment');
      await assert.rejects(act({ action: 'advance' }), { code: 'review-required' });
      const assessed = await dispatch('code', null, [], { session: 'fresh-lead-session' });
      await act({ action: 'review', receipt: receiptPath(assessed) });
      await act({ action: 'advance' });
      const documented = await dispatch('docs', null, []);
      await act({ action: 'review', receipt: receiptPath(documented) });
      await act({ action: 'advance' });
      await act({ action: 'advance', evidence: 'No additional fixture documentation needed' });
      await act({ action: 'retrospective', evidence: 'Batch ordering considered' });
      await act({ action: 'triage', evidence: 'No pending fixture decisions' });
      await act({ action: 'complete' });
      assert.equal(store.read().status, 'complete');
    } finally { store.close(); }
  });
}

test('an assessment receives the latest passing current checks of every covered target with their reproductions', () => {
  // Arrange
  const run = (name, outcome, extra = {}) => ({ name, executable: 'node', args: ['--test'], exitCode: outcome === 'pass' ? 0 : 1, error: null, passed: outcome === 'pass', output: `${name} ${outcome}`, finishedAt: '2026-10-29T00:00:00.000Z', snapshot: { digest: `${name}-${outcome}`, files: [{ path: `${name}.js`, sha256: 'a'.repeat(64), blob: 'unused' }] }, ...extra });
  const task = { id: 'task', checks: [run('repro', 'fail'), run('repro', 'pass'), run('repro', 'pass'), run('regressed', 'pass'), run('regressed', 'fail'), run('pending', 'pass', { pending: true }), run('stale', 'pass'), run('drifted', 'pass', { exitCode: 0, passed: false }), run('drifted', 'pass'), run('retargeted', 'fail', { args: ['old.js'] }), run('retargeted', 'pass', { args: ['new.js'] }), run('mixed', 'fail'), run('mixed', 'fail', { args: ['other.js'], output: 'other fail' }), run('mixed', 'pass')] };
  const sibling = { id: 'sibling', checks: [run('sibling', 'pass'), run('mixed', 'pass')] };
  const judged = [];
  const judge = (_root, snapshots) => { judged.push(snapshots.map(item => item.digest)); return snapshots.map(item => item.digest !== 'stale-pass'); };
  const file = (name, sha) => ({ path: name, sha256: sha.repeat(64), blob: 'unused' });
  const fixed = { id: 'fixed', checks: [run('fixed', 'fail', { snapshot: { digest: 'before', files: [file('fixed.js', 'b'), file('helper.js', 'a'), file('gone.js', 'c')] } }), run('fixed', 'pass', { snapshot: { digest: 'after', files: [file('fixed.js', 'a'), file('helper.js', 'a'), file('new.js', 'd')] } })] };
  const always = (_root, snapshots) => snapshots.map(() => true);
  const attempts = { id: 'attempts', checks: [run('attempts', 'fail', { output: 'old failure' }), run('attempts', 'pass'), run('attempts', 'fail', { output: 'finding reason' }), run('attempts', 'fail', { output: 'pending', pending: true }), run('attempts', 'pass', { passed: false, output: 'inputs drifted' }), run('attempts', 'fail', { exitCode: null, error: 'spawn failed', output: 'unrelated' }), run('attempts', 'pass')] };
  const windows = process.platform === 'win32';
  const backslashed = windows ? ['c:', 'tools', 'node.exe'].join(String.fromCharCode(92)) : 'node';
  const spelt = (outcome, executable, name, sha) => run('spelling', outcome, { executable, snapshot: { digest: `spelling-${outcome}`, files: [file(name, sha)] } });
  const spelling = { id: 'spelling', checks: [spelt('fail', backslashed, windows ? 'Spelled.js' : 'spelled.js', 'b'), spelt('pass', windows ? 'C:/Tools/Node.exe' : 'node', 'spelled.js', 'a')] };
  const twin = { id: 'twin', checks: [spelt('fail', windows ? 'C:/Tools/Node.exe' : 'node', windows ? 'Spelled.js' : 'spelled.js', 'b'), spelt('pass', backslashed, 'spelled.js', 'a')] };
  const reproducing = (id, output) => ({ id, checks: [run('shared', 'fail', { output }), run('shared', 'pass')] });
  const passingOnly = (id, executable) => ({ id, checks: [spelt('pass', executable, 'spelled.js', 'a')] });

  // Act
  const attached = attachedChecks('unused-root', [task, sibling], { judge });
  const legacy = attachedChecks('unused-root', [{ id: 'legacy', checks: [{ name: 'legacy', passed: false, output: 'legacy fail', snapshot: { digest: 'legacy-fail', files: [] } }, { name: 'legacy', passed: true, output: 'legacy pass', snapshot: { digest: 'legacy-pass', files: [] } }] }], { judge: always });
  const none = attachedChecks('unused-root', [{ id: 'empty', checks: [run('failing', 'fail')] }], { judge: () => assert.fail('No candidate needs judging') });
  const [repaired] = attachedChecks('unused-root', [fixed], { changed: new Set(['fixed.js', windows ? 'NEW.js' : 'new.js', 'unrelated.js']), judge: always });
  const [attempted] = attachedChecks('unused-root', [attempts], { judge: always });
  const respelt = attachedChecks('unused-root', [spelling, twin], { judge: always });
  const divergent = attachedChecks('unused-root', [reproducing('dispatched', 'earlier fix'), reproducing('covered', 'this repair'), reproducing('alike', 'this repair')], { judge: always });
  const merged = attachedChecks('unused-root', [passingOnly('plain', backslashed), passingOnly('respelled', windows ? 'C:/Tools/Node.exe' : 'node'), reproducing('reproduced', 'shared fail')], { judge: always });

  // Assert
  assert.deepEqual(judged, [['repro-pass', 'stale-pass', 'drifted-pass', 'retargeted-pass', 'mixed-pass', 'sibling-pass', 'mixed-pass']]);
  assert.deepEqual(attached.map(check => [check.taskIds, check.name, check.reproduction?.outputTail ?? null]), [[['task'], 'repro', 'repro fail'], [['task'], 'drifted', null], [['task'], 'retargeted', null], [['task'], 'mixed', 'mixed fail'], [['sibling'], 'sibling', null], [['sibling'], 'mixed', null]]);
  assert.deepEqual(divergent.map(check => [check.taskIds, check.reproduction.outputTail]), [[['dispatched'], 'earlier fix'], [['covered'], 'this repair'], [['alike'], 'this repair']]);
  assert.deepEqual(merged.map(check => [check.taskIds, check.name, check.reproduction?.outputTail ?? null]), [[['plain', 'respelled'], 'spelling', null], [['reproduced'], 'shared', 'shared fail']]);
  assert.deepEqual(attached[0], { taskIds: ['task'], name: 'repro', command: ['node', '--test'], exitCode: 0, error: null, finishedAt: '2026-10-29T00:00:00.000Z', outputTail: 'repro pass', inputs: { count: 1, digest: 'repro-pass', changed: [] }, reproduction: { command: ['node', '--test'], exitCode: 1, error: null, finishedAt: '2026-10-29T00:00:00.000Z', outputTail: 'repro fail', inputs: { count: 1, digest: 'repro-fail', differing: [] }, laterFailures: [], omittedFailures: 0, passesSince: 1 } });
  assert.deepEqual([attached[3].reproduction.laterFailures, attached[3].reproduction.passesSince], [[], 0]);
  assert.deepEqual(repaired.inputs, { count: 3, digest: 'after', changed: [{ path: 'fixed.js', sha256: 'a'.repeat(64) }, { path: 'new.js', sha256: 'd'.repeat(64) }] });
  assert.deepEqual(repaired.reproduction.inputs, { count: 3, digest: 'before', differing: [{ path: 'fixed.js', failing: 'b'.repeat(64), passing: 'a'.repeat(64) }, { path: 'gone.js', failing: 'c'.repeat(64), passing: null }, { path: 'new.js', failing: null, passing: 'd'.repeat(64) }] });
  assert.deepEqual([attempted.reproduction.outputTail, attempted.reproduction.laterFailures, attempted.reproduction.passesSince], ['finding reason', [{ exitCode: null, error: 'spawn failed', finishedAt: '2026-10-29T00:00:00.000Z', outputTail: 'unrelated' }], 0]);
  assert.deepEqual(respelt.map(check => [check.taskIds, check.reproduction?.outputTail, check.reproduction?.inputs.differing]), ['spelling', 'twin'].map(id => [[id], 'spelling fail', [{ path: 'spelled.js', failing: 'b'.repeat(64), passing: 'a'.repeat(64) }]]));
  const interleaved = attachedChecks('unused-root', [{ id: 'interleaved', checks: [run('interleaved', 'fail', { output: 'earlier fix' }), run('interleaved', 'pass', { args: ['other.js'] }), run('interleaved', 'fail', { output: 'this fix' }), run('interleaved', 'pass')] }], { judge: always })[0].reproduction;
  assert.deepEqual([interleaved.outputTail, interleaved.laterFailures, interleaved.passesSince], ['this fix', [], 0]);
  const series = attachedChecks('unused-root', [{ id: 'series', checks: [...['1', '2', '3', '4', '5', '6'].map(attempt => run('series', 'fail', { output: `attempt ${attempt}` })), run('series', 'pass')] }], { judge: always })[0].reproduction;
  assert.deepEqual([series.outputTail, series.laterFailures.map(failure => failure.outputTail), series.omittedFailures], ['attempt 1', ['attempt 2', 'attempt 3', 'attempt 4'], 2]);
  assert.deepEqual(legacy.map(check => [check.command, check.outputTail, check.reproduction?.outputTail]), [[[undefined], 'legacy pass', 'legacy fail']]);
  assert.deepEqual(none, []);
  assert.equal(attachedChecks('unused-root', [{ id: 'long', checks: [run('long', 'pass', { output: 'x'.repeat(5000) + 'totals' })] }], { judge: always })[0].outputTail, 'x'.repeat(1994) + 'totals');
});

test('the severity rubric ranks recoverable harm minor and the skeptic weighs consequence and recovery', () => {
  // Arrange
  const base = { id: 'recovery-request', requirements: 'Fixture', dimensions: DIMENSIONS.code };

  // Act
  const lead = buildPrompt({ ...base, kind: 'code' });
  const skeptic = buildPrompt({ ...base, kind: 'skeptic', findings: [] });

  // Assert
  assert.match(lead, /A harm that the system corrects on its own or that the user recovers from without help ranks below the same harm left permanent: a defect whose only consequence is such a harm with a slight effect while it lasts[^.]*is minor however reachable its trigger is, and one that keeps agreed behavior from happening for a substantial time before it recovers ranks by that disruption, below permanent loss of stored state or data\. A defect that breaks a stated requirement is still at least important\./);
  assert.match(skeptic, /judge beside reachability how serious the consequence is and whether the system or the user recovers from it without help, and say in value when the finding's severity overstates or understates that consequence\./);
  assert.match(skeptic, /When the claimed consequence is that an agent misreads or ignores text meant for it to follow[^.]*judge the claim's factual part, that the text says what the finding quotes and admits the claimed reading, and instead of judging the consequence by plausibility describe in value a scenario for one run with a fresh agent/);
  for (const text of ['judge beside reachability', 'a scenario for one run with a fresh agent']) assert.ok(!lead.includes(text), text);
});

test('the review prompt defines severity for leads, states the probe copy layout and presents attached checks', () => {
  // Arrange
  const base = { id: 'prompt-request', requirements: 'Fixture', dimensions: DIMENSIONS.code };
  const check = { taskIds: ['task'], name: 'Fixture suite', command: ['node', '--test'], exitCode: 0, error: null, finishedAt: null, outputTail: 'pass 3', inputs: { count: 0, digest: 'empty', changed: [] }, reproduction: null };

  // Act
  const lead = buildPrompt({ ...base, kind: 'code', checks: [check] });
  const skeptic = buildPrompt({ ...base, kind: 'skeptic', findings: [] });

  // Assert
  assert.match(lead, /Severity rubric\. Critical: the defect loses or corrupts data or state/);
  assert.doesNotMatch(skeptic, /Severity rubric/);
  for (const prompt of [lead, skeptic]) assert.match(prompt, /project files at their project-relative paths, not under project\/, with no context\/ folder/);
  assert.match(lead, /Recorded checks: the controller ran each through the runtime[^\n]*\n[^]*"name": "Fixture suite"/);
  assert.match(lead, /every input a passing check declares is unchanged since it ran\. Each gives the number of its declared inputs and their digest, and names the inputs this change touches/);
  assert.match(lead, /the failures of the same name and command in the last series before the passing run that no successful run of that name interrupts, given as the first of them, with laterFailures listing the outcome of each of up to 3 further failures in that series and omittedFailures counting any after them/);
  assert.match(lead, /judge from the output tails which one reproduces it\. passesSince counts/);
  assert.match(lead, /The first failure names each input whose content differed from the passing run, with its failing and passing hashes and a null hash where that run did not declare the file or the file was missing/);
  assert.match(lead, /reruns after later edits make it nonzero, so it does not show by itself whether the series belongs to the fix under review/);
  assert.match(lead, /A passing check on matching inputs is execution evidence/);
  assert.match(skeptic, /No passing recorded check ran on inputs that are unchanged since/);
});

test('dispatch attaches the run\'s recorded checks while their inputs are unchanged', async t => {
  // Arrange
  const f = fixture(t);
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
  const act = request => executeWithFixtureController(f.root, { actor, revision: store.read().revision, taskId: f.taskId, ...request });
  const prompts = [];
  const dispatchCapturing = () => executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: f.taskId, review: { ...f, kind: 'code' } }, { runAgent: options => { prompts.push(options.prompt); return mockAgent(options); } });
  const verification = () => act({ action: 'check', check: { name: 'Fixture verification', executable: process.execPath, args: ['-e', "process.exit(require('fs').readFileSync('subject.txt', 'utf8').includes('broken') ? 3 : 0)"], paths: ['subject.txt'] } });
  try {
    fs.writeFileSync(path.join(f.root, 'subject.txt'), 'broken\r\n');
    await verification();
    fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired\r\n');
    await verification();

    // Act
    const attached = await dispatchCapturing();
    fs.writeFileSync(path.join(f.root, 'subject.txt'), 'edited after the check\r\n');
    const stale = await dispatchCapturing();

    // Assert
    const recorded = JSON.parse(fs.readFileSync(path.join(path.dirname(attached.receiptFile), 'request.json'), 'utf8')).checks;
    assert.deepEqual(recorded.map(check => [check.taskIds, check.name, check.exitCode, check.inputs.count, check.inputs.changed.map(input => input.path), check.reproduction?.exitCode, check.reproduction?.inputs.differing.map(input => input.path)]), [[[f.taskId], 'Fixture verification', 0, 1, ['subject.txt'], 3, ['subject.txt']]]);
    assert.match(prompts[0], /"name": "Fixture verification"/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(path.dirname(stale.receiptFile), 'request.json'), 'utf8')).checks, []);
    assert.match(prompts[1], /No passing recorded check ran on inputs that are unchanged since/);
  } finally { store.close(); }
});

test('dispatch names the touched inputs of a project in a subdirectory of its repository', async t => {
  // Arrange
  const outer = fixture(t);
  const root = path.join(outer.root, 'nested');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'subject.txt'), 'before\r\n');
  git(outer.root, ['add', 'nested/subject.txt']);
  git(outer.root, ['-c', 'user.name=Nightshift fixture', '-c', 'user.email=a.stenlund@gmail.com', 'commit', '--quiet', '-m', 'test(fixture): nest the project']);
  const baseSha = git(outer.root, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(root, 'subject.txt'), 'after\r\n');
  fs.writeFileSync(path.join(root, 'new.txt'), 'new sibling\r\n');
  const f = { ...outer, root, baseSha };
  const store = new RunStore(root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
  const act = request => executeWithFixtureController(root, { actor, revision: store.read().revision, taskId: f.taskId, ...request });
  try {
    await act({ action: 'check', check: { name: 'Nested verification', executable: process.execPath, args: ['-e', "require('fs').readFileSync('subject.txt')"], paths: ['subject.txt'] } });

    // Act
    const dispatched = await executeWithFixtureController(root, { action: 'dispatch', actor, revision: store.read().revision, taskId: f.taskId, review: { ...f, kind: 'code' } }, { runAgent: mockAgent });

    // Assert
    const recorded = JSON.parse(fs.readFileSync(path.join(path.dirname(dispatched.receiptFile), 'request.json'), 'utf8')).checks;
    assert.deepEqual(recorded.map(check => check.inputs.changed.map(input => input.path)), [['subject.txt']]);
    const patch = fs.readFileSync(path.join(path.dirname(dispatched.receiptFile), 'context', 'diff.patch'), 'utf8');
    assert.match(patch, /^diff --git a\/subject\.txt b\/subject\.txt$/m);
    assert.doesNotMatch(patch, /nested\//);
    assert.match(patch, /^\+\+\+ b\/new\.txt$/m);
    assert.match(REPAIR_RULE, /rerun the same command under the same name on the same task after the repair, and again before a review once its inputs change/);
  } finally { store.close(); }
});

for (const kind of ['spec', 'code', 'skeptic']) {
  test(`explicit ignored artifacts reach ${kind} assessment with complete surrounding context`, async t => {
    const f = fixture(t);
    fs.writeFileSync(path.join(f.root, '.gitignore'), 'private/\r\n.tmp/\r\n');
    fs.mkdirSync(path.join(f.root, 'private'));
    fs.mkdirSync(path.join(f.root, '.tmp'));
    fs.writeFileSync(path.join(f.root, 'private/proposal.md'), 'Complete selected proposal\r\n');
    fs.writeFileSync(path.join(f.root, '.tmp/rationale.md'), 'Selected deciding rationale\r\n');
    fs.writeFileSync(path.join(f.root, 'private/unrelated.txt'), 'Unrelated private input\r\n');
    const artifactPaths = ['private/proposal.md', '.tmp/rationale.md'];
    const result = await dispatchReview(f.root, { ...f, kind, artifactPaths, ...assignment(kind) }, { runAgent: options => {
      const copied = path.join(options.cwd, 'project');
      for (const file of [...artifactPaths, 'subject.txt', 'new.txt']) assert.deepEqual(fs.readFileSync(path.join(copied, file)), fs.readFileSync(path.join(f.root, file)));
      assert.equal(fs.existsSync(path.join(copied, 'private/unrelated.txt')), false);
      const manifest = JSON.parse(fs.readFileSync(path.join(options.cwd, 'context/manifest.json'), 'utf8'));
      for (const file of artifactPaths) assert.ok(manifest.files.some(item => item.path === file && item.sha256));
      return mockAgent(options, DIMENSIONS[kind === 'spec' ? 'spec' : 'code'], { findings: verdicts(kind) });
    } });
    assert.equal(fresh(f.root, result.receipt.contextSnapshot), true);
    const relative = path.relative(f.root, result.receiptFile).split(path.sep).join('/');
    assert.doesNotThrow(() => readReceipt(f.root, relative, { id: f.runId, controller: { session: 'controller' } }, f.taskId));
    fs.writeFileSync(path.join(f.root, 'private/unrelated.txt'), 'Unrelated private change\r\n');
    assert.equal(fresh(f.root, result.receipt.contextSnapshot), true);
    fs.writeFileSync(path.join(f.root, '.tmp/rationale.md'), 'Changed selected rationale\r\n');
    assert.equal(fresh(f.root, result.receipt.contextSnapshot), false);
    if (kind === 'skeptic') assert.throws(() => readReceipt(f.root, relative, { id: f.runId, controller: { session: 'controller' } }, f.taskId), { code: 'invalid-receipt' });
    else assert.doesNotThrow(() => readReceipt(f.root, relative, { id: f.runId, controller: { session: 'controller' } }, f.taskId));
  });
}

test('explicit artifact selection rejects contradictory or malformed paths before dispatch', async t => {
  const f = fixture(t);
  let calls = 0;
  for (const options of [
    { artifactPaths: ['subject.txt'], excludedPaths: ['subject.txt'] },
    { artifactPaths: 'subject.txt' },
    { artifactPaths: [null] },
    { excludedPaths: 'subject.txt' },
  ]) {
    await assert.rejects(dispatchReview(f.root, { ...f, ...options }, { runAgent: () => { calls++; throw new Error('Unexpected adapter call'); } }), { code: options.artifactPaths?.[0] === 'subject.txt' ? 'conflicting-review-paths' : 'invalid-review-paths' });
  }
  assert.equal(calls, 0);
  assert.equal(fs.existsSync(path.join(f.root, '.nightshift/runs/reviews')), false);
});

test('changing selected ignored material preserves historical assessment evidence', async t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, '.tmp'));
  fs.writeFileSync(path.join(f.root, '.tmp/proposal.md'), 'Original selected proposal\r\n');
  const result = await dispatchReview(f.root, { ...f, kind: 'spec', artifactPaths: ['.tmp/proposal.md'] }, { runAgent: options => {
    const result = mockAgent(options, DIMENSIONS.spec);
    fs.writeFileSync(path.join(f.root, '.tmp/proposal.md'), 'Changed selected proposal\r\n');
    return result;
  } });
  assert.equal(fresh(f.root, result.receipt.snapshot), false);
  assert.doesNotThrow(() => readReceipt(f.root, path.relative(f.root, result.receiptFile).split(path.sep).join('/'), { id: f.runId, controller: { session: 'controller' } }, f.taskId));
});

test('Windows aliases cannot bypass file exclusions or duplicate selected material', { skip: process.platform !== 'win32' }, async t => {
  for (const [selected, excluded] of [[['SUBJECT.TXT'], ['subject.txt']], [['subject.txt'], ['SUBJECT.TXT']]]) {
    const f = fixture(t);
    let calls = 0;
    await assert.rejects(dispatchReview(f.root, { ...f, artifactPaths: selected, excludedPaths: excluded }, { runAgent: () => { calls++; throw new Error('Unexpected adapter call'); } }), { code: 'conflicting-review-paths' });
    assert.equal(calls, 0);
  }
  const excludedFixture = fixture(t);
  await dispatchReview(excludedFixture.root, { ...excludedFixture, excludedPaths: ['SUBJECT.TXT'] }, { runAgent: options => {
    assert.equal(fs.existsSync(path.join(options.cwd, 'project/subject.txt')), false);
    const diff = fs.readFileSync(path.join(options.cwd, 'context/diff.patch'), 'utf8');
    assert.doesNotMatch(diff, /subject\.txt|\+after|\-before/);
    return mockAgent(options);
  } });
  for (const ignored of [false, true]) {
    const f = fixture(t);
    const selected = ignored ? '.tmp/proposal.md' : 'subject.txt';
    if (ignored) {
      fs.mkdirSync(path.join(f.root, '.tmp'));
      fs.writeFileSync(path.join(f.root, selected), 'One selected file\r\n');
    }
    const result = await dispatchReview(f.root, { ...f, artifactPaths: [selected, selected.toUpperCase()] }, { runAgent: options => {
      assert.deepEqual(fs.readFileSync(path.join(options.cwd, 'project', selected)), fs.readFileSync(path.join(f.root, selected)));
      return mockAgent(options);
    } });
    assert.equal(result.receipt.contextSnapshot.files.filter(file => file.path.toUpperCase() === selected.toUpperCase()).length, 1);
  }
});

for (const staged of [false, true]) {
  test(`absent exclusions require exact historical spelling with staged deletion=${staged}`, { skip: process.platform !== 'win32' }, async t => {
    const f = fixture(t);
    fs.unlinkSync(path.join(f.root, 'subject.txt'));
    if (staged) git(f.root, ['add', '--update', 'subject.txt']);
    let calls = 0;
    await assert.rejects(dispatchReview(f.root, { ...f, excludedPaths: ['SUBJECT.TXT'] }, { runAgent: () => { calls++; throw new Error('Unexpected adapter call'); } }), { code: 'unresolved-review-exclusion' });
    assert.equal(calls, 0);
    await dispatchReview(f.root, { ...f, excludedPaths: ['subject.txt'] }, { runAgent: options => {
      assert.equal(fs.existsSync(path.join(options.cwd, 'project/subject.txt')), false);
      assert.doesNotMatch(fs.readFileSync(path.join(options.cwd, 'context/diff.patch'), 'utf8'), /subject\.txt|\-before/);
      return mockAgent(options);
    } });
  });
}

test('directory exclusions are rejected before assessment', async t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, 'private'));
  let calls = 0;
  for (const [excluded, code] of [['private', 'invalid-review-paths'], ['private/', 'unsafe-path']]) {
    await assert.rejects(dispatchReview(f.root, { ...f, excludedPaths: [excluded] }, { runAgent: () => { calls++; throw new Error('Unexpected adapter call'); } }), { code });
  }
  assert.equal(calls, 0);
});

test('distinct Unicode filenames do not become aliases through text folding', async t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, 'private'));
  fs.writeFileSync(path.join(f.root, '.gitignore'), 'private/\r\n');
  const excluded = 'private/stra\u00dfe.md';
  const selected = 'private/STRASSE.md';
  fs.writeFileSync(path.join(f.root, excluded), 'Excluded distinct file\r\n');
  fs.writeFileSync(path.join(f.root, selected), 'Selected distinct file\r\n');
  await dispatchReview(f.root, { ...f, artifactPaths: [selected], excludedPaths: [excluded] }, { runAgent: options => {
    assert.equal(fs.existsSync(path.join(options.cwd, 'project', excluded)), false);
    assert.equal(fs.readFileSync(path.join(options.cwd, 'project', selected), 'utf8'), 'Selected distinct file\r\n');
    return mockAgent(options);
  } });
});

test('unavailable filesystem identity is not treated as a distinct safe file', t => {
  const f = fixture(t);
  t.mock.method(fs, 'lstatSync', () => ({ dev: 0n, ino: 0n, isDirectory: () => false }));
  try { assert.throws(() => fileIdentity(f.root, 'subject.txt'), { code: 'file-identity-unavailable' }); }
  finally { t.mock.restoreAll(); }
});

test('a receipt cannot shrink its snapshot after the reviewed files change', async t => {
  const f = fixture(t);
  const { receiptFile, receipt } = await dispatchReview(f.root, f, { runAgent: mockAgent });
  receipt.snapshot.files.pop();
  fs.writeFileSync(receiptFile, JSON.stringify(receipt) + '\n');
  const relative = path.relative(f.root, receiptFile).split(path.sep).join('/');
  assert.throws(() => readReceipt(f.root, relative, { id: f.runId, controller: { session: 'controller' } }, f.taskId), { code: 'changed-assignment' });
});

test('rejected initial bases cannot pin an unusable cumulative scope', async t => {
  const f = fixture(t);
  const store = new RunStore(f.root, { create: true });
  const actor = { host: 'codex', session: 'controller' };
  store.create({ mechanism: fixtureContinuation(), objective: f.requirements, authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Work', agreement: { source: 'User', outcome: f.requirements } }] });
  try {
    for (const baseSha of ['invalid', 'f'.repeat(40)]) {
      await assert.rejects(executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: f.taskId, review: { ...f, baseSha } }, { runAgent: mockAgent }));
      assert.equal(store.read().baseSha, undefined);
      assert.equal(store.read().workers.length, 0);
    }
    const result = await executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: f.taskId, review: f }, { runAgent: mockAgent });
    assert.equal(result.receipt.status, 'complete');
    assert.equal(store.read().baseSha, f.baseSha);
  } finally { store.close(); }
});

for (const changedId of ['current', 'earlier']) {
  test(`an in-flight report retains its original ${changedId} commitments`, async t => {
    const f = fixture(t);
    const store = new RunStore(f.root, { create: true });
    const actor = { host: 'codex', session: 'controller' };
    store.create({ mechanism: fixtureContinuation(), objective: 'Accepted fixture outcomes', authority: 'User', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: ['earlier', 'current'].map(id => ({ id, title: id, agreement: { source: 'User', outcome: 'Original ' + id } })) });
    store.update(actor, store.read().revision, 'fixture-prior-work', state => { state.tasks[0].status = 'complete'; });
    let start;
    let release;
    const started = new Promise(resolve => { start = resolve; });
    const paused = new Promise(resolve => { release = resolve; });
    try {
      const pending = executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: 'current', review: { ...f, kind: 'code' } }, { runAgent: async options => {
        assert.equal(options.prompt.includes('Newly required behavior'), false);
        start();
        await paused;
        return mockAgent(options);
      } });
      await started;
      await executeWithFixtureController(f.root, { action: 'block', actor, revision: store.read().revision, taskId: changedId, blocker: { kind: 'user-decision', reason: 'Consequential behavior needs clarification', recoveryAttempted: 'Inspected actual boundary' } });
      await executeWithFixtureController(f.root, { action: 'unblock', actor, revision: store.read().revision, taskId: changedId, evidence: 'User explicitly confirmed the revised outcome', updatedOutcome: 'Newly required behavior' });
      release();
      const result = await pending;
      await executeWithFixtureController(f.root, { action: 'review', actor, revision: store.read().revision, taskId: 'current', receipt: path.relative(f.root, result.receiptFile).split(path.sep).join('/') });
      assert.equal(store.read().tasks[1].reviews.length, 1);
      const gap = obligationBrief(store.read()).assessmentApplicability.find(item => item.taskId === changedId);
      assert.equal(gap.commitmentsChanged, true);
      assert.equal(gap.current, false);
    } finally { release?.(); store.close(); }
  });
}

for (const kind of ['docs', 'lore']) {
  test(`standalone ${kind} accepts direct assessment and preserves closing on a no-edit refresh`, async t => {
    const f = fixture(t);
    const actor = { host: 'codex', session: 'controller' };
    const store = new RunStore(f.root, { create: true });
    store.create({ mechanism: fixtureContinuation(), objective: 'Assess the standalone artifact', authority: 'User requested standalone maintenance', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks: [{ id: f.taskId, title: 'Standalone maintenance', kind, agreement: { source: 'User', outcome: 'Review the requested artifact and retain any instruction approval as pending' } }] });
    const act = request => executeWithFixtureController(f.root, { actor, revision: store.read().revision, taskId: f.taskId, ...request });
    const assess = async (lens = 'code') => {
      const result = await executeWithFixtureController(f.root, { action: 'dispatch', actor, revision: store.read().revision, taskId: f.taskId, review: { ...f, kind: lens } }, { runAgent: options => mockAgent(options, DIMENSIONS[lens]) });
      await act({ action: 'review', receipt: path.relative(f.root, result.receiptFile).split(path.sep).join('/') });
    };
    try {
      await act({ action: 'start-task' });
      await assess();
      await act({ action: 'advance' });
      assert.equal(store.read().tasks[0].stage, kind === 'lore' ? 'retrospective' : 'documentation');
      if (kind === 'docs') {
        // A direct code assessment does not replace the docs review a docs task needs to complete.
        await assert.rejects(act({ action: 'advance', evidence: 'Reviewed maintenance completed without applying instructions' }), { code: 'docs-review-required' });
        await assess('docs');
        await act({ action: 'advance' });
      }
      await act({ action: 'advance', evidence: 'Reviewed maintenance completed without applying instructions' });
      if (kind === 'docs') await act({ action: 'retrospective', evidence: 'No additional instruction proposal' });
      await act({ action: 'followup', item: { id: 'approval', context: 'The reviewed instruction proposal is awaiting the user', recommendation: 'Consider the unchanged reviewed proposal', decisionTerms: ['approve', 'adjust', 'revert'] } });
      await act({ action: 'triage', evidence: 'Original approval terms retained as pending' });
      const closing = store.read().closing;
      // After triage, a clean current assessment its gate accepts leaves the completed task complete rather than reopening it.
      await assess();
      assert.equal(store.read().tasks[0].resumeStage, undefined);
      assert.equal(store.read().tasks[0].status, 'complete');
      assert.deepEqual(store.read().closing, closing);
      assert.equal(store.read().followups[0].status, 'pending');
      await act({ action: 'complete' });
      assert.equal(store.read().status, 'complete');
    } finally { store.close(); }
  });
}


test('relevance prompts retain shared acknowledgements, check evidence, probe rules and host constraints', () => {
  const request = { id: 'relevance-request', kind: 'code', requirements: 'Assess original applicability', dimensions: DIMENSIONS.code, commitments: {},
    relevance: { requestId: 'original', taskIds: ['task'], changes: ['subject.txt'], originalInputsAvailable: true },
    acknowledgements: ['The fixture choice is settled by the user'], checks: [{ name: 'current-fixture-check' }],
    continues: { kind: 'replacement', requestId: 'original' }, continuationContext: null,
  };
  const prompt = buildPrompt(request, { workspace: 'fixture', host: 'vibe', rules: 'UNIQUE SYSTEM RULE', probeFiles: ['context/probes/1.json'] });
  for (const text of ['Recorded acknowledgements', 'current-fixture-check', 'timeoutMs is in milliseconds', 'not under project/', 'run_typescript', 'context/probes/1.json']) assert.ok(prompt.includes(text), text);
  assert.equal(prompt.includes('UNIQUE SYSTEM RULE'), false);
});

test('relevance findings receive severity and documentation routing without fresh-assessment coverage', () => {
  // Arrange
  const request = { id: 'relevance-guidance', kind: 'docs', requirements: 'Applicability only', dimensions: DIMENSIONS.docs, commitments: {},
    relevance: { requestId: 'original', taskIds: ['task'], changes: ['README.md'], originalInputsAvailable: true } };

  // Act
  const prompt = buildPrompt(request, { workspace: 'fixture', host: 'codex', rules: '' });

  // Assert
  for (const text of ['Severity rubric.', 'One underlying problem is one finding.', 'routes it to code assessment', 'Leave coverage, closures and positions empty']) assert.ok(prompt.includes(text), text);
});
