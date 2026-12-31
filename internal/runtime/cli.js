#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { RunStore, requireCondition } = require('./store');
const { ReviewStore } = require('./review-store');
const { isReviewContext } = require('./records');
const { REVIEW_TARGET, reviewInput, openReview, assertRepairScope } = require('./review-context');
const { addedSpecs, admitReviewReceipt, assertAction, prepareImport, commitmentBindingFor, commitmentsFor, dispatchCoverage, examinesOtherInputs, findingKind, obligationBrief, probeEvidenceFor, repairsCovered, repeatedFreshReviewer, targetById, transition } = require('./lifecycle');
const { DEFAULT_REVIEW_TIMEOUT_MS, dispatchReview, selectionMetadata, validateBase, validateRequest } = require('./review');
const { exhaustedLimit, remainingTime, requireDispatchFits } = require('./limits');
const { HOST_REFUSALS, eligibleCandidates } = require('./vibe');
const { prepareProbe, runProbe } = require('./probes');
const { baselineHeld, baselineSelection, heldPaths, recordedContent, recordedSurfaces, repairInputs, requireRaisedInputs, savedBasis, savedSurfaces, scopeOf } = require('./finding-scope');
const { requireSharedContent, unlistedContent, unlistedEntries } = require('./unlisted-inputs');
const { scratchStatus } = require('./scratch');
const { awaitWorker } = require('./wait');
const { admitEntry, executionResources, savedResources } = require('../releases/entry');
const { isReadOnlyAction, isRuntimeAction, unknownActionMessage } = require('./actions');
const { assertControllerClaim, controllerClaim, observeController } = require('./ownership');
const { reservedCheck, reservedOperation } = require('./operations');
const { continuesRecord, dispatchReceipt, resolveContinuation, selectedPaths } = require('./continuation');
const { readReceipt } = require('./review-receipt');
const { forbiddenReviewSessions } = require('./records');
const { lineageOf } = require('./workers');
const { RESUME_REFUSED, onlyDispatchesSince, overDispatchWrites } = require('./dispatch-writes');
const { information, inspectionFailureDetail } = require('../releases/processes');
const { captureReviewModel, reviewModelsForFindings, reviewModelDigest } = require('./review-model');
const { governedBy, resolveGovernance } = require('./spec-readiness');

function requireRuntimeAction(request) {
  requireCondition(isRuntimeAction(request?.action), 'invalid-request', unknownActionMessage(request?.action));
}

// The most revisions whose full state one history response returns.
const HISTORY_STATE_LIMIT = 10;

// Every transition of the run without its state, or the full states of one bounded revision range.
function history(store, request) {
  const id = request.runId ?? store.read()?.id;
  requireCondition(id, 'missing-state', 'No saved Nightshift run');
  if (request.fromRevision === undefined && request.toRevision === undefined) return store.transitions(id);
  const from = request.fromRevision;
  const to = request.toRevision ?? from;
  requireCondition(Number.isSafeInteger(from) && from >= 0 && Number.isSafeInteger(to) && to >= from && to - from < HISTORY_STATE_LIMIT, 'invalid-history-range',
    `History returns full states for fromRevision through toRevision, at most ${HISTORY_STATE_LIMIT} revisions; omit both to list every transition without state`);
  return store.history(id, { fromRevision: from, toRevision: to });
}

// A completed delivery cannot be adopted and its owning session may be gone, so another admitted session of the same project,
// in the run's resource mode and store, may record the recipient's reply to its morning report. Nothing else is opened to it.
// Reads a status record in full and, for a complete delivery, its closing outcome and whether it is the selection, all in one read
// transaction so they describe one revision. A record-local failure is the record's Unavailable outcome, never discharged.
function statusRead(store, runId) {
  if (store.kind !== 'delivery') return { state: store.read(runId), judged: null };
  store.db.exec('BEGIN');
  try {
    const state = store.read(runId);
    if (!state || state.status !== 'complete') return { state, judged: null };
    const outcomes = require('./delivery-outcome');
    // The per-record judgment is total, so a refusal here is the store's own, which status reports as a store-level refusal.
    const entry = outcomes.readOutcomes(store.db, store.root, { ids: [state.id], inTransaction: true }).byId.get(state.id) ?? null;
    // The selection is named by the active table alone, so a damaged selection row cannot fail another record's status.
    const selected = store.db.prepare('SELECT id FROM active WHERE singleton=1').get()?.id ?? null;

    return { state, judged: entry && { ...entry, current: selected === state.id } };
  } finally { store.db.exec('ROLLBACK'); }
}

