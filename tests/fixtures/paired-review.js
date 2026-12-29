'use strict';

// Helpers that several runtime-paired-review test files share.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DIMENSIONS, obligationBrief, reviewGate } = require('../../internal/runtime/lifecycle');
const { runAgent } = require('../../internal/runtime/hosts');
const { readReceipt } = require('../../internal/runtime/review-receipt');
const { COUNTERPART, LEAD, actor, finding, fixture, verdict } = require('./review-run');

const PROBE = { id: 'evidence', purpose: 'Resolve missing evidence', executable: process.execPath, args: ['--version'], paths: [], timeoutMs: 10000, files: [] };
const FRESH = { kind: 'code', candidates: [LEAD] };

const gate = f => reviewGate(f.root, f.task(), f.store.read());
const refusal = promise => promise.then(() => null, error => error);
const dispatches = ways => ways.filter(way => way.operation === 'dispatch' && way.fields.review.kind !== 'skeptic').map(way => ({ resume: way.fields.review.resume, replaces: way.fields.review.replaces }));
const SURFACE = { path: 'subject.txt', location: 'The boundary' };
// A finding that names the subject alone, so that a change to another reviewed file leaves it open for validation.
const located = (id, severity) => ({ ...finding(id, severity), surfaces: [{ ...SURFACE, evidence: 'The branch at the boundary' }] });
const changeSubject = (f, content) => fs.writeFileSync(path.join(f.root, 'subject.txt'), content);

// The ways of the condition that holds the task's review.
function reviewWays(f) {
  return obligationBrief(f.store.read()).conditions.find(entry => entry.code === 'review-required' && entry.subject === 'task').ways;
}

async function reviewing(t) {
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  return f;
}

const imported = async (f, result) => {
  await f.act({ action: 'review', receipt: f.receipt(result) });
  return result;
};

// A host that fails after its launch, before its reviewer saved a report.
const failingHost = {
  runAgent: options => {
    options.onProcess(999999);
    throw Object.assign(new Error('Fixture host failed'), { code: 'unusable-review', descendantsReclaimed: true });
  },
};

// Runs the real host lookup where no program can be found, so the dispatch fails before any reviewer starts.
async function withoutPrograms(options) {
  const saved = process.env.PATH;
  process.env.PATH = '';
  try {
    return await runAgent(options);
  } finally {
    process.env.PATH = saved;
  }
}

// Makes a finished dispatch run again on a run that is bound to an installed release.
function runningOnBoundRun(f, dispatched) {
  f.store.update(actor, f.store.read().revision, 'fixture-bound-dispatch', state => {
    state.resourceMode = 'bound';
    state.resources = { schema: 1, store: fs.realpathSync.native(f.root), registration: 'a'.repeat(64), session: actor.session, identity: '4.1.0-' + 'b'.repeat(64) };
    state.executionResources = state.resources;
    Object.assign(state.workers.find(worker => worker.id === dispatched.receipt.requestId), { status: 'running', phase: 'launched' });
  });
}

// Removes the purpose of every continuation from the run, its saved assignments and its receipts, and the review kind and the dialogue mark
// from its workers, as release 4.0.1 wrote none of them.
function asEarlierRelease(f, change) {
  f.store.update(actor, f.store.read().revision, 'fixture-earlier-release', state => {
    change(state);
    const records = [...state.tasks, ...(state.closing?.docs ? [state.closing.docs] : [])];
    for (const saved of [...records.flatMap(record => record.reviews), ...state.workers]) if (saved.continues) delete saved.continues.purpose;
    for (const worker of state.workers) {
      delete worker.dialogue;
      delete worker.reviewKind;
    }
  });
  for (const worker of f.store.read().workers.filter(item => item.continues)) {
    for (const name of ['request.json', 'receipt.json']) {
      const file = path.join(f.root, '.nightshift/runs/reviews', worker.id, name);
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      delete saved.continues.purpose;
      fs.writeFileSync(file, JSON.stringify(saved, null, 2));
    }
  }
}

// The purpose that the runtime reads from the saved report of a resumed dispatch.
const savedPurpose = (f, result, taskId) => {
  const { continues } = readReceipt(f.root, f.receipt(result), f.store.read(), taskId, { scopesFor: null });
  return { kind: continues.kind, purpose: continues.purpose };
};

// Has a skeptic judge the open findings of the task, or with `again` those already disposed for repair, then disposes each.
async function settle(f, disposition, { again = false } = {}) {
  const open = f.task().findings.filter(item => (again ? item.disposition === 'implement' && !item.repaired : !item.disposition));
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: open }, { findings: open.map(item => ({ ...verdict(item.id), surfaces: item.surfaces.map(({ path: file, location }) => ({ path: file, location, verdict: 'confirmed', evidence: 'Reproduced there' })) })) });
  for (const item of open) {
    await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: item.id });
    await f.act({ action: 'dispose', findingId: item.id, disposition, reason: 'Decided', obligation: { classification: 'optional', basis: 'The accepted outcome' } });
  }
  return open;
}

