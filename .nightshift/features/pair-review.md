---
name: pair-review
description: A review mode run by the runtime in which two reviewers from different model families assess each change, cross-family skeptics test their findings, and the pair fixes what must be fixed in a worktree that the controller integrates, with a fresh pair for every round
metadata:
  type: feature
---

# Nightshift-hosted pair review

## Origin

On 2026-11-27 the user developed a review recipe by hand in a session outside any project and asked for it to be reported to this repository. The maintainer inbox report `2026-11-27-paired-review-loop-with-skeptics.md` described it. On 2026-11-28 the user ran the recipe by hand in this repository, over the tracking edits of delivery `49f1ed35` and later commits. Late on 2026-11-28 the user asked for a feature, in their words: "let's absorb the inbox report and write up a new feature for Nightshift-Hosted pair reviews. triage the open questions you posed, plus one more that I have about severity levels: should we drop the critical/important/minor classification and just let the reviewers judge what's worth fixing and what to defer? any deferred finding would still be saved as a follow-up for post-delivery triage." The controller's questions came from its reflection on the session's pair reviews. The user's answers at that triage, on 2026-11-28 and 2026-11-29, are under Decisions.

This feature supersedes [Dual strong review for critical work](dual-strong-review.md) and absorbs the Exploring draft "Two independent clean assessments in place of the final fresh pass", at the user's decision at the same triage. The section Carried from earlier entries keeps what still applies from both.

## The recipe as the user runs it by hand

The user's global instructions hold the hand-run recipe, in the rule for the trigger word "pair-review" and in a reference file beside them. One round has five steps:

1. **Review.** Two reviewers from different model families review the same change at the same time, each in a fresh context. Each reports findings only, each with a severity and a concrete case, and no fixes.
2. **Test.** A skeptic from the other model family tests each review's findings. It may refute a finding and may raise or lower a severity, and its severity counts.
3. **Propose.** When a critical or important finding survives, the two reviewers work out one proposal in alternating turns, after a coin flip picks who starts. Each turn either accepts the current proposal word for word or posts a complete new one with a reason for each difference. The conversation has a limit of eight turns.
4. **Summarize.** The controller gives the user a summary with a recommendation.
5. **Apply.** The controller applies what the user decides. Any applied edit starts the next round with new reviewers, and the loop ends when a round applies nothing.

For unattended runs the user decided on 2026-11-27: "for unattended, skip the propose step and just apply the recommendation. record deferred findings as a follow-up. this is how nightshift works today (unattended runs is only really a thing in nightshift)." Decision 4 below revises that for delivery runs.

## Evidence

