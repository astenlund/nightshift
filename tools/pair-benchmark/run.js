'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomInt } = require('node:crypto');
const { writeJson, git, modelJsonText, prepare, relativeFile, replayDestination, LF, NUL } = require('./case');
const { nativeHost, runCheck, DEADLINE_MS } = require('./host');
const { blindAssessmentInput, parseFinal } = require('./final');
const { pairLead, pairSkeptic: pairSkepticSchema, pairTurn, controllers } = require('./reply-schemas');
const { removeOwnedDirectory, reviewerWorkspace, refreshReviewerWorkspace, reviewerCheckEvidence, scrubEvidence } = require('./workspace');
const { armARequest, controllerPrompt, pairReviewPrompt, pairSkepticPrompt, pairTurnPrompt, pairLeadReply, pairSkepticReply, parseA, refreshContext } = require('./review');

const MAX_ROUNDS = 6;
const PILOT_ARM_CAP = 15000000;
const FINAL_STATUSES = new Set(['clean', 'checks-failed', 'budget-stopped', 'not-converged', 'turn-limit']);
const MAX_TURNS = 8;
const DEFAULT_ESTIMATE = 250000;
const now = () => new Date().toISOString();
const heavy = severity => severity === 'critical' || severity === 'important';
const other = family => family === 'claude' ? 'codex' : 'claude';
const value = file => fs.readFileSync(file, 'utf8');
const number = amount => Number.isSafeInteger(amount) && amount >= 0;

