not clean

Scope reviewed: `C:/Git/nightshift/.nightshift/specs/store-v4-cut.md` (the spec) against `C:/Git/nightshift/.nightshift/features/store-v4-cut.md` (the feature record), the code at HEAD (3.3.58), the two maps, the worklist and the named backlog entries. "c2" below means commitment 2 of the spec. I found no critical finding. I rate six findings important and seven minor.

## Important

### F1. Writers on 3.3.x stay active after the cut, and the old-store check runs only once (important)

Quoted: c2, "The first v4 handover in the project waits while the list is not empty, until the user decides to leave the listed work. The runtime records that decision ... and does not ask again." c17, "The v4 release system keeps its records apart from those of 3.3.x ... and neither reads nor deletes the old records and copies. An old session that calls Nightshift after the upgrade is told to restart."

Case A, two hosts. Claude Code updates to v4 and Codex does not yet. The release map records that the hosts already sit on different releases today (Codex base 3.3.42, Claude 3.3.58). The user hands over on Claude. v4 finds the old store finished, or records the decision to leave, and starts a v4 store. A Codex session, still on 3.3.x with its own registration, untouched registry and working hooks, then hands over in the same project. 3.3.x creates a run in the old store, which v4 never writes and whose file name v4 no longer uses. The project now has one running delivery per store in one checkout. No commitment makes a later v4 handover look at the old store again, and c2 says that the runtime does not ask again. The operation leases that c13 keeps to "serialize a project's writers" live in the registry (`internal/releases/service.js:620`), and c17 separates the registries, so the leases do not serialize the two releases.

Case B, an open session. A session that prepared before the upgrade holds its launcher path and registration from `prepare` (`internal/releases/REFERENCE.md:9`). Its later `run` calls enter the old bootstrap, which reads only the old registry and selects the bound 3.3.x bundle (`internal/releases/bootstrap.js:100-130`). No v4 code runs on that path, so nothing tells the session to restart, and the session keeps writing the old store.

Case C, a call that does reach v4. When an old session invokes a skill and the skill's `prepare` runs the installed v4 launcher, v4 can recognise the session as "bound to a 3.3.x release" only from the binding in the old registry, which c17 says v4 does not read. Without that read, v4 cannot tell the old session from a session that merely opened before the v4 hooks were registered. c11 lets the second kind work with "unconfirmed". The acceptance line "An old session is told to restart" therefore cannot be produced as c17 is written.

The spec lacks a commitment on what v4 does when the old store changes after the first check, and on how v4 identifies an old session.

### F2. The list of unfinished work needs judgment code that c4 deletes (important)

Quoted: c2, "only to list what it left unfinished: runs marked running, stopped or held, open review contexts, undelivered reports and pending follow-ups." Outcome, "the runtime no longer carries code for records of earlier stores beyond reading what they left unfinished."

Case. A 3.3.x project holds a complete delivery under the post-completion closing hold. No stored mark says so. Ready derives "not discharged" through `delivery-outcome.js` (`internal/runtime/run-overview.js:103-112`, `141-150`). The store map shows that this judgment depends on both accounting stores and on `legacy-store.js`, all of which c4 deletes. The implementer must either keep that judgment for versions 1 to 3, which defeats the removal, or leave held deliveries out of the list. In the second outcome a hold that blocks handover on 3.3.x disappears at the cut without a report. The stored `state.hold` (`lifecycle.js:2718`) is a different thing, a stopped run under the user's hold, and "held" in the spec does not say which one it means.

The same list also depends on retirement and closure. In this repository both stopped deliveries are retired (store map, section 3), and the retirement is a row in `legacy_retirements` (`store.js`, `isRetired`). A reader that follows "runs marked ... stopped" literally lists both as unfinished, and the first handover waits on work that the user already settled. The spec does not say that records retired or closed in the old store are finished.

### F3. c8 names fewer events that restore reminders than today's runtime credits (important)

Quoted: c8, "A new review receipt, a check on changed inputs or a task transition restores the reminders, and repeating an identical check does not."

