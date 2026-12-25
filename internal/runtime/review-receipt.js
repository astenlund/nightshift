'use strict';

// Admits what a reviewer returned: reads and validates its report, and reads the receipt saved from it against the assignment, the run
// record and the host's own result. The settled-record verdicts rest on this judgment, so tools/verdict-rule-pin.js pins this module.

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { commitmentsFor } = require('./lifecycle');
const { requireCondition, text } = require('./errors');
const { hash, privateInputsCurrent, projectFile } = require('./evidence');
const { boundedHostText } = require('./hosts');
const { currencyRefusal, receiptCurrency, validateLeadSurfaces, validateSurfaceAnswers } = require('./finding-scope');
const { codexModelContradiction, isAdmittedModel, roleFor } = require('./models');
const { forbiddenReviewSessions, recordKind } = require('./records');
const { relevanceBinding, validateRelevanceReport } = require('./relevance');
const { reviewModelDigest } = require('./review-model');
const { reportFromEntries } = require('./vibe-report');
const { lineageOf } = require('./workers');

const DIALOGUE_POSITIONS = Object.freeze(['maintain', 'revise', 'withdraw']);

function parseReport(output) {
  if (output !== null && typeof output === 'object') return output;
  text(output, 'review output');
  return JSON.parse(output.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, ''));
}

// issued marks a report already admitted by an earlier release, whose findings may predate surfaces; a new report must carry them.
function validateReport(report, request, { issued = false } = {}) {
  requireCondition(report?.requestId === request.id && ['complete', 'incomplete'].includes(report.status), 'wrong-result', 'Report is missing its request identity or completion status');
  requireCondition(typeof report.toolFailure === 'string', 'invalid-result', 'Report lacks its toolFailure statement');
  // A reviewer whose own tools failed has not assessed, whatever its status says, so this comes before every content check: the
  // attempt then fails naming the reported failure, and the next candidate is tried.
  requireCondition(!report.toolFailure.trim(), 'reviewer-tools-unavailable', `The reviewer reported that its tools failed: ${boundedHostText(report.toolFailure)}`);
  requireCondition(Array.isArray(report.findings) && Array.isArray(report.coverage), 'invalid-result', 'Report lacks findings or coverage');
  // The schema admits closures and positions on every lead report, so a dispatch that asked for neither refuses any entry.
  requireCondition((report.closures === undefined || Array.isArray(report.closures)) && (report.positions === undefined || Array.isArray(report.positions)), 'invalid-result', 'Closures and positions are arrays when present');
  requireCondition(report.applicability === undefined || Array.isArray(report.applicability), 'invalid-result', 'Applicability answers are an array');
  requireCondition(request.relevance || !(report.applicability ?? []).length, 'invalid-result', 'Applicability answers belong to relevance only');
  const continuedLead = request.kind !== 'skeptic' && Boolean(request.continues) && !request.dialogue && !request.relevance;
  const leadDialogue = request.kind !== 'skeptic' && Boolean(request.dialogue);
  requireCondition(continuedLead || !(report.closures ?? []).length, 'invalid-result', 'Closures belong to a continued lead report only');
  requireCondition(leadDialogue || !(report.positions ?? []).length, 'invalid-result', 'Positions belong to a dialogue reply only');
  text(report.summary, 'report.summary');
  requireCondition(report.probes === undefined || Array.isArray(report.probes), 'invalid-probe', 'Requested probes must be an array');
  requireCondition(!report.probes?.length || report.status === 'incomplete', 'incomplete-evidence', 'An assessment needing probe evidence must remain incomplete');
  const probeIds = new Set();
  for (const probe of report.probes ?? []) {
    text(probe.id, 'probe.id');
    text(probe.purpose, 'probe.purpose');
    requireCondition(!probeIds.has(probe.id), 'duplicate-probe', 'Probe identities must be unique within the assignment');
    probeIds.add(probe.id);
  }
  const ids = new Set();
  for (const finding of report.findings) {
    text(finding.id, 'finding.id');
    text(finding.evidence, 'finding.evidence');
    requireCondition(!ids.has(finding.id), 'duplicate-finding', 'Report repeats a finding identity');
    ids.add(finding.id);
    if (request.kind === 'skeptic') {
      requireCondition(['confirmed', 'refuted', 'unverified'].includes(finding.verdict), 'invalid-verdict', 'Invalid skeptic verdict');
      text(finding.value, 'finding.value');
      // Every confirmed verdict carries the approach a repair would take, whatever the skeptic recommends about implementing it.
      if (finding.verdict === 'confirmed') text(finding.repairProposal, 'finding.repairProposal');
      const assigned = request.findings.find(item => item.id === finding.id);
      if (assigned) validateSurfaceAnswers(assigned.surfaces ?? [], finding);
    } else {
      text(finding.consequence, 'finding.consequence');
      requireCondition(['critical', 'important', 'minor'].includes(finding.severity) && typeof finding.required === 'boolean', 'invalid-finding', 'Finding needs severity and obligation assessment');
      if (!issued || finding.surfaces !== undefined || finding.basis !== undefined) validateLeadSurfaces(finding);
    }
  }
  if (request.kind === 'skeptic') requireCondition(request.findings.length === ids.size && request.findings.every(finding => ids.has(finding.id)), 'missing-validation', 'Skeptic must evaluate every assigned finding exactly once');
  else if (request.relevance) validateRelevanceReport(report, request);
  else if (request.dialogue) validatePositions(report, request);
  else {
    if (request.continues) validateClosures(report, request);
    if (report.status === 'complete') requireCondition(request.dimensions.every(dimension => report.coverage.some(item => item.dimension === dimension && typeof item.evidence === 'string' && item.evidence.trim())), 'partial-coverage', 'Complete review must cover every dimension with evidence');
  }
  return report;
}

