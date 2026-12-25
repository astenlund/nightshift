# Start the fresh reviewer beside the resumed one

## Outcome

A repair cycle takes less time, because the fresh reviewer that must follow a repair no longer waits for the resumed reviewer to finish. [The feature record](../features/fresh-beside-resumed.md) holds the history of the decisions.

This spec uses these terms for one review kind, such as code or docs, on one task or closing record, which it calls the record:

- A **fresh assessment** is the assessment of a reviewer that starts without any earlier findings.
- A **repair check** is a reviewer's answer for a repair of its own finding. The answer either confirms the repair or reports the remaining problem as a new finding.
- A **pass** is the set of reviewers that the controller starts on the same state of the work.

## Commitments

1. **The rule for resuming.** When the controller repairs a finding that a reviewer raised in its fresh assessment, that reviewer owes a repair check. The next pass has every reviewer that owes a repair check, resumed to give it, and a new fresh reviewer. Usually one reviewer owes a check, but several can, for example when one reviewer took the place of another and both raised findings. They all start at the same time, on the same repaired state. When no reviewer owes a repair check, the pass has only the fresh reviewer. Each reviewer is resumed at most once to check repairs. It therefore owes no check for a repair that the controller makes after that resume. A finding can also be repaired late, when a newer pass has already followed the pass of the reviewer that raised it. That is the case once another reviewer has completed a fresh assessment that examined a repair made after the first reviewer began. The first reviewer then owes no check. An owed check stays owed until a complete report that gives it is recorded, also before the controller has resumed anyone for it and when a new pass has started since.

2. **Every severity.** The rule for resuming applies to repairs of critical, important and minor findings alike. The exception for batches of only minor repairs, which [Close minor repairs at the fresh gate](minor-repair-closure.md) introduced, ends, because the fresh reviewer no longer waits for the resumed one and a resume usually costs few tokens.

3. **Both reports count equally.** The controller handles the findings of all reviewers as one batch. It has them validated and disposed, and it repairs none of them, until all of these hold:
   - No reviewer still runs on the record, apart from one that only decides whether an assessment still applies or takes part in a dialogue about a finding.
   - Every report that holds a finding is recorded, whether or not it is complete. This does not concern a report that the runtime refuses to record.
   - No repair check is owed, and the latest fresh assessment is complete.

   The runtime refuses to record a repair before then. The gate of the review kind passes when those conditions hold and also all of these:
   - A complete fresh assessment examined the latest repair and is still current.
   - Every finding on the record is disposed, and none awaits a repair.
   - The recorded checks pass.

   These conditions look at the whole record and not only at the latest pass. A new pass, a new reviewer or a clean report therefore releases none of them, and the order in which the reviews were dispatched, finished or recorded never changes the result. A repair check never passes the gate alone, because the gate always needs the fresh assessment too.

4. **An incomplete repair.** When a repair check reports the remaining problem of a repair, the new finding replaces the obligation to have the original repair confirmed. It is validated and disposed like any other. A reviewer that was resumed for a repair check owes no further check for the findings that it raises then. If the controller repairs one of them, the fresh reviewer of the next pass checks that repair.

5. **Resumes that only deliver probe results.** Such a resume is not the reviewer's one resume for a repair check. It continues the work that the reviewer had not finished, which keeps its role. A fresh assessment therefore stays one fresh assessment. When the controller repairs a finding from it, the reviewer owes a repair check as usual, whether the finding came before or after the probe results. There is one exception: when a repair was made since the assessment began, or the reviewer examined changed files after the resume, the completed report is no fresh assessment. A file that changes after the resume gave the reviewer its copy of the files falls under commitment 8. After two such resumes in a row without a complete report, the controller moves to a new reviewer from the fallback order, as commitment 7 describes.

6. **No limit on rounds.** The review loop has no limit on its passes. From the sixth complete fresh assessment on a record, status tells the controller to look for a cause that the findings share before the next repair. The morning report, or the final report of a standalone revision, names the task and the number of complete fresh assessments. An unfinished assessment does not count, and neither does a repair check. When the user has already received the morning report, as in closing work after triage, the controller's final message names them instead. This notice holds nothing back and stops nothing.

7. **A reviewer that cannot continue.** When a reviewer cannot finish its work, a new reviewer takes its place. A replacement for a reviewer that owes a repair check receives its findings and gives the check, and that counts as the one resume. A new fresh reviewer takes the place of one that cannot finish a fresh assessment. Only the wait for a complete report from the replaced reviewer ends, and every other condition of commitment 3 still holds. A dispatch that fails, or whose report the runtime refuses, does not count.