class RunStop extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function allowProjectFile(project, file) {
  const resolved = relativeFile(project, file);
  if (file.split('/').some(part => part.toLowerCase() === 'node_modules') || file.startsWith('.nightshift/runs/') || file.startsWith('.tmp/')) {
    throw new Error(`Proposed edit targets an excluded path: ${file}`);
  }
  for (let cursor = resolved; cursor !== project; cursor = path.dirname(cursor)) {
    if (fs.lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Proposed edit follows a link: ${file}`);
  }
  return resolved;
}

const CR = String.fromCharCode(13);

// Models write proposed text with LF line endings. A file whose every line ends in CRLF receives the proposal in its own convention.
function inFileEndings(current, text) {
  if (current === null || text === null || text.includes(CR)) return text;
  const lines = current.split(LF);
  const crlfThroughout = lines.length > 1 && lines.slice(0, -1).every(line => line.endsWith(CR));
  return crlfThroughout ? text.split(LF).join(CR + LF) : text;
}

function exactEdits(project, changes) {
  const staged = new Map();
  for (const change of changes) {
    const { path: file } = change;
    let { before, after } = change;
    if ((before !== null && typeof before !== 'string') || (after !== null && typeof after !== 'string') || before === after) throw new Error('Proposal has an invalid edit');
    const target = allowProjectFile(project, file);
    const key = process.platform === 'win32' ? target.toLowerCase() : target;
    const previous = staged.get(key);
    if (previous && previous.file !== file) throw new Error(`Proposal uses differing capitalization for ${file}`);
    const current = previous ? previous.after : fs.existsSync(target)
      ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(target))
      : null;
    before = inFileEndings(current, before);
    after = inFileEndings(current, after);
    let next;
    if (before === null && current === null) next = after;
    else if (after === null && current === before && current !== null) next = null;
    else if (before && after !== null && current?.includes(before) && current.lastIndexOf(before) === current.indexOf(before)) {
      next = current.replace(before, () => after);
    } else {
      throw new Error(`Proposal does not match exact current text for ${file}`);
    }
    const original = previous ? previous.before : current;
    staged.set(key, { file, target, before: original, after: next });
  }
  for (const edit of staged.values()) {
    const file = edit.target;
    if (edit.before === edit.after) continue;
    if (edit.after === null) fs.unlinkSync(file);
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, edit.after, { flag: edit.before === null ? 'wx' : 'w' });
    }
  }
  return [...staged.values()].filter(edit => edit.before !== edit.after).map(edit => edit.file);
}

function findChanges(project, before) {
  git(project, ['add', '--all']);
  const after = String(git(project, ['write-tree'])).trim();
  return String(git(project, ['diff-tree', '-r', '-z', '--no-commit-id', '--name-only', before, after])).split(NUL).filter(Boolean);
}

function makeLedger(summary, output, options, host) {
  const stepsRoot = path.join(output, 'steps');
  fs.mkdirSync(stepsRoot);
  const spend = new Map(Object.entries(options.observedMax ?? {}));
  const sessionTotals = new Map();
  const estimate = kind => spend.get(kind) ?? options.estimates?.[kind] ?? options.defaultEstimate;
  const finalReserve = options.skipFinal ? 0 : estimate('final-assessment');
  if (finalReserve > options.cap) throw new Error('The final assessment reservation exceeds the arm cap');
  summary.finalReservation = finalReserve;
  return async (tasks, { final = false } = {}) => {
    if (tasks.some(task => task.schema?.type !== 'object')) throw new Error('Every model step requires a reply schema');
    const estimates = final ? [finalReserve] : tasks.map(task => estimate(task.kind));
    const remaining = options.cap - summary.tokens - finalReserve;
    const combinedEstimate = estimates.reduce((sum, amount) => sum + amount, 0);
    if (!final && (remaining <= 0 || combinedEstimate > remaining)) {
      summary.budgetStop = { round: summary.rounds.length, spent: summary.tokens, remaining, reservedForFinal: finalReserve,
        next: tasks.map((task, index) => ({ kind: task.kind, family: task.family, estimate: estimates[index] })) };
      throw new RunStop('budget-stopped', 'Estimated step cost exceeds the remaining token cap');
    }
    const results = await Promise.all(tasks.map(async (task, index) => {
      const ordinal = summary.steps.length + 1;
      const name = `${String(ordinal).padStart(3, '0')}-${task.kind}-${task.family}`;
      const directory = path.join(stepsRoot, name);
      fs.mkdirSync(directory);
      const priorThreadTokens = task.resume ? sessionTotals.get(`${task.family}:${task.resume}`) ?? null : null;
      const tokenLimit = final ? Math.max(1, finalReserve, options.cap - summary.tokens) : remaining - combinedEstimate + estimates[index];
      const record = { ordinal, name, kind: task.kind, role: task.role, family: task.family, expectedTokens: estimates[index], priorThreadTokens, tokenLimit,
        resume: task.resume ?? null, round: final ? null : summary.rounds.length, startedAt: now() };
      if (!final) summary.firstDispatchAt ??= record.startedAt;
      summary.steps.push(record);
      fs.writeFileSync(path.join(directory, 'prompt.md'), task.prompt);
      writeJson(path.join(directory, 'step.json'), record);
      let result;
      try {
        result = await host({ ...task, directory, timeoutMs: options.timeoutMs, claudeMaxBudgetUsd: options.claudeMaxBudgetUsd, priorThreadTokens, tokenLimit });
      } catch (error) {
        result = { failure: error.message, tokens: error.tokens };
      }
      record.endedAt = now();
      record.tokens = number(result.tokens) ? result.tokens : null;
      record.usage = result.usage ?? null;
      record.model = result.model ?? null;
      record.session = result.sessionId ?? null;
      record.threadTokens = number(result.threadTokens) ? result.threadTokens : null;
      record.cache = result.cache ?? null;
      record.failure = result.failure ?? (typeof result.reply !== 'string' || !result.reply.trim() || !result.sessionId ? 'Host result lacks a reply or session identity' : null);
      if (!record.failure && record.session && record.threadTokens !== null) {
        sessionTotals.set(`${task.family}:${record.session}`, record.threadTokens);
      }
      if (typeof result.reply === 'string') fs.writeFileSync(path.join(directory, 'reply.md'), result.reply);
      writeJson(path.join(directory, 'step.json'), record);
      if (record.tokens !== null) {
        summary.tokens += record.tokens;
        summary.tokensByRole[record.role] = (summary.tokensByRole[record.role] ?? 0) + record.tokens;
        spend.set(task.kind, Math.max(spend.get(task.kind) ?? 0, record.tokens));
      } else {
        summary.usageComplete = false;
      }
      return { reply: result.reply, session: record.session, record };
    }));
    const failed = results.find(item => item.record.failure || item.record.tokens === null);
    if (failed) throw new RunStop('incomplete', failed.record.failure ?? `No native token usage for ${failed.record.name}`);
    return results;
  };
}

function copyMessage(workspace, name, reply) {
  const file = 'context/' + name;
  fs.writeFileSync(path.join(workspace, file), reply);
  return file;
}

function decisionsFor(arm, groups, round, reassessment = 0) {
  return groups.flatMap(({ family, findings, verdicts: validations }) => findings.map((finding, index) => {
    const validation = validations[index];
    const skepticSeverity = validation.severity ?? null;
    const routedSeverity = arm === 'B' && skepticSeverity ? skepticSeverity : finding.severity;
    const action = validation.verdict === 'refuted' ? 'refute' : heavy(routedSeverity) || finding.required ? 'repair' : 'defer';
    return { ...finding, localId: finding.id, id: `${round}:${family}:${reassessment ? `reassessment-${reassessment}:` : ''}${finding.id}`, family, validation, skepticSeverity, routedSeverity, action };
  }));
}

function relatedSurfaces(left, right) {
  return left.some(a => right.some(b => a.path === b.path && a.location === b.location));
}

// A request repeats only when the same assessment already received the result of an identical request from an earlier step, the
// attempt being the requesting step's ordinal; two requests in one report, or requests that differ in their files, are separate.
const sameProbeRequest = (left, right) => left.executable === right.executable && JSON.stringify(left.args) === JSON.stringify(right.args)
  && JSON.stringify(left.files ?? []) === JSON.stringify(right.files ?? []);

const FINISH_ASSESSMENT = 'Your probes are finished, and no further probes will be run for this assessment. Complete your assessment now with the evidence you have: report your findings, and mark every point you could not decide as unverified.';

// The configured checks a probe runs: the requested check, preceded by the run of checks it depends on.
function probeSequence(checks, check) {
  const index = checks.indexOf(check);
  if (index < 0 || !check.dependsOnPrevious) return [check];
  let start = index;
  while (start > 0 && checks[start].dependsOnPrevious) start--;

  return checks.slice(start, index + 1);
}

// A probe file stays inside the copy: a relative path with no parent segment, and text content.
function safeProbeFile(file) {
  if (typeof file?.path !== 'string' || !file.path || typeof file.content !== 'string' || path.isAbsolute(file.path) || /^[a-z]:/i.test(file.path)) return false;

  return !file.path.split(/[/\\]+/).includes('..');
}

async function requestedProbe(ctx, round, request, evidenceName, assessment, attempt) {
  const check = [...ctx.definition.checks, ...(ctx.definition.probes ?? [])].find(item => item.executable === request.executable && JSON.stringify(item.args) === JSON.stringify(request.args));
  const duplicate = round.probes.some(item => item.assessment === assessment && item.attempt < attempt && sameProbeRequest(item.request, request));
  if (duplicate) throw new RunStop('incomplete', 'Reviewer repeated a probe request after receiving its result');
  const deny = (reason, inspection = null) => {
    const denied = { allowed: false, purpose: request.purpose ?? null, reason };
    round.probes.push({ file: evidenceName, assessment, attempt, request, inspection, ...denied });
    return denied;
  };
  const files = request.files ?? [];
  if (!check || (request.cwd ?? '.') !== '.') return deny('Only configured probe commands from the replay root are available.');
  if (!Array.isArray(files) || files.some(file => !safeProbeFile(file))) return deny('Probe files must be relative paths inside the isolated copy, each with text content.');
  // As the operating brief requires of a controller, model-written probe files run only after the controller has inspected them,
  // since they run with the user's rights and an isolated copy is not a sandbox.
  let inspection = null;
  if (files.length) {
    inspection = await controller(ctx, 'probe-review',
      'A reviewer asks to run a configured command in an isolated copy of the case after writing the files below into it. Inspect the exact command and every file. Approve only if all their effects stay inside the isolated copy and serve the stated verification. Return {approve, reason}.',
      { command: [check.executable, ...(check.args ?? [])], purpose: request.purpose ?? null, files });
    if (typeof inspection.approve !== 'boolean' || typeof inspection.reason !== 'string' || !inspection.reason.trim()) throw new Error('Controller must approve or decline a probe with a reason');
    if (!inspection.approve) return deny(`The controller declined the probe: ${inspection.reason}`, inspection);
  }
  const fixture = fs.mkdtempSync(path.join(ctx.output, 'probe-'));
  const checkout = path.join(fixture, 'project');
  try {
    fs.cpSync(ctx.project, checkout, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    for (const file of files) {
      const target = path.join(checkout, file.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.content);
    }
    // A dependent check, such as a test run that reuses the build, needs the checks it depends on in the same copy, so that it
    // tests what the probe's files built rather than what the copy already held.
    const sequence = probeSequence(ctx.definition.checks, check);
    const replacements = [[checkout, '<probe-project>'], [fixture, '<probe>'], [ctx.output, '<run>']];
    const steps = [];
    let checked;
    for (const item of sequence) {
      if (item.dependsOnPrevious && steps.some(previous => previous.code !== 0 || previous.error)) {
        checked = { code: null, error: 'Prior check failed', skipped: true };
      } else {
        checked = await ctx.check(checkout, item);
        if (checked.descendantsReclaimed === false) throw new RunStop('incomplete', 'Probe process tree termination is unverified');
      }
      steps.push({ args: item.args, code: checked.code ?? null, error: scrubEvidence(checked.error ?? null, replacements), skipped: checked.skipped ?? false });
    }
    const result = { allowed: true, check, purpose: request.purpose ?? null, inputs: request.inputs ?? request.paths ?? [], inspection, ...checked, sequence: steps };
    round.probes.push({ file: evidenceName, assessment, attempt, request, ...result });

    return { ...result, stdout: scrubEvidence(result.stdout, replacements), stderr: scrubEvidence(result.stderr, replacements), error: scrubEvidence(result.error, replacements) };
  } finally {
    removeOwnedDirectory(ctx.output, fixture);
  }
}

async function aSession(ctx, round, family, kind, options = {}) {
  const role = kind === 'skeptic' ? 'skeptic' : 'reviewer';
  const unitKind = options.pending?.length ? 'closure' : kind === 'skeptic' ? 'skeptic' : 'lead';
  const workspace = options.workspace ?? ctx.openReviewer();
  if (options.workspace) refreshReviewerWorkspace(workspace, ctx.project, path.join(ctx.workspace, 'context'));
  const probeFiles = [];
  let previousResult;
  let firstStep;
  let askedToFinish = false;
  for (let attempt = 0; ; attempt++) {
    const { request, prompt, schema } = armARequest({ kind, family, definition: ctx.definition, workspace,
      acknowledgements: ctx.acknowledgements, ...options, probeFiles });
    const resumeNote = askedToFinish ? FINISH_ASSESSMENT : 'Continue your assignment using the returned checks.';
    const [result] = await ctx.dispatch([{ family, kind: attempt ? unitKind + '-probe-resume' : unitKind, role,
      cwd: workspace, prompt: previousResult ? prompt + LF + resumeNote : prompt,
      schema, resume: previousResult?.session ?? options.resume }]);
    firstStep ??= result.record.ordinal;
    const report = parseA(result.reply, request);
    if (report.status === 'complete') return { ...result, report, request, workspace };
    if (!report.probes?.length) {
      // A reviewer still incomplete with nothing left to ask for gets one turn to finish with what stays unverified.
      if (askedToFinish) throw new RunStop('incomplete', `Arm A ${unitKind} did not complete its assignment`);
      askedToFinish = true;
      previousResult = result;
      continue;
    }
    for (const probe of report.probes) {
      const name = `probe-${result.record.ordinal}-${probeFiles.length + 1}.json`;
      const evidence = await requestedProbe(ctx, round, probe, name, firstStep, result.record.ordinal);
      probeFiles.push(copyMessage(workspace, name, JSON.stringify(evidence, null, 2)));
    }
    previousResult = result;
  }
}

const parseJsonReply = text => JSON.parse(modelJsonText(text));

async function controller(ctx, kind, task, assignment, writable = false) {
  const [result] = await ctx.dispatch([{ family: 'claude', kind, role: 'controller', cwd: ctx.project,
    prompt: controllerPrompt(ctx.arm, task, { requirement: ctx.definition.requirement, ...assignment }),
    resume: ctx.controllerSession, writable, schema: controllers[kind] }]);
  ctx.controllerSession = result.session;
  const reply = parseJsonReply(result.reply);
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) throw new Error('Controller reply is not a JSON object');
  return reply;
}

function captureChoices(ctx, round, choices) {
  if (!Array.isArray(choices) || choices.some(choice => typeof choice.question !== 'string' || !choice.question.trim()
    || typeof choice.answer !== 'string' || !choice.answer.trim() || typeof choice.reason !== 'string' || !choice.reason.trim())) {
    throw new Error('Controller must record the question, answer and rationale for each user choice');
  }
  round.userChoices.push(...choices);
  ctx.acknowledgements.push(...choices.map(choice => `${choice.question} Policy decision: ${choice.answer}`));
}

function parseSkepticSeverity(value) {
  const text = value.trimStart().replaceAll('*', '').replaceAll('_', '').replaceAll(String.fromCharCode(96), '');
  const match = /^(?:[-+] +)?severity: *([a-z]+)(?:$|[^a-z])/i.exec(text)?.[1]?.toLowerCase();
  return ['critical', 'important', 'minor'].includes(match) ? match : null;
}

function recordEdits(round, changed, decisions, attributed, declared = new Set()) {
  const repairs = decisions.filter(item => item.action === 'repair');
  const scopeCandidates = round.scopeCandidates ??= [];
  const edits = round.edits ??= [];
  for (const file of changed) {
    const ownFindings = repairs.filter(item => item.surfaces.some(surface => surface.path === file)).map(item => item.id);
    const explicit = attributed.get(file);
    const findings = [...new Set(explicit ?? ownFindings.filter(id => !declared.has(id)))];
    edits.push({ path: file, findings });
    if (!findings.some(id => ownFindings.includes(id))) scopeCandidates.push({ path: file, findings });
  }
}

function countFreshRound(round) {
  round.freshCompletedAt = now();
}

async function armA(ctx, round) {
  let assessment = await aSession(ctx, round, 'codex', 'code');
  countFreshRound(round);
  const changedPaths = new Set();
  for (let reassessment = 0; ; reassessment++) {
    const findings = assessment.report.findings;
    const validations = findings.length ? (await aSession(ctx, round, 'claude', 'skeptic', { findings })).report.findings.map(item => ({
      ...item, severity: parseSkepticSeverity(item.value),
    })) : [];
    const decisions = decisionsFor('A', [{ family: 'codex', findings, verdicts: findings.map(finding => validations.find(item => item.id === finding.id)) }], round.number, reassessment);
    round.decisions.push(...decisions);
    const repair = decisions.filter(item => item.action === 'repair');
    if (!repair.length) return reassessment ? 'continue' : 'clean';
    const tree = String(git(ctx.project, ['write-tree'])).trim();
    const repairResponse = await controller(ctx, 'repair-a',
      'Apply the required repairs and leave optional findings as recorded. Return {actions: [{id, detail, files}], userChoices: [{question, answer, reason}]}. Include every assigned repair ID and give the project-relative files edited for it. If no edit is needed, use an empty files array and give the deciding evidence.',
      { decisions }, true);
    if (!Array.isArray(repairResponse.actions)
      || repair.some(item => repairResponse.actions.filter(action => action.id === item.id && typeof action.detail === 'string' && action.detail.trim()).length !== 1)) {
      throw new Error('Controller must account for each required repair');
    }
    // The controller may also note why other findings need no edit. An edit it reports for a finding the policy defers breaks the
    // decision policy and cannot be taken back once made, so it is recorded for the maintainer rather than stopping the run.
    const required = new Set(repair.map(item => item.id));
    const deviations = repairResponse.actions.filter(action => !required.has(action.id) && Array.isArray(action.files) && action.files.length);
    if (deviations.length) (round.policyDeviations ??= []).push(...deviations.map(action => ({ id: action.id, files: action.files, detail: action.detail })));
    captureChoices(ctx, round, repairResponse.userChoices);
    (round.repairBatches ??= []).push(repairResponse);
    const changed = findChanges(ctx.project, tree);
    const attributed = new Map();
    const declared = new Set();
    for (const { id, files } of repairResponse.actions) {
      if (files === undefined) continue;
      if (!Array.isArray(files) || files.some(file => !changed.includes(file))) throw new Error('Controller repair files must name observed edits');
      declared.add(id);
      for (const file of files) attributed.set(file, [...(attributed.get(file) ?? []), id]);
    }
    recordEdits(round, changed, decisions, attributed, declared);
    changed.forEach(file => changedPaths.add(file));
    round.changedFiles = [...changedPaths];
    round.fixTurns++;
    await ctx.verify(round);
    if (!changed.length) return 'continue';
    const pending = repair.filter(item => heavy(item.routedSeverity));
    if (!pending.length) return 'continue';
    assessment = await aSession(ctx, round, 'codex', 'code', { resume: assessment.session, previous: assessment.request.id, pending, workspace: assessment.workspace });
    (round.closures ??= []).push(...assessment.report.closures);
    (round.closureFindings ??= []).push(...assessment.report.findings);
  }
}

async function pairSkeptic(ctx, round, reviewer, brief) {
  if (!reviewer.findings.length) return { findings: [], reply: null };
  const family = other(reviewer.family);
  const workspace = ctx.openReviewer();
  const briefFile = copyMessage(workspace, 'review-brief.md', brief);
  const reviewFile = copyMessage(workspace, 'assigned-review.md', reviewer.reply);
  let prior;
  let firstStep;
  const evidence = [];
  for (let attempt = 0; ; attempt++) {
    const [step] = await ctx.dispatch([{ family, kind: attempt ? 'skeptic-probe-resume' : 'skeptic', role: 'skeptic', cwd: workspace, schema: pairSkepticSchema,
      prompt: pairSkepticPrompt(briefFile, reviewFile, [...ctx.definition.checks, ...(ctx.definition.probes ?? [])], evidence), resume: prior?.session }]);
    firstStep ??= step.record.ordinal;
    const report = pairSkepticReply(step.reply, reviewer.findings);
    if (!report.requestedCheck) {
      return { findings: report.findings, reply: step.reply };
    }
    const name = `probe-${step.record.ordinal}.json`;
    const result = await requestedProbe(ctx, round, report.requestedCheck, name, firstStep, step.record.ordinal);
    evidence.push(copyMessage(workspace, name, JSON.stringify(result, null, 2)));
    prior = step;
  }
}

async function corroborate(ctx, round, groups) {
  const refutations = groups.flatMap(group => group.verdicts.filter(item => item.verdict === 'refuted').map(validation =>
    ({ id: `${group.family}:${validation.id}`, validation, claim: group.findings.find(item => item.id === validation.id) })));
  if (!refutations.length) return;
  const reply = await controller(ctx, 'refutations-b',
    "Check each refutation against the finding's original concrete case. Return {refutations:[{id, corroborated, evidence}]}. If the case fails to support the refutation, mark it uncorroborated.",
    { refutations });
  if (!Array.isArray(reply.refutations) || reply.refutations.length !== refutations.length || refutations.some(item =>
    reply.refutations.filter(answer => answer.id === item.id && typeof answer.corroborated === 'boolean' && answer.evidence).length !== 1)) throw new Error('Controller must account for every refutation');
  round.refutations = reply.refutations;
  for (const group of groups) {
    for (const validation of group.verdicts.filter(item => item.verdict === 'refuted')) {
      if (!reply.refutations.find(item => item.id === `${group.family}:${validation.id}`).corroborated) {
        validation.reportedVerdict = validation.verdict;
        validation.verdict = 'unverified';
      }
    }
  }
}

// The benchmark's decision policy defers every optional minor finding in both arms, so an edit that answers no required finding is
// dropped and recorded rather than applied; an edit that answers a required finding is kept whatever else it names.
function withoutOptionalEdits(plan, requiredIds) {
  const dropped = [];
  const keep = changes => changes.filter(change => {
    const answersRequired = Array.isArray(change.findings) && change.findings.some(id => requiredIds.has(id));
    if (!answersRequired) dropped.push(change);

    return answersRequired;
  });
  const filtered = { ...plan, changes: keep(plan.changes ?? []), choices: (plan.choices ?? []).map(choice => ({ ...choice, options: choice.options.map(option => ({ ...option, changes: keep(option.changes) })) })) };

  return { plan: filtered, dropped };
}

// A pair reviewer sees the case under project/ in its private copy and may write edit paths relative to that copy. Such a prefix is
// stripped, unless the case itself has a top-level project entry, whose paths must then be taken as written.
function projectEditPaths(plan, project) {
  if (fs.existsSync(path.join(project, 'project'))) return plan;
  const strip = changes => changes.map(change => ({ ...change, path: change.path.replace(/^(?:\.\/)?project\//, '').replace(/^\.\//, '') }));

  return { ...plan, changes: strip(plan.changes), choices: plan.choices.map(choice => ({ ...choice, options: choice.options.map(option => ({ ...option, changes: strip(option.changes) })) })) };
}

function proposalReply(reply, previous, required, decisions = required) {
  const raw = parseJsonReply(reply);
  if (raw.accept != null) {
    const plan = raw;
    const acceptedTurn = typeof plan.accept === 'string' && /^[1-8]$/.test(plan.accept) ? Number(plan.accept) : plan.accept;
    if (!previous || acceptedTurn !== previous.turn || typeof plan.checks !== 'string' || !plan.checks.trim()
      || ['changes', 'noChange', 'choices'].some(field => plan[field]?.length)) throw new Error('Acceptance must name the exact current proposal and state what the reviewer checked');
    // An acceptance may still note differences or remaining points; the harness records them, and they change nothing it applies.
    return { ...plan, accept: acceptedTurn };
  }
  if (raw.checks != null || !['changes', 'noChange', 'choices', 'differences', 'peerPositions', 'remaining'].every(field => Array.isArray(raw[field]))) throw new Error('Pair turn did not supply a complete proposal');
  const ids = new Set(required.map(item => item.id));
  const known = new Set(decisions.map(item => item.id));
  for (const choice of raw.choices) {
    if (!choice.id || !choice.question || !Array.isArray(choice.options) || choice.options.length < 2
      || choice.options.some(option => !option.id || !Array.isArray(option.changes))) throw new Error('Pair proposal has an invalid choice');
  }
  for (const change of [...raw.changes, ...raw.choices.flatMap(choice => choice.options.flatMap(option => option.changes))]) {
    if (!Array.isArray(change.findings) || !change.findings.length || change.findings.some(id => !known.has(id))) throw new Error('Pair proposal edit names an unknown finding');
  }
  const { plan, dropped } = withoutOptionalEdits(raw, ids);
  const covered = new Set();
  for (const change of [...plan.changes, ...plan.choices.flatMap(choice => choice.options.flatMap(option => option.changes))]) {
    change.findings.filter(id => ids.has(id)).forEach(id => covered.add(id));
  }
  // A no-change entry may name any finding of the round, as the recipe lists every finding that needs no edit. An entry that names
  // no finding is an explanatory note: it covers nothing and changes no decision, so the run records it instead of failing.
  for (const entry of plan.noChange) {
    if (!entry.id || !entry.reason) throw new Error('Pair proposal has an invalid no-change entry');
    if (ids.has(entry.id)) covered.add(entry.id);
  }
  if (covered.size !== ids.size) throw new Error('Pair proposal does not cover every required finding');

  return { ...plan, droppedEdits: dropped };
}

async function negotiate(ctx, round, reviewers, groups, required) {
  const first = ctx.coin();
  round.coin = { value: first, mapping: reviewers.map(item => item.family), first: reviewers[first].family };
  let previous;
  for (let turn = 1; turn <= MAX_TURNS; turn++) {
    const reviewer = reviewers[(first + turn - 1) % 2];
    const peer = reviewers.find(item => item !== reviewer);
    const workspace = reviewer.workspace;
    const reviewFile = copyMessage(workspace, 'own-review.md', reviewer.reply);
    const peerFile = copyMessage(workspace, 'peer-review.md', peer.reply);
    const skepticFiles = groups.filter(group => group.skepticReply).map(group => copyMessage(workspace, `skeptic-on-${group.family}.md`, group.skepticReply));
    const previousMessage = previous && { ...previous, file: copyMessage(workspace, 'previous-proposal.md', value(path.join(ctx.output, previous.stepFile))) };
    const [step] = await ctx.dispatch([{ family: reviewer.family, kind: 'pair-turn', role: 'reviewer', cwd: workspace, schema: pairTurn,
      prompt: pairTurnPrompt(reviewFile, peerFile, skepticFiles, round.decisions, turn, previousMessage, turn <= 2),
      resume: reviewer.session }]);
    const plan = proposalReply(step.reply, previous, required, round.decisions);
    const update = { turn, family: reviewer.family, step: step.record.name, ...plan };
    if (previous && !plan.accept) {
      const before = previous.plan.changes.map(change => JSON.stringify(change));
      const after = plan.changes.map(change => JSON.stringify(change));
      update.editDifferences = {
        removed: previous.plan.changes.filter(change => !after.includes(JSON.stringify(change))),
        added: plan.changes.filter(change => !before.includes(JSON.stringify(change))),
      };
    }
    round.turns.push(update);
    round.fixTurns++;
    if (plan.accept) return previous;
    previous = { turn, stepFile: `steps/${step.record.name}/reply.md`, plan };
  }
  return null;
}

async function selectEdits(ctx, round, plan) {
  if (!plan.choices.length) return plan.changes;
  const reply = await controller(ctx, 'choices-b',
    'Choose the smallest option for each decision that would have gone to the user. Return {selections: [{id, option, reason}]}. Choose only among the options as written.',
    { choices: plan.choices });
  if (!Array.isArray(reply.selections) || reply.selections.length !== plan.choices.length
    || plan.choices.some(choice => reply.selections.filter(item => item.id === choice.id).length !== 1)) throw new Error('Controller must decide each accepted proposal choice');
  const changes = [...plan.changes];
  const choices = plan.choices.map(choice => {
    const selected = reply.selections.find(item => item.id === choice.id);
    const option = choice.options.find(item => item.id === selected.option);
    if (!option) throw new Error('Controller selected an option outside the accepted proposal');
    changes.push(...option.changes);
    return { question: choice.question, answer: option.id, reason: selected.reason };
  });
  captureChoices(ctx, round, choices);
  return changes;
}

async function finishPairLead(ctx, round, initial, family, workspace) {
  let step = initial;
  const evidence = [];
  let askedToFinish = false;
  for (;;) {
    const report = pairLeadReply(step.reply);
    if (report.status === 'complete') {
      for (const file of evidence) fs.unlinkSync(path.join(workspace, file));
      return { family, workspace, session: step.session, findings: report.findings, reply: step.reply };
    }
    if (!report.probes.length) {
      // As in arm A, a lead still incomplete with nothing left to ask for gets one turn to finish with what stays unverified.
      if (askedToFinish) throw new RunStop('incomplete', 'Pair lead did not complete its review');
      askedToFinish = true;
    } else {
      for (const probe of report.probes) {
        const name = `probe-${step.record.ordinal}-${evidence.length + 1}.json`;
        const result = await requestedProbe(ctx, round, probe, name, initial.record.ordinal, step.record.ordinal);
        evidence.push(copyMessage(workspace, name, JSON.stringify(result, null, 2)));
      }
    }
    const prompt = pairReviewPrompt(ctx.definition, ctx.acknowledgements, evidence);
    [step] = await ctx.dispatch([{ family, kind: 'pair-lead-probe-resume-' + family, role: 'reviewer', cwd: workspace, schema: pairLead,
      prompt: askedToFinish ? prompt + LF + FINISH_ASSESSMENT : prompt, resume: step.session }]);
  }
}

async function armB(ctx, round) {
  const brief = pairReviewPrompt(ctx.definition, ctx.acknowledgements);
  const leads = ['codex', 'claude'].map(family => ({ family, kind: 'pair-lead-' + family, role: 'reviewer', cwd: ctx.openReviewer(), prompt: brief, schema: pairLead }));
  const results = await ctx.dispatch(leads);
  const reviewers = [];
  for (const [index, result] of results.entries()) reviewers.push(await finishPairLead(ctx, round, result, leads[index].family, leads[index].cwd));
  countFreshRound(round);
  const groups = [];
  for (const reviewer of reviewers) {
    const skeptic = await pairSkeptic(ctx, round, reviewer, brief);
    groups.push({ ...reviewer, verdicts: skeptic.findings, skepticReply: skeptic.reply });
  }
  await corroborate(ctx, round, groups);
  round.decisions = decisionsFor('B', groups, round.number);
  round.uniqueFamilyCandidates = round.decisions.filter(finding => !round.decisions.some(otherFinding =>
    finding.family !== otherFinding.family && relatedSurfaces(finding.surfaces, otherFinding.surfaces))).map(finding => finding.id);
  const required = round.decisions.filter(item => item.action === 'repair');
  if (!required.length) return 'clean';
  const accepted = await negotiate(ctx, round, reviewers, groups, required);
  if (!accepted) {
    round.disputed = required.map(item => item.id);
    return 'turn-limit';
  }
  const filtered = withoutOptionalEdits(parseJsonReply(value(path.join(ctx.output, accepted.stepFile))), new Set(required.map(item => item.id)));
  const acceptedPlan = projectEditPaths(filtered.plan, ctx.project);
  const { dropped } = filtered;
  round.accepted = { turn: accepted.turn, file: accepted.stepFile };
  round.droppedEdits = dropped;
  const notes = acceptedPlan.noChange.filter(entry => !round.decisions.some(item => item.id === entry.id));
  if (notes.length) round.noChangeNotes = notes;
  const changes = await selectEdits(ctx, round, acceptedPlan);
  const applied = exactEdits(ctx.project, changes);
  const tree = String(git(ctx.project, ['write-tree'])).trim();
  if (applied.length) git(ctx.project, ['add', '--force', '--', ...applied]);
  round.changedFiles = findChanges(ctx.project, tree);
  const attributed = new Map();
  for (const change of changes) attributed.set(change.path, [...(attributed.get(change.path) ?? []), ...change.findings]);
  recordEdits(round, round.changedFiles, round.decisions, attributed);
  round.applied = changes;
  await ctx.verify(round);
  const checked = await controller(ctx, 'verify-b',
    'Inspect the applied proposal and the case checks. Return {assessment: "your assessment", gaps: [{path, location, evidence}]}. Include only gaps you found that neither the accepted proposal nor the reviewers already reported. Do not edit the case.',
    { acceptedPlan, changes, checks: round.checks });
  if (typeof checked.assessment !== 'string' || !checked.assessment.trim() || !Array.isArray(checked.gaps)
    || checked.gaps.some(gap => typeof gap.path !== 'string' || typeof gap.location !== 'string' || !gap.evidence)) throw new Error('Controller must report its verification and any gaps');
  round.controllerCheck = checked;
  return 'continue';
}

async function benchmark(definition, arm, destination, input, dependencies = {}) {
  if (!['A', 'B'].includes(arm)) throw new Error('Select arm A or B');
  const options = { defaultEstimate: DEFAULT_ESTIMATE, timeoutMs: DEADLINE_MS, ...input };
  if (!number(options.cap) || !options.cap || !number(options.defaultEstimate) || !options.defaultEstimate || !number(options.timeoutMs)
    || !options.timeoutMs || options.timeoutMs > 2147483647 || Object.values(options.estimates ?? {}).some(item => !number(item) || !item)) {
    throw new Error('Cap, estimates and timeout must be positive integers within the supported range');
  }
  if (definition.pilot && options.cap > PILOT_ARM_CAP) throw new Error('The pilot reserves at most 15000000 tokens per arm');
  if (options.claudeMaxBudgetUsd !== undefined && (!Number.isFinite(options.claudeMaxBudgetUsd) || options.claudeMaxBudgetUsd <= 0)) throw new Error('The Claude API budget must be positive');
  const finalReserve = options.skipFinal ? 0 : options.observedMax?.['final-assessment'] ?? options.estimates?.['final-assessment'] ?? options.defaultEstimate;
  if (!number(finalReserve) || finalReserve > options.cap) throw new Error('The final assessment reservation exceeds the arm cap');
  const output = replayDestination(definition.root, destination);
  const workspace = path.join(output, 'workspace');
  const project = path.join(workspace, 'project');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.mkdirSync(output);
  const summary = { arm, case: { runId: definition.runId, taskId: definition.taskId, receiptId: definition.receiptId }, cap: options.cap,
    stub: dependencies.host !== undefined, status: 'running', tokens: 0, tokensByRole: {}, usageComplete: true, firstDispatchAt: null, baselineChecks: [], rounds: [], steps: [] };
  const summaryFile = path.join(output, 'summary.json');
  const ctx = { arm, definition, output, workspace, project, acknowledgements: [...(definition.acknowledgements ?? [])], check: dependencies.check ?? runCheck, coin: dependencies.coin ?? (() => randomInt(2)) };
  ctx.dispatch = makeLedger(summary, output, options, dependencies.host ?? nativeHost);
  ctx.verify = async round => {
    const checks = round ? round.checks : summary.baselineChecks;
    // A round can run its checks more than once; each pass is judged on its own, so an earlier pass that a later repair
    // superseded neither skips a dependent check nor fails the clean verdict nor reaches the reviewers.
    const passStart = checks.length;
    const currentPass = () => checks.slice(passStart);
    for (const check of definition.checks) {
      const startedAt = now();
      if (check.dependsOnPrevious && currentPass().some(previous => previous.code !== 0 || previous.error)) {
        checks.push({ ...check, startedAt, endedAt: now(), code: null, error: 'Prior check failed', skipped: true });
        continue;
      }
      let result;
      try { result = await ctx.check(project, check); }
      catch (error) { result = { code: null, error: error.message }; }
      checks.push({ ...check, startedAt, endedAt: now(), ...result });
      writeJson(summaryFile, summary);
      if (result.descendantsReclaimed === false) throw new RunStop('incomplete', `Check process tree termination is unverified: ${result.error ?? 'no cleanup evidence'}`);
    }
    ctx.latestChecks = currentPass();
    refreshContext(workspace, project, definition, reviewerCheckEvidence(ctx.latestChecks, [[project, '<project>'], [output, '<run>']]));
  };
  let status = 'not-converged';
  try {
    summary.prepared = prepare(definition, project);
    const { truth, root, ...recordedCase } = definition;
    writeJson(path.join(output, 'case.json'), recordedCase);
    await ctx.verify(null);
    for (let number = 1; number <= MAX_ROUNDS; number++) {
      const round = { number, startedAt: now(), fixTurns: 0, decisions: [], userChoices: [], probes: [], checks: [], turns: [] };
      summary.rounds.push(round);
      const reviewerRoot = fs.mkdtempSync(path.join(path.dirname(output), 'review-inputs-'));
      ctx.openReviewer = () => reviewerWorkspace(reviewerRoot, project, path.join(workspace, 'context'));
      try {
        round.outcome = await (arm === 'A' ? armA : armB)(ctx, round);
      } finally {
        round.endedAt = now();
        removeOwnedDirectory(path.dirname(output), reviewerRoot);
        writeJson(summaryFile, summary);
      }
      if (round.outcome === 'continue') continue;
      status = round.outcome;
      if (status === 'clean' && ctx.latestChecks.some(item => item.code !== 0 || item.error)) status = 'checks-failed';
      break;
    }
  } catch (error) {
    status = error instanceof RunStop ? error.status : 'incomplete';
    summary.reason = error.message;
  }
  summary.status = status;
  summary.endedAt = now();
  summary.completedFreshRounds = summary.rounds.filter(round => round.freshCompletedAt).length;
  summary.freshRoundsToClean = status === 'clean' ? summary.completedFreshRounds : null;
  summary.fixTurns = summary.rounds.reduce((sum, round) => sum + round.fixTurns, 0);
  summary.wallClockMs = summary.firstDispatchAt ? Date.parse(summary.endedAt) - Date.parse(summary.firstDispatchAt) : null;
  summary.deferrals = summary.rounds.flatMap(round => round.decisions.filter(item => item.action === 'defer').map(item => item.id));
  summary.severityChanges = summary.rounds.flatMap(round => round.decisions.filter(item => item.skepticSeverity !== null && item.severity !== item.skepticSeverity)
    .map(item => ({ id: item.id, original: item.severity, skeptic: item.skepticSeverity, routed: item.routedSeverity })));
  summary.scopeCandidates = summary.rounds.flatMap(round => (round.scopeCandidates ?? []).map(edit => ({ round: round.number, ...edit })));
  summary.unparsedSkepticSeverities = arm === 'A'
    ? summary.rounds.flatMap(round => round.decisions.filter(item => item.skepticSeverity === null).map(item => item.id)) : [];
  const changedEarlier = new Set();
  summary.regressionCandidates = summary.rounds.flatMap(round => {
    const candidates = round.decisions.filter(item => item.action !== 'refute' && item.surfaces.some(surface => changedEarlier.has(surface.path))).map(item => item.id);
    round.changedFiles?.forEach(file => changedEarlier.add(file));
    return candidates;
  });
  summary.armTokens = summary.tokens;
  summary.armTokensByRole = { ...summary.tokensByRole };
  for (const round of summary.rounds) {
    const steps = summary.steps.filter(step => step.round === round.number);
    round.tokens = steps.some(step => step.tokens === null) ? null : steps.reduce((sum, step) => sum + step.tokens, 0);
    round.wallClockMs = Date.parse(round.endedAt) - Date.parse(round.startedAt);
  }
  writeJson(summaryFile, summary);
  if (FINAL_STATUSES.has(status) && summary.prepared) {
    const final = { status: 'running', checks: [], startedAt: now() };
    summary.finalAssessment = final;
    let inputRoot;
    try {
      await ctx.verify(final);
      if (options.skipFinal) {
        final.status = 'skipped';
      } else {
        inputRoot = fs.mkdtempSync(path.join(path.dirname(output), 'final-input-'));
        const task = blindAssessmentInput(project, inputRoot, definition, final.checks);
        const [assessment] = await ctx.dispatch([task], { final: true });
        final.report = parseFinal(assessment.reply);
        final.status = 'complete';
      }
    } catch (error) {
      final.status = 'incomplete';
      final.reason = error.message;
    } finally {
      if (inputRoot) removeOwnedDirectory(path.dirname(output), inputRoot);
      final.endedAt = now();
    }
  }
  summary.overrunTokens = Math.max(0, summary.tokens - summary.cap);
  writeJson(summaryFile, summary);
  return summary;
}

module.exports = { benchmark, exactEdits, relatedSurfaces };
