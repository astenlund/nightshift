'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { buildPrompt, schemaFor } = require('../../internal/runtime/review');
const { parseReport, validateReport } = require('../../internal/runtime/review-receipt');
const { DIMENSIONS } = require('../../internal/runtime/lifecycle');
const { bundledModel } = require('../../internal/review-model');
const { git, LF, modelJsonText, NUL, writeJson } = require('./case');

const severity = ['critical', 'important', 'minor'];
const verdicts = ['confirmed', 'refuted', 'unverified'];
const json = value => JSON.stringify(value, null, 2);
const lines = (...parts) => parts.join(LF);
const DELIMITER = LF + LF;
const POLICY = [
  'Fix every surviving critical or important finding and every surviving finding that an agreed commitment requires.',
  'Defer every optional minor finding.',
  'Where a repair requires a decision that only the user could make, choose the option that changes least and explain why.',
  'In arm B, at the eight-turn limit leave disputed findings unfixed and record the limit.',
  'Record every point that would have gone to the user and the answer that the policy gives.',
].join(LF);

const RUBRIC = 'Critical means the change fails its requirement or causes clear harm. Important means the change works against its requirement in a situation that occurs often or probably leads to wrong use. Minor means an improvement the change works without. Give a concrete consequence and say whether ordinary recovery limits it.';
// Both arms may give a probe files to write into its isolated copy, such as a mutated source for a mutation test.
const PROBE_FIELDS = 'Each probe gives executable, args, cwd (use .), purpose, inputs and files (an array of {path, content}, each written into an isolated copy of the project at its project-relative path before the command runs, replacing a file of the same path; use an empty array when the probe needs no file). The controller inspects the command and every file before the probe runs.';
const PAIR_RULES = [
  'Work out one complete proposal that disposes of every required finding. Keep the skeptic severity, or the original severity when the skeptic gave none. The governing commitments and the recorded choices stay closed.',
  'For each edit give its path relative to the project root, without the project/ prefix of your workspace, the exact current text and the exact replacement, and name the findings it answers. Use an anchor that appears once. Use before:null to create a file and after:null only when before is the entire file and the edit deletes it.',
  'Account for any finding that needs no edit and explain why. Mark decisions that would require the user and give mutually exclusive options.',
  'Do not edit for an optional minor finding that the policy defers: list it under noChange with the reason. The harness drops any edit that answers no required finding.',
  "On your first turn give your position on each of your peer's findings.",
  'On later turns either accept the current proposal word for word by identifying its exact message number, or supply a replacement for the complete proposal. With a replacement, explain every difference and give a concrete case for each disagreement.',
  'Before accepting, check every edit against the complete scope and the governing commitments. State what you checked. Once the other reviewer accepts a message, the harness takes the plan from that message verbatim.',
  'Prefer edits that simplify or remove machinery. On turn eight, if you do not accept, also state the remaining differences.',
].join(LF);

function refreshContext(workspace, project, definition, checkResults) {
  const dir = path.join(workspace, 'context');
  fs.mkdirSync(dir, { recursive: true });
  const patch = git(project, ['diff', '--binary', '--no-ext-diff', 'HEAD^'], { encoding: 'utf8' });
  fs.writeFileSync(path.join(dir, 'diff.patch'), patch);
  const files = git(project, ['ls-files', '-z'], { encoding: 'utf8' }).split(NUL).filter(Boolean);
  writeJson(path.join(dir, 'manifest.json'), { base: 'HEAD^', files, requirements: definition.requirement });
  writeJson(path.join(dir, 'checks.json'), checkResults);
}

function armARequest({ kind = 'code', definition, workspace, family, findings = [], pending = [], previous, probeFiles = [], acknowledgements = [] }) {
  const request = {
    id: randomUUID(), kind, requirements: definition.requirement, dimensions: DIMENSIONS.code, findings,
    reviewModel: { current: { source: 'bundled', text: bundledModel().text, scopes: [] }, originals: [] },
    ...(previous && pending.length ? {
      continues: { kind: 'resumed', requestId: previous },
      pendingClosures: pending,
      continuationContext: { pendingClosures: pending },
    } : {}),
    probeFiles, acknowledgements,
  };
  const severityNote = kind === 'skeptic' ? 'Start each finding value with Severity: critical, Severity: important or Severity: minor, then explain the consequence and recovery. The reviewer severity still governs routing.' : '';
  const prompt = buildPrompt(request, { workspace, host: family, sameCopy: Boolean(previous) })
    + lines('', 'Run only the explicitly configured commands through the controller or use their recorded output in context/checks.json. Treat live verification in the historic agreement as context.', 'Return exactly one JSON object. Work only with the files in the replay workspace.', `Configured commands: ${json([...(definition.probes ?? []), ...definition.checks])}.`, severityNote);
  return { request, prompt, schema: schemaFor(kind) };
}

