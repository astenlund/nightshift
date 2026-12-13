'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { DIMENSIONS, commitmentsFor, latestChecks } = require('./lifecycle');
const { requireCondition, safeDirectory, text } = require('./store');
const { privateInputsCurrent, fileIdentity, fileSha256, fresh, freshAll, hash, inventorySnapshot, projectFile, snapshot } = require('./evidence');
const { boundedHostText, codexModelContradiction, runAgent } = require('./hosts');
const { writeJson, writeText } = require('./artifacts');
const { PROBE_TIMEOUT_CAP_MS, PROBE_TIMEOUT_FLOOR_MS, loadProbeEvidence } = require('./probes');
const { claimSurfaces, currencyRefusal, receiptCurrency, validateLeadSurfaces, validateSurfaceAnswers } = require('./finding-scope');
const { createPrivateCopyDirectory, isPrivateCopyDirectory } = require('./copies');
const { continuesRecord, lineageOf } = require('./continuation');
const { workerEnvironment } = require('../releases/entry');
const { timeLeft } = require('./limits');
const { isAdmittedModel, requireAdmittedModel, requirePermittedEffort, roleFor } = require('./models');
const vibe = require('./vibe');
const { validateRelevanceRequest, validateRelevanceReport, relevancePrompt, relevanceBinding } = require('./relevance');
const { reviewModelBrief, reviewModelDigest } = require('./review-model');

const DEFAULT_REVIEW_TIMEOUT_MS = 900000;
// Failures that end a dispatch at once rather than passing to the next candidate.
const DISPATCH_ABORTING_FAILURES = Object.freeze(['review-input-drift', 'snapshot-drift', 'unsafe-path', 'inventory-failed', 'file-identity-unavailable', 'conflicting-review-paths', 'invalid-review-paths', 'resource-limit', 'operation-time-limit', 'termination-unverified']);
// Failures that do not concern a resumed session, which keep their own codes when a resume fails.
const SESSION_INDEPENDENT_FAILURES = Object.freeze([...DISPATCH_ABORTING_FAILURES, 'nonindependent-worker', 'host-start-failed']);
const PROBE_TIMEOUT_RULE = `timeoutMs is in milliseconds, from ${PROBE_TIMEOUT_FLOOR_MS} to ${PROBE_TIMEOUT_CAP_MS}; allow for the command's full expected duration.`;
// The seeded-defect suite grades planted severities by this rubric, so a change to it changes what the suite measures.
const SEVERITY_RUBRIC = 'Severity rubric. Critical: the defect loses or corrupts data or state, breaks a security or authority boundary, or lets a gate pass that should refuse. Important: the defect gives wrong behavior on a path the agreed outcome covers, or breaks a stated requirement, without the critical consequences. Minor: the defect is real but leaves agreed behavior intact, such as a misleading message or a missed simplification. In documentation and specs, behavior is what the text tells its reader. A harm that the system corrects on its own or that the user recovers from without help ranks below the same harm left permanent: a defect whose only consequence is such a harm with a slight effect while it lasts, such as a stale view that the next refresh or poll corrects or a confusing notification beside correct stored state, is minor however reachable its trigger is, and one that keeps agreed behavior from happening for a substantial time before it recovers ranks by that disruption, below permanent loss of stored state or data. A defect that breaks a stated requirement is still at least important. Rate the consequence the evidence shows, not the worst one imaginable.';
// How much of a recorded check's output an assessment receives: the end, where test runners print their totals.
const CHECK_OUTPUT_TAIL = 2000;
// How many failures after a reproduction's first it lists: the failure a controller confirmed is normally among the first few of a
// series, and later repair attempts would otherwise grow every prompt of the run without bound.
const LATER_FAILURES = 3;
const TOOL_FAILURE_RULE = 'toolFailure is empty when your tools worked or you worked around a failure. When a failure of your own tools kept you from reading or inspecting what your assessment needed, name the tool and the error it returned there; the controller then gives the assessment to another reviewer. A deciding check that your read-only tools cannot run by design is a probe request, not a tool failure.';

const DIMENSION_BRIEFS = Object.freeze({
  'intent-scope-acceptance': 'Does the spec express the desired outcome, consequential behavior, boundaries and evidence of success?',
  'soundness-integration': 'Can the approach satisfy the commitments in the actual project and operating environment, with real dependencies and assumptions?',
  'failure-safety-recovery': 'Are consequential failure outcomes, trust/data boundaries, concurrency and recovery expectations understood?',
  'clarity-consistency-proportionality': 'Are commitments and important reasoning understandable without contradictions, missing decisions or unnecessary prescription?',
  'requirements-ux': 'Does the flow fulfill agreed behavior and constraints, with usable and understandable interactions and relevant accessibility?',
  'correctness-integration': 'Does it work through normal, boundary, concurrent and failure cases, including callers, state transitions, wiring and sibling paths?',
  'security-data-safety': 'Are permissions, trust boundaries, confidentiality, data integrity, preservation and recovery respected?',
  'design-maintainability': 'Are local code and overall system decomposition proportionate and understandable? Check local clarity, ownership, reuse and duplication, and system module boundaries, dependency direction, shared contracts and coupling.',
  'performance-resources': 'Does the change avoid consequential latency, throughput, resource or operating-cost problems under realistic conditions?',
  'tests-evidence': 'Do meaningful assertions and realistic execution establish the behavior across the other lenses, and expose remaining uncertainty without mandating a separate verifier? Does a fix of misbehavior carry a check that failed before it, or, when no practical automated reproduction exists, a recorded reason and stand-in evidence? Judge this from the tests in the change, the recorded checks attached to this assessment with their reproductions, and the reason and stand-in evidence the requirements cite.',
  'claim-accuracy': 'Does each changed or affected claim match the code, records and evidence it describes, at the version it names?',
  'sweep-completeness': 'Which documentation, changed or not, did the cumulative change leave stale, contradictory or missing, including navigable references and history moves?',
  'backlog-conventions': 'Do backlog changes follow the project\'s documented grammar, dependency, history and retirement conventions? Parser validity itself is evidenced by the controller\'s recorded ready parser check run with --check; without that flag the parser exits 0 despite structural errors, notices and missing indexes, so such a check does not establish validity.',
  'sibling-consistency': 'Does the documentation agree with sibling entries, index excerpts and their records, and history files?',
  'proportionality': 'Is depth proportionate to importance, with useful reasoning and evidence preserved and nothing overstated or described as current before it exists?',
});

// The assessment lens: a skeptic takes the lens of the findings it validates, so docs findings are judged as documentation.
function lensFor(options) {
  if (options.kind === 'skeptic') return options.lens ?? 'code';
  return options.kind === 'spec' || options.kind === 'docs' ? options.kind : 'code';
}

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30000 });
  requireCondition(!result.error && result.status === 0, 'git-failed', result.error?.message ?? result.stderr);
  return result.stdout;
}

