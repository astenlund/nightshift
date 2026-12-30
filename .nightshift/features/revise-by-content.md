---
name: revise-by-content
description: One revise entry point that picks the variants a change needs, inside runs and standalone, replacing the global review-loop routine
metadata:
  type: feature
status: exploring
---

# One revise that picks its variants by content

## Origin

Raised by the user on 2026-10-16 in this repository, outside any run. A plain `review-loop` over edits to this repository's `AGENTS.md` and backlog ended with ten minor findings reported as left for the user "to pick up later if you want". The user pointed out that "there's no definition of 'later' -- a finding that isn't handled in a session isn't likely to be revisited later", then that "this is still part of Nightshift and should be handled by the plugin", and declined a proposed edit to the review-loop and publication-gate rules in their global instructions. Weighing a bundled skill, they said: "the point of review-loop is that it can be run outside of a Nightshift run. but I suppose it could be a bundled skill that can be used both within runs and standalone", and then: "let's drop the review-loop name, we could just call it revise and have it invoke the appropriate variant(s) based on content."

## Current state

Checked on 2026-10-16 and 2026-10-17:

- [WORKFLOW.md](../../WORKFLOW.md) says plain `review` and `review-loop` requests use the user's global direct-agent routines and do not activate the plugin, that the detailed routines belong in the user's global instructions, and that Nightshift's review skills activate only for explicit `revise` intent.
- The public revise skills are separate per kind of work: [revise-code](../../skills/revise-code/SKILL.md), [revise-docs](../../skills/revise-docs/SKILL.md), [revise-lore](../../skills/revise-lore/SKILL.md) and [revise-spec](../../skills/revise-spec/SKILL.md).
- Used standalone, revise-code, revise-docs and revise-spec end by listing their pending follow-ups, as [the operating brief](../../internal/workflow.md#close-and-report) directs for a standalone review context, and revise-lore presents its instruction proposals for approval and triages any left pending one at a time when the user returns, while delivery triages its follow-ups one at a time after its morning report. That list-only ending is the original agreed direction of [Run-free revise](run-free-revise.md) ("there is no triage stage"), shipped in its standalone review-context slice in 3.3.10; the direction below changes it. The runtime says the same in its standalone review-context section, as its review-context status rules did until 3.3.51 retired them, and refuses the `triage` action outside a delivery. [Triage a standalone revise's unfixed findings before it ends](../QUICK_WINS.md#triage-a-standalone-revises-unfixed-findings-before-it-ends) tracks closing that gap in today's skills.
- The user's global routine, checked again on 2026-12-30, has every reviewer cover the whole change, code and documentation together. Each report answers two questions separately. The first is whether everything that changes behavior does what its requirement asks, which includes every file that an agent or a program loads or follows as operating instructions. The second is whether the documentation is accurate. Every round has a fresh reviewer. Their global publication gate requires independent review before every push in every project, except for changes that the gate calls mechanical.

## Direction

A single `revise` entry point that works inside a run and standalone, decides from the change which variants it needs, invokes them, and ends a standalone use by triaging every unfixed finding one at a time (fix, track or skip), so that no finding is left in a report as deferred without a record. It would replace the global review-loop routine, so that one implementation serves both and the global rule and the operating brief stop drifting apart.

On 2026-12-30, while the user and the controller were trimming the user's global instructions, the user confirmed this direction: "the review procedures have a planned resolution: move them into Nightshift as skills that can be used outside a run." Every session loads those instructions, so the move also makes every session's starting context smaller. The text of the review loop stays in the global instructions until this work ships. The user decided on the same day that this work does not wait for the commit-range capture that [Run-free revise](run-free-revise.md) tracks. [Nightshift-hosted pair review](pair-review.md) tracks the same move for pair review.

## Open questions

- Weight: revise records value and authority dispositions, while the global loop is lighter. Whether standalone use keeps the full machinery or gains a lighter mode.
- How content selects the variants: the global routine's distinction by whether a change alters behavior, with instruction files counted as code, or the runtime's path-based split of documentation from code, and how lore and spec work fit in.
- The publication gate: it covers every push in every project, so moving it into the plugin needs the plugin wherever the user pushes. What stays in the global instructions, and what happens on a machine or host without the plugin.
- Whether the variant skills stay directly invocable, and what a plain `review` or `review-loop` request does afterwards.
- The amendments to current guidance stating that plain review-loop requests bypass the plugin. A sweep of tracked files on 2026-10-16 and 2026-10-17 for statements that plain `review` or `review-loop` requests stay outside the plugin found them in [WORKFLOW.md](../../WORKFLOW.md), this repository's [AGENTS.md](../../AGENTS.md), [the operating brief](../../internal/workflow.md), the revise-code and revise-spec skill descriptions, [the v3 feature](nightshift-v3.md) and [Review mode for someone else's implementation](review-mode.md), while [V3-MIGRATION.md](../../V3-MIGRATION.md) records it as a v3 migration decision; history entries and dated reports that also state it stay as written. [README.md](../../README.md) says a plain review request does not trigger the plugin and lists the variant skills, so it changes with the answer to the previous question. Repeat the sweep before amending.
- Relation to [Run-free revise](run-free-revise.md), whose staged, unstaged and commit-range capture a standalone revise of arbitrary changes needs and whose agreed list-only ending this would change. The [review model](../specs/review-model.md) currently sends worthwhile unfixed optional code findings to the standalone final report. This draft proposes triaging them before that report.
- Relation to records that build on the global routine, found on 2026-10-17 by searching feature records and specs for the user's review-loop routine or global review rules and keeping those that depend on them rather than only mention them: [Resumable reviewer and adversarial repair dialogue](resumable-reviewer-dialogue.md), whose spec adopts the user's own review-loop rule as its minimum; [Make resumed reviewers actually cheap](resumed-reviewer-cost.md), which weighs options against that floor; [Whole-backlog coherence audit](backlog-coherence-audit.md), which classifies the backlog as documentation under the user's global review rules; [Separate run-time guidance from reference material](runtime-guidance-separation.md), whose problem rests on the global split of instructions from documentation; [Independent documentation review](independent-documentation-review.md) and [its spec](../specs/independent-documentation-review.md), whose shipped docs and code classification follows the user's global review convention and whose review the global push gate accepts; and [Review mode for someone else's implementation](review-mode.md), which relies on plain review requests not activating the plugin.
- Relation to [Explain for a capable user who may not know the codebase](capable-user-explanations.md), whose v3 disposition applies follow-up triage in every phase and which also edits the operating brief.

Tracking does not authorize implementation.