function parseA(reply, request) {
  return validateReport(parseReport(typeof reply === 'string' ? modelJsonText(reply) : reply), request);
}

function pairReviewPrompt(definition, acknowledgements, evidence = []) {
  return [
    'Assess the full cumulative code change in context/diff.patch. Read files in project/ and use unchanged code and supporting documents as context. Read context/manifest.json and context/checks.json. Work only within the replay workspace.',
    'A reviewer from another family assesses the same scope independently. You will work out fixes with that reviewer after the findings are tested. Report findings only, with no fixes or suggestions.',
    `Governing requirement${LF}${definition.requirement}`,
    'Use the configured benchmark checks as execution evidence. Treat live verification in the historical agreement as context.',
    `Settled choices${LF}${json(acknowledgements)}`,
    'For each finding quote the deciding passage and give a case that ordinary work can produce. State what happens if the change stays as it is.',
    RUBRIC,
    `If deciding evidence requires execution, set verdict to incomplete and list the probes. ${PROBE_FIELDS} Use only these configured commands: ${json([...(definition.probes ?? []), ...definition.checks])}. Return a complete report after reading any supplied results: ${json(evidence)}.`,
    'Return one JSON object. Set verdict to clean or not clean for a complete assessment according to whether it has any critical or important findings, and use an empty probes array. For an incomplete assessment, use an empty findings array. List unchecked items as strings. Order findings by severity. Each finding has id, severity, required (boolean for an agreed commitment), consequence, evidence, and surfaces (an array of {path, location, evidence}). Use a function, section or line as the location, or an empty string for a whole file.',
  ].join(DELIMITER);
}

function pairSkepticPrompt(brief, report, checks, evidence = []) {
  return [
    `Read the scope of the review and the brief at ${brief}. Test the findings in ${report} in the order the reviewer gave them. Work only within the replay workspace.`,
    'Attempt to refute each finding using concrete counterevidence. Decide separately whether the observation is true, the concrete case is reachable under the commitments, and the change is worth making.',
    RUBRIC,
    'Refuted findings do not trigger a repair. Unverified findings survive. Change the original severity only when the evidence supports it. A surviving critical or important finding starts a proposal. Report unassigned observations separately, without testing them or proposing fixes.',
    `If you need a decisive execution check that you cannot run, use one of these configured commands: ${json(checks)}. Give the probe in requestedCheck and wait for its result. ${PROBE_FIELDS} Returned evidence files: ${json(evidence)}.`,
    'Return one JSON object. In a completed assessment set requestedCheck to null. Give findings in original order, each with id, verdict, severity, evidence, and a severityChange explanation. Use null severity for a refutation and critical, important or minor for a confirmed or unverified finding. Include counts keyed by criticalOrImportant, minor and refuted, plus unchecked and unassignedObservations lists. While waiting for a requestedCheck, use null counts and empty findings, unchecked and unassignedObservations lists.',
  ].join(DELIMITER);
}

function pairTurnPrompt(reviewer, peer, evidence, decisions, turn, previous, first) {
  return [
    `Resume your own review. Your peer's first report is in ${peer}. Your first report is in ${reviewer}. The two skeptic reports are in ${json(evidence)}.`,
    `The policy dispositions, including the severities that govern the proposal, are ${json(decisions)}.`,
    `You are taking turn ${turn} of eight. ${first ? 'This is your first proposal turn.' : ''}`,
    previous ? `Read the complete proposal in ${previous.file}. Its message number is ${previous.turn}.` : 'You start the conversation. Write the first complete proposal.',
    PAIR_RULES,
    'Return one JSON object. To accept, set accept to the message number, state what you checked in checks, and use empty arrays for changes, noChange, choices, differences and remaining. Give your position on peer findings in peerPositions if this is your first turn. To propose, use null for accept and checks and fill the arrays. Each change has {path, before, after, findings}. Each noChange entry has {id, reason}. Each choice has {id, question, options}, each option has {id, changes}. Differences, peerPositions, and remaining are arrays of strings.',
  ].join(DELIMITER);
}