// The id under which a report gives the remaining problem of a repair: the local id of the repaired finding, or its full id when that
// local id also names another repaired finding, as its local or its full id, so that one finding never answers for two.
function remainingId(finding, repaired) {
  return repaired.some(other => other.id !== finding.id && [other.id, other.localId].includes(finding.localId)) ? finding.id : finding.localId;
}

// A continued lead reports exactly one closure per finding of its reviewer pending closure when it was dispatched. A finding it does not
// close is reported again in a complete report under the id for its remaining problem, so that problem is itself a finding.
function validateClosures(report, request) {
  const pending = request.pendingClosures ?? [];
  requireCondition(Array.isArray(report.closures) && report.closures.length === pending.length, 'missing-closure', 'A continued lead reports exactly one closure per finding pending closure');
  const repaired = pending.filter(item => !item.inputsChanged);
  const named = new Set();
  for (const closure of report.closures) {
    const finding = pending.find(item => item.id === closure?.id);
    requireCondition(finding && !named.has(closure.id), 'missing-closure', 'Closures name each finding pending closure exactly once');
    named.add(closure.id);
    requireCondition(typeof closure.closed === 'boolean', 'invalid-closure', 'A closure states whether the finding is closed');
    text(closure.evidence, 'closure.evidence');
    // A finding answered because its inputs changed before validation stays the record of its claim, so leaving it open repeats nothing.
    if (!closure.closed && report.status === 'complete' && !finding.inputsChanged) requireCondition(report.findings.some(item => item.id === remainingId(finding, repaired)), 'unmatched-closure', `A finding left open is reported again as finding ${remainingId(finding, repaired)}`);
  }
}

// A lead's dialogue turn answers each named finding once and raises no new findings; it is evidence, not an assessment.
function validatePositions(report, request) {
  const named = request.dialogue.findingIds;
  requireCondition(report.findings.length === 0, 'invalid-dialogue-reply', 'A dialogue reply raises no findings');
  requireCondition(Array.isArray(report.positions) && report.positions.length === named.length, 'missing-position', 'A dialogue reply answers every named finding');
  const answered = new Set();
  for (const position of report.positions) {
    requireCondition(named.includes(position?.id) && !answered.has(position.id), 'missing-position', 'A dialogue reply answers each named finding exactly once');
    answered.add(position.id);
    requireCondition(DIALOGUE_POSITIONS.includes(position.position), 'invalid-position', `A dialogue position is one of ${DIALOGUE_POSITIONS.join(', ')}`);
    text(position.evidence, 'position.evidence');
  }
}

