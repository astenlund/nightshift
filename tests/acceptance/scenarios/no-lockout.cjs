'use strict';

// Acceptance evidence, "No lockout" (commitments 5 and 7): stores that hold many settled records, a body over 64 MiB or lost evidence
// still reach a handover or a close.

const path = require('node:path');
const contract = require('../v4-contract.cjs');
const { LORE, closeRecord, handoverRequest, outcome, revision, settledDelivery } = require('./common.cjs');

const LARGE = 64 * 1024 * 1024 + 1024 * 1024;
const CHECK = { name: 'unit', executable: process.execPath, args: ['--version'], paths: ['src.js'] };

async function begin(context) {
  await context.api.setup();
  await context.api.hook('owner', 'SessionStart');
}

const act = async (context, label, request) => context.must(label, async () => context.api.runtime('owner', { ...request, revision: await revision(context, 'owner') }));

// The next step after a step whose brief names the run's revision. After a large snapshot, a status read costs minutes on 3.3.x, so
// the step takes its revision from the brief before it instead of reading status again.
function after(context, label, previous, request) {
  if (!Number.isSafeInteger(previous?.revision)) throw new Error(`The brief before ${label} names no revision`);

  return context.must(label, () => context.api.runtime('owner', { ...request, revision: previous.revision }));
}

// What one traced operation read of the evidence that existed before it: the identities it asked for among the bodies stored before
// it started, and its reads that scan every body, with its outcome and the number of statements the trace captured.
async function traced(context, label, operation) {
  const file = path.join(context.work, `${label.split(' ').join('-')}.trace.jsonl`);
  const existing = new Set(context.api.evidence.rows().map(row => row.id));
  context.api.traceSql(file);
  const result = await context.step(label, operation);
  context.api.traceSql(null);
  const trace = context.api.readTrace(file);

  return { outcome: outcome(result), statements: trace.statements, earlierRead: trace.evidenceIds.filter(id => existing.has(id)), scans: trace.evidenceScans, ids: trace.evidenceIds };
}

const tracedHandover = (context, label) => traced(context, label, () => context.api.runtime('owner', handoverRequest(context.api, { tasks: LORE, objective: label })));

// Carries the run that a traced handover created to completion with its report delivered.
async function settle(context, label) {
  await act(context, `${label}: start`, { action: 'start-task', taskId: 'reflect' });
  await act(context, `${label}: advance`, { action: 'advance', taskId: 'reflect', evidence: 'No instruction proposal is worth making' });
  await act(context, `${label}: retrospective`, { action: 'retrospective', evidence: 'Nothing to change' });
  const report = `.nightshift/runs/reports/${label}.md`;
  context.api.write(report, `# ${label}\n\nNothing to change.\n`);
  await act(context, `${label}: report`, { action: 'report', path: report });
  await act(context, `${label}: report delivered`, { action: 'report-delivered', authority: 'User: "thanks"' });
  await act(context, `${label}: triage`, { action: 'triage', evidence: 'No follow-ups' });
  await act(context, `${label}: complete`, { action: 'complete' });
}

// Two settled records, a traced handover, then three more settled records and another traced handover. Commitment 5 saves each
// record's verdict in its completion write, so a later handover reads no evidence of a record that existed before it started.
async function manySettled(context) {
  await begin(context);
  for (const label of ['first', 'second']) await settledDelivery(context, 'owner', label);
  const earlier = await tracedHandover(context, 'earlier handover');
  context.fact('earlier', earlier);
  if (earlier.outcome.ok) await settle(context, 'earlier handover');
  for (const label of ['third', 'fourth', 'fifth']) await settledDelivery(context, 'owner', label);
  context.fact('later', await tracedHandover(context, 'later handover'));
}

// Two differently named checks of two files, so a stopped delivery holds two current snapshots that the same judgment needs.
const UNIT = CHECK;
const LINT = { name: 'lint', executable: process.execPath, args: ['--version'], paths: ['README.md'] };