function resolveExclusions(root, excluded, baseSha) {
  if (excluded.length === 0) return [];
  const known = new Set([
    ...git(root, ['ls-files', '-z', '--cached']).split('\0'),
    ...git(root, ['ls-tree', '-r', '-z', '--name-only', baseSha]).split('\0'),
  ].filter(Boolean));
  const identities = new Map();
  const identity = file => {
    if (!identities.has(file)) identities.set(file, fileIdentity(root, file));
    return identities.get(file);
  };
  const resolved = new Set();
  for (const file of excluded) {
    const entry = identity(file);
    requireCondition(!entry.directory, 'invalid-review-paths', 'Exclusions must name individual file entries, not directories');
    requireCondition(entry.exists || known.has(file), 'unresolved-review-exclusion', 'An absent exclusion requires its exact path from the Git index or immutable review base');
    resolved.add(file);
    // Git diff uses recorded spelling, including paths absent from the working tree.
    for (const candidate of known) if (identity(candidate).key === entry.key) resolved.add(candidate);
  }
  return [...resolved].sort();
}

function validateBase(root, baseSha) {
  requireCondition(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseSha), 'invalid-base', 'Review needs an immutable cumulative Git base: the full 40- or 64-digit lowercase hexadecimal object name, not an abbreviation or ref');
  git(root, ['cat-file', '-e', baseSha + '^{tree}']);
}

const REQUEST_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const DIALOGUE_POSITIONS = Object.freeze(['maintain', 'revise', 'withdraw']);

// The shape of the continuation fields a controller supplies: resume or replace an earlier dispatch, optionally for a dialogue
// turn, and acknowledgements for any dispatch. Whether the named dispatch can be continued is decided against the run record.
function validateContinuationRequest(options) {
  for (const field of ['resume', 'replaces']) {
    requireCondition(options[field] === undefined || typeof options[field] === 'string' && REQUEST_ID.test(options[field]), 'invalid-continuation', `review.${field} names the request id of an earlier dispatch`);
  }
  requireCondition(options.resume === undefined || options.replaces === undefined, 'invalid-continuation', 'A dispatch either resumes a session or replaces one, never both');
  if (options.dialogue !== undefined) {
    requireCondition(options.resume !== undefined || options.replaces !== undefined, 'invalid-dialogue', 'A dialogue turn resumes its participant, or replaces one that cannot be resumed');
    const dialogue = options.dialogue;
    requireCondition(dialogue !== null && typeof dialogue === 'object' && Object.keys(dialogue).every(key => ['findingIds', 'message'].includes(key)), 'invalid-dialogue', 'review.dialogue holds findingIds and message');
    requireCondition(Array.isArray(dialogue.findingIds) && dialogue.findingIds.length > 0, 'invalid-dialogue', 'A dialogue turn names the findings it concerns');
    const ids = dialogue.findingIds.map(id => text(id, 'review.dialogue.findingIds'));
    requireCondition(new Set(ids).size === ids.length, 'invalid-dialogue', 'Dialogue finding identities must be unique');
    text(dialogue.message, 'review.dialogue.message');
  }
  validateRelevanceRequest(options);
  if (options.acknowledgements !== undefined) {
    requireCondition(Array.isArray(options.acknowledgements), 'invalid-acknowledgements', 'review.acknowledgements is a list of settled statements');
    options.acknowledgements.forEach(statement => text(statement, 'review.acknowledgements'));
  }
}

// A Vibe candidate or a required model naming the alias glm takes the newest launcher entry before any other rule, so admission,
// dispatch, attribution and the receipt all carry the exact identifier.
function resolveModelAliases(options) {
  for (const candidate of Array.isArray(options.candidates) ? options.candidates : []) {
    if (candidate !== null && typeof candidate === 'object' && candidate.model === vibe.ALIAS) candidate.model = vibe.resolveAlias(candidate.host, candidate.model);
  }
  if (options.requiredModel === vibe.ALIAS) options.requiredModel = vibe.resolveAlias('vibe', vibe.ALIAS);
}

function validateRequest(options) {
  text(options?.requirements, 'review.requirements');
  resolveModelAliases(options);
  text(options?.rules, 'review.rules');
  requireCondition(options.kind === undefined || ['code', 'spec', 'docs', 'skeptic'].includes(options.kind), 'invalid-review-kind', 'Unknown independent assessment kind');
  for (const field of ['artifactPaths', 'excludedPaths']) {
    requireCondition(options[field] === undefined || Array.isArray(options[field]) && options[field].every(file => typeof file === 'string' && file.trim()), 'invalid-review-paths', `${field} must contain project-relative file paths`);
  }
  requireCondition(!(options.artifactPaths ?? []).some(file => options.excludedPaths?.includes(file)), 'conflicting-review-paths', 'An explicitly selected artifact cannot also be excluded');
  requireCondition(options.timeoutMs === undefined || Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0, 'invalid-request', 'review.timeoutMs is the per-attempt limit in milliseconds and must be a positive integer');
  validateContinuationRequest(options);
  // A resumed dispatch continues its recorded host, model and effort, which the runtime supplies once it resolves the session.
  if (options.resume !== undefined && options.continuation === undefined) {
    requireCondition(options.candidates === undefined && options.substitutionReason === undefined, 'invalid-continuation', 'A resumed dispatch continues the recorded host, model and effort of its session; supply no candidates or substitution reason');
  } else {
    const candidates = options.candidates;
    requireCondition(Array.isArray(candidates) && candidates.length > 0, 'missing-model', 'Controller must choose a permitted reviewer host and model');
    for (const candidate of candidates) {
      requireCondition(candidate !== null && typeof candidate === 'object' && Object.keys(candidate).every(key => ['host', 'model', 'effort'].includes(key)), 'invalid-model-selection', 'Model selection cannot replace the trusted host executable or its process policy');
      requireAdmittedModel(candidate.host, candidate.model, options.kind);
      requirePermittedEffort(candidate.effort);
    }
    requireCondition(!options.requiredModel || candidates.every(candidate => candidate.model === options.requiredModel), 'model-requirement', 'Explicit model requirements prohibit fallback to another model');
    // A fallback records why it replaced the preferred reviewer, so the reason must exist before any attempt starts.
    if (candidates.length > 1) text(options.substitutionReason, 'review.substitutionReason');
  }
  if (options.kind === 'skeptic') {
    const findings = options.findings ?? [];
    requireCondition(Array.isArray(findings), 'invalid-skeptic-assignment', 'Skeptic findings must be an array');
    // A finding id in place of its record is a controller slip the message names, so the cause is not mistaken for an empty id.
    requireCondition(!findings.some(finding => typeof finding === 'string'), 'invalid-request', 'review.findings holds finding ids; a skeptic assignment needs the saved finding records, taken whole from the task\'s findings array');
    const ids = findings.map(finding => text(finding?.id, 'assigned finding.id'));
    requireCondition(new Set(ids).size === ids.length, 'invalid-skeptic-assignment', 'Assigned finding identities must be unique');
  }
}

// What a skeptic is assigned: each finding's claim as its reviewer raised it. A saved record also carries the run's bookkeeping, such as
// a validation snapshot of the whole project inventory, which would otherwise grow every skeptic request and prompt with the project.
const CLAIM_FIELDS = Object.freeze(['id', 'localId', 'severity', 'required', 'consequence', 'evidence', 'relatedTo']);

function assignedClaim(finding) {
  return { ...Object.fromEntries(CLAIM_FIELDS.filter(field => finding[field] !== undefined).map(field => [field, finding[field]])), ...claimSurfaces(finding) };
}

