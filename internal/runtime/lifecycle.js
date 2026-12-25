'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { PURPOSES, assessmentRole, inFlightAssessment, isFreshAssessment, lineageOf, workerIsActive } = require('./workers');
const { isDeepStrictEqual } = require('node:util');

const { RunError, requireCondition, text } = require('./errors');
const { withEvidenceComparisons, changedPaths, fileSha256, fresh, freshAll, hash, inventorySnapshot, outsideGitWorktree, projectFile, projectInventory, snapshot, snapshotAdmits } = require('./evidence');
const { exhaustedLimit } = require('./limits');
const { CLOSING_TARGET, unknownActionMessage } = require('./actions');
const { closureRoute, finishesAssessment, latestOnSession, lineageRoute } = require('./continuation');
const { scratchFailure, scratchStatus } = require('./scratch');
const { forbiddenReviewSessions, isReviewContext, requireDelivery, recordKind } = require('./records');
const { isClosed } = require('./statuses');
const { assignmentChanges, latestDecision, missingInputs, relevanceCoversTask, applicability, assessedChanges, inputChanges, latestEntry: latestReview } = require('./applicability');
const { BACKLOG_FILES, DOCUMENTATION_DIRECTORIES, governingArtifacts, ignoresDocumentationPaths, isDocumentationPath, isRootDocumentation, partitionDocumentationChanges } = require('./documentation-paths');
const { validReportDelivery } = require('./report-delivery');
const { invalidateContinuation, continuationForRequest } = require('./continuation-health');
const { changedSinceRaised, currencyRefusal, heldPaths, lostDecidingInput, receiptCurrency, recordedSurfaces, recordsNamedPaths, requireRaisedInputs, savedSurfaces, scopeOf, surfaceVerdicts, validateSurfaceAnswers, withoutDirectories } = require('./finding-scope');
const { linkValues, resolveGovernance, specLink, specReadiness, specReadinessRefusal, specReadinessStatus, usableSpec } = require('./spec-readiness');
const { CONDITION_ACTIONS, CONDITION_CODES, RUN, UNEVALUATED, collect, condition, deduplicated, operation, outside, refusal, refusalConditions, runWide, throwFirst } = require('./conditions');
const { DECISION_KIND, applicabilityCall, codeCarriers, settlesHold, decidedCoveragePaths, decidedSnapshotPaths, decisionHoldsBaseline, decisionList, decisionStatus, holdRoute, listedPaths, outsideDocumentationBrief, outsideDocumentationHold, outsideDocumentationNext, outsideDocumentationRefusal, staleWayForward } = require('./closing-hold');

const DIMENSIONS = Object.freeze({
  spec: ['intent-scope-acceptance', 'soundness-integration', 'failure-safety-recovery', 'clarity-consistency-proportionality'],
  code: ['requirements-ux', 'correctness-integration', 'security-data-safety', 'design-maintainability', 'performance-resources', 'tests-evidence'],
  docs: ['claim-accuracy', 'sweep-completeness', 'backlog-conventions', 'sibling-consistency', 'proportionality'],
});

const REPORT_DIRECTORY = '.nightshift/runs/reports/';

// Operations that act on the closing record; everything else about a task, such as its stages and blockers, does not apply to it.
const CLOSING_ACTIONS = Object.freeze(['dispatch', 'probe', 'check', 'review', 'validate', 'dialogue', 'dispose', 'repair']);

function taskById(state, id) {
  text(id, 'taskId');
  const task = state.tasks.find(candidate => candidate.id === id);
  requireCondition(task, 'unknown-task', 'Task does not belong to the authorized queue');
  return task;
}

// A queue task, or the closing record when the reserved closing identity is named.
function targetById(state, id) {
  if (id !== CLOSING_TARGET) return taskById(state, id);
  requireCondition(state.closing?.docs, 'closing-review-unavailable', 'This run has no closing record; it is created when triage evidence is recorded');
  return state.closing.docs;
}

// Each closing record carries its own occurrence identity, so asynchronous closing work can tell an unchanged record from a
// replacement, including one under the same context, whether or not progress accounting is available.
function closingRecord(baseline, progressBinding) {
  return { id: CLOSING_TARGET, kind: 'closing', occurrence: randomUUID(), baseline, progressBinding: progressBinding ? structuredClone(progressBinding) : null, reviews: [], findings: [], checks: [], probeEvidence: [] };
}

// Whether asynchronous work pinned to a closing record still belongs to it: every closing record carries an occurrence identity.
function sameClosingRecord(record, pinned) {
  return Boolean(record.occurrence) && pinned.closingOccurrence === record.occurrence;
}

// Lead assessments a target accepts: a spec task its spec review, a lore task its code review, code and docs tasks either lens, and the
// closing record docs reviews only.
function leadKindsFor(target) {
  if (target.kind === 'closing') return ['docs'];
  if (target.kind === 'spec') return ['spec'];
  return target.kind === 'lore' ? ['code'] : ['code', 'docs'];
}

// The checks review import applies to a saved receipt before its transition, shared by the command and by status, which offers a
// finished receipt for import only when they admit it: the receipt reads back intact, its kind is one the target's lead gate takes, it
// is not a dialogue reply, and on a delivery's closing record its worker belongs to the current record, or hands over findings from a
// replaced one. originOf supplies the
// accounting origin that only a record without an occurrence identity needs; status, which reads none, gets the default null.
function admitReviewReceipt(root, state, taskId, receipt, originOf = () => null) {
  const review = require('./review-receipt').readReceipt(root, receipt, state, taskId);
  const task = targetById(state, taskId);
  requireCondition(leadKindsFor(task).includes(review.kind), 'wrong-review-kind', 'Receipt kind does not match the lead-assessment boundary');
  requireCondition(!review.dialogue, 'dialogue-receipt', 'A dialogue reply is evidence, not an assessment: import a reviewer reply with dialogue and a skeptic reply with validate');
  if (task.kind === 'closing' && !isReviewContext(state)) {
    const worker = state.workers.find(candidate => candidate.id === review.requestId);
    requireCondition(worker && (closingWorkerBelongs(task, worker, task.occurrence ? null : originOf()) || (review.findings.length > 0 || answersCarriedRepair(state, task, review)) && reviewedReplacedRecord(state, task, worker)), 'closing-origin-changed', 'Assessment belongs to a replaced closing record');
  }

  return review;
}

// Whether a worker reviewed a closing record that has since been replaced, and no record holds its report. A new triage or retrospective
// replaces the record, and the findings of that report still have to be settled on the current one. The worker's mark tells whether its
// report was recorded, since a replaced record is gone; an earlier release set no mark, so nothing tells it there.
function reviewedReplacedRecord(state, target, worker) {
  return target.kind === 'closing' && !isReviewContext(state) && worker?.recorded === false && Boolean(worker.closingOccurrence) && !closingWorkerBelongs(target, worker);
}

// The checks validation import applies to a saved skeptic receipt for one finding before its transition, shared by the command and by
// status: the receipt reads back current for that finding's own scope, it is a skeptic's, and it gives that finding a verdict, which
// it returns with the receipt.
function admitValidationReceipt(root, state, taskId, receipt, findingId) {
  const validated = targetById(state, taskId).findings.find(finding => finding.id === findingId);
  // A finding whose own inputs changed since it was raised takes no verdict, a dialogue reply's included, and that refusal, which names both
  // ways forward, comes before the receipt's own currency check, which would name only the generic ones.
  requireRaisedInputs(root, [validated].filter(Boolean));
  const read = require('./review-receipt').readReceipt(root, receipt, state, taskId, { scopesFor: () => [validated ? require('./finding-scope').scopeOf(validated) : null] });
  requireCondition(read.kind === 'skeptic', 'skeptic-required', 'Validation needs a skeptic assignment');
  const verdict = read.findings.find(finding => finding.id === findingId);
  requireCondition(verdict, 'missing-validation', 'Skeptic report did not validate this finding');

  return { receipt: read, verdict };
}

// Whether the copy that a later dispatch gave its reviewer holds other inputs or commitments than the original assessment examined.
function examinesOtherInputs(state, task, original, assignment) {
  return assignmentChanges(state.root, original, assignment, state, governingArtifacts([task], [original])).length > 0
    || task.kind !== 'closing' && !isDeepStrictEqual(original.commitments?.[task.id], assignment.commitments?.[task.id]);
}

// Whether a review import is historical, its inputs no longer matching as its gate compares them, or on a task its commitments changed:
// the transition records it without letting it count, and status never offers it as the assessment a gate needs.
function historicalImport(state, task, review) {
  const closing = task.kind === 'closing';

  return assessedChanges(state.root, review, reviewKind(review, task), state, governingArtifacts([task], [review])).changedPaths?.length !== 0 || (!closing && !isDeepStrictEqual(review.commitments?.[task.id], commitmentsFor([task])[task.id]));
}

// A review or validate request as the command prepares it from its saved receipt for the transition: the admitted assessment for review,
// and for validate the verdict with its provenance; the validate transition refuses a confirmed verdict whose proposal is missing or blank.
function prepareImport(root, state, request, originOf = () => null) {
  if (request.action === 'review') return { ...request, review: admitReviewReceipt(root, state, request.taskId, request.receipt, originOf) };
  const { receipt, verdict } = admitValidationReceipt(root, state, request.taskId, request.receipt, request.findingId);

  return { ...request, validation: { ...verdict, repairProposal: verdict.repairProposal?.trim() ? verdict.repairProposal : null, session: receipt.session, requestId: receipt.requestId, lineage: lineageOf(receipt), dialogue: receipt.dialogue?.message ?? null, attributionVerified: true, snapshot: receipt.snapshot, commitmentBinding: commitmentBindingFor(receipt.commitments) } };
}

// Whether the runtime would admit an import way: the request prepared as the command prepares it, then its transition run on a copy of
// the state, so every check the command applies decides it. Status offers an import only when this holds.
function importAdmitted(state, request) {
  return importedState(state, request) !== null;
}

// The state an import request would leave, applied to a copy as the command applies it, or null when the import refuses it.
function importedState(state, request) {
  return admitted(() => importState(state, request));
}

// A copy of saved state that shares its snapshots, which no import changes. A snapshot that is read from the store on first use stays
// unread, so evidence that the import does not consult is neither read nor charged.
function copyWithoutReading(value) {
  if (Array.isArray(value)) return value.map(copyWithoutReading);
  if (!value || typeof value !== 'object') return value;
  const copy = {};
  for (const key of Object.keys(value)) {
    if (['snapshot', 'contextSnapshot'].includes(key)) Object.defineProperty(copy, key, Object.getOwnPropertyDescriptor(value, key));
    else copy[key] = copyWithoutReading(value[key]);
  }

  return copy;
}

// The same, raising the refusal of an import that the command would refuse.
function importState(state, request) {
  const copy = Object.assign(copyWithoutReading(state), { root: state.root });
  transition(copy, prepareImport(state.root, state, request));

  return copy;
}

// Whether a dispatch's worker belongs to the closing record its assessment would be imported into: the same closing cycle and the same
// record, as review import requires. Status, which reads no accounting origin, passes none, so a legacy record without an occurrence
// never admits one there, and the dispatch way stands instead.
function closingWorkerBelongs(record, worker, origin = null) {
  return isDeepStrictEqual(worker.progressBinding, record.progressBinding) && sameClosingRecord(record, worker, origin);
}

// The project inventory that a closing baseline records, at a task completion or at triage, against which the changes since the baseline
// are judged: documentation changes need a closing review, and
// changes outside the documentation paths hold completion until a fresh task assessment covers them or, where none can, the user's
// recorded decision settles them. An empty inventory is an
// empty baseline. When Git cannot inventory the project, only a project positively outside Git gets a baseline, read from its
// documentation files on disk, so completion can still tell whether tracking edits followed; otherwise null, which fails closed.
function triageBaseline(root, state) {
  try {
    const governing = [...new Set((state?.tasks ?? []).map(task => task.agreement?.spec).filter(file => typeof file === 'string'))];
    if (projectInventory(root, [], governing).length === 0) return { digest: hash(JSON.stringify([])), files: [], inventory: true, excludedPaths: [], includedPaths: [] };
    return inventorySnapshot(root, [], governing);
  } catch {
    try {
      return outsideGitWorktree(root) ? documentationBaseline(root) : null;
    } catch {
      // An unreadable or linked documentation entry leaves no baseline, which fails closed.
      return null;
    }
  }
}

// The documentation files present on disk, read without Git: the backlog index and history files, the root Markdown files other
// than host instruction files, and the documentation directories recursively.
function documentationFilesOnDisk(root) {
  const files = BACKLOG_FILES.filter(file => fs.existsSync(projectFile(root, file)));
  // A linked entry could hide a change, so it makes the documentation unreadable rather than skipped.
  const unlinked = entry => {
    if (entry.isSymbolicLink()) throw new Error(`Linked documentation entry ${entry.name}`);
    return entry.isFile();
  };
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (isRootDocumentation(entry.name) && unlinked(entry)) files.push(entry.name);
  }
  for (const directory of DOCUMENTATION_DIRECTORIES) {
    const absolute = projectFile(root, directory.slice(0, -1));
    if (!fs.existsSync(absolute)) continue;
    for (const entry of fs.readdirSync(absolute, { recursive: true, withFileTypes: true })) {
      if (unlinked(entry)) files.push(path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
    }
  }
  return files.sort();
}

function identitiesOnDisk(root, files) {
  return files.length === 0 ? [] : snapshot(root, files).files;
}

// The marker keeps the name it had when only the backlog was read from disk, so baselines saved by earlier releases still read.
function documentationBaseline(root) {
  const files = identitiesOnDisk(root, documentationFilesOnDisk(root));
  return { digest: hash(JSON.stringify(files)), files, backlogOnly: true };
}

// Documentation paths that appeared, disappeared or changed bytes since a baseline read from disk; null when that cannot be established.
function changedDocumentationPaths(root, baseline) {
  try {
    const recorded = new Map(baseline.files.map(file => [file.path, file.sha256]));
    const present = new Map(identitiesOnDisk(root, documentationFilesOnDisk(root)).map(file => [file.path, file.sha256]));
    return [...new Set([...recorded.keys(), ...present.keys()])].filter(file => recorded.get(file) !== present.get(file)).sort();
  } catch {
    return null;
  }
}

// Code, docs and lore tasks keep a code assessment and spec tasks a spec assessment; a docs review is recorded beside either.
function leadKind(task) {
  return task.kind === 'spec' ? 'spec' : 'code';
}

// Records written before docs reviews existed carry no kind and belong to their owner's lead assessment.
function reviewKind(review, owner) {
  return review.kind ?? (owner.kind === 'closing' ? 'docs' : leadKind(owner));
}

function findingKind(finding, owner) {
  return finding.reviewKind ?? (owner.kind === 'closing' ? 'docs' : leadKind(owner));
}

// What a lead's report claims about a finding, beside its surfaces and basis. Everything else on a saved finding is the runtime's own
// record of it, so import takes these claims and nothing more: a host that receives the report schema as an instruction in its prompt can
// return extra fields, and a repair revision or a pending closure among them would otherwise read as recorded state.
const REPORTED_CLAIM = Object.freeze(['severity', 'required', 'consequence', 'evidence']);

function reportedClaim(finding) {
  return Object.fromEntries(REPORTED_CLAIM.filter(field => finding[field] !== undefined).map(field => [field, finding[field]]));
}

function settled(finding) {
  return Boolean(finding.validation) && finding.validation.verdict !== 'unverified' && Boolean(finding.disposition) && !(finding.disposition === 'implement' && !finding.repaired);
}

// A repaired finding stays pending closure until the reviewer that raised it, or its replacement, records it closed; nothing else ends it.
function unresolvedFindings(task) {
  return task.findings.filter(finding => !finding.disposition || finding.disposition === 'implement' && !finding.repaired || finding.pendingClosure);
}

// The revision at which an assessment examined its inputs. A dispatched assessment examined them when it was registered, so a late import
// of one dispatched before a change still predates it. A dispatch record without a usable registration cannot show when its inputs were
// examined, so it predates everything; an assessment without any dispatch record is dated by its import.
function assessedRevision(state, review) {
  const worker = state?.workers?.find(candidate => candidate.id === review.requestId);
  const registered = worker?.registeredRevision;
  return !worker ? review.revision ?? -1 : Number.isSafeInteger(registered) ? Math.min(registered, review.revision ?? registered) : -1;
}

// The revision from which an assessment can have seen a repair. On a record created with the fresh-gate rule that is when it examined its
// inputs, so an assessment dispatched before a repair never
// stands in for one that saw it, however late it is imported; every assessment on an earlier record keeps its import revision.
function assessedFrom(state, review) {
  return state?.minorClosureAtFreshGate ? assessedRevision(state, review) : review.revision;
}

// Whether a repair of the finding is recorded. The marker stands for every settled finding with one: a new verdict clears it and keeps
// the revision, and a disposition that settles the finding without an edit sets it again, so an earlier release, which reads only the
// marker, judges a settled finding the same way. Until then the kept revision still records the repair, so that status and the closing
// causes keep naming the fresh assessment it needs. The finding is unsettled in that state, so no gate depends on this. A revision
// counts only beside a verdict: a first verdict drops one that the import of an earlier release copied from a report.
function repairRecorded(finding) {
  return finding.repaired === true || finding.repairRevision !== undefined && Boolean(finding.validation);
}

// Whether a finding was repaired at or after the revision from which the assessment could have seen the repair.
function repairedAfter(state, finding, review) {
  return repairRecorded(finding) && finding.repairRevision >= assessedFrom(state, review);
}

// Whether repairing a finding, of any severity, sets its pending closure: only while the reviewer that raised it is the previous reviewer,
// so that each reviewer is resumed at most once to check repairs. A finding raised by a reviewer that was itself answering for repairs
// owes none, and neither does one whose reviewer already answered for repairs or whose pass a later one followed: a complete fresh
// assessment that saw an earlier repair made after that reviewer began. The next fresh assessment checks such a repair.
function owesResumedClosure(state, target, finding) {
  const requestId = finding.raisedBy?.requestId;
  const lineage = finding.raisedBy?.lineage;
  const raising = target.reviews.find(review => requestId && review.requestId === requestId) ?? state.workers.find(worker => requestId && worker.id === requestId);
  if (finding.owesNoCheck) return false;
  if (!raising) return true;
  if (!isFreshAssessment(raising)) return false;
  const own = target.reviews.filter(review => !review.relevance && lineageOf(review) === lineage);
  if (own.some(review => review.continues?.purpose === PURPOSES.repairs && review.status === 'complete')) return false;
  const kind = findingKind(finding, target);
  const began = Math.min(finding.reviewRevision ?? Infinity, ...own.filter(isFreshAssessment).map(review => assessedFrom(state, review)));
  const repairs = target.findings.filter(other => findingKind(other, target) === kind && repairRecorded(other) && other.repairRevision >= began).map(other => other.repairRevision);

  return !target.reviews.some(review => reviewKind(review, target) === kind && completeAssessment(review) && repairs.some(revision => revision < assessedFrom(state, review)));
}

// Every finding of the run pending closure: on tasks, on the closing record, and carried across a replaced closing record.
function pendingClosures(state) {
  return [...state.tasks.flatMap(task => task.findings), ...(state.closing?.docs?.findings ?? []), ...(state.closing?.carriedFindings ?? [])].filter(finding => finding.pendingClosure);
}

// Code and docs tasks share one cumulative code assessment. A spec task keeps its own whole-spec assessment, which a
// later covering code review would otherwise displace, and a lore task's assessment covers its instruction proposal.
const CUMULATIVE_TASK_KINDS = Object.freeze(['code', 'docs']);

function sharesCumulativeAssessment(task) {
  return CUMULATIVE_TASK_KINDS.includes(task.kind);
}

function commitmentsFor(tasks) {
  return Object.fromEntries(tasks.map(task => [task.id, { agreement: structuredClone(task.agreement), revision: task.requirementsRevision ?? 0 }]));
}

function commitmentBindingFor(commitments) {
  return { taskIds: Object.keys(commitments), digest: require('./progress').fingerprint(commitments) };
}

function evidenceCommitmentsCurrent(state, task, evidence) {
  if (!evidence) return false;
  let binding = evidence.commitmentBinding;
  if (binding === undefined) {
    const worker = state.workers.find(candidate => candidate.id === evidence.requestId);
    if (worker?.commitments) binding = commitmentBindingFor(worker.commitments);
    else return state.tasks.every(candidate => (candidate.requirementsRevision ?? 0) === 0);
  }
  if (!binding || !Array.isArray(binding.taskIds) || new Set(binding.taskIds).size !== binding.taskIds.length || binding.taskIds.some(id => typeof id !== 'string') || typeof binding.digest !== 'string') return false;
  if (task.kind !== 'closing' && !binding.taskIds.includes(task.id)) return false;
  const tasks = binding.taskIds.map(id => state.tasks.find(candidate => candidate.id === id));
  if (tasks.some(candidate => !candidate)) return false;
  return commitmentBindingFor(commitmentsFor(tasks)).digest === binding.digest;
}

// A target's latest invocation of each named check: a later invocation supersedes an earlier one of the same name.
function latestChecks(target) {
  return [...new Map(target.checks.map(check => [check.name, check])).values()];
}

function verificationGate(root, task, snapshotCurrent = fresh) {
  const latest = latestChecks(task);
  return (task.kind !== 'code' || latest.length > 0) && latest.every(check => check.passed && !check.pending && snapshotCurrent(root, check.snapshot));
}

// What fails a target's verification gate, one entry per check: a code task with no recorded check is missing one.
function checkFailures(root, target) {
  const latest = latestChecks(target);
  if (target.kind === 'code' && latest.length === 0) return [{ name: null, reason: 'missing' }];
  const passing = latest.filter(check => check.passed && !check.pending);
  const current = new Map(freshAll(root, passing.map(check => check.snapshot)).map((isFresh, index) => [passing[index], isFresh]));

  return latest.map(check => ({ name: check.name, reason: check.pending ? 'pending' : !check.passed ? 'failed' : current.get(check) ? null : 'inputs-changed' })).filter(entry => entry.reason !== null);
}

function namedChecks(failures) {
  return failures.map(failure => (failure.name === null ? 'no check recorded' : `check "${failure.name}" ${failure.reason}`)).join(', ');
}

function verificationRefusal(root, targets, message) {
  const failing = targets.map(target => ({ target, failures: checkFailures(root, target) })).filter(entry => entry.failures.length > 0);

  return `${message}. Failing: ${failing.map(({ target, failures }) => `${target.id}: ${namedChecks(failures)}`).join('; ')}`;
}

// Whether a finding's recorded skeptic validation still admits a disposition: the receipt currency of its snapshot over the finding's
// own scope, the rule dispose applies.
function dispositionCurrencyOf(root, finding) {
  return receiptCurrency(root, { kind: 'skeptic', snapshot: finding.validation.snapshot, contextSnapshot: finding.validation.snapshot }, [scopeOf(finding)]);
}

// Whether a finding's validation still admits a disposition: its inputs within the finding's scope and the accepted commitments it bound
// are unchanged, as dispose requires.
function admitsDisposition(state, target, finding) {
  return dispositionCurrencyOf(state.root, finding).current && evidenceCommitmentsCurrent(state, target, finding.validation);
}

function historicalDischarge(state, snapshotValid) {
  return dischargeCauses(state, snapshotValid).length === 0;
}

// What a finding still needs before it settles: a validation, which a skeptic dispatch supplies, a repair and the closure that follows
// it, or only a disposition.
function findingNeeds(finding) {
  if (!finding.validation || finding.validation.verdict === 'unverified') return ['closing', 'dispatch'];
  if (finding.disposition === 'implement' && !finding.repaired) return ['closing', 'dispatch', 'review'];

  return ['closing'];
}

