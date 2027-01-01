# Name every condition in status with its cause and way forward

Where this spec conflicts with [the store v4 cut](store-v4-cut.md), this spec gives way. Commitment 16 of the cut lets a run keep the release that created it only while the run is unfinished, so a new run, `close`, `close-manifest`, every operation on a finished run, and the closing work and report confirmation of a run marked complete use the installed release, and a run no longer keeps its exact release for life. The cut kept `next[].review.next`, `resumeTargets` and `freshTargets` in status with their shapes, so the removal that the Boundaries below leave to the store cut of step 5 did not happen in that cut. The rest of this spec stays as history.

## Outcome and authority

Status names every condition that holds a delivery or a review context back. Each condition carries its cause and the ways forward, and each way forward names the operation or other step that addresses the condition, with the request fields that the state already determines. Today the controller rebuilds that procedure from several status fields, the operating brief and the `rules` string. This spec makes status the place where a controller reads what is due, and it retires the `rules` string. The operating brief and the skills keep their own statements of the procedure until step 6 of the worklist rewrites them.

This is part (2) of step 3 of [the assessment worklist](../reports/assessment-worklist-20261018.md). The note of 2026-11-10 there says that step 3 ends when part (2) ships. Part (2) is also the status part of Add 8 and Add 14. Add 14 asks status to name "the operation and fields due, derived from what it already carries, after which a skill says to do what status says". [VISION.md](../../VISION.md#record-decisions-without-locking-them) asks that everything else the workflow tracks be "shown to the controller and the user as a condition with its cause and the way forward".

Today the way forward is spread over several places:

- `next[].review` holds the review-stage class with its resume and fresh targets.
- `assessmentApplicability[].next`, `specReadiness[].next` and `handoverOutcome.next` each hold a sentence.
- `closing` holds the closing stage.
- `blockers`, `workers` and `followups` hold raw state.
- The `rules` string repeats part of the operating brief on every call.

The refusals at `advance`, `complete`, `retrospective`, `report`, `report-delivered` and `triage` build their own messages, and some of them point away from their cause. The worklist placed four entries on this part, and this spec covers them:

- [Name the fresh assessment first when a repair already requires it](../QUICK_WINS_HISTORY.md#name-the-fresh-assessment-first-when-a-repair-already-requires-it).
- [Name a stale docs review as a fresh target after a docs repair elsewhere or say why not](../QUICK_WINS_HISTORY.md#name-a-stale-docs-review-as-a-fresh-target-after-a-docs-repair-elsewhere-or-say-why-not).
- The refusal texts of [Name the actual cause in refusals that follow controller slips](../QUICK_WINS_HISTORY.md#name-the-actual-cause-in-refusals-that-follow-controller-slips).
- The refusal half of [A resumed reviewer's still-open finding is imported as a new finding](../BUGS.md#a-resumed-reviewers-still-open-finding-is-imported-as-a-new-finding).

## Commitments

1. **One list of conditions.** The status of every delivery and review context that is not closed, a complete delivery included, carries `conditions`, a list at the top level of status beside an unchanged `next`. On a complete delivery the list holds its outstanding closing work and whatever holds the next handover back, judged as `handoverOutcome` judges it. The conditions that hold the next handover appear where `handoverOutcome` appears today: on the status read, marked as commitment 6 says on a hook brief, and not on the briefs that mutations return. Each entry has these fields:
   - `code`: the refusal code that the gate would raise for the condition, or a code of its own where no operation refuses.
   - `subject`: a task id, `#closing`, a finding id, a worker id or the run.
   - `holds`: the work that the condition holds back, stated at the narrowest scope that is true. Examples are the subject's completion, run completion, the next handover, all dependent work on the subject or the run, as a missing continuation observation or an unmet dependency holds, and nothing for a condition that only informs.
   - `cause`: one sentence naming the actual cause, such as the task, worker or findings involved.
   - `ways`: the ways forward, the recommended one first.

   The list is ordered so that a condition whose way forward must come before another's is listed before it, such as a disposition before a repair. The first way forward of the first condition is the one that commitment 7 tells a controller to take. Conditions on independent subjects carry no priority by their order.

   A way forward names an `operation` that the runtime accepts, with the `fields` that the state already determines, such as `taskId`, the review kind, the request to continue and the finding ids. The fields that need the controller's judgment, such as requirements, candidates and repair text, are left to the controller. Where a shipped spec already governs a step outside the runtime's action set, such as the administrative close of the migration entry, reverting changed paths or recovering the store, the way forward names that step instead and is marked as lying outside the runtime's operations. A condition that a recorded decision can settle names `record-decision` or, for a `user-decision` blocker, `unblock` among its ways.

2. **Derived, never stored.** Conditions are computed at each read from the predicates that the gates already use: review progress, the gate failures, spec readiness, the closing stage, the report status and the handover outcome. Nothing new is persisted. A condition derives from the current state of each gate on each task, not from the latest repair batch. So a docs repair on one task that makes another task's docs review stale names a fresh docs assessment on that other task, or says why no assessment is due. Which of the two applies is established from the code before the readback, as that quick win asks.

3. **Order of ways.** When a recorded repair of a review kind postdates that kind's latest assessment, the gate can pass only on a fresh assessment. The way forward then names the fresh assessment and offers no applicability call. An applicability call stays first only where it can settle the gate. Where a pending closure must come first, its condition comes first, by the ordering in commitment 1.

4. **Refusals carry the same conditions.** [The refusal-code audit](../reports/refusal-code-audit-20261103.md) classes each refusal code. Its obligation class covers refusals that hold work for owed review, verification or reporting, and its bookkeeping class covers refusals that enforce the order and recording of lifecycle steps. Both are distinct from the provenance, ownership and safety refusals that the boundaries below leave unchanged, and the audit decides which codes belong to which class. Each refusal at `advance`, `complete`, `retrospective`, `report`, `report-delivered` and `triage` with an obligation or bookkeeping code carries the conditions that hold its subject back, from the same derivation as status. A refusal and a status read of the same state therefore cannot name different causes. In particular:
   - `closing-before-work` names the task or worker that holds the retrospective back.
   - `docs-review-required` names each undisposed finding behind it.

   The sentences in `assessmentApplicability[].next`, `specReadiness[].next` and `handoverOutcome.next`, and the routing in `next[].review.next`, `resumeTargets` and `freshTargets`, are produced by the same derivation, so they are views of a condition, not separate copies. They keep their current shape.

5. **The `rules` string retires.** Status no longer carries `rules` on a delivery, a review context or a closed record. The parts of the string that are procedure become conditions, such as disposing before repair, validating with a fresh skeptic, the documentation review, the retrospective, triage and the closing docs review. The repair rule rides as `guidance` on each condition whose way forward is `repair`, so it still reaches the controller at the moment it applies. The remaining sentences of the strings for a delivery, a review context and a closed record, such as those on writer ownership, missing evidence, publication authority and reconciling after compaction, already have a statement in the operating brief, the revise skills or the runtime reference, and they stay there. The hook's continuation text also keeps two sentences, one on writer ownership and one on publication authority. Status itself carries neither.

6. **Hook briefs.** A hook's brief verifies no freshness. It carries the conditions that need no freshness read and marks the rest `'reconcile at acceptance'`. `assessmentApplicability` keeps its own marker, `'unevaluated'`.

7. **Instructions point at status.** The operating brief and the skills that name status fields gain one short instruction, placed where status is first read: act on `conditions`, take the first way forward unless judgment says otherwise, and say why when departing from it. The rewrite of the brief and skills as checklists stays in step 6. Every statement of the routing and refusal causes that this spec changes, the runtime reference's included, changes with the release, and the runtime reference documents `conditions` and `guidance` in place of the status `rules` string. As the worklist's rule of 2026-11-10 requires, the release notes state the change in instruction words.

## Boundaries

- No gate changes which states it admits. This spec changes what status and the refusals say, not what passes. A change that would alter a verdict of a settled record is out of scope. The modules that `tools/verdict-rule-pin.js` lists, among them `lifecycle.js`, `closing-hold.js` and `spec-readiness.js`, still get the rule-identity decision and a re-pin.
- `next`, `blockers`, `workers` and `followups` keep their shape, because the Stop hook's idleness test reads them and the store cut of step 5 rewrites that hook.
- Request validation and the guards before dispatch stay as they are, with one exception that changes only a message: when a skeptic's findings assignment holds finding ids instead of the saved finding records, the refusal says that the assignment needs the saved finding records. [Refuse a malformed findings assignment before any model attempt](../QUICK_WINS_HISTORY.md#refuse-a-malformed-findings-assignment-before-any-model-attempt) owns the refusal of a resume when no finding is pending closure and the other dispatch checks that quick win lists. The import half of the still-open-finding bug also stays with that bug.
- Provenance, ownership and safety refusals keep their messages. Only standing state, such as an active worker, appears as a condition.
- The reference file that status names as due waits for step 6. A run keeps its exact release for life, so runs bound to earlier releases keep their release's status.
- No new stored state and no store migration.
- `next[].review.next`, `resumeTargets` and `freshTargets` overlap the new list. Removing them is left to the store cut of step 5, which rewrites status.

## Acceptance evidence

Deterministic tests:

- For each obligation or bookkeeping code raised at `advance`, `complete`, `retrospective`, `report`, `report-delivered` and `triage`, a fixture that reaches it through state that a writer of the runtime produces shows two things. The refusal carries the same `code`, `cause` and first way forward as status for that subject. Status lists the condition before the operation is attempted.
- Every way forward that names a runtime operation names one in the runtime's action set, and its fields, completed with fields that the controller would supply, pass that operation's request validation. Every other way forward carries the marker for a step outside the runtime's operations.
- On a record that is not closed, the brief that a mutation returns carries `conditions` from the same derivation as the status read. On a complete delivery that the next handover still waits on, that brief leaves out the conditions that hold the next handover.
- A complete delivery that a writer of the runtime leaves held lists, on its status read, a condition that holds the next handover, with the same cause and ways as `handoverOutcome`.
- Tests for the covered entries, each failing first:
  - A repaired kind with a stale assessment names the fresh assessment and no applicability call.
  - A task that holds a pending closure and a repaired kind due a fresh assessment lists the resume or replacement before the fresh assessment. Since 4.0.2 both start at the same time, as [the spec for the fresh reviewer beside the resumed one](fresh-beside-resumed.md) says.
  - A docs repair on one task that makes another task's docs review stale is named on the other task.
  - The `docs-review-required` refusal names an undisposed finding that a resumed lead's copy left.
  - The `closing-before-work` refusal names the task left in documentation.
  - A skeptic's findings assignment that holds finding ids is refused with a message saying that the assignment needs the saved finding records.
- The hook's continuation context carries the sentences on writer ownership and publication authority once status no longer carries `rules`. The operating brief and each skill that names status fields carry the instruction to act on `conditions` where status is first read.
- `rules` is absent from every brief, and `guidance` appears on a condition whose way forward is `repair`.
- A hook brief marks the conditions that need a freshness read with the marker that commitment 6 names.
- The existing suites pass with only message assertions changed. A gate test that changes its verdict fails this spec.

Whether controllers act on `conditions` is behavior that the model owns. The release ships with the deterministic evidence above and marks that behavior provisional on Claude Code and on Codex.
