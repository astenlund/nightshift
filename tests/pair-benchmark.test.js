'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { DIMENSIONS } = require('../internal/runtime/lifecycle');
const { OLD_STORES, STORES } = require('../internal/runtime/store-files');
const { schemaFor } = require('../internal/runtime/review');
const replySchemas = require('../tools/pair-benchmark/reply-schemas');
const { pairSkepticReply } = require('../tools/pair-benchmark/review');
const { LF, git, hash, loadCase, prepare, readJson, writeJson } = require('../tools/pair-benchmark/case');
const { benchmark, exactEdits } = require('../tools/pair-benchmark/run');
const { claudeResult, codexResult, cacheEvidence, command, nativeHost, runCheck, stubHost } = require('../tools/pair-benchmark/host');
const { compareCase, grade } = require('../tools/pair-benchmark/cli');
const { parseFinal } = require('../tools/pair-benchmark/final');

const REPO = path.resolve(__dirname, '..');
const TMP = process.env.PAIR_BENCHMARK_TEST_ROOT ?? path.join(REPO, '.tmp');
const SOURCE = 'value.js';
const OLD = 'module.exports = 0;' + LF;
const REVIEWED = 'module.exports = 1;' + LF;
const REPAIRED = 'module.exports = 2;' + LF;
const LOCK = 'package-lock.json';
const LOCK_BYTES = JSON.stringify({ lockfileVersion: 3 }) + LF;
const check = { executable: process.execPath, args: ['--test', 'value.test.js'] };
const requirement = 'Export the agreed value and keep the case check passing.';
const put = (root, file, contents) => {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, contents);
};
const read = (root, file) => fs.readFileSync(path.join(root, file), 'utf8');
const rev = (root, expression) => String(git(root, ['rev-parse', expression])).trim();

// Writes a run store under `name` in `folder` that holds the run `runId` with the case's agreed outcome.
function writeRunStore(folder, name, runId, taskId) {
  const db = new DatabaseSync(path.join(folder, name));
  db.exec('CREATE TABLE runs (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL)');
  db.prepare('INSERT INTO runs (id, revision, state) VALUES (?, ?, ?)').run(runId, 0, JSON.stringify({ tasks: [{ id: taskId, agreement: { outcome: requirement } }] }));
  db.close();
}

// `stores.holding` names the store that holds the case's run, or is null when no store does, and every store in `stores.others` holds
// an unrelated run. The default is the v4 delivery store alone.
function fixture(t, stores = { holding: STORES.delivery, others: [] }) {
  fs.mkdirSync(TMP, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP, 'pair-benchmark-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'live');
  const output = path.join(dir, 'replay');
  fs.mkdirSync(root);
  git(root, ['init', '--quiet', '--template=']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['config', 'user.name', 'Fixture']);
  git(root, ['config', 'user.email', 'fixture@invalid']);
  git(root, ['config', 'core.hooksPath', '.git/disabled-hooks']);
  put(root, SOURCE, OLD);
  put(root, LOCK, LOCK_BYTES);
  put(root, 'value.test.js', "require('node:assert/strict').ok(Number.isInteger(require('./value')));" + LF);
  git(root, ['add', '--all']);
  git(root, ['commit', '--quiet', '-m', 'base']);
  const baseCommit = rev(root, 'HEAD');
  put(root, SOURCE, REVIEWED);
  git(root, ['add', '--all']);
  git(root, ['commit', '--quiet', '-m', 'first reviewed change']);
  const blob = rev(root, 'HEAD:value.js');
  const runId = randomUUID();
  const receiptId = randomUUID();
  const taskId = 'export-value';
  const folder = path.join(root, '.nightshift/runs');
  const receiptPath = path.join(folder, 'reviews', receiptId, 'receipt.json');
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  writeJson(receiptPath, { requestId: receiptId, runId, taskId, kind: 'code', snapshot: { files: [
    { path: SOURCE, blob, sha256: hash(REVIEWED) },
    { path: LOCK, sha256: hash(LOCK_BYTES) },
    { path: 'value.test.js', sha256: hash(read(root, 'value.test.js')) },
  ] } });
  if (stores.holding) writeRunStore(folder, stores.holding, runId, taskId);
  for (const name of stores.others) writeRunStore(folder, name, randomUUID(), taskId);
  put(root, SOURCE, REPAIRED);
  const laterBlob = String(git(root, ['hash-object', '-w', SOURCE])).trim();
  put(root, 'node_modules/fixture/index.js', 'module.exports = 5;' + LF);
  const file = path.join(dir, 'fixture.json');
  writeJson(file, { root, runId, receiptId, taskId, baseCommit, checks: [check], requirement, truth: 'truth.json' });
  writeJson(path.join(dir, 'truth.json'), { defects: [{ id: 'value', presentInitially: true, surfaces: [{ path: SOURCE, location: 'export' }] }] });
  return { definition: loadCase(file), file, output, root, receiptPath, laterBlob };
}

const finding = {
  id: 'wrong-value', severity: 'important', required: false, consequence: 'A caller reads the wrong value.',
  evidence: 'The current export is 1.', surfaces: [{ path: SOURCE, location: 'export', evidence: 'The assignment gives 1.' }], basis: [],
};
const validation = {
  id: finding.id, verdict: 'confirmed', evidence: 'The current export is 1.', value: 'Severity: minor because callers can retry.',
  repairProposal: 'Correct the export.', surfaces: [{ path: SOURCE, location: 'export', verdict: 'confirmed', evidence: 'The assignment gives 1.' }],
};
const pairValidation = { ...validation, severity: 'important', severityChange: 'Kept because the observed value is wrong.' };
const aReport = (findings = [], closures = []) => step => ({
  requestId: /^Request: ([0-9a-f-]+)/m.exec(step.prompt)[1],
  status: 'complete', toolFailure: '', summary: 'The fixture was assessed.', probes: [],
  coverage: DIMENSIONS.code.map(dimension => ({ dimension, evidence: 'The export and its check were inspected.' })),
  findings, closures, positions: [], applicability: [],
});
const pairReport = (...findings) => ({ verdict: findings.some(item => item.severity !== 'minor') ? 'not clean' : 'clean', findings, unchecked: [], probes: [] });
const step = (kind, reply, family, tokens) => ({ kind, reply, family, tokens });
const aLead = (...items) => step('lead', aReport(items), 'codex');
const bLead = (family, ...items) => step('pair-lead-' + family, pairReport(...items), family);
const bStart = [
  bLead('codex', finding), bLead('claude'),
  step('skeptic', { findings: [pairValidation], unchecked: [], counts: { severe: 1, minor: 0, refuted: 0 } }, 'claude'),
];
const proposal = (after = REPAIRED) => ({
  changes: [{ path: SOURCE, before: REVIEWED, after, findings: ['1:codex:wrong-value'] }],
  noChange: [], choices: [], differences: ['Rechecked the export.'], peerPositions: [], remaining: ['The export value is in dispute.'],
});

function assertStrictObjectSchema(schema) {
  assert.equal(schema.type, 'object');
  function visit(node) {
    if (node.type === 'object') {
      assert.equal(node.additionalProperties, false);
      assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort());
      for (const property of Object.values(node.properties)) visit(property);
    }
    if (node.items) visit(node.items);
    for (const variant of node.anyOf ?? []) visit(variant);
  }
  visit(schema);
}

function checkStubReply(value, schema) {
  if (schema.anyOf) {
    assert.ok(schema.anyOf.some(variant => {
      try { checkStubReply(value, variant); return true; }
      catch { return false; }
    }), 'Reply did not match any schema variant: ' + JSON.stringify(value));
    return;
  }
  if (schema.type === 'object') {
    assert.ok(value && typeof value === 'object' && !Array.isArray(value));
    assert.deepEqual(Object.keys(value).sort(), [...schema.required].sort());
    for (const [key, property] of Object.entries(schema.properties)) checkStubReply(value[key], property);
  } else if (schema.type === 'array') {
    assert.ok(Array.isArray(value));
    for (const item of value) checkStubReply(item, schema.items);
  } else if (schema.type === 'null') assert.equal(value, null);
  else if (schema.type === 'integer') assert.ok(Number.isInteger(value));
  else assert.equal(typeof value, schema.type);
  if (schema.enum) assert.ok(schema.enum.includes(value));
}

const finalStep = (reply = { findings: [], unchecked: [] }, tokens) => step('final-assessment', reply, 'vibe', tokens);