// Every reason a recorded completion is not discharged, as {kind, concern, subject, message, needs}. `kind` is `work` for outstanding
// closing work recorded since completion and `evidence` for a failure of evidence (.nightshift/specs/post-completion-closing-hold.md
// commitment 1): a task reopened since completion is work, with every completion condition the reopening leaves unmet, while every
// other unmet condition of a task, or an invalid snapshot or closing baseline, is evidence, since its completion admitted none.
// `needs` names the owner actions a work cause waits on: `closing` closing-record actions, `rerun` rerunning a failed or pending closing
// check, `dispatch` a model dispatch, `review` the fresh closing docs review (or its closure) that dispatch supplies, which a skeptic
// validation does not, `bookkeeping` worker reconciliation, and `unroutable` none the runtime admits. `options.closingCovered(check)` says whether the latest closing
// assessment already saw a failed or pending closing check's inputs, so rerunning it needs no fresh closing review; without it a rerun
// is taken to need one. historicalDischarge holds exactly when this list is empty.
function dischargeCauses(state, snapshotValid, options = {}) {
  const causes = [];
  const add = (kind, concern, subject, message, needs = []) => causes.push({ kind, concern, subject, message, needs: kind === 'work' ? needs : [] });
  const current = (_root, value) => snapshotValid(value);
  const supportedWorker = worker => worker && typeof worker === 'object' && ['starting', 'running', 'unverified', 'complete', 'failed', 'stopped'].includes(worker.status) && ['implementer', 'reviewer', 'skeptic', 'peer', 'supervisor', 'operation'].includes(worker.role);
  const supportedTask = task => task && typeof task === 'object' && typeof task.id === 'string' && ['code', 'spec', 'docs', 'lore'].includes(task.kind) && Array.isArray(task.checks) && Array.isArray(task.reviews) && Array.isArray(task.findings);
  if (!state.tasks.every(supportedTask) || !state.workers.every(supportedWorker)) {
    add('evidence', 'evidence', null, 'A task or worker has an unsupported shape');
    return causes;
  }
  if (!['complete', 'stopped'].includes(state.status)) {
    add('evidence', 'evidence', null, `The record's status ${state.status} records no completion`);
    return causes;
  }
  const reopened = new Set(state.tasks.filter(task => task.status !== 'complete' || task.blocker).map(task => task.id));
  for (const id of reopened) add('work', 'task', id, `Task ${id} was reopened after completion, and unblock is refused on a complete record`, ['unroutable']);
  for (const worker of state.workers.filter(workerIsActive)) add('work', 'worker', worker?.id ?? null, `Worker ${worker?.id ?? '(malformed entry)'} is active or its termination is unknown`, ['bookkeeping']);
  if (!state.closing?.retrospectiveEvidence || !state.closing.triageEvidence || state.handover && !state.closing.reportEvidence) add('evidence', 'evidence', null, 'The completed closing record lacks its retrospective, triage or report evidence');
  const taskFindings = new Map(state.tasks.flatMap(task => task.findings.map(finding => [finding, task])));
  for (const finding of pendingClosures(state)) {
    const owner = taskFindings.get(finding);
    if (owner && !reopened.has(owner.id)) add('evidence', 'closure', finding.id, `Finding ${finding.id} of completed task ${owner.id} is pending closure`);
    else add('work', 'closure', finding.id, `Finding ${finding.id} is pending its reviewer's closure`, owner ? ['unroutable'] : ['closing', 'dispatch', 'review']);
  }
  // Only findings carried from a replaced record; the current record's own are named with it below.
  for (const finding of (state.closing?.carriedFindings ?? []).filter(item => !settled(item))) add('work', 'finding', finding.id, `Carried closing finding ${finding.id} is unsettled`, findingNeeds(finding));
  for (const finding of (state.closing?.carriedFindings ?? []).filter(item => settled(item) && !item.pendingClosure && awaitsClosingReview(state, item, []))) add('work', 'finding', finding.id, `Carried closing finding ${finding.id} was repaired and awaits a later closing review`, ['closing', 'dispatch', 'review']);
  // Acceptance of an assessment, with its snapshots judged by `valid`.
  const accepted = (entry, task, kind, valid) => {
    const review = entry?.review;
    const related = review ? entry.owner.reviews.filter(candidate => candidate.relevance && candidate.relevance.requestId === review.requestId && candidate.relevance.originalHash === require('./applicability').identity(review) && relevanceCoversTask(candidate, task.id)) : [];
    if (related.length && !latestDecision(related, state)) return false;
    const matching = related.filter(candidate => isDeepStrictEqual(candidate.commitments?.[task.id], commitmentsFor([task])[task.id]));
    const decision = latestDecision(matching, state);
    if (matching.length && !decision) return false;
    const retained = completeAssessment(review) && decision?.status === 'complete' && decision.attributionVerified === true && decision.independent === true && decision.strength === 'strong' && decision.applicability?.some(answer => answer.id === task.id && answer.outcome === 'preserve' && answer.evidence?.trim()) && valid(decision.snapshot) && valid(decision.contextSnapshot);
    return (acceptableAssessment(review, task) || retained) && review.attributionVerified === true && DIMENSIONS[kind].every(dimension => review.dimensions?.includes(dimension)) && valid(review.snapshot);
  };
  // null when the assessment is accepted, `evidence` when only its snapshots fail, and `missing` when no qualifying assessment exists.
  const assessed = (entry, task, kind) => (accepted(entry, task, kind, snapshotValid) ? null : accepted(entry, task, kind, () => true) ? 'evidence' : 'missing');
  // A target's latest checks: one pending, failed or missing is unmet work; a passing one whose snapshot is invalid is evidence.
  const checkCauses = (target, kind, needs, label) => {
    const latest = latestChecks(target);
    if (target.kind === 'code' && latest.length === 0) add(kind, 'check', target.id, `${label} has no recorded check`, needs(null));
    for (const check of latest) {
      if (check.pending || !check.passed) add(kind, 'check', check.name, `${label}'s latest check "${check.name}" ${check.pending ? 'is pending' : 'failed'}`, needs(check));
      else if (!current(state.root, check.snapshot)) add('evidence', 'evidence', check.name, `${label}'s check "${check.name}" has an invalid snapshot`);
    }
  };
  const governance = resolveGovernance(state.root, state.tasks);
  for (const task of state.tasks) {
    const spec = task.kind === 'code' && task.agreement.spec ? governance.get(task.id)?.specTask : null;
    const kind = reopened.has(task.id) || spec && reopened.has(spec.id) ? 'work' : 'evidence';
    const label = `Task ${task.id}`;
    checkCauses(task, kind, () => ['unroutable'], label);
    for (const finding of task.findings.filter(item => !(settled(item) && item.validation.attributionVerified === true && ['confirmed', 'refuted'].includes(item.validation.verdict)))) add(kind, 'finding', finding.id, `${label}'s finding ${finding.id} is unsettled`, ['unroutable']);
    const reviewCause = (entry, reviewKind, name) => {
      const failure = assessed(entry, task, reviewKind);
      if (failure) add(failure === 'evidence' ? 'evidence' : kind, failure === 'evidence' ? 'evidence' : 'review', task.id, failure === 'evidence' ? `${label}'s ${name} assessment has an invalid snapshot` : `${label} lacks a qualifying ${name} assessment`, ['unroutable']);
      else for (const finding of task.findings.filter(item => findingKind(item, task) === reviewKind && repairedAfter(state, item, entry.review))) add(kind, 'finding', finding.id, `${label}'s finding ${finding.id} was repaired after its ${name} assessment`, ['unroutable']);
    };
    if (requiresReview(task)) reviewCause(leadEntry(task, state), leadKind(task), 'lead');
    if (state.docsGate && sharesCumulativeAssessment(task)) {
      const exemption = task.docsExemption;
      if (!(exemption?.reason?.trim() && snapshotValid(exemption.snapshot))) {
        const entry = latestReview(docsCandidates(task, state, false), state);
        // A closing review recorded after completion that does not qualify is held closing work, which a fresh closing review settles,
        // rather than a failure of the task's own evidence.
        if (entry?.owner?.kind === 'closing' && assessed(entry, task, 'docs') === 'missing') add('work', 'review', task.id, `${label}'s latest docs assessment, recorded on the closing record, does not qualify`, ['closing', 'dispatch', 'review']);
        else reviewCause(entry, 'docs', 'docs');
      }
    }
    // The readiness routes judged on recorded evidence: the task's own reviewed snapshot while it has no link, otherwise its governing
    // spec task, linked or queued. Spec paths compare as readiness compares them, so a run discharged by equal strings stays discharged.
    if (task.kind === 'code' && task.agreement.spec) {
      if (!usableSpec(task.agreement.spec)) {
        add('evidence', 'evidence', task.id, `${label} names an unusable governing spec`);
        continue;
      }
      const reviewed = !specLink(task) && task.agreement.specReviewed === true && snapshotValid(task.agreement.specSnapshot);
      if (reviewed) continue;
      const failure = spec && spec.status === 'complete' ? assessed(leadEntry(spec, state), spec, 'spec') : 'missing';
      if (failure) add(failure === 'evidence' ? 'evidence' : kind, failure === 'evidence' ? 'evidence' : 'task', task.id, failure === 'evidence' ? `${label}'s governing spec assessment has an invalid snapshot` : `${label}'s governing spec is not settled`, ['unroutable']);
    }
  }
  const closing = state.closing.docs;
  if (closing) {
    for (const finding of closing.findings.filter(item => !settled(item))) add('work', 'finding', finding.id, `Closing finding ${finding.id} is unsettled`, findingNeeds(finding));
    // An active reviewer is named with the workers above.
    const active = new Set(state.workers.filter(workerIsActive).map(worker => worker.id));
    const unrecorded = unrecordedReports(state, closing);
    const { reports = [], openAssessment: open } = awaited(state, closing, 'docs', unrecorded) ?? {};
    for (const id of new Set([...reports, ...(open ? [open] : [])].filter(report => !active.has(report)))) {
      add('work', 'report', id, `The closing record waits for ${awaitedText(reports.includes(id) ? { reports: [id] } : { openAssessment: id })}`, ['closing', 'dispatch', 'review']);
      // A later read may find that the report owes nothing, so no verdict is saved from this judgment.
      if (unrecorded.some(report => report.requestId === id && report.unread)) causes.at(-1).provisional = true;
    }
    checkCauses(closing, 'work', check => (check && options.closingCovered?.(check) ? ['closing', 'rerun'] : ['closing', 'rerun', 'dispatch', 'review']), 'The closing record');
    if (!snapshotValid(closing.baseline, true)) add('evidence', 'evidence', null, 'The closing record has an invalid closing baseline');
    const review = latestClosingReview(closing, state);
    if (review && (!completeAssessment(review) || review.attributionVerified !== true || !DIMENSIONS.docs.every(dimension => review.dimensions?.includes(dimension)))) add('work', 'review', review.requestId ?? null, 'The latest closing review is incomplete, unattributed or missing a docs dimension', ['closing', 'dispatch', 'review']);
    else if (review && !snapshotValid(review.snapshot)) add('evidence', 'evidence', review.requestId ?? null, 'The latest closing review has an invalid snapshot');
    // A later delivery is accepted only once this one is discharged, and its own edits are no change to this one's reviewed files.
    else if (review && closing.reviewOutdated && !options.superseded && !latestClosingCurrent(state.root, state)) add('work', 'review', review.requestId ?? null, 'A file that the latest closing review examined had changed when the last closing work was recorded, and that review is still not current', ['closing', 'dispatch', 'review']);
    const complete = closing.reviews.filter(completeAssessment);
    for (const finding of closing.findings.filter(item => awaitsClosingReview(state, item, complete))) add('work', 'finding', finding.id, `Closing finding ${finding.id} was repaired after every complete fresh closing review`, ['closing', 'dispatch', 'review']);
  }

  return causes;
}

// Every latest named check that no longer passes on current inputs, of every task, completed ones included, and of the closing
// record, which task and run acceptance would refuse: one whose run never collected a result, one that failed, or one whose
// inputs changed since it passed. Every brief carries the list, so the passing checks' inputs are judged in one batch.
function staleChecks(root, state) {
  const targets = state.closing?.docs ? [...state.tasks, state.closing.docs] : state.tasks;
  const latest = targets.flatMap(target => latestChecks(target).map(check => ({ taskId: target.id, check })));
  const passing = latest.filter(({ check }) => check.passed && !check.pending);
  const current = new Map(freshAll(root, passing.map(({ check }) => check.snapshot)).map((isFresh, index) => [passing[index].check, isFresh]));
  const reason = check => (check.pending ? 'pending' : !check.passed ? 'failed' : current.get(check) ? null : 'inputs-changed');
  return latest.map(({ taskId, check }) => ({ taskId, name: check.name, reason: reason(check) })).filter(entry => entry.reason !== null);
}

// A docs review never makes a task's code assessment required; only its kind or an imported code assessment does.
// Whether a task needs the assessment of its lead kind. Given the run, a review that has started counts beside a recorded one, so a report
// that nobody recorded cannot be passed over; a settled record is judged on its recorded reviews alone.
function requiresReview(task, state = undefined) {
  return ['code', 'spec'].includes(task.kind) || task.reviews.some(review => reviewKind(review, task) !== 'docs') || Boolean(state && awaited(state, task, leadKind(task)));
}

function docsReviewStarted(task, state) {
  return task.reviews.some(review => reviewKind(review, task) === 'docs') || Boolean(awaited(state, task, 'docs'));
}

// Whether a docs assessment of a task has started and is not yet recorded as complete. A mechanical exemption cannot replace
// such an assessment.
function docsUnfinished(task, state) {
  return Boolean(awaited(state, task, 'docs')) || endsUnfinished(task.reviews.filter(review => reviewKind(review, task) === 'docs' && !review.relevance), state);
}

// Whether the latest of some recorded assessments is a fresh one without a complete report.
function endsUnfinished(reviews, state) {
  const latest = latestReview(reviews.map(review => ({ review })), state)?.review;

  return Boolean(latest) && isFreshAssessment(latest) && latest.status !== 'complete';
}

function docsExempt(root, task, state) {
  return Boolean(task.docsExemption) && !docsUnfinished(task, state) && fresh(root, task.docsExemption.snapshot);
}

function closingReady(state) {
  if (isClosed(state)) return false;
  return !state.workers.some(workerIsActive) && (state.status === 'stopped' || !state.tasks.some(task => task.status !== 'complete' && !task.blocker && task.requires.every(id => taskById(state, id).status === 'complete')));
}

// Clearing closing evidence keeps the latest closing baseline, so the next triage can still tell whether tracking edits since it were
// reviewed, and keeps the closing findings that still owe something, which the next closing record takes over.
function resetClosing(state) {
  if (isReviewContext(state)) return;
  // A missing baseline is carried as null, so the next triage and the outside-documentation condition still treat it as missing.
  const carries = Boolean(state.closing?.docs) || state.closing?.carriedBaseline !== undefined;
  const baseline = state.closing?.docs ? state.closing.docs.baseline ?? null : state.closing?.carriedBaseline ?? null;
  const carried = carriedFindings(state);
  state.closing = { retrospectiveEvidence: null, reportEvidence: null, reportDelivery: null, triageEvidence: null, progressBindings: { retrospective: null, report: null, delivery: null, triage: null }, ...(carries ? { carriedBaseline: baseline } : {}), ...(carried.length ? { carriedFindings: carried } : {}) };
}

// The closing findings a replaced closing record must hand on: every one not yet settled, still pending closure, or repaired where no
// complete closing review could have seen the repair. The closing gate requires each settled, closed and seen, so replacing the record
// must carry that obligation rather than clear it. The reviews stay behind, so the finding itself carries two facts that they show: that
// its reviewer owes no further check, and that the fresh assessment of its pass never finished.
function carriedFindings(state) {
  const record = state.closing?.docs;
  const complete = (record?.reviews ?? []).filter(completeAssessment);
  const unfinished = Boolean(record) && (closingAssessmentUnfinished(state, record) || awaitsFreshAssessment(record.findings, record.reviews));
  return [...(state.closing?.carriedFindings ?? []), ...(record?.findings ?? []).filter(finding => !settled(finding) || finding.pendingClosure || awaitsClosingReview(state, finding, complete))
    .map(({ awaitsAssessment, ...finding }) => ({ ...finding, ...(owesResumedClosure(state, record, finding) ? {} : { owesNoCheck: true }), ...(unfinished && !settled(finding) ? { awaitsAssessment: true } : {}) }))];
}

// Whether the latest fresh assessment on a closing record still runs or ended without a complete report.
function closingAssessmentUnfinished(state, record) {
  return state.workers.some(worker => freshReviewerOf(worker, record, 'docs') && workerIsActive(worker)) || freshAssessmentUnfinished(state, record, 'docs');
}

// The same question for the closing records that the current one replaced. Their reviews are gone, so the saved workers and reports answer
// it, which makes a finding wait alike whether its report was recorded before the replacement or after it.
function replacedAssessmentUnfinished(state, record) {
  const latest = state.workers.findLast(worker => !reviewsRecord(worker, record) && freshReviewerOf(worker, { id: record.id, occurrence: worker.closingOccurrence }, 'docs') && (workerIsActive(worker) || launchedHost(worker)));

  return Boolean(latest) && closingAssessmentUnfinished(state, { ...closingRecord(null, null), occurrence: latest.closingOccurrence });
}

// Whether findings that a replaced closing record handed on still wait for a complete fresh assessment, since theirs never finished.
function awaitsFreshAssessment(findings, assessments) {
  return findings.some(finding => finding.awaitsAssessment) && !assessments.some(completeAssessment);
}

// Whether no complete fresh closing review among the given ones of a finding's record could have seen its repair. A repaired finding
// owing no pending closure carries that obligation itself, also across a replaced record, which has no review that saw it. The answer of
// a resumed reviewer does not settle it. Once a complete fresh review could have seen the repair, a replaced record does not carry it:
// the closing baseline's coverage decides the rest.
function awaitsClosingReview(state, finding, reviews) {
  return repairRecorded(finding) && !reviews.some(review => !repairedAfter(state, finding, review));
}

function recordRetrospective(state, evidence) {
  text(evidence, 'retrospective.evidence');
  resetClosing(state);
  state.closing.retrospectiveEvidence = evidence;
}

function closingStage(state) {
  if (!state.closing?.retrospectiveEvidence) return 'retrospective';
  if (!reportSatisfied(state)) return 'report';
  return state.closing.triageEvidence ? 'complete' : 'triage';
}

function reportSatisfied(state) {
  return !state.handover || Boolean(state.closing?.reportEvidence);
}

function reportEvidenceFor(root, relative) {
  text(relative, 'report.path');
  requireCondition(relative.startsWith(REPORT_DIRECTORY) && relative.endsWith('.md'), 'invalid-report', `The morning report is a Markdown file under ${REPORT_DIRECTORY}`);
  const sha256 = fileSha256(root, relative);
  requireCondition(sha256 !== null && fs.statSync(projectFile(root, relative)).size > 0, 'invalid-report', 'The morning report file is missing or empty');
  return { path: relative, sha256 };
}

function reportIsCurrent(root, evidence) {
  try {
    return fileSha256(root, evidence.path) === evidence.sha256;
  } catch {
    // An unreadable or unsafe report path is a stale report, never a current one.
    return false;
  }
}

// A brief that verifies no freshness, as the hook's, leaves the comparison of the saved report to acceptance; the morning report notice
// reads its own full status.
function reportStatus(state, root = state.root, options = {}) {
  if (!state.handover) return null;
  const evidence = state.closing?.reportEvidence ?? null;
  if (!evidence) return { recorded: false, delivered: false, path: null, current: null };
  return { recorded: true, delivered: validReportDelivery(state, evidence.sha256), path: evidence.path, current: options.verifyFreshness === false ? UNEVALUATED : reportIsCurrent(root, evidence) };
}

// The report and the follow-up triage are one hand-off, so the notice outlives delivery while a decision is pending.
// A closed record owes no notice: its close recorded the user's report and follow-up decisions, and every action the notice asks for
// would be refused as run-closed.
function reportNotice(state, root = state.root) {
  if (isClosed(state)) return null;
  const report = reportStatus(state, root);
  if (!report?.recorded) return null;
  const followups = state.followups.filter(item => item.status !== 'resolved').map(item => item.id);
  return report.delivered && followups.length === 0 ? null : { ...report, followups };
}

// The user's acceptance of a governing spec counts while the spec still has the content it was recorded against.
function specAcceptanceCurrent(root, task) {
  return Boolean(task.specAcceptance) && fresh(root, task.specAcceptance.snapshot);
}

function specAcceptanceStatus(root, task, options) {
  if (!task.specAcceptance) return { recorded: false, current: null };
  return { recorded: true, current: options.verifyFreshness === false ? 'reconcile at acceptance' : specAcceptanceCurrent(root, task) };
}

// A completed strong independent assessment with broad evidenced coverage; a failed or partial one never counts. Neither does one that
// answers for repairs: a resumed or replacement reviewer verifies them and can raise findings, but only a fresh assessment passes a gate,
// whether its reviewer finished it in one turn or after resumes that only brought probe results.
function completeAssessment(review) {
  return Boolean(review) && !review.relevance && isFreshAssessment(review) && review.status === 'complete' && review.strength === 'strong' && review.independent === true && review.broad === true && typeof review.coverageEvidence === 'string' && Boolean(review.coverageEvidence.trim());
}

// Whether an assessment covers every dimension of its kind; a persisted value that is not a list covers none.
function coversDimensions(review, kind) {
  return Array.isArray(review.dimensions) && DIMENSIONS[kind].every(dimension => review.dimensions.includes(dimension));
}

function acceptableAssessment(review, task) {
  if (task.requirementsRevision !== undefined && (review?.revision ?? -1) < task.requirementsRevision) return false;
  if (!isDeepStrictEqual(review?.commitments?.[task.id], commitmentsFor([task])[task.id])) return false;
  return completeAssessment(review);
}

// The assessment a task's lead gate reads, with its owner: the latest of the task's own lead-kind assessments and, between tasks that
// share the cumulative assessment, the code reviews of other tasks that cover it.
function leadEntries(task, state) {
  const lead = leadKind(task);
  const entries = state
    ? state.tasks.flatMap(owner => owner.reviews
      .filter(review => !review.relevance && (owner.id === task.id ? reviewKind(review, owner) === lead : sharesCumulativeAssessment(task) && sharesCumulativeAssessment(owner) && review.kind === 'code' && review.coveredTaskIds?.includes(task.id)))
      .map(review => ({ review, owner })))
    : task.reviews.filter(review => !review.relevance && reviewKind(review, task) === lead).map(review => ({ review, owner: task }));
  return entries;
}

function leadEntry(task, state) {
  return latestReview(leadEntries(task, state), state);
}

// Returns null when the gate holds, 'stale' when the latest otherwise acceptable assessment no longer matches current inputs, and 'unmet' otherwise.
// Each gate counts only the findings and repairs of its own kind; a docs repair reaches this gate only through the files it changed.
function reviewGateFailure(root, task, state, { ignoreChecks = false } = {}) {
  const lead = leadKind(task);
  const entry = leadEntry(task, state);
  const review = entry?.review;
  if (!completeAssessment(review)) return 'unmet';
  const condition = applicability(root, review, task, entry.owner, state);
  if (!condition.current && !(condition.status === 'pending' && acceptableAssessment(review, task) && documentationRelief(root, task, state, review))) return 'stale';
  if (!coversDimensions(review, lead)) return 'unmet';
  if (!ignoreChecks && !verificationGate(root, task)) return 'unmet';

  return leadGateFindings(state, task, entry).length > 0 || awaited(state, task, lead) ? 'unmet' : null;
}

// The findings that hold a task's lead gate, which its cause names: the task's own of the lead kind that are unsettled, pending closure or
// repaired after the latest assessment, and those the assessment, a relevance decision or a reviewer answering for repairs, each covering
// the task, raised elsewhere.
function leadGateFindings(state, task, entry) {
  const review = entry.review;
  const lead = leadKind(task);
  const open = finding => !settled(finding) || finding.pendingClosure;
  const own = task.findings.filter(finding => findingKind(finding, task) === lead && (open(finding) || repairedAfter(state, finding, review)));
  const raised = state ? state.tasks.flatMap(owner => owner.findings).filter(finding => {
    const decision = entry.owner.reviews.find(candidate => candidate.relevance && candidate.relevance.requestId === review.requestId && relevanceCoversTask(candidate, task.id) && candidate.revision === finding.reviewRevision);
    return (finding.reviewRevision === review.revision || decision) && open(finding);
  }).concat(sharesCumulativeAssessment(task) ? continuedFindings(state.tasks, task, 'code').filter(open) : []) : [];

  return [...new Set([...own, ...raised])];
}

// The findings that a reviewer answering for repairs raised on another record in a report that covers the task. Its report counts like the
// fresh one beside it, so its findings hold the same gates.
function continuedFindings(owners, task, kind) {
  return owners.filter(owner => owner.id !== task.id).flatMap(owner => {
    const covering = new Set(owner.reviews.filter(review => !review.relevance && !isFreshAssessment(review) && reviewKind(review, owner) === kind && review.coveredTaskIds?.includes(task.id)).map(review => review.revision));
    return owner.findings.filter(finding => covering.has(finding.reviewRevision));
  });
}

function reviewGate(root, task, state) {
  return reviewGateFailure(root, task, state) === null;
}

// Why an assessment no longer applies, from its applicability condition. The path list is null unless changed paths are the cause.
function staleCause(condition) {
  if (condition.changedPaths === null || condition.status === 'structural-failure' || condition.status === 'conflicting-decisions') return { kind: 'unestablished', changedPaths: null };
  if (condition.changedPaths.length > 0) return { kind: 'changed-inputs', changedPaths: condition.changedPaths, ...(condition.commitmentsChanged ? { commitmentsChanged: true } : {}) };
  if (condition.commitmentsChanged) return { kind: 'changed-commitments', changedPaths: null };

  return { kind: 'unmet', changedPaths: null };
}

function reviewGateCause(root, task, state) {
  const failure = reviewGateFailure(root, task, state);
  if (failure === null) return null;
  const checks = checkFailures(root, task);
  const entry = leadEntry(task, state);
  // An unsettled finding holds the gate whether or not the assessment is still current, so every cause names it.
  const ids = entry && completeAssessment(entry.review) ? leadGateFindings(state, task, entry).map(finding => finding.id) : [];
  const findings = { ...(ids.length > 0 ? { findings: ids } : {}), ...awaited(state, task, leadKind(task)) };
  if (failure === 'stale') return { ...staleCause(applicability(root, entry.review, task, entry.owner, state)), checks, ...findings };
  if (reviewGateFailure(root, task, state, { ignoreChecks: true }) === null) return { kind: 'check', checks };

  return { kind: 'unmet', changedPaths: null, checks, ...findings };
}

// What a gate waits for, as the refusals say it. An open assessment is not named, since a new one may have to take its place.
function awaitedText({ reports = [], openAssessment: open }) {
  return [...(reports.length > 0 ? [`the recorded reports of ${reports.join(', ')}`] : []), ...(open && !reports.includes(open) ? ['a complete fresh assessment to be recorded'] : [])].join(' and ');
}

function causeText(target, cause) {
  const reasons = {
    'changed-inputs': () => `changed inputs: ${cause.changedPaths?.join(', ')}${cause.commitmentsChanged ? ', and changed commitments' : ''}`,
    'changed-commitments': () => 'changed commitments',
    unestablished: () => 'a comparison that could not be established',
    check: () => `${cause.record ? `${cause.record}: ` : ''}${namedChecks(cause.checks)}`,
    unmet: () => 'unmet assurance',
  };

  const findings = cause.findings?.length ? `, with unsettled findings ${cause.findings.join(', ')}` : '';
  const reports = cause.reports?.length || cause.openAssessment ? `, waiting for ${awaitedText(cause)}` : '';
  const checks = cause.kind !== 'check' && cause.checks?.length ? `, and ${namedChecks(cause.checks)}` : '';

  return `${target.id}: ${reasons[cause.kind]()}${findings}${reports}${checks}`;
}

// On a review context or a run without the docs gate, a code assessment stale only because documentation paths changed counts as
// current once a current docs review covers the task. Lore tasks gain this only from the closing docs review, since task-level docs
// reviews never cover them; a governing spec never gains it. A docs-gated run never needs it: its code assessments ignore those paths.
function documentationRelief(root, task, state, review) {
  if (!state || ignoresDocumentationPaths(state) || task.kind === 'spec' || review.snapshot?.inventory !== true) return false;
  const changed = inputChanges(root, review, reviewKind(review, task));
  // A changed governing artifact, or one whose identity cannot be established, stays counted and withholds the relief.
  if (!changed || !changed.every(isDocumentationPath) || partitionDocumentationChanges(root, changed, governingArtifacts([task], [review])).counted.length > 0) return false;
  return docsReviewFailure(root, task, state, { closingOnly: task.kind === 'lore' }) === null;
}

function docsCandidates(task, state, closingOnly) {
  const closing = state.closing?.docs;
  const fromClosing = (closing?.reviews ?? []).filter(review => !review.relevance && review.coveredTaskIds?.includes(task.id)).map(review => ({ review, owner: closing }));
  if (closingOnly) return fromClosing;
  const fromTasks = state.tasks.flatMap(owner => owner.reviews
    .filter(review => !review.relevance && review.kind === 'docs' && (owner.id === task.id || sharesCumulativeAssessment(task) && sharesCumulativeAssessment(owner) && review.coveredTaskIds?.includes(task.id)))
    .map(review => ({ review, owner })));
  return [...fromTasks, ...fromClosing];
}

// Whether the latest docs review covering the task is current, with the same conditions the code gate applies, plus the closing record's own findings and checks when it supplies that review.
function docsReviewFailure(root, task, state, { closingOnly = false } = {}) {
  const entry = latestReview(docsCandidates(task, state, closingOnly), state);
  if (!entry || !completeAssessment(entry.review)) return 'unmet';
  const { review, owner } = entry;
  if (!applicability(root, review, task, owner, state).current) return 'stale';
  if (!coversDimensions(review, 'docs')) return 'unmet';
  const findings = docsGateFindings(task, entry, state);
  if (!findings.every(settled) || findings.some(finding => finding.pendingClosure || repairedAfter(state, finding, review))) return 'unmet';
  if (owner.kind === 'closing' && !verificationGate(root, owner)) return 'unmet';

  return [...new Set([task, owner])].some(target => awaited(state, target, 'docs')) ? 'unmet' : null;
}

// Code and docs tasks of a run created with the docs gate need a current docs review to complete, or a mechanical exemption that is still fresh.
function docsGateFailure(root, task, state) {
  if (!state?.docsGate || !sharesCumulativeAssessment(task)) return null;
  if (docsExempt(root, task, state)) return null;
  return docsReviewFailure(root, task, state);
}

// A closing record passes when its latest review, if any, is a complete docs assessment, every finding it holds is settled,
// no repair postdates its latest review, and its checks pass on current inputs.
function closingRecordFailure(root, state, { ignoreChecks = false } = {}) {
  const record = state.closing?.docs;
  if (!record) return null;
  if (closingRecordReasons(state).length > 0) return 'unmet';
  return ignoreChecks || verificationGate(root, record) ? null : 'unmet';
}

// Why the closing record's own review gate refuses, apart from its checks, each reason naming the findings it concerns, so the refusal
// states the actual cause: an incomplete latest review, unsettled findings, findings awaiting closure, repairs its latest complete fresh
// review did not see, or a reviewer whose report is not recorded.
function closingRecordReasons(state) {
  const record = state.closing?.docs;
  if (!record) return [];
  const latest = latestClosingReview(record, state);
  const named = predicate => record.findings.filter(predicate).map(finding => finding.id);
  const reasons = [];
  if (latest && (!completeAssessment(latest) || !coversDimensions(latest, 'docs'))) reasons.push('its latest review is not a complete strong docs assessment covering all five dimensions');
  const unsettled = named(finding => !settled(finding));
  if (unsettled.length > 0) reasons.push(`findings ${unsettled.join(', ')} are not settled`);
  const closing = named(finding => finding.pendingClosure);
  if (closing.length > 0) reasons.push(`findings ${closing.join(', ')} await the closure of their repair`);
  const reviews = record.reviews.filter(completeAssessment);
  const unseen = named(finding => awaitsClosingReview(state, finding, reviews));
  if (unseen.length > 0) reasons.push(`the repairs of ${unseen.join(', ')} postdate its latest complete fresh review`);
  const waits = awaited(state, record, 'docs');
  if (waits) reasons.push(`it waits for ${awaitedText(waits)}`);

  return reasons;
}