- **2026-11-27, by hand on instruction text.** The inbox report records a parallel exchange between the two reviewers that needed merges by the controller, and an alternating exchange that converged in three turns. It records that the pair checked each other's fixes but never each other's findings, which led the user to add the skeptics. It records that the two model families rated differently: the Codex reviewer on Astra said "not clean" in all seven of its first assessments, and the Claude reviewer on Fable said "clean" in four of six, often on the same text. Six skeptics refuted 19 of 38 findings. In a case study on the recipe's own conventions, a reviewer with a shell caught an invalid option, and a reviewer showed that a fix did not work. A controller brief that made the user's decision stronger than the approved text caused a critical finding. Two rounds used about 1.9 million input tokens in Claude sessions, for 3.80 USD as the CLI reported it, and about 3.5 million in Codex sessions.
- **2026-11-28, by hand in this repository.** Six rounds ran on tracking prose, with Opus on Claude Code and Sol on Codex as reviewers. In one round, Opus called a commit clean and rated a passage minor that Sol rated important, and the Opus skeptic confirmed it as important with a stronger case. With one reviewer that commit would have passed clean. In that round's four-turn conversation, the reviewers corrected wording that the controller, the author, would have kept. In rounds 4 to 6 no skeptic raised the severity of a minor finding, and skeptics refuted several findings that did not describe a real problem. The token totals of the first five rounds, summed from the agents' output files, were about 17.1, 8.1, 6.8, 7.1 and 3.1 million. The tally uses Claude's per-invocation token usage and Codex's cumulative token usage for each turn. The totals are upper bounds because the tally counts earlier Codex usage again when a reviewer resumes. In round 4 the controller misquoted its own message in a brief and corrected the quotation before dispatch, and it once flipped the coin before writing down which result meant which reviewer. Outside the pair review, the requirements that the controller wrote for the run's closing review paraphrased the user's triage option, and the paraphrase drew a false important finding. Every Codex dispatch warned that the combined instructions exceed its `project_doc_max_bytes` setting. Nobody checked whether a Codex reviewer lost part of the repository's instructions as a result.
- **2026-10-03, the hand-run trial of dual review.** [Dual strong review for critical work](dual-strong-review.md#first-trial) records it: in the first pass, a single Fable review would have passed two important findings that Astra raised, and one important finding rested partly on a brief that paraphrased an agreed decision more broadly than the user agreed it.
- **What no run has tried.** Nobody has run the recipe on code, compared it with the single-lead loop on the same change, or run an agent with the reviewed text loaded.

## Decisions

The user decided these at the triage of 2026-11-28 to 29. The quoted option texts are the ones the user chose.

1. **No severity levels in pair mode.** The user chose "Drop, judge fix/defer": "Reviewers judge fix now or defer, with a reason. The skeptic can overturn it. A round is clean when no fix-now finding survives. Deferred findings become follow-ups. Required obligations still can't be deferred." So each finding carries the reviewer's judgment, fix now or defer, with its reason, and the skeptic's judgment counts where the two differ. A finding that an agreed commitment requires is never deferred, whatever the reviewer judges, as the runtime's controller-owned obligation classification already enforces. The controller treats confirmed observations outside the agreed scope or excluded by the effective review model as advisory, as the [project review model](../specs/review-model.md#effective-model-for-a-review) requires. The single-lead loop keeps its severities.
2. **One entry owns review by two reviewers.** The user chose "Supersede and absorb": "New feature record for pair review. Dual strong review moves to superseded, with its settled answers and 2026-10-03 evidence carried into the new record. The Exploring draft folds into it. One entry owns two-reviewer review."
3. **Opt-in first, then a decision on the default.** The user chose "Staged: opt-in, then decide": "First release: you turn it on at agreement, and the readback may propose it. Receipts record cost and catches per role. You decide on making it the default from that evidence." At the triage of delivery `49f1ed35` on 2026-11-28 the user had said they "aim to switch over to something similar to the new pair review workflow".
4. **The pair fixes in a worktree, and the controller integrates.** The user first said: "not sure about the "controller repairs" bit, that takes some more pondering. I've only used pair reviews for specs so far, where the reviewers made the changes in a draft that the controller then just applied." Then: "how about handing the reviewers a worktree for code? the controller would integrate it afterwards". Then: "I think a code review should start with one assessment from each reviewer, both passing through a skeptic. if there are any must-fix findings, the controller creates the worktree and flips the coin. reviewer A then makes its fixes and commits. choices can be explained in the commit messages. the controller then hands the baton to reviewer B, who assesses A's fixes and makes any tweaks. when a reviewer is happy, it reports back to the controller. I'd build as much of this machinery as possible into the runtime." The user's "must-fix" findings are the fix-now findings of decision 1. On the first turn, reviewer A fixes the surviving fix-now findings from both assessments. Each assessment passes through a skeptic even when its report contains only deferred findings. The user then agreed to all six of the controller's suggestions for the details:
   - The reviewers alternate until one of them commits nothing and reports that it is happy. The limit is eight turns, and differences left at the limit become follow-ups for triage while the work that depends on them waits.
   - Integration starts a fresh round with new reviewers, since the pair is no longer independent of its own fixes.
   - Where a finding reports misbehavior, reviewer A commits the failing check separately, before the fix. The controller integrates in two steps, recording the failure and then the pass on the project, so the reproduction evidence comes from the project and not from the worktree.
   - The reviewers' commits stay in the worktree. The runtime saves their messages with the round as the record of their choices, and the controller integrates the result as commits that follow the project's conventions.
   - Documentation and spec reviews use the same worktree path.
   - Confinement of a reviewer that has write access and a shell stays an open question, together with dependency setup and conflicts with other tasks.

   This revises the 2026-11-27 decision to skip the Propose step in unattended runs: in a delivery run, the pair's turns in the worktree take the place of that step.
5. **The runtime owns the procedure.** Under the user's "I'd build as much of this machinery as possible into the runtime", the runtime creates the worktree, flips the coin and records the result, hands over the baton and counts the turns.
6. **The runtime builds the decisions and acknowledgements in every brief.** The user chose "Runtime builds them": "The brief's decisions and acknowledgements come verbatim from recorded state. The controller adds context only. Decisions made only in chat get recorded verbatim before they reach a brief." The evidence is four occasions on which a controller's paraphrase or misquote reached a brief, or nearly did: the 2026-10-03 trial, the 2026-11-27 case study, the closing review of delivery `49f1ed35`, and a brief in the 2026-11-28 pair review that the controller corrected before dispatch.

## The user's rationale

On 2026-11-29 the controller proposed recording the rationale, and the user agreed: "yes, that might be useful if we ever redesign this in the future". The user's view, in their words: "my gut feel after observing hundreds of review sessions in various formats:"

- "two agents from different model families working together can come up with a better solution than one agent can"
- "two agents collaborating is better than one agent producing and another agent reviewing"
- "this will likely result in fewer unhandled edge cases; when one agent repairs another agent's findings, the fixes tend to be narrow and shallow, quite often missing a similar case right next to it"
- "token spend will be somewhat high, but convergence will be fast"
- "a more nuanced decision can be made as to which minor findings to fix and which ones to defer"

The user then refined the second and third points and clarified the fourth: "2 and 3 might be more about nuance as a result of continuity that's not anchored to a single agent." and "when i said fast convergence, i meant in terms of wall-clock time, not number of turns. this workflow seems to have quicker turnarounds than the regular review loops do." The controller's reading, which the user's question invited: the single-lead loop either keeps continuity anchored in one agent, as in a resumed reviewer that sees the change through its own finding, or loses continuity when a fixer or a fresh reviewer starts from a finding's text alone, while the pair keeps two contexts alive across the repair that correct each other. Nobody has measured any of these points.

## Carried from earlier entries

From [Dual strong review for critical work](dual-strong-review.md), the answers that still apply, which the user settled on 2026-10-03 and 2026-10-04:

- Two reviewers of the same model, each in a fresh context, are an acceptable fallback when a second model family is not available.
- Each skeptic starts as soon as the review it tests arrives. When both reviews are in, the controller combines their findings into one set. Every affected surface and its evidence is kept, and the set records which reviewer raised each finding. A finding that both reviewers raised is a stronger signal to check, not proof, so it still gets its skeptic.
- In a handed-over run the mode stays as agreed. The controller never turns it on by itself, and it records in the morning report any recommendation to use it. In an attended run, the controller may propose switching modes after the run starts, and the user decides.
- When implementation of this feature starts, ask the user whether to enable the mode for all Nightshift work in this project through the project-local AGENTS.md, as the user directed on 2026-10-04. Decision 3 does not say whether such a project setting may come before the receipts give their evidence on the default, so that question also covers the timing.

The pair review gate requires a fresh round with two complete assessments, all required skeptic verdicts and no surviving fix-now findings. Both reviews and all required skeptic verdicts must arrive before the pair starts repairs in the worktree.

From the Exploring draft "Two independent clean assessments in place of the final fresh pass", which the user raised on 2026-11-27: "reframe the fresh assessment rule to say that changes to spec/code/docs need a clean assessment from two independent reviewers. this would allow a potentially faster workflow where two reviewers are running in parallel, without the need for a final fresh assessment at the end. the current review workflow would still satisfy the new rule." The user then clarified: "what i have in mind is reviewer a grading the fix of a finding that originally came from reviewer b, and vice versa. this avoids the failure case that we're protecting from with the current rules: the reviewer won't be colored by its own thinking." Under Decision 4, A fixes findings from both reviewers, and B then checks those fixes, including the fixes for findings that B raised. For those findings the turns do not give the cross-grading that the user described. The fresh pair after integration assesses every fix independently of the reviewers who wrote or checked it. The draft recorded one figure that bears on the measurement in decision 3: the fortnight script's first run, on 2026-10-20, found a critical or important finding in the fresh review after 26 of the 73 resumed reviews that confirmed a closure, without saying whether the resumed reviewer's anchoring or its familiarity with the change caused those misses.

## Open questions

- **Approval before integration.** Decision 4 sends every kind of review through the worktree. The user has not decided whether the controller asks for approval of the pair's result before it integrates, in a run where the user is present.

- **Confinement.** A reviewer in the worktree needs write access and a shell. In the 2026-11-27 case study, a reviewer argued that a copy of the working directory does not confine a shell, because a test can write to an absolute path. Whether Codex's workspace-write sandbox confines writes on Windows is unchecked, and for Claude Code, confinement would rest on permission rules.
- **Dependencies.** A new worktree has no installed dependencies. The maintainer inbox report `2026-11-20-private-probe-copy-lacks-node-modules.md` records the same gap for a private probe copy.
- **Drift.** In a delivery run other tasks can change the project while the pair works, so integration can conflict with the worktree's base. The controller needs a rule, such as rebasing and rerunning the checks, or returning the fix to the pair.
- **The skeptic's repair approach.** Today a skeptic gives the approach that a repair would take for each finding it confirms. Whether it still does so when the pair writes the fix is undecided.
- **Cost.** In the 2026-11-27 case study, the Codex reviewer used two to three times as many input tokens as the Claude reviewer. The controller suspected that shell reads caused more model calls. The case study did not test that explanation. Decision 3 calls for receipts to record costs by role.
- **What decides the default.** Decision 3 leaves the evidence for making pair mode the default to the receipts. The user's rationale points to wall-clock time to a clean result, beside the tokens and rounds that a change needs until it is clean, as the measures to compare with the single-lead loop. How to distinguish the effect of familiarity with the change from the effect of checking a fix for one's own finding remains open.
- **Host surface.** A Claude reviewer limited to reading tools can still call MCP servers. The user's output style reached one Claude reviewer's report. Codex warns that the combined instructions exceed `project_doc_max_bytes`.
- **The controller's context.** The controller reads every review, skeptic report and turn. The 2026-11-27 report names a coordinator agent as a later refinement.

## Relations

- [Run several review dispatches at once](../FEATURES.md#run-several-review-dispatches-at-once), an Exploring draft, leaves open the concurrent dispatches on one target that the assessment step needs.
- The maintainer inbox report `2026-11-27-pairing-for-spec-writing-and-implementation.md` raises pairing two agents for spec writing and implementation. Decision 4 brings this feature close to that idea for repairs.
- The relations that [Dual strong review for critical work](dual-strong-review.md) listed carry over as prose: [Initial reviewer selection](initial-reviewer-selection.md), [User-configurable model policy file](model-policy-file.md), [Degraded assessment mode](degraded-assessment-mode.md), [Dispatch reviewer peers and return their evidence to the lead](reviewer-peer-dispatch.md) and [Controller-run experiments](controller-run-experiments.md).

## Before implementation

The runtime gate reads one lead assessment per task today, and pair mode changes the review gate, the finding schema, the dispatch of reviewers and skeptics, and the repair path. Settle the design in a concise governing spec in `.nightshift/specs`, resolving the open questions above that the first release needs. The change rides with a plugin version increase and fixture tests, and the start of the work decides between a budgeted installed-host check and deterministic evidence only. Tracking and readiness do not authorize implementation.
