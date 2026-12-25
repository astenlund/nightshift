---
name: fresh-beside-resumed
description: After a repair batch, start the fresh reviewer at the same time as the resumed one, and resume each reviewer at most once, to shorten each repair cycle.
metadata:
  type: feature
---

# Start the fresh reviewer beside the resumed one and resume each reviewer once

## Origin

Raised by the user on 2026-12-15, when retiring the repair-conversation experiment of [the assessment worklist](../reports/assessment-worklist-20261018.md#resumed-reviewers): "launch the fresh reviewer alongside the resumed one, and only resume each reviewer once. that should speed things up. we can still implement pair review as an optional alternative." The user settled its open questions and graduated it the same day.

## The rule before this change

Until release 4.0.2, after every repair batch, the controller ran the relevant verification, then resumed the reviewer that raised each repaired critical or important finding, and the gate of the task's kind also required a fresh assessment after any repair. From 3.3.45, a batch that repaired only minor findings owed no resumed closure and went straight to that fresh assessment. The operating brief stated the rule in its repair paragraph, and the runtime enforced it through the closure that `repair` left pending on each repaired critical or important finding.

## Governing spec

[Start the fresh reviewer beside the resumed one](../specs/fresh-beside-resumed.md), which the user agreed on 2026-12-25, governs the change. The change is implemented for release 4.0.2, and [the feature history](../FEATURES_HISTORY.md) gives its status and the limits of its evidence. The sections below hold the direction and the decisions of 2026-12-15 that led to it. The spec applies where it differs from them. The main difference is that the user dropped the exception for batches of only minor repairs, so a repair of any severity that came from the previous reviewer's findings resumes that reviewer.

## Direction

After a batch that repaired a critical or important finding, the fresh reviewer of the next pass starts at the same time as the resumed one, on the same repaired state. A reviewer is resumed at most once, to confirm the repairs of its own findings, and is then dropped. A pass after a batch that repaired a critical or important finding therefore holds, beside its fresh assessments, the resumed reviewers that owe closures, each resumed once. The aim is a shorter wall-clock time per repair cycle.

## Decisions

The user settled these on 2026-12-15:

- **A failed closure.** When the resumed reviewer reports a repair incomplete, its report becomes an ordinary finding that the controller repairs. The raiser is not resumed again, and the next pass's fresh assessment settles the finding, as a repaired minor finding is settled today. A clean fresh assessment does not close the loop while that finding is open.
- **When repairs start.** The controller waits for both reports, then validates and disposes both as one batch before it repairs, so no file that a running reviewer reads is edited until that reviewer reports.
- **Cost.** An early fresh assessment is wasted when the resumed reviewer finds a repair incomplete, and the user accepts that cost for the time saved. The fortnightly numbers for tokens per repair batch, fresh assessments per task and elapsed time per task will show the effect.
- **Batches of only minor repairs.** Such a batch still goes straight to one fresh assessment, as since 3.3.45. The two reviewers start together only after a batch that repaired a critical or important finding.

## Decisions of 2026-12-25

The user settled the remaining questions while the spec was drafted:

- **Equal treatment.** The controller treats both reviewers equally, and any finding from either of them is disposed.
- **The question about the design.** On the same day, a hand-run pair review in another project showed that many different findings can come from a mechanism that the design does not need. The user then had the notice about a long loop also ask that question.
- **Who is resumed.** The rule is simply to resume the previous reviewer after a repair that came from that reviewer's findings. The user dropped the exception for batches of only minor repairs, because the fresh reviewer no longer waits for the resumed one and a resume usually costs few tokens.
- **Probe results.** A resume that only delivers probe results does not count as the one resume, and two of them in a row without a complete report move the work to a new reviewer.
- **No limit on rounds.** The user agreed that stopping early would leave either defects in shipped code or follow-ups in the backlog.

A count over this repository's three run stores on that day supported the last decision. It took each task and review kind separately and counted complete fresh assessments:

| Fresh assessment | Assessments | Led to a critical or important repair |
| --- | --- | --- |
| 1st to 5th | 530 | 194 (37%) |
| 6th to 10th | 91 | 37 (41%) |
| 11th and later | 38 | 14 (37%) |

Only difficult tasks reach the later rounds, so the count does not show that more rounds help a typical task. It shows that a limit would have cut off real repairs.

## Relations

- [Nightshift-hosted pair review](pair-review.md) stays planned as an optional review mode beside this rule, which changes the default single-lead loop.
- The repair rule this changes was last changed by [Close minor repairs at the fresh gate](../specs/minor-repair-closure.md), shipped in 3.3.45.
- The same idea for the review loop that the user runs by hand outside Nightshift is recorded in the user's global instructions, not in this repository.

## Before implementation

The change reaches the runtime's gate and its dispatch order, status, the operating brief, WORKFLOW.md, the runtime reference and the skills that restate the rule. Runtime changes ship with a version increase. Tracking does not authorize implementation.

The spec sets no limit on the rounds of the review loop. The user agreed on 2026-12-16 to have the spec settle this question, after reading [Rethinking Claude Code best practices](https://claude.dev/blog/rethinking-claude-code-best-practices/), whose authors cap style nits at five per review and advise limiting the number of rounds, because one of their pull requests went through more than fifty rounds overnight. Today the [review model](../specs/review-model.md) gives nits little weight, but a search of the operating brief, WORKFLOW.md and `internal/runtime/review.js` on that day found no cap on minor findings and no limit on rounds. The fortnightly check of 2026-12-13 read a median of 3 fresh assessments per task and a worst case of 29. The article's advice that one round is enough concerns a review before a pull request opens, with CI and another review still to come, while Nightshift's fresh gate is often the last check, so the question needed its own reasoning.
