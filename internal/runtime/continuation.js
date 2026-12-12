'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { requireCondition } = require('./store');
const { hash, projectFile } = require('./evidence');
const { isPrivateCopyDirectory } = require('./copies');
const { workerIsActive } = require('./workers');
const { requirePermittedEffort } = require('./models');
const { changedSinceRaised, lostDecidingInput } = require('./finding-scope');
const { AGENT, PLUGIN_STORE, recordedHome } = require('./vibe');

// A reviewer's lineage: the request id of the fresh dispatch it began with. Resumed and replacement dispatches carry the lineage of
// the dispatch they continue, so a reviewer and its replacements own the same findings. A receipt or imported review names its dispatch
// as requestId, and an assignment or worker as id; records from earlier releases carry no lineage and are fresh dispatches of their own.
function lineageOf(record) {
  return record.lineage ?? record.requestId ?? record.id;
}

// The continuation a receipt, its assignment and its worker record: null for a fresh dispatch, and a resume's session.
function continuesRecord(continuation) {
  if (!continuation) return null;
  return { kind: continuation.kind, requestId: continuation.requestId, ...(continuation.kind === 'resumed' ? { session: continuation.session } : {}) };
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
  const latest = sameSession.filter(candidate => dispatchReceipt(root, candidate)).at(-1);
  requireCondition(latest.id === worker.id, 'superseded-dispatch', `A later dispatch continued this session; name ${latest.id} instead`);
  return { worker, receipt };
}

// The workers of a dispatch's native session: the dispatch itself and every worker on the same session and host. A worker's host is
// recorded only when its dispatch completes or resumes, so session identity decides membership.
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

// How closure continues with the dispatch a resume target names: 'replace' once a later dispatch of the lineage resumed that dispatch's
// session and failed in it, or ended after launching its host without saving any outcome, which leaves the session's state unknown,
// or when a Vibe session's retained source cannot be reused; otherwise 'resume'. A later receipt of the lineage becomes the named
// dispatch, so this resets only when a dispatch succeeds. An unreadable failure record counts as no saved outcome, and one from an
// earlier release, without sessionFailed, does not count.
function closureRoute(root, state, requestId) {
  const index = state.workers.findIndex(worker => worker.id === requestId);
  const named = state.workers[index];
  const receipt = named && dispatchReceipt(root, named);
  if (!receipt?.session) return 'resume';
  if (receipt.host === 'vibe' && vibeResumeSource(root, named, receipt).reason) return 'replace';
  const failed = state.workers.slice(index + 1).some(worker => {
    if (worker.taskId !== named.taskId || lineageOf(worker) !== lineageOf(named) || worker.continues?.kind !== 'resumed' || worker.continues.session !== receipt.session) return false;
    const failure = dispatchFailure(root, worker);
    if (failure.record) return failure.record.sessionFailed === true;

    return !workerIsActive(worker) && worker.pid !== undefined && !dispatchReceipt(root, worker);
  });

  return failed ? 'replace' : 'resume';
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
  requireCondition(!vibeSource?.reason, 'resume-unsupported', `Session ${receipt.session} on Vibe cannot be resumed: ${vibeSource?.reason}; replace the reviewer with review.replaces instead`);
  requireCondition(!resumed || !review.requiredModel || review.requiredModel === receipt.model, 'model-requirement', 'Explicit model requirements prohibit resuming a session of another model');
  // A resumed session keeps the effort it recorded, so one recorded at a refused effort is replaced rather than continued.
  if (resumed) requirePermittedEffort(receipt.effort, `; session ${receipt.session} ran at ${receipt.effort}, so replace it with review.replaces instead`);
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
    const named = review.dialogue.findingIds.map(id => target.findings.find(finding => finding.id === id));
    requireCondition(named.every(Boolean), 'unknown-finding', 'A dialogue turn names recorded findings');
    const owned = kind === 'skeptic' ? named.every(finding => finding.validation?.lineage === lineage) : named.every(raised);
    requireCondition(owned, 'foreign-finding', kind === 'skeptic' ? 'A skeptic discusses only findings its lineage validated' : 'A reviewer discusses only findings its lineage raised');
    return { candidates, continuation, continuationContext: { dialogueFindings: named.map(findingSummary) }, findings: kind === 'skeptic' ? named : [] };
  }
  const lastReport = target.reviews.filter(review => !review.relevance && lineageOf(review) === lineage).at(-1)?.revision ?? -1;
  // A spec finding that lost a deciding input recovers only by its restoration, so no answer is asked of it.
  const changed = target.findings.filter(raised).map(finding => ({ finding, drift: changedSinceRaised(root, finding) })).filter(entry => entry.drift && !lostDecidingInput(root, entry.finding));
  return {
    candidates, continuation, findings: [],
    continuationContext: {
      pendingClosures: target.findings.filter(finding => finding.pendingClosure?.lineage === lineage).map(findingSummary),
      changedSinceRaised: changed.map(({ finding, drift }) => ({ ...findingSummary(finding), changedPaths: drift.changedPaths })),
      dispositionsSince: target.findings.filter(finding => raised(finding) && (finding.dispositionRevision ?? -1) > lastReport).map(finding => ({ id: finding.id, localId: finding.localId, verdict: finding.validation?.verdict ?? null, disposition: finding.disposition, reason: finding.reason ?? null })),
      replacedFindings: resumed ? [] : target.findings.filter(raised).map(findingSummary),
    },
  };
}

module.exports = { closureRoute, continuesRecord, latestDispatchOf, lineageOf, resolveContinuation, sessionHolder, vibeResumeSource };
