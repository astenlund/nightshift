# Cut the run store to version 4 and reduce the release system

## Outcome and authority

One breaking release replaces the run store with version 4, deletes the machinery that defended the old store against a threat nobody observed, and reduces the retained-release system to what keeps a run's code alive. Afterwards a project starts with a new, small store, a session is never refused because of hook generations or activations, and the runtime no longer carries code for records of earlier stores beyond reading what they left unfinished.

This is step 5 of [the assessment worklist](../reports/assessment-worklist-20261018.md), covering Remove 1, 2 and 4 and Add 12. [The feature record](../features/store-v4-cut.md) holds the earlier decisions. The user agreed the commitments below on 2026-12-16, in answer to a readback that rested on two read-only investigations of the code at commit `23644655`. Three parts were added while the spec was written and await the user's agreement: the recorded wait in commitment 10, the message to an old session in commitment 17, and commitment 20.

Two terms recur. An old store is a run store of version 1, 2 or 3, for deliveries or for review contexts. An old session is a host session bound to a 3.3.x release.

## Commitments

### The store

1. **A new file beside the old one.** Version 4 covers both the delivery store and the review store, and each gets a new file name. No v4 operation writes, renames or deletes an old store or the files that an interrupted compaction left beside it.

2. **Unfinished work in an old store is reported, then settled by the user.** v4 opens an old store only to read it, and only to list what it left unfinished: runs marked running, stopped or held, open review contexts, undelivered reports and pending follow-ups. Ready shows this list. The first v4 handover in the project waits while the list is not empty, until the user decides to leave the listed work. The runtime records that decision, with the user's words and the list it covered, in the v4 store, and does not ask again. An old store that cannot be read, or whose files show an interrupted compaction, is reported in the same way and settled by the same decision, so a handover never starts as if the project had no history. A settled run in an old store does not reopen, and a defect found in its work goes to a new run.

3. **History is compact from the start.** The v4 store keeps every revision's kind, time and exact text as today's version 3 store does. The `compact-history` action, its offers in Ready and its leftover handling are deleted.

4. **What goes.** The reminder accounting, the provenance records, the discharge capabilities, and the retirement and migration of legacy records are deleted with their tables. Code that surviving modules use from those files moves to a surviving owner. `close` and `close-manifest` stay, behind a small administrative entry.

5. **The creation gate judges a record once.** When a run completes or closes, and when later closing work changes a completed run, the same write saves the gate's verdict on it. A handover therefore reads saved verdicts, and its work follows what changed since the last one. Where a verdict is missing, each pass keeps at least one, so repeated attempts always advance, and no project can reach a state from which neither a handover nor a close is possible.

6. **What the gate relies on.** The gate accepts a record on the agreement between its current state and its latest history row, the history's digests and the triggers that freeze judged rows. It no longer tries to detect a controller that rewrites its own saved state, which the project's review model places outside the threat model.

7. **Large or lost evidence does not lock a project.** A stored body of any size that a judgment does not read never makes a finished delivery unavailable. When evidence that a record references cannot be read, `close` can still settle the record on the user's recorded decision, and the closed record says which evidence was lost.

### Continuation

8. **The reminder cap writes no revision.** The Stop hook still stops after three reminders without progress. The count lives outside the revisioned state, so a reminder never makes a request stale. A new review receipt, a check on changed inputs or a task transition restores the reminders, and repeating an identical check does not.

9. **Progress ticks write no revision either.** A worker's progress reports no longer advance the run's revision. A worker's registration, result and end still do.

10. **Waiting is not a lack of progress.** A store that is briefly busy counts as pending and never ends continuation. The controller can record that the run waits for the user's answer or for work that the runtime cannot observe, such as an in-host subagent. While the wait stands, the hook lets turns end without reminders and without printing the run's state. The wait ends by itself when the owner next works on the run, so it cannot stay on by accident, and ending it needs neither the user's authority nor a new continuation record.

11. **Evidence that the Stop hook protects a run.** Hook events are recorded per session, outside the revisioned state. Before a session's first claim on a run, a SessionStart event for that session is expected, and between its claims in successive turns, a Stop event. Status says "confirmed" when the expected event is there and "unconfirmed" when it is not. "Unconfirmed" is a warning with a way forward and never refuses work, because an interrupted turn also leaves no Stop event.