// The coverage evidence a receipt keeps, one line per assessed dimension.
function coverageText(report) {
  return report.coverage.map(item => `${item.dimension}: ${item.evidence}`).join('\n');
}

// A Vibe receipt's session, outcome and model rest on exactly the files its attributionEvidence lists: the attempt's export.json and
// the runtime state of every generation in its session journal, each still holding its recorded hash. Returns the report taken from
// the events by the launcher's rule.
function vibeReceiptOutput(root, receipt, events) {
  const evidence = receipt.attributionEvidence;
  requireCondition(Array.isArray(evidence) && evidence.length > 0 && evidence.every(item => typeof item?.path === 'string' && typeof item.sha256 === 'string'), 'unattributed-review', 'A Vibe receipt lists the files that attribute it');
  const exportDirectory = `${path.posix.dirname(receipt.eventFile)}/vibe`;
  const exportPath = `${exportDirectory}/export.json`;
  const generationsPrefix = `${exportDirectory}/session/generations/`;
  const stateSuffix = '/runtime-state.json';
  const isState = file => file.startsWith(generationsPrefix) && file.endsWith(stateSuffix) && /^[0-9A-Za-z_-]+$/.test(file.slice(generationsPrefix.length, -stateSuffix.length));
  const listed = evidence.map(item => item.path);
  requireCondition(new Set(listed).size === listed.length && listed.includes(exportPath) && listed.every(file => file === exportPath || isState(file)), 'unattributed-review', 'A Vibe receipt lists its attempt\'s export.json and journal runtime states, and nothing else');
  const generations = projectFile(root, `${exportDirectory}/session/generations`);
  const present = fs.existsSync(generations) ? fs.readdirSync(generations).map(generation => `${exportDirectory}/session/generations/${generation}/runtime-state.json`) : [];
  const states = listed.filter(file => file !== exportPath);
  requireCondition(states.length > 0 && present.every(file => states.includes(file)), 'unattributed-review', 'A Vibe receipt lists every generation of its session journal');
  for (const item of evidence) requireCondition(hash(fs.readFileSync(projectFile(root, item.path))) === item.sha256, 'changed-result', `Vibe attribution evidence changed after collection: ${item.path}`);
  const summary = JSON.parse(fs.readFileSync(projectFile(root, exportPath), 'utf8'));
  requireCondition(summary?.session_id === receipt.session && summary.outcome === 'finished', 'unattributed-review', 'Vibe export does not match the reviewer receipt');
  requireCondition(states.every(file => JSON.parse(fs.readFileSync(projectFile(root, file), 'utf8'))?.session_metadata?.active_model === receipt.model), 'unattributed-review', 'Vibe journal does not name the receipt\'s model in every generation');

  return reportFromEntries(events);
}

