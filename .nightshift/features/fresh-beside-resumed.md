---
name: fresh-beside-resumed
description: After a repair batch that repaired a critical or important finding, start the fresh reviewer at the same time as the resumed one, and resume each reviewer at most once, to shorten each repair cycle.
metadata:
  type: feature
---

# Start the fresh reviewer beside the resumed one and resume each reviewer once

## Origin

Raised by the user on 2026-12-15, when retiring the repair-conversation experiment of [the assessment worklist](../reports/assessment-worklist-20261018.md#resumed-reviewers): "launch the fresh reviewer alongside the resumed one, and only resume each reviewer once. that should speed things up. we can still implement pair review as an optional alternative." The user settled its open questions and graduated it the same day.

## Today's rule

After every repair batch, the controller runs the relevant verification, then resumes the reviewer that raised each repaired critical or important finding, and the gate of the task's kind also requires a fresh assessment after any repair. Since 3.3.45 a batch that repaired only minor findings owes no resumed closure and goes straight to that fresh assessment. The operating brief states the rule in its repair paragraph, and the runtime enforces it through the closure that `repair` leaves pending on each repaired critical or important finding.

## Direction

After a batch that repaired a critical or important finding, the fresh reviewer of the next pass starts at the same time as the resumed one, on the same repaired state. A reviewer is resumed at most once, to confirm the repairs of its own findings, and is then dropped. A pass after a batch that repaired a critical or important finding therefore holds, beside its fresh assessments, the resumed reviewers that owe closures, each resumed once. The aim is a shorter wall-clock time per repair cycle.

## Decisions

The user settled these on 2026-12-15:

- **A failed closure.** When the resumed reviewer reports a repair incomplete, its report becomes an ordinary finding that the controller repairs. The raiser is not resumed again, and the next pass's fresh assessment settles the finding, as a repaired minor finding is settled today. A clean fresh assessment does not close the loop while that finding is open.
- **When repairs start.** The controller waits for both reports, then validates and disposes both as one batch before it repairs, so no file that a running reviewer reads is edited until that reviewer reports.
- **Cost.** An early fresh assessment is wasted when the resumed reviewer finds a repair incomplete, and the user accepts that cost for the time saved. The fortnightly numbers for tokens per repair batch, fresh assessments per task and elapsed time per task will show the effect.
- **Batches of only minor repairs.** Such a batch still goes straight to one fresh assessment, as since 3.3.45. The two reviewers start together only after a batch that repaired a critical or important finding.

## Relations

- [Nightshift-hosted pair review](pair-review.md) stays planned as an optional review mode beside this rule, which changes the default single-lead loop.
- The repair rule this changes was last changed by [Close minor repairs at the fresh gate](../specs/minor-repair-closure.md), shipped in 3.3.45.
- The same idea for the review loop that the user runs by hand outside Nightshift is recorded in the user's global instructions, not in this repository.

## Before implementation

The change reaches the runtime's gate on pending closures and its dispatch order, the repair paragraph of the operating brief, WORKFLOW.md's sentence that after every repair batch the controller resumes the reviewer that raised each repaired critical or important finding in it, the skills that restate the rule, and status's conditions. Like the minor-repair change, it needs a short governing spec that settles how the gate treats a fresh assessment imported before the closure it ran beside, and which reviewer a later pass resumes when the fresh reviewer of the previous pass raised findings. Runtime changes ship with a version increase. Tracking does not authorize implementation.

The spec also settles whether the review loop gets a limit on its rounds, and what happens when a task reaches it. The user agreed on 2026-12-16 to add this question, after reading [Rethinking Claude Code best practices](https://claude.dev/blog/rethinking-claude-code-best-practices/), whose authors cap style nits at five per review and advise limiting the number of rounds, because one of their pull requests went through more than fifty rounds overnight. Today the [review model](../specs/review-model.md) gives nits little weight, but a search of the operating brief, WORKFLOW.md and `internal/runtime/review.js` on that day found no cap on minor findings and no limit on rounds. The fortnightly check of 2026-12-13 read a median of 3 fresh assessments per task and a worst case of 29. The article's advice that one round is enough concerns a review before a pull request opens, with CI and another review still to come, while Nightshift's fresh gate is often the last check, so the limit needs its own reasoning.
