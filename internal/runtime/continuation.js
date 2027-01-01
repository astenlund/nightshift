'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { requireCondition } = require('./store');
const { hash, projectFile } = require('./evidence');
const { isPrivateCopyDirectory } = require('./copies');
const { OTHER_REVIEWER, PURPOSES, isFreshAssessment, lineageOf, workerIsActive } = require('./workers');
const { requirePermittedEffort } = require('./models');
const { changedSinceRaised, lostDecidingInput } = require('./finding-scope');
const { AGENT, PLUGIN_STORE, recordedHome } = require('./vibe');

// The continuation a receipt, its assignment and its worker record: null for a fresh dispatch, a resume's session, and its purpose when
// the continuation finishes a fresh assessment or answers for repairs.
function continuesRecord(continuation) {
  if (!continuation) return null;
  return { kind: continuation.kind, requestId: continuation.requestId, ...(continuation.kind === 'resumed' ? { session: continuation.session } : {}), ...(continuation.purpose ? { purpose: continuation.purpose } : {}) };
}

// The receipt of a review or skeptic dispatch, or null. The runtime writes one only after the assessment and every check after it
// succeeded, so it, not the worker's status, establishes completion and attribution: a failed final bookkeeping write or a
// reconciliation can leave the two disagreeing, and a lineage whose receipt was imported must stay continuable. A receipt that cannot
// be read, as an interrupted write by an earlier release can leave one, establishes nothing, so status and recovery keep working.
function dispatchReceipt(root, worker) {
  if (!['reviewer', 'skeptic'].includes(worker.role) || !worker.artifactDirectory) return null;
  const file = projectFile(root, `${worker.artifactDirectory}/receipt.json`);
  if (!fs.existsSync(file)) return null;
  try {
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    return receipt !== null && typeof receipt === 'object' ? receipt : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

// The dispatch a continuation names, with its receipt: a review or skeptic dispatch of this target that produced a receipt and is the
// latest such dispatch on its native session, with no active or unverified worker still holding that session.
function continuedDispatch(root, state, target, requestId) {
  const worker = state.workers.find(candidate => candidate.id === requestId && ['reviewer', 'skeptic'].includes(candidate.role));
  requireCondition(worker, 'unknown-dispatch', 'No review or skeptic dispatch of this run has that request id');
  requireCondition(worker.taskId === target.id, 'foreign-dispatch', 'The named dispatch assessed another task');
  const receipt = dispatchReceipt(root, worker);
  requireCondition(receipt, 'incomplete-dispatch', 'Only a dispatch that produced a receipt can be continued');
  requireCondition(typeof receipt.session === 'string' && receipt.session.trim(), 'sessionless-dispatch', 'The named dispatch recorded no native session');
  const sameSession = sessionWorkers(state, worker, receipt);
  requireCondition(!sameSession.some(workerIsActive), 'session-held', 'An active or unverified worker holds this native session; reconcile it before continuing the session');
  const latest = latestOnSession(root, state, worker, receipt);
  requireCondition(latest.id === worker.id, 'superseded-dispatch', `A later dispatch continued this session; name ${latest.id} instead`);
  return { worker, receipt };
}

// The workers of a dispatch's native session: the dispatch itself and every worker on the same session and host. A worker's host is
// recorded only when its dispatch completes or resumes, so session identity decides membership.
// The dispatch that a continuation of this native session has to name: the latest one that saved a receipt.
function latestOnSession(root, state, worker, receipt) {
  return sessionWorkers(state, worker, receipt).filter(candidate => dispatchReceipt(root, candidate)).at(-1);
}

function sessionWorkers(state, worker, receipt) {
  return state.workers.filter(candidate => candidate === worker || candidate.session === receipt.session && (candidate.host ?? receipt.host) === receipt.host);
}

// The active or unverified worker holding the native session of a dispatch, which continuing that session would refuse with
// session-held, or null.
function sessionHolder(root, state, requestId) {
  const worker = state.workers.find(candidate => candidate.id === requestId);
  const receipt = worker && dispatchReceipt(root, worker);
  if (!receipt?.session) return null;

  return sessionWorkers(state, worker, receipt).find(workerIsActive) ?? null;
}

// The latest dispatch of a reviewer lineage on an owner that produced a receipt, which a resume or replacement names, or null.
function latestDispatchOf(root, state, owner, lineage) {
  return state.workers.filter(worker => worker.taskId === owner.id && lineageOf(worker) === lineage && dispatchReceipt(root, worker)).at(-1)?.id ?? null;
}

// The failure record a dispatch saved before it threw: absent when none was saved, unreadable when a record exists but cannot be read.
function dispatchFailure(root, worker) {
  if (!worker.artifactDirectory) return { saved: false };
  const file = projectFile(root, `${worker.artifactDirectory}/failure.json`);
  if (!fs.existsSync(file)) return { saved: false };
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    return record !== null && typeof record === 'object' ? { saved: true, record } : { saved: true, record: null };
  } catch (error) {
    if (error instanceof SyntaxError) return { saved: true, record: null };
    throw error;
  }
}

// What a Vibe lineage resumes from, since a resumed Vibe session keeps the directory it started in: the dispatch's private copy, which
// the resume refreshes at the same path, and the attempt's retained session journal, plugin store and reviewer prompt, which seed the
// resumed attempt's home. Each is project-relative. Returns the source, or the reason the session cannot be resumed: the copy is not
// recorded as a private copy, it still holds a project folder (an unproven or foreign holder), the receipt's attribution evidence no
// longer has its recorded hashes, its recorded Vibe home does not name an isolation home, or a retained store is missing.
function vibeResumeSource(root, worker, receipt) {
  const refusal = reason => ({ reason });
  let assignment;
  try {
    assignment = JSON.parse(fs.readFileSync(projectFile(root, `${worker.artifactDirectory}/request.json`), 'utf8'));
  } catch {
    // Without its saved assignment the dispatch's private copy is unknown.
    return refusal('its saved assignment cannot be read');
  }
  const workspace = typeof assignment?.workspace === 'string' ? assignment.workspace : null;
  if (workspace === null || !isPrivateCopyDirectory(root, path.join(fs.realpathSync.native(root), ...workspace.split('/')))) return refusal('its private copy is not recorded');
  if (fs.existsSync(path.join(root, ...workspace.split('/'), 'project'))) return refusal('its private copy still holds a project folder');
  const evidence = receipt.attributionEvidence;
  if (!Array.isArray(evidence) || evidence.length === 0) return refusal('its receipt lists no attribution evidence');
  for (const item of evidence) {
    let current;
    try {
      current = hash(fs.readFileSync(projectFile(root, item.path)));
    } catch {
      // A missing or unreadable attribution file no longer has its recorded hash.
      current = null;
    }
    if (current !== item.sha256) return refusal(`its attribution evidence changed after collection: ${item.path}`);
  }
  const attempt = path.posix.dirname(receipt.eventFile);
  // Receipts from releases before the short isolation directories record no home, which was the attempt's own vibe-home folder.
  const legacyHome = !Object.hasOwn(receipt, 'vibeHome');
  if (!legacyHome && recordedHome(root, receipt.vibeHome) === null) return refusal('its recorded Vibe home is not an isolation home');
  const home = legacyHome ? `${attempt}/vibe-home` : receipt.vibeHome;
  const source = { workspace, session: `${attempt}/vibe/session`, plugins: `${home}/${PLUGIN_STORE.join('/')}`, prompt: `${home}/prompts/${AGENT}.md` };
  for (const [name, relative] of Object.entries(source)) {
    if (name !== 'workspace' && !fs.existsSync(path.join(root, ...relative.split('/')))) return refusal(`its retained ${name} is missing at ${relative}`);
  }

  return source;
}

// The number of resumes in a row that may bring probe results without a complete report before a new reviewer takes over.
const PROBE_RESUMES = 2;

// Whether a lineage's latest reports show that another resume would not bring a complete report. Either its unfinished answer for repairs
// asks for no probe, so a resume has nothing to deliver, or its reviewer keeps asking for probes: the report that began the current phase
// and every resume after it, up to the bound, are incomplete. A phase is the original assessment or the answer for its repairs. A dispatch
// without a receipt does not count, and neither do relevance calls and dialogue turns.
function cannotFinish(root, state, named) {
  const receipts = state.workers.filter(worker => worker.taskId === named.taskId && lineageOf(worker) === lineageOf(named))
    .map(worker => dispatchReceipt(root, worker)).filter(receipt => receipt && !receipt.relevance && !receipt.dialogue).reverse();
  const [latest] = receipts;
  if (latest?.status === 'incomplete' && latest.continues && !isFreshAssessment(latest) && !latest.probes?.length) return true;
  let resumes = 0;
  for (const [index, receipt] of receipts.entries()) {
    if (receipt.status !== 'incomplete') return false;
    const previous = receipts[index + 1];
    if (receipt.continues?.kind !== 'resumed' || !previous || isFreshAssessment(previous) !== isFreshAssessment(receipt)) return false;
    if (previous.status === 'incomplete' && ++resumes === PROBE_RESUMES) return true;
  }

  return false;
}

// The paths that a dispatch selected beyond the inventory: a spec assessment's declared deciding inputs, or the files another kind named.
function selectedPaths(receipt) {
  return receipt.kind === 'spec' ? receipt.snapshot.files.map(file => file.path) : receipt.contextSnapshot?.includedPaths ?? [];
}

// Whether resuming an incomplete fresh assessment only finishes it: no repair was recorded and no later fresh assessment started since the
// lineage began, and what it reviewed is unchanged, compared as its gate compares it. The report then counts as the assessment it
// completes.
function finishesAssessment(state, target, receipt) {
  if (receipt.status !== 'incomplete' || receipt.kind === 'skeptic' || receipt.relevance || receipt.dialogue || !isFreshAssessment(receipt)) return false;
  const began = state.workers.find(worker => worker.id === lineageOf(receipt))?.registeredRevision;
  if (!Number.isSafeInteger(began)) return false;
  const owners = [...state.tasks, ...(state.closing?.docs ? [state.closing.docs] : [])];
  if (owners.some(owner => (owner.lastRepair?.revision ?? -1) >= began)) return false;
  const { historicalImport, laterAssessmentStarted } = require('./lifecycle');

  return !laterAssessmentStarted(state, target, receipt.kind, lineageOf(receipt)) && !historicalImport(state, target, receipt);
}

// How closure continues with the dispatch a resume target names: 'replace' once a later dispatch of the lineage resumed that dispatch's
// session and failed in it, could not find or start its host's program, or ended after launching its host without saving any outcome, which
// leaves the session's state unknown, when its reports show that its reviewer cannot finish, or when a Vibe session's retained
// source cannot be reused or its host was refused before the resume could start; otherwise 'resume'. A later receipt of the lineage
// becomes the named dispatch, so this resets only when a dispatch succeeds. An unreadable failure record counts as no saved outcome, and
// one from an earlier release, without sessionFailed, does not count.
function closureRoute(root, state, requestId) {
  const index = state.workers.findIndex(worker => worker.id === requestId);
  const named = state.workers[index];
  const receipt = named && dispatchReceipt(root, named);
  if (!receipt?.session) return 'resume';
  if (named.resumeRefused || cannotFinish(root, state, named)) return 'replace';
  if (receipt.host === 'vibe' && vibeResumeSource(root, named, receipt).reason) return 'replace';
  const failed = state.workers.slice(index + 1).some(worker => {
    if (worker.taskId !== named.taskId || lineageOf(worker) !== lineageOf(named) || worker.continues?.kind !== 'resumed' || worker.continues.session !== receipt.session) return false;
    const failure = dispatchFailure(root, worker);
    if (failure.record) return failure.record.sessionFailed === true || ['host-unavailable', 'host-start-failed'].includes(failure.record.code);

    return !workerIsActive(worker) && worker.pid !== undefined && !dispatchReceipt(root, worker);
  });

  return failed ? 'replace' : 'resume';
}

// Where a reviewer lineage continues on an owner: the dispatch that a resume or replacement names, or null when none left a receipt, and
// whether to resume or replace it. `unread` marks a lineage with a file that the system cannot read, which leaves both unknown until it
// can, so that status holds this lineage alone. `route` false leaves the choice between resuming and replacing out.
function lineageRoute(root, state, owner, lineage, { route = true } = {}) {
  try {
    const requestId = latestDispatchOf(root, state, owner, lineage);

    return { requestId, continue: requestId && route ? closureRoute(root, state, requestId) : 'resume' };
  } catch (error) {
    if (!error.syscall) throw error;

    return { requestId: null, continue: 'resume', unread: true };
  }
}

// What a finding looks like to a reviewer or skeptic continuing an exchange about it.
function findingSummary(finding) {
  const judged = verdict => (Array.isArray(finding.validation?.surfaces) ? finding.validation.surfaces.filter(surface => surface?.verdict === verdict).map(surface => ({ path: surface.path, location: surface.location })) : []);

  return {
    id: finding.id, localId: finding.localId, severity: finding.severity, consequence: finding.consequence, evidence: finding.evidence,
    ...(finding.surfaces ? { surfaces: finding.surfaces, basis: finding.basis ?? [], confirmedSurfaces: judged('confirmed'), refutedSurfaces: judged('refuted') } : {}),
    verdict: finding.validation?.verdict ?? null, skepticEvidence: finding.validation?.evidence ?? null, repairProposal: finding.validation?.repairProposal ?? null,
    disposition: finding.disposition, reason: finding.reason ?? null, repaired: Boolean(finding.repaired), pendingClosure: Boolean(finding.pendingClosure), dialogue: finding.dialogue ?? [],
  };
}

// Refuses the resume of a reviewer that has nothing left to answer: its latest report, applicability calls and dialogue turns aside, is
// complete. The caller has established that no repair and no changed finding awaits its answer.
function requireUnfinished(root, state, target, lineage) {
  const latest = state.workers.filter(worker => worker.taskId === target.id && lineageOf(worker) === lineage)
    .map(worker => dispatchReceipt(root, worker)).filter(receipt => receipt && !receipt.relevance && !receipt.dialogue).at(-1);
  const unrepaired = target.findings.filter(finding => finding.raisedBy?.lineage === lineage && require('./lifecycle').repairDue(finding)).map(finding => finding.id);
  const reason = unrepaired.length > 0
    ? `record the repair of ${unrepaired.join(', ')} with repair first, since a reviewer checks only recorded repairs`
    : 'it owes no check of a repair; dispatch a fresh reviewer for another assessment';
  requireCondition(latest?.status !== 'complete', 'nothing-to-answer', `The last report of this reviewer is complete and nothing awaits its answer: ${reason}`);
}

// Resolves review.resume or review.replaces against the run record. Returns null for a fresh dispatch; otherwise the candidates to
// run, the continuation the receipt records, the context the prompt carries, and for a skeptic's dialogue turn its assigned findings.
function resolveContinuation(root, state, target, review) {
  const requestId = review.resume ?? review.replaces;
  if (requestId === undefined) return null;
  const { worker, receipt } = continuedDispatch(root, state, target, requestId);
  const kind = review.kind ?? 'code';
  requireCondition(receipt.kind === kind, 'wrong-review-kind', `The named dispatch was a ${receipt.kind} assessment, not ${kind}`);
  requireCondition(kind !== 'skeptic' || review.dialogue, 'invalid-continuation', 'A skeptic is continued only for a dialogue turn; validate a new finding with a fresh skeptic');
  const lineage = lineageOf(receipt);
  const resumed = review.resume !== undefined;
  // A resumed Vibe session keeps the directory it started in, so it resumes only from the retained source it can reuse, refused before
  // anything launches otherwise.
  const vibeSource = resumed && receipt.host === 'vibe' ? vibeResumeSource(root, worker, receipt) : null;
  requireCondition(!vibeSource?.reason, 'resume-unsupported', `Session ${receipt.session} on Vibe cannot be resumed: ${vibeSource?.reason}; ${OTHER_REVIEWER}`);
  requireCondition(!resumed || !review.requiredModel || review.requiredModel === receipt.model, 'model-requirement', 'Explicit model requirements prohibit resuming a session of another model');
  // A resumed session keeps the effort it recorded, so one recorded at a refused effort is replaced rather than continued.
  if (resumed) requirePermittedEffort(receipt.effort, `; session ${receipt.session} ran at ${receipt.effort}, so ${OTHER_REVIEWER}`);
  // The thread total the receipt recorded is the starting total only while no later attempt has used the session since. A later
  // dispatch holds the session from registration, but one that never launched a host, recording no pid, never used it.
  const usedSince = state.workers.slice(state.workers.indexOf(worker) + 1).some(candidate => candidate.session === receipt.session && candidate.pid !== undefined);
  const continuation = { kind: resumed ? 'resumed' : 'replacement', requestId, lineage, ...(resumed ? { session: receipt.session, priorThreadTokens: usedSince ? null : receipt.threadTokens ?? null } : {}), ...(vibeSource ? { vibe: vibeSource } : {}) };
  const candidates = resumed ? [{ host: receipt.host, model: receipt.model, effort: receipt.effort }] : review.candidates;
  const raised = finding => finding.raisedBy?.lineage === lineage;
  if (review.relevance) {
    const original = target.reviews.find(candidate => candidate.requestId === review.relevance.requestId && !candidate.relevance);
    requireCondition(original && lineageOf(original) === lineage, 'foreign-assessment', 'Relevance resumes or replaces the originating assessment lineage');
    return { candidates, continuation, continuationContext: null, findings: [] };
  }
  if (review.dialogue) {
    const unknown = review.dialogue.findingIds.filter(id => !target.findings.some(finding => finding.id === id));
    requireCondition(unknown.length === 0, 'unknown-finding', `A dialogue turn names recorded findings, and task ${target.id} holds none with these ids: ${unknown.join(', ')}`);
    const named = review.dialogue.findingIds.map(id => target.findings.find(finding => finding.id === id));
    const owned = kind === 'skeptic' ? named.every(finding => finding.validation?.lineage === lineage) : named.every(raised);
    requireCondition(owned, 'foreign-finding', kind === 'skeptic' ? 'A skeptic discusses only findings its lineage validated' : 'A reviewer discusses only findings its lineage raised');
    return { candidates, continuation, continuationContext: { dialogueFindings: named.map(findingSummary) }, findings: kind === 'skeptic' ? named : [] };
  }
  const lastReport = target.reviews.filter(review => !review.relevance && lineageOf(review) === lineage).at(-1)?.revision ?? -1;
  const pendingClosures = target.findings.filter(finding => finding.pendingClosure?.lineage === lineage);
  if (pendingClosures.length > 0) {
    // A replacement runs in a session of its own, so the session check above does not see it.
    const checking = state.workers.find(candidate => candidate.taskId === target.id && lineageOf(candidate) === lineage && candidate.continues?.purpose === PURPOSES.repairs && workerIsActive(candidate));
    requireCondition(!checking, 'repair-check-running', `Reviewer ${checking?.id} already gives this repair check; wait for it, or reconcile it, before you dispatch another`);
    const saved = require('./lifecycle').savedAnswer(state, target, lineage);
    requireCondition(!saved, 'repair-check-unrecorded', `A saved report already gives this repair check; record it with review instead of dispatching another: ${saved}`);
    continuation.purpose = PURPOSES.repairs;
  }
  else if (resumed && finishesAssessment(state, target, receipt)) continuation.purpose = PURPOSES.assessment;
  // A spec finding that lost a deciding input recovers only by its restoration, so no answer is asked of it.
  const changed = target.findings.filter(raised).map(finding => ({ finding, drift: changedSinceRaised(root, finding) })).filter(entry => entry.drift && !lostDecidingInput(root, entry.finding));
  if (resumed && pendingClosures.length === 0 && changed.length === 0) requireUnfinished(root, state, target, lineage);
  return {
    candidates, continuation, findings: [],
    // The report counts as the assessment it finishes, so the resume keeps every path that the assessment selected or excluded.
    ...(continuation.purpose === PURPOSES.assessment ? { inheritedPaths: selectedPaths(receipt), inheritedExclusions: receipt.contextSnapshot?.excludedPaths ?? [], inheritedContent: receipt.contextSnapshot?.files ?? [] } : {}),
    continuationContext: {
      pendingClosures: pendingClosures.map(findingSummary),
      ...(continuation.purpose === PURPOSES.assessment ? { recordedFindings: target.findings.filter(raised).map(findingSummary) } : {}),
      changedSinceRaised: changed.map(({ finding, drift }) => ({ ...findingSummary(finding), changedPaths: drift.changedPaths })),
      dispositionsSince: target.findings.filter(finding => raised(finding) && (finding.dispositionRevision ?? -1) > lastReport).map(finding => ({ id: finding.id, localId: finding.localId, verdict: finding.validation?.verdict ?? null, disposition: finding.disposition, reason: finding.reason ?? null })),
      replacedFindings: resumed ? [] : target.findings.filter(raised).map(findingSummary),
    },
  };
}

module.exports = { closureRoute, continuesRecord, dispatchReceipt, finishesAssessment, latestOnSession, lineageRoute, resolveContinuation, selectedPaths, sessionHolder, vibeResumeSource };