Case. All tasks are complete and the run is in its closing sequence. The controller records the retrospective and ends its turn, records the report and ends its turn, then resolves a follow-up and ends its turn. None of these is a receipt, a check or a task transition, so the third reminder ends continuation although every turn made recorded progress. Today each of these steps is a credited achievement: `retrospective`, `report`, `report-delivered`, `triage`, `followup-resolved`, and also `finding-disposed` and `repair-closed` (`internal/runtime/progress.js:150-191`). A run that is left overnight would stop before its morning report. The spec presents c8 as keeping the cap ("The Stop hook still stops after three reminders without progress") and does not say that it narrows what counts as progress. The Boundaries section says that the closing sequence does not change. The brief says that the wording came from the agreed readback, so the open point is whether the user meant the narrowing. I found no statement that the user did.

### F4. c16 removes the current-release routes for administrative close and for completed records without saying so (important)

Quoted: c16, "Every operation on a run uses the release that created it, whichever session performs it."

Case. A run created by 4.0.0 becomes stuck through a defect in that release's close or judgment. 4.0.1 fixes the defect. Under c16 the close of that run still runs the 4.0.0 code, so the fix never reaches the stuck record. Today the administrative entry is routed to the current release on purpose (`internal/releases/bootstrap.js:112`, where `currentAdmission` includes entry `migration`). A completed record also never selects a release: the confirmation of its report runs the confirming session's own or the current release (`internal/releases/service.js:446-449`). c4 keeps `close` "behind a small administrative entry" and c7 relies on `close` as the way out of lost evidence, but neither says which release runs it. The spec needs to say whether close, `close-manifest` and operations on a completed run are exceptions to c16.

### F5. Setup's move out of `.claude` writes an old store, which c1 forbids (important, uncommon case)

Quoted: c1, "No v4 operation writes, renames or deletes an old store". Acceptance, "Setup, unwrap, Ready and `tools/fortnight.js` work in a project that holds only an old store".

Case. The user runs init-backlog with v4 in a project that still has the v2 layout with `.claude/runs/state.sqlite`. Setup moves that file to `.nightshift/runs/state.sqlite`, removes the source (`internal/setup.js:300-304`), then opens the moved store with `RunStore` and rewrites its run (`rebindRun`, `internal/setup.js:358-362`). Today's store also refuses to create a run while the legacy file exists (`internal/runtime/store.js:55-56`, `legacy-run-state`). The spec does not say which outcome v4 delivers. If setup keeps the move and the write, v4 needs write code for old stores. If setup drops the move, the old store stays at a path that c2 does not name, and the project either starts "as if the project had no history" or keeps a refusal with no migration route. The definition of an old store in the spec names versions only, not locations.

### F6. The hook evidence in the acceptance list contradicts the recorded host behavior, and the Stop expectation has no observable trigger (important)

Quoted: Acceptance, "Status says 'unconfirmed' for a session whose hook did not run, for a session after `/clear` and for a session opened before the hooks were registered." c11, "between its claims in successive turns, a Stop event."

Case 1. `C:/Git/nightshift/.nightshift/features/stalled-owner-recovery.md:35` records that in all 12 saved `/clear` cases the new session had its own id and its SessionStart hook ran with the trigger `clear`. The notice of c12 depends on exactly that event. Under c11 a session after `/clear` therefore has its SessionStart event and reads "confirmed". The suite would have to fake the `/clear` case by withholding the event, which makes it the first case again, or the implementer would have to mark every session after `/clear` unconfirmed, including the session that just took a run over under c12.

Case 2. A session's SessionStart hook ran, but its Stop hook does not run, for example because Codex trusts each hook separately. The runtime then sees a series of claims and no Stop event. I found no turn boundary that the runtime observes other than the Stop event itself (I read `internal/runtime/hook.js` and `continuation-health.js` for this, not every module). The series is indistinguishable from one long turn, so status stays "confirmed" for the one failure that the title of c11 names, "Evidence that the Stop hook protects a run". The acceptance list has no case of this kind.

## Minor

### F7. The installed-host check can strand the delivering run (minor)

Quoted: c20, "The run that delivers v4 runs on 3.3.x and completes before v4 is installed." Acceptance, "An installed-host check on each host covers setup, trust of the new hook text ... What is not checked is marked provisional in the release notes."

Case. The release notes belong to the delivery, so the controller runs the installed-host check before the run completes. A v4 setup in the user's ordinary profile "replaces the hooks that 3.3.x registered" (c17), and the delivering session becomes an old session. The spec does not say that the check runs in a separate profile or after completion.

### F8. A recorded wait can outlive its cause (minor)

Quoted: c10, "The wait ends by itself when the owner next works on the run, so it cannot stay on by accident".