const CLOSING_COVERAGE = Object.freeze({
  unreviewed: 'Changes since the closing baseline need a current, complete and resolved closing docs review',
  outdated: 'The latest closing docs review examined other content than the project holds now, although nothing differs from the closing baseline; obtain a fresh closing docs review',
  'outside-git': 'Documentation changed since the closing baseline in a project outside Git, where no independent review can be dispatched; revert those tracking edits, or make them in a Git worktree where a closing docs review can cover them',
  'no-baseline': 'The changes since the closing baseline cannot be established; obtain a fresh code assessment of the whole inventory, then record triage again once Git can inspect the project',
});

// Whether a stored baseline passes its own checks, its inventory flag and digest, in a project inside Git, so that only the comparison
// against it failed. A baseline outside Git holds documentation files only and is never such a baseline.
function comparableGitBaseline(baseline) {
  return Boolean(baseline) && !baseline.backlogOnly && baseline.inventory === true && Array.isArray(baseline.files) && hash(JSON.stringify(baseline.files)) === baseline.digest;
}

// The text of a closing-coverage cause for this run, given the baseline the cause was computed against. On a run of only spec tasks no
// task can carry the code assessment the no-baseline recovery names, so there that cause names the user's decision instead, which no
// recorded decision settles; a valid stored baseline whose comparison failed also stands until the comparison can be made.
function closingCoverageText(state, key, baseline) {
  if (key !== 'no-baseline' || codeCarriers(state).length > 0) return CLOSING_COVERAGE[key];
  const stands = comparableGitBaseline(baseline) ? ' The recorded baseline stands until the comparison can be made.' : '';
  return `The changes since the closing baseline cannot be established, and no task of this run, all of them spec tasks, can carry the code assessment that would re-establish them, so this needs the user's decision: hold, stop or the administrative close.${stands}`;
}

function latestClosingReview(record, state) {
  return latestReview(closingEntries(record), state)?.review;
}

// The closing record's assessments its gate ranks: its own reviews, relevance decisions aside.
function closingEntries(record) {
  return record.reviews.filter(review => !review.relevance).map(review => ({ review }));
}

// Why completion lacks closing coverage, as a CLOSING_COVERAGE key, or null when it holds. Anything changed since the closing baseline needs a
// current resolved closing review, whether or not a task gate depends on it. Without such a change no review is needed, but one that was
// made still has to match the project, since the latest assessment decides. On a complete run, where no task assessment can be
// dispatched, a change outside the documentation paths is covered only where a decision recorded before completion settles it, while
// an unfinished run holds such a change with the outside-documentation hold instead. A baseline read from disk belongs to a project outside Git, where no review can be dispatched,
// so any documentation change there fails closed; a missing or unreadable baseline fails closed too.
function closingCoverageFailure(root, state) {
  const record = state.closing?.docs;
  if (!record) return null;
  if (!record.baseline) return 'no-baseline';
  if (record.baseline.backlogOnly) {
    const changed = changedDocumentationPaths(root, record.baseline);
    return changed === null ? 'no-baseline' : changed.length === 0 ? null : 'outside-git';
  }
  const changed = changedPaths(root, record.baseline);
  if (changed === null) return 'no-baseline';
  const latest = latestClosingReview(record, state);
  if (changed.length === 0) return latest && !closingAssessmentCurrent(root, state, latest) ? 'outdated' : null;
  const excluded = new Set(latest?.contextSnapshot?.excludedPaths ?? []);
  // A decision recorded before completion keeps settling its paths after it.
  const decided = state.status === 'complete' ? decidedCoveragePaths(root, state) : new Set();
  if (state.status === 'complete' && changed.some(file => !excluded.has(file) && !decided.has(file) && !isDocumentationPath(file))) return 'unreviewed';
  return latest && closingAssessmentCurrent(root, state, latest) && closingRecordFailure(root, state) === null ? null : 'unreviewed';
}

// The baseline a triage records. An earlier baseline of the run stands while the changes since it lack independent review, so
// recording triage again, even after something cleared the closing record, never absorbs unreviewed tracking edits. It also stands
// while the outside-documentation hold is unsettled, so no review that cannot settle it absorbs changes outside the documentation paths,
// and while a recorded decision settles a path of that set, so no baseline absorbs paths only the user settled.
// Otherwise those changes are reviewed once a current resolved closing review covers them, or once a complete cumulative task assessment
// is fresh against the whole inventory, every path compared. The first triage, with no earlier closing record or carried baseline, judges
// the changes since the inventory recorded when a task last completed in the same way, so tracking edits made between that completion and
// the first triage still need review; a run whose tasks completed under an earlier release, which recorded no such inventory, takes the
// inventory at the first triage. A missing earlier baseline, which fails closed, stays missing unless a complete, fresh code assessment of
// a task, covering its dimensions, is fresh against the whole inventory: the changes it could not establish may lie outside the
// documentation paths, which only a code assessment settles, so no docs review absorbs them and a run of only spec tasks keeps the
// baseline missing.
function nextTriageBaseline(root, state) {
  const first = !state.closing.docs && state.closing.carriedBaseline === undefined;
  if (first && state.completionInventory === undefined) return triageBaseline(root, state);
  const earlier = state.closing.docs ? state.closing.docs.baseline ?? null : first ? state.completionInventory : state.closing.carriedBaseline;
  const reviewedBy = accepts => {
    try {
      return state.tasks.some(task => task.reviews.some(review => accepts(task, review) && review.snapshot?.inventory === true && completeAssessment(review) && inputChanges(root, review, reviewKind(review, task))?.length === 0));
    } catch {
      // A Git failure leaves the changes unreviewed as far as this triage can tell, so the earlier baseline stands.
      return false;
    }
  };
  const taskReviewed = () => reviewedBy((task, review) => reviewKind(review, task) !== 'spec');
  const codeReviewed = () => reviewedBy((task, review) => task.kind !== 'spec' && reviewKind(review, task) === 'code' && coversDimensions(review, 'code'));
  if (!earlier) return codeReviewed() ? triageBaseline(root, state) : null;
  if (outsideDocumentationHold(root, state)) return earlier;
  // Paths only the user's recorded decision settles stay against the earlier baseline, so the decision keeps applying and showing.
  if (decisionHoldsBaseline(root, state)) return earlier;
  const closingReviewed = Boolean(state.closing.docs) && closingCoverageFailure(root, state) === null;
  return closingReviewed || taskReviewed() ? triageBaseline(root, state) : earlier;
}

// Each stale refusal names its way forward after these, by the applicability-call predicate.
const STALE_REVIEW = 'The latest assessment is stale on current inputs';
const STALE_DOCS_REVIEW = 'The latest docs review is stale on current inputs';

// A complete report of a continued lead answers for each repair it was asked about and ends that finding's pending closure: it confirms the
// repair, or it reports the remaining problem as a new finding, which replaces the obligation. An incomplete report's closures are not
// recorded. The answer stands exactly when its reviewer examined a state that contained the repair, also when a reviewed file changed
// before the import, which makes the import historical. Every recorded closure stays on its finding as evidence.
function recordClosures(state, target, review, lineage, revision, historical) {
  if (!review.continues || review.status !== 'complete') return;
  const root = state.root;
  for (const closure of review.closures ?? []) {
    const finding = target.findings.find(candidate => candidate.id === closure.id);
    // A closure for a finding of this lineage that awaits no closure answered it on inputs changed before its validation, which the
    // dispatch could ask only of an undisposed finding. Its inputsChanged mark makes the inputs that dispatch copied the ones a skeptic
    // validates the finding against, provided that copy recorded every path the finding names.
    if (!historical && finding && !finding.pendingClosure && !finding.disposition && finding.raisedBy?.lineage === lineage) {
      finding.closures = [...(finding.closures ?? []), closureRecord(target, finding, review, closure, revision, recordsNamedPaths(root, review, finding) ? { inputsChanged: true } : {})];
      continue;
    }
    if (finding?.pendingClosure?.lineage !== lineage) continue;
    // Without a dispatch record nothing shows when the reviewer began, so its report counts from its import, while its inputs still match.
    if (!answersRepair(state, target, finding, historical ? review : { ...review, revision })) continue;
    finding.closures = [...(finding.closures ?? []), closureRecord(target, finding, review, closure, revision)];
    delete finding.pendingClosure;
  }
}

// Whether a report answers for a repair, also when its inputs changed before its import: its reviewer began after the latest repair of
// the finding, under the commitments that still stand.
function answersCarriedRepair(state, target, review) {
  return review.status === 'complete' && Boolean(review.continues) && !review.relevance
    && (review.closures ?? []).some(closure => target.findings.some(finding => finding.id === closure.id && finding.pendingClosure?.lineage === lineageOf(review) && answersRepair(state, target, finding, review)));
}

function answersRepair(state, target, finding, review) {
  const committed = target.kind === 'closing' || isDeepStrictEqual(review.commitments?.[target.id], commitmentsFor([target])[target.id]);

  return committed && assessedRevision(state, review) > finding.pendingClosure.revision;
}

// A reviewer's closure as a finding records it, with the progress binding closing accounting validates on a closing-record finding.
function closureRecord(target, finding, review, closure, revision, marks = {}) {
  return { requestId: review.requestId, closed: closure.closed, evidence: closure.evidence, revision, ...marks, ...(target.kind === 'closing' ? { progressBinding: structuredClone(finding.progressBinding) } : {}) };
}

function latestByKind(owner, state) {
  const latest = new Map();
  const reviews = owner.reviews.filter(review => !review.relevance);
  for (const kind of new Set(reviews.map(review => reviewKind(review, owner)))) {
    const entries = reviews.filter(review => reviewKind(review, owner) === kind).map(review => ({ review }));
    latest.set(kind, latestReview(entries, state).review);
  }
  return latest;
}

// A task's latest repair batch: its revision and the kinds of the findings it repaired. Each repair records it on its target, so
// neither re-validation, which clears a finding's repaired marker, nor closure, which ends its pending closure, erases it; a task
// repaired by an earlier release falls back to its findings' repair state.
function latestRepair(task) {
  if (task.lastRepair) return task.lastRepair;
  const repaired = task.findings.filter(finding => finding.repaired && finding.repairRevision !== undefined);
  const revision = Math.max(-1, ...repaired.map(finding => finding.repairRevision));
  return { revision, kinds: [...new Set(repaired.filter(finding => finding.repairRevision === revision).map(finding => findingKind(finding, task)))] };
}

// The assessments a task's code or spec gate and its docs gate read, each with its owner, that no longer match current inputs. A gate
// judges the currency of an assessment it accepts, so documentation relief and covering assessments count; it never reports stale one it
// does not accept, such as a continued, incomplete or narrow one, which is outdated once its reviewed inputs changed.
function staleGateEntries(root, task, state) {
  const outdated = (failure, entry) => Boolean(entry) && !applicability(root, entry.review, task, entry.owner, state).current && (failure === 'stale' || !acceptableAssessment(entry.review, task));
  return [[reviewGateFailure(root, task, state), leadEntry(task, state)], [docsReviewFailure(root, task, state), latestReview(docsCandidates(task, state, false), state)]]
    .filter(([failure, entry]) => outdated(failure, entry))
    .map(([, entry]) => entry);
}

// The task on which a fresh assessment of a kind covers a stale gate of the given task: the task itself while it is open, otherwise
// a ready open task sharing the cumulative assessment with it, the repaired target first, since a task review covers its completed
// cumulative siblings. A stale gate that no open task can cover needs an assessment on its own completed task, which reopens it before
// triage evidence exists; after triage it reopens it only when the import raises findings or is not an assessment its gate accepts.
function freshAssessmentTask(state, task, kind, target) {
  if (task.status !== 'complete') return task;
  if (!['code', 'docs'].includes(kind) || !sharesCumulativeAssessment(task)) return task;
  const ready = candidate => candidate.status !== 'complete' && !candidate.blocker && candidate.requires.every(id => taskById(state, id).status === 'complete');
  return [target, ...state.tasks].find(candidate => candidate.kind !== 'closing' && ready(candidate) && sharesCumulativeAssessment(candidate)) ?? task;
}

// The assessments of a kind that a target's own gate ranks, those of other tasks that cover it included.
function rankedAssessments(state, target, kind) {
  if (target.kind === 'closing') return closingEntries(target).map(entry => entry.review);
  if (kind === 'docs') return docsCandidates(target, state, false).map(entry => entry.review);
  if (kind === leadKind(target)) return leadEntries(target, state).map(entry => entry.review);

  return target.reviews.filter(review => !review.relevance && reviewKind(review, target) === kind);
}

// Whether a pass of a review kind on a target still waits for a report: a reviewer still runs, a finished report is not recorded, the
// previous reviewer has not answered for a repair, no complete fresh assessment has seen a repair, or the latest fresh one is incomplete,
// also when that one belonged to a closing record that has since been replaced.
// A hook brief opens no report, so there a finished one that is not recorded holds the pass whatever it says, and status decides.
function passOpen(state, target, kind, brief) {
  if (awaitedReports(state, target, kind, brief ? unopenedReports(state, target) : undefined).length > 0) return true;
  if (freshAssessmentUnfinished(state, target, kind, brief)) return true;
  const findings = target.findings.filter(finding => findingKind(finding, target) === kind);
  if (findings.some(finding => finding.pendingClosure)) return true;
  const assessments = rankedAssessments(state, target, kind);
  if (findings.some(finding => repairRecorded(finding) && !assessments.some(review => completeAssessment(review) && !repairedAfter(state, finding, review)))) return true;

  return awaitsFreshAssessment(findings, assessments);
}

// Whether the latest fresh assessment of a kind on a target ended without a complete report.
function freshAssessmentUnfinished(state, target, kind, brief) {
  // The gate alone waits until a complete report without findings is recorded, since that report adds nothing to the batch. A report that the
  // runtime refuses to record does not count, which nobody can ask any more once the closing record of the report has been replaced.
  const open = openAssessment(state, target, kind);
  const saved = open && !brief ? latestFreshReceipt(state, target, kind) : undefined;
  const replaced = target.kind === 'closing' && target.occurrence !== state.closing?.docs?.occurrence;
  const counts = () => replaced || importAdmitted(state, { action: 'review', taskId: target.id, receipt: saved.receipt });
  if (open && !(saved?.worker.id === open && completeAssessment(saved.read) && counts())) return true;

  return endsUnfinished(rankedAssessments(state, target, kind), state);
}

// Whether a finding was disposed for a repair that is not recorded yet.
function repairDue(finding) {
  return finding.disposition === 'implement' && !finding.repaired;
}

// Whether a finding still needs a verdict or a disposition.
function undecided(finding) {
  return !finding.validation || finding.validation.verdict === 'unverified' || !finding.disposition;
}

// The findings of a target that wait for the reports of a pass, so that the findings of all its reviewers are validated, disposed and
// repaired as one batch: those of a kind whose pass is open, a finding that an earlier repair left out included.
function awaitingPass(state, target, { verifyFreshness } = {}) {
  const open = new Map();
  return target.findings.filter(finding => {
    const kind = findingKind(finding, target);
    if (!open.has(kind)) open.set(kind, passOpen(state, target, kind, verifyFreshness === false));

    return open.get(kind) && (undecided(finding) || repairDue(finding));
  });
}

// What a target's review needs next, in order: recording a finished report that raised findings, then validation and disposition, then
// repairs, the last two leaving out the findings that wait for the other reports of their pass, then the pass itself: the resumed
// reviewers that answer for the repairs of their findings and, beside them, a fresh assessment of each kind that has none which saw
// every repair. resumeTargets names
// the dispatch to resume, the task it belongs to and whether to resume or replace it, for each lineage owing closures. After a task's
// repair, freshTargets names the fresh assessments due because the repair left a latest assessment of another review kind, of this or
// any other task, predating it and no longer matching current inputs: one its gate accepts and finds stale, or any other whose reviewed
// inputs changed. Such a reviewer has nothing to close, so it is not resumed for closure. Each entry gives the kind, the task to dispatch
// it on, the tasks whose stale gates it covers, the stale assessments, each stale change with the applicability call that can settle it
// first, when one is available, and whether the dispatch reopens a completed task. The raising reviewers
// reassess their own kinds, and a closing repair reopens no task, so neither adds fresh targets. Fresh targets depend on freshness: a
// lightweight brief marks them unevaluated.
function reviewProgress(root, state, target, options = {}) {
  const findings = target.findings;
  const latest = latestByKind(target, state);
  // A repaired finding is settled only by a fresh assessment of its kind later than its repair, as the gates demand, also while a new
  // verdict awaits its disposition or its reviewer still answers for the repair; a record with no assessment of that kind, such as a
  // replaced closing record carrying it, has none that saw the repair.
  const awaiting = findings.filter(repairRecorded);
  const carried = findings.filter(finding => finding.awaitsAssessment);
  const kinds = [...new Set([...latest.keys(), ...[...awaiting, ...carried].map(finding => findingKind(finding, target))])];
  const unassessed = kind => awaitsFreshAssessment(carried.filter(finding => findingKind(finding, target) === kind), target.reviews);
  // Only a complete fresh assessment of the kind that examined its inputs after the repair has seen it; an incomplete one, one that
  // answers for repairs, or one dispatched before the repair, has not.
  const seen = (finding, kind) => target.reviews.some(review => reviewKind(review, target) === kind && completeAssessment(review) && !repairedAfter(state, finding, review));
  const unseenRepair = kind => awaiting.some(finding => findingKind(finding, target) === kind && !seen(finding, kind));
  const held = awaitingPass(state, target, options);
  // An incomplete fresh assessment is finished, or replaced, before anything it found is settled. A reviewed file that changed during a
  // pass makes its fresh assessment stale, so a new one starts beside the reviewer that still owes an answer.
  const unfinished = kind => held.some(finding => findingKind(finding, target) === kind) && latest.has(kind) && latest.get(kind).status !== 'complete';
  const outdated = kind => options.verifyFreshness !== false && findings.some(finding => finding.pendingClosure && findingKind(finding, target) === kind) && latest.has(kind) && !assessmentCurrent(root, state, target, latest.get(kind));
  // A finished report that raised findings is recorded first, so that the findings of its pass are settled as one batch.
  const unrecorded = options.verifyFreshness === false ? [] : unrecordedReports(state, target);
  const freshDue = kinds.filter(kind => latest.has(kind) && !isFreshAssessment(latest.get(kind)) || unseenRepair(kind) || unassessed(kind) || unfinished(kind) || outdated(kind) || openAssessment(state, target, kind) !== null);
  const owing = [...new Set(findings.filter(finding => finding.pendingClosure).map(finding => finding.pendingClosure.lineage))];
  const resumeTargets = owing.map(lineage => {
    // Whether a Vibe dispatch's retained source still serves its resume is a comparison of files, which a hook brief leaves to acceptance.
    const brief = options.verifyFreshness === false;
    const { requestId, continue: route, ...unread } = lineageRoute(root, state, target, lineage, { route: !brief });

    return { requestId, taskId: target.id, lineage, reason: 'pending-closure', continue: requestId && brief ? UNEVALUATED : route, ...unread };
  });
  const repair = target.kind === 'closing' ? null : latestRepair(target);
  const evaluateStale = repair !== null && repair.revision >= 0;
  let freshTargets = [];
  if (evaluateStale && options.verifyFreshness === false) freshTargets = 'reconcile at acceptance';
  else if (evaluateStale) {
    // Each stale change, with the assessment and owner it describes and the tasks whose stale gates it covers, for its applicability call.
    const judged = new Map();
    // After triage, an import on a completed task reopens it only when it raises findings or is not an assessment its gate accepts.
    const reopens = dispatchOn => dispatchOn.status === 'complete' && (state.closing?.triageEvidence ? 'if-findings' : true);
    for (const task of [target, ...state.tasks.filter(task => task.id !== target.id)]) {
      for (const { review, owner } of staleGateEntries(root, task, state)) {
        const kind = reviewKind(review, owner);
        const registered = state.workers?.find(worker => worker.id === review.requestId)?.registeredRevision;
        // Without a registration revision, a late import cannot prove that its assessment followed the repair.
        if (owing.includes(lineageOf(review)) || repair.kinds.includes(kind) || Number.isSafeInteger(registered) && registered >= repair.revision) continue;
        const dispatchOn = freshAssessmentTask(state, task, kind, target);
        // One assessment on a task covers every stale gate it reaches, such as a covering assessment several tasks' gates read.
        let entry = freshTargets.find(item => item.kind === kind && item.taskId === dispatchOn.id);
        const staleCondition = staleCause(applicability(root, review, task, owner, state));
        const change = { requestId: review.requestId ?? null, cause: staleCondition.kind, changedPaths: staleCondition.changedPaths };
        if (!entry) {
          entry = { kind, taskId: dispatchOn.id, covers: [], staleAssessments: [], staleChanges: [], reopens: reopens(dispatchOn) };
          freshTargets.push(entry);
        }
        if (!entry.covers.includes(task.id)) entry.covers.push(task.id);
        if (review.requestId && !entry.staleAssessments.includes(review.requestId)) entry.staleAssessments.push(review.requestId);
        let staleChange = entry.staleChanges.find(known => isDeepStrictEqual(known, change));
        if (!staleChange) {
          staleChange = change;
          entry.staleChanges.push(staleChange);
          judged.set(staleChange, { review, owner, taskIds: [] });
        }
        judged.get(staleChange).taskIds.push(task.id);
      }
    }
    const hold = judged.size > 0 ? outsideDocumentationHold(root, state) : null;
    for (const [staleChange, { review, owner, taskIds }] of judged) staleChange.applicabilityCall = applicabilityCall(root, state, owner, review, taskIds, hold);
  }
  const due = findings.filter(finding => !held.includes(finding));
  // A repair is refused while any finding of the target lacks a disposition, so none is due while a held one does.
  const undisposed = state.minorClosureAtFreshGate && held.some(finding => !finding.disposition);
  const next = unrecorded.length > 0 ? 'record-report' : due.some(finding => undecided(finding) || repairDue(finding) && !evidenceCommitmentsCurrent(state, target, finding.validation)) ? 'validate-and-dispose'
    : !undisposed && due.some(repairDue) ? 'repair'
      : owing.length > 0 ? 'resume'
        : freshDue.length > 0 ? 'fresh-assessment' : null;
  return { next, resumeTargets, freshDue, freshTargets, ...(unrecorded.length > 0 ? { unrecordedReports: unrecorded } : {}), ...(held.length > 0 ? { awaitingPass: held.map(finding => finding.id) } : {}) };
}

// Whether an assessment on a target still describes the current inputs, its own or by an applicability decision.
function assessmentCurrent(root, state, target, review) {
  return target.kind === 'closing' ? closingAssessmentCurrent(root, state, review) : applicability(root, review, target, target, state).current;
}

// The number of complete fresh assessments of one kind on a record from which status tells the controller to look for a shared cause.
const NOTICE_FROM = 6;

// The records whose fresh assessments of one kind reached that number, completed tasks included. The notice holds nothing back.
function reviewNotices(state) {
  return [...state.tasks, ...(state.closing?.docs ? [state.closing.docs] : [])].flatMap(owner => {
    const counts = new Map();
    for (const review of owner.reviews.filter(completeAssessment)) counts.set(reviewKind(review, owner), (counts.get(reviewKind(review, owner)) ?? 0) + 1);

    return [...counts].filter(([, count]) => count >= NOTICE_FROM).map(([kind, count]) => ({
      taskId: owner.id, kind, freshAssessments: count,
      notice: `${owner.id} has had ${count} fresh ${kind} assessments. Before the next repair, look for a cause that their findings share. When they are different problems without one, ask whether the design needs the mechanism that they concern. Removing something the user agreed to needs the user's decision. Name the record and this number in the morning report or the final report of a standalone revision, or in the final message when the user already received the report. This notice holds nothing back.`,
    }));
  });
}

// The ways to a dispatch: the dispatch, carrying the base the run recorded at its first dispatch, which every later dispatch must repeat,
// or while a worker that does the same work is in flight, that worker's ways in its place, so that another dispatch does not
// duplicate it; the next status read after it ends shows what is still due. A finished assessment of the same task and role whose saved
// receipt no record has imported, as after an interruption between dispatch and import, is offered for import first, with the dispatch
// after it in case the import's own checks refuse it. A caller whose condition only some receipts settle, as the outside-documentation
// hold, supplies `accepts` so that only such a receipt is offered.
function dispatchWays(state, fields, about, accepts = undefined) {
  const continuing = fields.review.resume !== undefined || fields.review.replaces !== undefined;
  // An applicability call only spares a fresh assessment, so one that already runs stands in for it.
  const running = continuing
    ? inFlightAssessment(state, fields.taskId, fields.review.kind, fields.review.resume ?? fields.review.replaces) ?? (fields.review.relevance ? inFlightAssessment(state, fields.taskId, fields.review.kind) : undefined)
    : undefined;
  const route = continuing ? { ...(running ? { inFlight: running } : {}) } : assessmentRoute(state, fields.taskId, fields.review.kind, accepts);
  if (route.inFlight) return workerWays(state, route.inFlight.id);
  // A fresh assessment that returned incomplete is finished by its own reviewer where that reviewer can still finish it.
  const unfinished = continuing || fields.review.kind === 'skeptic' ? null : unfinishedAssessment(state, fields.taskId, fields.review.kind);
  const kept = continuing || unfinished ? [] : keptSelection(state, fields.taskId, fields.review.kind);
  const artifactPaths = [...new Set([...(fields.review.artifactPaths ?? []), ...kept])];
  const review = { ...fields.review, ...(artifactPaths.length > 0 ? { artifactPaths } : {}), ...(unfinished ? { resume: unfinished } : {}), ...(state.baseSha ? { baseSha: state.baseSha } : {}) };
  const dispatch = operation('dispatch', { ...fields, review }, about);
  // A continuation names a dispatch that may itself have finished without its receipt being imported, as a closure resume interrupted
  // before its import; that import comes first when the runtime admits it.
  const imports = continuing ? continuedImport(state, fields)
    : fields.review.kind === 'skeptic' ? skepticImports(state, fields.taskId, about ?? []) : route.receipt ? [operation('review', { taskId: fields.taskId, receipt: route.receipt })] : [];
  // The runtime admits no other repair check while a saved report that gives it waits to be recorded.
  if (continuing && imports.length > 0 && owedLineage(state, fields)) return imports;
  // A resume follows the probes that its reviewer requested. A new reviewer, a replacement included, waits for none, since it can request
  // its own. A skeptic follows the probes that the latest skeptic answering its findings requested.
  const awaitsProbes = unfinished || fields.review.kind === 'skeptic';
  const probes = fields.review.resume !== undefined ? continuationProbes(state, fields) : awaitsProbes ? outstandingProbes(state, fields.taskId, fields.review.kind, about ?? []) : [];

  return [...imports, ...probes, dispatch];
}

// Whether a worker reviews this target rather than a closing record that has since been replaced.
function reviewsRecord(worker, target) {
  return worker.taskId === target.id && (worker.closingOccurrence === undefined || worker.closingOccurrence === (target.occurrence ?? null));
}

// Whether a reviewer is known to take part in a dialogue, whose reply raises no findings. A missing purpose does not tell this, since a
// reviewer that answers for changed inputs records none, and an earlier release recorded none at all. The files of the dispatch tell a
// dialogue turn of an earlier release, whose worker carries no mark.
function dialogueTurn(state, worker) {
  if (worker.dialogue) return true;
  if (!worker.continues || worker.continues.purpose || worker.relevance || !worker.artifactDirectory) return false;
  const saved = name => admitted(() => JSON.parse(fs.readFileSync(path.resolve(state.root, worker.artifactDirectory, name), 'utf8')));

  return Boolean((saved('request.json') ?? saved('receipt.json'))?.dialogue);
}

// The latest fresh reviewer of a kind that started on a target and ended, as its worker, or undefined. A dispatch that ended before it
// launched its host started no assessment, and one for a closing record that has since been replaced concerns that record. The saved
// workers alone decide this, so no report is opened.
function latestFreshReviewer(state, target, kind) {
  return state.workers.findLast(worker => freshReviewerOf(worker, target, kind) && !workerIsActive(worker) && launchedHost(worker));
}

function freshReviewerOf(worker, target, kind) {
  return reviewsRecord(worker, target) && worker.role === 'reviewer' && (worker.reviewKind ?? kind) === kind && isFreshAssessment(worker) && !worker.relevance;
}