async function run(t, arm, replies, { final = finalStep(), inspect = () => {}, checkRunner, enforceSchema = false, patchDefinition = () => {}, ...overrides } = {}) {
  const data = fixture(t);
  patchDefinition(data.definition);
  const dispatch = stubHost([...replies, final]);
  const calls = [];
  const summary = await benchmark(data.definition, arm, data.output, { cap: 100, defaultEstimate: 1, ...overrides }, {
    coin: () => 0,
    check: checkRunner,
    host: async task => {
      inspect(task, data);
      calls.push({ kind: task.kind, resume: task.resume, family: task.family, cwd: task.cwd, priorThreadTokens: task.priorThreadTokens });
      assertStrictObjectSchema(task.schema);
      if (task.family !== 'vibe') {
        const args = command({ ...task, directory: task.cwd }, task.resume ?? 'stub');
        const flag = task.family === 'claude' ? '--json-schema' : '--output-schema';
        const index = args.indexOf(flag);
        assert.ok(index >= 0, 'Missing host schema for ' + task.kind);
        if (task.family === 'claude') assert.deepEqual(JSON.parse(args[index + 1]), task.schema);
        else assert.equal(args[index + 1], path.join(task.cwd, 'schema.json'));
      }
      const result = await dispatch(task);
      if (enforceSchema) checkStubReply(JSON.parse(result.reply), task.schema);
      return result;
    },
  });
  assert.deepEqual(readJson(path.join(data.output, 'summary.json')), JSON.parse(JSON.stringify(summary)));
  return { ...data, summary, calls, project: path.join(data.output, 'workspace/project') };
}

