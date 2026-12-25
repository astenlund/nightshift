# Start the fresh reviewer beside the resumed one

## Outcome

A repair cycle takes less time, because the fresh reviewer that must follow a repair no longer waits for the resumed reviewer to finish. [The feature record](../features/fresh-beside-resumed.md) holds the history of the decisions.

The record in this spec is one task or closing record, which can have reviews of several kinds, such as code and docs. The spec uses these terms for one review kind on a record:

- A **fresh assessment** is the assessment of a reviewer that starts without any earlier findings.
- A **repair check** is a reviewer's answer for a repair of its own finding. The answer either confirms the repair or reports the remaining problem as a new finding.
- A **pass** is the set of reviewers that the controller starts on the same state of the work.

## Commitments

1. **The rule for resuming.** When the controller repairs a finding that a reviewer raised in its fresh assessment, that reviewer owes a repair check. The next pass has every reviewer that owes a repair check, resumed to give it, and a new fresh reviewer. Usually one reviewer owes a check, but several can, for example when one reviewer took the place of another and both raised findings. They all start at the same time, on the same repaired state. When no reviewer owes a repair check, the pass has only the fresh reviewer. Each reviewer is resumed at most once to check repairs. It therefore owes no check for a repair that the controller makes after that resume. A finding can also be repaired late, when a newer pass has already followed the pass of the reviewer that raised it. That is the case once another reviewer has completed a fresh assessment that examined a repair made after the first reviewer began. The first reviewer then owes no check. An owed check stays owed until a complete report that gives it is recorded, also before the controller has resumed anyone for it and when a new pass has started since.

2. **Every severity.** The rule for resuming applies to repairs of critical, important and minor findings alike. The exception for batches of only minor repairs, which [Close minor repairs at the fresh gate](minor-repair-closure.md) introduced, ends, because the fresh reviewer no longer waits for the resumed one and a resume usually costs few tokens.

3. **Both reports count equally.** The controller handles the findings of all reviewers as one batch. It has them validated and disposed, and it repairs none of them, until all of these hold:
   - No reviewer still runs on the record, apart from one that only decides whether an assessment still applies or takes part in a dialogue about a finding.
   - Every report that holds a finding is recorded, whether or not it is complete. This also holds when a newer closing record has replaced the one that the report examined. It does not concern a report that the runtime reads and refuses to record. A saved report that the system cannot read is no such report, and it counts as one that holds a finding until it can be read, unless it is known to be a reply in a dialogue about a finding, because such a reply raises no new finding.
   - No repair check is owed.
   - The latest fresh assessment is complete. When the record has an earlier repair batch, this assessment examined the latest one. A fresh dispatch that failed does not meet this condition, so an assessment that is still required has to be obtained first. A dispatch that never started a reviewer requires nothing of its own.

   The runtime refuses to record a repair before then. The gate of the review kind passes when those conditions hold and also all of these:
   - The latest fresh assessment is recorded and still current.
   - Every finding on the record is disposed, and none awaits a repair.
   - The recorded checks pass.

   These conditions concern the reviewers, reports, repair checks and findings of one review kind on the record. They cover every pass of that kind and not only the latest one. A new pass, a new reviewer or a clean report therefore releases none of them, and the order in which the reviews were dispatched, finished or recorded never changes the result. A repair check never passes the gate alone, because the gate always needs the fresh assessment too.

4. **An incomplete repair.** When a repair check reports the remaining problem of a repair, the new finding replaces the obligation to have the original repair confirmed. It is validated and disposed like any other. A reviewer that was resumed for a repair check owes no further check for the findings that it raises then. If the controller repairs one of them, the fresh reviewer of the next pass checks that repair.