// The fresh reviewer that a dispatch of another one on a target would repeat, or undefined: one that still runs, or one that started after
// the revision which the request names, so that the controller did not know of it. Dispatches of one run may overlap, so the revision alone
// does not refuse a request that the controller sends again because it lost the response.
function repeatedFreshReviewer(state, target, kind, revision) {
  return state.workers.find(worker => freshReviewerOf(worker, target, kind) && (workerIsActive(worker) || worker.registeredRevision > revision));
}

function launchedHost(worker) {
  return worker.status === 'complete' || ['launching', 'launched', 'finalizing'].includes(worker.phase);
}

// Whether another fresh reviewer of a kind started on a target after a lineage did, or is about to start. The gate then waits for that
// later assessment, whatever became of its reviewer, so nothing that the earlier lineage still delivers stands in for it.
function laterAssessmentStarted(state, target, kind, lineage) {
  const began = state.workers.findIndex(worker => worker.id === lineage);

  return state.workers.slice(began + 1).some(worker => lineageOf(worker) !== lineage && freshReviewerOf(worker, target, kind) && (workerIsActive(worker) || launchedHost(worker)));
}

// The reports of a target's reviewers that raised findings and that no record holds yet, each with its review kind. A report keeps its
// findings when it is incomplete, or when a changed file or a later assessment stops it from counting, so it is recorded before any gate
// passes or any repair is made. An answer to an applicability call can raise findings too. A report that the runtime would refuse to import holds nothing, but one that could not be read may hold
// findings, so it is named as unread. The same holds for a report that is known to have been saved and that misses a file.
function unrecordedReports(state, target) {
  if (!state?.root || !Array.isArray(state.workers)) return [];
  const imported = new Set(target.reviews.map(review => review.requestId));

  return finishedAssessments(state, target.id, 'reviewer').flatMap(({ worker, receipt }) => {
    if (worker.recorded || imported.has(worker.id)) return [];
    const report = kind => ({ requestId: worker.id, kind, receipt });
    const judge = () => {
      const read = require('./review-receipt').readReceipt(state.root, receipt, state, target.id, { scopesFor: null });
      if (read.dialogue || read.findings.length === 0) return [];
      importState(state, { action: 'review', taskId: target.id, receipt });

      return [report(read.kind)];
    };

    const saved = error => error.code !== 'ENOENT' || Boolean(worker.receipt) || fs.existsSync(path.resolve(state.root, receipt));

    return admitted(judge, error => (saved(error) && (reviewsRecord(worker, target) || reviewedReplacedRecord(state, target, worker)) && !dialogueTurn(state, worker) ? [{ ...report(worker.reviewKind ?? null), unread: true }] : null)) ?? [];
  });
}

// The finished reports of a target's reviewers that no record holds yet, as the saved workers tell it without opening one.
function unopenedReports(state, target) {
  return (state?.workers ?? []).filter(worker => reviewsRecord(worker, target) && worker.role === 'reviewer' && worker.status === 'complete' && worker.recorded === false && !worker.relevance)
    .map(worker => ({ requestId: worker.id, kind: worker.reviewKind }));
}

// The dispatch of the latest fresh reviewer of a kind on a target while no record holds its assessment, or null. A complete assessment
// that started later takes its place. The latest fresh assessment decides the gate, so this one holds the gate until it is recorded, or
// made again when its reviewer left no report that can be recorded. The order of recording therefore never changes the result.
function openAssessment(state, target, kind) {
  if (!state?.root || !Array.isArray(state.workers)) return null;
  const latest = latestFreshReviewer(state, target, kind)?.id;
  if (!latest || target.reviews.some(review => review.requestId === latest)) return null;
  const started = requestId => state.workers.findIndex(worker => worker.id === requestId);

  return rankedAssessments(state, target, kind).some(review => completeAssessment(review) && started(review.requestId) > started(latest)) ? null : latest;
}

// The reviewers of a kind that still assess a target, whose reports the gate and any repair wait for. While one runs that only answers an
// applicability call or a dialogue, nothing waits for it.
function runningReviewers(state, target, kind) {
  return (state?.workers ?? []).filter(worker => worker.taskId === target.id && worker.role === 'reviewer' && workerIsActive(worker) && (worker.reviewKind ?? kind) === kind && !worker.relevance && !dialogueTurn(state, worker));
}

// The dispatches of a kind whose reports are still to be recorded on a target: running, or finished with findings.
function awaitedReports(state, target, kind, reports = unrecordedReports(state, target)) {
  return [...runningReviewers(state, target, kind).map(worker => worker.id), ...reports.filter(report => (report.kind ?? kind) === kind).map(report => report.requestId)];
}

// What a target's gate of a kind still waits for, as {reports, openAssessment}, each only while it applies, or null: the reports to be
// recorded, and the latest fresh assessment.
function awaited(state, target, kind, unrecorded = undefined) {
  const reports = awaitedReports(state, target, kind, unrecorded);
  const open = openAssessment(state, target, kind);

  return reports.length > 0 || open ? { ...(reports.length > 0 ? { reports } : {}), ...(open ? { openAssessment: open } : {}) } : null;
}

// The dispatch to resume so that its reviewer finishes a fresh assessment of a kind that asked for probes, or null: the latest one of the
// kind on the task is incomplete, nothing it reviewed changed or was repaired since, and its resumes have not reached their bound.
function unfinishedAssessment(state, taskId, kind) {
  const owner = taskId === CLOSING_TARGET ? state.closing?.docs : state.tasks.find(task => task.id === taskId);
  const latest = owner && latestFreshReceipt(state, owner, kind);
  if (!latest || latest.read.status !== 'incomplete' || !latest.read.session || !latest.read.probes?.length) return null;
  if (admitted(() => finishesAssessment(state, owner, latest.read)) !== true) return null;
  // Dispatch refuses a resume that names an earlier dispatch of the session, as when the runtime cannot read the report of the latest one.
  if (admitted(() => latestOnSession(state.root, state, latest.worker, latest.read))?.id !== latest.worker.id) return null;

  return admitted(() => closureRoute(state.root, state, latest.worker.id)) === 'resume' ? latest.worker.id : null;
}

// The latest fresh assessment of a kind on a task that saved a report the runtime accepts, as {worker, receipt, read}, or undefined.
function latestFreshReceipt(state, target, kind) {
  for (const entry of finishedAssessments(state, target.id, 'reviewer')) {
    if (!reviewsRecord(entry.worker, target) || (entry.worker.reviewKind ?? kind) !== kind || !isFreshAssessment(entry.worker)) continue;
    const read = admitted(() => require('./review-receipt').readReceipt(state.root, entry.receipt, state, target.id, { scopesFor: null }));
    if (read?.kind === kind) return { ...entry, read };
  }

  return undefined;
}

// The review a receipt would import when that import counts: the runtime admits it, and it is current rather than historical, since a
// historical import, or one that only hands over the findings of a replaced closing record, is recorded without counting toward a gate or
// recording a closure. Null otherwise; status offers only these.
function countingImport(state, taskId, receipt) {
  const review = admitted(() => admitReviewReceipt(state.root, state, taskId, receipt));
  if (!review || reviewedReplacedRecord(state, targetById(state, taskId), state.workers?.find(worker => worker.id === review.requestId))) return null;
  if (admitted(() => historicalImport(state, targetById(state, taskId), review)) !== false) return null;

  return importAdmitted(state, { action: 'review', taskId, receipt }) ? review : null;
}

// The applicability answer a receipt holds for the tasks its call asks about, when it names every one of them and importing it would decide
// each one's applicability. The gate's own reading decides: the import is applied to a copy of the state, as its admission already does,
// and the original assessment's applicability reading for each asked task must then take this receipt as its current decision, so an
// answer whose inputs changed since, or one about another task, is not offered.
function relevanceImport(state, taskId, receipt, taskIds) {
  const review = admitted(() => admitReviewReceipt(state.root, state, taskId, receipt));
  if (!review?.relevance || !taskIds.every(id => review.relevance.taskIds?.includes(id))) return null;
  const after = importedState(state, { action: 'review', taskId, receipt });
  const owner = after && (taskId === CLOSING_TARGET ? after.closing?.docs : after.tasks.find(task => task.id === taskId));
  const original = owner?.reviews.find(candidate => candidate.requestId === review.relevance.requestId);
  if (!original) return null;
  // The gate must select this receipt as the current decision for the task, whatever the outcome: not an earlier gap on later inputs,
  // and not a failed comparison that merely names it.
  const decided = id => {
    const reading = admitted(() => applicability(state.root, original, targetById(after, id), owner, after));
    return reading?.decision === review.requestId && reading.decisionCurrent !== false && ['applicable-by-decision', 'reassess', 'unresolved'].includes(reading.status);
  };

  return taskIds.every(decided) ? review : null;
}

// The review import that serves the obligation of a continuation, from the finished dispatches that no review has imported. For a repair
// check that the reviewer owes, it is the newest report of its lineage that answers for the repair, since the reviewer may have taken
// another turn after it, such as a dialogue. For an applicability call, it is the relevance answer of the named dispatch to the same
// request for the tasks it asks about, and otherwise a complete continued report of that dispatch.
function continuedImport(state, fields) {
  const named = fields.review.resume ?? fields.review.replaces;
  const owner = fields.taskId === CLOSING_TARGET ? state.closing?.docs : state.tasks.find(task => task.id === fields.taskId);
  if (!owner) return [];
  const asked = fields.review.relevance;
  const owed = owedLineage(state, fields);
  const serves = ({ worker, receipt }) => {
    if (worker.id !== named) return false;
    if (asked) return relevanceImport(state, fields.taskId, receipt, asked.taskIds ?? [])?.relevance?.requestId === asked.requestId;
    const review = countingImport(state, fields.taskId, receipt);

    return Boolean(review?.continues) && !review.relevance && !review.dialogue && review.status === 'complete';
  };
  const receipt = owed ? savedAnswer(state, owner, owed) : reportsToRecord(state, owner).find(serves)?.receipt;

  return receipt ? [operation('review', { taskId: fields.taskId, receipt })] : [];
}

// The lineage whose repair check a continuation asks for, or null when the continuation serves another purpose.
function owedLineage(state, fields) {
  const owner = fields.taskId === CLOSING_TARGET ? state.closing?.docs : state.tasks.find(task => task.id === fields.taskId);
  const lineage = lineageOf(state.workers.find(worker => worker.id === (fields.review.resume ?? fields.review.replaces)));

  return !fields.review.relevance && owner?.findings.some(finding => finding.pendingClosure?.lineage === lineage) ? lineage : null;
}

function reportsToRecord(state, owner) {
  return finishedAssessments(state, owner.id, 'reviewer').filter(candidate => !owner.reviews.some(review => review.requestId === candidate.worker.id));
}

// The newest saved report of a lineage that nobody recorded and that gives an owed repair check once it is recorded, or undefined.
function savedAnswer(state, owner, lineage) {
  return reportsToRecord(state, owner).find(({ worker, receipt }) => lineageOf(worker) === lineage && answeringImport(state, owner.id, receipt) !== null)?.receipt;
}

// The review of a receipt whose inputs changed since, when importing it still records an answer for a repair, or null.
function answeringImport(state, taskId, receipt) {
  const review = admitted(() => admitReviewReceipt(state.root, state, taskId, receipt));
  const after = review && importedState(state, { action: 'review', taskId, receipt });
  const owing = read => pendingClosures(read).length;

  return after && owing(after) < owing(state) ? review : null;
}

// The ended workers of a task and role, latest first, each with the project-relative path of the receipt it saved or would have saved.
// The caller's read tells whether the receipt exists, since an existence check cannot tell a missing file from a failed lookup. The path is
// found in the worker's registered artifact directory, as the continuation reader finds it, so one whose terminal bookkeeping an
// interruption skipped, reconciled since with worker-finished, still counts; admission decides whether it is offered.
function finishedAssessments(state, taskId, role) {
  const receiptOf = worker => worker.receipt ?? (worker.artifactDirectory ? `${worker.artifactDirectory}/receipt.json` : null);

  return state.workers.filter(worker => worker.taskId === taskId && worker.role === role && !workerIsActive(worker) && receiptOf(worker))
    .map(worker => ({ worker, receipt: path.relative(state.root, path.resolve(state.root, receiptOf(worker))).split(path.sep).join('/') })).reverse();
}

// The steps that answer what an assessor asked for: an assessment that returned incomplete with requested probes needs their results
// before it is assessed again, since every later dispatch of the task carries them. For a fresh assessment, the newest finished one of the
// kind counts; for a skeptic, the newest finished skeptic receipt answering each finding `about` names, so a receipt for another finding
// hides none. Each receipt whose requested probes no recorded result answers is named in one step; the controller inspects each probe's
// command and effects and runs it with `probe`, whose own refusals judge whether it can run.
function outstandingProbes(state, taskId, kind, about = []) {
  // A run an earlier release completed may have no closing record, which then holds no probe either.
  const owner = taskId === CLOSING_TARGET ? state.closing?.docs : state.tasks.find(task => task.id === taskId);
  if (!owner) return [];
  const skeptics = () => finishedAssessments(state, taskId, 'skeptic')
    .map(({ receipt }) => ({ receipt, read: admitted(() => require('./review-receipt').readReceipt(state.root, receipt, state, taskId, { scopesFor: null })) }))
    .filter(({ read }) => read && read.kind === kind && !read.continues);
  const answering = kind === 'skeptic' ? skeptics() : [];
  const newest = kind === 'skeptic'
    ? about.map(findingId => answering.find(({ read }) => (read.findings ?? []).some(entry => entry.id === findingId))).filter(Boolean)
    : [latestFreshReceipt(state, owner, kind)].filter(Boolean);

  return [...new Map(newest.map(entry => [entry.receipt, entry])).values()].flatMap(({ receipt, read }) => probeStep(state, owner, receipt, read));
}

// The probes a continued dispatch requested when it returned incomplete, named before that dispatch is continued again, since a
// continuation sees the results only once they exist.
function continuationProbes(state, fields) {
  const owner = fields.taskId === CLOSING_TARGET ? state.closing?.docs : state.tasks.find(task => task.id === fields.taskId);
  const entry = owner && finishedAssessments(state, fields.taskId, 'reviewer').find(candidate => candidate.worker.id === fields.review.resume);
  const read = entry && admitted(() => require('./review-receipt').readReceipt(state.root, entry.receipt, state, fields.taskId, { scopesFor: null }));

  return read ? probeStep(state, owner, entry.receipt, read) : [];
}

// The one step naming the probes an incomplete receipt requested that no recorded result answers yet and that can still run, or nothing.
// A probe whose files changed would only be refused, so it holds back no dispatch.
function probeStep(state, owner, receipt, read) {
  if (read.status !== 'incomplete' || !Array.isArray(read.probes)) return [];
  const ran = new Set((owner.probeEvidence ?? []).map(entry => probeIdOf(state.root, entry, read.requestId)).filter(Boolean));
  const needed = read.probes.filter(probe => !ran.has(probe.id) && require('./probes').probeCurrent(state.root, read, probe)).map(probe => probe.id);
  if (needed.length === 0) return [];
  const step = outside(`Inspect the probes ${needed.join(', ')} that ${receipt} requested, and run with probe each one still needed whose command and effects you authorize; a probe that probe refuses needs a corrected request`);
  probeSteps.add(step);

  return [step];
}

// The probe steps named before an assessment, which the gate counts as part of the fresh assessment they precede rather than as settling
// work.
const probeSteps = new WeakSet();

// The steps that let the system read a saved report again, which hold back only what needs that report.
const accessSteps = new WeakSet();

function accessStep(text) {
  const step = outside(text);
  accessSteps.add(step);

  return step;
}

// The probe results that a dispatch on a target receives. After a repair, a reviewer that began before it and one that began after it work
// in one pass without seeing each other's report, and a requested probe tells what its reviewer looks for. Neither therefore receives a
// result that the other one, or a third reviewer that began before the repair, asked for since the latest repair of their kind. When each
// reviewer began decides this, which earlier releases recorded too. Results of an earlier pass reach every later reviewer.
function probeEvidenceFor(state, target, dispatch) {
  const evidence = target.probeEvidence ?? [];
  if (dispatch.kind === 'skeptic') return evidence;
  const repairs = target.findings.filter(finding => findingKind(finding, target) === dispatch.kind).map(finding => finding.repairRevision ?? -1);
  const latest = latestRepair(target);
  const repaired = Math.max(-1, ...repairs, ...(latest.kinds.includes(dispatch.kind) ? [latest.revision] : []));
  const beganBefore = lineage => state.workers.find(worker => worker.id === lineage)?.registeredRevision < repaired;
  const samePass = worker => worker.role === 'reviewer' && (worker.reviewKind ?? dispatch.kind) === dispatch.kind && worker.registeredRevision > repaired;

  return evidence.filter(entry => {
    const requester = state.workers.find(worker => entry.path.startsWith(`.nightshift/runs/reviews/${worker.id}/probes/`));

    return !requester || !samePass(requester) || lineageOf(requester) === dispatch.lineage || !beganBefore(lineageOf(requester)) && !beganBefore(dispatch.lineage);
  });
}

// The probe a recorded result answers for a receipt, or null when the result belongs to another receipt or cannot be read.
function probeIdOf(root, evidence, requestId) {
  if (typeof evidence?.path !== 'string' || !evidence.path.startsWith(`.nightshift/runs/reviews/${requestId}/probes/`)) return null;
  try {
    return JSON.parse(fs.readFileSync(path.resolve(root, evidence.path), 'utf8')).probeId ?? null;
  } catch {
    // An unreadable result answers nothing, so its probe stays outstanding.
    return null;
  }
}

// The receipt a request would import, or null when the import's own reading refuses it or cannot read its artifacts, so that status
// never offers one it refuses and never fails on one it only considers; the dispatch way after it still stands. A caller to which a
// failed read is no refusal supplies `unread`, which gives the value for an error of the system.
function admitted(read, unread = () => null) {
  try {
    return read();
  } catch (error) {
    // A judgment that ran out of its reading allowance has not judged the receipt.
    if (error.limitExceeded) throw error;

    return error.syscall ? unread(error) : null;
  }
}

// What the next assessment of a kind on a task is, which the ways and the stale messages both name: the worker already assessing it,
// or for a lead, docs or spec kind the latest finished, unimported fresh assessment of that kind whose receipt review import admits, or
// else a new dispatch.
// Whether a review imported now would be superseded: another assessment its gate ranks already ranks later, by when each was dispatched,
// so the import neither becomes the latest assessment the gate reads nor advances that gate. A task's gate ranks its lead or docs
// candidates, the closing record's gate its own reviews. The review transition and the route share it.
function supersededOnImport(state, owner, review) {
  if (review.relevance) return false;
  const siblings = owner.kind === 'closing' ? closingEntries(owner) : reviewKind(review, owner) === 'docs' ? docsCandidates(owner, state, false) : leadEntries(owner, state);

  return latestReview([...siblings, { review, owner }], state).review !== review;
}

// A finished receipt is offered only when it advances the condition the route serves. By default that is the task's or closing record's
// own gate: a spec receipt must declare every deciding input the fresh spec dispatch would carry, a receipt dispatched before a repair of
// its kind that still awaits a fresh assessment cannot settle the gate, and an import the gate's ranking would supersede advances
// nothing. A condition with its own rule, such as the outside-documentation hold, which any qualifying imported assessment settles,
// supplies `accepts` in place of that default. Either rule is applied to each candidate newest first, so rejecting one receipt never
// hides an earlier one that qualifies.
function assessmentRoute(state, taskId, kind, accepts = undefined) {
  const inFlight = inFlightAssessment(state, taskId, kind);
  if (inFlight) return { inFlight };
  if (kind === 'skeptic') return {};
  const owner = taskId === CLOSING_TARGET ? state.closing?.docs : state.tasks.find(task => task.id === taskId);
  const imported = new Set((owner?.reviews ?? []).map(review => review.requestId));
  const advances = accepts ?? gateAdvance(state, owner, kind);
  const fresh = entry => {
    const review = countingImport(state, taskId, entry.receipt);
    // Only a complete assessment can settle a gate; an incomplete one that asks for evidence is answered by its probes instead.
    return Boolean(review) && review.kind === kind && completeAssessment(review) && advances(review);
  };
  const finished = finishedAssessments(state, taskId, 'reviewer').find(entry => !imported.has(entry.worker.id) && fresh(entry));

  return finished ? { receipt: finished.receipt } : {};
}

// The default rule of assessmentRoute: whether importing a finished assessment of a kind would advance its owner's own gate.
function gateAdvance(state, owner, kind) {
  if (!owner) return () => false;
  const declared = kind === 'spec' && owner.kind !== 'closing' ? freshReview(state, owner, kind).artifactPaths ?? [] : [];
  const bindsDeclared = review => declared.every(file => (review.snapshot?.files ?? []).some(entry => entry.path === file));
  const awaiting = owner.findings.filter(finding => repairRecorded(finding) && findingKind(finding, owner) === kind);
  const seesRepairs = review => !awaiting.some(finding => repairedAfter(state, finding, review));

  return review => bindsDeclared(review) && seesRepairs(review) && !supersededOnImport(state, owner, { ...review, revision: state.revision + 1 });
}

// The validation imports a skeptic dispatch's findings can take from saved receipts: for each finding, the latest finished skeptic
// receipt that validation import admits for it, current for that finding's own scope, and that has not already supplied its validation.
function skepticImports(state, taskId, findingIds) {
  const owner = taskId === CLOSING_TARGET ? state.closing?.docs : state.tasks.find(task => task.id === taskId);
  const receipts = finishedAssessments(state, taskId, 'skeptic');

  // Only a verdict that can settle validation is worth importing: exchanging one unverified verdict for another leaves the finding where
  // it was, so the probes the skeptic requested come first instead.
  const settles = (entry, findingId) => {
    const read = admitted(() => require('./review-receipt').readReceipt(state.root, entry.receipt, state, taskId, { scopesFor: null }));
    return (read?.findings ?? []).some(item => item.id === findingId && item.verdict !== 'unverified');
  };

  return findingIds.flatMap(findingId => {
    const finding = owner?.findings.find(item => item.id === findingId);
    const source = receipts.find(entry => finding?.validation?.requestId !== entry.worker.id && settles(entry, findingId) && importAdmitted(state, { action: 'validate', taskId, receipt: entry.receipt, findingId }));
    return source ? [operation('validate', { taskId, receipt: source.receipt, findingId })] : [];
  });
}

// The ways to the fresh assessment of a kind that a target is due.
function freshWays(state, target, kind) {
  const assessed = freshAssessmentTask(state, target, kind, target);

  return dispatchWays(state, { taskId: assessed.id, review: freshReview(state, assessed, kind) });
}

// The ways forward from a target's own review routing, in the order the routing demands: validation and disposition, then repairs,
// then both dispatches of a pass: the raising reviewers, resumed or replaced, and the fresh assessments a repair left due.
function routingWays(root, state, target, progress = reviewProgress(root, state, target)) {
  const taskId = target.id;
  const recording = () => progress.unrecordedReports.flatMap(({ requestId, receipt, unread }) => [
    ...(unread ? [accessStep(`Make the files of the report of ${requestId} readable again, and restore any that is missing; if one is lost for good, ask the user whether to stop the run and close it as settled`)] : []),
    operation('review', { taskId, receipt }),
  ]);
  // A readable report is recorded first, since that succeeds at once. One that the system cannot read lets the other reviewers start.
  if (progress.next === 'record-report') return [...(progress.unrecordedReports.every(report => report.unread) ? independentReviewers(root, state, target, progress).flat() : []), ...recording()];
  if (progress.next === 'validate-and-dispose') {
    // A finding whose verdict no longer admits a disposition needs fresh skeptic evidence first, as one with none does.
    const held = new Set(progress.awaitingPass ?? []);
    const findings = target.findings.filter(finding => !held.has(finding.id));
    const unvalidated = findings.filter(finding => !finding.validation || finding.validation.verdict === 'unverified'
      || !finding.disposition && !admitsDisposition(state, target, finding)
      || finding.disposition === 'implement' && !finding.repaired && !evidenceCommitmentsCurrent(state, target, finding.validation));
    const undisposed = findings.filter(finding => finding.validation && finding.validation.verdict !== 'unverified' && !finding.disposition);
    // A finding whose own inputs changed after it was raised takes no skeptic until they are restored or its reviewer answers it again.
    const drifted = unvalidated.filter(finding => changedSinceRaised(root, finding));
    const validating = unvalidated.filter(finding => !drifted.includes(finding));
    return [
      ...driftWays(root, state, target, drifted),
      ...(validating.length > 0 ? dispatchWays(state, { taskId, review: { kind: 'skeptic' } }, validating.map(finding => finding.id)) : []),
      ...undisposed.filter(finding => !unvalidated.includes(finding)).map(finding => operation('dispose', { taskId, findingId: finding.id })),
    ];
  }
  if (progress.next === 'repair') return [operation('repair', { taskId, findingIds: target.findings.filter(finding => repairDue(finding) && !progress.awaitingPass?.includes(finding.id)).map(finding => finding.id) })];
  if (!['resume', 'fresh-assessment'].includes(progress.next)) return [];
  // The reviewers of a pass work at the same time, so whatever is still to be dispatched or imported comes before waiting for the one
  // that runs, or for receipts that the system cannot read.
  const groups = [closureRecordingWays(root, state, target, progress), ...progress.freshDue.map(kind => freshWays(state, target, kind))];
  const waits = way => way.operation === 'wait' || way.operation === 'worker-finished';
  const unreadOnly = progress.resumeTargets.every(entry => entry.unread);
  const waiting = groups.map((group, index) => index === 0 && unreadOnly || group.some(waits) && !group.some(way => way.operation === 'dispatch'));

  return [...groups.filter((_group, index) => !waiting[index]), ...groups.filter((_group, index) => waiting[index])].flat();
}

// The ways for findings whose own inputs changed after they were raised, for each raising lineage: restore what its review saw, or resume or
// replace that reviewer, whose continuation receives these findings to answer on current inputs, which become their new baseline.
function driftWays(root, state, target, drifted) {
  const lineages = [...new Set(drifted.map(finding => finding.raisedBy?.lineage ?? null))];
  return lineages.flatMap(lineage => {
    const findings = drifted.filter(finding => (finding.raisedBy?.lineage ?? null) === lineage);
    const drifts = findings.map(finding => ({ finding, drift: changedSinceRaised(root, finding) }));
    const changes = drifts.map(({ finding, drift }) => `${finding.id} (${drift.established ? drift.changedPaths.join(', ') : 'its saved baseline cannot be read'})`);
    const restore = outside(`Restore the content these findings were raised on, from context/diff.patch and context/manifest.json in the raising review's folder under .nightshift/runs/reviews: ${changes.join('; ')}`);
    const { requestId, continue: route, unread } = lineage ? lineageRoute(root, state, target, lineage) : {};
    // A spec review cannot run without a deciding input, so a finding that lost one recovers only by restoring it; the continuation still
    // answers the lineage's other changed findings, and leaves those out.
    if (unread) return [restore, unreadLineage(lineage)];
    if (!requestId || drifts.every(({ finding }) => lostDecidingInput(root, finding))) return [restore];
    const kind = findingKind(findings[0], target);

    return [restore, ...continuationWays(root, state, { taskId: target.id, review: { kind, [route === 'replace' ? 'replaces' : 'resume']: requestId } })];
  });
}

// The step that a reviewer lineage waits for while the system cannot read one of its receipts.
function unreadLineage(lineage) {
  return accessStep(`Make the saved receipts of the reviewer that began with ${lineage} readable again; until then the runtime cannot tell how that reviewer continues`);
}

// The ways that record the pending closures of a target, in the order the routing lists them: every closure import that needs no model
// dispatch, then every continuation dispatch, each group in lineage order, with the lineages whose receipts the system cannot read last.
// The closure sentence names its receipt from these alone.
function closureRecordingWays(root, state, target, progress = reviewProgress(root, state, target)) {
  if (progress.next !== 'resume') return [];
  const targets = [...progress.resumeTargets.filter(entry => !entry.unread), ...progress.resumeTargets.filter(entry => entry.unread)];
  const resumes = targets.flatMap(entry => closureTargetWays(root, state, target, entry));
  const importing = way => way.operation === 'review';

  return [...resumes.filter(importing), ...resumes.filter(way => !importing(way))];
}

