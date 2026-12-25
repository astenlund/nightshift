# Start the fresh reviewer beside the resumed one

Status: agreed by the user on 2026-12-25. Not implemented.

## Outcome and authority

A repair cycle takes less time, because the fresh reviewer that must follow a repair no longer waits for the resumed reviewer to finish. The user raised the change and settled its first decisions on 2026-12-15, as [the feature record](../features/fresh-beside-resumed.md) states. On 2026-12-25 the user settled the remaining questions and agreed this spec.

In this spec, a pass is the set of reviewers that assess the same state of the work for one review kind, such as code or docs, on one task or closing record. The previous reviewer is the fresh reviewer of the pass before.

## Commitments

1. **The rule for resuming.** After a repair that came from the previous reviewer's findings, the controller resumes that reviewer. Every pass also has a new fresh reviewer, which starts at the same time, on the same repaired state. When no repair came from the previous reviewer's findings, the pass has only the fresh reviewer. Each reviewer is therefore resumed at most once to check repairs, because it is the previous reviewer in only one pass.

2. **Every severity.** The rule for resuming applies to repairs of critical, important and minor findings alike. The exception for batches of only minor repairs, which [Close minor repairs at the fresh gate](minor-repair-closure.md) introduced in 3.3.45, ends. The user dropped it on 2026-12-25 for two reasons: the fresh reviewer no longer waits for the resumed one, and a resume usually costs few tokens.

3. **Both reports count equally.** The controller waits for both reports, then has every finding from either reviewer validated and disposed as one batch before it repairs anything. The order in which the two reviews were dispatched, finished or imported never changes the result. The gate of the review kind passes when all of these hold:
   - The pass has a complete fresh assessment that examined the latest repair and is still current.
   - The resumed reviewer, when the pass has one, has completed its report.
   - Every finding from either reviewer is disposed, and none of them awaits a repair.
   - The recorded checks pass.

   A resumed reviewer's report never passes the gate alone, because the pass always needs the fresh assessment too.

4. **An incomplete repair.** When the resumed reviewer reports that a repair does not resolve its finding, it reports the remaining problem as a finding. That finding is validated and disposed like any other, and it replaces the obligation to have the original repair confirmed. If the controller repairs it, the fresh reviewer of the next pass settles it, and so with every other finding that a resumed reviewer raises.

5. **Resumes that only deliver probe results.** Such a resume does not count as the reviewer's one resume. When no repair was made since the assessment began and its reviewed files are unchanged, the completed report counts as the assessment that it completes, so a fresh assessment stays fresh. After two such resumes in a row without a complete report, the controller moves to a new reviewer from the fallback order.

6. **No limit on rounds.** The review loop has no limit on its passes. From the sixth fresh assessment of one kind on a task or closing record, status tells the controller to look for a cause that the findings share before the next repair. The morning report, or the final report of a standalone revision, names the task and the number of assessments. This notice holds nothing back and stops nothing.

7. **A reviewer that cannot continue.** A replacement takes the place of a resumed reviewer that cannot be resumed, as today, and its report counts as that reviewer's one resume. A dispatch that fails without a report does not count.

8. **Status and instructions.** Status offers both dispatches of a pass, also while one of them is running, and it offers no repair until both reports are recorded. Every instruction, status text and reference passage that states today's order changes in the same release.

## Why there is no limit

A count on 2026-12-25 over this repository's three run stores took each task and review kind separately and counted complete fresh assessments:

| Fresh assessment | Assessments | Led to a critical or important repair |
| --- | --- | --- |
| 1st to 5th | 530 | 194 (37%) |
| 6th to 10th | 91 | 37 (41%) |
| 11th and later | 38 | 14 (37%) |

Only difficult tasks reach the later rounds, so the count does not show that more rounds help a typical task. It shows that a limit would have cut off real repairs. The user's reason is that stopping early would leave either defects in shipped code or follow-ups in the backlog.

## Boundaries

- The fresh reviewer receives no findings from the resumed one, and neither reviewer sees the other's report.
- The rules for skeptics, dispositions, repairs and severity do not change.
- The user accepts that a fresh assessment is wasted when a repair in the same pass turns out to be incomplete.
- An unfinished run keeps the release that created it, and so keeps today's rule. Closing work on a finished run uses the installed release, as [the store v4 cut](store-v4-cut.md) provides, and so follows this spec.
- [Nightshift-hosted pair review](../features/pair-review.md) stays a separate, optional mode.
- This spec replaces commitments 1 to 3 of [Close minor repairs at the fresh gate](minor-repair-closure.md). Its commitment 4, that the controller disposes every finding on a record before it repairs any of them, stays.

## Acceptance evidence

- Deterministic tests show each of these:
  - The same two reports give the same gate result in every order of dispatch and import.
  - A finding from either reviewer holds the gate until it is disposed.
  - A repair of a finding that a resumed reviewer raised leads to no second resume of that reviewer.
  - A batch of only minor repairs from the previous reviewer's findings resumes that reviewer beside the fresh one, as any other batch does.
  - An assessment that only probe results completed counts as fresh, and it does not when a repair or a change to its reviewed files came in between.
  - The notice at the sixth fresh assessment holds nothing back.
- Evidence from an installed host shows that a controller starts both reviewers together and repairs only after both reports. The release notes mark this behavior as provisional if that evidence is missing.
- After the release, the fortnightly numbers for elapsed time per task, tokens per repair batch and fresh assessments per task show the effect. They inform later decisions and do not hold the release.