5. **Resumes that only deliver probe results.** Such a resume is not the reviewer's one resume for a repair check. It continues the work that the reviewer had not finished, which keeps its role. A fresh assessment therefore stays one fresh assessment. When the controller repairs a finding from it, the reviewer owes a repair check as usual, whether the finding came before or after the probe results. In three cases, however, the completed report is no fresh assessment: when a repair was made since the assessment began, when a file that counts for that kind of assessment, as [the spec on documentation paths](documentation-paths-and-closing-conditions.md#1-documentation-paths-are-not-code-assessment-inputs) defines, differs at the resume from what the assessment reviewed, and when a newer fresh assessment of the same kind on the record had started before the resume. In the third case, the newer assessment decides the gate, as commitment 3 says. A file that changes after the resume gave the reviewer its copy of the files falls under commitment 8. After two such resumes in a row without a complete report, the controller moves to a new reviewer from the fallback order, as commitment 7 describes.

6. **No limit on rounds.** The review loop has no limit on its passes. From the sixth complete fresh assessment of one kind on a record, status tells the controller to look for a cause that the findings share before the next repair. When the findings are different problems without a shared cause, the notice tells the controller to ask whether the design needs the mechanism that they concern. Removing something that the user agreed to still needs the user's decision. The morning report, or the final report of a standalone revision, names the task and the number of complete fresh assessments. An unfinished assessment does not count, and neither does a repair check. When the user has already received the morning report, as in closing work after triage, the controller's final message names them instead. This notice holds nothing back and stops nothing.

7. **A reviewer that cannot continue.** When a reviewer cannot finish its work, a new reviewer takes its place. A replacement for a reviewer that owes a repair check receives its findings and gives the check, and that counts as the one resume. A new fresh reviewer takes the place of one that cannot finish a fresh assessment. Only the wait for a complete report from the replaced reviewer ends, and every other condition of commitment 3 still holds. A dispatch that fails, or whose report the runtime refuses, does not count.

8. **Changed files during a pass.** A reviewed file can change, other than through a repair, before every report of a pass is recorded. What a report gives then depends on its content:
   - Its findings stay. The controller records the report, whether before or after the file changed, and has the findings validated and disposed as usual.
   - A repair check stands once its complete report is recorded, if its reviewer received its copy of the files after the repair. When someone has undone the repair before then, the reviewer reports that as the remaining problem, and commitment 4 applies. An owed check that no recorded complete report gives stays owed.
   - The latest complete fresh assessment decides whether the gate has a current one. While it matches the reviewed files, it counts as before, for example when the change was undone. When it no longer matches, it counts for the gate only if its reviewer or a replacement decides that it still applies. After such a decision, no other fresh assessment has to start. A later one that has already started must still be completed, as commitment 3 requires, also when the file got its reviewed content back. Without a decision, the controller starts a new fresh reviewer on the current state, beside every reviewer that still owes a repair check.

9. **Status and instructions.** The plugin admits all dispatches of a pass at the same time, through the launcher that controllers use. For review dispatches of the same run and session, this narrows the rule in [the store v4 cut](store-v4-cut.md) that operations which write to a project run one at a time. Status offers all of them, also while others are running, and it offers no repair before the point at which commitment 3 allows one. Every instruction, status text and reference passage that states the earlier order changes in the same release.

## Why there is no limit

Late rounds of a difficult task still find defects that need a repair. A limit would therefore leave either defects in shipped code or follow-ups in the backlog.

## Boundaries

- The fresh reviewer receives no findings from the resumed one, and neither reviewer sees the other's report.
- The rules for skeptics, dispositions, repairs and severity do not change, apart from the order that this spec sets.
- What a review covers does not change either. The fresh reviewer and every reviewer that gives a repair check each assess the complete cumulative change of their review kind, or the whole spec in a spec task, and not only the repair.
- Starting both reviewers together has a cost. When the resumed reviewer finds a repair incomplete and the controller repairs the remaining problem, the fresh assessment of that pass no longer suffices, and the next pass needs another one.
- An unfinished run keeps the release that created it, and so keeps the earlier rule. Closing work on a finished run uses the installed release, as [the store v4 cut](store-v4-cut.md) provides, and so follows this spec. A confirmation that such a run already owes stays owed, whichever release recorded it. The reviewer that owes it, or its replacement, is resumed to give it, even when that reviewer was resumed before under the earlier rule. The limit of one resume applies to repairs recorded under this spec.
- [Nightshift-hosted pair review](../features/pair-review.md) stays a separate, optional mode.
- This spec replaces [Close minor repairs at the fresh gate](minor-repair-closure.md), except for its commitment 4, that the controller disposes every finding on a record before it repairs any of them. That rule covers the findings of every review kind on the record. Before the controller repairs a code finding, it therefore also disposes the recorded docs findings of the same task. The rule requires neither that those docs findings are repaired first nor that a docs reviewer finishes first.