// A complete delivery's closing outcome for its status brief (.nightshift/specs/post-completion-closing-hold.md commitment 3), or
// undefined for any other record. Status has read the record in full, so its routes are authoritative: a close the saved workers'
// adoption-eligibility verdict refuses names that refusal in place of the close route. Routing inspects processes, so it runs after the
// read transaction ends, on the state that transaction read.
function handoverOutcome(state, judged, dependencies) {
  if (!judged) return undefined;
  const outcomes = require('./delivery-outcome');

  return outcomes.brief(state.id, judged.judgment, outcomes.routesFor(state, judged.judgment, { current: judged.current, dependencies }).routed);
}

function confirmCompletedReport(store, state, request, resources) {
  const { host, session } = request.actor ?? {};
  requireCondition(['claude', 'codex'].includes(host) && typeof session === 'string' && session.trim(), 'invalid-request', 'report-delivered.actor must name the confirming host session');
  const admitted = state.resourceMode === 'bound' ? resources?.session === session && resources.store === executionResources(state)?.store : !resources;
  requireCondition(admitted, 'bound-runtime-required', 'Confirm a completed delivery\'s report only through an admitted session of its resource mode and store');
  requireCondition(state.revision === request.revision, 'stale-state', 'Run changed; read current obligations before retrying');
  assertAction(state, request);

  return obligationBrief(store.update(request.actor, state.revision, request.action, current => transition(current, request), { recipientConfirmation: true }));
}

// What a dispatch's findings hold until they are recorded, named with its result: importing, validating and disposing them compare their
// inputs with current files, so an edit made first stales them. A lead's findings hold the scopes import will resolve for them; a skeptic's
// verdicts hold the scopes of the recorded findings they judge, and for a finding not yet recorded the paths of the claim it was assigned,
// whose lead receipt must be imported first. Null for a receipt that carries no findings.
function beforeEditing(task, receipt, claims = []) {
  if (!Array.isArray(receipt.findings) || receipt.findings.length === 0) return null;
  const skeptic = receipt.kind === 'skeptic';
  let held;
  let unrecorded = [];
  if (skeptic) {
    const judged = receipt.findings.map(verdict => task.findings.find(saved => saved.id === verdict.id)).filter(Boolean);
    unrecorded = receipt.findings.map(verdict => verdict.id).filter(id => !task.findings.some(saved => saved.id === id));
    const assigned = unrecorded.map(id => claims.find(claim => claim?.id === id)).filter(Boolean);
    held = heldPaths([{ findings: judged.map(finding => ({ ...finding, disposition: null })) }]);
    held.paths = [...new Set([...held.paths, ...assigned.flatMap(claim => [...(claim.surfaces ?? []).map(surface => surface.path), ...(claim.basis ?? [])])])].sort();
  } else {
    const resolved = receipt.findings.map(finding => ({ id: finding.id, reviewKind: receipt.kind, surfaces: finding.surfaces, basis: finding.basis, ...recordedSurfaces(finding, receipt, receipt.kind === 'spec') }));
    held = heldPaths([{ findings: resolved }]);
  }
  const steps = skeptic ? 'Record each verdict with validate and each disposition with dispose' : 'Import this receipt with review, then validate and dispose its findings,';
  const anywhere = held.unscopedFindings.length > 0 ? `; findings without a resolved scope hold every file until then: ${held.unscopedFindings.join(', ')}` : '';
  const first = unrecorded.length > 0 ? `; import the lead receipt with review first for findings not yet recorded: ${unrecorded.join(', ')}` : '';

  return { ...held, message: `${steps} before editing ${held.paths.length > 0 ? held.paths.join(', ') : 'the files they concern'}${anywhere}${first}` };
}

