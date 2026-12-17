# Brief: review of the store v4 cut spec

You are an independent, read-only reviewer with fresh context. Change nothing in the repository. Report findings only, without proposing wording.

## Scope

The whole spec `.nightshift/specs/store-v4-cut.md` in C:/Git/nightshift, and its agreement with its feature record `.nightshift/features/store-v4-cut.md`. Everything else is context.

Read `C:/Users/asten/AGENTS.md` first for conventions. The rules that bear on this task are: what a design spec carries, the rule on states that something real can produce, stating an invariant once, checking claims against their source, and the rule that an absence needs a search over a stated scope.

## Governing requirement

The user wants one breaking release that mostly removes code: it replaces the run store, deletes machinery that defends against a threat nobody observed, and reduces the release system to what keeps a run's code alive. The user agreed on 2026-12-16 to:

- moving out of the cut: the open run (reopening, adding tasks, a defect returning as a repair), the redesign of the three condition classes, one assessment over several sibling tasks, and settling closing changes that cannot be established;
- old stores: v4 reads an old store without changing it and reports what is left; the user finishes it on 3.3.x before upgrading, or decides to leave it;
- ending support for sessions bound to 3.3.x: the user finishes runs and restarts sessions before upgrading;
- an adopter running the run's own release, since old copies stay on disk;
- leaving Codex hook registration in `hooks.json` out;
- recording hook events per session and checking for the event that should have happened, with status saying "confirmed" or "unconfirmed" and never refusing work;
- including the recovery after `/clear`, with a live test first, on the condition that it confirms that adoption is refused today and that one process never keeps two sessions able to act;
- an acceptance suite, approved by the user before any code is deleted, with a differential test against 3.3.58.

The readback the user agreed also proposed: a new store file; compact history from the start and deletion of `compact-history`; saving a settled verdict when a run completes or closes, and a pass that always keeps at least one verdict; that a body over 64 MiB never makes a finished delivery unavailable; relying on state, history digests and triggers without provenance; that `close` can settle a record with unreadable evidence on the user's decision; the reminder cap in an unrevisioned record that only new receipts, checks on changed inputs and task transitions restore; worker progress ticks outside the revisioned state; keeping the copy, bootstrap, locator, hook registration, session lookup, operation leases and process checks; hook text that stays identical across releases; never deleting copies automatically; and a launcher that reports real refusal codes.

Earlier decisions are in the feature record and in the worklist `.nightshift/reports/assessment-worklist-20261018.md`, under Step 5, Remove 1, 2 and 4 and Add 12. `VISION.md`, `WORKFLOW.md` and `.nightshift/REVIEW.md` govern throughout.

## Acknowledgements

These points are settled. Do not raise them again without new evidence. Each covers only the choice it names, so how the spec carries the choice out is still yours to review.

Decided by the user on 2026-12-16, besides the agreements above:

- v4 checks the old store at every handover and asks again only about work that no decision covers. Old sessions get no message, and nothing serializes 3.3.x writers and v4.
- The list of unfinished work holds only what the old store states directly. A completed delivery that 3.3.x holds back by judgment is not listed.
- Every recorded step that restores reminders today keeps doing so.
- `close` and operations on a finished run use the installed release.
- Run stores in `.claude/runs` stay where they are.
- Status says "confirmed" only after the owning session's first Stop event. The runtime cannot detect a hook that stops working later.
- The recorded wait of commitment 10, and commitment 20, are agreed.

Decided by the user on 2026-12-17:

- On Claude Code, the controller no longer records a continuation outcome and the runtime no longer refuses work without one. Codex keeps the step for its native goal.

Settled in repairs, as intentional choices:

- A recorded wait covers one end of a turn, and only as the last thing that the controller recorded before it. A controller that still waits records it again.
- The Stop hook reads the run and counts its reminders without the project's write lock.
- Commitment 8 names no list of steps. It keeps the kinds that 3.3.58 credits.

Refuted by a skeptic in an earlier round:

- That the installed-host check can strand the delivering run. Commitment 20 places installation after that run completes, and a separate profile is possible.
- That commitment 8 keeps the accounting that commitment 4 deletes. Only the kinds of step carry over, and the suite tests each.
- That the acceptance line on evidence reads cannot be produced. The suite can observe reads separately, as `tests/fixtures/creation-budget.cjs` does.
- That commitment 2 leaves open what a decision covers. It lists follow-ups separately and requires later work to be reported.
- That commitment 16 is unclear about a complete run that still owes its report or triage. The run is finished, so the installed release handles it.
- That the suite cannot show a file that disappears during the launcher's check. It can call the public launcher with a controlled fault.
- That the retry answer for a busy old store is unneeded.
- That `tools/fortnight.js` forces the v4 runtime to read old history. The tool is outside the shipped payload and can read it itself.

Skipped by the user on 2026-12-17:

- That a host with an older v4 release may handle a finished run that a later v4 release created. The first v4 release produces no record that an older one cannot handle.

## Evidence

- The code at HEAD, under `internal/runtime` and `internal/releases`, with `internal/setup.js`, `hooks/`, `skills/ready/ready.js`, `tools/` and `tests/`.
- Two investigators' maps, `.tmp/step5-912dcd4d/store-map.md` and `.tmp/step5-912dcd4d/release-map.md`. They are accounts of the code, not evidence for it. Check a claim that matters against the code itself.
- The bugs and drafts that the spec says it settles, in `.nightshift/BUGS.md` and `.nightshift/FEATURES.md`.

## What to look for

- A commitment that contradicts another commitment, an agreed decision, the vision or a spec that stays in force.
- A commitment that the code or a host makes impossible, or that leaves a project, run or session in a state with no way forward. Include the order of the upgrade, two hosts that upgrade at different times, and a session that is open during it.
- Surviving behavior that the cut would remove without saying so.
- A missing commitment whose absence lets an implementer deliver the wrong outcome. Detail that the implementation can settle is not a finding.
- Acceptance evidence that cannot show what its commitment promises, or that cannot be produced.
- An entry the spec claims to settle but would leave partly unsolved.
- Machinery that the spec adds without need. The user prefers removing to adding.

A finding needs a quoted passage and a concrete case that ordinary use can produce. A state that needs someone to tamper with what the project owns is out of scope.

## Severities

- Critical: the spec fails the requirement or would cause clear harm, such as lost work.
- Important: following the spec would probably deliver a wrong outcome, or a project or run would be stuck in a situation that occurs in practice.
- Minor: an improvement that the spec works without.

Let the consequence of leaving a finding unfixed set its severity.

## Report

First line: "clean" if there is no critical or important finding, otherwise "not clean". Then the findings, most severe first, each with an id (F1, F2 and so on), a severity, the quoted passage, the concrete case, and the evidence with file and line. End with what you could not check. Keep it under 2,500 words.