// The ways to the report of one reviewer that owes a closure.
function closureTargetWays(root, state, target, entry) {
  // A record that carried the finding across a replaced closing record holds no review of its lineage, so the pending findings of that
  // lineage give its kind.
  const raised = target.reviews.find(review => lineageOf(review) === entry.lineage);
  const pending = target.findings.find(finding => finding.pendingClosure?.lineage === entry.lineage);
  const kind = raised ? reviewKind(raised, target) : pending ? findingKind(pending, target) : leadKind(target);
  if (entry.unread) return [unreadLineage(entry.lineage)];
  if (!entry.requestId) return [outside(`No dispatch with a saved receipt remains in lineage ${entry.lineage} to resume or replace for its closure: restore that receipt, or ask the user how to settle the closure`)];

  return continuationWays(root, state, { taskId: entry.taskId, review: { kind, [entry.continue === 'replace' ? 'replaces' : 'resume']: entry.requestId } });
}

// The review fields of a fresh assessment of a kind on a task. A fresh spec assessment keeps every deciding input the task's latest spec
// assessment declared, a missing one included, since restoring it comes first among the ways, so the replacement binds the same scope;
// changing that scope stays the controller's choice.
function freshReview(state, task, kind) {
  if (kind !== 'spec') return { kind };
  // Only a snapshot of declared inputs names deciding inputs; an inventory snapshot lists everything the assessment could see.
  const captured = (leadEntry(task, state)?.review ?? latestFreshReceipt(state, task, kind)?.read)?.snapshot;
  const files = captured && captured.inventory !== true ? captured.files ?? [] : [];
  const declared = [...new Set(files.map(file => file.path))].sort();

  return declared.length > 0 ? { kind, artifactPaths: declared } : { kind };
}

// The ways forward from a gate's latest assessment of a kind: the applicability call first exactly when one is available, then the
// fresh cumulative assessment, which is also the way forward when there is no assessment or the assessment fails for another reason.
function assessmentWays(root, state, task, kind, entry) {
  const assessed = freshAssessmentTask(state, task, kind, task);
  const assessment = dispatchWays(state, { taskId: assessed.id, review: freshReview(state, assessed, kind) });
  const condition = entry ? applicability(root, entry.review, task, entry.owner, state) : null;
  if (!condition || condition.current) return assessment;
  // A missing declared deciding input is restored, or the scope reconciled, before any assessment, as the applicability reading says.
  if (missingInputs(condition)) return [outside(condition.next), ...assessment];
  if (staleCause(condition).kind === 'unestablished') return [outside('Reconcile the input comparison that could not be established'), ...assessment];
  const call = applicabilityCall(root, state, entry.owner, entry.review, [task.id], outsideDocumentationHold(root, state));
  if (!call) return assessment;
  const relevance = { kind, relevance: { requestId: call.requestId, taskIds: call.taskIds }, [call.continue === 'replace' ? 'replaces' : 'resume']: call.resume };

  return [...continuationWays(root, state, { taskId: call.taskId, review: relevance }), ...assessment];
}

// The ways that continue a dispatch, resumed or replaced: the dispatch itself, or while an active or unverified worker holds the
// dispatch's native session, such as a resume still running, that worker's ways, since continuing the session would refuse with
// session-held.
function continuationWays(root, state, fields) {
  const holder = require('./continuation').sessionHolder(root, state, fields.review.resume ?? fields.review.replaces);

  return holder ? workerWays(state, holder.id) : dispatchWays(state, fields);
}

// One way forward for each check that fails a target's verification gate: rerun the same command under its name, as its latest record
// holds it, or record one where none exists. A reservation that never recorded its command gives only the name.
function checkWays(root, target, state, name = undefined) {
  const latest = new Map(latestChecks(target).map(check => [check.name, check]));
  // A record without its declared paths, as one an earlier release saved, still lists them in its snapshot.
  const declared = check => check?.paths ?? (Array.isArray(check?.snapshot?.files) ? check.snapshot.files.map(file => file.path) : undefined);
  const recorded = check => Object.fromEntries([...['executable', 'args', 'timeoutMs', 'resourceMode'].map(field => [field, check?.[field]]), ['paths', declared(check)]].filter(([, value]) => value !== undefined && value !== null));
  // A pending check whose reserving worker is still active is that worker's to finish, since a rerun would supersede its result.
  const live = failure => (failure.reason === 'pending' ? state?.workers.find(worker => worker.id === latest.get(failure.name)?.attemptId && workerIsActive(worker)) : undefined);

  // A named check selects its own failure before its ways are built, since a live attempt's ways name its worker, not the check.
  return checkFailures(root, target).filter(failure => name === undefined || failure.name === name).flatMap(failure => {
    const worker = live(failure);
    if (worker) return workerWays(state, worker.id);
    const fields = failure.name === null ? {} : { name: failure.name, ...recorded(latest.get(failure.name)) };
    // A declared input the rerun's snapshot would refuse, such as one that is no longer a regular file or is reached through a link, is
    // restored or the check's paths are revised first.
    const unreadable = (fields.paths ?? []).filter(file => !snapshotAdmits(root, file));
    const restore = unreadable.length === 0 ? [] : [outside(`Restore ${unreadable.join(', ')} as regular files reached through no link, or rerun check ${failure.name} with its paths revised to exclude them`)];

    return [...restore, operation('check', { taskId: target.id, check: fields })];
  });
}

// The ways forward from a gate that a kind of assessment holds, routing first, then failing checks, then the assessment itself.
function gateWays(root, state, task, kind, entry, { checks = true } = {}) {
  const owner = entry?.owner;
  const routing = [...routingWays(root, state, task), ...(owner && owner !== task && owner.findings ? routingWays(root, state, owner) : [])];
  // Validation, disposition and repair come before any assessment, and routing that already dispatches this kind settles the gate's
  // own assessment; routing that only closes or refreshes another kind leaves this kind's own ways to follow it.
  const settlesFirst = routing.some(way => way.operation !== 'dispatch' || way.fields.review.kind === 'skeptic' || way.fields.review.kind === kind);
  // A missing declared deciding input is restored before the checks on every branch that lists them, since a check that reads it cannot
  // pass until it is back.
  const restore = restoreWays(root, state, task, entry);
  const verified = checks ? verifiedFirst(root, state, task, routing, restore) : null;
  if (verified) {
    // Routing that dispatches no reviewer of this kind leaves the gate's own assessment ways to follow it.
    const own = routing.some(way => way.operation === 'dispatch' && way.fields.review.kind === kind);
    return own ? verified : [...verified, ...assessmentWays(root, state, task, kind, entry).slice(restore.length)];
  }
  if (settlesFirst) return routing;
  const assessment = assessmentWays(root, state, task, kind, entry);

  return [...routing, ...restore, ...(checks ? checkWays(root, task, state) : []), ...assessment.slice(restore.length)];
}

// The order of routing that dispatches reviewers of any kind, fresh or resumed for a closure, and settles nothing first: the failing checks
// of the target and of every record a dispatched reviewer assesses rerun before those dispatches, so each reviewer's turn receives current
// verification, after any import that records a closure whose turn already ran and any restoration of a missing deciding input. Null when
// the routing settles something first, waits on a worker or dispatches no reviewer, which keeps its own order. A task's gate, the closing
// record's refusal, the closure-pending refusal and the handover's owner route all order their reviewer dispatches through it.
function verifiedFirst(root, state, target, routing, restore = []) {
  const reviewDispatch = way => way.operation === 'dispatch' && way.fields.review.kind !== 'skeptic';
  if (!routing.some(reviewDispatch) || !routing.every(way => reviewDispatch(way) || ['review', 'wait', 'worker-finished'].includes(way.operation) || probeSteps.has(way) || accessSteps.has(way))) return null;
  const ran = way => way.operation === 'review' && answersForRepairs(state, way);
  // The checks rerun are those of every record whose checks a dispatched reviewer's turn attaches, as the dispatch selects them, and the
  // target's.
  const dispatched = way => {
    const assessed = admitted(() => targetById(state, way.fields.taskId));
    return assessed ? [assessed, ...dispatchCoverage(state, assessed, way.fields.review.relevance)] : [];
  };
  const records = [target, ...routing.filter(reviewDispatch).flatMap(dispatched)].filter(Boolean);
  // Only a rerun the runtime admits now is listed: on a complete delivery an ordinary task's check refuses, while the closing record's runs.
  // The ways that observe or reconcile an attempt still running are kept, since its result is the verification the turn waits for.
  const admits = way => way.operation !== 'check' || admitted(() => {
    checkAction(state, { action: 'check', taskId: way.fields.taskId });
    return true;
  }) === true;
  const checks = [...new Map([...new Set(records)].flatMap(record => checkWays(root, record, state)).filter(admits).map(way => [JSON.stringify(way), way])).values()];

  return [...routing.filter(ran), ...restore, ...checks, ...routing.filter(way => !ran(way))];
}

// The tasks a reviewer dispatched on a target covers, whose checks the dispatch attaches beside the target's own: the tasks a relevance
// call asks about; for the closing record, every code, docs and lore task; otherwise the target with its completed cumulative siblings.
function dispatchCoverage(state, target, relevance = null) {
  if (relevance) return state.tasks.filter(candidate => relevance.taskIds.includes(candidate.id));
  // A closing review covers the tasks whose assessment includes documentation, or in a run of only spec tasks those, so that its reviewer
  // always has a task for which to decide whether an outdated assessment still applies.
  if (target.kind === 'closing') {
    const documented = state.tasks.filter(candidate => ['code', 'docs', 'lore'].includes(candidate.kind));
    return documented.length > 0 ? documented : state.tasks;
  }

  return state.tasks.filter(candidate => candidate.id === target.id || sharesCumulativeAssessment(target) && sharesCumulativeAssessment(candidate) && candidate.status === 'complete');
}

// The restoration of a gate's assessment's missing declared deciding inputs, as assessmentWays names it first, or nothing.
function restoreWays(root, state, task, entry) {
  const condition = entry ? applicability(root, entry.review, task, entry.owner, state) : null;

  return condition && !condition.current && missingInputs(condition) ? [outside(condition.next)] : [];
}

// The opening of a stale lead or docs assessment's way forward, phrased from the gate's own first ways, so the message and the condition
// give one order: settling findings, recording a closure, or the failing checks and their workers; nothing when the first way is the
// assessment itself, which the rest of the sentence names. The ways are read without process inspection, as the message is built inside
// a refused write, and a worker is named to observe or reconcile, which the conditions, derived after the write, decide between.
function staleOpening(root, state, task, kind, entry) {
  const ways = withoutInspection(state, () => admitted(() => gateWays(root, state, task, kind, entry)) ?? []);
  const first = ways[0];
  if (!first) return '';
  const settling = way => ['dispose', 'repair', 'validate'].includes(way.operation) || way.operation === 'dispatch' && way.fields.review.kind === 'skeptic';
  if (settling(first)) return 'settle the unsettled findings first, then ';
  // A skeptic already validating stands in for the skeptic dispatch, as worker ways, which an outside step may lead.
  const workerWay = ways.find(way => ['wait', 'worker-finished'].includes(way.operation));
  const leadsWithWorker = ['wait', 'worker-finished'].includes(first.operation) || first.outside && workerWay === ways[1];
  if (leadsWithWorker && state.workers.find(worker => worker.id === workerWay?.fields.workerId)?.role === 'skeptic') return `observe or reconcile worker ${workerWay.fields.workerId}, the skeptic validating the unsettled findings, first, then `;
  const closing = routedFindings(task, entry).some(finding => finding.pendingClosure);
  if (closing && first.operation === 'review' && answersForRepairs(state, first)) return `record the closure of the repaired findings first, by importing the finished closure receipt ${first.fields.receipt} with review, or else by resuming or replacing the reviewers that raised them, and beside that `;
  if (first.operation === 'dispatch' && !first.fields.review.relevance && (first.fields.review.resume ?? first.fields.review.replaces) !== undefined && !finishesFresh(state, first)) return 'record the closure of the repaired findings by resuming or replacing the reviewers that raised them, and at the same time ';
  if (closing && first.outside) return `record the closure of the repaired findings first (${first.step}), then `;
  // A routed assessment ahead of the gate's own assessment ways, such as the fresh docs assessment a minor docs repair left due, leads.
  const own = assessmentRoute(state, freshAssessmentTask(state, task, kind, task).id, kind);
  if (first.operation === 'dispatch' && first.fields.review.kind !== kind) return `obtain a fresh ${first.fields.review.kind} assessment on ${first.fields.taskId} first, then `;
  if (first.operation === 'review' && first.fields.receipt !== own.receipt) return `import the finished assessment ${first.fields.receipt} with review first, then `;
  const reviewer = workerWay && state.workers.find(worker => worker.id === workerWay.fields.workerId);
  if (leadsWithWorker && reviewer?.role === 'reviewer' && reviewer.id !== own.inFlight?.id) return `observe or reconcile worker ${reviewer.id}, the assessment already in flight, first, then `;
  // Restoring a missing deciding input leads, and the rest of the sentence names it.
  if (first.outside && first.step === restoreWays(root, state, task, entry)[0]?.step) return '';
  const checkWorker = id => state.workers.find(worker => worker.id === id)?.role === 'operation';
  const steps = [];
  for (const way of ways) {
    if (way.operation === 'check') steps.push(`rerun check "${way.fields.check.name ?? 'a new check'}"`);
    else if (['wait', 'worker-finished'].includes(way.operation) && checkWorker(way.fields.workerId)) steps.push(`observe or reconcile worker ${way.fields.workerId}, whose check is still active`);
    else if (!way.outside) break;
  }
  const unique = [...new Set(steps)];

  return unique.length > 0 ? `${unique.join(', ')} first, then ` : '';
}

// Whether an import way records the report of a reviewer that answered for repairs, rather than a fresh assessment.
function answersForRepairs(state, way) {
  const review = admitted(() => admitReviewReceipt(state.root, state, way.fields.taskId, way.fields.receipt));

  return Boolean(review) && !isFreshAssessment(review);
}

// Whether a dispatch way resumes a reviewer to finish its own fresh assessment, rather than to answer for repairs.
function finishesFresh(state, way) {
  return unfinishedAssessment(state, way.fields.taskId, way.fields.review.kind) === way.fields.review.resume;
}

// The findings a gate's ways route: the task's own, and its assessment owner's when that is another record, as gateWays routes them.
function routedFindings(task, entry) {
  const owner = entry?.owner;

  return [...task.findings, ...(owner && owner !== task && owner.findings ? owner.findings : [])];
}

// The way forward from a stale assessment of the given kind, as the gate's refusal and status's applicability entry both phrase it: the
// work the gate's first ways put ahead of the assessment, then the assessment's own way forward.
function staleRoute(root, state, task, kind, entry, hold) {
  return staleOpening(root, state, task, kind, entry) + staleWayForward(root, state, task, entry, hold);
}

// The refusal of a task's lead gate, or null while it holds.
function reviewGateRefusal(root, task, state, message) {
  const cause = reviewGateCause(root, task, state);
  if (cause === null) return null;
  const stale = ['changed-inputs', 'changed-commitments', 'unestablished'].includes(cause.kind) || reviewGateFailure(root, task, state) === 'stale';
  const entry = leadEntry(task, state);
  const text = `${stale ? `${STALE_REVIEW}: ${staleRoute(root, state, task, leadKind(task), entry)}` : message}. Cause: ${causeText(task, cause)}`;

  return refusal('review-required', text, () => gateWays(root, state, task, leadKind(task), leadEntry(task, state)));
}

// The docs findings a docs gate checks for a task under the docs review it selected: the task's own, and those of the owning record,
// every one the closing record holds, or those this review, or a reviewer answering for repairs that covers the task, raised on another
// task.
function docsGateFindings(task, entry, state) {
  const { review, owner } = entry;
  const others = owner === task ? [] : owner.kind === 'closing' ? owner.findings : owner.findings.filter(finding => finding.reviewRevision === review.revision || owner.reviews.some(candidate => candidate.relevance && candidate.relevance.requestId === review.requestId && relevanceCoversTask(candidate, task.id) && candidate.revision === finding.reviewRevision));

  // A settled finding of a continued report owes the gates of other tasks nothing more.
  const continued = continuedFindings(state.tasks, task, 'docs').filter(finding => !settled(finding) || finding.pendingClosure);

  return [...new Set([...task.findings.filter(finding => findingKind(finding, task) === 'docs'), ...others, ...continued])];
}

// The governing specs that a dispatch to the target adds to its inputs: those of the tasks it covers, and for the closing record of all.
function addedSpecs(state, target, covered = dispatchCoverage(state, target)) {
  return (target.kind === 'closing' ? state.tasks : covered).map(task => task.agreement?.spec).filter(file => typeof file === 'string');
}

// The files outside Git's listing that a fresh code or docs dispatch keeps, so that status offers them: for each record that it covers, those
// that the latest fresh reviewer of that record received by selection, other than the specs that the dispatch adds itself. The run records
// that selection once the reviewer's copy is ready, so a reviewer counts also when it failed or nobody recorded its report. A path
// that has become a directory names no file any more. The controller can still leave a file out.
function keptSelection(state, taskId, kind) {
  const target = ['code', 'docs'].includes(kind) && admitted(() => targetById(state, taskId));
  if (!target) return [];
  const reviewers = state.workers.filter(worker => worker.selectedPaths && worker.reviewKind === kind && isFreshAssessment(worker)).reverse();
  const latest = record => reviewers.find(worker => reviewsRecord(worker, record) || worker.coveredTaskIds.includes(record.id));
  const added = addedSpecs(state, target);
  const selected = [target, ...dispatchCoverage(state, target)].flatMap(record => latest(record)?.selectedPaths ?? []);

  return withoutDirectories(state.root, [...new Set(selected)].filter(file => !added.includes(file)));
}

// The repaired findings of one kind on every record that a dispatch to the target covers, each with whether a complete fresh assessment of
// that kind has seen its repair. A new assessment has to hold the inputs of all of them, since the gate then rests on it alone.
function repairsCovered(state, target, kind) {
  const owners = [...state.tasks, ...(state.closing?.docs ? [state.closing.docs] : [])];
  const assessments = owners.flatMap(owner => owner.reviews.filter(review => completeAssessment(review) && reviewKind(review, owner) === kind).map(review => ({ owner, review })));
  const saw = (record, finding) => assessments.some(({ owner, review }) => (owner === record || review.coveredTaskIds?.includes(record.id)) && !repairedAfter(state, finding, review));

  return [...new Set([target, ...dispatchCoverage(state, target)])].flatMap(record => record.findings
    .filter(finding => findingKind(finding, record) === kind && repairRecorded(finding)).map(finding => ({ finding, seen: saw(record, finding) })));
}

// Whether a gate still rejects its latest assessment because a finding it checks was repaired after that assessment examined its
// inputs, so that only a fresh assessment can pass it and an applicability call on that assessment cannot.
function repairUnseen(state, task, entry) {
  if (!entry) return false;
  const kind = reviewKind(entry.review, entry.owner);
  const findings = kind === 'docs' ? docsGateFindings(task, entry, state) : task.findings.filter(finding => findingKind(finding, task) === kind);

  return findings.some(finding => repairedAfter(state, finding, entry.review));
}

// Why the docs review covering a task fails its gate, from the review that gate selected.
function docsCause(root, task, state, failure, options) {
  const entry = latestReview(docsCandidates(task, state, options?.closingOnly ?? false), state);
  // An unsettled finding holds the gate whether or not the assessment is still current, so every cause names it.
  const unsettled = entry ? docsGateFindings(task, entry, state).filter(finding => !settled(finding) || finding.pendingClosure).map(finding => finding.id) : [];
  const waits = [...new Set([task, ...(entry ? [entry.owner] : [])])].map(target => awaited(state, target, 'docs') ?? {});
  const reports = waits.flatMap(wait => wait.reports ?? []);
  const open = waits.find(wait => wait.openAssessment)?.openAssessment;
  const findings = { ...(unsettled.length > 0 ? { findings: unsettled } : {}), ...(reports.length > 0 ? { reports } : {}), ...(open ? { openAssessment: open } : {}) };
  if (failure !== 'stale') {
    const checks = entry?.owner.kind === 'closing' ? checkFailures(root, entry.owner) : [];
    if (checks.length > 0) return { kind: 'check', checks, record: entry.owner.id, ...findings };

    return { kind: 'unmet', changedPaths: null, ...findings };
  }

  return { ...staleCause(applicability(root, entry.review, task, entry.owner, state)), ...findings };
}

// The refusal of the docs review covering a task, given how it fails, or null while it holds.
function docsRefusal(root, task, state, failure, message, options) {
  if (failure === null) return null;
  const entry = () => latestReview(docsCandidates(task, state, options?.closingOnly ?? false), state);
  const cause = docsCause(root, task, state, failure, options);
  const text = `${failure === 'stale' ? `${STALE_DOCS_REVIEW}: ${staleRoute(root, state, task, 'docs', entry())}` : message}. Cause: ${causeText(task, cause)}`;

  return refusal('docs-review-required', text, () => {
    const ways = gateWays(root, state, task, 'docs', entry());
    const exemption = options?.closingOnly ? [] : exemptionWays(state, task);
    // The exemption follows the assessment, which it replaces only on the controller's judgment that the change is mechanical, unless a
    // binding limit holds the assessment, when it is the way that can still proceed.
    return exemption.length > 0 && bindingLimit(state)?.holdsWay(ways[0]) ? [...exemption, ...ways] : [...ways, ...exemption];
  });
}

// Advance with a mechanical docs exemption, where the advance guard admits one. Its reason is the controller's judgment, so the way
// leaves the field null for the controller to supply.
function exemptionWays(state, task) {
  if (docsUnfinished(task, state)) return [];
  const admitted = isReviewContext(state)
    ? task.kind === 'docs' && task.stage !== 'implementation' && !task.reviews.some(review => reviewKind(review, task) === 'docs')
    : task.stage === 'documentation' && Boolean(state.docsGate) && sharesCumulativeAssessment(task);

  return admitted ? [operation('advance', { taskId: task.id, docsExemption: null })] : [];
}

function docsGateRefusal(root, task, state, message) {
  return docsRefusal(root, task, state, docsGateFailure(root, task, state), message);
}

// The refusal of a target's verification gate, or null while it holds.
function verificationGateRefusal(root, targets, message, state) {
  if (targets.every(target => verificationGate(root, target))) return null;

  return refusal('verification-required', verificationRefusal(root, targets, message), () => targets.flatMap(target => checkWays(root, target, state)));
}

// The refusal while a task holds an unresolved finding, or null.
function unresolvedRefusal(root, state, task, message) {
  return unresolvedFindings(task).length === 0 ? null : refusal('review-required', message, () => {
    const routing = routingWays(root, state, task);
    return verifiedFirst(root, state, task, routing) ?? routing;
  });
}

// The refusal of spec readiness for the given tasks, or null while every one is ready.
function specReadinessGate(state, tasks, message) {
  const text = specReadinessRefusal(state, tasks, message);
  if (text === null) return null;
  const resolved = resolveGovernance(state.root, state.tasks);
  const ways = (walk = { verify: true, seen: new Set() }) => tasks.flatMap(task => {
    const reading = specReadiness(state, task, resolved);
    if (reading.ready) return [];
    const decision = [...(task.status === 'complete' ? [] : [operation('block', { taskId: task.id, blocker: { kind: 'user-decision' } })]), outside(reading.next)];
    if (reading.route === 'restore' || reading.route === 'reconcile') return [outside(reading.next), ...decision.filter(way => way.operation === 'block')];
    if (reading.route === 'user-decision') return decision;
    if (reading.route === 'add-spec-review') return [operation('add-spec-review', { taskId: task.id })];
    const specTask = taskById(state, reading.specTaskId);
    if (reading.route === 'spec-task') {
      // An open spec task finishes through its own blocker, upstream work and gates, visited once in the walk that reaches it.
      return taskWays(state, specTask, walk);
    }
    // A completed spec task needs its assessment settled again.
    // Readiness judges the spec task with its checks left out, so its route names no check, which could not clear it.
    return gateWays(state.root, state, specTask, 'spec', leadEntry(specTask, state), { checks: false });
  });

  return refusal('spec-review-required', text, ways);
}

// The gates a standalone revision's task must pass to leave review, in the order advance and complete check them.
function standaloneChecks(state, task) {
  const root = state.root;
  // A purely mechanical standalone docs revision may record an inventory-bound exemption instead, honored only while current.
  const docsAssured = () => docsExempt(root, task, state) || !(task.kind === 'docs' || docsReviewStarted(task, state));
  return [
    () => (requiresReview(task, state) ? reviewGateRefusal(root, task, state, 'Standalone revision needs its current strong independent assessment and resolved repair obligations') : null),
    () => (docsAssured() ? null : docsRefusal(root, task, state, docsReviewFailure(root, task, state), 'Standalone documentation assurance must be current and resolved')),
    () => unresolvedRefusal(root, state, task, 'Every standalone finding needs validation, disposition and any required repair closure'),
    () => verificationGateRefusal(root, [task], 'Standalone verification must pass on current inputs', state),
  ];
}

// Marks a check that reads no freshness, so a hook brief, which verifies none, can still evaluate it.
function light(check) {
  check.light = true;
  return check;
}

const CONTINUATION_REQUIRED = 'Attempt host continuation and record its observed result or failure before dependent work';

// Only a Codex controller records its continuation outcome; on Claude Code the Stop hook's events stand in for it (commitment 11).
function continuationRequired(state) {
  return state.kind === 'delivery' && state.controller?.host === 'codex' && !require('./continuation-health').continuationOutcomeCurrent(state);
}

function continuationRefusal(state) {
  return continuationRequired(state) ? refusal('continuation-observation-required', CONTINUATION_REQUIRED, () => [operation('continuation')]) : null;
}

function blockedRefusal(task) {
  return task.blocker ? refusal('task-blocked', `Resolve the recorded blocker before dependent work: ${task.id} is blocked on ${task.blocker.kind}`, () => [operation('unblock', { taskId: task.id })]) : null;
}

// A walk names the work of tasks that hold another through taskWays, across requires and governing-spec edges alike: `verify` false
// keeps it to what a brief that verifies no freshness may read, and `seen`, shared by every branch of one evaluation, adds each task's
// ways once however many paths reach it. A refusal's ways take the walk that reaches them, or start their own.
// What refuses a task's dispatch and other task operations before they act, as the action guard applies it: its own blocker, then upstream
// work that remains incomplete. Null when the task can act now.
function dispatchHeld(state, task) {
  return blockedRefusal(task) ?? dependencyRefusal(state, task);
}

function dependencyRefusal(state, task, { verify = true } = {}) {
  const waiting = task.requires.filter(id => taskById(state, id).status !== 'complete');

  return waiting.length === 0 ? null : refusal('dependency-blocked', `An upstream task remains incomplete: ${waiting.join(', ')}`, walk => {
    const own = walk ?? { verify, seen: new Set([task.id]) };
    const ways = waiting.flatMap(id => taskWays(state, taskById(state, id), own));
    // Within a walk, upstream work another path already named adds nothing; a walk's own start names at least its advance.

    return ways.length > 0 || walk ? ways : waiting.map(id => operation('advance', { taskId: id }));
  });
}

// The ways forward for a task that holds another, from its own first held refusal: its blocker, its upstream work or, where freshness
// is verified, its first refusing gate, and advance only when none refuses. Handover refuses dependency cycles; the seen set also
// guards the walk.
function taskWays(state, task, walk = { verify: true, seen: new Set() }) {
  if (walk.seen.has(task.id)) return [];
  walk.seen.add(task.id);
  const held = blockedRefusal(task) ?? dependencyRefusal(state, task, { verify: walk.verify }) ?? (walk.verify ? collect(taskGates(state, task))[0] : null);

  return held ? held.ways(walk) : [operation('advance', { taskId: task.id })];
}