// Has the system refuse to read one saved file, given by the end of its path, while it runs the given work.
function withoutFile(t, refusedPath, work) {
  const read = fs.readFileSync;
  let refused = 0;
  const mocked = t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (!String(file).replaceAll('\\', '/').endsWith(refusedPath)) return read(file, ...rest);
    refused++;
    throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY', syscall: 'open' });
  });
  try {
    const result = work();
    assert.ok(refused > 0, 'Fixture precondition: the file is read');

    return result;
  } finally {
    mocked.mock.restore();
  }
}

// A run whose reviewer selected a file that Git ignores and raised a finding on it, which the controller repaired.
async function ignoredFileRepaired(t) {
  const f = await reviewing(t);
  const file = 'ignored.txt';
  fs.writeFileSync(path.join(f.root, '.git/info/exclude'), `${file}\n`);
  const write = content => fs.writeFileSync(path.join(f.root, file), content);
  write('An ignored input\n');
  const raising = { findings: [{ ...finding('ignored'), surfaces: [{ path: file, location: 'The note', evidence: 'The note is wrong' }] }] };
  const lead = await imported(f, await f.dispatch({ ...FRESH, artifactPaths: [file] }, raising));
  const [claim] = await settle(f, 'implement');
  write('A corrected input\n');
  await f.act({ action: 'repair', findingIds: [claim.id] });
  return { f, file, write, lead, holds: ({ receipt }) => receipt.contextSnapshot.files.some(entry => entry.path === file) };
}

// A complete delivery whose README then gains a tracked entry, with the operations of its closing docs reviews.
async function finished(t, { complete = true } = {}) {
  const f = await reviewing(t);
  const docs = (review, agent = {}, taskId = '#closing') => f.dispatch({ kind: 'docs', candidates: [LEAD], ...review }, { dimensions: DIMENSIONS.docs, ...agent }, taskId);
  const record = async (result, taskId = '#closing') => {
    await f.act({ action: 'review', taskId, receipt: f.receipt(result) });
    return result;
  };
  const editReadme = content => fs.writeFileSync(path.join(f.root, 'README.md'), content);
  const outcome = async () => (await f.act({ action: 'status' })).handoverOutcome;
  const closing = () => f.store.read().closing.docs;
  const repairClosing = async (content, repaired = null) => {
    const open = closing().findings.filter(item => !item.disposition);
    const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings: open }, { findings: open.map(item => verdict(item.id)) }, '#closing');
    for (const item of open) {
      await f.act({ action: 'validate', taskId: '#closing', receipt: f.receipt(skeptic), findingId: item.id });
      await f.act({ action: 'dispose', taskId: '#closing', findingId: item.id, disposition: 'implement', reason: 'Decided', obligation: { classification: 'required', basis: 'Accurate tracking' } });
    }
    editReadme(content);
    await f.act({ action: 'repair', taskId: '#closing', findingIds: open.filter(item => !repaired || repaired.includes(item.localId)).map(item => item.id) });
    return open;
  };
  await imported(f, await f.dispatch(FRESH));
  await f.act({ action: 'advance' });
  await record(await docs({}, {}, 'task'), 'task');
  await f.act({ action: 'advance' });
  await f.act({ action: 'advance', evidence: 'Documented' });
  await f.act({ action: 'retrospective', evidence: 'Retrospective recorded' });
  await f.act({ action: 'triage', evidence: 'Follow-ups triaged' });
  if (complete) await f.act({ action: 'complete' });
  editReadme('# Project\r\n\r\nA tracked entry.\r\n');

  return { f, docs, record, editReadme, outcome, closing, repairClosing };
}

// The contents that the cache of review inputs holds.
function cachedContents(f) {
  const cache = new (require('node:sqlite').DatabaseSync)(path.join(f.root, require('../../internal/runtime/review-inputs').CACHE_PATH), { readOnly: true });
  try {
    return cache.prepare('SELECT body FROM inputs').all().flatMap(({ body }) => JSON.parse(body)).map(({ content }) => Buffer.from(content ?? '', 'base64').toString('utf8'));
  } finally {
    cache.close();
  }
}

// The review of a run with a documentation gate waits for its probe, whose evidence is recorded. Its reviewer received an ignored root
// Markdown file by selection, and a code review does not count a change to such a file.
async function probedWithIgnoredReport(t) {
  const f = await reviewing(t);
  f.store.update(actor, f.store.read().revision, 'fixture-docs-gate', state => { state.docsGate = true; });
  const write = content => fs.writeFileSync(path.join(f.root, 'report.md'), content);
  fs.writeFileSync(path.join(f.root, '.git/info/exclude'), 'report.md\n');
  write('A report with test values\n');
  const asking = await imported(f, await f.dispatch({ ...FRESH, artifactPaths: ['report.md'] }, { status: 'incomplete', probes: [PROBE] }));
  await f.act({ action: 'probe', receipt: f.receipt(asking), probeId: PROBE.id });
  return { f, write, resume: { kind: 'code', resume: asking.receipt.requestId }, holds: ({ receipt }) => receipt.contextSnapshot.files.some(file => file.path === 'report.md') };
}

module.exports = { PROBE, FRESH, gate, refusal, dispatches, located, changeSubject, reviewWays, reviewing, imported, failingHost, withoutPrograms, runningOnBoundRun, asEarlierRelease, savedPurpose, settle, withoutFile, ignoredFileRepaired, finished, cachedContents, probedWithIgnoredReport };