function pairLeadReply(reply) {
  const report = parseReport(modelJsonText(reply));
  const verdict = report?.verdict;
  if (!['clean', 'not clean', 'incomplete'].includes(verdict)) throw new Error('Pair review lacks a valid verdict');
  if (!Array.isArray(report.findings) || !Array.isArray(report.unchecked) || !Array.isArray(report.probes)) throw new Error('Pair review lacks findings, unchecked items or probes');
  if (verdict === 'incomplete') {
    // An incomplete review with no probe is passed on, so that the harness decides whether the lead gets a turn to finish.
    if (report.findings.length || report.probes.some(probe => !validProbe(probe))) throw new Error('Incomplete pair review has findings or an invalid probe');
    return { status: 'incomplete', probes: report.probes };
  }
  if (report.probes.length) throw new Error('Complete pair review cannot request a probe');
  const ids = new Set();
  for (const finding of report.findings) {
    if (typeof finding.id !== 'string' || !finding.id || ids.has(finding.id) || !severity.includes(finding.severity) || typeof finding.required !== 'boolean'
      || !finding.consequence || !finding.evidence || !Array.isArray(finding.surfaces) || !finding.surfaces.length
      || finding.surfaces.some(surface => typeof surface.path !== 'string' || !surface.path || typeof surface.location !== 'string' || !surface.evidence)) {
      throw new Error('Pair review has an invalid finding');
    }
    ids.add(finding.id);
  }
  if ((verdict === 'not clean') !== report.findings.some(finding => finding.severity !== 'minor')) throw new Error('Pair review verdict contradicts its findings');
  return { ...report, status: 'complete' };
}

function validProbe(probe) {
  return typeof probe?.executable === 'string' && Array.isArray(probe.args) && probe.args.every(arg => typeof arg === 'string')
    && probe.cwd === '.' && typeof probe.purpose === 'string' && Array.isArray(probe.inputs) && probe.inputs.every(input => typeof input === 'string')
    && (probe.files === undefined || (Array.isArray(probe.files) && probe.files.every(file => typeof file?.path === 'string' && typeof file.content === 'string')));
}

function pairSkepticReply(reply, findings) {
  const result = parseReport(modelJsonText(reply));
  if (result.requestedCheck != null) {
    if (!validProbe(result.requestedCheck) || result.findings?.length || result.counts != null) throw new Error('A pair skeptic probe must precede its assessment');
    return result;
  }
  if (!Array.isArray(result.findings) || result.findings.length !== findings.length || result.findings.some((item, index) =>
    item?.id !== findings[index].id || !verdicts.includes(item.verdict) || !item.evidence || !item.severityChange
    || (item.verdict !== 'refuted' && !severity.includes(item.severity)))) {
    throw new Error('Pair skeptic must test every assigned finding in order and give severity only for surviving findings');
  }
  // A refutation means no repair, so any severity a text reply gives a refuted finding is recorded as none.
  return { ...result, findings: result.findings.map(item => item.verdict === 'refuted' ? { ...item, severity: null } : item) };
}

function controllerPrompt(arm, task, assignment) {
  const procedure = arm === 'A'
    ? 'You control the single-lead loop. Dispose of findings under the policy and edit the case to fix the findings assigned to you. The harness runs the case checks and returns required repairs to the raising reviewer for closure before a fresh assessment.'
    : 'You control the pair recipe. Corroborate proposed refutations against the concrete case and decide any user choices under the policy. The harness applies the accepted proposal exactly. Inspect the result and the check output for gaps, and record any gap only you found.';
  return [
    procedure, POLICY,
    'Work only with this replay. The current directory holds the case. The harness owns check execution. The original task may name verification that requires a live model. Treat that verification as historical context.',
    task, json(assignment), 'Return only the requested JSON.',
  ].join(DELIMITER);
}

module.exports = { armARequest, controllerPrompt, pairReviewPrompt, pairSkepticPrompt, pairTurnPrompt, pairLeadReply, pairSkepticReply, parseA, refreshContext };