Case. The controller records a wait for an in-host subagent, and the subagent's completion notice never arrives. Nothing starts a turn, so the owner never works on the run, and the hook stays silent for the rest of the night. The outcome equals today's ended continuation, but the hook prints nothing. The spec commits no place where status or the morning report shows a standing wait. The Exploring draft that c10 settles asked for a balance "against the risk of accidentally leaving the stop hook disabled" (`.nightshift/FEATURES.md:655`).

### F9. A compaction backup that awaits `finish` gets no route (minor)

Quoted: "Entries this cut settles ... 'Compaction finish refuses forever once the store is written after the swap'".

Case. A project swapped successfully and wrote the store afterwards. On 3.3.x `finish` refuses forever (`.nightshift/BUGS.md:36`). v4 deletes the command and, under c1, never deletes the backup. It is not an interrupted compaction, so c2 does not report it. The backup stays on disk, and no reference says how to remove it, as c14 does for copies.

### F10. The feature record and the spec disagree in three places (minor)

- The Scope of the feature record still says "a new store version that refuses older ones" (`features/store-v4-cut.md:14`). c2 reads old stores and reports them, as the record's own decision of 2026-12-16 says.
- The carried fix on close's `no-activation` warning promises "The replacement guard warns only about what the user can clear and names a remedy that works" (line 40). The spec retires the carried fixes "when their commitments ship", but no commitment covers close's guard against older releases. The store map (item 8 of section 4) notes that the guard reads registry data that c14 removes.
- The carried fix for the launcher also promises a message "when a request arrives on standard input outside hook mode" (line 44). c18 omits that part.

### F11. c7 covers only bodies that a judgment does not read (minor)

Quoted: c7, "A stored body of any size that a judgment does not read never makes a finished delivery unavailable."

Case. The snapshot that the discharge judgment does read exceeds 64 MiB, because the writer has no cap (`.nightshift/BUGS.md:597`). The spec does not say whether that counts as evidence that "cannot be read" for the close in c7. The acceptance line "one with a body over 64 MiB" does not say which kind of body it means.

### F12. Surviving behavior that the spec does not mention (minor)

- `inventory`, `manifest` and `raw-inspect` (`internal/runtime/migration-actions.js:3`) go with c4. Refusals in `internal/runtime/close.js:256,283` send the user to them. `raw-inspect` is today's only diagnosis route for a damaged record.
- Activation feeds `hookIntegration`, and on Claude Code it also feeds a failed `stop-hook` continuation with a follow-up (`internal/runtime/continuation-health.js:82-90`). The gate `continuation-observation-required` reads that record. c11 says that the evidence "never refuses work", and the Boundaries section says that task gates do not change. The spec does not say what replaces that input.
- c2 gates only "the first v4 handover". A project whose user runs only standalone revise skills gets a new v4 review store beside an old one with open review contexts, and nothing asks.
- The spec does not name the specs that it supersedes. `retained-plugin-releases.md`, `compact-run-history.md`, `legacy-delivery-record-migration.md`, the exact-release rule in `run-adoption-and-continuation.md` and the preparation that keeps the hook generation in `automatic-plugin-preparation.md` all state requirements that the cut reverses.

### F13. No acceptance evidence shows that the gate's work follows what changed (minor)

Quoted: c5, "its work follows what changed since the last one."

"No lockout" shows only that a handover or a close is reached. The store map (section 1) notes that `runBoundArtifacts` checks every artifact body at each pass, 478 MB in this repository. A candidate that keeps this scan passes the suite.

## What I could not check

- I ran no tests and no prototype. Every case follows from reading code and records.
- I did not verify host behavior. I do not know whether Claude Code or Codex reloads replaced hook settings into an open session, or which plugin folder an open session reads a skill from after an update. Cases B and C of F1 depend on those two facts, so I stated both paths.
- I did not read the live registry or other projects' stores, and I did not trace the 3.3.x releases older than HEAD.
- I did not confirm the differential test's feasibility beyond noting that adoption needs the bound resource mode (`internal/releases/service.js:442`), so both sides must run through the release service with fixtures.
- I took the figures of the two maps (retired stopped deliveries, the 478 MB scan, the hosts' base releases) from the maps and did not recompute them.
- For F6 case 2, I searched two modules for a turn signal and not the whole runtime.
- For F5, I do not know how many of the user's projects still have the `.claude` layout.
