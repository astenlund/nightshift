clean

No critical or important finding. Every repair closes its finding. I raise two new minor findings, F10 and F11, both in text that the repairs added.

## Repairs

- **F1 (stale recorded wait): closed.** Commitment 10 now limits a wait to the case where "it is the last thing that the controller recorded before that turn ends", and the Continuation acceptance line adds "So does a turn in which the controller recorded other steps after the wait." The case that I described now draws a reminder. The repair is one clause and one test line, which is as small as it could be.
- **F2 (WORKFLOW.md and the sweep): closed.** The section, now "Earlier text", names the scope of the search (the specs, VISION.md, WORKFLOW.md, the operating brief, the skills, the references and the backlog) and its criterion ("every operation, record and rule that the cut deletes or changes"). It also states that the acknowledgement "no longer waits for a continuation outcome on Claude Code". The rename of the heading breaks no link: I searched `.nightshift` for links into `store-v4-cut.md`, and all six point at anchors of the feature record (`#decisions`, `#after-the-cut`, `#carried-fixes`).
- **F3: skipped by the user's decision.** I treat it as settled.
- **F4 (`/clear` fallback): closed.** Commitment 12 now says that, if the live test fails, "the notice ships without it and names only `/resume`, and the suite's case for an unfinished previous run covers only that notice." The acceptance line itself still reads unconditionally, but the commitment governs it, so nothing is left open. I accept the skeptic's refutation of the ordering part.
- **F5 (busy store): closed, with a new wording problem.** The hook now retries and then "gives an ordinary reminder", and the acceptance line requires a reminder when the store stays busy. An empty reply no longer satisfies the text. See F10 for what the new sentence gets wrong.
- **F6: refuted.** I accept the refutation. `tools/` is outside the shipped payload, so the tool can read old history without the v4 runtime carrying that code.
- **F7 (backlog entries): closed.** "Earlier text" now commits the delivery to update "each backlog entry that rests on deleted machinery", which is the property and not a list.
- **F8 (missing acceptance lines): closed.** The old-store line adds "A new review context waits for the decision as a handover does, and Ready shows the list", and the Releases line adds "With the plugin disabled, the registered hooks do nothing."
- **F9 (feature record): closed.** The record's Scope now names the operation leases and the check for a disabled plugin. The entry in `C:/Git/nightshift/.nightshift/FEATURES.md` (line 421) now says that the store "reads an older store only to report what it left unfinished" and that `close` and `close-manifest` survive, which also closes the skeptic's extra point about the index.

## Where a repair added more than it needed

Only the F5 repair did. The finding asked what the hook does when the store is busy. The answer "tries again, then reminds" was enough. The added clause "which counts toward the cap" brings a second rule into the sentence and causes F10. The other repairs are a clause or a line each, and the "Earlier text" rewrite replaces a list of specs with a property, which is a net simplification.

## New findings

### F10 (minor). The busy-store sentence contradicts itself and names the wrong failure

Passage, commitment 10: "A store that is briefly busy never ends continuation: the hook tries again, and if it still cannot read the store, it gives an ordinary reminder, which counts toward the cap."

Two problems, both in the repaired sentence.

First, the sentence says that a busy store "never ends continuation" and then that each such reminder "counts toward the cap". Case: a controller's background script holds the project write lock across three turn ends with no new recorded step, which is the FeatherPod case in `C:/Git/nightshift/.nightshift/BUGS.md` line 543 repeated three times. The third reminder reaches the cap of commitment 8, and continuation ends while the store is busy. An implementer cannot tell which half governs, and the bug's request ("treat a transient ownership-busy read as pending rather than as a reason to stop", line 549) is met only by the first half.

Second, the failure in the bug is not a failed read. In `C:/Git/nightshift/internal/runtime/hook.js` the state is read at line 89 without the lock, and the refusal comes from the reminder write at line 110, which takes the project write lock in `transaction` (`C:/Git/nightshift/internal/runtime/store.js` line 177). That lock does not wait (`C:/Git/nightshift/internal/unwrap-lock.js` line 94, `busy_timeout=0`). So the real case is a store that can be read while the count cannot be written. The sentence as written covers a store that cannot be read, and for that store an "ordinary reminder" is not possible, because an ordinary reminder prints the run's state. It also requires the count to be written at the moment when the write is what fails. The acceptance line ("With a store that stays busy, a turn that ends while work remains still draws a reminder") already assumes that the hook could read the state, so it and the commitment describe different failures.

Consequence if left: an implementer either cannot meet the sentence literally or picks one half. The outcome is at worst today's behavior for a store that is busy three times in a row, so minor.

### F11 (minor). "The last thing that the controller recorded" has no stated test, and the obvious one voids valid waits

Passage, commitment 10: "A recorded wait covers the next end of a turn and nothing after it, and only when it is the last thing that the controller recorded before that turn ends". Also: "Neither recording a wait nor using it up writes a revision."

Case: the controller records a wait for the user's answer while a background dispatch is still running, and then ends its turn. The worker's result arrives and advances the revision, as commitment 9 keeps ("A worker's registration, result and end still do"). The wait itself lives outside the revisioned state, so the natural way to tell whether it is the latest record is to compare the revision at which it was recorded with the current one. That comparison voids the wait on the worker's write, the hook prints the run's state into the dialog, and the Exploring draft that commitment 10 claims to settle ("Hold a mid-run dialog without repeated continuation text", `C:/Git/nightshift/.nightshift/FEATURES.md` line 655) is back. The text says "the controller recorded", so the commitment is right as written, but the acceptance line ("a turn in which the controller recorded other steps after the wait") has no counterpart for a step that someone other than the controller recorded after the wait. An implementation that voids the wait on any later revision passes the suite.

Consequence if left: repeated continuation text during a dialog in runs with background workers. Recoverable and visible, so minor. One more acceptance clause would close it; no new machinery is needed.

## Reassessment of the rest

I read the whole spec again at HEAD (commit `4bf3a995`). Outside commitments 10 and 12, the "Earlier text" section and the three acceptance lines, the text is unchanged from the version that I reviewed, and I found nothing new in it. Two observations that I do not raise as findings:

- "Earlier text" has the delivery search VISION.md and then "brings the operating text into line". VISION.md line 34 says that durable run records belong in `.nightshift` and that migration from `.claude` preserves recoverable work, which commitment 1 changes for run stores by the user's decision. Whether VISION.md counts as "operating text" that the delivery edits is not said. The user owns that file, and the acknowledged decision covers the choice, so I leave it as an observation.
- "Entries this cut settles" still lists entries, and "Earlier text" now states the property for the backlog. The two agree, so nothing conflicts.

## What I could not check

- Whether the suite can produce "With the plugin disabled, the registered hooks do nothing" through the public operations alone. The enablement check calls the host's own command line, so the suite needs a stand-in host. I did not read how the existing release tests supply one.
- Host behavior behind commitments 11, 12 and 15, as in my first report: `/clear`, `/resume`, background sessions, whether an open session loads newly registered hooks, and Codex hook trust.
- I ran no code. The skeptic's in-memory probe of the Stop handler is the only execution evidence, and I read its report but did not repeat it.
- I did not reread the other earlier specs or the worklist for this pass, since the repairs did not touch what they govern.
- One command of mine searched `.nightshift` with a recursive grep that also read the run folder and ran for two minutes. It only read files, and I repeated the search over Markdown files alone for the result above.