## Acceptance evidence

- Deterministic tests cover the situations below. The commitments alone define the expected result of each. This list only names what the tests must reach.
  - **Order (commitment 3).** The reports of a pass are dispatched, finished and recorded in every order. One case has a finished repair check without findings that is not recorded yet, and one has a complete fresh report without findings that is not recorded yet. In another case, the system cannot read a saved report.
  - **Findings (commitments 3 and 7).** A finding comes from the fresh reviewer, from a resumed reviewer, or from the unfinished report of a reviewer that another one replaced.
  - **Who owes a repair check (commitments 1, 2, 4 and 5).**
    - A batch has only minor repairs.
    - A resumed reviewer raised the repaired finding.
    - Each fresh reviewer in a chain of passes raised a repaired finding.
    - A fresh reviewer raised the repaired finding only after it received probe results.
    - An unfinished fresh reviewer and the one that took its place both raised a repaired finding.
  - **Answers (commitments 4 and 8).** A resumed report leaves out an answer for one of its repairs. Someone undoes a repair before its reviewer is resumed.
  - **Probe results (commitment 5).**
    - Probe results complete a fresh assessment, or a repair check.
    - A repair, or a change to a reviewed file, precedes the resume.
    - A reviewed file changes after the resume, before or after the report is recorded.
    - Two resumes in a row bring no complete report, for a fresh reviewer and for a reviewer that owes a repair check.
  - **Replacement (commitment 7).** A replacement gives a repair check. A dispatch fails without a report. When that was the fresh dispatch, the resumed reviewer of the same pass reports a remaining problem, and the runtime receives a request to record its repair before another fresh reviewer has reported.
  - **Changed files (commitments 3 and 8).**
    - A reviewed file changes before and after a report is recorded. The report confirms a repair, reports a remaining problem, or is an unfinished one that holds a finding.
    - The controller records the clean fresh report of the new pass before an earlier report, and before it resumes anyone for an owed repair check.
    - A decision finds that the fresh assessment still applies, also while a later fresh assessment is unfinished.
    - The file gets its reviewed content back.
  - **Status and the launcher (commitments 3 and 9).**
    - Status is read while some reviewers of a pass run, and while one report is complete and the other is recorded but incomplete. In the second case, the runtime also receives a request to record a repair.
    - The launcher that controllers use receives a further dispatch of a pass while another one is running. It also receives overlaps that commitment 9 does not permit: a dispatch while another operation writes to the project, and another operation, or a dispatch of another run, while a dispatch is running. A simulated reviewer is enough for these tests.
  - **Earlier releases (the boundary on finished runs).** A finished run already owes a confirmation, and its reviewer was resumed before.
  - **The notice (commitment 6).** A record reaches its fifth and its sixth complete fresh assessment, and an earlier one was left unfinished and replaced.
- The operating instructions for the morning report, for the final report of a standalone revision and for the final message after closing work each tell the controller to name the task and the number of complete fresh assessments.
- Evidence from an installed host shows that a controller starts both reviewers together and repairs only after both reports. The release notes mark this behavior as provisional if that evidence is missing.
- After the release, the fortnightly numbers for elapsed time per task, tokens per repair batch and fresh assessments per task show the effect. They inform later decisions and do not hold the release.
