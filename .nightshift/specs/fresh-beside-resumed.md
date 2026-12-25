# Start the fresh reviewer beside the resumed one

## Outcome

A repair cycle takes less time, because the fresh reviewer that must follow a repair no longer waits for the resumed reviewer to finish. [The feature record](../features/fresh-beside-resumed.md) holds the history of the decisions.

In this spec, a pass is the set of reviewers that assess the same state of the work for one review kind, such as code or docs, on one task or closing record. The previous reviewer is the fresh reviewer of the pass before.

## Commitments

1. **The rule for resuming.** After a repair that came from the previous reviewer's findings, the controller resumes that reviewer. Every pass also has a new fresh reviewer, which starts at the same time, on the same repaired state. When no repair came from the previous reviewer's findings, the pass has only the fresh reviewer. Each reviewer is therefore resumed at most once to check repairs, because it is the previous reviewer in only one pass.

2. **Every severity.** The rule for resuming applies to repairs of critical, important and minor findings alike. The exception for batches of only minor repairs, which [Close minor repairs at the fresh gate](minor-repair-closure.md) introduced, ends, because the fresh reviewer no longer waits for the resumed one and a resume usually costs few tokens.

3. **Both reports count equally.** The controller waits until every reviewer of the pass has a complete report recorded. It also waits for each reviewer of an earlier pass that has not ended yet, and it records every report from an earlier pass that holds a finding, whether or not that report is complete. It then has every finding from either reviewer validated and disposed as one batch before it repairs anything. The runtime refuses to record a repair of those findings before then. The order in which the two reviews were dispatched, finished or imported never changes the result. The gate of the review kind passes when all of these hold:
   - The pass has a complete fresh assessment that examined the latest repair and is still current.
   - The resumed reviewer, when the pass has one, has completed its report, and the report answers for each repair that the reviewer was resumed to check. It either confirms the repair or reports the remaining problem as a finding.
   - Every reviewer of an earlier pass on the same record and review kind has ended, and each report of theirs that holds a finding is recorded, whether or not it is complete. This does not concern a report that the runtime refuses to record.
   - Every finding of the review kind that is recorded on the task or closing record is disposed, and none awaits a repair. This holds whichever reviewer raised the finding, and whether or not that reviewer completed its report.
   - The recorded checks pass.

   A resumed reviewer's report never passes the gate alone, because the pass always needs the fresh assessment too.

4. **An incomplete repair.** When the resumed reviewer reports the remaining problem of a repair as a finding, that finding replaces the obligation to have the original repair confirmed. It is validated and disposed like any other. If the controller repairs it, the fresh reviewer of the next pass checks the repair and the first reviewer is not resumed again. The same holds for every other finding that a resumed reviewer raises.

5. **Resumes that only deliver probe results.** Such a resume does not count as the reviewer's one resume. The completed report counts as the assessment that it completes, so a fresh assessment stays fresh, unless a repair was made since the assessment began or the resumed reviewer examined changed files. A file that changes after the resumed reviewer received its copy of the files falls under commitment 8, as it does for any other assessment, whether the controller records the report before or after the change. After two such resumes in a row without a complete report, the controller moves to a new reviewer from the fallback order. The new reviewer is a fresh one when the unfinished assessment was fresh, and otherwise a replacement for the resumed reviewer.

6. **No limit on rounds.** The review loop has no limit on its passes. From the sixth fresh assessment of one kind on a task or closing record, status tells the controller to look for a cause that the findings share before the next repair. The morning report, or the final report of a standalone revision, names the task and the number of assessments. When the user has already received the morning report, as in closing work after triage, the controller's final message names them instead. This notice holds nothing back and stops nothing.

7. **A reviewer that cannot continue.** A replacement takes the place of a resumed reviewer that cannot be resumed, and its report counts as that reviewer's one resume. When a fresh reviewer cannot finish its assessment, a new fresh reviewer takes its place in the same way. In both cases, the pass then waits for the report of the new reviewer and no longer for the unfinished one. Only the wait for a complete report from the replaced reviewer ends. The controller still records an unfinished report that holds a finding, and its findings hold the gate as commitment 3 states. A dispatch that fails, or whose report the runtime refuses, does not count.

8. **Changed files during a pass.** A reviewed file can change, other than through a repair, before every report of a pass is complete and recorded. A report that no longer matches the current state then stops counting for the gate, unless its reviewer or a replacement decides that the assessment still applies. When the fresh assessment still counts after such a decision, the pass goes on without another fresh reviewer. When the pass has no complete fresh assessment that still counts, the controller starts a new pass on the current state with a new fresh reviewer. A new pass does not release the gate from the reports of the earlier one, as commitment 3 states. A report that stops counting for the gate keeps its findings, whether or not it is complete. The controller records the report, whether before or after the file changed, and has its findings validated and disposed as usual. When the resumed reviewer has completed its report on a state that contained a repair, its answer for that repair stands, whether the controller records the report before or after the file changed. The answer either confirms the repair or reports the remaining problem as a finding, which commitment 4 governs. When no complete report has answered for a repair, that answer stays owed, so the reviewer that owes it, or its replacement, gives it beside the new fresh reviewer, or in the same pass when no new pass starts. A resume that ends without a complete report does not count as the one resume.