12. **A run survives `/clear`.** On Claude Code, the notice and the takeover agreed in [the recovery after /clear](../features/stalled-owner-recovery.md#the-same-case-after-clear-on-claude-code) ship with this release. A live test of `/clear` comes first. It must show that adoption is refused today and that one Claude Code process never keeps two sessions able to act. If it does not, the takeover returns to the user before it is built, and the notice ships alone.

### The release system

13. **What stays.** The verified copy of each used release, the bootstrap, the locator, the registration of user hooks, the lookup from a session or run to its release, the operation leases that serialize a project's writers, process inspection, and the check that keeps registered hooks inert while the plugin is disabled. The safeguards for writing the user's settings file stay as they are.

14. **What goes.** Hook generations, activations, re-registration for a changed generation, the adoption compatibility matrix and its references, and the retirement and collection of old copies. Copies are never deleted automatically. The release reference says how to delete them by hand.

15. **Hook text is the same in every v4 release.** The registered command names a path that does not change between releases. The code it reaches is still verified against its manifest before it runs. The cut changes the text once, so Codex asks for trust once more.

16. **A run keeps its release.** Every operation on a run uses the release that created it, whichever session performs it. A session that takes over a run therefore works with that run's release, even if it used another release before. A new run uses the installed release.

17. **Old sessions are not supported.** The v4 release system keeps its records apart from those of 3.3.x, replaces the hooks that 3.3.x registered, and neither reads nor deletes the old records and copies. An old session that calls Nightshift after the upgrade is told to restart.

18. **Refusals name their cause.** The launcher passes on the code and message of a refusal from the release it starts, and it names a missing or malformed argument and the expected call. A file that disappears while the launcher inspects it counts as absent.

### Order of work

19. **The acceptance suite comes first.** The first deliverable is a small suite that says what done means, which the user approves before any code is deleted. The Acceptance evidence below lists what it covers.

20. **Publication waits for the user's projects.** A published release can reach an installed copy at the next start, and after that no new session can finish 3.3.x work. Before publication, the user confirms that their projects hold no work on 3.3.x that they mean to finish, on both hosts. The release notes say the same to other users and come before the update instructions. The run that delivers v4 runs on 3.3.x and completes before v4 is installed.

## Boundaries

- These stay out and belong to step 3b or later: reopening a settled run, adding a task to a running or delivered run, returning a live defect as a repair, the redesign of gates around the three classes of condition, one assessment that covers several sibling tasks, and settling closing changes that cannot be established. The v4 store does not prevent any of them.
- Moving the Codex user hooks to `hooks.json` stays out, and [its bug](../BUGS.md#codex-keeps-asking-to-trust-nightshifts-hooks-again) stays open for that part.
- Process inspection stays on PowerShell.
- The draft [Run the published release's checks on records the candidate writes](../FEATURES.md#run-the-published-releases-checks-on-records-the-candidate-writes) stays open, since v4 releases still judge each other's records. The settled-record verdict tripwire stays and is pinned again.
- Review rules, severities, task gates and the closing sequence do not change.

## Entries this cut settles

The delivery retires these entries when their commitments ship: the carried fixes in the feature record, and in BUGS.md "Compaction finish refuses forever once the store is written after the swap", "An interrupted compaction swap lets handover start an empty store", "A modern record with unreadable evidence has no administrative route", "Continuation stops on waits the runtime cannot see and on its own busy read", "A superseded snapshot over 64 MiB makes a completed delivery unavailable" and "Missing session activation blocks agreed work until restart". The Exploring draft "Hold a mid-run dialog without repeated continuation text" is settled by commitment 10.

## Acceptance evidence

The suite of commitment 19 runs through the public operations, not through internal modules, and holds:

- **A differential test.** It runs the same sequences of operations against 3.3.58 and the candidate, from handover to completion, with repairs, closing, recorded decisions, a stop and an adoption among them. It compares statuses, refusals and reports. Any difference fails unless it is on a short list of intended differences, which the user approves with the suite.
- **An old store.** For each old version, a project with unfinished work reports it, waits for the decision, then hands over, and the old file's bytes are unchanged. A project whose old store is finished hands over without a question. An unreadable store and an interrupted compaction are reported.
- **No lockout.** A store with many settled records, one with a body over 64 MiB and one with lost evidence each still reach a handover or a close.
- **Continuation.** Three reminders without progress end continuation, an identical check does not restore them, and neither a reminder nor a progress report makes a concurrent request stale. A recorded wait silences the hook and ends when work resumes.
- **Hook evidence.** Status says "unconfirmed" for a session whose hook did not run, for a session after `/clear` and for a session opened before the hooks were registered.
- **Releases.** An update during a running run changes neither the run's release nor its hook text. A session with another release takes over a stalled run and works with the run's release. An old session is told to restart.

Beyond the suite:

- Setup, unwrap, Ready and `tools/fortnight.js` work in a project that holds only an old store, only a v4 store, or both, and setup says when it holds back an edit.
- An installed-host check on each host covers setup, trust of the new hook text, a Stop reminder, an update during a run and, on Claude Code, `/clear`. What is not checked is marked provisional in the release notes.
- The release gate passes, and its manifest check cannot be skipped because a file was renamed.
- The release notes state the lines of shipped code and the instruction words before and after the cut. The cut is expected to remove far more code than it adds.