// The stage a task advances to from its current one, with the stage sequence advance walks.
function advanceTarget(state, task) {
  const stages = task.kind === 'lore' ? ['review', 'retrospective', 'complete'] : ['implementation', 'review', 'documentation', 'complete'];
  const current = stages.indexOf(task.stage);
  const internalSpec = task.kind === 'spec' && state.tasks.some(owner => owner.kind === 'code' && linkValues(owner).includes(task.id));
  // Older lore repairs persisted documentation as their resume target.
  const resumeStage = task.kind === 'lore' && task.resumeStage === 'documentation' ? 'retrospective' : task.resumeStage;
  const nextStage = task.stage === 'review' && internalSpec ? 'complete' : task.stage === 'review' && resumeStage ? resumeStage : stages[current + 1];

  return { stages, current, nextStage, refreshingCompleted: task.stage === 'review' && task.resumeStage === 'complete' };
}

// The gates advance checks for a task at its current stage, in order: `before` ahead of the stage's evidence, `after` it, so that a
// mechanical exemption the request records counts toward the docs gate.
function advanceChecks(state, task) {
  const root = state.root;
  const before = [];
  const after = [];
  if (task.stage === 'implementation' && task.kind === 'code') before.push(() => verificationGateRefusal(root, [task], 'Implementation requires current passing verification for each named check', state));
  if (task.stage === 'review') {
    before.push(() => (requiresReview(task, state) ? reviewGateRefusal(root, task, state, 'A complete strong broad assessment and resolved findings are required') : null));
    // A docs review loop leaves the review stage only once its own latest docs review is current and resolved.
    before.push(() => (docsReviewStarted(task, state) ? docsRefusal(root, task, state, docsReviewFailure(root, task, state), 'A complete strong docs review and resolved docs findings are required') : null));
    before.push(() => unresolvedRefusal(root, state, task, 'Every finding needs a skeptic verdict, a disposition, any implemented repair and that repair\'s closure by the reviewer that raised it before leaving review'));
    // A completed task returns from review straight to completion, skipping the documentation stage that holds its docs gate.
    before.push(() => (task.resumeStage === 'complete' ? docsGateRefusal(root, task, state, 'A reopened task completes again only with a current independent docs review covering it; the import cleared any mechanical exemption') : null));
  }
  if (['documentation', 'retrospective'].includes(task.stage)) {
    before.push(() => (requiresReview(task, state) ? reviewGateRefusal(root, task, state, 'Reviewed work needs current cumulative assessment and applicable verification before task completion') : null));
    before.push(() => verificationGateRefusal(root, [task], 'Every registered check must pass on current inputs before task completion', state));
    after.push(() => docsGateRefusal(root, task, state, 'Task completion needs a current independent docs review of the complete change, or a recorded mechanical exemption for a purely mechanical change'));
  }
  // Spec readiness holds only completion, on both completing paths; everything before it proceeds.
  if (advanceTarget(state, task).nextStage === 'complete') after.push(() => specReadinessGate(state, [task], 'Code task completion requires its governing spec to be ready'));

  return { before, after };
}

// The gates a task must pass to leave its current stage, as status lists them.
function taskGates(state, task) {
  if (isReviewContext(state) && task.stage !== 'implementation') return standaloneChecks(state, task);
  const { before, after } = advanceChecks(state, task);

  return [...before, ...after];
}

// The tasks and workers that hold the session retrospective back.
function closingHolders(state) {
  const workers = state.workers.filter(workerIsActive).map(worker => worker.id);
  const tasks = state.status === 'stopped' ? [] : state.tasks.filter(task => task.status !== 'complete' && !task.blocker && task.requires.every(id => taskById(state, id).status === 'complete')).map(task => task.id);
  return { tasks, workers };
}

// The ways forward from an active worker: wait observes one it can still poll until it ends, while one whose termination is unverified,
// whose status no poll ends, or whose run has stopped needs its termination established and recorded.
function workerWays(state, workerId) {
  // A worker the controller registered with the worker operation runs in the host, with neither a runner nor a helper process the runtime
  // could watch, so wait cannot see it end; the host observes its assignment, and worker-finished records the outcome.
  const registered = state.workers.find(candidate => candidate.id === workerId);
  if (registered && workerIsActive(registered) && !Number.isSafeInteger(registered.runnerPid) && !registered.helperProcess) {
    return [outside(`Observe in the host whether the assignment of worker ${workerId} has ended`), operation('worker-finished', { workerId })];
  }
  const reading = workerReading(state);
  if (!reading.pollable.has(workerId)) {
    const worker = state.workers.find(candidate => candidate.id === workerId);
    // A brief that verifies no freshness, such as the hook's, makes no process identity inspection, which can take seconds; it reads a
    // helper-owned reservation as observable, and wait does its own observation.
    reading.pollable.set(workerId, require('./wait').pollable(state, worker, Date.now(), reading.inspect ? {} : { ownerAlive: () => null }));
  }
  if (reading.pollable.get(workerId)) return [operation('wait', { workerId })];

  return [outside(`Establish that worker ${workerId} has terminated, by process inspection or its recorded termination evidence`), operation('worker-finished', { workerId })];
}

// How one derivation reads workers: whether it may inspect process identities, and each worker's answer, so that a worker several
// conditions name is inspected once. A derivation starts a fresh reading on its state; a refusal raised outside one starts its own.
const WORKER_READINGS = new WeakMap();

// Runs work with a worker reading on the state that inspects no process, then restores the reading the state had.
function withoutInspection(state, work) {
  const saved = WORKER_READINGS.get(state);
  WORKER_READINGS.set(state, { inspect: false, pollable: new Map() });
  try {
    return work();
  } finally {
    if (saved) WORKER_READINGS.set(state, saved);
    else WORKER_READINGS.delete(state);
  }
}

function workerReading(state, start = null) {
  if (start) WORKER_READINGS.set(state, { inspect: start.inspect, pollable: new Map() });
  if (!WORKER_READINGS.has(state)) WORKER_READINGS.set(state, { inspect: true, pollable: new Map() });

  return WORKER_READINGS.get(state);
}

// A holding task's ways come from its own gates, which read freshness, so a brief that verifies none names its advance instead.
function holderWays(state, holders, verify = true) {
  const walk = { verify: true, seen: new Set() };

  return [...holders.tasks.flatMap(id => (verify ? taskWays(state, taskById(state, id), walk) : [operation('advance', { taskId: id })])), ...holders.workers.flatMap(id => workerWays(state, id))];
}

// The gates each closing step checks, in order, as its own operation checks them.
// The ways to a closing step: its own first refusal's ways while something holds it, so a way never names a step that would refuse, or
// else the step itself.
function closingStepWays(state, step, verify = true) {
  const held = collect(closingStepChecks(state, step, { verify }))[0];

  return held ? held.ways() : [operation(step)];
}

function closingStepChecks(state, action, { verify = true } = {}) {
  const retrospectiveDone = () => closingReady(state) && Boolean(state.closing?.retrospectiveEvidence);
  const holding = () => {
    const holders = closingHolders(state);
    return { holders, named: [...holders.tasks.map(id => `task ${id}`), ...holders.workers.map(id => `worker ${id}`)] };
  };
  if (action === 'retrospective') {
    return [light(() => {
      if (state.status !== 'complete' && closingReady(state)) return null;
      const { holders, named } = holding();
      return refusal('closing-before-work', `Finish actionable engineering and reconcile workers before session retrospective${named.length > 0 ? `: ${named.join(', ')}` : ''}`, () => holderWays(state, holders, verify));
    })];
  }
  // A recorded retrospective stops counting while work or a worker holds the closing state, as a closing check's worker can, so the
  // cause is what holds it rather than a missing retrospective, and its ways are the holders' own.
  const retrospectiveRefusal = message => {
    const { holders, named } = holding();
    if (state.closing?.retrospectiveEvidence && named.length > 0) return refusal('retrospective-required', `${message}, and the recorded one does not count while work remains: ${named.join(', ')}`, () => holderWays(state, holders, verify));
    return refusal('retrospective-required', message, () => closingStepWays(state, 'retrospective', verify));
  };
  if (action === 'report') return [light(() => (!state.handover || retrospectiveDone() ? null : retrospectiveRefusal('Session retrospective must precede the morning report')))];
  if (action === 'report-delivered') return [light(() => (state.handover && state.closing?.reportEvidence ? null : refusal('report-required', 'Record the morning report before its delivery', () => closingStepWays(state, 'report', verify))))];
  return [
    light(() => (state.status !== 'complete' && retrospectiveDone() ? null : retrospectiveRefusal('Session retrospective must precede follow-up triage'))),
    light(() => (reportSatisfied(state) ? null : refusal('report-required', 'A handed-over run records its morning report before follow-up triage', () => closingStepWays(state, 'report', verify)))),
  ];
}

// The ways forward when the changes since the closing baseline cannot be established: Git's recovery is outside work, then a fresh code assessment of
// the whole inventory on a task that can dispatch and triage again are runtime operations. A run with no code carrier needs the user's
// decision. No revert is offered, since the paths that changed are unknown.
function noBaselineWays(state, text) {
  const carriers = codeCarriers(state);
  if (carriers.length === 0) return [outside(text)];
  const carrier = carriers.find(task => !dispatchHeld(state, task)) ?? carriers[0];

  return [
    outside('Restore Git\'s ability to inspect the project, outside the runtime'),
    ...(dispatchHeld(state, carrier)?.ways() ?? []),
    ...dispatchWays(state, { taskId: carrier.id, review: { kind: 'code' } }),
    operation('triage'),
  ];
}

// The ways forward from the unsettled outside-documentation hold, from its route.
function holdWays(root, state, hold) {
  const route = holdRoute(root, state, hold);
  if (route.kind === 'uncomputable') return noBaselineWays(state, outsideDocumentationNext(root, state, hold, route));
  const revert = outside('Revert the paths outside the documentation paths that changed since the closing baseline');
  if (route.kind === 'decision') return [operation('record-decision', { condition: { kind: DECISION_KIND, identity: route.identity } }), revert];
  // Only a receipt the gate's own rule accepts is offered for import, so importing it settles the hold.
  const settles = taskId => review => settlesHold(root, state, targetById(state, taskId), review, hold.changedPaths);
  if (route.kind === 'assessment') {
    // Any candidate's settling receipt is imported before an assessment in flight is awaited, and that before a new dispatch on the first
    // candidate. A settling code assessment must select every changed path, since an ignored one is otherwise outside its inventory.
    const { kind, candidates } = route.settlement;
    const review = taskId => (kind === 'code' ? { kind, artifactPaths: hold.changedPaths } : freshReview(state, taskById(state, taskId), kind));
    // Importing a receipt or awaiting an assessment in flight is admitted on any candidate, but a new dispatch only on one the runtime
    // lets act now; when none can, the first candidate's blocker or upstream work comes first.
    const routes = candidates.map(taskId => ({ taskId, route: assessmentRoute(state, taskId, kind, settles(taskId)) }));
    const chosen = routes.find(entry => entry.route.receipt) ?? routes.find(entry => entry.route.inFlight) ?? routes.find(entry => !dispatchHeld(state, taskById(state, entry.taskId))) ?? routes[0];
    const held = chosen && !chosen.route.receipt && !chosen.route.inFlight ? dispatchHeld(state, taskById(state, chosen.taskId)) : null;
    return [...(held ? held.ways() : []), ...(chosen ? dispatchWays(state, { taskId: chosen.taskId, review: review(chosen.taskId) }, undefined, settles(chosen.taskId)) : []), revert];
  }

  return [outside(outsideDocumentationNext(root, state, hold, route)), revert];
}

// The ways forward from findings pending closure: resuming or replacing each raising reviewer on the record that holds the finding.
function closureWays(root, state) {
  const owners = [...state.tasks, ...(state.closing?.docs ? [state.closing.docs] : [])].filter(owner => owner.findings.some(finding => finding.pendingClosure));
  // Each owner's pending closure follows its own whole route, as its gate lists it: validation, disposition or repair first where they are
  // due, then the import of a finished closure turn before another continuation, whose dispatches follow the checks their reviewers' turns
  // need. Triage comes only for findings no current record owns.
  const ways = owners.flatMap(owner => {
    const routing = routingWays(root, state, owner);
    return verifiedFirst(root, state, owner, routing) ?? routing;
  });
  if (ways.length > 0) return ways;
  // Findings carried across a reset closing record are settled on the next one, which triage creates, so its steps come first.
  const creation = closingStepWays(state, 'triage');

  return [...creation, outside('Settle the findings carried across a replaced closing record through the closing docs review')];
}

// The gates run completion checks, in order, as complete checks them.
function completeChecks(state, { verify = true } = {}) {
  const root = state.root;
  // Each open task's ways come from one walk in prerequisite order, so a prerequisite's work comes first and is named once, and a hook
  // brief, which verifies no freshness, names advance where a gate would decide.
  const unfinished = light(() => {
    const open = state.tasks.filter(task => task.status !== 'complete');
    const walk = { verify, seen: new Set() };
    return open.length === 0 ? null : refusal('unfinished-work', `Queue still has incomplete work: ${open.map(task => task.id).join(', ')}`, () => prerequisitesFirst(open).flatMap(task => taskWays(state, task, walk)));
  });
  const active = light(() => {
    const workers = state.workers.filter(workerIsActive).map(worker => worker.id);
    // An ownership refusal keeps its message; status still names the workers through the ways forward.
    return workers.length === 0 ? null : refusal('active-workers', 'Workers remain active', () => workers.flatMap(id => workerWays(state, id)));
  });
  if (isReviewContext(state)) return [unfinished, active, ...state.tasks.flatMap(task => standaloneChecks(state, task))];
  const closingDocs = () => dispatchWays(state, { taskId: CLOSING_TARGET, review: { kind: 'docs' } });
  return [
    unfinished,
    active,
    () => specReadinessGate(state, state.tasks, 'Run completion requires every governing spec to be ready'),
    // Checked first, because the closing record's own findings and checks hold completion whatever else is current.
    () => {
      if (closingRecordFailure(root, state) === null) return null;
      const record = state.closing.docs;
      const checks = checkFailures(root, record);
      const reasons = closingRecordReasons(state);
      const otherCauses = reasons.length > 0;
      const stated = otherCauses ? ` ${reasons.join('; ').replace(/^./, first => first.toUpperCase())}` : '';
      const ways = () => {
        const routing = routingWays(root, state, record);
        if (routing.length === 0) return [...checkWays(root, record, state), ...(otherCauses ? closingDocs() : [])];
        return verifiedFirst(root, state, record, routing) ?? routing;
      };
      return refusal('closing-review-unresolved', `The closing docs review is unresolved:${checks.length > 0 ? ` ${record.id}: ${namedChecks(checks)}.` : ''}${stated}`, ways);
    },
    // Without a closing record, the missing triage evidence refuses completion below.
    () => {
      const hold = state.closing?.docs ? outsideDocumentationHold(root, state) : null;
      return hold === null ? null : refusal('closing-review-required', outsideDocumentationRefusal(root, state, hold), () => holdWays(root, state, hold));
    },
    () => {
      const coverage = closingCoverageFailure(root, state);
      if (coverage === null) return null;
      const text = closingCoverageText(state, coverage, state.closing.docs?.baseline);
      const ways = () => (['unreviewed', 'outdated'].includes(coverage) ? closingDocs() : coverage === 'no-baseline' ? noBaselineWays(state, text) : [outside(text)]);
      return refusal('closing-review-required', text, ways);
    },
    // Closing findings already fail the closing record above; this also names task findings and any carried across a reset record.
    () => {
      const pending = pendingClosures(state).map(finding => finding.id);
      return pending.length === 0 ? null : refusal('closure-pending', `Each repaired finding needs closure by the reviewer that raised it or its replacement. Pending: ${pending.join(', ')}`, () => closureWays(root, state));
    },
    () => {
      const gateFailures = state.tasks.filter(candidate => requiresReview(candidate, state)).map(candidate => ({ candidate, cause: reviewGateCause(root, candidate, state) })).filter(entry => entry.cause !== null);
      if (gateFailures.length === 0) return null;
      const stale = cause => ['changed-inputs', 'changed-commitments', 'unestablished'].includes(cause.kind);
      const failed = ({ candidate, cause }) => causeText(candidate, cause) + (stale(cause) ? ` (way forward: ${staleRoute(root, state, candidate, leadKind(candidate), leadEntry(candidate, state))})` : '');
      const code = gateFailures.every(entry => entry.cause.kind === 'check') ? 'verification-required' : 'stale-review';
      return refusal(code, `Final reviewed inputs changed or their gates are unmet. ${gateFailures.map(failed).join('; ')}`, () => gateFailures.flatMap(({ candidate }) => gateWays(root, state, candidate, leadKind(candidate), leadEntry(candidate, state))));
    },
    () => {
      const undocumented = state.tasks.map(candidate => ({ candidate, failure: docsGateFailure(root, candidate, state) })).filter(entry => entry.failure !== null);
      if (undocumented.length === 0) return null;
      const entryOf = candidate => latestReview(docsCandidates(candidate, state, false), state);
      return refusal('docs-review-required', `Every code and docs task needs a current independent docs review or a fresh mechanical exemption; tracking edits since the closing baseline need a current closing docs review. Missing for: ${undocumented.map(entry => causeText(entry.candidate, docsCause(root, entry.candidate, state, entry.failure)) + (entry.failure === 'stale' ? ` (way forward: ${staleOpening(root, state, entry.candidate, 'docs', entryOf(entry.candidate))}${staleWayForward(root, state, entry.candidate, entryOf(entry.candidate))})` : '')).join('; ')}`, () => undocumented.flatMap(({ candidate }) => gateWays(root, state, candidate, 'docs', entryOf(candidate))));
    },
    () => verificationGateRefusal(root, state.tasks, 'Every registered check must pass on current inputs before final acceptance', state),
    () => {
      const scratch = scratchFailure(root, state.baseSha ?? null);
      return scratch === null ? null : refusal('committed-scratch', scratch, () => [outside(require('./scratch').scratchRemedy(scratch))]);
    },
    light(() => (state.closing?.retrospectiveEvidence && state.closing?.triageEvidence ? null : refusal('closing-required', 'Complete session retrospective and follow-up triage before final acceptance', () => closingStepWays(state, state.closing?.retrospectiveEvidence ? 'triage' : 'retrospective', verify)))),
    // Checked here as well as at triage: a handover can arrive after triage was already recorded.
    light(() => (reportSatisfied(state) ? null : refusal('report-required', 'A handed-over run records its morning report before final acceptance', () => closingStepWays(state, 'report', verify)))),
  ];
}

// What a complete delivery holds back from the next handover, as conditions, from the judgment status supplies: one per cause of the
// handover outcome, with the owner's ways each cause needs and then the outcome's other routes, and the morning report while it awaits
// its recipient. Only the status read supplies the judgment, so the briefs mutations return carry none of these.
function handoverConditions(root, state, outcome, judgment) {
  if (!outcome || outcome.retired) return [];
  const record = state.closing?.docs;
  // Built only for a cause that needs the review, so an outcome that calls for none computes no closing route.
  const closingDocs = () => dispatchWays(state, { taskId: CLOSING_TARGET, review: { kind: 'docs' } });
  // The owner actions a cause waits on, by the needs the judgment records for it: a rerun of the named closing check, the closing
  // record's routing for a finding or closure, a reconciled worker, or the fresh closing docs review. A cause that needs that review also
  // takes the record's routing first, since the review must see any validation, disposition or repair the record still owes.
  const running = state.workers.filter(workerIsActive);
  const ownerWays = (entry, needs) => {
    // The launcher admits a reviewer beside the ones that run, while an import waits for them.
    const due = running.length > 0 && running.every(assessmentRole) ? dueDispatches(root, state) : [];
    const ways = [];
    if (needs.includes('rerun') && record) ways.push(...checkWays(root, record, state, entry.subject));
    if ((['finding', 'closure'].includes(entry.concern) || needs.includes('review')) && record) ways.push(...routingWays(root, state, record));
    if (entry.concern === 'worker' && entry.subject) ways.push(...workerWays(state, entry.subject));
    if (needs.includes('review') && !ways.some(way => way.operation === 'dispatch')) ways.push(...closingDocs());
    // A closing reviewer's turn receives the record's current verification, as on a gate; the checks it reruns include any named above.
    const routed = (record && verifiedFirst(root, state, record, ways.filter(way => way.operation !== 'check'))) || ways;

    return [...due, ...routed.filter(way => !due.some(known => isDeepStrictEqual(known, way)))];
  };
  const others = outcome.routes.filter(route => route.route !== 'owner').map(route => outside(route.route === 'none' ? `${route.code}: ${route.message}` : route.message));
  const owned = outcome.routes.some(route => route.route === 'owner');
  const code = outcome.outcome === 'held' ? 'overlapping-run' : 'delivery-consistency-unavailable';
  const conditions = outcome.outcome === 'discharged' ? [] : outcome.causes.map((entry, index) => {
    const needs = judgment?.causes?.[index]?.needs ?? [];
    return condition(refusal(code, entry.message, () => [...(owned ? ownerWays(entry, needs) : []), ...others]), RUN,'the next handover');
  });
  if (require('./creation-consistency').reportAwaitsRecipient(state)) {
    const evidence = state.closing?.reportEvidence;
    // A saved report that is missing or changed refuses its delivery record, so the owner rewrites and records it again first. Only the
    // owner may record a report, while any session may confirm one, so a successor restores the recorded bytes or closes the delivery.
    const current = Boolean(evidence) && reportIsCurrent(root, evidence);
    const restore = evidence ? `restore ${evidence.path} to the recorded bytes (sha256 ${evidence.sha256}), then present it and record report-delivered with the user's reply` : null;
    const close = 'close the delivery as settled through the administrative close, waiving its report, on the user\'s decision';
    const successor = `A session that is not the delivery's owner cannot record a report: ${restore ? `${restore}, or, when the owner cannot return and those bytes are lost, ${close}` : close}`;
    const cause = current ? require('./creation-consistency').REPORT_PENDING : `The latest delivery's morning report awaits its recipient, and the saved report is missing or changed: the delivery's owner rewrites it and records report again, then presents it and records report-delivered with the user's reply. ${successor}`;
    const ways = current ? [operation('report-delivered')] : [operation('report', evidence ? { path: evidence.path } : {}), operation('report-delivered'), ...(restore ? [outside(restore)] : []), outside(close)];
    conditions.push(condition(refusal('report-delivery-pending', cause, () => ways), RUN,'the next handover'));
  }

  return conditions;
}

// On a complete delivery, what holds its report step, such as a closing check's worker, whether or not a report is due, since report
// also records a replacement after confirmation. It needs no handover judgment, so the status read and the report refusal carry the
// same condition.
function reportStepConditions(state) {
  return collect(closingStepChecks(state, 'report')).map(found => condition(found, RUN,'the morning report'));
}

// The given tasks with each one after the tasks it requires and otherwise in queue order, so a prerequisite's conditions come before
// the dependency that names it. Creation refuses a cycle of requires, and a visited task is never revisited.
function prerequisitesFirst(tasks) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const ordered = [];
  const visited = new Set();
  const visit = task => {
    if (visited.has(task.id)) return;
    visited.add(task.id);
    for (const id of task.requires) if (byId.has(id)) visit(byId.get(id));
    ordered.push(task);
  };
  tasks.forEach(visit);

  return ordered;
}

// The ways to each reviewer of a pass that does not depend on a report that waits to be recorded, one list for each reviewer. Such a
// report holds back only the next turn of its own reviewer. A new fresh reviewer waits only for the open fresh assessment that could not
// be read, since its content could make that reviewer unnecessary. Where a readable report would do so, its import comes before the
// dispatch.
function independentReviewers(root, state, owner, progress) {
  const unrecorded = new Map((progress.unrecordedReports ?? []).map(report => [report.requestId, report]));
  const waits = way => way.operation === 'dispatch' && unrecorded.has(way.fields.review.resume ?? way.fields.review.replaces);

  return [
    ...progress.resumeTargets.filter(entry => !entry.unread).map(entry => closureTargetWays(root, state, owner, entry)),
    ...progress.freshDue.filter(kind => !unrecorded.get(openAssessment(state, owner, kind))?.unread).map(kind => freshWays(state, owner, kind)),
  ].filter(ways => !ways.some(waits));
}

// The reviewer dispatches that a running review leaves due, which the runtime admits beside it: those of a pass whose other reviewer runs.
// One that an import or a probe precedes waits for the lease, since only a dispatch is admitted beside a dispatch. A failed or outdated
// check delays none, since it cannot run before the lease ends and the gate requires it anyway.
function dueDispatches(root, state) {
  const ready = task => task.status !== 'complete' && !task.blocker && dependencyRefusal(state, task, { verify: false }) === null;
  const owners = [...state.tasks.filter(ready), ...(state.closing?.docs ? [state.closing.docs] : [])];

  return owners.flatMap(owner => {
    const progress = reviewProgress(root, state, owner);
    // A kind whose findings are ready to be settled takes no new reviewer before that, while the pass of another kind goes on.
    const settling = new Set(owner.findings.filter(finding => (undecided(finding) || repairDue(finding)) && !progress.awaitingPass?.includes(finding.id)).map(finding => findingKind(finding, owner)));
    const due = { ...progress, freshDue: progress.freshDue.filter(kind => !settling.has(kind)) };

    return independentReviewers(root, state, owner, due).flatMap(ways => {
      const first = ways.findIndex(way => way.operation !== 'dispatch' || way.fields.review.kind === 'skeptic');

      return first === -1 ? ways : ways.slice(0, first);
    });
  });
}

// Every condition that holds a record back, ordered so that a condition whose way forward must come first is listed first: what holds
// all dependent work, then each open task's gates in queue order, then the closing steps and run completion. A closed record has none.
// A hook brief verifies no freshness, so it carries only the conditions that read none.
function deriveConditions(root, state, options = {}) {
  if (isClosed(state)) return undefined;
  const verify = options.verifyFreshness !== false;
  // A hook brief makes no process identity inspection, which can take seconds.
  workerReading(state, { inspect: verify });
  // A complete review context is finished: it has no closing steps or handover, and a later edit leaves its assessment historical.
  if (isReviewContext(state) && state.status === 'complete') return [];
  // A delivery saved before records carried their kind is still a delivery, as the brief classifies it.
  if (!isReviewContext(state) && state.status === 'complete') return verify ? withAllowance(state, deduplicated([...reportStepConditions(state), ...handoverConditions(root, state, options.handoverOutcome, options.handoverJudgment)])) : [];
  const conditions = [];
  const add = (found, subject, holds) => conditions.push(condition(found, subject, holds));
  // A stopped record refuses everything but bookkeeping with the safety refusal run-stopped, whose message stays as it is; status
  // lists the stop first as standing state, so no way below it is taken before the user authorizes resumption.
  if (state.status === 'stopped') {
    const reason = state.hold ? `the user's hold: ${state.hold.reason}` : `a ${state.stop?.kind ?? 'recorded'} stop${state.stop?.reason ? `: ${state.stop.reason}` : ''}`;
    // resume refuses while a worker is active, so its reconciliation comes first. Past the deadline, resumption restores no work, since
    // every dependent operation would refuse resource-limit again, so only the bookkeeping a stopped run admits remains.
    const reconcile = () => state.workers.filter(workerIsActive).flatMap(worker => workerWays(state, worker.id));
    const expired = exhaustedLimit(state);
    const resumption = expired ? [outside(`${expired}, so resumption cannot restore work: tell the user, and finish the closing bookkeeping the stopped run admits`)] : [outside('Ask the user whether to resume the run'), operation('resume')];
    add(refusal('run-stopped', `The run is stopped by ${reason}; explicit resumption is required before more work`, () => [...reconcile(), ...resumption]), RUN,'all work on the run except bookkeeping');
  }
  // An exhausted limit refuses work with the safety refusal resource-limit, whose message stays as it is; status lists it first, from the
  // predicate the gates use, so its stop under the limit comes before any way it would refuse.
  const deadline = state.status === 'running' ? exhaustedLimit(state) : null;
  const limitWays = () => [...state.workers.filter(workerIsActive).flatMap(worker => workerWays(state, worker.id)), outside('Tell the user the authorized limit was reached'), operation('stop', { kind: 'resource-limit', reason: deadline })];
  if (deadline) add(refusal('resource-limit', deadline, limitWays), RUN,'all work on the run except bookkeeping');
  // On a bound run the launcher refuses every mutation of the project while an operation it started is active or its end is uncertain, so
  // observing that worker comes before the work the conditions below name, which keeps its order for when the lease is released. A
  // runtime operation's reservation records its phase; a worker the controller registered with `worker` holds no launcher operation.
  const leaseHolders = state.resourceMode === 'bound' ? state.workers.filter(worker => workerIsActive(worker) && typeof worker.phase === 'string') : [];
  // The runtime admits review dispatches of one run beside each other, so a review dispatch that is due comes before the wait.
  const reviewing = leaseHolders.every(assessmentRole);
  const beside = () => (verify && reviewing && state.status !== 'stopped' ? dueDispatches(root, state) : []);
  if (leaseHolders.length > 0) add(refusal('resource-operation-busy', `A project operation is active or its termination is uncertain: ${leaseHolders.map(worker => worker.id).join(', ')}`, () => [...beside(), ...leaseHolders.flatMap(worker => workerWays(state, worker.id))]), RUN, reviewing ? 'every other change to the project except another review dispatch of this run' : 'every other change to the project');
  const continuation = continuationRefusal(state);
  if (continuation) add(continuation, RUN,'all dependent work on the run');
  for (const task of prerequisitesFirst(state.tasks.filter(candidate => candidate.status !== 'complete'))) {
    const held = blockedRefusal(task) ?? dependencyRefusal(state, task, { verify });
    if (held) {
      add(held, task.id, `all dependent work on ${task.id}`);
      continue;
    }
    if (verify) for (const found of collect(taskGates(state, task))) add(found, task.id, `completion of ${task.id}`);
  }
  const usable = checks => (verify ? checks : checks.filter(check => check.light));
  if (!isReviewContext(state)) {
    // A run without a recorded handover owes no morning report, so nothing holds its delivery record.
    const steps = { retrospective: 'the session retrospective', report: 'the morning report', ...(state.handover ? { 'report-delivered': 'recording the report\'s delivery' } : {}), triage: 'follow-up triage' };
    for (const [step, holds] of Object.entries(steps)) for (const found of collect(usable(closingStepChecks(state, step, { verify })))) add(found, RUN,holds);
  }
  for (const found of collect(usable(completeChecks(state, { verify })))) add(found, RUN,'run completion');

  return withAllowance(state, deduplicated(conditions));
}

