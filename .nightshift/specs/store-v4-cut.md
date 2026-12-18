# Cut the run store to version 4 and reduce the release system

## Outcome and authority

One breaking release replaces the run store with version 4, deletes the machinery that defended the old store against a threat nobody observed, and reduces the retained-release system to what keeps a run's code alive. Afterwards a project starts with a new, small store, a session is never refused because of hook generations or activations, and the runtime no longer carries code for records of earlier stores beyond reading what they left unfinished.

This is step 5 of [the assessment worklist](../reports/assessment-worklist-20261018.md), covering Remove 1, 2 and 4 and Add 12. [The feature record](../features/store-v4-cut.md) holds the earlier decisions. The user agreed the commitments below on 2026-12-16, in answer to a readback that rested on two read-only investigations of the code at commit `23644655`. The same day the user agreed the recorded wait in commitment 10 and commitment 20, which were added while the spec was written, and the changes that the first review round led to. On 2026-12-17 the user agreed that a Claude Code controller no longer records a continuation outcome, as commitment 11 says. On 2026-12-18 the live test that commitment 12 names confirmed the condition of the takeover.

Two terms recur. An old store is a run store of version 1, 2 or 3, for deliveries or for review contexts, in `.nightshift/runs` or in the `.claude/runs` folder of the earlier layout. An old session is a host session bound to a 3.3.x release.

## Commitments

### The store

1. **A new file beside the old one.** Version 4 covers both the delivery store and the review store, and each gets a new file name. No v4 operation writes, moves, renames or deletes an old store or the files that a compaction left beside it. Setup therefore no longer moves a run store out of `.claude`, and a store found there does not block a new one.

2. **Unfinished work in an old store is reported, then settled by the user.** v4 opens an old store only to read it, and only to list what it left unfinished: runs marked running or stopped, open review contexts, undelivered reports and pending follow-ups. The list rests on what the store states directly, and a retired or closed record counts as finished. v4 does not repeat the judgment by which 3.3.x holds a completed delivery back for closing work, so such a hold is not listed, and the user clears it on 3.3.x before upgrading. Ready shows the list. Every v4 handover, and every new review context, looks at the old store and waits while the list holds work that no earlier decision covers, until the user decides to leave it. The runtime records each decision, with the user's words and the list it covered, in the v4 store. Work that a 3.3.x session adds later is therefore reported too. An old store that cannot be read, or whose files show an interrupted compaction, is reported in the same way and settled by the same decision, so a handover never starts as if the project had no history. A store that is briefly busy is neither: v4 tries again, and a handover or a new review context that still cannot read it asks for a retry, not for a decision. A settled run in an old store does not reopen, and a defect found in its work goes to a new run.

3. **History is compact from the start.** The v4 store keeps every revision's kind, time and exact text as today's version 3 store does. The `compact-history` action, its offers in Ready and its leftover handling are deleted.

4. **What goes.** The reminder accounting, the provenance records, the discharge capabilities, and the retirement and migration of legacy records are deleted with their tables. Code that surviving modules use from those files moves to a surviving owner. `close` and `close-manifest` stay, behind a small administrative entry. The inventory and raw inspection of old records go as well, and a refusal that named a deleted operation names a way that still exists. Setup no longer looks for retirement certificates in a run store, so no run store makes it hold back an edit.

5. **The creation gate judges a record once.** When a run completes or closes, and when later closing work changes a completed run, the same write saves the gate's verdict on it. A handover therefore reads saved verdicts, and its work follows what changed since the last one: it reads no evidence of a record that already has a verdict. Where a verdict is missing, each pass keeps at least one, so repeated attempts always advance, and no project can reach a state from which neither a handover nor a close is possible.

6. **What the gate relies on.** The gate accepts a record on the agreement between its current state and its latest history row, the history's digests and the triggers that freeze judged rows. It no longer tries to detect a controller that rewrites its own saved state, which the project's review model places outside the threat model.

7. **Large or lost evidence does not lock a project.** A stored body of any size that a judgment does not read never makes a finished delivery unavailable. When evidence that a record references cannot be read, because it is lost or too large, `close` can still settle the record on the user's recorded decision, and the closed record says which evidence was lost.

### Continuation

8. **The reminder cap writes no revision.** The Stop hook still stops after three reminders without progress. The count lives outside the revisioned state, so a reminder never makes a request stale. Every kind of recorded step that restores the reminders in 3.3.58 still does, and repeating an identical step does not.

9. **Progress ticks write no revision either.** A worker's progress reports no longer advance the run's revision. A worker's registration, result and end still do.

10. **Waiting is not a lack of progress.** Another writer never ends continuation: the Stop hook reads the run and counts its reminders without the project's write lock. The controller can record that the run waits for the user's answer or for work that the runtime cannot observe, such as an in-host subagent. A recorded wait covers the next end of a turn and nothing after it, and only when it is the last thing that the controller recorded before that turn ends: the hook lets that turn end without a reminder and without printing the run's state. A controller that still waits when a later turn ends records the wait again, and one that forgets gets an ordinary reminder, so the hook cannot stay silent by accident. Neither recording a wait nor using it up writes a revision. Status shows the latest wait with its reason and time.

