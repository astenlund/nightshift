# Pair review benchmark

Status: draft parameters, agreed with the user in chat on 2026-12-02. This draft has not been reviewed, and the open decisions at the end are not settled. It is the start of the second version of the suite that [the seeded-defect suite spec](seeded-defect-suite.md) anticipates, and it serves the decision that [Nightshift-hosted pair review](../features/pair-review.md) leaves to evidence: whether pair review should replace the single-lead loop.

## Question and hypotheses

The benchmark compares two ways of reviewing a change until it is clean: the single-lead loop that Nightshift runs today (arm A) and the pair review recipe that the user has run by hand (arm B). The user's reasoning for pair review gives three hypotheses:

- **Diversity.** Two reviewers from different model families each assess the change on their own, so neither is anchored to the other, and they then work out the fixes together.
- **Continuity.** The reviewer that raised a finding helps fix it.
- **Blind spots.** The controller, which wrote the change, does not write the fixes. It checks the result after the pair finishes, so it can still catch gaps or misunderstandings.

The user predicts that arm B produces better fixes, takes fewer turns and less wall-clock time, and spends slightly more tokens because every round starts with two assessments. The benchmark states each prediction as a measurable comparison before any case runs, so that the result can confirm or refute the reasoning, not only pick a winner.

Two known differences between the arms could produce the predicted result without the three hypotheses. Arm B ends a round as clean under its own rule, and in arm B the skeptic's severity replaces the reviewer's, while in arm A the reviewer's severity still decides routing. The benchmark records each arm's deferrals and severity changes, so that a reader can see whether the stop rule rather than the shape of the loop explains a difference.

## Arms

Both arms run outside the Nightshift runtime, so that friction from the runtime, such as stale-evidence refusals and Stop hook text, affects neither arm. Both arms use the same two model families: Sol on Codex and Opus on Claude Code. GLM is left out, because it is admitted as a lead only and cannot take both sides of a pair. In both arms the controller is a fresh agent on Opus that is given only its arm's procedure and the decision policy below. No role runs at max reasoning effort.

**Arm A: the single-lead loop.** A fresh Sol lead assesses the change with the prompt, schema, lens, severity rubric and review model that `buildPrompt` in `internal/runtime/review.js` builds, as the suite already does. A fresh Opus skeptic validates every finding. The controller disposes of each validated finding and repairs those it implements. It then resumes the raising reviewer to close each repaired critical or important finding. A batch that repaired only minor findings goes straight to the fresh gate, as 3.3.45 provides, and the skeptic judges consequence and recovery, as 3.3.47 provides. A fresh lead then assesses the result. The case is clean when a fresh lead's first assessment has no critical or important finding that survives its skeptic.

**Arm B: the pair recipe.** The arm follows the recipe in the user's reference file for pair review, on the version of 2026-12-02. A Sol reviewer and an Opus reviewer each assess the change in a fresh context, and each reviewer's findings go to a skeptic from the other family. When a critical or important finding survives, the two reviewers take alternating turns, starting with the reviewer a coin flip picks, until one turn accepts the other's complete proposal word for word or the pair reaches eight turns. A proposal quotes the exact current text and gives the exact new text. The controller applies the accepted proposal, runs the checks and reviews the result, and every round after an applied edit uses new reviewers. The case is clean when a round has no critical or important finding that survives its skeptics.

## Decision policy

In a real run, the user makes some decisions that a benchmark cannot wait for. Both arms apply the same written policy in place of the user, and record every decision the policy makes:

- Fix every finding that a surviving critical or important severity, or an agreed commitment, makes required.
- Defer every optional minor finding.
- Where a fix depends on a choice that only the user could make, choose the option that changes least.
- Record every point that would have gone to the user, with the policy's answer.

## Cases

The cases are review cycles that took several rounds in real deliveries. They are mined from the run stores and Git history of projects that use Nightshift. The mining is read-only and spends no model tokens. A case qualifies when:

- its change is in the code category, preferably software source code, which no pair review run has tested;
- the historical loop took between three and eight fresh assessments of that kind;
- the state that the first fresh assessment reviewed can be rebuilt, either because it matches a commit or because the runtime's input cache still holds it; and
- its change is small among the qualifying cases, since fixture size dominates cost.

The benchmark uses six to eight cases, at most one of them from this repository, because its changes are heavy on instruction prose.

Each case is replayed from its first reviewed state in a fresh directory with no Git history after that state. A worktree is not enough, because it shares the project's object database, and a reviewer that can run Git could read the later fix.

## Truth and grading

A case's known defects are the historical findings that a skeptic confirmed and that the historical run repaired or the user kept as required. Refuted and deferred historical findings are not known defects. Because this truth comes from the historical loop, which had the shape of arm A, it favors arm A on recall. The maintainer therefore adjudicates by hand every finding of either arm that matches no known defect, and an adjudicated true finding counts for the arm that raised it. No model grades either arm.

## Measures

Each arm runs each case twice, because repairs are model-owned and vary between runs.

- Fresh rounds to clean, and fix turns within a round.
- Wall-clock time from the first dispatch to the clean verdict.
- Tokens to clean, by role, read from each host's native event files.
- Known defects still present at the clean verdict.
- Regressions that a repair introduced and a later round caught.
- Fixes outside the agreed scope, and fixes of findings that were not defects.
- Deferrals and severity changes, by arm.
- For arm B, the attribution that tests the hypotheses: findings that only one family raised, changes that the second reviewer made to the first reviewer's proposal, and gaps that only the controller's check caught.

A case that reaches the round cap without a clean verdict is recorded as not converged, with its measures at the cap.

## Later confirmation

Once Nightshift hosts pair review, both arms run again inside Nightshift on a subset of the cases. That run measures what the runtime adds to each arm and informs the decision on the default.

## Open decisions

- **The form of arm B's fixes.** The recipe has the reviewers propose exact text for the controller to apply. The hosted design has them commit in a worktree. The draft uses the recipe, which is what the user has tested; the hosted form would wait for the confirmation run.
- **The eight-turn limit in arm B.** At the limit the recipe hands the remaining differences to the user. A proposed policy: apply nothing for the findings still in dispute and count them as not fixed, so that a real defect among them shows as an escape.
- **The round cap.** A proposed cap is eight fresh rounds per arm and case.
- **The same-family ablation.** An optional arm B with two reviewers from one family would show whether the second family earns its place.
- **The criteria for a settled result.** What margin on which measures would settle the question, stated before any case runs.
- **The budget.** An explicit aggregate token cap. The estimate of 30M to 100M tokens is unmeasured until the first case's cost is known.