// The limit that holds part of the work and nothing can raise, with the first ways it holds and its own ways: on a running delivery, a
// spent dispatch allowance, which holds model dispatches, the deadline having its own condition first; on a complete delivery, a passed
// deadline, which holds all closing-record work, or else a spent allowance. A complete delivery cannot be stopped, so there the limit
// names only what remains, the administrative close for a passed deadline.
function bindingLimit(state) {
  const dispatchFirst = way => way?.operation === 'dispatch';
  const allowance = reason => ({ reason, holdsWay: dispatchFirst, holds: 'model dispatches', ways: [
    outside('Model dispatches are unavailable for the rest of the run: continue the work and recovery that need none, and report the spent allowance to the user'),
    ...(state.status === 'running' ? [operation('stop', { kind: 'resource-limit', reason })] : []),
  ] });
  const deadline = exhaustedLimit(state);
  if (state.status === 'running') return deadline ? null : (reason => reason && allowance(reason))(exhaustedLimit(state, { dispatch: true }));
  if (state.status !== 'complete') return null;
  if (deadline) {
    return { reason: deadline, holdsWay: way => way?.fields?.taskId === CLOSING_TARGET, holds: 'closing-record work', ways: [
      outside('Tell the user the authorized deadline was reached; the closing-record work it holds can be settled only by the administrative close that the handover skill describes'),
    ] };
  }

  return (reason => reason && allowance(reason))(exhaustedLimit(state, { dispatch: true }));
}

// A limit that nothing can raise never takes priority over work or recovery that can proceed: the conditions that can come first, then
// the limit, then those it holds, each group in the derivation's order. A condition is held when its first way is one the limit holds,
// when an earlier condition on its subject is held, or, for a condition on the run after the tasks' conditions, such as a closing step
// or completion, when any earlier condition is held, since that step waits on the held work. A complete delivery's conditions, its
// report steps and the causes holding the next handover, wait on none of each other, so each is held only by its own first way.
function withAllowance(state, conditions) {
  const limit = bindingLimit(state);
  if (!limit) return conditions;
  const sequential = state.status !== 'complete';
  const heldSubjects = new Set();
  const held = conditions.map(entry => {
    const scope = runWide(entry) ? RUN : entry.subject;
    const holds = limit.holdsWay(entry.ways[0]) || sequential && (heldSubjects.has(scope) || scope === RUN && heldSubjects.size > 0);
    if (holds) heldSubjects.add(scope);
    return holds;
  });
  // A complete delivery owes nothing the limit could hold unless a listed condition needs it, so only then is the limit named.
  if (state.status === 'complete' && !held.includes(true)) return conditions;

  return [...conditions.filter((entry, index) => !held[index]), condition(refusal('resource-limit', limit.reason, () => limit.ways), RUN,limit.holds), ...conditions.filter((entry, index) => held[index])];
}

// A closed record has nothing actionable left, so its brief reports its identity and closure without next tasks, freshness or acceptance.
function closedBrief(state) {
  return {
    id: state.id, kind: recordKind(state), ...(isReviewContext(state) ? { reviewContextId: state.id } : {}), revision: state.revision, status: state.status, controller: state.controller,
    objective: state.objective, authority: state.authority, stop: state.stop ?? null, hold: state.hold ?? null, closure: state.closure ?? null,
    resourceMode: state.resourceMode ?? 'legacy', resources: state.resources ?? null, executionResources: require('../releases/entry').executionResources(state),
    // The closed record still shows what the user settled, each decision reading closed.
    ...(!isReviewContext(state) ? { userDecisions: decisionStatus(state.root, state) } : {}),
    next: [], blockers: [], heldPaths: { paths: [], unscopedFindings: [] }, workers: [], followups: [],
  };
}

// An assessment's applicability as status reports it: documentation relief where it still arises, and for a stale assessment, missing
// spec inputs included, the way forward its gate names. Reconciliation keeps its own next step.
function assessmentCondition(root, task, state, entry, hold) {
  const { review, owner } = entry;
  const condition = applicability(root, review, task, owner, state);
  if (reviewKind(review, owner) === 'code' && condition.status === 'pending' && acceptableAssessment(review, task) && documentationRelief(root, task, state, review)) {
    return { ...condition, status: 'applicable-by-docs-review', current: true, reason: 'A current independent docs review covers documentation-only input changes', next: null };
  }
  if (condition.current || staleCause(condition).kind === 'unestablished') return condition;
  // The entry's sentence is the gate's own way forward, so it names first what the condition's first way names.
  const kind = reviewKind(entry.review, entry.owner) === 'docs' ? 'docs' : leadKind(task);
  const phrase = staleRoute(root, state, task, kind, entry, hold());

  return { ...condition, next: phrase.charAt(0).toUpperCase() + phrase.slice(1) };
}

function assessmentApplicability(root, state) {
  let hold;
  const holdOnce = () => (hold === undefined ? (hold = outsideDocumentationHold(root, state)) : hold);
  return state.tasks.flatMap(task => {
    const entries = [leadEntry(task, state), latestReview(docsCandidates(task, state, false), state)].filter(Boolean);
    return entries.map(entry => ({ taskId: task.id, completed: task.status === 'complete', ...assessmentCondition(root, task, state, entry, holdOnce) }));
  });
}

function obligationBrief(state, root = state.root, options = {}) {
  return withEvidenceComparisons(() => buildObligationBrief(state, root, options));
}

function buildObligationBrief(state, root, options) {
  if (isClosed(state)) return closedBrief(state);
  const active = state.tasks.filter(task => task.status !== 'complete');
  const ready = active.filter(task => !task.blocker && task.requires.every(id => taskById(state, id).status === 'complete'));
  const notices = reviewNotices(state);
  return {
    id: state.id, kind: recordKind(state), ...(isReviewContext(state) ? { reviewContextId: state.id } : {}), revision: state.revision, status: state.status, controller: state.controller,
    objective: state.objective, authority: state.authority, limits: state.limits, publication: state.publication, hold: state.hold ?? null,
    ...(!isReviewContext(state) ? { handover: state.handover ?? null, report: reportStatus(state, root, options), continuation: state.continuation ?? null, hookEvidence: require('./reminders').hookEvidence(root, state), wait: require('./reminders').latestWait(root, state.id) } : {}),
    scratch: options.verifyFreshness === false ? 'reconcile at acceptance' : scratchStatus(root, state.baseSha ?? null),
    resourceMode: state.resourceMode ?? 'legacy', resources: state.resources ?? null,
    executionResources: require('../releases/entry').executionResources(state), ...(!isReviewContext(state) ? { controllerClaim: state.controllerClaim ?? null } : { ownerObservation: state.ownerObservation ?? null }), adoption: state.adoption ?? null,
    next: ready.map(task => ({
      id: task.id, title: task.title,
      stage: continuationRequired(state) ? 'continuation-observation' : task.stage,
      agreement: { source: task.agreement.source, outcome: task.agreement.outcome, decisions: task.agreement.decisions, spec: task.agreement.spec, specReviewTaskId: specLink(task) },
      ...(typeof task.agreement.spec === 'string' ? { specAcceptance: specAcceptanceStatus(root, task, options) } : {}),
      unresolvedFindings: unresolvedFindings(task).map(finding => ({ id: finding.id, consequence: finding.consequence, verdict: finding.validation?.verdict ?? null, validationCommitmentsCurrent: finding.validation ? evidenceCommitmentsCurrent(state, task, finding.validation) : null, disposition: finding.disposition, pendingClosure: Boolean(finding.pendingClosure), evidence: finding.evidence.slice(0, 600), ...(surfaceVerdicts(finding) ? { surfaceVerdicts: surfaceVerdicts(finding) } : {}) })),
      review: reviewProgress(root, state, task, options),
      reviewCurrent: options.verifyFreshness === false ? 'reconcile at acceptance' : reviewGate(root, task, state),
      ...(state.docsGate && sharesCumulativeAssessment(task) ? { docsReviewCurrent: options.verifyFreshness === false ? 'reconcile at acceptance' : docsGateFailure(root, task, state) === null } : {}),
    })),
    // An exemption is recorded as its task completes, so it is listed for every task rather than only for work still ahead.
    ...(state.docsGate || isReviewContext(state) ? { docsExemptions: state.tasks.filter(task => task.docsExemption).map(task => ({ taskId: task.id, reason: task.docsExemption.reason, revision: task.docsExemption.revision, current: options.verifyFreshness === false ? 'reconcile at acceptance' : fresh(root, task.docsExemption.snapshot) })) } : {}),
    assessmentApplicability: options.verifyFreshness === false ? 'unevaluated' : assessmentApplicability(root, state),
    staleChecks: options.verifyFreshness === false ? 'reconcile at acceptance' : staleChecks(root, state),
    ...(!isReviewContext(state) ? { specReadiness: specReadinessStatus(state, options, task => specAcceptanceStatus(root, task, options)) } : {}),
    finalReconciliationPending: !isReviewContext(state) && state.status === 'running' && active.length === 0,
    ...(!isReviewContext(state) ? { userDecisions: decisionStatus(root, state, options) } : {}),
    ...(!isReviewContext(state) ? { closing: { ready: closingReady(state), stage: closingStage(state), ...(state.closing?.docs ? { docsReview: closingDocsBrief(state, root, options) } : outsideDocumentationBrief(state, root, options)), ...(state.closing?.carriedFindings?.length ? { carriedFindings: state.closing.carriedFindings.map(finding => finding.id), carriedSurfaceVerdicts: findingSurfaceVerdicts(state.closing.carriedFindings) } : {}) } } : {}),
    // What the complete delivery holds back from the next handover, judged by the caller that can read the store's history.
    ...(!isReviewContext(state) && state.status === 'complete' && (options.handoverOutcome !== undefined || options.verifyFreshness === false) ? { handoverOutcome: options.verifyFreshness === false ? 'reconcile at acceptance' : options.handoverOutcome } : {}),
    blockers: active.filter(task => task.blocker).map(task => ({ id: task.id, blocker: task.blocker })),
    // The files that the findings still lacking a disposition are bound to: editing one before they are validated and disposed stales them.
    heldPaths: heldPaths([...state.tasks, ...(state.closing?.docs ? [state.closing.docs] : []), { findings: state.closing?.carriedFindings ?? [] }]),
    workers: state.workers.filter(workerIsActive),
    followups: state.followups.filter(item => item.status !== 'resolved'),
    ...(notices.length > 0 ? { reviewNotices: notices } : {}),
    // Every condition that holds the record back, with its cause and ways forward; a hook brief marks those it cannot evaluate.
    // A caller that reads no conditions, such as the hook deciding whether the turn may end, skips their derivation and its inspections.
    ...(options.conditions === false ? {} : { conditions: deriveConditions(root, state, options) }),
    ...(options.verifyFreshness === false ? { conditionsUnevaluated: UNEVALUATED } : {}),
  };
}

function closingAssessmentCurrent(root, state, review) {
  if (!Array.isArray(review.coveredTaskIds)) return false;
  if (review.coveredTaskIds.length === 0) return inputChanges(root, review)?.length === 0;
  return review.coveredTaskIds.every(id => {
    const task = state.tasks.find(candidate => candidate.id === id);
    return task && applicability(root, review, task, state.closing.docs, state).current;
  });
}

function findingSurfaceVerdicts(findings) {
  return findings.filter(surfaceVerdicts).map(finding => ({ id: finding.id, surfaces: surfaceVerdicts(finding) }));
}

function closingDocsBrief(state, root, options) {
  const record = state.closing.docs;
  const latest = latestClosingReview(record, state);
  return {
    target: CLOSING_TARGET, baseline: Boolean(record.baseline), reviews: record.reviews.length,
    unresolvedFindings: record.findings.filter(finding => !settled(finding) || finding.pendingClosure).map(finding => finding.id),
    surfaceVerdicts: findingSurfaceVerdicts(record.findings.filter(finding => !settled(finding) || finding.pendingClosure)),
    review: reviewProgress(root, state, record, options),
    current: options.verifyFreshness === false ? 'reconcile at acceptance' : Boolean(latest) && closingAssessmentCurrent(root, state, latest) && closingRecordFailure(root, state) === null,
    satisfied: options.verifyFreshness === false ? 'reconcile at acceptance' : closingCoverageFailure(root, state) === null && outsideDocumentationHold(root, state) === null,
    ...outsideDocumentationBrief(state, root, options),
  };
}

// The closing record is admitted once triage evidence exists on a running run, and on a complete run as owner bookkeeping;
// a stopped run is resumed first. Recorded limits bind it on every run, since nothing overrides or renews them.
function assertClosingAction(state, request) {
  requireCondition(CLOSING_ACTIONS.includes(request.action), 'invalid-closing-action', `The closing record accepts only ${CLOSING_ACTIONS.join(', ')}`);
  requireCondition(state.status !== 'stopped', 'run-stopped', 'The run is stopped; resume it under the user\'s authority before closing work');
  const record = targetById(state, request.taskId);
  requireCondition(state.status === 'complete' || state.closing.triageEvidence, 'closing-review-unavailable', 'A closing docs review is admitted once triage evidence is recorded');
  if (state.kind === 'delivery' && state.status === 'running' && !['review', 'validate', 'dialogue'].includes(request.action)) {
    requireCondition(!continuationRequired(state), 'continuation-observation-required', 'Attempt host continuation and record its outcome before new dependent closing execution');
  }
  const exhausted = exhaustedLimit(state, { dispatch: request.action === 'dispatch' });
  requireCondition(!exhausted, 'resource-limit', exhausted);
  return record;
}

// Why a closing review cannot be imported, or null. Its difference from the closing baseline must be established with well-formed
// selected-only provenance. On a complete run, where no task assessment can be dispatched, each changed path since the baseline, apart
// from user-owned files the review excluded and paths a decision recorded before completion settles in the review's own snapshot, must
// also be a documentation path; an unfinished run admits any change, which the outside-documentation hold then holds until a fresh task
// assessment covers it, the user's recorded decision settles it where no task assessment can, or it is reverted.
function closingScopeFailure(record, review, confineToDocumentation, state) {
  if (!record.baseline) return 'This closing record has no closing baseline, so a closing review cannot establish that only documentation paths changed';
  const excluded = new Set(review.contextSnapshot?.excludedPaths ?? []);
  const changed = require('./applicability').snapshotChanges(record.baseline, review.contextSnapshot ?? review.snapshot);
  if (!changed) return 'The assessed difference from the closing baseline cannot be established';
  const baselinePaths = new Set(record.baseline.files.map(file => file.path));
  const selectedOnly = review.contextSnapshot?.includedOnlyPaths;
  if (selectedOnly !== undefined && (!Array.isArray(selectedOnly) || new Set(selectedOnly).size !== selectedOnly.length
    || selectedOnly.some(file => typeof file !== 'string' || !review.contextSnapshot.includedPaths?.includes(file) || !review.contextSnapshot.files.some(entry => entry.path === file)))) {
    return 'The closing context has malformed selected-only input provenance';
  }
  if (!confineToDocumentation) return null;
  const contextOnly = new Set(selectedOnly ?? []);
  // A path a decision recorded before completion settles, judged by the content the review saw, is not refused.
  const decided = decidedSnapshotPaths(state, review.contextSnapshot ?? review.snapshot);
  const outside = changed.filter(file => !excluded.has(file) && !(contextOnly.has(file) && !baselinePaths.has(file)) && !decided.has(file) && !isDocumentationPath(file));
  return outside.length === 0 ? null : `On a complete run, where no task assessment can be dispatched, a closing review covers edits to the backlog, .nightshift/reports and root Markdown other than host instruction files only; these paths changed outside them since the closing baseline: ${listedPaths(outside)}`;
}

function checkAction(state, request) {
  // First, ahead of the closing-target route and the bookkeeping exemption, so no action reaches a closed record by any path.
  requireCondition(!isClosed(state), 'run-closed', 'This record is closed and read-only; nothing further can change it');
  if (['handover', 'continuation', 'invalidate-continuation', 'claim-controller', 'add-spec-review', 'retrospective', 'report', 'report-delivered', 'triage', 'record-decision'].includes(request.action) || request.taskId === CLOSING_TARGET) requireDelivery(state, request.action);
  const taskActions = ['start-task', 'add-spec-review', 'check', 'dispatch', 'probe', 'review', 'validate', 'dialogue', 'dispose', 'repair', 'advance', 'block', 'unblock', 'spec-accepted'];
  if (taskActions.includes(request.action) && request.taskId === CLOSING_TARGET) return assertClosingAction(state, request);
  const task = taskActions.includes(request.action) ? taskById(state, request.taskId) : null;
  const bookkeeping = ['worker-finished', 'followup', 'resolve-followup', 'resume', 'hold', 'stop', 'block', 'retrospective', 'report', 'report-delivered', 'spec-accepted', 'triage', 'invalidate-continuation', 'record-decision'];
  requireCondition(state.status === 'running' || bookkeeping.includes(request.action), 'run-stopped', 'The run is stopped; explicit resumption is required before more work');
  if (!bookkeeping.includes(request.action)) {
    requireCondition(!exhaustedLimit(state, { dispatch: request.action === 'dispatch' }), 'resource-limit', exhaustedLimit(state, { dispatch: request.action === 'dispatch' }));
    if (!['continuation', 'handover', 'claim-controller', 'review', 'validate', 'dialogue'].includes(request.action)) throwFirst([() => continuationRefusal(state)]);
  }
  if (task && !['review', 'block', 'unblock', 'add-spec-review', 'spec-accepted'].includes(request.action)) throwFirst([() => blockedRefusal(task), () => dependencyRefusal(state, task)]);
  return task;
}

// Runs work for a request. A refusal of a gated operation whose code is a condition carries the conditions that hold its subject back,
// derived from the state the request found, so the refusal and a status read of that state name the same causes, whichever caller,
// the command's admission check or the transition, raises it.
function withRefusalConditions(state, request, work) {
  if (!CONDITION_ACTIONS.has(request.action)) return work();
  const found = Object.assign(structuredClone(state), { root: state.root });
  try {
    return work();
  } catch (error) {
    if (error instanceof RunError && CONDITION_CODES.has(error.code) && !Object.hasOwn(error, 'conditions')) {
      const subject = request.action === 'advance' ? request.taskId : RUN;
      const holds = subject === RUN ? 'the refused operation' : `completion of ${subject}`;
      const derive = () => {
        try {
          const derived = refusalConditions(withEvidenceComparisons(() => deriveConditions(found.root, found)), error, subject);
          // A gate can refuse a subject the derivation does not visit, such as a completed task whose upstream task reopened; the refusal
          // then carries the condition its own gate names.
          return derived.length > 0 || !error.gate ? derived : [withEvidenceComparisons(() => condition(error.gate, subject, holds))];
        } catch (failure) {
          // The refusal stands on its own message, and carries one condition from itself whose way names what stopped the derivation,
          // such as an unreadable receipt, so the controller still learns how to recover.
          return [condition(refusal(error.code, error.message, () => [outside(`Resolve what stopped the runtime from naming the ways forward, then read status again: ${failure.message}`)]), subject, holds)];
        }
      };
      // The conditions are derived from the state the request found when first read, which the command does after the refused write has
      // released its lock, so a process inspection never runs inside that write's transaction and the refusal reads workers as status does.
      let derived;
      Object.defineProperty(error, 'conditions', { enumerable: true, configurable: true, get: () => (derived ??= derive()), set: value => { derived = value; } });
    }
    throw error;
  }
}

function assertAction(state, request) {
  return withRefusalConditions(state, request, () => checkAction(state, request));
}

function transition(state, request) {
  return withRefusalConditions(state, request, () => {
    const result = applyTransition(state, request);
    if (state.status === 'complete' && request.taskId === CLOSING_TARGET) noteClosingCurrency(state);

    return result;
  });
}

// Whether the latest closing review still matches the project. One that cannot be compared does not.
function latestClosingCurrent(root, state) {
  return admitted(() => closingAssessmentCurrent(root, state, latestClosingReview(state.closing.docs, state))) === true;
}

// Notes on the closing record of a finished run whether its latest review was outdated when closing work was recorded, since that work is
// not settled before a review is current. An edit that follows settled closing work records nothing, so it leaves the run discharged.
function noteClosingCurrency(state) {
  const record = state.closing.docs;
  if (latestClosingReview(record, state) && !latestClosingCurrent(state.root, state)) record.reviewOutdated = true;
  else delete record.reviewOutdated;
}