11. **Evidence that the Stop hook protects a run.** Hook events are recorded per session, outside the revisioned state. Status says "confirmed" once the session that owns the run has recorded a Stop event since it took the run, and "unconfirmed" until then, with the reason: no SessionStart event from the session, or no turn that has ended with a Stop event yet. The first reason comes with a way forward. The second is normal until the first turn ends and asks for nothing. "Unconfirmed" never refuses work and creates no failure or follow-up by itself. This evidence replaces the continuation outcome that a Claude Code controller must record today before dependent work: on Claude Code that record and the refusal that asks for it go, and the handover tells the user when no SessionStart event shows that the hooks run. A Codex controller still attempts and records its native goal as today. The bundled notice warns only when the host setup is missing. The runtime sees no turn boundary other than the Stop event, so a hook that stops working after it was confirmed is not detected, which the runtime reference says.

12. **A run survives `/clear`.** On Claude Code, the notice and the takeover agreed in [the recovery after /clear](../features/stalled-owner-recovery.md#the-same-case-after-clear-on-claude-code) ship with this release. The takeover rule also applies to `close`, which refuses for the same reason today. After `/clear`, a new run starts as it would in any other session when the previous run is complete and its report is delivered. The user agreed the takeover on the condition that a live test of `/clear` shows that adoption is refused today and that one Claude Code process never keeps two sessions able to act. The test ran on 2026-12-18 and showed both points, in one sequence each, as [the recovery record](../features/stalled-owner-recovery.md#the-same-case-after-clear-on-claude-code) describes, so the takeover ships with the notice.

### The release system

13. **What stays.** The verified copy of each used release, the bootstrap, the locator, the registration of user hooks, the lookup from a session or run to its release, the operation leases that serialize a project's writers, process inspection, and the check that keeps registered hooks inert while the plugin is disabled. The safeguards for writing the user's settings file stay as they are.

14. **What goes.** Hook generations, activations, the guard in `close` that reads them, re-registration for a changed generation, the adoption compatibility matrix and its references, and the retirement and collection of old copies. Copies are never deleted automatically. The release reference says how to delete old copies, old stores and leftover compaction files by hand.

15. **Hook text is the same in every v4 release.** The registered command names a path that does not change between releases. The code it reaches is still verified against its manifest before it runs. The cut changes the text once, so Codex asks for trust once more.

16. **A run keeps its release.** Every operation that continues an unfinished run uses the release that created it, whichever session performs it. A session that takes over a run therefore works with that run's release, even if it used another release before. A new run uses the installed release, and so do `close`, `close-manifest` and operations on a finished run, so a fix in a later release reaches a run that its own release cannot finish.

17. **Old sessions are not supported.** The v4 release system keeps its records apart from those of 3.3.x, replaces the hooks that 3.3.x registered, and neither reads nor deletes the old records and copies. v4 cannot stop an old session that is still open, or a host that still runs 3.3.x, from working in the old store, and nothing serializes the two. The next v4 handover reports what they leave.

18. **Refusals name their cause.** The launcher passes on the code and message of a refusal from the release it starts, and it names a missing or malformed argument and the expected call, also when a request arrives on standard input outside hook mode. A file that disappears while the launcher inspects it counts as absent.

### Order of work

19. **The acceptance suite comes first.** The first deliverable is a small suite that says what done means, which the user approves before any code is deleted. The Acceptance evidence below lists what it covers.

20. **Publication waits for the user's projects.** A published release can reach an installed copy at the next start, and after that no new session can finish 3.3.x work. Before publication, the user confirms that their projects hold no work on 3.3.x that they mean to finish, on both hosts, and no completed delivery that 3.3.x still holds back. The release notes say the same to other users, tell them to update both hosts and restart open sessions before the next run, and put this before the update instructions. The run that delivers v4 runs on 3.3.x and completes before v4 is installed.

## Boundaries

- These stay out and belong to step 3b or later: reopening a settled run, adding a task to a running or delivered run, returning a live defect as a repair, the redesign of gates around the three classes of condition, one assessment that covers several sibling tasks, and settling closing changes that cannot be established. The v4 store does not prevent any of them.
- Moving the Codex user hooks to `hooks.json` stays out, and [its bug](../BUGS.md#codex-keeps-asking-to-trust-nightshifts-hooks-again) stays open for that part.
- Process inspection stays on PowerShell.
- The draft [Run the published release's checks on records the candidate writes](../FEATURES.md#run-the-published-releases-checks-on-records-the-candidate-writes) stays open, since v4 releases still judge each other's records. The settled-record verdict tripwire stays and is pinned again.
- Review rules, severities, task gates and the closing sequence do not change, apart from the continuation record that commitment 11 removes on Claude Code.

## Earlier text

Where an earlier spec conflicts with this one, the earlier one gives way. The delivery searches the specs, VISION.md, WORKFLOW.md, the operating brief, the skills, the references and the backlog for every operation, record and rule that the cut deletes or changes. It brings the operating text into line, says in each superseded spec what gives way, and updates each backlog entry that rests on deleted machinery. In WORKFLOW.md, the operating brief and the handover skill, the acknowledgement of a handover no longer waits for a continuation outcome on Claude Code. Among the superseded specs are [retained plugin releases](retained-plugin-releases.md), [automatic plugin preparation](automatic-plugin-preparation.md), [run adoption and continuation](run-adoption-and-continuation.md), [compact run history](compact-run-history.md), [legacy delivery record migration](legacy-delivery-record-migration.md), [settled-record verdicts](settled-record-verdicts.md), [close settled records](close-settled-records.md), [the post-completion closing hold](post-completion-closing-hold.md), [Ready's run state](ready-run-state.md) and [setup's template adjudication](setup-index-text-adjudication.md).

## Entries this cut settles

The delivery retires these entries when their commitments ship: the carried fixes in the feature record, and in BUGS.md "Compaction finish refuses forever once the store is written after the swap", "An interrupted compaction swap lets handover start an empty store", "A modern record with unreadable evidence has no administrative route", "Continuation stops on waits the runtime cannot see and on its own busy read", "A superseded snapshot over 64 MiB makes a completed delivery unavailable" and "Missing session activation blocks agreed work until restart". The Exploring draft "Hold a mid-run dialog without repeated continuation text" is settled by commitment 10.

## Acceptance evidence

The suite of commitment 19 runs through the public operations, not through internal modules, and holds:

- **A differential test.** It runs the same sequences of operations against 3.3.58 and the candidate, from handover to completion, with repairs, closing, recorded decisions, a stop and an adoption among them. It compares statuses, refusals and reports. Any difference fails unless it is on a short list of intended differences, which the user approves with the suite.
- **An old store.** For each old version, and for a store in `.claude/runs`, a project with unfinished work reports it, waits for the decision, then hands over, and the old file's bytes are unchanged. A project whose old store holds only finished, retired or closed records hands over without a question. Work added to the old store after a decision is reported at the next handover. An unreadable store and an interrupted compaction are reported, and a store that is busy for a moment is read without a question. A new review context waits for the decision as a handover does, and Ready shows the list.
- **No lockout.** A store with many settled records, one with a body over 64 MiB that the judgment reads, one with such a body that it does not read, and one with lost evidence each still reach a handover or a close, and the closed record names the evidence that was lost. Adding settled records and their evidence does not add evidence reads to a later handover.
- **Continuation.** Three reminders without progress end continuation, each kind of recorded step that restores them in 3.3.58 restores them, an identical step does not, and no reminder, wait or progress report makes a concurrent request stale. While another writer holds the project's write lock, a turn that ends with work remaining still draws a reminder. A recorded wait shows in status and silences the hook for one end of a turn, and the next turn that ends without a new wait, while work remains, draws a reminder. So does a turn in which the controller recorded other steps after the wait, while a worker's result that arrives after the wait leaves it standing.
- **Hook evidence.** Status says "unconfirmed" for a session whose hooks did not run, for one whose Stop hook alone does not run and for one opened before the hooks were registered, and "confirmed" after the first turn that ends with a Stop event. On Claude Code, work starts after a handover without a continuation record.
- **After `/clear`.** With a complete previous run whose report is delivered, a new run starts without a refusal and the Stop hook protects it. With an unfinished one, the notice names the run, and the new session can take it over or close it and then start a new run.
- **Releases.** An update during a running run changes neither the run's release nor its hook text. A session with another release takes over a stalled run and works with the run's release. A later release closes a run that its own release cannot close. Setup replaces the hooks of 3.3.x and leaves its records and copies unchanged, and a v4 copy that no run uses any more is still there after later operations. With the plugin disabled, the registered hooks do nothing.
- **Refusals.** The launcher passes on the code of a refusal from the release it starts, names a missing argument and a request that arrives on standard input outside hook mode, and survives a file that disappears during its check. A refusal that sent the user to a deleted operation in 3.3.58 names a way that exists.

Beyond the suite:

- Setup, unwrap, Ready and `tools/fortnight.js` work in a project that holds only an old store, only a v4 store, or both, and setup applies template edits in each.
- An installed-host check on each host covers setup, trust of the new hook text, a Stop reminder, an update during a run and, on Claude Code, `/clear`. What is not checked is marked provisional in the release notes.
- The release gate passes, and its manifest check cannot be skipped because a file was renamed.
- The release notes state the lines of shipped code and the instruction words before and after the cut. The cut is expected to remove far more code than it adds.