function listOf(properties, required) {
  return { type: 'array', items: { type: 'object', additionalProperties: false, properties: { id: { type: 'string' }, ...properties }, required: ['id', ...required] } };
}

// The report a dispatch must return: one schema for every lead dispatch and one for every skeptic dispatch, identical from a
// reviewer's first call to its last, so that a resumed session's cached prefix survives. Nothing a dispatch binds is in it: the
// request id, the finding ids a skeptic judges or a continued lead closes, and the dialogue turn's positions are checked by
// validateReport after the report arrives. A lead's closures, positions and applicability are always present and empty unless asked for.
function schemaFor(kind) {
  const scalar = { type: 'string' };
  const skeptic = kind === 'skeptic';
  const verdict = { type: 'string', enum: ['confirmed', 'refuted', 'unverified'] };
  const finding = skeptic
    ? { type: 'object', additionalProperties: false, properties: { id: scalar, verdict, evidence: scalar, value: scalar, repairProposal: scalar, surfaces: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { path: scalar, location: scalar, verdict, evidence: scalar }, required: ['path', 'location', 'verdict', 'evidence'] } } }, required: ['id', 'verdict', 'evidence', 'value', 'repairProposal', 'surfaces'] }
    : { type: 'object', additionalProperties: false, properties: { id: scalar, severity: { type: 'string', enum: ['critical', 'important', 'minor'] }, consequence: scalar, evidence: scalar, required: { type: 'boolean' }, surfaces: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { path: scalar, location: scalar, evidence: scalar }, required: ['path', 'location', 'evidence'] } }, basis: { type: 'array', items: scalar } }, required: ['id', 'severity', 'consequence', 'evidence', 'required', 'surfaces', 'basis'] };
  const extra = skeptic ? {} : {
    closures: listOf({ closed: { type: 'boolean' }, evidence: scalar }, ['closed', 'evidence']),
    positions: listOf({ position: { type: 'string', enum: DIALOGUE_POSITIONS }, evidence: scalar }, ['position', 'evidence']),
    applicability: listOf({ outcome: { type: 'string', enum: ['preserve', 'reassess', 'unresolved'] }, evidence: scalar }, ['outcome', 'evidence']),
  };
  return {
    type: 'object', additionalProperties: false,
    properties: {
      requestId: scalar, status: { type: 'string', enum: ['complete', 'incomplete'] },
      coverage: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { dimension: scalar, evidence: scalar }, required: ['dimension', 'evidence'] } },
      findings: { type: 'array', items: finding }, summary: scalar, toolFailure: { type: 'string', description: TOOL_FAILURE_RULE },
      probes: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
        id: scalar, purpose: scalar, executable: scalar, args: { type: 'array', items: scalar }, paths: { type: 'array', items: scalar }, timeoutMs: { type: 'integer', minimum: PROBE_TIMEOUT_FLOOR_MS, maximum: PROBE_TIMEOUT_CAP_MS, description: PROBE_TIMEOUT_RULE },
        files: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { path: scalar, content: scalar }, required: ['path', 'content'] } },
      }, required: ['id', 'purpose', 'executable', 'args', 'paths', 'timeoutMs', 'files'] } },
      ...extra,
    },
    required: ['requestId', 'status', 'coverage', 'findings', 'summary', 'toolFailure', 'probes', ...Object.keys(extra)],
  };
}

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