9. **Status and instructions.** The plugin admits both dispatches of a pass at the same time, through the launcher that controllers use. For review dispatches of the same run and session, this narrows the rule in [the store v4 cut](store-v4-cut.md) that operations which write to a project run one at a time. Status offers both, also while one of them is running, and it offers no repair until every reviewer of the pass has a complete report recorded. Every instruction, status text and reference passage that states the earlier order changes in the same release.

## Why there is no limit

Late rounds of a difficult task still find defects that need a repair. A limit would therefore leave either defects in shipped code or follow-ups in the backlog.

## Boundaries

- The fresh reviewer receives no findings from the resumed one, and neither reviewer sees the other's report.
- The rules for skeptics, dispositions, repairs and severity do not change, apart from the order that this spec sets.
- Starting both reviewers together has a cost. When the resumed reviewer finds a repair incomplete and the controller repairs the remaining problem, the fresh assessment of that pass no longer suffices, and the next pass needs another one.
- An unfinished run keeps the release that created it, and so keeps the earlier rule. Closing work on a finished run uses the installed release, as [the store v4 cut](store-v4-cut.md) provides, and so follows this spec. A confirmation that such a run already owes stays owed, whichever release recorded it. The reviewer that owes it, or its replacement, is resumed to give it, even when that reviewer was resumed before under the earlier rule. The limit of one resume applies to repairs recorded under this spec.
- [Nightshift-hosted pair review](../features/pair-review.md) stays a separate, optional mode.
- This spec replaces [Close minor repairs at the fresh gate](minor-repair-closure.md), except for its commitment 4, that the controller disposes every finding on a record before it repairs any of them.

## Acceptance evidence

- Deterministic tests show each of these:
  - The same two reports give the same gate result in every order of dispatch and import.
  - A finding from either reviewer holds the gate until it is disposed and any repair that the disposition requires is made. The same holds for a recorded finding from the unfinished report of a reviewer that another one replaced.
  - A resumed report that leaves out an answer for one of its repairs does not pass the gate.
  - A repair of a finding that a resumed reviewer raised leads to no second resume of that reviewer.
  - A batch of only minor repairs from the previous reviewer's findings resumes that reviewer beside the fresh one, as any other batch does.
  - A fresh assessment that only probe results completed counts as fresh, and it does not when a repair or a change to its reviewed files came before the resume that completed it. When a file changes after that resume, a decision can still find that the assessment applies, whether the report was recorded before or after the change. A resumed reviewer's check of repairs that only probe results completed does not count as the fresh assessment.
  - After two resumes in a row that only delivered probe results and brought no complete report, status directs the controller to a new reviewer and offers no third resume. The complete report of the new reviewer then lets dispositions, repairs and the gate proceed, both for an unfinished fresh reviewer and for an unfinished resumed one.
  - A replacement's report counts as the one resume, and a dispatch that fails without a report does not.
  - Status offers both dispatches of a pass, also while one of them is running, and offers no repair until every reviewer of the pass has a complete report recorded. This includes the case where one report is complete and its findings are disposed, while the other report is recorded but incomplete. The runtime refuses a repair in the same state.
  - The launcher that controllers use admits the second dispatch of a pass while the first is running. A simulated reviewer is enough for this test.
  - After a reviewed file changes during a pass, a new fresh reviewer on the current state and the answers that are still owed for repairs lead to a passing gate, and no owed answer is lost. The result is the same whether the file changed before or after the controller recorded the resumed report, both when that report confirms a repair and when it reports a remaining problem. The findings of a report from either reviewer are disposed in both cases, and status offers a report that holds a finding for recording after the change. When the controller records the clean report of the new pass first, the gate still waits for the earlier report and for the disposition of its findings. This holds for a complete and for an incomplete earlier report.
  - After a reviewed file changes during a pass, a decision that the fresh assessment still applies lets the gate pass without another fresh assessment.
  - A confirmation that a finished run already owes stays owed under the new release, and the reviewer that owes it can give it even after an earlier resume.
  - Status shows the notice from the sixth fresh assessment of one kind on, and not before. The notice asks for a shared cause and names the task or closing record and the number of assessments. It holds nothing back.
- The operating instructions for the morning report, for the final report of a standalone revision and for the final message after closing work each tell the controller to name the task and the number of assessments.
- Evidence from an installed host shows that a controller starts both reviewers together and repairs only after both reports. The release notes mark this behavior as provisional if that evidence is missing.
- After the release, the fortnightly numbers for elapsed time per task, tokens per repair batch and fresh assessments per task show the effect. They inform later decisions and do not hold the release.
