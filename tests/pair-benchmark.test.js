'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { DIMENSIONS } = require('../internal/runtime/lifecycle');
const { LF, git, hash, loadCase, prepare, readJson, writeJson } = require('../tools/pair-benchmark/case');
const { benchmark } = require('../tools/pair-benchmark/run');
const { claudeResult, codexResult, cacheEvidence, command, nativeHost, runCheck, stubHost } = require('../tools/pair-benchmark/host');
const { compareCase, grade } = require('../tools/pair-benchmark/cli');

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

function fixture(t) {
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
  const db = new DatabaseSync(path.join(folder, 'state.sqlite'));
  db.exec('CREATE TABLE runs (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL)');
  db.prepare('INSERT INTO runs (id, revision, state) VALUES (?, ?, ?)').run(runId, 0,
    JSON.stringify({ tasks: [{ id: taskId, agreement: { outcome: requirement } }] }));
  db.close();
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
const pairReport = (...findings) => (findings.length ? 'not clean' : 'clean') + LF + JSON.stringify({ findings, unchecked: [] });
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

const finalStep = (reply = { findings: [], unchecked: [] }, tokens) => step('final-assessment', reply, 'vibe', tokens);

async function run(t, arm, replies, { final = finalStep(), inspect = () => {}, checkRunner, ...overrides } = {}) {
  const data = fixture(t);
  const dispatch = stubHost([...replies, final]);
  const calls = [];
  const summary = await benchmark(data.definition, arm, data.output, { cap: 100, defaultEstimate: 1, ...overrides }, {
    coin: () => 0,
    check: checkRunner,
    host: async task => {
      inspect(task, data);
      calls.push({ kind: task.kind, resume: task.resume, family: task.family, cwd: task.cwd, priorThreadTokens: task.priorThreadTokens });
      return dispatch(task);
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

const probe = { ...check, id: 'check-value', purpose: 'Verify the deciding behavior.', paths: [SOURCE] };
const probeA = task => ({ ...aReport()(task), status: 'incomplete', probes: [probe] });
const probeB = 'incomplete' + LF + JSON.stringify({ probes: [probe] });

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

test('two probes of one command in the same report are not a repeated request', async t => {
  const variant = { ...probe, id: 'check-old-value', files: [{ path: SOURCE, content: 'old' }] };
  const { summary } = await run(t, 'A', [
    step('lead', task => ({ ...aReport()(task), status: 'incomplete', probes: [probe, variant] }), 'codex', 2),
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