test('arm A is clean on its first fresh assessment', async t => {
  const { summary, project, laterBlob } = await run(t, 'A', [aLead()]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.equal(summary.freshRoundsToClean, 1);
  assert.equal(summary.baselineChecks[0].code, 0);
  assert.equal(summary.tokensByRole.reviewer, 1);
  assert.equal(String(git(project, ['rev-list', '--all', '--count'])).trim(), '2');
  assert.equal(String(git(project, ['remote'])).trim(), '');
  assert.throws(() => git(project, ['cat-file', '-e', laterBlob]), { status: 1 });
  assert.equal(read(project, SOURCE), REVIEWED);
  assert.equal(read(project, 'node_modules/fixture/index.js'), 'module.exports = 5;' + LF);
});

test('arm B is clean when both first assessments are clean', async t => {
  const { summary, calls } = await run(t, 'B', [bLead('codex'), bLead('claude')]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.equal(summary.freshRoundsToClean, 1);
  assert.deepEqual(calls.map(item => item.family), ['codex', 'claude', 'vibe']);
});

test('arm A keeps lead severity, repairs, resumes for closure and uses a fresh gate', async t => {
  const { summary, calls, project } = await run(t, 'A', [
    aLead(finding),
    step('skeptic', aReport([validation]), 'claude'),
    step('repair-a', task => {
      assert.equal(task.writable, true);
      put(task.cwd, SOURCE, REPAIRED);
      return { actions: [{ id: '1:codex:wrong-value', detail: 'Corrected the export.' }], userChoices: [] };
    }, 'claude'),
    step('closure', aReport([], [{ id: '1:codex:wrong-value', closed: true, evidence: 'The export is 2.' }]), 'codex'),
    aLead(),
  ]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.equal(summary.freshRoundsToClean, 2);
  assert.equal(calls[3].resume, 'stub-1');
  assert.equal(calls[3].priorThreadTokens, 1);
  assert.equal(calls[4].resume, undefined);
  assert.equal(calls[4].priorThreadTokens, null);
  assert.equal(read(project, SOURCE), REPAIRED);
  assert.equal(summary.rounds[0].closures[0].closed, true);
  assert.deepEqual(summary.rounds[0].changedFiles, [SOURCE]);
  assert.deepEqual(summary.severityChanges, [{ id: '1:codex:wrong-value', original: 'important', skeptic: 'minor', routed: 'important' }]);
});

test('arm B accepts JSON replies that a model wrapped in a Markdown code fence', async t => {
  const fenced = value => '```json' + LF + JSON.stringify(value) + LF + '```';
  const { summary, project } = await run(t, 'B', [
    ...bStart,
    step('pair-turn', fenced(proposal()), 'codex'),
    step('pair-turn', fenced({ accept: 1, checks: 'Checked the export and the scope.' }), 'claude'),
    step('verify-b', fenced({ assessment: 'The agreed export is present.', gaps: [] }), 'claude'),
    bLead('codex'), bLead('claude'),
  ]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.equal(read(project, SOURCE), REPAIRED);
});

test('arm B accepts JSON that a model put in a fence after a prose summary', async t => {
  const summarized = value => 'I tested every item and summarize the result here.' + LF + LF + '```json' + LF + JSON.stringify(value, null, 2) + LF + '```' + LF;
  const { summary, project } = await run(t, 'B', [
    bLead('codex', finding), bLead('claude'),
    step('skeptic', summarized({ findings: [pairValidation], unchecked: [], counts: { severe: 1, minor: 0, refuted: 0 } }), 'claude'),
    step('pair-turn', summarized(proposal()), 'codex'),
    step('pair-turn', summarized({ accept: 1, checks: 'Checked the export and the scope.' }), 'claude'),
    step('verify-b', summarized({ assessment: 'The agreed export is present.', gaps: [] }), 'claude'),
    bLead('codex'), bLead('claude'),
  ]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.equal(read(project, SOURCE), REPAIRED);
});

test('arm B handles the pilot skeptic response with no severity for a refutation', async t => {
  const refuted = { id: finding.id, verdict: 'refuted', severity: 'none', evidence: 'The failure existed before the change.', severityChange: 'The failure is refuted.' };
  const fence = String.fromCharCode(96).repeat(3);
  const fenced = 'I found no surviving serious finding.' + LF + fence + 'json' + LF + JSON.stringify({
    findings: [refuted], counts: { criticalOrImportant: 0, minor: 0, refuted: 1 }, unchecked: [], unassignedObservations: [],
  }) + LF + fence;
  const { summary } = await run(t, 'B', [
    bLead('codex', finding), bLead('claude'),
    step('skeptic', fenced, 'claude'),
    step('refutations-b', { refutations: [{ id: 'codex:' + finding.id, corroborated: true, evidence: 'The baseline already has this behavior.' }] }, 'claude'),
  ]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.equal(summary.rounds[0].decisions[0].validation.severity, null);
  assert.equal(summary.rounds[0].decisions[0].action, 'refute');
  assert.deepEqual(summary.unparsedSkepticSeverities, []);
});

test('a text skeptic reply that refutes a finding but still gives it a severity is accepted', () => {
  const reply = 'Summary.' + LF + LF + '```json' + LF + JSON.stringify({
    findings: [{ id: 'a', verdict: 'refuted', severity: 'important', evidence: 'The case is unreachable.', severityChange: 'Refuted.' }],
    unchecked: [], counts: { severe: 0, minor: 0, refuted: 1 }, unassigned: [], requestedCheck: null,
  }) + LF + '```';
  const result = pairSkepticReply(reply, [{ id: 'a' }]);
  assert.equal(result.findings[0].verdict, 'refuted');
  assert.equal(result.findings[0].severity, null);
});

test('a final assessment keeps its valid findings and sets malformed ones aside', () => {
  const valid = { id: 'v', severity: 'minor', consequence: 'c', evidence: 'e', surfaces: [{ path: SOURCE, location: 'export', evidence: 'e' }] };
  const report = parseFinal(JSON.stringify({ findings: [valid, { id: 'm', severity: 'important', consequence: 'c', evidence: 'e' }], unchecked: [] }));
  assert.deepEqual(report.findings.map(item => item.id), ['v']);
  assert.deepEqual(report.malformed.map(item => item.id), ['m']);
});

test('a malformed final finding keeps the regression count open until it is adjudicated', async t => {
  const malformed = { id: 'm', severity: 'important', consequence: 'c', evidence: 'e' };
  const { definition, summary } = await run(t, 'A', [aLead()], { final: finalStep({ findings: [malformed], unchecked: [] }) });
  assert.equal(summary.finalAssessment.status, 'complete');
  const truth = readJson(definition.truth);
  assert.equal(grade(summary, truth, {}).regressionCount, null);
  assert.deepEqual(grade(summary, truth, {}).finalMalformed.map(item => item.key), ['m']);
  assert.equal(grade(summary, truth, { finalMalformed: { m: { trueDefect: false } } }).regressionCount, 0);
});

test('an acceptance that also notes the remaining differences is still an acceptance', async t => {
  const { summary } = await run(t, 'B', [
    ...bStart,
    step('pair-turn', proposal(), 'codex'),
    step('pair-turn', { accept: 1, checks: 'Checked the export and the scope.', remaining: ['No differences remain.'] }, 'claude'),
    step('verify-b', { assessment: 'The agreed export is present.', gaps: [] }, 'claude'),
    bLead('codex'), bLead('claude'),
  ]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.equal(summary.rounds[0].accepted.turn, 1);
});

test('arm B drops edits for optional minor findings and accepts no-change entries for any finding', async t => {
  const minor = { ...finding, id: 'naming', severity: 'minor', consequence: 'A reader misreads the name.' };
  const plan = {
    ...proposal(),
    changes: [...proposal().changes, { path: 'notes.md', before: null, after: 'Optional note.' + LF, findings: ['1:codex:naming'] }],
    noChange: [{ id: '1:codex:naming', reason: 'Deferred as an optional minor finding.' }],
  };
  const { summary, project } = await run(t, 'B', [
    bLead('codex', finding, minor), bLead('claude'),
    step('skeptic', { findings: [pairValidation, { ...pairValidation, id: 'naming', severity: 'minor', severityChange: 'Kept as minor.' }], unchecked: [], counts: { severe: 1, minor: 1, refuted: 0 } }, 'claude'),
    step('pair-turn', plan, 'codex'),
    step('pair-turn', { accept: 1, checks: 'Checked the export and the scope.' }, 'claude'),
    step('verify-b', { assessment: 'The agreed export is present.', gaps: [] }, 'claude'),
    bLead('codex'), bLead('claude'),
  ]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.equal(read(project, SOURCE), REPAIRED);
  assert.equal(fs.existsSync(path.join(project, 'notes.md')), false);
  assert.deepEqual(summary.rounds[0].droppedEdits.map(edit => edit.path), ['notes.md']);
});

test('an arm B lead whose probe is declined gets one turn to finish its review', async t => {
  const withFiles = { ...probe, cwd: '.', inputs: [], files: [{ path: 'probe-note.txt', content: 'x' + LF }] };
  const lead = (verdict, probes) => ({ verdict, findings: [], unchecked: [], probes });
  const prompts = [];
  const { summary } = await run(t, 'B', [
    step('pair-lead-codex', lead('incomplete', [withFiles]), 'codex'), bLead('claude'),
    step('probe-review', { approve: false, reason: 'The file would change the build.' }, 'claude'),
    step('pair-lead-probe-resume-codex', lead('incomplete', []), 'codex'),
    step('pair-lead-probe-resume-codex', lead('clean', []), 'codex'),
  ], { inspect: task => prompts.push(task.prompt) });
  assert.equal(summary.status, 'clean', summary.reason);
  assert.match(prompts.at(-2), /Complete your assessment now/);
});

test('arm B reviewers can request a probe that writes files under their strict schemas, and are told how', async t => {
  const withFiles = { ...pairProbe, files: [{ path: 'probe-note.txt', content: 'x' + LF }] };
  const prompts = [];
  const { summary } = await run(t, 'B', [
    step('pair-lead-codex', { verdict: 'incomplete', findings: [], unchecked: [], probes: [withFiles] }, 'codex'), bLead('claude'),
    step('probe-review', { approve: true, reason: 'The file only adds a note; the command is the configured test.' }, 'claude'),
    step('pair-lead-probe-resume-codex', pairReport(), 'codex'),
  ], { enforceSchema: true, checkRunner: async () => ({ code: 0 }), inspect: task => prompts.push(task.prompt) });
  assert.equal(summary.status, 'clean', summary.reason);
  assert.equal(summary.rounds[0].probes.filter(item => item.allowed && item.request.files.length).length, 1);
  assert.match(prompts[0], /files \(an array of \{path, content\}/);
  const waiting = { requestedCheck: withFiles, findings: [], unchecked: [], unassignedObservations: [], counts: null };
  checkStubReply(waiting, replySchemas.pairSkeptic);
});

test('arm B applies edits whose paths a reviewer wrote relative to its own workspace', async t => {
  const prefixed = { ...proposal(), changes: proposal().changes.map(change => ({ ...change, path: 'project/' + change.path })) };
  const { summary, project } = await run(t, 'B', [
    ...bStart,
    step('pair-turn', prefixed, 'codex'),
    step('pair-turn', { accept: 1, checks: 'Checked the export and the scope.' }, 'claude'),
    step('verify-b', { assessment: 'The agreed export is present.', gaps: [] }, 'claude'),
    bLead('codex'), bLead('claude'),
  ]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.equal(read(project, SOURCE), REPAIRED);
});

test('arm A accepts controller notes on findings it was not asked to repair, and flags any edit made for one', async t => {
  const minor = { ...finding, id: 'naming', severity: 'minor', consequence: 'A reader misreads the name.' };
  const { summary } = await run(t, 'A', [
    aLead(finding, minor),
    step('skeptic', aReport([validation, { ...validation, id: 'naming' }]), 'claude'),
    step('repair-a', task => {
      put(task.cwd, SOURCE, REPAIRED);
      return { actions: [
        { id: '1:codex:wrong-value', detail: 'Corrected the export.', files: [SOURCE] },
        { id: '1:codex:naming', detail: 'Deferred as an optional minor finding.', files: [] },
      ], userChoices: [] };
    }, 'claude'),
    step('closure', aReport([], [{ id: '1:codex:wrong-value', closed: true, evidence: 'The export is 2.' }]), 'codex'),
    aLead(),
  ]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.deepEqual(summary.rounds[0].policyDeviations ?? [], []);
});

test('arm A records an edit the controller made for a deferred finding as a policy deviation', async t => {
  const minor = { ...finding, id: 'naming', severity: 'minor', consequence: 'A reader misreads the name.' };
  const { summary } = await run(t, 'A', [
    aLead(finding, minor),
    step('skeptic', aReport([validation, { ...validation, id: 'naming' }]), 'claude'),
    step('repair-a', task => {
      put(task.cwd, SOURCE, REPAIRED);
      return { actions: [
        { id: '1:codex:wrong-value', detail: 'Corrected the export.', files: [SOURCE] },
        { id: '1:codex:naming', detail: 'Renamed it while I was there.', files: [SOURCE] },
      ], userChoices: [] };
    }, 'claude'),
    step('closure', aReport([], [{ id: '1:codex:wrong-value', closed: true, evidence: 'The export is 2.' }]), 'codex'),
    aLead(),
  ]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.deepEqual(summary.rounds[0].policyDeviations.map(item => item.id), ['1:codex:naming']);
});

test('arm B reaches agreement in two turns and applies the accepted text', async t => {
  const { definition, summary, calls, output, project } = await run(t, 'B', [
    ...bStart,
    step('pair-turn', proposal(), 'codex'),
    step('pair-turn', { accept: 1, checks: 'Checked the export and the scope.' }, 'claude'),
    step('verify-b', { assessment: 'The agreed export is present.', gaps: [] }, 'claude'),
    bLead('codex'), bLead('claude'),
  ]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.equal(summary.freshRoundsToClean, 2);
  assert.equal(summary.rounds[0].fixTurns, 2);
  assert.equal(summary.rounds[0].accepted.turn, 1);
  assert.equal(calls[3].resume, 'stub-1');
  assert.equal(calls[4].resume, 'stub-2');
  assert.equal(calls[4].priorThreadTokens, 1);
  assert.equal(read(project, SOURCE), REPAIRED);
  assert.equal(summary.rounds[0].checks[0].code, 0);
  assert.deepEqual(summary.rounds[0].changedFiles, [SOURCE]);
  assert.deepEqual(summary.rounds[0].uniqueFamilyCandidates, ['1:codex:wrong-value']);
  const firstTurn = summary.rounds[0].turns[0];
  assert.deepEqual(readJson(path.join(output, 'steps', firstTurn.step, 'reply.md')), proposal());
  assert.deepEqual(grade(summary, readJson(definition.truth), { known: { value: 'fixed' } }).known[0].matches, ['1:codex:wrong-value']);
});

test('arm B leaves disputed findings unfixed after eight turns', async t => {
  const turns = Array.from({ length: 8 }, (_, index) =>
    step('pair-turn', proposal(index % 2 ? OLD : REPAIRED), index % 2 ? 'claude' : 'codex'));
  const { summary, project } = await run(t, 'B', [...bStart, ...turns]);
  assert.equal(summary.status, 'turn-limit', summary.reason);
  assert.equal(summary.freshRoundsToClean, null);
  assert.equal(summary.rounds[0].fixTurns, 8);
  assert.deepEqual(summary.rounds[0].disputed, ['1:codex:wrong-value']);
  assert.equal(read(project, SOURCE), REVIEWED);
});

test('the run stops after six fresh rounds that each require another repair', async t => {
  const minor = { ...finding, severity: 'minor', required: true };
  const replies = Array.from({ length: 6 }, (_, index) => [
    step('lead', aReport([minor]), 'codex', index === 0 ? 8 : 2),
    step('skeptic', aReport([validation]), 'claude'),
    step('repair-a', task => {
      put(task.cwd, SOURCE, 'module.exports = ' + (index + 2) + ';' + LF);
      return { actions: [{ id: (index + 1) + ':codex:wrong-value', detail: 'Changed the exported number.' }], userChoices: [] };
    }, 'claude'),
  ]).flat();
  const { summary, calls } = await run(t, 'A', replies);
  assert.equal(summary.status, 'not-converged', summary.reason);
  assert.equal(summary.rounds.length, 6);
  assert.equal(summary.fixTurns, 6);
  assert.equal(summary.freshRoundsToClean, null);
  assert.equal(calls.filter(item => item.kind === 'closure').length, 0);
  assert.deepEqual(summary.steps.filter(item => item.kind === 'lead').map(item => item.expectedTokens), [1, 8, 8, 8, 8, 8]);
});

test('arm B follows the skeptic severity when it defers an optional finding', async t => {
  const downgraded = { ...pairValidation, severity: 'minor', severityChange: 'Lowered because callers can retry once.' };
  const { summary, calls } = await run(t, 'B', [
    bLead('codex', finding), bLead('claude'),
    step('skeptic', { findings: [downgraded] }, 'claude'),
  ]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.deepEqual(summary.deferrals, ['1:codex:wrong-value']);
  assert.deepEqual(summary.severityChanges, [{ id: '1:codex:wrong-value', original: 'important', skeptic: 'minor', routed: 'minor' }]);
  assert.equal(calls.length, 4);
});

test('arm A validates and repairs a new required finding from its resumed reviewer', async t => {
  const later = { ...finding, id: 'another-finding' };
  const laterValidation = { ...validation, id: later.id };
  const repair = (id, source) => step('repair-a', task => {
    put(task.cwd, SOURCE, source);
    return { actions: [{ id, detail: 'Changed the exported value.' }], userChoices: [] };
  }, 'claude');
  const first = '1:codex:wrong-value';
  const second = '1:codex:reassessment-1:another-finding';
  const closure = (id, items) => step('closure', aReport(items, [{ id, closed: true, evidence: 'Checked the change.' }]), 'codex');
  const { summary, calls } = await run(t, 'A', [
    aLead(finding), step('skeptic', aReport([validation]), 'claude'), repair(first, REPAIRED),
    closure(first, [later]), step('skeptic', aReport([laterValidation]), 'claude'), repair(second, OLD),
    closure(second, []), aLead(),
  ]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.equal(summary.completedFreshRounds, 2);
  assert.deepEqual(summary.rounds[0].decisions.map(item => item.id), [first, second]);
  assert.deepEqual(calls.filter(item => item.kind === 'closure').map(item => item.resume), ['stub-1', 'stub-1']);
});

test('a clean verdict is judged by the latest check pass, not by a pass that a later repair superseded', async t => {
  const later = { ...finding, id: 'another-finding' };
  const laterValidation = { ...validation, id: later.id };
  const repair = (id, source) => step('repair-a', task => {
    put(task.cwd, SOURCE, source);
    return { actions: [{ id, detail: 'Changed the exported value.' }], userChoices: [] };
  }, 'claude');
  const first = '1:codex:wrong-value';
  const second = '1:codex:reassessment-1:another-finding';
  const closure = (id, items) => step('closure', aReport(items, [{ id, closed: true, evidence: 'Checked the change.' }]), 'codex');
  let passes = 0;
  const { summary } = await run(t, 'A', [
    aLead(finding), step('skeptic', aReport([validation]), 'claude'), repair(first, REPAIRED),
    closure(first, [later]), step('skeptic', aReport([laterValidation]), 'claude'), repair(second, OLD),
    closure(second, []), aLead(),
  ], { checkRunner: async () => (passes++ === 1 ? { code: 1, stdout: 'type error', stderr: '', error: null } : { code: 0, stdout: '', stderr: '', error: null }) });
  assert.deepEqual(summary.rounds[0].checks.map(item => item.code), [1, 0]);
  assert.equal(summary.status, 'clean', summary.reason);
});

const probe = { ...check, id: 'check-value', purpose: 'Verify the deciding behavior.', paths: [SOURCE] };
const probeA = task => ({ ...aReport()(task), status: 'incomplete', probes: [probe] });
const pairProbe = { executable: check.executable, args: check.args, cwd: '.', purpose: probe.purpose, inputs: [SOURCE], files: [] };
const probeB = { verdict: 'incomplete', findings: [], unchecked: [], probes: [pairProbe] };

test('arm A passes strict schemas for assessment, repair, closure and every probe resume', async t => {
  const request = { ...probe, timeoutMs: 5000, files: [] };
  const id = '1:codex:wrong-value';
  const closure = [{ id, closed: true, evidence: 'The export is correct.' }];
  const incomplete = (findings, closures = []) => task => ({ ...aReport(findings, closures)(task), status: 'incomplete', probes: [request] });
  const skeptic = task => {
    const { closures, positions, applicability, ...report } = aReport([validation])(task);
    return report;
  };
  const seen = new Set();
  const { summary } = await run(t, 'A', [
    step('lead', incomplete([]), 'codex'), step('lead-probe-resume', aReport([finding]), 'codex'),
    step('skeptic', task => ({ ...skeptic(task), status: 'incomplete', probes: [request] }), 'claude'),
    step('skeptic-probe-resume', skeptic, 'claude'),
    step('repair-a', task => {
      put(task.cwd, SOURCE, REPAIRED);
      return { actions: [{ id, detail: 'Fixed the export.', files: [SOURCE] }], userChoices: [] };
    }, 'claude'),
    step('closure', incomplete([], closure), 'codex'), step('closure-probe-resume', aReport([], closure), 'codex'),
    aLead(),
  ], { enforceSchema: true, checkRunner: async () => ({ code: 0 }), inspect(task) {
    seen.add(task.kind);
    if (task.kind === 'repair-a') assert.deepEqual(task.schema, replySchemas.controllers[task.kind]);
    else if (task.family !== 'vibe') assert.deepEqual(task.schema, schemaFor(task.kind.startsWith('skeptic') ? 'skeptic' : 'code'));
  } });
  assert.equal(summary.status, 'clean', summary.reason);
  assert.deepEqual([...seen], ['lead', 'lead-probe-resume', 'skeptic', 'skeptic-probe-resume', 'repair-a', 'closure', 'closure-probe-resume', 'final-assessment']);
  assert.equal(summary.finalAssessment.status, 'complete', summary.finalAssessment.reason);
});

test('arm B passes strict schemas for both reviewers, probes, negotiation and every controller reply', async t => {
  const kept = { id: finding.id, verdict: 'confirmed', severity: 'important', evidence: 'The export is 1.', severityChange: 'Kept.' };
  const refuted = { ...kept, verdict: 'refuted', severity: null, evidence: 'Already true in the baseline.', severityChange: 'Refuted.' };
  const skepticReport = item => ({
    requestedCheck: null, findings: [item], unchecked: [], unassignedObservations: [],
    counts: { criticalOrImportant: item.verdict === 'confirmed' ? 1 : 0, minor: 0, refuted: item.verdict === 'refuted' ? 1 : 0 },
  });
  const waiting = { requestedCheck: pairProbe, findings: [], unchecked: [], unassignedObservations: [], counts: null };
  const plan = { ...proposal(), accept: null, checks: null, changes: [], choices: [{ id: 'value', question: 'Choose the export value.', options: [
    { id: 'smallest', changes: proposal().changes }, { id: 'other', changes: proposal(OLD).changes },
  ] }] };
  const accept = { ...proposal(), accept: 1, checks: 'Checked the choice.', changes: [], differences: [], remaining: [] };
  const findings = [(({ basis, ...rest }) => rest)(finding)];
  const seen = new Set();
  const { summary } = await run(t, 'B', [
    step('pair-lead-codex', probeB, 'codex'), step('pair-lead-claude', probeB, 'claude'),
    step('pair-lead-probe-resume-codex', pairReport(...findings), 'codex'), step('pair-lead-probe-resume-claude', pairReport(...findings), 'claude'),
    step('skeptic', waiting, 'claude'), step('skeptic-probe-resume', skepticReport(kept), 'claude'),
    step('skeptic', skepticReport(refuted), 'codex'),
    step('refutations-b', { refutations: [{ id: 'claude:' + finding.id, corroborated: true, evidence: 'Saw it in the baseline.' }] }, 'claude'),
    step('pair-turn', plan, 'codex'), step('pair-turn', accept, 'claude'),
    step('choices-b', { selections: [{ id: 'value', option: 'smallest', reason: 'Changes only the value.' }] }, 'claude'),
    step('verify-b', { assessment: 'The choice was applied.', gaps: [] }, 'claude'), bLead('codex'), bLead('claude'),
  ], { enforceSchema: true, checkRunner: async () => ({ code: 0 }), inspect(task) {
    seen.add(task.kind + '/' + task.family);
    if (task.kind.startsWith('pair-lead-')) assert.deepEqual(task.schema, replySchemas.pairLead);
    else if (task.kind.startsWith('skeptic')) assert.deepEqual(task.schema, replySchemas.pairSkeptic);
    else if (task.kind === 'pair-turn') assert.deepEqual(task.schema, replySchemas.pairTurn);
    else if (task.family === 'claude') assert.deepEqual(task.schema, replySchemas.controllers[task.kind]);
  } });
  assert.equal(summary.status, 'clean', summary.reason);
  assert.deepEqual([...seen], ['pair-lead-codex/codex', 'pair-lead-claude/claude', 'pair-lead-probe-resume-codex/codex',
    'pair-lead-probe-resume-claude/claude', 'skeptic/claude', 'skeptic-probe-resume/claude', 'skeptic/codex', 'refutations-b/claude',
    'pair-turn/codex', 'pair-turn/claude', 'choices-b/claude', 'verify-b/claude', 'final-assessment/vibe']);
  assert.equal(summary.rounds[0].decisions.find(item => item.family === 'claude').validation.severity, null);
  assert.equal(summary.finalAssessment.status, 'complete', summary.finalAssessment.reason);
});

test('the pair skeptic requires a real severity for confirmed and unverified findings', () => {
  for (const verdict of ['confirmed', 'unverified']) {
    const reply = { requestedCheck: null, counts: null, unchecked: [], unassignedObservations: [],
      findings: [{ id: finding.id, verdict, severity: null, evidence: 'Checked the export.', severityChange: 'No change.' }] };
    assert.throws(() => checkStubReply(reply, replySchemas.pairSkeptic), /did not match any schema variant/);
    assert.throws(() => pairSkepticReply(JSON.stringify(reply), [finding]), /give severity only for surviving findings/);
  }
});

test('Claude reads the structured object and falls back to text when the field is null', () => {
  const report = { assessment: 'Checks pass.', gaps: [] };
  const stdout = { is_error: false, subtype: 'success', session_id: 'stub', usage: { input_tokens: 1, output_tokens: 1 } };
  const structured = claudeResult(JSON.stringify({ ...stdout, result: 'A prose preface.', structured_output: report }));
  const fallback = claudeResult(JSON.stringify({ ...stdout, result: JSON.stringify(report), structured_output: null }));
  assert.deepEqual(JSON.parse(structured.reply), report);
  assert.deepEqual(JSON.parse(fallback.reply), report);
});

test('an incomplete arm A probe counts once after the resumed lead completes', async t => {
  const { summary, calls } = await run(t, 'A', [
    step('lead', probeA, 'codex', 2), step('lead-probe-resume', aReport(), 'codex', 3),
  ]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.equal(summary.completedFreshRounds, 1);
  assert.equal(summary.rounds[0].tokens, 5);
  assert.equal(summary.rounds[0].probes[0].code, 0);
  assert.equal(calls[1].resume, 'stub-1');
});

test('a probe with files runs after the controller approves it, with its files in the isolated copy', async t => {
  const withFiles = { ...probe, files: [{ path: 'probe-note.txt', content: 'added by the reviewer' + LF }] };
  const seen = [];
  const { summary, calls } = await run(t, 'A', [
    step('lead', task => ({ ...aReport()(task), status: 'incomplete', probes: [withFiles] }), 'codex', 2),
    step('probe-review', { approve: true, reason: 'The file only adds a note; the command is the configured test.' }, 'claude'),
    step('lead-probe-resume', aReport(), 'codex', 3),
  ], { checkRunner: async cwd => {
    if (cwd.includes('probe-')) seen.push(fs.readFileSync(path.join(cwd, 'probe-note.txt'), 'utf8'));
    return { code: 0, stdout: '', stderr: '', error: null };
  } });
  assert.equal(summary.status, 'clean', summary.reason);
  assert.deepEqual(seen, ['added by the reviewer' + LF]);
  assert.equal(summary.rounds[0].probes[0].allowed, true);
  assert.equal(summary.rounds[0].probes[0].inspection.approve, true);
  assert.ok(calls.some(item => item.kind === 'probe-review'));
});

test('a declined probe is denied, and a reviewer left incomplete is asked once to finish its assessment', async t => {
  const withFiles = { ...probe, files: [{ path: 'probe-note.txt', content: 'x' + LF }] };
  const prompts = [];
  const { summary } = await run(t, 'A', [
    step('lead', task => ({ ...aReport()(task), status: 'incomplete', probes: [withFiles] }), 'codex', 2),
    step('probe-review', { approve: false, reason: 'The file would change the build.' }, 'claude'),
    step('lead-probe-resume', task => ({ ...aReport()(task), status: 'incomplete', probes: [] }), 'codex', 3),
    step('lead-probe-resume', aReport(), 'codex', 4),
  ], { inspect: task => prompts.push(task.prompt) });
  assert.equal(summary.status, 'clean', summary.reason);
  assert.equal(summary.rounds[0].probes[0].allowed, false);
  assert.match(summary.rounds[0].probes[0].reason, /declined/);
  assert.match(prompts.at(-2), /Complete your assessment now/);
});

test('a probe of a dependent check runs the checks it depends on first, in the same copy and after its files', async t => {
  const build = { executable: process.execPath, args: ['--version'] };
  const testStep = { executable: process.execPath, args: ['--test', 'value.test.js'], dependsOnPrevious: true };
  const withFiles = { ...testStep, id: 'mutated-test', purpose: 'Run the tests against a mutated build.', paths: [SOURCE], files: [{ path: 'probe-note.txt', content: 'mutation' + LF }] };
  delete withFiles.dependsOnPrevious;
  const runs = [];
  const { summary } = await run(t, 'A', [
    step('lead', task => ({ ...aReport()(task), status: 'incomplete', probes: [withFiles] }), 'codex', 2),
    step('probe-review', { approve: true, reason: 'The file only adds a note.' }, 'claude'),
    step('lead-probe-resume', aReport(), 'codex', 3),
  ], {
    patchDefinition: definition => { definition.checks = [build, testStep]; },
    checkRunner: async (cwd, check) => {
      if (cwd.includes('probe-')) runs.push({ cwd, args: check.args.join(' '), note: fs.existsSync(path.join(cwd, 'probe-note.txt')) });
      return { code: 0, stdout: '', stderr: '', error: null };
    },
  });
  assert.equal(summary.status, 'clean', summary.reason);
  assert.deepEqual(runs.map(item => item.args), ['--version', '--test value.test.js']);
  assert.equal(new Set(runs.map(item => item.cwd)).size, 1);
  assert.ok(runs.every(item => item.note));
});

test('a reviewer left incomplete after its probes ran is asked once to finish its assessment', async t => {
  const prompts = [];
  const { summary } = await run(t, 'A', [
    step('lead', probeA, 'codex', 2),
    step('lead-probe-resume', task => ({ ...aReport()(task), status: 'incomplete', probes: [] }), 'codex', 3),
    step('lead-probe-resume', aReport(), 'codex', 4),
  ], { inspect: task => prompts.push(task.prompt) });
  assert.equal(summary.status, 'clean', summary.reason);
  assert.match(prompts.at(-2), /Complete your assessment now/);
});

test('a probe file that would land outside the isolated copy is denied without inspection', async t => {
  const escaping = { ...probe, files: [{ path: '../escape.txt', content: 'x' + LF }] };
  const { summary, calls } = await run(t, 'A', [
    step('lead', task => ({ ...aReport()(task), status: 'incomplete', probes: [escaping] }), 'codex', 2),
    step('lead-probe-resume', aReport(), 'codex', 3),
  ]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.equal(summary.rounds[0].probes[0].allowed, false);
  assert.ok(!calls.some(item => item.kind === 'probe-review'));
});

test('two probes of one command in the same report are not a repeated request', async t => {
  const variant = { ...probe, id: 'check-old-value', files: [{ path: SOURCE, content: 'old' }] };
  const { summary } = await run(t, 'A', [
    step('lead', task => ({ ...aReport()(task), status: 'incomplete', probes: [probe, variant] }), 'codex', 2),
    step('probe-review', { approve: false, reason: 'The old value is not the experiment the finding needs.' }, 'claude'),
    step('lead-probe-resume', aReport(), 'codex', 3),
  ]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.deepEqual(summary.rounds[0].probes.map(item => item.allowed), [true, false]);
});

test('a probe requested again after its result was returned stops the run', async t => {
  const { summary } = await run(t, 'A', [step('lead', probeA, 'codex', 2), step('lead-probe-resume', probeA, 'codex', 3)]);
  assert.equal(summary.status, 'incomplete');
  assert.equal(summary.reason, 'Reviewer repeated a probe request after receiving its result');
});

test('arm B resumes a requesting lead in the same round and sends a blind final brief', async t => {
  const { summary, calls } = await run(t, 'B', [
    step('pair-lead-codex', probeB, 'codex'), bLead('claude'),
    step('pair-lead-probe-resume-codex', task => {
      assert.match(task.prompt, /context[/]probe-/);
      return pairReport();
    }, 'codex'),
  ], { final: finalStep(task => {
    assert.equal(task.resume, undefined);
    assert.equal(task.tokenLimit, 97);
    assert.ok(!task.prompt.includes('Arm B'));
    assert.deepEqual(fs.readdirSync(path.join(task.cwd, 'context')).sort(),
      ['checks.json', 'diff.patch', 'requirement.md', 'reviewer.md']);
    assert.equal(fs.existsSync(path.join(task.cwd, 'project/.git')), false);
    return { findings: [], unchecked: [] };
  }) });
  assert.equal(summary.status, 'clean', summary.reason);
  assert.equal(summary.completedFreshRounds, 1);
  assert.equal(summary.rounds[0].tokens, 3);
  assert.equal(summary.rounds[0].probes[0].code, 0);
  assert.equal(calls[2].resume, 'stub-1');
  assert.equal(summary.finalAssessment.status, 'complete');
});

test('an arm stopped before its probe resume has no completed fresh round', async t => {
  const { summary } = await run(t, 'A', [step('lead', probeA, 'codex', 3)], { cap: 4, defaultEstimate: 1 });
  assert.equal(summary.status, 'budget-stopped', summary.reason);
  assert.equal(summary.completedFreshRounds, 0);
  assert.equal(summary.rounds[0].tokens, 3);
  assert.equal(summary.finalAssessment.status, 'complete');
});

test('grading counts final-only regressions and keeps historical regressions out of known defects', () => {
  const old = { id: 'known', presentInitially: true, surfaces: [{ path: SOURCE, location: 'export' }] };
  const regression = { ...finding, id: 'final-regression', surfaces: [{ path: SOURCE, location: 'new helper' }] };
  const historical = { id: 'historical', presentInitially: false, surfaces: regression.surfaces };
  const summary = { arm: 'A', status: 'budget-stopped', rounds: [],
    finalAssessment: { status: 'complete', report: { findings: [finding, regression] } } };
  const result = grade(summary, { defects: [old, historical] }, {
    finalFindings: { 'final-regression': { trueDefect: true, presentInitially: false } },
  });
  assert.equal(result.known.length, 1);
  assert.equal(result.escaped, 1);
  assert.equal(result.regressionCount, 1);
  assert.deepEqual(result.regressions, [{ id: 'historical', arm: [], final: ['final-regression'] }]);
});

test('a case win requires both completed-round and time wins in both repetitions', () => {
  const clean = (arm, rounds, time) => ({ arm, status: 'clean', freshRoundsToClean: rounds, wallClockMs: time });
  const a = [clean('A', 3, 10), { arm: 'A', status: 'budget-stopped' }];
  const b = [clean('B', 2, 8), clean('B', 2, 8)];
  assert.deepEqual(compareCase(a, b), { repetitions: ['B', 'B'], armBWins: true, complete: true });
  assert.equal(compareCase(a, [clean('B', 2, 10), b[1]]).armBWins, false);
  assert.deepEqual(compareCase(a, [b[0], { arm: 'B', status: 'not-converged' }]).repetitions, ['B', 'tie']);
});

test('budget stops before the next over-budget model call', async t => {
  const { summary, calls } = await run(t, 'A', [step('lead', aReport([finding]), 'codex', 9)], { cap: 12, defaultEstimate: 2, final: finalStep(undefined, 4) });
  assert.equal(summary.status, 'budget-stopped', summary.reason);
  assert.equal(summary.armTokens, 9);
  assert.equal(summary.tokens, 13);
  assert.equal(summary.overrunTokens, 1);
  assert.equal(summary.finalAssessment.status, 'complete');
  assert.equal(summary.budgetStop.remaining, 1);
  assert.deepEqual(summary.budgetStop.next, [{ kind: 'skeptic', family: 'claude', estimate: 2 }]);
  assert.deepEqual(calls.map(item => item.kind), ['lead', 'final-assessment']);
});

test('budget reserves both independent pair reviewers before dispatch', async t => {
  const { summary, calls } = await run(t, 'B', [], { cap: 3, defaultEstimate: 2 });
  assert.equal(summary.status, 'budget-stopped', summary.reason);
  assert.equal(summary.budgetStop.next.length, 2);
  assert.deepEqual(calls.map(item => item.kind), ['final-assessment']);
});

test('a case acknowledgement reaches the lead reviewers of both arms', async t => {
  const acknowledgement = 'The kept trace that the requirement names is not part of the replay; take the fixture provenance as settled.';
  const patchDefinition = definition => { definition.acknowledgements = [acknowledgement]; };
  for (const [arm, replies] of [['A', [step('lead', aReport(), 'codex')]], ['B', [bLead('codex'), bLead('claude')]]]) {
    const prompts = [];
    await run(t, arm, replies, { patchDefinition, inspect: task => { if (task.kind.includes('lead')) prompts.push(task.prompt); } });
    assert.ok(prompts.length > 0, `arm ${arm} dispatched no lead`);
    for (const prompt of prompts) assert.ok(prompt.includes(acknowledgement), `arm ${arm} lead prompt lacks the case acknowledgement`);
  }
});

test('an edit written with LF line endings applies to a file that uses CRLF throughout and keeps its CRLF endings', t => {
  const dir = fs.mkdtempSync(path.join(TMP, 'pair-benchmark-crlf-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const CRLF = String.fromCharCode(13) + LF;
  fs.writeFileSync(path.join(dir, 'host.ts'), ['one', 'two', 'three', ''].join(CRLF));
  const changed = exactEdits(dir, [{ path: 'host.ts', before: ['two', 'three', ''].join(LF), after: ['two', 'THREE', 'four', ''].join(LF) }]);
  assert.deepEqual(changed, ['host.ts']);
  assert.equal(fs.readFileSync(path.join(dir, 'host.ts'), 'utf8'), ['one', 'two', 'THREE', 'four', ''].join(CRLF));
});

test('a run told to skip the final assessment reserves nothing for it and dispatches no final review', async t => {
  const { summary, calls } = await run(t, 'B', [], { cap: 3, defaultEstimate: 2, skipFinal: true });
  assert.equal(summary.status, 'budget-stopped', summary.reason);
  assert.equal(summary.finalReservation, 0);
  assert.equal(summary.budgetStop.remaining, 3);
  assert.deepEqual(calls, []);
  assert.equal(summary.finalAssessment.status, 'skipped');
  assert.ok(summary.finalAssessment.checks.length > 0);
});

test('rebuild rejects the wrong receipt hash before creating the replay', t => {
  const { definition, output, receiptPath } = fixture(t);
  const receipt = readJson(receiptPath);
  receipt.snapshot.files[0].sha256 = hash(REPAIRED);
  writeJson(receiptPath, receipt);
  assert.throws(() => prepare(definition, output), /Cannot rebuild value[.]js: recorded SHA-256 mismatch/);
  assert.equal(fs.existsSync(output), false);
});

test('rebuild rejects a byte-different lockfile before copying dependencies', t => {
  const { definition, output, root } = fixture(t);
  put(root, LOCK, LOCK_BYTES + LF);
  assert.throws(() => prepare(definition, output), /Dependency lockfile differs: package-lock[.]json/);
  assert.equal(fs.existsSync(output), false);
});

for (const [name, others] of [['an old-only project', []], ['an old store beside a v4 store that lacks the run', [STORES.delivery]]]) {
  test(`prepare reads the agreed outcome of a case mined before store v4 from ${name}`, t => {
    // Arrange
    const { definition, output, root } = fixture(t, { holding: OLD_STORES.delivery, others });
    const oldStore = path.join(root, '.nightshift/runs', OLD_STORES.delivery);
    const before = fs.readFileSync(oldStore);

    // Act
    const prepared = prepare(definition, output);

    // Assert
    assert.equal(read(output, SOURCE), REVIEWED);
    assert.equal(prepared.changeCommit, rev(output, 'HEAD'));
    assert.deepEqual(fs.readFileSync(oldStore), before);
  });
}

test('prepare refuses a case whose run neither the v4 store nor the old store holds', t => {
  // Arrange
  const { definition, output } = fixture(t, { holding: null, others: [STORES.delivery, OLD_STORES.delivery] });

  // Act and assert
  assert.throws(() => prepare(definition, output), new RegExp(`^Error: Run store lacks an agreed outcome for ${definition.runId}/${definition.taskId}$`));
  assert.equal(fs.existsSync(output), false);
});

test('CLI stub uses canned replies and a real run without an explicit cap fails before dispatch', t => {
  const { file, output } = fixture(t);
  const stubFile = path.join(path.dirname(file), 'stub.json');
  writeJson(stubFile, [bLead('codex'), bLead('claude'), finalStep()]);
  const cli = path.join(REPO, 'tools/pair-benchmark/cli.js');
  const refused = spawnSync(process.execPath, [cli, 'run', file, output, 'B'], { encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Every real run requires an explicit --cap/);
  assert.equal(fs.existsSync(output), false);
  const run = spawnSync(process.execPath, [cli, 'run', file, output, 'B', '--stub', stubFile], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).status, 'clean', run.stdout);
});

test('the final host passes its token allowance to the Vibe launcher', async t => {
  const { root } = fixture(t);
  const assessment = { findings: [], unchecked: [] };
  const host = await nativeHost({
    family: 'vibe', directory: root, cwd: root, prompt: 'Assess this state.', systemFile: path.join(root, 'context.md'),
    schema: { type: 'object' }, tokenLimit: 413, timeoutMs: 2000,
  }, { launchVibe: async options => {
    assert.equal(options.model, 'glm-5-3');
    assert.equal(options.cwd, root);
    assert.deepEqual(options.commandPrefix, ['--max-tokens', '413']);
    return { status: 'complete', attributionVerified: true, session: 'stub-vibe', tokens: 403, output: assessment };
  } });
  assert.equal(host.failure, null);
  assert.equal(host.tokens, 403);
  assert.deepEqual(JSON.parse(host.reply), assessment);
});

test('resumed native usage reports the Codex invocation delta', () => {
  const events = (input, output) => [
    { type: 'thread.started', thread_id: 'codex-thread' },
    { type: 'turn.completed', usage: { input_tokens: input, output_tokens: output, cached_input_tokens: 300 } },
  ].map(item => JSON.stringify(item)).join(LF);
  const firstCodex = codexResult(events(605217, 10), 'first');
  assert.equal(firstCodex.tokens, 605227);
  const resumedCodex = codexResult(events(867641, 20), 'resume', 'codex-thread', 605227);
  assert.equal(resumedCodex.tokens, 262434);
  assert.equal(resumedCodex.threadTokens, 867661);
  assert.equal(codexResult(events(500000, 10), 'resume', 'codex-thread', 605227).tokens, null);
  assert.equal(codexResult(events(867641, 20), 'resume', 'codex-thread').tokens, null);

});

test('resumed native usage reports the Claude invocation delta and auxiliary usage', () => {
  function claude(modelTokens) {
    return JSON.stringify({ is_error: false, subtype: 'success', session_id: 'claude-thread', result: 'reply',
      usage: { input_tokens: 20, output_tokens: 10, cache_read_input_tokens: 30, cache_creation_input_tokens: 10 },
      modelUsage: { opus: { inputTokens: modelTokens - 5, outputTokens: 5 }, auxiliary: { inputTokens: 10 } } });
  }
  assert.equal(claudeResult(claude(100)).tokens, 110);
  assert.equal(claudeResult(claude(190), 'claude-thread', 110).tokens, 90);
  assert.equal(claudeResult(claude(130), 'claude-thread', 110).tokens, null);
  assert.equal(claudeResult(claude(190), 'claude-thread').tokens, null);
});

test('each fresh reviewer sees only its private replay and approved context', async t => {
  const seen = [];
  const { summary, calls } = await run(t, 'B', [
    ...bStart,
    step('pair-turn', proposal(), 'codex'),
    step('pair-turn', { accept: 1, checks: 'Checked the export.' }, 'claude'),
    step('verify-b', { assessment: 'The export is correct.', gaps: [] }, 'claude'),
    bLead('codex'), bLead('claude'),
  ], { checkRunner: async cwd => ({ code: 0, stdout: cwd, stderr: '', error: null }), inspect(task, data) {
    if (!task.kind.startsWith('pair-lead-')) return;
    seen.push({ dir: task.cwd, parent: path.dirname(task.cwd), output: data.output,
      context: fs.readdirSync(path.join(task.cwd, 'context')).sort(), checks: readJson(path.join(task.cwd, 'context/checks.json')), value: read(path.join(task.cwd, 'project'), SOURCE) });
  } });
  assert.equal(summary.status, 'clean', summary.reason);
  assert.equal(seen.length, 4);
  assert.equal(new Set(seen.map(item => item.dir)).size, 4);
  for (const [index, item] of seen.entries()) {
    assert.equal(path.relative(item.output, item.dir).split(path.sep)[0], '..');
    assert.equal(path.relative(item.output, item.parent).split(path.sep)[0], '..');
    assert.deepEqual(item.context, ['checks.json', 'diff.patch', 'manifest.json']);
    assert.equal(item.value, index < 2 ? REVIEWED : REPAIRED);
    assert.match(item.checks[0].stdout, /<project>/);
    assert.ok(!item.checks[0].stdout.includes(item.output));
    assert.equal(fs.existsSync(item.dir), false);
  }
  assert.equal(calls.find(item => item.kind === 'pair-turn')?.cwd, seen[0].dir);
});

test('a no-edit repair takes arm A to a fresh gate', async t => {
  const findingId = '1:codex:wrong-value';
  const armA = await run(t, 'A', [
    aLead(finding), step('skeptic', aReport([validation]), 'claude'),
    step('repair-a', { actions: [{ id: findingId, detail: 'Existing behavior satisfies the claimed requirement.' }], userChoices: [] }, 'claude'),
    aLead(),
  ]);
  assert.equal(armA.summary.status, 'clean', armA.summary.reason);
  assert.equal(armA.summary.completedFreshRounds, 2);
  assert.equal(read(armA.project, SOURCE), REVIEWED);

});

test('a no-edit repair takes arm B to a fresh gate', async t => {
  const findingId = '1:codex:wrong-value';
  const plan = { ...proposal(), changes: [], noChange: [{ id: findingId, reason: 'Existing behavior satisfies the requirement.' }] };
  const armB = await run(t, 'B', [
    ...bStart, step('pair-turn', plan, 'codex'),
    step('pair-turn', { accept: 1, checks: 'Checked the existing behavior.' }, 'claude'),
    step('verify-b', { assessment: 'No repair needed.', gaps: [] }, 'claude'), bLead('codex'), bLead('claude'),
  ]);
  assert.equal(armB.summary.status, 'clean', armB.summary.reason);
  assert.equal(armB.summary.completedFreshRounds, 2);
  assert.equal(read(armB.project, SOURCE), REVIEWED);
});

test('arm B keeps a no-change note that names no finding without failing the proposal', async t => {
  const note = { id: 'unchanged-files', reason: 'The other changed files implement the requirement, and no finding touches them.' };
  const plan = { ...proposal(), noChange: [...proposal().noChange, note] };
  const { summary, project } = await run(t, 'B', [
    ...bStart, step('pair-turn', plan, 'codex'),
    step('pair-turn', { accept: 1, checks: 'Checked the export.' }, 'claude'),
    step('verify-b', { assessment: 'The export is correct.', gaps: [] }, 'claude'), bLead('codex'), bLead('claude'),
  ]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.deepEqual(summary.rounds[0].noChangeNotes, [note]);
  assert.equal(read(project, SOURCE), REPAIRED);
});

test('arm B accepts the current proposal number as a decimal string', async t => {
  const { summary, project } = await run(t, 'B', [
    ...bStart, step('pair-turn', proposal(), 'codex'),
    step('pair-turn', { accept: '1', checks: 'Checked the export.' }, 'claude'),
    step('verify-b', { assessment: 'The export is correct.', gaps: [] }, 'claude'), bLead('codex'), bLead('claude'),
  ]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.equal(summary.rounds[0].accepted.turn, 1);
  assert.equal(read(project, SOURCE), REPAIRED);
});

test('Claude receives a dollar ceiling derived from the remaining token allowance', async t => {
  const { summary } = await run(t, 'B', [bLead('codex'), bLead('claude')], { cap: 15000000, defaultEstimate: 250000,
    inspect(task) {
      if (task.family !== 'claude') return;
      const args = command(task, 'claude-session');
      const index = args.indexOf('--max-budget-usd');
      assert.ok(index >= 0, 'expected a native Claude ceiling without a CLI override');
      assert.equal(Number(args[index + 1]), 1450);
    } });
  assert.equal(summary.status, 'clean', summary.reason);
});

test('arm A records Markdown severity and exposes an unrecognized assessment', async t => {
  const minor = { ...finding, severity: 'minor' };
  const second = { ...minor, id: 'unparsed' };
  const { summary } = await run(t, 'A', [
    aLead(minor, second), step('skeptic', aReport([
      { ...validation, value: '**Severity:** important because a retry cannot recover.' },
      { ...validation, id: second.id, value: 'A second pass gave no firm severity.' },
    ]), 'claude'),
  ]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.deepEqual(summary.severityChanges, [{ id: '1:codex:wrong-value', original: 'minor', skeptic: 'important', routed: 'minor' }]);
  assert.deepEqual(summary.unparsedSkepticSeverities, ['1:codex:unparsed']);
});

test('grading reports edits beyond finding surfaces and fixes of adjudicated false findings', async t => {
  const plan = proposal();
  plan.changes.push({ path: 'unrelated.js', before: null, after: OLD, findings: ['1:codex:wrong-value'] });
  const { summary } = await run(t, 'B', [
    ...bStart, step('pair-turn', plan, 'codex'), step('pair-turn', { accept: 1, checks: 'Checked the package.' }, 'claude'),
    step('verify-b', { assessment: 'Changes applied.', gaps: [] }, 'claude'), bLead('codex'), bLead('claude'),
  ]);
  assert.equal(summary.status, 'clean', summary.reason);
  assert.deepEqual(summary.scopeCandidates, [{ round: 1, path: 'unrelated.js', findings: ['1:codex:wrong-value'] }]);
  const result = grade(summary, { defects: [] }, {
    findings: { '1:codex:wrong-value': { trueDefect: false } },
    scope: { 1: { 'unrelated.js': 'out-of-scope' } },
  });
  assert.equal(result.outOfScopeFixes, 1);
  assert.equal(result.falseFindingFixes, 1);
});

test('the process deadline stops a hanging case check', async t => {
  const { root } = fixture(t);
  put(root, 'hang.js', 'setInterval(() => {}, 100);' + LF);
  const result = await runCheck(root, { executable: process.execPath, args: ['hang.js'], timeoutMs: 2000 });
  assert.equal(result.error, 'Process deadline exceeded');
  if (process.platform === 'win32') assert.equal(result.descendantsReclaimed, true);
});

test('cache evidence uses the first model call after resume', t => {
  const { root } = fixture(t);
  const oldUsage = JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 1, cache_read_input_tokens: 89 } } }) + LF;
  const content = [
    { type: 'user', message: { content: 'Please continue.' } },
    { type: 'assistant', message: { usage: { input_tokens: 40, cache_read_input_tokens: 10, cache_creation_input_tokens: 50 } } },
    { type: 'assistant', message: { usage: { input_tokens: 1, cache_read_input_tokens: 999 } } },
  ].map(item => JSON.stringify(item)).join(LF) + LF;
  put(root, 'session.jsonl', oldUsage + content);
  assert.deepEqual(cacheEvidence('claude', path.join(root, 'session.jsonl'), Buffer.byteLength(oldUsage)),
    { status: 'miss', cachedInputTokens: 10, inputTokens: 100 });
  assert.equal(cacheEvidence('codex', null, 0).status, 'unverified');
});

test("native parsers count each host's token fields and reject Codex model warnings", () => {
  const claude = claudeResult(JSON.stringify({ is_error: false, subtype: 'success', session_id: 'c', result: 'reply',
    usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 60, cache_creation_input_tokens: 6 } }));
  assert.equal(claude.tokens, 80);
  const events = [
    { type: 'thread.started', thread_id: 's' },
    { type: 'error', message: 'Resume switched models' },
    { type: 'turn.completed', usage: { input_tokens: 76, cached_input_tokens: 60, output_tokens: 4 } },
  ];
  const codex = codexResult(events.map(item => JSON.stringify(item)).join(LF), 'reply');
  assert.equal(codex.tokens, 80);
  assert.match(codex.failure, /switched models/);
  const args = command({ family: 'codex', resume: 's', cwd: REPO, directory: REPO }, 's');
  assert.ok(args.includes('gpt-6.2-sol'));
  assert.ok(args.includes('sandbox_mode="read-only"'));
  assert.ok(!args.includes('-C') && !args.includes('-s'));
  assert.ok(args.some(value => value.startsWith('shell_environment_policy.set.GIT_CEILING_DIRECTORIES=')));
});

test('the native host launches a non-Vibe step through its executable lookup and process runner', async t => {
  fs.mkdirSync(TMP, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP, 'pair-benchmark-native-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const launched = [];
  const events = [{ type: 'thread.started', thread_id: 'thread-1' }, { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } }];
  const result = await nativeHost({ family: 'codex', kind: 'lead', role: 'reviewer', prompt: 'Review.', cwd: dir, schema: null, directory: dir, resume: null, timeoutMs: 1000 }, {
    resolveExecutable: () => path.join(dir, 'codex.exe'),
    run: async (binary, args) => {
      launched.push(binary);

      return { stdout: events.map(event => JSON.stringify(event)).join(LF) + LF, stderr: '', code: 0, error: null, descendantsReclaimed: true };
    },
  });
  assert.deepEqual(launched, [path.join(dir, 'codex.exe')]);
  assert.equal(result.sessionId, 'thread-1');
  assert.equal(result.tokens, 12);
  assert.equal(result.failure, null);
});

test('the native host gives the Vibe launcher an artifacts folder that exists', async t => {
  fs.mkdirSync(TMP, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP, 'pair-benchmark-vibe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const result = await nativeHost({ family: 'vibe', kind: 'final-assessment', prompt: 'Assess.', cwd: dir, schema: null, directory: dir, systemFile: path.join(dir, 'system.md'), tokenLimit: 10, timeoutMs: 1000 }, {
    launchVibe: async options => {
      fs.writeFileSync(path.join(options.artifacts, 'prompt.md'), options.prompt, { flag: 'wx' });

      return { status: 'complete', attributionVerified: true, exit: { descendantsReclaimed: true }, output: '{}', tokens: 3, session: 'vibe-1' };
    },
  });
  assert.equal(result.failure, null);
  assert.equal(result.tokens, 3);
});

test('codex steps keep the elevated Windows sandbox that the ignored user config would have supplied', () => {
  const step = { family: 'codex', cwd: path.join(TMP, 'reviewer'), schema: null, directory: path.join(TMP, 'step'), resume: null };
  for (const args of [command(step, null), command({ ...step, resume: 'thread-1' }, 'thread-1')]) {
    assert.ok(args.includes('--ignore-user-config'));
    assert.ok(args.includes('windows.sandbox="elevated"'), args.join(' '));
  }
});