async function execute(root, request, dependencies = {}) {
  requireRuntimeAction(request);
  const target = require('./targets').runtimeTarget(request);
  const creatingDelivery = request.action === 'handover' && Object.hasOwn(request, 'tasks');
  const openingReview = request.action === 'open-review';
  if (openingReview) reviewInput(request);
  // The user's decision to leave the unfinished work of old stores belongs to the project rather than to a run (commitment 2).
  if (request.action === 'leave-old-work') return require('./old-store-gate').leaveOldWork(root, request);
  const store = target.kind === 'review'
    ? new ReviewStore(root, { create: openingReview, contextId: request.reviewContextId })
    : new RunStore(root, { create: creatingDelivery });
  try {
    if (creatingDelivery || openingReview) {
      const resources = savedResources(dependencies.resourceContext);
      if (resources) requireCondition(request.controller?.session === resources.session, 'resource-owner-mismatch', 'Controller identity does not match its admitted session');
      const observation = observeController(store.root, request.controller, dependencies);
      requireCondition(observation.process, 'controller-claim-unavailable', observation.reason);
      if (openingReview) {
        const context = openReview(store, request, resources, resources ? 'bound' : 'development', controllerClaim(request.controller, observation, 0));
        return { ...context, reviewContextId: context.id, scratch: scratchStatus(store.root) };
      }
      // Every run created through the runtime carries the docs gate; only fixtures reproducing earlier releases create one without it.
      requireCondition(request.runId === undefined || store.read()?.id === request.runId, 'wrong-run', 'An acceptance selector must name the actual current delivery');
      const created = store.create({ ...request, resources, resourceMode: resources ? 'bound' : 'development', controllerClaim: controllerClaim(request.controller, observation, 0), docsGate: true });
      // A Claude Code handover tells the user when no SessionStart event shows that the hooks run (commitment 11), and every handover names
      // the release its run uses, so a session that loaded another release's skills learns which instructions apply.
      const hookEvidence = created.kind === 'delivery' ? require('./reminders').hookEvidence(store.root, created) : null;
      const release = dependencies.resourceContext?.release ?? null;

      // The scratch status carries the warning that .tmp is not ignored before any agent writes scratch there.
      return { ...created, controllerReady: created.status === 'running', hookEvidence, ...(release ? { release } : {}), scratch: scratchStatus(store.root) };
    }
    if (store.kind === 'review') request = { ...request, runId: store.contextId, taskId: request.taskId ?? REVIEW_TARGET };
    if (request.action === 'status') {
      const { state, judged } = statusRead(store, request.runId);
      requireCondition(state, 'missing-state', 'No saved Nightshift run');
      // The judgment beside its brief gives each cause's needs, from which the conditions name the owner's ways for that cause.
      return obligationBrief(state, state.root, { handoverOutcome: handoverOutcome(state, judged, dependencies), handoverJudgment: judged?.judgment });
    }
    if (request.action === 'history') return history(store, request);
    if (request.action === 'inspect') return store.read(request.runId);
    // Awaited so the store stays open until the observation finishes; the finally below closes it.
    if (request.action === 'wait') return await awaitWorker(store, request, dependencies);
    // A dispatch rereads it after a Vibe pre-launch check, which other writers can overlap.
    let state = store.read();
    requireCondition(state, 'missing-state', 'No saved Nightshift run; create or recover the authorized run first');
    requireCondition(request.runId === undefined || request.runId === state.id, 'wrong-run', 'Mutations must name the current active run');
    // A closed record is read-only, so its refusal comes before release routing or ownership could name another cause.
    requireCondition(state.status !== 'closed', 'run-closed', 'This record is closed and read-only; nothing further can change it');
    const resources = savedResources(dependencies.resourceContext);
    if (request.action === 'adopt') return obligationBrief(store.adopt(request, resources, dependencies));
    const ownedBy = actor => state.controller.session === actor?.session && state.controller.host === actor?.host;
    if (request.action === 'report-delivered' && store.kind === 'delivery' && state.status === 'complete' && !ownedBy(request.actor)) return confirmCompletedReport(store, state, request, resources);
    const currentResources = executionResources(state);
    // An unfinished run is changed only through the release that created it; a run marked complete counts as finished, so its owner's
    // closing work runs on the installed release, through the same store, registration and session (commitment 16).
    const sameOwnerBinding = (left, right) => left?.store === right?.store && left?.registration === right?.registration && left?.session === right?.session;
    if (currentResources) requireCondition(state.resourceMode === 'bound' && (state.status === 'complete' ? sameOwnerBinding(currentResources, resources) : isDeepStrictEqual(currentResources, resources)), 'bound-runtime-required', 'Mutate this run only through its exact retained resource binding for the current execution owner');
    else requireCondition(!resources, 'legacy-release-reconciliation', 'A bound runtime cannot silently adopt a legacy or development run');
    requireCondition(state?.controller.session === request.actor?.session && state.controller.host === request.actor?.host && (state.revision === request.revision || request.action === 'dispatch' && onlyDispatchesSince(store, state, request.revision)), 'stale-owner', 'Read current state and reconcile the controller identity before changing or dispatching work');
    // A recorded wait writes no revision and covers the next Stop event the runtime observes (commitment 10).
    if (request.action === 'record-wait') {
      requireCondition(store.kind === 'delivery', 'delivery-required', 'Only a delivery run records a wait');
      requireCondition(typeof request.reason === 'string' && request.reason.trim(), 'invalid-request', 'record-wait.reason must be nonempty text');
      const wait = require('./reminders').recordWait(store.root, state, request.actor.session, request.reason);

      return { ...obligationBrief(store.read()), recordedWait: { reason: wait.reason, recordedAt: wait.recordedAt } };
    }
    if (store.kind === 'review' && (request.action === 'repair' || request.action === 'dispose' && request.disposition === 'implement')) assertRepairScope(store.root, request.actor, state);
    assertAction(state, request);
    if (['claim-controller', 'resume'].includes(request.action)) {
      const observation = observeController(store.root, request.actor, dependencies);
      const claim = controllerClaim(request.actor, observation, state.revision + 1);
      const refreshed = store.update(request.actor, state.revision, request.action === 'resume' && !observation.process ? 'resume-claim-failed' : request.action, current => {
        if (request.action === 'resume') {
          requireCondition(current.status === 'stopped', 'invalid-resume', 'Only a stopped run needs explicit resumption');
          requireCondition(typeof request.authority === 'string' && request.authority.trim(), 'invalid-request', 'resume.authority must be nonempty text');
          if (observation.process) transition(current, request);
          if (store.kind === 'review') current.ownerObservation = claim;
          else current.controllerClaim = claim;
        } else transition(current, { ...request, claim });
      });

      return { ...obligationBrief(refreshed), controllerReady: Boolean(observation.process) };
    }
    const ownerObservation = assertControllerClaim(state, request, dependencies);
    if (store.kind === 'review') store.ownerObservation = ownerObservation;
    if (request.action === 'dispatch') {
      // The runtime resolves a continuation from the run record; a request cannot supply it, which would skip the resume refusals.
      requireCondition(request.review?.continuation === undefined && request.review?.continuationContext === undefined, 'invalid-continuation', 'continuation and continuationContext are resolved by the runtime, not supplied with a request');
      validateRequest(request.review);
      validateBase(store.root, request.review.baseSha);
      // Everything the dispatch derives from the run, derived again from a fresh read after a Vibe pre-launch check ran.
      const derive = snapshot => {
        const target = targetById(snapshot, request.taskId);
        const resolved = resolveContinuation(store.root, snapshot, target, request.review);
        const repeated = resolved || request.review.kind === 'skeptic' ? undefined : repeatedFreshReviewer(snapshot, target, request.review.kind ?? 'code', request.revision);
        requireCondition(!repeated, 'fresh-review-started', `Fresh reviewer ${repeated?.id} already started on this work; wait for it, or reconcile it, and read status before you dispatch another`);
        const relevant = request.review.relevance ? require('./relevance').resolveRelevance(store.root, snapshot, target, request.review.relevance) : null;
        const chosen = request.review.artifactPaths ?? (target.agreement?.spec ? [target.agreement.spec] : undefined);
        requireCondition(!relevant || !request.review.excludedPaths?.length, 'conflicting-review-paths', 'An applicability call keeps the files of the original assessment, so it cannot leave one out; dispatch a fresh assessment instead');
        const inheritedExclusions = relevant ? relevant.original.contextSnapshot?.excludedPaths ?? [] : resolved?.inheritedExclusions ?? [];
        const excludedPaths = [...new Set([...inheritedExclusions, ...(request.review.excludedPaths ?? [])])];
        // Paths compare by file identity, as the inventory that applies an exclusion does, so an alias such as a case variant matches; an
        // entry whose identity cannot be read compares by its spelling.
        const identity = file => {
          try {
            return require('./evidence').fileIdentity(store.root, file).key;
          } catch {
            // Without an identity the spelling is all there is to compare.
            return `path:${file}`;
          }
        };
        const excluded = new Set(excludedPaths.map(identity));
        // A spec assessment has to read every input that it declared, so there an exclusion of an inherited one stays a conflict.
        const inherited = (resolved?.inheritedPaths ?? []).filter(file => request.review.kind === 'spec' || !excluded.has(identity(file)));
        const selected = relevant ? selectedPaths(relevant.original) : inherited.length > 0 ? [...new Set([...inherited, ...(chosen ?? [])])] : chosen;
        // The recorded findings this dispatch judges: a skeptic's, fresh or in a dialogue turn, and those a continuation answers because they
        // changed since they were raised.
        const judgedIds = request.review.kind === 'skeptic' ? request.review.dialogue?.findingIds ?? (request.review.findings ?? []).map(finding => finding?.id) : (resolved?.continuationContext?.changedSinceRaised ?? []).map(summary => summary.id);
        const judged = judgedIds.map(id => target.findings.find(saved => saved.id === id)).filter(Boolean);
        // And the repaired findings whose repair it examines: those that a continued reviewer answers for, or for a new assessment all of its
        // kind on the records that it covers.
        const answersOnly = request.review.kind === 'skeptic' || request.review.dialogue || relevant;
        const examined = answersOnly ? [] : resolved
          ? (resolved.continuationContext?.pendingClosures ?? []).map(summary => ({ finding: target.findings.find(saved => saved.id === summary.id), seen: false }))
          : repairsCovered(snapshot, target, request.review.kind ?? 'code');
        const carried = [
          ...judged.map(finding => ({ finding, selection: baselineSelection(store.root, finding), held: baselineHeld(store.root, finding) })),
          ...examined.map(({ finding, seen }) => ({ finding, ...repairInputs(store.root, finding, seen) })),
        ];
        // Content outside Git's listing that neither a baseline of these findings nor the assessment that this dispatch continues or judges
        // recorded was never shared.
        const continuedContent = relevant ? relevant.original.contextSnapshot?.files ?? [] : resolved?.inheritedContent ?? [];
        const unlisted = unlistedContent(store.root, [...carried.flatMap(entry => [...entry.held, ...entry.selection]), ...(relevant ? selected : inherited)]);
        const shared = entry => carried.some(({ finding }) => recordedContent(store.root, finding).get(entry.path) === entry.sha256)
          || continuedContent.some(file => file.path === entry.path && file.sha256 === entry.sha256);
        const unshared = new Set(unlisted.filter(entry => entry.sha256 !== null && !shared(entry)).map(entry => entry.path));
        // Its copy holds the baseline selection of each of these findings, an ignored or a removed file included, so that the copy can stand beside
        // the baseline, and it may not exclude a file the finding's baseline copy held, other than one with new content that Git does not list.
        const conflicts = excluded.size === 0 ? [] : carried.map(({ finding, held }) => ({ finding, paths: held.filter(file => !unshared.has(file) && excluded.has(identity(file))) })).filter(entry => entry.paths.length > 0);
        requireCondition(conflicts.length === 0, 'conflicting-review-paths', `This dispatch excludes files that the baselines of the findings it judges or whose repairs it examines held: ${conflicts.map(entry => `${entry.finding.id} (${entry.paths.join(', ')})`).join('; ')}`);
        const selection = carried.flatMap(entry => entry.selection).filter(file => !excluded.has(identity(file)));
        const paths = selection.length > 0 ? [...new Set([...(selected ?? []), ...selection])] : selected;
        if (request.review.kind === 'spec') requireCondition(require('./applicability').hasGoverningInput(store.root, paths, target.agreement?.spec), 'missing-governing-spec', 'Spec deciding inputs must include the configured governing artifact');
        // A skeptic judges a recorded finding only on the inputs it was raised on. Checked on every read, so the refusal comes before anything
        // is registered or launched and again after a Vibe pre-launch check.
        if (request.review.kind === 'skeptic') requireRaisedInputs(store.root, judged);
        // The request answers for the files that it names, and a governing spec is part of every assessment. The same rule judges the finished
        // copy, since a file can change until it is made.
        const named = [...(request.review.artifactPaths ?? []), ...addedSpecs(snapshot, target, dispatchCoverage(snapshot, target, relevant))];
        const requireShared = entries => {
          const answers = new Set(named.map(identity));
          requireSharedContent(entries, { shared, answered: file => answers.has(identity(file)) });
        };
        const copied = new Set(paths ?? []);
        requireShared(unlisted.filter(entry => copied.has(entry.path)));

        return { task: target, continued: resolved, relevance: relevant, artifactPaths: paths, excludedPaths, inheritedExclusions, requireShared };
      };
      let { task, continued, relevance, artifactPaths, excludedPaths, inheritedExclusions, requireShared } = derive(state);
      const closing = task.kind === 'closing';
      requireCondition(!closing || ['docs', 'skeptic'].includes(request.review.kind), 'wrong-review-kind', 'The closing record takes docs reviews and their skeptics only');
      // The helper is identified first, since a Vibe candidate's pre-launch check is a recorded launch that this process owns.
      let inspectionFailure = null;
      const helperProcess = (dependencies.information ?? information)(process.pid, null, store.root, { onFailure: cause => { inspectionFailure = cause; } });
      requireCondition(helperProcess?.found === true, 'operation-owner-unavailable', 'Cannot dispatch without identifying its actual helper process' + inspectionFailureDetail(inspectionFailure));
      // An ineligible Vibe candidate is dropped before any time is reserved or reviewer registered, so it consumes neither; its
      // pre-launch check is recorded as an operation worker of its own.
      const vibeCheck = (dependencies.recordedVibeCheck ?? require('./vibe-check').recordedCheck)(store, request, helperProcess, dependencies, continuesRecord(continued?.continuation));
      const requestedCandidates = continued?.candidates ?? request.review.candidates;
      const { eligible: candidates, dropped: ineligibleCandidates, versions: vibeVersions } = await eligibleCandidates(requestedCandidates, store.root, { ...dependencies, vibeCheck, resuming: request.review.resume !== undefined }).catch(error => {
        // The refusal registers no dispatch, so the named one records it, and status then offers another reviewer.
        if (request.review.resume !== undefined && HOST_REFUSALS.includes(error.code)) {
          overDispatchWrites(() => store.update(request.actor, store.read().revision, RESUME_REFUSED, current => {
            current.workers.find(worker => worker.id === request.review.resume).resumeRefused = error.code;
          }));
        }
        throw error;
      });
      // The check took seconds in which a hook, a stop or another dispatch could change the run. The dispatch continues from a fresh
      // read: its owner, action guards and continuation refusals apply again, it refuses when the candidates it checked are no longer
      // the ones to run, and registration below expects that read's revision, so a later change is refused as before.
      if (vibeCheck.ran) {
        state = store.read();
        requireCondition(state.controller.session === request.actor.session && state.controller.host === request.actor.host, 'stale-owner', 'The run changed owner during the Vibe pre-launch check');
        assertAction(state, request);
        ({ task, continued, relevance, artifactPaths, excludedPaths, inheritedExclusions, requireShared } = derive(state));
        requireCondition(isDeepStrictEqual(continued?.candidates ?? request.review.candidates, requestedCandidates), 'stale-state', 'The run changed during the Vibe pre-launch check; read current obligations before retrying');
      }
      const selection = selectionMetadata(ineligibleCandidates, request.review.substitutionReason);
      const attemptTimeoutMs = request.review.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS;
      requireDispatchFits(state, dependencies.resourceContext, candidates.length, attemptTimeoutMs);
      const id = randomUUID();
      // The closing review covers every task whose assessment tracking edits can stale; a task review covers its cumulative siblings. Status
      // orders the same records' stale checks before the dispatch, through the same selector.
      const coveredTasks = dispatchCoverage(state, task, relevance);
      if (!relevance) {
        const governing = addedSpecs(state, task, coveredTasks);
        if (governing.length) artifactPaths = [...new Set([...(artifactPaths ?? []), ...governing])];
      }
      const suppliedFindings = continued?.findings.length ? continued.findings : request.review.findings;
      const assigned = request.review.kind === 'skeptic' ? (suppliedFindings ?? []).map(finding => task.findings.find(saved => saved.id === finding?.id)) : [];
      const relevantFindingIds = [...(request.review.dialogue?.findingIds ?? []), ...[...(continued?.continuationContext?.pendingClosures ?? []), ...(continued?.continuationContext?.changedSinceRaised ?? [])].map(finding => finding.id)];
      const decidingFindings = [...assigned, ...task.findings.filter(finding => relevantFindingIds.includes(finding.id))];
      const originals = reviewModelsForFindings(store.root, state, decidingFindings);
      const governed = task.kind === 'spec' ? governedBy(state.tasks, resolveGovernance(store.root, state.tasks), task.id) : [];
      const reviewModel = { current: captureReviewModel(store.root, [...coveredTasks, ...governed]), originals,
        ...(relevance ? { prior: relevance.original.reviewModel?.current ?? null } : {}) };
      const governedRequirements = governed.length ? String.fromCharCode(10, 10) + 'Interpret the governed scopes using these task agreements.' +
        String.fromCharCode(10) + JSON.stringify(governed.map(candidate => ({ id: candidate.id, title: candidate.title, agreement: candidate.agreement }))) : '';
      // A recorded finding's surfaces are the ones a skeptic answers, whatever the request supplied.
      const skepticFindings = request.review.kind === 'skeptic' ? (suppliedFindings ?? []).map((finding, index) => (assigned[index] ? { ...finding, surfaces: savedSurfaces(assigned[index]), basis: savedBasis(assigned[index]) } : finding)) : suppliedFindings;
      const currencyScopes = request.review.dialogue && request.review.kind !== 'skeptic' ? request.review.dialogue.findingIds.map(id => scopeOf(task.findings.find(saved => saved.id === id))) : assigned.map(finding => (finding ? scopeOf(finding) : null));
      const lens = assigned.length > 0 && assigned.every(finding => finding && findingKind(finding, task) === 'docs') ? 'docs' : undefined;
      const continuation = continued?.continuation;
      // Another dispatch of the run can register or end while this one was derived. Registration then moves to its revision, and the
      // continuation refusals are judged again there, since that dispatch may hold the same session.
      const registered = overDispatchWrites(() => {
        const latest = store.read();
        if (latest.revision !== state.revision && onlyDispatchesSince(store, latest, state.revision)) {
          assertAction(latest, request);
          const again = derive(latest);
          requireCondition(isDeepStrictEqual(again.continued, continued), 'stale-owner', 'The run changed while the dispatch was prepared; read current obligations before retrying');
          state = latest;
        }

        return store.update(request.actor, state.revision, 'dispatch-started', current => {
          requireCondition(!current.baseSha || current.baseSha === request.review.baseSha, 'changed-base', 'Cumulative run review must retain its original base');
          current.baseSha = request.review.baseSha;
          // A resumed dispatch holds its known session from the start, so a concurrent resume of the same session is refused.
          const held = continuation?.kind === 'resumed' ? { session: continuation.session, host: candidates[0].host } : { session: null };
          current.workers.push({ id, registeredRevision: current.revision + 1, ...held, ...selection, role: request.review.kind === 'skeptic' ? 'skeptic' : 'reviewer', assignment: closing ? 'Assess the closing tracking edits' : 'Assess ' + task.title, taskId: task.id, writes: [], status: 'starting', phase: 'reserved', artifactDirectory: `.nightshift/runs/reviews/${id}`, runnerPid: process.pid, helperProcess, resources, controller: { ...state.controller }, reviewKind: request.review.kind ?? 'code', continues: continuesRecord(continuation), lineage: continuation?.lineage ?? id });
          if (request.review.dialogue) current.workers.at(-1).dialogue = true;
          else if (request.review.kind !== 'skeptic') current.workers.at(-1).recorded = false;
          if (relevance) current.workers.at(-1).relevance = require('./relevance').relevanceBinding(relevance);
          if (closing && !isReviewContext(current)) {
            const worker = current.workers.at(-1);
            worker.closingOccurrence = task.occurrence ?? null;
            // Earlier 4.0 releases compare the worker's binding with the closing record's. A mismatch on the same occurrence
            // can make 4.0.2 save a verdict that wrongly holds the delivery.
            if (task.progressBinding === null) worker.progressBinding = null;
          }
        });
      });
      // A worker's progress writes no revision (commitment 9); its result does, as the dispatch's one further history row.
      const updateWorker = change => store.recordProgress(registered.id, id, change);
      const finishWorker = change => overDispatchWrites(() => store.update(request.actor, store.read().revision, 'dispatch-finished', current => {
        const worker = current.workers.find(candidate => candidate.id === id);
        Object.assign(worker, change);
        current.dispatches = (current.dispatches ?? 0) + (worker.attemptsLaunched ?? 0);
        delete worker.attemptsLaunched;
      }));
      // A resume counts as finishing the original assessment only on unchanged files, so a change since it was admitted refuses it here,
      // where the reviewer's copy is already fixed.
      const requireUnchanged = assignment => requireCondition(continuation?.purpose !== 'assessment' || !examinesOtherInputs(state, task, dispatchReceipt(store.root, state.workers.find(worker => worker.id === continuation.requestId)), assignment), 'snapshot-drift', 'A reviewed file changed before the resumed assessment started; read current obligations before retrying');
      // Whether any candidate of this dispatch started a process, since each further candidate saves the launching phase again.
      let hostStarted = false;
      try {
        updateWorker({ phase: 'preparing' });
        const result = await dispatchReview(store.root, {
          ...request.review, id, runId: registered.id, recordKind: store.kind, taskId: task.id, lens, candidates, ineligibleCandidates, vibeVersions, vibePreflightRequired: true,
          continuation, continuationContext: continued?.continuationContext, findings: skepticFindings, currencyScopes,
          reviewModel,
          // The admitted binding, which names the installed release for closing work on a run marked complete.
          resources,
          controller: state.controller,
          forbiddenSessions: [...forbiddenReviewSessions(state)],
          resourceContext: dependencies.resourceContext,
          relevance,
          artifactPaths,
          excludedPaths,
          inheritedExclusions,
          probeEvidence: probeEvidenceFor(state, task, { kind: request.review.kind ?? 'code', lineage: continuation?.lineage ?? id }),
          // The closing record is not among the tasks it covers, so the dispatched target's own checks are added to theirs.
          recordedChecks: [task, ...coveredTasks.filter(candidate => candidate !== task)],
          coveredTaskIds: coveredTasks.map(candidate => candidate.id),
          commitments: commitmentsFor(coveredTasks),
          requirements: request.review.requirements + '\n\nAccepted commitments covered by this cumulative assessment:\n' + JSON.stringify(coveredTasks.map(candidate => ({ id: candidate.id, agreement: candidate.agreement }))) + governedRequirements,
          onProcess: pid => {
            hostStarted = true;
            updateWorker({ pid, status: 'running', phase: 'launched', childProcess: (dependencies.information ?? information)(pid, null, store.root) });
          },
          // A resumed dispatch holds its known session from registration; a host reporting another one must not release that hold.
          onSession: continuation?.kind === 'resumed' ? undefined : session => updateWorker({ session }),
          onFinalizing: () => updateWorker({ phase: 'finalizing' }),
          onPrepared: assignment => {
            requireUnchanged(assignment);
            requireShared(unlistedEntries(assignment.contextSnapshot));
            // Status offers what a fresh code or docs reviewer received by selection to the next one.
            const selected = ['code', 'docs'].includes(assignment.kind) ? { selectedPaths: assignment.contextSnapshot.includedOnlyPaths ?? [] } : {};
            updateWorker({ ...selected, snapshotDigest: assignment.snapshot.digest, reviewModelDigest: reviewModelDigest(assignment.reviewModel), coveredTaskIds: assignment.coveredTaskIds, commitments: assignment.commitments, baseSha: assignment.baseSha, relevance: require('./relevance').relevanceBinding(assignment.relevance) });
          },
          // The allowance check and the attempt it admits share one write, so two dispatches in flight cannot both pass on one read.
          onAttempt: () => updateWorker(() => {
            const current = store.read();
            assertAction(current, request);
            requireCondition(!exhaustedLimit(current, { dispatch: true }), 'resource-limit', 'The authorized model-dispatch allowance has been reached');

            return { attemptsLaunched: (current.workers.find(worker => worker.id === id).attemptsLaunched ?? 0) + 1, phase: 'launching' };
          }),
          deadlineUtc: state.limits?.deadlineUtc,
          operationDeadlineUtc: dependencies.resourceContext?.operationDeadlineUtc,
          timeoutMs: attemptTimeoutMs,
        }, dependencies);
        finishWorker({ host: result.receipt.host, model: result.receipt.model, effort: result.receipt.effort, session: result.receipt.session, status: 'complete', receipt: result.receiptFile });
        const held = beforeEditing(task, result.receipt, skepticFindings ?? []);

        return held ? { ...result, beforeEditing: held } : result;
      } catch (error) {
        const unverified = error.code === 'termination-unverified';
        // A dispatch that is known to have started no host goes back to the phase before the launch, so it counts as no assessment.
        finishWorker({ status: unverified ? 'unverified' : 'failed', evidence: error.message, ...(hostStarted || unverified ? {} : { phase: 'preparing' }) });
        throw error;
      }
    }
    if (request.action === 'probe') {
      const receipt = readReceipt(store.root, request.receipt, state, request.taskId, { scopesFor: null });
      const probe = receipt.probes.find(candidate => candidate.id === request.probeId);
      requireCondition(probe, 'unknown-probe', 'The independent assessor did not request this probe');
      const command = prepareProbe(store.root, probe);
      const result = await reservedOperation(store, request, run => runProbe(store.root, receipt, { ...command, timeoutMs: remainingTime(state, command.timeoutMs, dependencies.resourceContext) }, run), dependencies);

      return obligationBrief(result);
    }
    if (request.action === 'check') {
      const result = await reservedCheck(store, { ...request, check: { ...request.check, timeoutMs: remainingTime(state, request.check?.timeoutMs ?? 120000, dependencies.resourceContext) } }, dependencies);

      return obligationBrief(result);
    }
    let prepared = request;
    if (request.action === 'review') {
      const review = admitReviewReceipt(store.root, state, request.taskId, request.receipt);
      const task = targetById(state, request.taskId);
      const existing = task.reviews.find(candidate => candidate.requestId === review.requestId);
      if (existing) {
        const accepted = { ...existing };
        delete accepted.revision;
        // Releases 4.0.0 to 4.0.2 saved this field, always null, on the reviews of a closing record.
        delete accepted.progressBinding;
        requireCondition(isDeepStrictEqual(accepted, review), 'changed-review', 'This receipt identity was already imported with different contents');
        return obligationBrief(state);
      }
      prepared = { ...request, review };
    }
    if (request.action === 'validate') {
      prepared = prepareImport(store.root, state, request);
    }
    if (request.action === 'dialogue') {
      const discussed = targetById(state, request.taskId).findings;
      const receipt = readReceipt(store.root, request.receipt, state, request.taskId, { scopesFor: read => (read.dialogue?.findingIds ?? []).map(id => scopeOf(discussed.find(finding => finding.id === id))) });
      requireCondition(receipt.dialogue && receipt.kind !== 'skeptic', 'dialogue-receipt-required', 'The dialogue operation imports a reviewer\'s dialogue reply; a skeptic\'s reply is imported with validate');
      prepared = { ...request, reply: { requestId: receipt.requestId, lineage: lineageOf(receipt), session: receipt.session, message: receipt.dialogue.message, positions: receipt.positions, kind: receipt.kind, snapshot: receipt.snapshot, contextSnapshot: receipt.contextSnapshot, commitmentBinding: commitmentBindingFor(receipt.commitments) } };
    }
    const result = store.update(request.actor, request.revision, request.action, current => transition(current, prepared));
    return obligationBrief(result);
  } finally { store.close(); }
}

async function main() {
  const args = process.argv.slice(2);
  const [root, requestFile] = args[0] === '--development' ? args.slice(1) : args;
  requireCondition(root && requestFile, 'usage', `Usage: node ${path.basename(__filename)} <project-root> <request.json>`);
  const request = JSON.parse(fs.readFileSync(requestFile, 'utf8').replace(/^\uFEFF/, ''));
  requireRuntimeAction(request);
  const admitted = admitEntry(path.resolve(__dirname, '../..'), args, 0, { exactProject: true, diagnostic: isReadOnlyAction(request.action) });
  process.stdout.write(JSON.stringify(await execute(root, request, { resourceContext: admitted.context }), null, 2) + '\n');
}

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(JSON.stringify({ error: error.code ?? 'operation-failed', message: error.message, ...(error.conditions ? { conditions: error.conditions } : {}) }) + '\n');
    process.exitCode = 1;
  });
}

module.exports = { execute };