// scopesFor gives the scopes of the findings this read concerns; null skips the input comparison, as a probe's own currency follows
// its declared files. The receipt's provenance and commitment checks apply either way.
function readReceipt(root, relative, state, taskId, { scopesFor = () => [] } = {}) {
  requireCondition(relative.startsWith('.nightshift/runs/reviews/'), 'invalid-receipt', 'Review receipt must belong to this project run');
  const receipt = JSON.parse(fs.readFileSync(projectFile(root, relative), 'utf8'));
  const assignmentFile = path.posix.join(path.posix.dirname(relative), 'request.json');
  const assignment = JSON.parse(fs.readFileSync(projectFile(root, assignmentFile), 'utf8'));
  requireCondition(assignment.id === receipt.requestId && assignment.runId === receipt.runId && assignment.taskId === receipt.taskId && assignment.kind === receipt.kind && isDeepStrictEqual(assignment.snapshot, receipt.snapshot) && isDeepStrictEqual(assignment.contextSnapshot, receipt.contextSnapshot) && isDeepStrictEqual(assignment.coveredTaskIds, receipt.coveredTaskIds), 'changed-assignment', 'Receipt no longer matches the saved dispatch assignment and inputs');
  requireCondition(isDeepStrictEqual(assignment.resources ?? null, receipt.resources ?? null), 'changed-assignment', 'Receipt resource binding does not match its immutable assignment');
  requireCondition(isDeepStrictEqual(assignment.reviewModel, receipt.reviewModel), 'changed-assignment', 'Receipt review model differs from its assignment');
  // Assignments from earlier releases carry no continuation fields and read as fresh dispatches of their own lineage.
  requireCondition(isDeepStrictEqual(assignment.continues ?? null, receipt.continues ?? null) && lineageOf(assignment) === lineageOf(receipt) && isDeepStrictEqual(assignment.dialogue ?? null, receipt.dialogue ?? null), 'changed-assignment', 'Receipt continuation differs from its immutable assignment');
  requireCondition(receipt.continues?.kind !== 'resumed' || receipt.session === receipt.continues.session, 'unattributed-review', 'A resumed receipt must come from the session it resumed');
  if (state.workers) {
    const worker = state.workers.find(candidate => candidate.id === receipt.requestId);
    requireCondition(worker?.snapshotDigest === receipt.snapshot.digest && worker.taskId === taskId && isDeepStrictEqual(worker.coveredTaskIds, receipt.coveredTaskIds), 'changed-assignment', 'Receipt differs from the controller-owned dispatch record');
    requireCondition(isDeepStrictEqual(worker.resources ?? null, receipt.resources ?? null), 'changed-assignment', 'Receipt differs from the worker resource binding');
    requireCondition(worker.reviewModelDigest === (receipt.reviewModel ? reviewModelDigest(receipt.reviewModel) : undefined), 'changed-assignment', 'Receipt review model differs from the registered assignment');
    requireCondition(isDeepStrictEqual(worker.controller ?? null, assignment.controller ?? null), 'changed-assignment', 'Receipt assignment changed its dispatch controller provenance');
    requireCondition(isDeepStrictEqual(worker.continues ?? null, receipt.continues ?? null) && lineageOf(worker) === lineageOf(receipt), 'changed-assignment', 'Receipt continuation differs from the controller-owned dispatch record');
    requireCondition(isDeepStrictEqual(worker.relevance ?? null, receipt.relevance ?? null), 'changed-assignment', 'Receipt relevance differs from its registered assignment');
    requireCondition(isDeepStrictEqual(worker.commitments, receipt.commitments) && isDeepStrictEqual(assignment.commitments, receipt.commitments), 'changed-assignment', 'Receipt differs from the commitments bound when it was dispatched');
    requireCondition(receipt.coveredTaskIds.every(id => state.tasks.some(task => task.id === id)), 'wrong-result', 'An assessment covers existing named tasks');
  }
  if (state.workers && (receipt.kind === 'skeptic' || receipt.dialogue)) requireCondition(receipt.coveredTaskIds.every(id => {
    const task = state.tasks.find(candidate => candidate.id === id);
    return task && isDeepStrictEqual(receipt.commitments?.[id], commitmentsFor([task])[id]);
  }), 'stale-commitments', 'Validation and dialogue evidence must match current accepted commitments');
  requireCondition(receipt.runId === state.id && receipt.taskId === taskId && receipt.session !== state.controller.session, 'wrong-result', 'Report belongs to another run, task or controller');
  requireCondition((receipt.recordKind ?? 'delivery') === recordKind(state) && (assignment.recordKind ?? 'delivery') === recordKind(state), 'wrong-result-kind', 'Report belongs to another runtime record kind');
  if (assignment.controller && isDeepStrictEqual(assignment.controller, state.controller)) requireCondition(!forbiddenReviewSessions(state).has(receipt.session), 'nonindependent-worker', 'A former controller cannot author a new independent assessment');
  requireCondition(hash(fs.readFileSync(projectFile(root, receipt.eventFile))) === receipt.eventHash, 'changed-result', 'Native host result changed after collection');
  requireCondition(isAdmittedModel(receipt.host, receipt.model, roleFor(receipt.kind)), 'invalid-receipt', `The receipt's model is not a strong reviewer admitted for the ${roleFor(receipt.kind)} role`);
  requireCondition(receipt.attributionVerified === true, 'invalid-receipt', 'Review attribution is invalid');
  if ((receipt.kind === 'skeptic' || receipt.dialogue) && scopesFor !== null) {
    const currency = receiptCurrency(root, receipt, scopesFor(receipt));
    requireCondition(currency.current, 'invalid-receipt', currencyRefusal('Validation or dialogue inputs', currency));
  }
  requireCondition(isDeepStrictEqual(relevanceBinding(assignment.relevance), receipt.relevance ?? null) && isDeepStrictEqual(assignment.retainedInputs ?? false, receipt.retainedInputs ?? false) && (assignment.retainedInputsReason ?? null) === (receipt.retainedInputsReason ?? null), 'changed-assignment', 'Receipt relevance or retained-input binding changed');
  if (receipt.retainedInputs === true) requireCondition(privateInputsCurrent(projectFile(root, path.posix.join(path.posix.dirname(relative), 'inputs')), receipt.contextSnapshot), 'changed-assignment', 'Retained original inputs no longer match their assignment');
  requireCondition(receipt.host === 'vibe' || receipt.attributionEvidence === undefined, 'unattributed-review', 'Only a Vibe receipt carries attributionEvidence');
  const events = fs.readFileSync(projectFile(root, receipt.eventFile), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  let output;
  if (receipt.host === 'vibe') output = vibeReceiptOutput(root, receipt, events);
  else if (receipt.host === 'claude') {
    const result = events.findLast(event => event.type === 'result');
    const authored = events.filter(event => event.type === 'assistant' && event.message?.model && event.message.model !== '<synthetic>');
    requireCondition(result?.session_id === receipt.session && result.subtype === 'success' && result.is_error === false && authored.length > 0 && authored.every(event => event.message.model === receipt.model && event.session_id === receipt.session), 'unattributed-review', 'Native Claude result does not match the reviewer receipt');
    output = result.structured_output ?? result.result;
  } else {
    requireCondition(events.some(event => event.result?.thread?.id === receipt.session && event.result.model === receipt.model) && events.some(event => event.method === 'turn/completed' && event.params.threadId === receipt.session && event.params.turn.status === 'completed') && !events.some(event => codexModelContradiction(event, receipt.session, receipt.model)), 'unattributed-review', 'Native Codex result does not match the reviewer receipt');
    output = events.findLast(event => event.method === 'item/completed' && event.params.threadId === receipt.session && event.params.item.type === 'agentMessage')?.params.item.text;
  }
  const report = parseReport(output);
  if (receipt.relevance) validateReport(report, assignment, { issued: true });
  requireCondition(isDeepStrictEqual(report.applicability ?? [], receipt.applicability ?? []), 'changed-result', 'Collected applicability differs from the native result');
  // Reports from earlier releases carry no toolFailure; one that names a tool failure never produced a receipt.
  requireCondition(typeof report.toolFailure !== 'string' || !report.toolFailure.trim(), 'changed-result', 'The native report names a tool failure, so it is not a usable assessment');
  requireCondition(report.requestId === receipt.requestId && report.status === receipt.status && isDeepStrictEqual(report.findings, receipt.findings) && isDeepStrictEqual(report.probes ?? [], receipt.probes) && isDeepStrictEqual(report.coverage.map(item => item.dimension), receipt.dimensions) && isDeepStrictEqual(report.closures ?? [], receipt.closures ?? []) && isDeepStrictEqual(report.positions ?? [], receipt.positions ?? []), 'changed-result', 'Collected assessment differs from the native host report');
  // A Vibe receipt's coverage evidence is checked too, as its import contract requires; earlier hosts keep their import rules.
  requireCondition(receipt.host !== 'vibe' || receipt.coverageEvidence === coverageText(report), 'changed-result', 'Collected coverage evidence differs from the native Vibe report');
  return receipt;
}

module.exports = { DIALOGUE_POSITIONS, coverageText, parseReport, readReceipt, remainingId, validateReport };