8. **Changed files during a pass.** A reviewed file can change, other than through a repair, before every report of a pass is recorded. What a report gives then depends on its content:
   - Its findings stay. The controller records the report, whether before or after the file changed, and has the findings validated and disposed as usual.
   - A repair check stands once its complete report is recorded, if its reviewer received its copy of the files after the repair. When someone has undone the repair before then, the reviewer reports that as the remaining problem, and commitment 4 applies. An owed check that no recorded complete report gives stays owed.
   - A fresh assessment that still matches the reviewed files counts as before, for example when the change was undone. One that no longer matches counts for the gate only if its reviewer or a replacement decides that it still applies. After such a decision, no other fresh assessment is needed. Without one, the controller starts a new fresh reviewer on the current state, beside every reviewer that still owes a repair check.

9. **Status and instructions.** The plugin admits all dispatches of a pass at the same time, through the launcher that controllers use. For review dispatches of the same run and session, this narrows the rule in [the store v4 cut](store-v4-cut.md) that operations which write to a project run one at a time. Status offers all of them, also while others are running, and it offers no repair before the point at which commitment 3 allows one. Every instruction, status text and reference passage that states the earlier order changes in the same release.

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
  - The same reports give the same gate result in every order of dispatch and import. When the clean fresh report is recorded and a finished repair check without findings is not, the gate refuses until the check is recorded.
  - A finding from either reviewer holds the gate until it is disposed and any repair that the disposition requires is made. The same holds for a recorded finding from the unfinished report of a reviewer that another one replaced.
  - A resumed report that leaves out an answer for one of its repairs does not pass the gate.
  - A repair of a finding that a resumed reviewer raised leads to no second resume of that reviewer.
  - In a chain of passes in which each fresh reviewer raises a finding that is repaired, each of them owes the check of its own finding.
  - When someone undoes a repair before its reviewer is resumed, the report of the remaining problem ends the owed check, and the new finding can be repaired.
  - A batch of only minor repairs from the previous reviewer's findings resumes that reviewer beside the fresh one, as any other batch does.
  - A fresh assessment that only probe results completed counts as fresh, and it does not when a repair or a change to its reviewed files came before the resume that completed it. When a file changes after that resume, a decision can still find that the assessment applies, whether the report was recorded before or after the change. A repair check that only probe results completed does not count as the fresh assessment. When a fresh assessment that probe results completed raised a finding, a repair of that finding resumes its reviewer beside the next fresh one.
  - After two resumes in a row that only delivered probe results and brought no complete report, status directs the controller to a new reviewer and offers no third resume. The complete report of the new reviewer then lets dispositions, repairs and the gate proceed, both for an unfinished fresh reviewer and for an unfinished resumed one.
  - A replacement's report counts as the one resume, and a dispatch that fails without a report does not.
  - Status offers every dispatch of a pass, also while others are running, and offers no repair until every reviewer of the pass has a complete report recorded. This includes the case where one report is complete and its findings are disposed, while the other report is recorded but incomplete. The runtime refuses a repair in the same state.
  - When an unfinished fresh reviewer and the one that took its place both raised a finding and the controller repairs both, each of the two owes its repair check, and status offers both resumes beside the new fresh reviewer.
  - The launcher that controllers use admits a further dispatch of a pass while another one is running. A simulated reviewer is enough for this test.
  - After a reviewed file changes during a pass, a new fresh reviewer on the current state and the answers that are still owed for repairs lead to a passing gate, and no owed answer is lost. Until then the gate refuses, also when the controller has not yet resumed anyone for an owed repair check and the clean fresh report of the new pass is already recorded. The result is the same whether the file changed before or after the controller recorded the resumed report, both when that report confirms a repair and when it reports a remaining problem. The findings of a report from either reviewer are disposed in both cases, and status offers a report that holds a finding for recording after the change. When the controller records the clean report of the new pass first, the gate still waits for the earlier report and for the disposition of its findings. This holds for a complete and for an incomplete earlier report.
  - After a reviewed file changes during a pass, a decision that the fresh assessment still applies lets the gate pass without another fresh assessment. When the file gets its reviewed content back, the gate needs neither a decision nor another fresh assessment.
  - A confirmation that a finished run already owes stays owed under the new release, and the reviewer that owes it can give it even after an earlier resume.
  - Status shows the notice from the sixth complete fresh assessment on, and not before, also when one of the earlier ones was left unfinished and replaced. The notice asks for a shared cause and names the task or closing record and the number of complete fresh assessments. It holds nothing back.
- The operating instructions for the morning report, for the final report of a standalone revision and for the final message after closing work each tell the controller to name the task and the number of complete fresh assessments.
- Evidence from an installed host shows that a controller starts both reviewers together and repairs only after both reports. The release notes mark this behavior as provisional if that evidence is missing.
- After the release, the fortnightly numbers for elapsed time per task, tokens per repair batch and fresh assessments per task show the effect. They inform later decisions and do not hold the release.
