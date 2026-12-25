'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DIMENSIONS, obligationBrief } = require('../../internal/runtime/lifecycle');
const { RunStore } = require('../../internal/runtime/store');
const { fixtureContinuation } = require('./continuation');
const { fixtureControllerClaim, executeWithFixtureController } = require('./controller-claim');

const actor = { host: 'codex', session: 'controller' };
const LEAD = { host: 'claude', model: 'claude-fable-5-1', effort: 'high' };
const COUNTERPART = { host: 'codex', model: 'gpt-6-astra', effort: 'high' };

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

// Markdown below the project root stays a code-assessment input, unlike the root README, which a code assessment ignores.
const NESTED_DOC = 'guide/README.md';

function writeNestedDoc(f, content) {
  fs.mkdirSync(path.join(f.root, path.dirname(NESTED_DOC)), { recursive: true });
  fs.writeFileSync(path.join(f.root, NESTED_DOC), content);
}

const withoutChanges = targets => (Array.isArray(targets) ? targets.map(({ staleChanges: _staleChanges, ...target }) => target) : targets);

function finding(id, severity = 'important') {
  return { id, severity, required: severity !== 'minor', consequence: 'The fixture boundary fails', evidence: 'Concrete branch through the boundary', surfaces: [], basis: [] };
}

function verdict(id, outcome = 'confirmed', repairProposal = outcome === 'confirmed' ? 'Correct the boundary where both branches meet' : '') {
  return { id, verdict: outcome, evidence: 'Reproduced against the change', value: 'Worth deciding', repairProposal };
}

let sessions = 0;

// A fixture host that returns the report fields a test chooses, as native Claude events. A resumed attempt continues the session it
// was asked to resume; a continued lead closes every pending finding unless told otherwise; a lead's dialogue turn maintains each.
// A launched one reports a host process, as a real runner does, and its proven termination.
function fakeAgent(options, { findings = [], probes = [], closures, positions, status = 'complete', session, dimensions = DIMENSIONS.code, calls, during, launched = false, threadTokens, applicability } = {}) {
  calls?.push(options);
  if (launched) options.onProcess(999999);
  fs.mkdirSync(options.artifacts, { recursive: true });
  // The request record beside the attempt folder names what the schema no longer binds: the request and the findings to close or answer.
  const request = JSON.parse(fs.readFileSync(path.join(options.artifacts, '..', 'request.json'), 'utf8'));
  const report = { requestId: request.id, status, coverage: dimensions.map(dimension => ({ dimension, evidence: 'Assessed the change' })), findings, probes, summary: 'Fixture report', toolFailure: '' };
  if (request.kind !== 'skeptic') {
    report.closures = request.continues && !request.dialogue ? closures ?? request.pendingClosures.map(finding => ({ id: finding.id, closed: true, evidence: 'The repair resolves it' })) : [];
    report.applicability = [];
    report.positions = request.dialogue ? positions ?? request.dialogue.findingIds.map(id => ({ id, position: 'maintain', evidence: 'The finding still holds' })) : [];
  }
  if (request.relevance) {
    report.coverage = [];
    report.closures = [];
    report.applicability = applicability ?? request.relevance.taskIds.map(id => ({ id, outcome: 'preserve', evidence: 'The changed description does not alter the assessed behavior' }));
  }
  const actual = options.session ?? session ?? `session-${++sessions}`;
  const events = options.host === 'codex'
    ? [{ id: 2, result: { thread: { id: actual }, model: options.model } }, { method: 'item/completed', params: { threadId: actual, item: { type: 'agentMessage', text: JSON.stringify(report) } } }, { method: 'turn/completed', params: { threadId: actual, turn: { status: 'completed' } } }]
    : [{ type: 'assistant', session_id: actual, message: { model: options.model, content: [] } }, { type: 'result', session_id: actual, subtype: 'success', is_error: false, structured_output: report }];
  fs.writeFileSync(path.join(options.artifacts, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n');
  during?.(options);
  return { host: options.host, model: options.model, effort: options.effort, session: actual, attributionVerified: true, status: 'complete', output: report, tokens: 0, ...(threadTokens === undefined ? {} : { threadTokens }), ...(launched ? { exit: { descendantsReclaimed: true } } : {}) };
}

// A committed project with an uncommitted change, and a run whose operations go through the actual runtime boundary.
function fixture(t, tasks = [{ id: 'task', title: 'Work', agreement: { source: 'User', outcome: 'Change both paths correctly' } }]) {
  const parent = path.resolve(__dirname, '../../.tmp/resume-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'case-'));
  git(root, ['init', '--quiet']);
  fs.writeFileSync(path.join(root, 'subject.txt'), 'before\r\n');
  fs.writeFileSync(path.join(root, 'README.md'), '# Project\r\n');
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Nightshift fixture', '-c', 'user.email=a.stenlund@gmail.com', 'commit', '--quiet', '-m', 'test(fixture): establish resume baseline']);
  const baseSha = git(root, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(root, 'subject.txt'), 'after\r\n');
  const store = new RunStore(root, { create: true });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  store.create({ mechanism: fixtureContinuation(), objective: 'Deliver the accepted change', authority: 'User agreed the scope', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks });
  const base = { baseSha, requirements: 'Change both paths correctly', rules: 'Do not mutate reviewed inputs.' };
  const act = (request, overrides) => executeWithFixtureController(root, { actor, revision: store.read().revision, taskId: 'task', ...request }, overrides);
  const receipt = result => path.relative(root, result.receiptFile).split(path.sep).join('/');
  const dispatch = (review, agent = {}, taskId = 'task') => act({ action: 'dispatch', taskId, review: { ...base, ...review } }, { runAgent: options => fakeAgent(options, agent) });
  const task = (id = 'task') => store.read().tasks.find(item => item.id === id);
  const brief = (id = 'task') => obligationBrief(store.read()).next.find(item => item.id === id);
  const check = (taskId = 'task') => act({ action: 'check', taskId, check: { name: 'Fixture check', executable: process.execPath, args: ['--version'], paths: ['subject.txt'] } });
  return { root, store, base, act, receipt, dispatch, task, brief, check };
}

// A fresh lead raises findings, important unless `severities` names another severity for an id, and a fresh skeptic confirms them with
// a repair proposal.
async function raise(f, ids = ['boundary'], severities = {}) {
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: ids.map(id => finding(id, severities[id])) });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const findings = f.task().findings.filter(item => item.raisedBy.requestId === lead.receipt.requestId);
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings }, { findings: findings.map(item => verdict(item.id)) });
  for (const item of findings) await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: item.id });
  return { lead, skeptic, findings };
}

// A fresh lead raises findings, a fresh skeptic confirms them with a repair proposal, and the controller repairs them.
async function raiseAndRepair(f, ids, severities) {
  const raised = await raise(f, ids, severities);
  for (const item of raised.findings) await f.act({ action: 'dispose', findingId: item.id, disposition: 'implement', reason: 'Required outcome', obligation: { classification: 'required', basis: 'The accepted outcome' } });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: raised.findings.map(item => item.id) });
  await f.check();
  return raised;
}

module.exports = { COUNTERPART, LEAD, NESTED_DOC, actor, fakeAgent, finding, fixture, git, raise, raiseAndRepair, verdict, withoutChanges, writeNestedDoc };