// A continued lead reports exactly one closure per finding of its reviewer pending closure when it was dispatched. A finding it
// does not close is reported again under its local identity in a complete report, so the remaining problem is itself a finding.
function validateClosures(report, request) {
  const pending = request.pendingClosures ?? [];
  requireCondition(Array.isArray(report.closures) && report.closures.length === pending.length, 'missing-closure', 'A continued lead reports exactly one closure per finding pending closure');
  const named = new Set();
  for (const closure of report.closures) {
    const finding = pending.find(item => item.id === closure?.id);
    requireCondition(finding && !named.has(closure.id), 'missing-closure', 'Closures name each finding pending closure exactly once');
    named.add(closure.id);
    requireCondition(typeof closure.closed === 'boolean', 'invalid-closure', 'A closure states whether the finding is closed');
    text(closure.evidence, 'closure.evidence');
    // A finding answered because its inputs changed before validation stays the record of its claim, so leaving it open repeats nothing.
    if (!closure.closed && report.status === 'complete' && !finding.inputsChanged) requireCondition(report.findings.some(item => item.id === finding.localId), 'unmatched-closure', `A finding left open is reported again as finding ${finding.localId}`);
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

// How a dispatch begins: a fresh reviewer, one continuing its own session in a new copy or, on Vibe, in its refreshed copy at the same
// path, or one standing in for a lost session.
function opening(request, role, workspace, sameCopy) {
  const continued = request.continues;
  const location = workspace ? `at ${workspace}, which is your current working directory` : 'in your current working directory';
  if (continued?.kind === 'resumed' && sameCopy) return `You are continuing your own earlier work as the ${role} in this session (request ${continued.requestId}). This dispatch refreshed the private copy of the project ${location}; it now holds the current snapshot, so read context/diff.patch, context/manifest.json and project/ there again. What you read in earlier turns may be stale; do not rely on it for the current state.`;
  if (continued?.kind === 'resumed') return `You are continuing your own earlier work as the ${role} in this session (request ${continued.requestId}). This dispatch gives you a new private copy of the project ${location}: read context/diff.patch, context/manifest.json and project/ there. Copies from your earlier turns, in any other directory, are stale; do not read them.`;
  if (continued?.kind === 'replacement') return `You are a fresh independent ${role} standing in for the ${role} of request ${continued.requestId}, supplied for independent replacement; inspect its original record and the current inputs independently.`;
  return `You are a fresh independent ${role}.`;
}

function listing(title, items) {
  return items.length === 0 ? '' : `${title}\n${JSON.stringify(items, null, 2)}\n`;
}

// The continuation material a lead receives: its findings pending closure and the closure rule, the dispositions recorded since
// its last report, and for a replacement the whole record of the reviewer it stands in for.
function continuationBrief(request) {
  const context = request.continuationContext ?? {};
  const closure = 'For each finding listed as pending closure, return exactly one closures entry {id, closed, evidence}, with id the full id of the finding verbatim: closed true when the repair resolves it or it no longer applies, with the deciding evidence; closed false when it does not, and then report the remaining problem again as a finding whose id is that finding\'s localId. Where a finding lists confirmedSurfaces, close it only when each of them is repaired; a surface listed under refutedSurfaces owes no repair. Besides closures, assess the complete supplied artifact and cumulative change across every dimension, as any lead does.\n';
  const changed = (context.changedSinceRaised ?? []).length === 0 ? '' : 'For each finding listed as changed since it was raised, whose files listed in changedPaths were edited before a skeptic validated it, return exactly one closures entry {id, closed, evidence}, with id the full id of the finding verbatim, judged on the current inputs: closed true when it no longer holds, closed false when it still does. Do not report such a finding again; your answer makes the current inputs the ones a skeptic validates it against.\n';
  return listing('Findings pending closure: repaired since they were raised, and not yet verified by their reviewer.', context.pendingClosures ?? [])
    + listing('Findings changed since they were raised: edited before validation, and not yet validated or disposed.', context.changedSinceRaised ?? [])
    + changed
    + listing('Dispositions recorded since your last imported report.', context.dispositionsSince ?? [])
    + listing('The record of the reviewer you stand in for: its findings with their verdicts, dispositions and repair state.', context.replacedFindings ?? [])
    + closure;
}

function dialogueBrief(request) {
  const findings = request.continuationContext?.dialogueFindings ?? [];
  const reply = request.kind === 'skeptic'
    ? 'Return a verdict for each assigned finding as before, with its evidence, value, repairProposal and surfaces; you may keep or change your earlier verdict.'
    : 'For each named finding return one positions entry, with id the full id of the finding verbatim: maintain it, revise it (say how in evidence) or withdraw it, with the deciding evidence. Return empty findings, coverage and closures arrays.';
  return `This is a dialogue turn, not a new assessment. The controller relays the exchange between the reviewer that raised these findings and the skeptic that validated them, and decides every disposition itself. Message from the controller:\n${request.dialogue.message}\n\n` + listing('The findings in question, with their current verdicts and the dialogue so far.', findings) + reply + '\n';
}

function acknowledgementBrief(request) {
  const statements = request.acknowledgements ?? [];
  return statements.length === 0 ? '' : `Recorded acknowledgements, settled by the governing requirement or the user. Do not raise them again; adjacent issues about how they are carried out remain in scope:\n${statements.map(statement => `- ${statement}`).join('\n')}\n`;
}

function checkCommand(check) {
  return [check.executable, ...(check.args ?? [])];
}

// Windows paths compare without regard to case, so a check's inputs and executable match however they were spelled.
function pathKey(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

// A record written without an executable, which only the CLI's check operation guarantees, pairs only with another record without one.
function commandKey(check) {
  return [typeof check.executable === 'string' ? pathKey(path.normalize(check.executable)) : null, ...(check.args ?? [])];
}

// A record without an exit code reports its outcome only through passed.
function succeeded(check) {
  return !check.error && (check.exitCode === undefined ? check.passed === true : check.exitCode === 0);
}

// A pending run has no outcome yet, and one that exited cleanly while its inputs changed proves neither a failure nor a pass.
function settled(check) {
  return !check.pending && !(succeeded(check) && check.passed === false);
}

// The reproduction of a passing check, from the earlier settled runs of its name on the same target: every failure of its command
// in the last unbroken series of failures before it, since the records do not say which of them the controller confirmed fails for
// the finding's reason, with the number of successful runs between that series and the passing check. A success under any command
// of that name ends the series, and a failure of another command is no part of it.
function reproductionOf(history, check) {
  const command = commandKey(check);
  const same = item => isDeepStrictEqual(commandKey(item), command);
  const runs = history.slice(0, history.lastIndexOf(check)).filter(item => item.name === check.name && settled(item));
  let index = runs.length - 1;
  let passesSince = 0;
  for (; index >= 0 && (succeeded(runs[index]) || !same(runs[index])); index--) {
    if (succeeded(runs[index])) passesSince++;
  }
  const failures = [];
  for (; index >= 0 && !succeeded(runs[index]); index--) {
    if (same(runs[index])) failures.unshift(runs[index]);
  }

  return failures.length === 0 ? null : { failures, passesSince };
}

function inputFiles(check) {
  return (check.snapshot?.files ?? []).map(file => ({ path: file.path, sha256: file.sha256 }));
}

// A check's inputs travel as their count and the snapshot's digest, naming only the files that matter to the reader, since a full
// listing repeats every input path in every prompt of the run.
function checkRun(check, named) {
  const files = inputFiles(check);
  return { command: checkCommand(check), exitCode: check.exitCode ?? null, error: check.error ?? null, finishedAt: check.finishedAt ?? null, outputTail: (check.output ?? '').slice(-CHECK_OUTPUT_TAIL), inputs: { count: files.length, digest: check.snapshot?.digest ?? null, ...named(files) } };
}

// The recorded checks an assessment receives: for each covered target, the latest invocation of each named check when it passed on
// inputs that are still current, with its reproduction (see reproductionOf), the evidence a repair of misbehavior carries; a failure
// of another command under that name reproduces nothing this run reran. A failing, pending or stale latest invocation is left out,
// since no gate accepts it either, and its reproduction with it until the check is rerun. A passing check names the inputs the
// reviewed change touches, and a reproduction's first failure each input whose content differed from the passing run, with both
// hashes. One check recorded on several targets with the same command and inputs and no reproduction on any is listed once with
// every target's id; a reproduction is its own target's failing run, so a check with one gets an entry for that target alone.
function attachedChecks(root, targets, { changed = new Set(), judge = freshAll } = {}) {
  const candidates = targets.flatMap(target => latestChecks(target).filter(check => check.passed === true && !check.pending).map(check => ({ target, check })));
  const current = candidates.length === 0 ? [] : judge(root, candidates.map(item => item.check.snapshot));
  const touched = new Set([...changed].map(pathKey));
  const attached = new Map();
  for (const { target, check } of candidates.filter((_item, index) => current[index])) {
    const reproduction = reproductionOf(target.checks, check);
    const passing = new Map(inputFiles(check).map(file => [pathKey(file.path), file]));
    const differing = files => {
      const failing = new Map(files.map(file => [pathKey(file.path), file]));
      const keys = [...failing.keys(), ...[...passing.keys()].filter(key => !failing.has(key))];
      const entries = keys.map(key => ({ path: (passing.get(key) ?? failing.get(key)).path, failing: failing.get(key)?.sha256 ?? null, passing: passing.get(key)?.sha256 ?? null }));
      return { differing: entries.filter(entry => entry.failing !== entry.passing) };
    };
    const later = run => {
      const { command: _command, inputs: _inputs, ...outcome } = checkRun(run, () => ({}));
      return outcome;
    };
    const [first, ...rest] = reproduction?.failures ?? [];
    const repro = reproduction ? { ...checkRun(first, differing), laterFailures: rest.slice(0, LATER_FAILURES).map(later), omittedFailures: Math.max(rest.length - LATER_FAILURES, 0), passesSince: reproduction.passesSince } : null;
    const key = JSON.stringify([check.name, commandKey(check), check.snapshot.digest, repro ? target.id : null]);
    const known = attached.get(key);
    if (known) known.taskIds.push(target.id);
    else attached.set(key, { taskIds: [target.id], name: check.name, ...checkRun(check, files => ({ changed: files.filter(file => touched.has(pathKey(file.path))) })), reproduction: repro });
  }

  return [...attached.values()];
}

function checkBrief(request) {
  const checks = request.checks ?? [];
  if (checks.length === 0) return 'No passing recorded check ran on inputs that are unchanged since; execution evidence comes from probe requests.\n';

  return listing(`Recorded checks: the controller ran each through the runtime, and every input a passing check declares is unchanged since it ran. Each gives the number of its declared inputs and their digest, and names the inputs this change touches. A passing check on matching inputs is execution evidence: rely on it, and request a probe only for execution these checks do not cover, never to rerun one. A reproduction is the evidence a fix of misbehavior carries: the failures of the same name and command in the last series before the passing run that no successful run of that name interrupts, given as the first of them, with laterFailures listing the outcome of each of up to ${LATER_FAILURES} further failures in that series and omittedFailures counting any after them, since the records do not say which failure the controller confirmed fails for the reason the finding gives; judge from the output tails which one reproduces it. passesSince counts the successful runs between that series and the passing run; reruns after later edits make it nonzero, so it does not show by itself whether the series belongs to the fix under review: judge that from whether the failure output matches the misbehavior that fix addresses, and treat a series that reproduces something else as an earlier fix's reproduction. The first failure names each input whose content differed from the passing run, with its failing and passing hashes and a null hash where that run did not declare the file or the file was missing, which shows what changed between the two runs. A fix of misbehavior whose check lists none needs the reason and stand-in evidence the requirements cite.`, checks);
}

// Vibe gives its reviewer a TypeScript sandbox that cannot be removed. Sandbox code can load project files through read_file and run
// them, but the runtime neither records nor checks what runs there, unlike a probe. Vibe also refuses reads outside its working
// directory, which a reviewer guessing absolute paths meets as a tool failure. Its bash tool runs only the read-only commands Vibe's
// command checker clears, so a reviewer told nothing would spend turns on commands Vibe refuses.
function vibeRules(workspace) {
  const location = workspace ? `Your working directory is ${workspace}` : 'Your files are in your current working directory';
  return `${location}: read context/diff.patch, context/manifest.json, context/probes/ and project/ there by relative path, since Vibe refuses reads outside it. Search with your bash tool, such as grep -rn <pattern> project or find project -name <glob>, by relative path, one search per call: Vibe runs only read-only commands inside your working directory and refuses any write, redirection, command substitution or xargs, and any path outside it. Your run_typescript sandbox can load project files through read_file, but the runtime neither records nor checks what runs there, so a sandbox run is not execution evidence of the project, even of project code it loaded: a deciding claim that needs execution goes through a probe request, as for every host.\n`;
}

// workspace is the absolute directory of the dispatch's private copy, which a resumed reviewer is told by name, and sameCopy whether a
// resumed reviewer's copy was refreshed at the path it already knows; host is the attempt's host, whose own tools may need a rule of
// their own; probeFiles names each returned probe result in the copy.
function buildPrompt(request, { workspace, host, probeFiles = request.probeFiles ?? [], sameCopy = false, rules = null } = {}) {
  const relevance = Boolean(request.relevance);
  const skeptic = request.kind === 'skeptic';
  const dialogue = Boolean(request.dialogue);
  const scope = relevance ? 'Compare the complete original assessment scope and deciding context with the supplied current inputs and commitments.' : skeptic ? 'Use the complete supplied artifact and cumulative change as context for validating the assigned claims and their affected siblings.' : 'Assess the complete supplied artifact and cumulative change, surrounding code and sibling paths.';
  const purpose = relevance ? 'an independent applicability decision' : skeptic ? 'deciding each assigned claim' : dialogue ? 'answering the dialogue' : 'a credible broad assessment';
  const common = `${opening(request, skeptic ? 'skeptic' : 'strong lead reviewer', workspace, sameCopy)} ${scope} Reviewed files are immutable. Do not edit them, commit, or publish. Mutating probes require a separate isolated fixture; if tools cannot support a deciding check, report the missing evidence. Do not delegate unless the assignment explicitly includes peer dispatch. Report only concrete consequences with evidence; do not manufacture findings or prescribe unnecessary implementation detail.\n\nRequest: ${request.id}\nRequirements:\n${request.requirements}\n\nAll applicable review dimensions:\n${request.dimensions.join('\n')}\n\nRead context/diff.patch, context/manifest.json and the files in project/ as needed for ${purpose}. The full source snapshot is available. Prior fixes are included in the cumulative change and need surrounding/sibling coverage.\n`;
  const specBasis = request.kind === 'spec' ? ' In this spec assessment, basis names only declared deciding inputs; a file read only as orientation need not be named.' : '';
  const surfacing = `Give every finding its surfaces and basis. surfaces lists each place the alleged problem exists: path is the project-relative file path as it appears under project/, location the function, section or line within it or an empty string for the whole file, and evidence what that surface shows; when one problem appears in several places, keep it one finding and list each place. basis lists the project-relative paths of every other file the claim depends on without alleging a problem in it. Keep the finding's evidence complete on its own.${specBasis}`;
  const lead = `Evaluate all dimensions without quotas or equal-depth narration. The author has not selected relevant dimensions. If the assignment is too large for credible coverage, return incomplete and describe the needed peer coverage. One underlying problem is one finding. ${surfacing} ${SEVERITY_RUBRIC}\n`;
  const documentation = 'This is a documentation review. The code in the cumulative change is context: judge what the documentation, including the backlog, says about it, not whether the code is correct. Report as a finding any changed file you judge to be operating instructions that agents load or are directed to follow during a run, such as skills, instruction files or runtime reference guidance, so the controller routes it to code assessment.\n';
  const proposal = 'For every confirmed verdict give repairProposal: the approach a repair would take, the smallest change that fixes the property the finding\'s obligation keys on rather than only the reported case, preferring removal or generalization over added mechanism, with enough reasoning to judge it and without a complete patch, whatever you recommend about implementing it. For a refuted or unverified verdict give an empty repairProposal unless a repair is still worth describing.\n';
  const skepticRole = `The assigned finding set is closed: return exactly one verdict for each supplied full id and retain that id verbatim. Validate each claim against concrete evidence, attempting refutation. Separate factual validity and practical value. Missing evidence is unverified. For a finding that rests on practical harm, judge beside reachability how serious the consequence is and whether the system or the user recovers from it without help, and say in value when the finding's severity overstates or understates that consequence. When the claimed consequence is that an agent misreads or ignores text meant for it to follow, such as a skill, a brief or a prompt, judge the claim's factual part, that the text says what the finding quotes and admits the claimed reading, and instead of judging the consequence by plausibility describe in value a scenario for one run with a fresh agent: the text with the section it sits in, the situation that triggers it, the question to ask and the reading that would confirm the defect, including the whole instruction set only when the claim is about how sections interact. Evaluate whether it is worthwhile to implement, defer or skip, preserving agreed obligations. For each surface assigned to a finding, return one surfaces entry repeating its path and location verbatim, with a verdict and its evidence; a surface verdict judges whether the alleged problem exists at that surface, not whether the observations in its evidence are true, and files under basis receive no verdict. The finding's verdict follows its surfaces: unverified when any surface is unverified, confirmed when at least one is confirmed and none is unverified, and refuted when every surface is refuted. A claim assigned no surfaces returns an empty list. Unassigned observations belong in summary for separate controller routing and independent assessment before disposition; they are not assigned verdicts. ${proposal}Findings:\n${JSON.stringify(request.findings, null, 2)}\n`;
  const leadRole = (request.kind === 'docs' ? documentation : '') + lead + (request.continues ? continuationBrief(request) : '');
  const relevanceFindings = `${request.kind === 'docs' ? documentation : ''}New findings follow the ordinary finding discipline. One underlying problem is one finding. ${surfacing} ${SEVERITY_RUBRIC}`;
  const role = relevance ? relevancePrompt(request, { workspace }) + ' ' + relevanceFindings : (skeptic ? skepticRole : '') + (dialogue ? dialogueBrief(request) : skeptic ? '' : leadRole);
  const specScope = request.kind === 'spec' ? `Declared deciding inputs: ${JSON.stringify(request.snapshot?.files?.map(file => file.path) ?? [])}. Other project files are orientation and probe context. If a deciding conclusion needs an additional input outside this set, return incomplete and name the required paths in summary so the controller can supplement artifactPaths; do not silently rely on undeclared deciding inputs.` : '';
  const definitions = request.dimensions.map(dimension => `${dimension}: ${DIMENSION_BRIEFS[dimension]}`).join('\n');
  const execution = `If a deciding claim needs execution unavailable in your read-only tools, request a bounded probe in probes, with its purpose, exact executable/args, the paths of every project file whose content its result depends on, timeout and ASCII fixture files. An empty paths list declares a probe about the host or tools alone, whose result stays available after any edit, so declare a file whenever the result depends on its content. ${PROBE_TIMEOUT_RULE} The controller executes it in a separate private copy and returns raw command/output evidence for your independent assessment. That copy's root, the probe's working directory, holds the project files at their project-relative paths, not under project/, with no context/ folder, and is a new Git repository; each fixture file is written at its path relative to that root, replacing a project file of the same path, so name every path in args and files relative to it. Remain incomplete/unverified until that evidence is sufficient. A probe never authorizes canonical project repairs. ${probeFiles.length ? `Returned probe evidence for this assessment: ${probeFiles.join(', ')}; each may come from an earlier assessment, and gives its purpose, command and declared paths, so judge whether it still bears on the claim before relying on it.` : 'No probe evidence has been returned for this assessment yet.'}${(request.probeLeftOut ?? []).length ? ` Eligible stored results left out of this assessment, which a finding may still cite: ${JSON.stringify(request.probeLeftOut)}; a null supersededBy means the attachment limit left it out.` : ''}\n`;
  // The report schema is the same for every dispatch of a kind, so the request id and the fields this dispatch fills are named here.
  const fields = ['requestId', 'status', 'coverage', 'findings', 'probes', 'summary', 'toolFailure', ...(skeptic ? [] : ['closures', 'positions', 'applicability'])];
  const empties = skeptic ? '' : ' Leave closures empty unless findings are listed as pending closure or as changed since they were raised, positions empty unless this is a dialogue turn, and applicability empty unless this is a relevance turn.';
  // A resumed Vibe session runs under its predecessor's system prompt, so the dispatch's own rules reach it through the turn prompt.
  const carried = sameCopy && rules ? `Applicable rules for this turn, which govern this assessment as the system prompt of a fresh dispatch would:\n${rules}\n` : '';
  return common + reviewModelBrief(request.reviewModel) + (specScope ? specScope + '\n\n' : '') + definitions + '\n\n' + role + acknowledgementBrief(request) + carried + checkBrief(request) + execution + (host === 'vibe' ? vibeRules(workspace) : '') + TOOL_FAILURE_RULE + '\n' + `\nReturn the requested structured report for request ${request.id} with requestId set to that id verbatim, ${fields.slice(1, -1).join(', ')} and ${fields.at(-1)}. Use an empty probes array when no execution evidence is missing.${empties}\n`;
}

// Selection observations are independent of an attempt outcome and do not count as model attempts.
function selectionMetadata(ineligible, substitutionReason) {
  return {
    ...(ineligible.length > 0 ? { ineligible: structuredClone(ineligible) } : {}),
    ...(substitutionReason !== undefined ? { substitutionReason } : {}),
  };
}

// Saves a failed dispatch's record, which status reads to route closure. A failed write must not replace the dispatch's own error,
// so it is added to that error's message instead.
function recordFailure(target, record, error, write = writeJson) {
  try {
    write(path.join(target, 'failure.json'), record);
  } catch (failure) {
    error.message += `; recording failure.json failed: ${failure.message}`;
  }
}

// The coverage evidence a receipt keeps, one line per assessed dimension.
function coverageText(report) {
  return report.coverage.map(item => `${item.dimension}: ${item.evidence}`).join('\n');
}

// The Vibe version an attempt ran, the project-relative Vibe home it ran under, which a resume seeds its own home from, the
// configuration keys a later version added that have no known default to compare with, and the model calls its journal records, by
// which a resumed attempt's cost is judged against a replacement's.
function vibeAttemptFields(record) {
  return { vibeVersion: record.version, vibeHome: record.home ?? null, vibeUncomparedKeys: record.uncomparedKeys, vibeCalls: record.calls ?? null };
}

// The private copy a dispatch runs in: a new one, or for a resumed Vibe session the lineage's copy refreshed at the path the session
// keeps, recreated when the disposable copies were cleared and refused while it still holds a project folder.
function prepareWorkspace(canonical, continuation) {
  const reused = continuation?.vibe?.workspace;
  if (!reused) return createPrivateCopyDirectory(canonical);
  const workspace = path.join(canonical, ...reused.split('/'));
  requireCondition(isPrivateCopyDirectory(canonical, workspace), 'resume-unsupported', 'The resumed Vibe session\'s private copy is not recorded as one; replace the reviewer with review.replaces');
  requireCondition(!fs.existsSync(path.join(workspace, 'project')), 'resume-unsupported', 'The resumed Vibe session\'s private copy still holds a project folder; replace the reviewer with review.replaces');
  fs.mkdirSync(workspace, { recursive: true });
  fs.rmSync(path.join(workspace, 'context'), { recursive: true, force: true });

  return workspace;
}

async function dispatchReview(root, options, dependencies = {}) {
  const canonical = fs.realpathSync.native(root);
  validateRequest(options);
  (options.findings ?? []).forEach(claimSurfaces);
  validateBase(canonical, options.baseSha);
  const candidates = options.candidates;
  const ineligible = options.ineligibleCandidates ?? [];
  const selection = selectionMetadata(ineligible, options.substitutionReason);
  const directory = safeDirectory(canonical, '.nightshift/runs/reviews', true);
  const id = options.id ?? randomUUID();
  requireCondition(REQUEST_ID.test(id), 'invalid-dispatch', 'Dispatch identity must be a UUID');
  const target = path.join(directory, id);
  fs.mkdirSync(target);
  const continuation = options.continuation ?? null;
  const workspace = prepareWorkspace(canonical, continuation);
  const project = path.join(workspace, 'project');
  const context = path.join(workspace, 'context');
  let processStarted = false;
  let terminationProven = false;
  try {
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(context);
    const excludedPaths = resolveExclusions(canonical, options.excludedPaths ?? [], options.baseSha);
    const includedPaths = [...new Set(options.artifactPaths ?? [])].sort();
    const contextSnapshot = inventorySnapshot(canonical, excludedPaths, includedPaths);
    const files = contextSnapshot.files.map(file => file.path);
    const captured = options.kind === 'spec' ? snapshot(canonical, options.artifactPaths) : contextSnapshot;
    if (options.kind === 'spec') {
      const missing = captured.files.filter(file => file.sha256 === null).map(file => file.path);
      requireCondition(!missing.length, 'missing-spec', 'Whole-spec assessment requires every declared deciding input to exist; missing: ' + missing.join(', '));
    }
    const exclusionArgs = excludedPaths.map(file => `:(exclude,literal)${file}`);
    // Paths stay relative to the project root, as in the reviewer's copy, when the root is a subdirectory of its repository.
    let diff = git(canonical, ['diff', '--no-ext-diff', '--binary', '--relative', options.baseSha, '--', '.', ...exclusionArgs]);
    const untracked = git(canonical, ['ls-files', '-z', '--others', '--exclude-standard']).split('\0').filter(file => files.includes(file));
    const changed = new Set([...git(canonical, ['diff', '--name-only', '--relative', '--no-renames', '-z', options.baseSha, '--', '.', ...exclusionArgs]).split('\0').filter(Boolean), ...untracked]);
    const checks = attachedChecks(canonical, options.recordedChecks ?? [], { changed });
    for (const file of untracked) {
      const added = spawnSync('git', ['diff', '--no-index', '--no-ext-diff', '--binary', '--', '/dev/null', file], { cwd: canonical, windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30000 });
      requireCondition(!added.error && [0, 1].includes(added.status), 'diff-failed', added.error?.message ?? added.stderr);
      diff += added.stdout;
    }
    for (const file of contextSnapshot.files) {
      if (file.sha256 === null) continue;
      const destination = path.join(project, file.path);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(projectFile(canonical, file.path), destination, fs.constants.COPYFILE_EXCL);
      requireCondition(fileSha256(project, file.path) === file.sha256, 'snapshot-drift', `Private copy differs from the assignment for ${file.path}`);
    }
    requireCondition(fresh(canonical, contextSnapshot), 'snapshot-drift', 'Project changed while preparing the review');
    // The reviewer reads its own copy; the one beside the receipt survives clearing the disposable copies.
    const retained = path.join(target, 'context');
    fs.mkdirSync(retained);
    for (const directory of [context, retained]) {
      fs.writeFileSync(path.join(directory, 'diff.patch'), diff);
      writeJson(path.join(directory, 'manifest.json'), contextSnapshot);
    }
    const keepOriginal = options.kind !== 'skeptic' && !continuation && !options.dialogue && !options.relevance;
    const retention = keepOriginal ? require('./review-inputs').retain(canonical, project, contextSnapshot) : { retainedInputs: false, retainedInputsReason: 'Only fresh lead originals are cached' };
    if (options.relevance) require('./relevance').prepareOriginal(canonical, options.relevance, workspace);
    const probeHandoff = loadProbeEvidence(canonical, options.probeEvidence, captured, contextSnapshot);
    const probeFiles = probeHandoff.attached.map(entry => entry.name);
    if (probeFiles.length > 0) {
      fs.mkdirSync(path.join(context, 'probes'));
      probeHandoff.attached.forEach(entry => writeJson(path.join(workspace, entry.name), entry.result));
    }
    // A repository boundary prevents host discovery from walking into the controller's checkout.
    git(workspace, ['init', '--quiet']);
    const request = {
      ...selection,
      id, workspace: path.relative(canonical, workspace).split(path.sep).join('/'), runId: options.runId, recordKind: options.recordKind ?? 'delivery', taskId: options.taskId, coveredTaskIds: options.coveredTaskIds ?? [options.taskId], commitments: options.commitments ?? {}, resources: options.resources ?? null, controller: options.controller ?? null, kind: options.kind ?? 'code', requirements: text(options.requirements, 'review requirements'), dimensions: DIMENSIONS[lensFor(options)], findings: (options.findings ?? []).map(assignedClaim), probeFiles, probeLeftOut: probeHandoff.leftOut, checks, snapshot: captured, contextSnapshot, baseSha: options.baseSha,
      // A continued dispatch belongs to the lineage of the reviewer it continues; a fresh one starts its own.
      continues: continuesRecord(continuation),
      lineage: continuation?.lineage ?? id,
      pendingClosures: [
        ...(options.continuationContext?.pendingClosures ?? []).map(finding => ({ id: finding.id, localId: finding.localId })),
        ...(options.continuationContext?.changedSinceRaised ?? []).map(finding => ({ id: finding.id, localId: finding.localId, inputsChanged: true })),
      ],
      relevance: options.relevance ?? null, ...retention,
      ...(options.reviewModel ? { reviewModel: options.reviewModel } : {}),
      dialogue: options.dialogue ?? null, acknowledgements: options.acknowledgements ?? [], continuationContext: options.continuationContext ?? null,
    };
    writeJson(path.join(target, 'request.json'), request);
    options.onPrepared?.(request);
    const systemFile = path.join(target, 'system.md');
    writeText(systemFile, 'You are an independent read-only engineering assessor. Follow the assignment and applicable user conventions. Use ASCII prose.\n\n' + text(options.rules, 'applicable rules'));
    const attempts = [];
    for (let index = 0; index < candidates.length; index++) {
      const candidate = candidates[index];
      const artifacts = path.join(target, `attempt-${index + 1}`);
      const attempt = { host: candidate.host, model: candidate.model, status: 'failed', tokens: null };
      attempts.push(attempt);
      let result;
      // Set while the attempt's outcome depends on the host's handling of its session: from a started host's own failure until its
      // report is validated. Bookkeeping, filesystem and pre-launch failures fall outside it.
      let sessionFailure = false;
      // Set once the session's report is judged usable, so a later unproven termination does not leave its outcome unknown.
      let sessionHealthy = false;
      let hostFailure = null;
      try {
        options.onAttempt?.();
        // timeoutMs applies to each attempt; the run and launcher deadlines bound the dispatch as a whole.
        const timeoutMs = timeLeft({ deadlineUtc: options.deadlineUtc, operationDeadlineUtc: options.operationDeadlineUtc }, options.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS);
        processStarted = false;
        terminationProven = false;
        const resumed = continuation?.kind === 'resumed' ? { session: continuation.session, priorThreadTokens: continuation.priorThreadTokens ?? null } : {};
        // A resumed Vibe attempt's home is seeded from the retained stores the continuation named, each as a project-relative path.
        const vibeResume = continuation?.vibe ? { session: path.join(canonical, ...continuation.vibe.session.split('/')), plugins: path.join(canonical, ...continuation.vibe.plugins.split('/')), promptFile: path.join(canonical, ...continuation.vibe.prompt.split('/')) } : undefined;
        try {
          result = await (dependencies.runAgent ?? runAgent)({ ...candidate, ...resumed, vibeResume, vibePreflight: candidate.host === 'vibe' && options.vibePreflightRequired ? { version: options.vibeVersions?.[index] } : undefined, cwd: workspace, protectedRoot: canonical, artifacts, systemFile, env: workerEnvironment(options.resourceContext), prompt: buildPrompt(request, { workspace, host: candidate.host, probeFiles, sameCopy: Boolean(continuation?.vibe), rules: options.rules }), schema: schemaFor(request.kind), timeoutMs, onProcess: pid => { processStarted = true; options.onProcess?.(pid); }, onSession: options.onSession });
        } catch (error) {
          // A started host that fails on its own, without an operating-system error, failed in its session.
          sessionFailure = processStarted && error.errno === undefined;
          attempt.tokens = error.tokens ?? null;
          hostFailure = error.hostFailure ?? null;
          if (error.vibe) Object.assign(attempt, vibeAttemptFields(error.vibe));
          throw error;
        }
        attempt.tokens = result.tokens ?? null;
        if (result.vibe) Object.assign(attempt, vibeAttemptFields(result.vibe));
        hostFailure = result.hostFailure ?? null;
        terminationProven = result.exit?.descendantsReclaimed === true;
        options.onFinalizing?.();
        requireCondition(!(options.forbiddenSessions ?? []).includes(result.session), 'nonindependent-worker', 'A current or former controller cannot supply a newly dispatched independent assessment');
        const { events, ...record } = result;
        writeJson(path.join(artifacts, 'result.json'), record);
        requireCondition(result.exit?.descendantsReclaimed !== false, 'termination-unverified', 'The agent process tree did not provide complete termination evidence');
        sessionFailure = true;
        requireCondition(result.status === 'complete' && result.attributionVerified, 'unusable-review', 'Host did not return an attributable completed assessment');
        requireCondition(result.host !== 'vibe' || result.vibe?.attributionFiles?.length > 0, 'unusable-review', 'A Vibe attempt returned no attribution evidence');
        requireCondition(!resumed.session || result.session === resumed.session, 'unusable-review', 'The host did not continue the resumed session');
        // A reported tool failure is refused here too; on a resume it stays a session failure, since resuming the same session again
        // would meet the same tools.
        const report = validateReport(parseReport(result.output), request);
        sessionFailure = false;
        sessionHealthy = true;
        requireCondition(privateInputsCurrent(project, contextSnapshot), 'review-input-drift', 'The private project copy changed during assessment');
        if (request.relevance?.originalInputsAvailable) requireCondition(privateInputsCurrent(path.join(workspace, 'original'), request.relevance.original.contextSnapshot), 'review-input-drift', 'The original private inputs changed during relevance assessment');
        if (request.kind === 'skeptic' || request.dialogue) {
          const currency = receiptCurrency(canonical, { kind: request.kind, snapshot: captured, contextSnapshot }, options.currencyScopes ?? []);
          requireCondition(currency.current, 'review-input-drift', currencyRefusal('Validation or dialogue inputs', currency));
        }
        attempt.status = 'complete';
        const receipt = {
          requestId: id, runId: request.runId, recordKind: request.recordKind, taskId: request.taskId,
          coveredTaskIds: request.coveredTaskIds, commitments: request.commitments, resources: request.resources, kind: request.kind,
          host: result.host, model: result.model, effort: result.effort, session: result.session,
          attributionVerified: true, strength: 'strong', independent: true,
          broad: report.status === 'complete', status: report.status,
          dimensions: report.coverage.map(item => item.dimension),
          coverageEvidence: coverageText(report),
          findings: report.findings, probes: report.probes ?? [], withheldProbes: probeHandoff.withheld, summary: report.summary,
          snapshot: captured, contextSnapshot, attempts, substitution: index > 0 || ineligible.length > 0 ? options.substitutionReason ?? null : null,
          ...selection,
          ...(result.host === 'vibe' ? { ...vibeAttemptFields(result.vibe), attributionEvidence: result.vibe.attributionFiles.map(file => ({ path: path.relative(canonical, file).split(path.sep).join('/'), sha256: hash(fs.readFileSync(file)) })) } : {}),
          continues: request.continues, lineage: request.lineage, dialogue: request.dialogue,
          relevance: relevanceBinding(request.relevance), applicability: report.applicability ?? [], ...retention,
          ...(request.reviewModel ? { reviewModel: request.reviewModel } : {}),
          closures: report.closures ?? [], positions: report.positions ?? null, threadTokens: result.threadTokens ?? null,
          eventFile: path.relative(canonical, path.join(artifacts, 'events.jsonl')).split(path.sep).join('/'),
          eventHash: hash(fs.readFileSync(path.join(artifacts, 'events.jsonl'))),
        };
        const receiptFile = path.join(target, 'receipt.json');
        writeJson(receiptFile, receipt);
        return { receiptFile, receipt };
      } catch (error) {
        terminationProven ||= error.descendantsReclaimed === true;
        // The failure the host itself reported, such as an authentication error, is named in the attempt's error.
        if (hostFailure !== null) error.message += `; the host reported: ${hostFailure}`;
        Object.assign(attempt, { status: 'failed', error: error.message, hostFailure });
        // A resume that fails because of its session is distinct, so the controller knows to replace the reviewer; failures that do
        // not concern the session keep their codes, and unproven termination outranks both below.
        if (continuation?.kind === 'resumed' && sessionFailure && !SESSION_INDEPENDENT_FAILURES.includes(error.code)) {
          error.code = 'resume-failed';
          error.message = `Resuming session ${continuation.session} failed: ${error.message}`;
        }
        // Recorded before unproven termination outranks it, so status still routes the closure away from a failed session. A launched
        // attempt whose termination is unproven before its report was judged usable has an unknown outcome, which counts as failed.
        const unproven = processStarted && !terminationProven;
        const sessionFailed = error.code === 'resume-failed' || unproven && !sessionHealthy;
        if (unproven) error.code = 'termination-unverified';
        if (index === candidates.length - 1 || DISPATCH_ABORTING_FAILURES.includes(error.code)) {
          recordFailure(target, { requestId: id, attempts, code: error.code, ...selection, ...(continuation?.kind === 'resumed' ? { sessionFailed } : {}) }, error, dependencies.writeJson);
          throw error;
        }
      }
    }
  } finally {
    // Keep uncertain live-worker residue. The diff, manifest and native logs retain
    // assessment evidence after a safely ended attempt's source copy is discarded.
    if ((!processStarted || terminationProven) && fs.existsSync(project)) {
      requireCondition(isPrivateCopyDirectory(canonical, workspace) && path.relative(workspace, project) === 'project', 'unsafe-path', 'Disposable review copy escaped its assignment');
      try {
        fs.rmSync(project, { recursive: true });
        fs.rmSync(path.join(workspace, 'original'), { recursive: true, force: true });
      }
      catch (error) { writeJson(path.join(target, 'cleanup.json'), { pending: true, error: error.message }); }
    }
  }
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

  return vibe.reportFromEntries(events);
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
  requireCondition((receipt.recordKind ?? 'delivery') === require('./records').recordKind(state) && (assignment.recordKind ?? 'delivery') === require('./records').recordKind(state), 'wrong-result-kind', 'Report belongs to another runtime record kind');
  if (assignment.controller && isDeepStrictEqual(assignment.controller, state.controller)) requireCondition(!require('./ownership').forbiddenReviewSessions(state).has(receipt.session), 'nonindependent-worker', 'A former controller cannot author a new independent assessment');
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

module.exports = { DEFAULT_REVIEW_TIMEOUT_MS, DIALOGUE_POSITIONS, attachedChecks, buildPrompt, dispatchReview, parseReport, readReceipt, schemaFor, selectionMetadata, validateBase, validateReport, validateRequest };
