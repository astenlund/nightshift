# Weigh findings by consequence and recovery

## Outcome and authority

Reviewers, skeptics and the controller judge a confirmed finding by how serious its consequence is and whether the system or the user recovers from it without help, not only by whether its trigger is reachable. An accepted limitation is recorded as an acknowledgement, not as an edit to the reviewed text. This is the first slice of the feature "Calibrate finding severity by consequence and keep accepted limitations out of the reviewed text" in [FEATURES.md](../FEATURES.md). The user chose this slice on 2026-12-01 because it should survive [Nightshift-hosted pair review](../features/pair-review.md), whose fix-now or defer judgment needs the same criterion, while a runtime change to who owns a finding's severity would serve only the single-lead loop.

## Commitments

1. **The criterion.** A finding's weight rests on the harm that follows if it is not fixed. A harm that the system corrects on its own or that the user recovers from without help, such as a stale view that the next refresh or poll corrects or a confusing notification beside correct stored state, ranks far below a harm that leaves stored state permanently wrong or loses data. A reachable trigger is necessary for such a finding to matter, but it does not by itself make the finding serious.

2. **The severity rubric.** `SEVERITY_RUBRIC` in `internal/runtime/review.js` states the criterion: a defect whose only consequence is a harm the system or the user recovers from without help is minor.

3. **The skeptic.** The skeptic paragraph of the bundled default text in [the project review model](review-model.md#bundled-default-text), the bundled template `skills/init-backlog/templates/review.md` and the skeptic role prompt in `internal/runtime/review.js` ask the skeptic to judge how serious the consequence is and whether the system or the user recovers from it, beside reachability. The skeptic's `value` says when the finding's severity overstates or understates that consequence. The schema does not change.

4. **The controller's disposition.** The operating brief has the controller weigh the skeptic's judgment of consequence and recovery when it disposes a confirmed finding. An agreed commitment that requires the fix still decides the disposition, as the review model already provides. The runtime keeps routing closure by the severity that the raising reviewer recorded.

5. **Accepted limitations.** When the user accepts a limitation in place of a fix, the controller disposes the finding without an edit and records the acceptance as a narrowly scoped acknowledgement that later reviewers and skeptics receive. It edits the reviewed spec, code or documentation to describe the limitation only when the user asks for that edit. Every operating instruction that tells the controller how to settle a finding the user declines to fix says so in the same release.

6. **Findings about how an agent reads text.** When a finding's claimed consequence is that an agent misreads or ignores text meant for it to follow, such as a skill, a brief or a prompt, the skeptic describes a scenario instead of judging the claim by plausibility: the text with the section it sits in, the situation that triggers it, the question to ask and the reading that would confirm the defect. The whole instruction set goes in only when the claim is about how sections interact. The controller runs the scenario once with a fresh agent on the model that will read the text, which never sees the finding, and a fresh skeptic re-validates the finding with the saved transcript as evidence. A misreading confirms the finding, and the controller disposes it like any confirmed finding. A correct reading does not refute it: the controller defers it as a follow-up for a more rigorous trial, and that deferral resolves the finding for the gate. A finding that an agreed commitment requires is not deferred this way.

7. **This repository's copy.** [REVIEW.md](../REVIEW.md) matches the bundled template today and receives the same change, which the user approves with the template's wording.

## Boundaries

- The finding schema, the verdict schema, closure routing and status do not change. [Close minor repairs at the fresh gate](minor-repair-closure.md) keeps its rule that the raising reviewer's recorded severity decides closure.
- Whether the skeptic's severity should replace the reviewer's in the runtime stays open in the feature record, to be decided once pair review's default is settled.
- The scenario run is guidance that the controller carries out with a helper agent. A runtime probe that launches the agent and counts its tokens, and the rigorous trial that a deferred finding receives, are later work.
- How much hardening each part of an application needs, and whether a project declares it in its own threat model, stays open in the feature record.

## Acceptance evidence

- Deterministic tests assert that the rubric and the skeptic prompt carry the criterion. The template adjudication fixtures pass after `node tools/retired-guidance.js --write`, and the release manifest is regenerated.
- The release gate passes with one version increase.
- How a skeptic and a controller apply the criterion is model-owned behavior. Installed-host evidence on at least one host shows a skeptic's `value` weighing recovery for a finding whose only harm is recoverable, or the release notes mark that behavior provisional. The same applies to one scenario run for a finding about how an agent reads text.
- The prompt change moves the seeded-defect suite's review machinery hash, so a measured comparison needs a new budgeted run that the user sets. Without one, the release notes say that the effect on review cost is unmeasured.