function applyTransition(state, request) {
  const task = checkAction(state, request);
  const canonical = ['start-task', 'repair'].includes(request.action) || request.action === 'dispose' && request.disposition === 'implement';
  if (canonical || !isReviewContext(state) && ['claim-controller', 'resume'].includes(request.action)) {
    if (isReviewContext(state)) require('./review-context').assertRepairScope(state.root, state.controller, state);
    else require('./project-ownership').assertCanonicalWriteScope(state);
  }
  switch (request.action) {
    case 'add-spec-review': {
      requireCondition(task.kind === 'code' && usableSpec(task.agreement.spec), 'missing-spec', 'A governing spec is required for this internal assessment');
      if (specLink(task)) break;
      const governing = resolveGovernance(state.root, state.tasks).get(task.id).specTask;
      requireCondition(!governing, 'duplicate-task', governing ? `Queued spec task ${governing.id} already governs this task; complete it, assess it or obtain the applicability call on it instead` : '');
      const id = task.id + '-governing-spec';
      requireCondition(!state.tasks.some(candidate => candidate.id === id), 'duplicate-task', 'The governing-spec task identity is already in use');
      state.tasks.push({ id, title: 'Assess governing spec for ' + task.title, kind: 'spec', requires: [], status: 'pending', stage: 'implementation', agreement: { source: task.agreement.source, outcome: task.agreement.outcome, spec: task.agreement.spec }, checks: [], reviews: [], findings: [], blocker: null });
      // Beside the agreement, as spec-accepted records acceptance: every validation and assessment binds the agreement, so a link there
      // would stale them while work proceeds before readiness. specReviewed stays as it is; the link replaces that route while it exists.
      task.specReviewTaskId = id;
      resetClosing(state);
      break;
    }
    case 'start-task':
      requireCondition(state.status === 'running' && task.status !== 'complete' && !task.blocker, 'task-blocked', 'Task is not actionable');
      requireCondition(task.requires.every(id => taskById(state, id).status === 'complete'), 'dependency-blocked', 'An upstream task remains incomplete');
      task.status = 'active';
      resetClosing(state);
      break;
    case 'check':
      requireCondition(request.evidence && fresh(state.root, request.evidence.snapshot), 'stale-evidence', 'Verification inputs changed or are missing');
      task.checks.push({ ...request.evidence, ...(task.kind === 'closing' ? { progressBinding: structuredClone(task.progressBinding) } : {}) });
      break;
    case 'review': {
      const review = request.review;
      const worker = state.workers?.find(candidate => candidate.id === review?.requestId);
      const replaced = reviewedReplacedRecord(state, task, worker);
      // An applicability answer about a replaced closing record decides nothing on the current one, which takes only its findings.
      if (review?.relevance && !replaced) {
        const original = task.reviews.find(candidate => candidate.requestId === review.relevance.requestId && !candidate.relevance);
        requireCondition(original && require('./applicability').identity(original) === review.relevance.originalHash && lineageOf(original) === lineageOf(review), 'foreign-assessment', 'Relevance binds the unchanged original assessment and originating lineage');
        require('./relevance').validateRelevanceReport({ ...review, coverage: [], applicability: review.applicability }, { relevance: review.relevance });
      }
      requireCondition(review?.snapshot && Array.isArray(review.snapshot.files) && hash(JSON.stringify(review.snapshot.files)) === review.snapshot.digest, 'invalid-review', 'Review needs its original input snapshot');
      // A replaced closing record hands its unsettled findings to the next one without their review, so the findings show the import too.
      requireCondition(!review.requestId || !task.reviews.some(previous => previous.requestId === review.requestId) && !task.findings.some(finding => finding.raisedBy?.requestId === review.requestId), 'duplicate-review', 'This assessment is already imported; reconcile its existing findings');
      requireCondition(review.session && review.session !== state.controller.session && review.attributionVerified === true, 'unattributed-review', 'Independent reviewer attribution is required');
      requireCondition(Array.isArray(review.findings) && Array.isArray(review.dimensions), 'invalid-review', 'Review must contain findings and coverage');
      const closing = task.kind === 'closing';
      if (worker) worker.recorded = true;
      if (closing) review.progressBinding = structuredClone(task.progressBinding);
      if (closing && !replaced) {
        const outside = closingScopeFailure(task, review, state.status === 'complete', state);
        requireCondition(!outside, 'closing-scope', outside);
      }
      const revision = state.revision + 1;
      const previous = task.reviews.at(-1);
      const candidate = { ...review, revision };
      const kind = reviewKind(review, task);
      const superseded = supersededOnImport(state, task, candidate);
      // The closing record reviews edits made since the closing baseline, so recording it must never clear the closing evidence it follows. An
      // import is historical when its inputs no longer match, compared as its gate compares them.
      const historical = replaced || historicalImport(state, task, review);
      // After triage, a clean current import its gate accepts leaves a completed task complete with its exemption and the closing evidence.
      const keepsClosing = !closing && Boolean(state.closing?.triageEvidence) && task.status === 'complete' && !review.relevance && !historical && !superseded && review.findings.length === 0
        && acceptableAssessment(candidate, task) && coversDimensions(candidate, kind);
      if (!closing && !review.relevance && !historical && !superseded && !keepsClosing && (task.status !== 'complete' || previous?.snapshot?.digest !== review.snapshot.digest || !isDeepStrictEqual(previous?.commitments, review.commitments))) resetClosing(state);
      // An assessment of a replaced closing record hands its findings to the current one, as that record's own findings were carried, and
      // never counts there.
      if (!replaced) task.reviews.push({ ...review, revision });
      const unfinished = replaced && review.findings.length > 0 && replacedAssessmentUnfinished(state, task);
      const lineage = lineageOf(review) ?? null;
      for (const finding of review.findings) {
        text(finding.id, 'finding.id');
        text(finding.consequence, 'finding.consequence');
        text(finding.evidence, 'finding.evidence');
        const id = review.requestId ? `${review.requestId}:${finding.id}` : `${revision}:${finding.id}`;
        const relatedTo = task.findings.filter(existing => existing.localId === finding.id).map(existing => existing.id);
        task.findings.push({ ...reportedClaim(finding), ...recordedSurfaces(finding, review, kind === 'spec'), ...(closing ? { progressBinding: structuredClone(task.progressBinding) } : {}), id, localId: finding.id, relatedTo, reviewRevision: revision, reviewKind: kind, reviewer: review.session, raisedBy: { requestId: review.requestId ?? null, lineage }, validation: null, disposition: null, repaired: false, ...(unfinished ? { awaitsAssessment: true } : {}) });
      }
      if (!review.relevance) recordClosures(state, task, review, lineage, revision, historical);
      if (closing || keepsClosing || (review.relevance || historical || superseded) && review.findings.length === 0) break;
      if (historical || review.relevance || superseded) resetClosing(state);
      delete task.docsExemption;
      if (!['implementation', 'review'].includes(task.stage)) task.resumeStage = task.stage;
      task.stage = 'review';
      task.status = 'active';
      break;
    }
    case 'validate': {
      const finding = task.findings.find(candidate => candidate.id === request.findingId);
      requireCondition(finding, 'unknown-finding', 'Finding is not recorded');
      const validation = request.validation;
      requireCondition(validation?.session && ![state.controller.session, finding.reviewer].includes(validation.session) && validation.attributionVerified === true, 'skeptic-required', 'A fresh attributed skeptic must validate this finding');
      requireCondition(['confirmed', 'refuted', 'unverified'].includes(validation.verdict), 'invalid-verdict', 'Unknown skeptic verdict');
      text(validation.evidence, 'validation.evidence');
      const validationCurrency = receiptCurrency(state.root, { kind: 'skeptic', snapshot: validation.snapshot, contextSnapshot: validation.snapshot }, [scopeOf(finding)]);
      requireCondition(validationCurrency.current, 'stale-validation', currencyRefusal('Skeptic evidence inputs', validationCurrency));
      validateSurfaceAnswers(savedSurfaces(finding), validation);
      const commitmentBinding = validation.commitmentBinding === undefined ? commitmentBindingFor(commitmentsFor(state.tasks)) : validation.commitmentBinding;
      requireCondition(evidenceCommitmentsCurrent(state, task, { ...validation, commitmentBinding }), 'stale-validation', 'Skeptic evidence must match current accepted commitments');
      requireCondition(validation.verdict !== 'confirmed' || typeof validation.repairProposal === 'string' && validation.repairProposal.trim(), 'missing-repair-proposal', 'A confirmed verdict carries the approach a repair would take');
      // A new verdict replaces the proposal with it and returns the finding to disposition, clearing the repaired marker so that an
      // implement disposition awaits its edit. A pending closure and the revision of a recorded repair are kept, because that repair is
      // still in the change: the closure still waits on it, and `dispose` sets the marker again when it settles the finding without an edit.
      if (validation.dialogue) finding.dialogue = [...(finding.dialogue ?? []), { requestId: validation.requestId, session: validation.session, role: 'skeptic', commitmentBinding, message: validation.dialogue, verdict: validation.verdict, evidence: validation.evidence, revision: state.revision + 1 }];
      // A repair follows an implement disposition, which follows a verdict, so a revision on a finding that has no verdict yet is not a
      // repair's: the import of an earlier release copied it from a report. The first verdict drops it, as that release did.
      if (!finding.validation) delete finding.repairRevision;
      finding.validation = { ...validation, commitmentBinding };
      if (task.kind === 'closing') finding.validation.progressBinding = structuredClone(finding.progressBinding);
      finding.disposition = null;
      finding.repaired = false;
      break;
    }
    case 'dialogue': {
      const reply = request.reply;
      requireCondition(reply, 'stale-dialogue', 'Dialogue evidence must match current inputs');
      const dialogueCurrency = receiptCurrency(state.root, reply, (reply.positions ?? []).map(position => scopeOf(task.findings.find(candidate => candidate.id === position.id))));
      requireCondition(dialogueCurrency.current, 'stale-dialogue', currencyRefusal('Dialogue evidence inputs', dialogueCurrency));
      const commitmentBinding = reply.commitmentBinding === undefined ? commitmentBindingFor(commitmentsFor(state.tasks)) : reply.commitmentBinding;
      requireCondition(evidenceCommitmentsCurrent(state, task, { ...reply, commitmentBinding }), 'stale-dialogue', 'Dialogue evidence must match current accepted commitments');
      requireCondition(Array.isArray(reply.positions) && reply.positions.length > 0, 'invalid-dialogue-reply', 'A dialogue reply answers the findings it names');
      for (const position of reply.positions) {
        const finding = task.findings.find(candidate => candidate.id === position.id);
        requireCondition(finding && finding.raisedBy?.lineage === reply.lineage, 'foreign-finding', 'A reviewer answers only findings its lineage raised');
        finding.dialogue = [...(finding.dialogue ?? []), { requestId: reply.requestId, session: reply.session, role: 'reviewer', commitmentBinding, message: reply.message, position: position.position, evidence: position.evidence, revision: state.revision + 1 }];
      }
      break;
    }
    case 'dispose': {
      const finding = task.findings.find(candidate => candidate.id === request.findingId);
      requireCondition(finding?.validation && finding.validation.verdict !== 'unverified', 'unvalidated-finding', 'Missing evidence is unresolved');
      const dispositionCurrency = dispositionCurrencyOf(state.root, finding);
      requireCondition(dispositionCurrency.current, 'stale-validation', currencyRefusal('Skeptic evidence inputs', dispositionCurrency));
      requireCondition(evidenceCommitmentsCurrent(state, task, finding.validation), 'stale-validation', 'Skeptic inputs or accepted commitments changed before disposition');
      requireCondition(['implement', 'defer', 'skip', 'refuted'].includes(request.disposition), 'invalid-disposition', 'Unknown finding disposition');
      text(request.reason, 'disposition.reason');
      requireCondition(request.disposition !== 'refuted' || finding.validation.verdict === 'refuted', 'invalid-disposition', 'Refutation needs concrete skeptic evidence');
      requireCondition(request.disposition !== 'defer' || typeof request.route === 'string' && request.route.trim(), 'missing-route', 'Deferred findings need a durable route');
      if (finding.validation.verdict === 'confirmed') {
        const obligation = request.obligation;
        requireCondition(['required', 'optional', 'out-of-scope'].includes(obligation?.classification), 'missing-authority-assessment', 'The controller must assess the finding against accepted commitments and repair authority');
        text(obligation.basis, 'obligation.basis');
        requireCondition(obligation.classification !== 'required' || request.disposition === 'implement', 'required-obligation', 'An agreed required obligation cannot be waived');
        requireCondition(obligation.classification !== 'out-of-scope' || request.disposition !== 'implement', 'unauthorized-repair', 'An out-of-scope finding does not authorize a repair');
        if (obligation.classification === 'out-of-scope' && state.workers.some(worker => worker.id === finding.raisedBy?.requestId && worker.reviewModelDigest)) {
          requireCondition(request.disposition === 'skip', 'advisory-finding', 'An out-of-scope review observation is advisory and has no repair or follow-up route');
        }
      }
      // A finding settled without an edit keeps the repair it already has. The marker that a new verdict cleared returns with the kept
      // revision, so the gate of the finding's kind still needs an assessment that could have seen that repair, and an earlier release,
      // which counts a repair only while the marker stands, reads the saved finding the same way. An implement disposition that replaces
      // another disposition awaits its edit.
      if (request.disposition !== 'implement') finding.repaired = finding.repaired === true || finding.repairRevision !== undefined;
      else if (finding.disposition && finding.disposition !== 'implement') finding.repaired = false;
      Object.assign(finding, { obligation: request.obligation ?? null, disposition: request.disposition, reason: request.reason, route: request.route ?? null, dispositionRevision: state.revision + 1 });
      break;
    }
    case 'repair': {
      requireCondition(Array.isArray(request.findingIds) && request.findingIds.length > 0, 'invalid-repair', 'Repair must name its findings');
      if (state.minorClosureAtFreshGate) {
        const undisposed = task.findings.filter(finding => !finding.disposition).map(finding => finding.id);
        requireCondition(undisposed.length === 0, 'undisposed-findings', `Dispose every finding on ${task.id} before repairing any of them; without a disposition: ${undisposed.join(', ')}`);
      }
      // A finding that this pass already repairs waits too, so that a repeated request never moves its repair past a running reviewer.
      const named = task.findings.filter(finding => request.findingIds.includes(finding.id));
      const open = new Set([...new Set(named.map(finding => findingKind(finding, task)))].filter(kind => passOpen(state, task, kind)));
      const early = named.filter(finding => open.has(findingKind(finding, task))).map(finding => finding.id);
      requireCondition(early.length === 0, 'review-pass-open', `Wait until no reviewer of the pass on ${task.id} runs, every repair check and every report that holds a finding is recorded, and the latest fresh assessment is complete; then validate, dispose and repair every open finding as one batch; waiting for the open pass: ${early.join(', ')}`);
      for (const id of request.findingIds) {
        const finding = task.findings.find(candidate => candidate.id === id);
        requireCondition(finding?.disposition === 'implement', 'unauthorized-repair', 'Repair requires a validated implement disposition');
        requireCondition(evidenceCommitmentsCurrent(state, task, finding.validation), 'stale-validation', 'A material commitment change requires current validation and repair authority');
        requireCondition(typeof finding.validation?.repairProposal === 'string' && finding.validation.repairProposal.trim(), 'repair-proposal-required', 'A repair needs the skeptic\'s recorded repair proposal; obtain one through a dialogue turn with the skeptic before editing');
      }
      // The previous reviewer, or its replacement, answers for the repairs of its findings beside the fresh reviewer of the next pass; every
      // other repair settles at its kind's fresh gate, which refuses while a finding of that kind was repaired after the latest assessment.
      // Every obligation is read before any repair of this batch is recorded, so the batch's order decides nothing.
      const owing = new Set(request.findingIds.filter(id => owesResumedClosure(state, task, task.findings.find(candidate => candidate.id === id))));
      for (const id of request.findingIds) {
        const finding = task.findings.find(candidate => candidate.id === id);
        Object.assign(finding, { repaired: true, repairRevision: state.revision + 1 });
        if (owing.has(id)) finding.pendingClosure = { lineage: finding.raisedBy?.lineage ?? null, requestId: finding.raisedBy?.requestId ?? null, revision: state.revision + 1, ...(task.kind === 'closing' ? { progressBinding: structuredClone(finding.progressBinding) } : {}) };
      }
      task.lastRepair = { revision: state.revision + 1, kinds: [...new Set(request.findingIds.map(id => findingKind(task.findings.find(candidate => candidate.id === id), task)))] };
      // Closing repairs are tracking edits after triage; they need a further closing review, not reopened tasks or new closing evidence.
      if (task.kind === 'closing') break;
      task.stage = 'review';
      task.status = 'active';
      resetClosing(state);
      delete task.docsExemption;
      if (task.resumeStage) task.resumeStage = task.kind === 'lore' ? 'retrospective' : 'documentation';
      break;
    }
    case 'advance': {
      if (isReviewContext(state) && request.docsExemption !== undefined) {
        requireCondition(task.kind === 'docs' && !task.reviews.some(review => reviewKind(review, task) === 'docs'), 'invalid-exemption', 'Only a standalone docs revision without a docs assessment can record a mechanical exemption');
      }
      if (isReviewContext(state) && task.stage !== 'implementation') {
        if (request.docsExemption !== undefined) task.docsExemption = { reason: text(request.docsExemption, 'docsExemption'), snapshot: inventorySnapshot(state.root), revision: state.revision + 1 };
        throwFirst(standaloneChecks(state, task));
        text(request.evidence, 'revision.evidence');
        task.revisionEvidence = request.evidence;
        task.stage = 'complete';
        task.status = 'complete';
        break;
      }
      const { stages, current, nextStage, refreshingCompleted } = advanceTarget(state, task);
      requireCondition(current >= 0 && current < stages.length - 1, 'invalid-stage', 'Task cannot advance');
      const { before, after } = advanceChecks(state, task);
      throwFirst(before);
      if (['documentation', 'retrospective'].includes(task.stage)) {
        text(request.evidence, `${task.stage}.evidence`);
        if (request.docsExemption !== undefined) {
          requireCondition(state.docsGate && sharesCumulativeAssessment(task), 'invalid-exemption', 'Only a code or docs task of a run with the docs gate can record a mechanical exemption');
          task.docsExemption = { reason: text(request.docsExemption, 'docsExemption'), snapshot: inventorySnapshot(state.root), revision: state.revision + 1 };
        }
      }
      throwFirst(after);
      task[task.stage + 'Evidence'] = request.evidence ?? null;
      task.stage = nextStage;
      delete task.resumeStage;
      if (task.stage === 'complete') {
        task.status = 'complete';
        // The first triage judges changes from here, so tracking edits made before it are not absorbed into its baseline.
        if (state.docsGate) state.completionInventory = triageBaseline(state.root, state);
        if (!refreshingCompleted) resetClosing(state);
        if (!refreshingCompleted && task.kind === 'lore' && closingReady(state)) recordRetrospective(state, request.evidence);
      }
      break;
    }
    case 'block':
      text(request.blocker?.reason, 'blocker.reason');
      text(request.blocker?.recoveryAttempted, 'blocker.recoveryAttempted');
      requireCondition(['user-decision', 'capability', 'resource', 'dependency'].includes(request.blocker.kind), 'invalid-blocker', 'Unknown blocking condition');
      task.blocker = request.blocker;
      if (task.status === 'complete') {
        task.status = 'active';
        task.stage = task.kind === 'lore' ? 'retrospective' : task.kind === 'docs' ? 'documentation' : 'review';
        delete task.docsExemption;
      }
      break;
    case 'unblock': {
      text(request.evidence, 'unblock.evidence');
      requireCondition(task.blocker, 'not-blocked', 'Task has no recorded blocker to resolve');
      const updatedOverride = request.updatedReviewModelOverride;
      if (updatedOverride !== undefined) {
        requireCondition(task.blocker.kind === 'user-decision', 'invalid-request', 'A review model override can change only when resolving a user-decision blocker');
        if (updatedOverride !== null) text(updatedOverride, 'updatedReviewModelOverride');
      }
      task.resolutions = [...(task.resolutions ?? []), { blocker: task.blocker, evidence: request.evidence }];
      if (task.blocker.kind === 'user-decision') {
        resetClosing(state);
        task.agreement.decisions = [...(task.agreement.decisions ?? []), request.evidence];
        if (request.updatedOutcome !== undefined) task.agreement.outcome = text(request.updatedOutcome, 'updatedOutcome');
        if (updatedOverride === null) delete task.agreement.reviewModelOverride;
        else if (updatedOverride !== undefined) task.agreement.reviewModelOverride = updatedOverride;
        task.requirementsRevision = state.revision + 1;
        delete task.docsExemption;
        // A code task's amendment reopens the spec task that governs it, linked or queued, and never a structural link's target; a task
        // of another kind keeps the earlier effect on the task its agreement links.
        const spec = task.kind === 'code' ? resolveGovernance(state.root, state.tasks).get(task.id)?.specTask : state.tasks.find(candidate => candidate.id === task.agreement.specReviewTaskId);
        if (spec) {
          spec.agreement.decisions = [...(spec.agreement.decisions ?? []), request.evidence];
          spec.requirementsRevision = state.revision + 1;
          spec.status = 'pending';
          spec.stage = 'implementation';
        }
        if (task.agreement.spec && (task.kind === 'code' || !spec)) task.agreement.specReviewed = false;
      }
      task.blocker = null;
      break;
    }
    case 'retrospective':
      throwFirst(closingStepChecks(state, 'retrospective'));
      recordRetrospective(state, request.evidence);
      break;
    case 'report':
      requireCondition(state.handover, 'report-not-due', 'A morning report is due only after a recorded handover');
      throwFirst(closingStepChecks(state, 'report'));
      state.closing.reportEvidence = reportEvidenceFor(state.root, request.path);
      state.closing.progressBindings ??= { retrospective: null, report: null, delivery: null, triage: null };
      state.closing.progressBindings.report = structuredClone(state.closing.progressBindings.retrospective);
      // A replaced report has not been delivered.
      state.closing.reportDelivery = null;
      state.closing.progressBindings.delivery = null;
      break;
    case 'report-delivered': {
      throwFirst(closingStepChecks(state, 'report-delivered'));
      const evidence = state.closing.reportEvidence;
      text(request.authority, 'report-delivered.authority');
      requireCondition(reportIsCurrent(state.root, evidence), 'report-stale', 'The saved morning report is missing or changed; rewrite it and record the report again');
      if (!validReportDelivery(state, evidence.sha256)) {
        const owner = request.actor === undefined || state.controller.session === request.actor.session && state.controller.host === request.actor.host;
        state.closing.reportDelivery = { authority: request.authority, revision: state.revision + 1, sha256: evidence.sha256, ...(owner ? {} : { recordedBy: { host: request.actor.host, session: request.actor.session } }) };
        state.closing.progressBindings ??= { retrospective: null, report: null, delivery: null, triage: null };
        state.closing.progressBindings.delivery = structuredClone(state.closing.progressBindings.report);
      }
      break;
    }
    case 'spec-accepted': {
      requireCondition(state.status !== 'complete', 'run-complete', 'A spec acceptance belongs to unfinished work, and this run is complete');
      requireCondition(typeof task.agreement.spec === 'string' && task.agreement.spec.trim(), 'missing-spec', 'This task names no governing spec to accept');
      text(request.authority, 'spec-accepted.authority');
      const evidence = snapshot(state.root, [task.agreement.spec]);
      requireCondition(evidence.files[0].sha256 !== null, 'missing-spec', 'The governing spec file is missing');
      // Beside the agreement, never inside it: assessments bind the agreement, so acceptance there would stale every one of them.
      if (!specAcceptanceCurrent(state.root, task)) task.specAcceptance = { authority: request.authority, revision: state.revision + 1, snapshot: evidence };
      break;
    }
    case 'triage':
      throwFirst(closingStepChecks(state, 'triage'));
      text(request.evidence, 'triage.evidence');
      state.closing.triageEvidence = request.evidence;
      state.closing.progressBindings ??= { retrospective: null, report: null, delivery: null, triage: null };
      state.closing.progressBindings.triage = structuredClone(state.closing.progressBindings.retrospective);
      // Re-recorded triage starts a new closing record, so a closing review always follows the triage whose tracking edits it covers;
      // closing findings not yet settled or still pending closure move into it and must still be resolved there.
      if (state.docsGate) {
        const carried = carriedFindings(state);
        state.closing.docs = closingRecord(nextTriageBaseline(state.root, state), state.closing.progressBindings.triage);
        state.closing.docs.findings.push(...carried);
        delete state.closing.carriedBaseline;
        delete state.closing.carriedFindings;
      }
      break;
    case 'followup':
      text(request.item?.id, 'followup.id');
      text(request.item?.context, 'followup.context');
      text(request.item?.recommendation, 'followup.recommendation');
      requireCondition(!state.followups.some(item => item.id === request.item.id), 'duplicate-followup', 'Follow-up already exists');
      state.followups.push({ ...request.item, status: 'pending' });
      break;
    case 'resolve-followup': {
      const item = state.followups.find(candidate => candidate.id === request.followupId);
      requireCondition(item?.status === 'pending', 'unknown-followup', 'No pending follow-up with that identity');
      text(request.decision, 'followup.decision');
      text(request.authority, 'followup.authority');
      Object.assign(item, { status: 'resolved', decision: request.decision, authority: request.authority, route: request.route ?? null });
      break;
    }
    case 'resume':
      requireCondition(state.status === 'stopped', 'invalid-resume', 'Only a stopped run needs explicit resumption');
      text(request.authority, 'resume.authority');
      requireCondition(state.workers.every(worker => !workerIsActive(worker)), 'active-workers', 'Reconcile surviving workers before resuming');
      state.status = 'running';
      state.resumedBy = request.authority;
      delete state.stop;
      delete state.hold;
      if (!isReviewContext(state)) transition(state, { action: 'invalidate-continuation', reason: 'Resumption requires a current observation of the host continuation mechanism' });
      break;
    case 'claim-controller':
      requireCondition(request.claim && isDeepStrictEqual(request.claim.controller, state.controller), 'invalid-controller-claim', 'A claim must be observed for the current controller');
      state.controllerClaim = request.claim;
      break;
    case 'invalidate-continuation': {
      invalidateContinuation(state, request.reason);
      break;
    }
    case 'continuation':
      requireCondition(state.controller.host === 'codex', 'invalid-request', 'A Claude Code controller records no continuation outcome; the Stop hook\'s events show whether it protects the run');
      state.continuation = continuationForRequest(state, request.mechanism);
      break;
    case 'handover':
      text(request.authority, 'handover.authority');
      if (request.mechanism !== undefined && state.controller.host === 'codex') {
        // The mechanism travels with the handover so an earlier verified flag is never reused as proof, and one write leaves no partial transition.
        state.continuation = continuationForRequest(state, request.mechanism);
      }
      state.handover ??= { authority: request.authority, revision: state.revision + 1 };
      break;
    case 'worker': {
      const worker = request.worker;
      text(worker?.id, 'worker.id');
      text(worker.session, 'worker.session');
      text(worker.assignment, 'worker.assignment');
      requireCondition(worker.host === undefined || ['claude', 'codex'].includes(worker.host), 'unsupported-host', 'Worker host must be a supported native host');
      requireCondition(['implementer', 'reviewer', 'skeptic', 'supervisor', 'peer'].includes(worker.role), 'invalid-worker', 'Unknown worker role');
      requireCondition(!state.workers.some(existing => existing.id === worker.id), 'duplicate-worker', 'Worker identity already exists');
      requireCondition(Array.isArray(worker.writes), 'invalid-worker', 'Worker must declare write ownership, including an empty list for reviewers');
      const { overlaps, assertWorkerWriteScope, requireOwnershipPath } = require('./project-ownership');
      worker.writes.forEach(target => requireOwnershipPath(state.root, target));
      requireCondition(!['reviewer', 'skeptic', 'peer', 'supervisor'].includes(worker.role) || worker.writes.length === 0, 'reviewer-write', 'Only assigned implementers can own project writes');
      if (isReviewContext(state) && worker.writes.length > 0) require('./review-context').assertRepairScope(state.root, state.controller, state, worker.writes);
      assertWorkerWriteScope(state, worker);
      // A worker declaring no writes stays registrable while another worker's reservation awaits reconciliation.
      for (const other of worker.writes.length > 0 ? state.workers.filter(workerIsActive) : []) {
        other.writes.forEach(owned => requireOwnershipPath(state.root, owned, 'writer-state-unavailable'));
        requireCondition(!worker.writes.some(target => other.writes.some(owned => overlaps(target, owned))), 'writer-conflict', 'Another worker owns the requested paths');
      }
      if (worker.role === 'peer') {
        const lead = state.workers.find(existing => existing.id === worker.lead);
        requireCondition(lead?.role === 'reviewer' && lead.model === worker.model && lead.effort === worker.effort, 'peer-mismatch', 'Review peers must clone their lead model and effort');
      }
      if (['reviewer', 'skeptic', 'peer'].includes(worker.role)) requireCondition(!forbiddenReviewSessions(state).has(worker.session), 'nonindependent-worker', 'A current or former controller cannot be assigned independent review of this run');
      state.workers.push({ ...worker, host: worker.host ?? state.controller.host, status: 'running' });
      break;
    }
    case 'worker-finished': {
      const worker = state.workers.find(existing => existing.id === request.workerId);
      requireCondition(worker && workerIsActive(worker), 'unknown-worker', 'No active worker with this identity');
      requireCondition(['complete', 'failed', 'stopped'].includes(request.status), 'invalid-worker', 'Unknown worker result status');
      text(request.evidence, 'worker.evidence');
      worker.status = request.status;
      worker.evidence = request.evidence;
      break;
    }
    case 'record-decision': {
      // Refusals in order: the request's shape, a completed delivery, nothing unsettled, a hold the user's decision cannot settle,
      // then inputs that changed since the user was briefed. Closed records and review contexts were refused before this.
      const condition = request.condition;
      requireCondition(condition && typeof condition === 'object' && condition.kind === DECISION_KIND, 'invalid-request', `record-decision.condition.kind must be ${DECISION_KIND}, the one condition a recorded decision settles`);
      requireCondition(typeof condition.identity === 'string' && condition.identity.trim().length > 0, 'invalid-request', 'record-decision.condition.identity must be the condition identity status reported for the hold');
      text(request.authority, 'record-decision.authority');
      text(request.reason, 'record-decision.reason');
      requireCondition(state.status !== 'complete', 'no-condition', 'A completed delivery has no settleable condition: the closing hold gates nothing there');
      const hold = outsideDocumentationHold(state.root, state);
      requireCondition(hold !== null, 'no-condition', 'No path of the closing hold is unsettled, so there is no condition to decide');
      // The route and its way forward are computed once; every not-settleable refusal below names that way forward.
      const route = holdRoute(state.root, state, hold);
      const next = route.kind === 'decision' ? null : outsideDocumentationNext(state.root, state, hold, route);
      requireCondition(route.kind !== 'uncomputable', 'not-settleable', `The changes since the closing baseline cannot be established, and a recorded decision does not settle that: ${next}`);
      requireCondition(route.kind !== 'assessment', 'not-settleable', `A task assessment can settle the closing hold, so it needs that evidence rather than a decision: ${next}`);
      requireCondition(route.kind !== 'unreadable', 'not-settleable', `The hold's paths cannot be read as regular files, so no decision can bind them: ${route.kind === 'unreadable' ? listedPaths(hold.changedPaths) : ''}. ${next}`);
      const inputs = snapshot(state.root, hold.changedPaths);
      requireCondition(inputs.digest === condition.identity, 'condition-changed', `The closing hold changed since status reported it; brief the user on its current paths and identity before recording a decision: ${listedPaths(hold.changedPaths)}`);
      // A stored value that is not a list is never replaced: the write only appends to an absent field or a list.
      requireCondition(decisionList(state).readable, 'decisions-unreadable', 'The run\'s recorded userDecisions is not a list, so no decision can be added without discarding what it holds; reconcile the record before recording a decision');
      state.userDecisions = [...decisionList(state).decisions, { id: randomUUID(), condition: { kind: DECISION_KIND, identity: condition.identity }, inputs, authority: request.authority, reason: request.reason, revision: state.revision + 1 }];
      break;
    }
    case 'hold':
      text(request.authority, 'hold.authority');
      text(request.reason, 'hold.reason');
      state.status = 'stopped';
      state.hold = { authority: request.authority, reason: request.reason, revision: state.revision + 1 };
      break;
    case 'stop':
      text(request.reason, 'stop.reason');
      requireCondition(['user-stop', 'resource-limit'].includes(request.kind), 'invalid-stop', 'A stop requires an explicit stop or exhausted resource limit');
      state.status = 'stopped';
      state.stop = { kind: request.kind, reason: request.reason };
      break;
    case 'complete': {
      throwFirst(completeChecks(state));
      state.status = 'complete';
      break;
    }
    default:
      requireCondition(false, 'invalid-request', unknownActionMessage(request.action));
  }
}

module.exports = { addedSpecs, probeEvidenceFor, laterAssessmentStarted, savedAnswer, causeText, docsCause, reviewGateCause, staleCause, CLOSING_COVERAGE, DIMENSIONS, acceptableAssessment, closingCoverageText, assertAction, closingStage, commitmentBindingFor, commitmentsFor, completeAssessment, dispatchCoverage, coversDimensions, dischargeCauses, dispositionCurrencyOf, examinesOtherInputs, findingKind, historicalDischarge, historicalImport, isDocumentationPath, latestChecks, latestClosingReview, leadEntry, obligationBrief, reportNotice, reportStatus, requiresReview, reviewGate, assessedRevision, admitReviewReceipt, admitValidationReceipt, assessmentRoute, continuedImport, importAdmitted, prepareImport, closingWorkerBelongs, deriveConditions, freshAssessmentTask, repairUnseen, repairedAfter, reviewGateFailure, reviewKind, reviewProgress, sameClosingRecord, settled, sharesCumulativeAssessment, targetById, taskById, transition, repairsCovered, repeatedFreshReviewer, unresolvedFindings };