// A stopped delivery with the two current snapshots, closed through the administrative close, which must judge the record, since it was
// never judged at completion. With `grow`, the unit check's snapshot, recorded before the lint check's, is larger than 64 MiB: the
// runtime records it as the snapshot of a very large project, through the adapter's `evidence.large`, so the body is valid JSON whose
// identity matches its bytes, as the body that a real writer stores. Neither recency nor the check's name can single out the large
// body: both snapshots are latest of their name, and the large one is the older. The trace covers the close, so the case can also see
// whether the close looked the body up.
async function closedStopped(context, grow) {
  const { api, fact } = context;
  await begin(context);
  const created = await context.must('handover', () => api.runtime('owner', handoverRequest(api)));
  await act(context, 'start', { action: 'start-task', taskId: 'work' });
  api.write('src.js', 'module.exports = 2;\n');
  const large = grow ? api.evidence.large(UNIT.paths, LARGE) : null;
  const unitChecked = await act(context, 'unit check', { action: 'check', taskId: 'work', check: UNIT });
  large?.stop();
  const lintChecked = await after(context, 'lint check', unitChecked, { action: 'check', taskId: 'work', check: LINT });
  await after(context, 'stop', lintChecked, { action: 'stop', kind: 'user-stop', reason: 'User: "stop here"' });
  const unit = api.evidence.snapshotsOf('src.js').at(-1);
  const lint = api.evidence.snapshotsOf('README.md').at(-1);
  if (!unit || !lint || unit === lint) throw new Error(`Expected two distinct check snapshots, found ${JSON.stringify({ unit, lint })}`);
  fact('snapshots', { unit, lint });
  fact('unitIntact', api.evidence.intact(unit));
  fact('largest', Math.max(...api.evidence.rows().map(row => row.size)));
  const file = path.join(context.work, 'close.trace.jsonl');
  api.traceSql(file);
  const closed = await closeRecord(context, 'owner', created.id);
  api.traceSql(null);
  fact('close', { ...closed, lost: contract.lostIds(closed.closure) });
  fact('largeReached', api.readTrace(file).evidenceIds.includes(unit));
  fact('handover', outcome(await context.step('handover after close', () => api.runtime('owner', handoverRequest(api)))));
}

const largeStopped = context => closedStopped(context, true);
const intactStopped = context => closedStopped(context, false);

// A completed delivery whose superseded check snapshot is over 64 MiB, a body that no judgment needs, since the latest snapshot
// replaced it. As in the bug that .nightshift/BUGS.md records, an earlier snapshot of a very large project is over the bound and the
// later one is small: the runtime records the first check's snapshot through the adapter's `evidence.large` and the second as usual.
// The trace covers the next handover, so the case can see that no judgment reached the body.
async function largeSuperseded(context) {
  const { api, fact } = context;
  await begin(context);
  await context.must('handover', () => api.runtime('owner', handoverRequest(api, { tasks: LORE, objective: 'Large evidence' })));
  await act(context, 'start', { action: 'start-task', taskId: 'reflect' });
  const grown = api.evidence.large(CHECK.paths, LARGE);
  const first = await act(context, 'first check', { action: 'check', taskId: 'reflect', check: CHECK });
  grown.stop();
  api.write('src.js', 'module.exports = 2;\n');
  await after(context, 'second check', first, { action: 'check', taskId: 'reflect', check: CHECK });
  await act(context, 'advance', { action: 'advance', taskId: 'reflect', evidence: 'No instruction proposal is worth making' });
  await act(context, 'retrospective', { action: 'retrospective', evidence: 'Nothing to change' });
  api.write('.nightshift/runs/reports/large.md', '# Large evidence\n\nNothing to change.\n');
  await act(context, 'report', { action: 'report', path: '.nightshift/runs/reports/large.md' });
  await act(context, 'report delivered', { action: 'report-delivered', authority: 'User: "thanks"' });
  await act(context, 'triage', { action: 'triage', evidence: 'No follow-ups' });
  await act(context, 'complete', { action: 'complete' });
  const snapshots = api.evidence.snapshotsOf('src.js');
  if (snapshots.length < 2) throw new Error(`Expected two check snapshots of src.js, found ${snapshots.length}`);
  const large = snapshots.at(-2);
  fact('largeIntact', api.evidence.intact(large));
  fact('largest', Math.max(...api.evidence.rows().map(row => row.size)));
  const file = path.join(context.work, 'large.trace.jsonl');
  api.traceSql(file);
  fact('handover', outcome(await context.step('next handover', () => api.runtime('owner', handoverRequest(api)))));
  api.traceSql(null);
  const trace = api.readTrace(file);
  fact('largeReached', trace.evidenceIds.includes(large));
  // A read that names no body, such as a scan of every body for its JSON shape, reaches the large one too.
  fact('scans', trace.evidenceScans);
}

// A stopped delivery whose latest check snapshot was lost can still be closed, and the closed record names what was lost.
async function lostEvidence(context) {
  const { api, fact } = context;
  await begin(context);
  const created = await context.must('handover', () => api.runtime('owner', handoverRequest(api)));
  await act(context, 'start', { action: 'start-task', taskId: 'work' });
  api.write('src.js', 'module.exports = 2;\n');
  await act(context, 'check', { action: 'check', taskId: 'work', check: CHECK });
  await act(context, 'stop', { action: 'stop', kind: 'user-stop', reason: 'User: "stop here"' });
  const snapshots = api.evidence.snapshotsOf('src.js');
  if (snapshots.length === 0) throw new Error('No check snapshot was stored to lose');
  const lost = snapshots.at(-1);
  api.evidence.lose(lost);
  fact('lostId', lost);
  const closed = await closeRecord(context, 'owner', created.id);
  fact('close', { ...closed, lost: contract.lostIds(closed.closure) });
  fact('handover', outcome(await context.step('handover after close', () => api.runtime('owner', handoverRequest(api)))));
}

module.exports = { intactStopped, largeStopped, largeSuperseded, lostEvidence, manySettled };
