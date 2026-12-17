not clean

Scope reviewed: `C:/Git/nightshift/.nightshift/specs/store-v4-cut.md` at HEAD (`3749e887`) and its agreement with `C:/Git/nightshift/.nightshift/features/store-v4-cut.md`. I checked the claims below against the code at HEAD (plugin version 3.3.58).

## F1. Important: the spec does not say what happens to the continuation outcome that a delivery must record

Quoted passage (commitment 11): "Status says "confirmed" once the session that owns the run has recorded a Stop event since it took the run, and "unconfirmed" until then [...] "Unconfirmed" never refuses work and creates no failure or follow-up by itself." Boundaries: "Review rules, severities, task gates and the closing sequence do not change."

Concrete case: a user hands a delivery over on Claude Code under v4. Today the controller must record a continuation outcome before any dependent operation, and the runtime refuses `continuation-observation-required` until it does (`internal/runtime/lifecycle.js:1606` and `:2207`). The outcome is either `verified: true` with observed host evidence, or a failure, and a failure always creates a pending follow-up (`internal/runtime/continuation-health.js:21-25`, `:47-52`, `:67-80`). The runtime reference tells the controller to "Observe registration, enablement, trust and activation for a Stop hook" (`internal/runtime/REFERENCE.md:131`), and an unusable hook observation invalidates Stop-hook continuation on Claude and records a follow-up (`REFERENCE.md:135`, `continuation-health.js:82-90`).

Commitment 14 deletes activations, so that evidence no longer exists. Under commitment 11, status is always "unconfirmed" at handover, because the first Stop event after the session took the run can only come when the handover turn ends. The spec does not say whether this gate stays, what counts as observed evidence for a Stop hook at handover, or whether a missing SessionStart event still becomes a recorded failure. An implementer who leaves the gate unchanged gets one of two wrong outcomes on every Claude Code handover. Either the controller records `verified: true` with no evidence that the hook works, or it records a failure, which creates the follow-up that commitment 11 says must not appear and forces the "Automatic continuation is unavailable" disclosure (`REFERENCE.md:37`). An implementer who removes the gate changes a task gate that the Boundaries say does not change.

I rate this important because the outcome is visible to the user at every handover and the spec gives no rule for it. A skeptic could lower it if the user treats the mechanism record as implementation detail.

Related and smaller: the bundled notice hook decides on `status.activationUsable` (`internal/releases/notice.js:30`). The spec does not say whether that notice goes or gets a new condition.

## F2. Important: the list in commitment 8 omits kinds of step that restore the reminders today

Quoted passage (commitment 8): "Every recorded step that restores the reminders today still does: review receipts, checks on changed inputs, task transitions, dispositions, repair closures and follow-up decisions, and the retrospective, the report, its delivery and triage." Acceptance: "each kind of recorded step in commitment 8 restores them".

Evidence: today's credits are computed in `internal/runtime/progress.js:133-194`. Beside the listed kinds, they include `finding-validated` (line 171, a skeptic's confirmed or refuted verdict), `finding-repaired` (line 174) and `execution-commitments` (line 150). `controlDelta` (lines 198-204) adds `resumed`, `completed` and `owner-transferred`.

Concrete case: a controller's background script imports skeptic validations one at a time while the controller ends its turns, as in FeatherPod-Private delivery `11946094` in the continuation bug (`.nightshift/BUGS.md:541`). Today each validation is a new credit. The sentence states the property and then enumerates it, and the enumeration is narrower than the property. The acceptance suite tests "each kind of recorded step in commitment 8", so it follows the list. An implementer who builds from the list and the suite drops validations, repair marks, resumption and takeover as restoring steps. Three turn ends with only such steps then end continuation in an unattended run, which contradicts the user's decision that every step that restores reminders today keeps doing so. A reader could count a validation as a "review receipt", so I could not rule out that the list intends it. The repair mark and the control steps have no such reading.

## F3. Minor: commitment 10 does not say which acts of the owner end a recorded wait

Quoted passage: "The wait ends by itself when the owner next works on the run, so it cannot stay on by accident".

Concrete case: the first case in the continuation bug is a controller that waits for a background Claude Code subagent (delivery `5dcd8c2a`, `.nightshift/BUGS.md:543`). An in-host subagent and a background script that the owner launched both act under the owner's session. If a status read, a progress report or the terminal report of one of several helpers counts as "the owner works", the wait ends while the controller still waits. The hook then reminds again, and progress reports are not among the restoring steps of commitment 8, so three reminders end continuation as they do today. If only the controller's own writes count, a controller that polls status keeps the wait as intended. The acceptance line "ends when work resumes" tests neither reading. The bug entry would stay partly unsolved under the first reading.

## F4. Minor: a busy old store is not told apart from an unreadable one

Quoted passage (commitment 2): "An old store that cannot be read, or whose files show an interrupted compaction, is reported in the same way and settled by the same decision". Commitment 17: "nothing serializes the two."

Concrete case: Codex still runs 3.3.42 and writes the old store while a v4 handover on Claude Code reads it. The old store sets no journal mode in `internal/runtime/store.js` (my search for `journal_mode` there found nothing), so it uses a rollback journal, and a reader can meet a locked database during a commit. Commitment 10 treats a briefly busy v4 store as pending, but commitment 2 has no such rule for the old store. The handover would report the store as unreadable and ask the user to decide. The next handover reads it normally and asks again about the real list. The harm is a spurious question, which corrects itself.

## F5. Minor: "unfinished" and "finished" in commitment 16 do not match commitment 2

Quoted passages: commitment 16, "Every operation that continues an unfinished run uses the release that created it [...] and so do `close`, `close-manifest` and operations on a finished run". Commitment 2 counts "undelivered reports and pending follow-ups" as unfinished work.

Concrete case: a run is complete, and its report delivery and triage remain. A plugin update arrives between completion and triage. Commitment 16 can be read to give the closing work to the run's own release (the run is unfinished in the sense of commitment 2) or to the installed release (the run is complete). Commitment 5 saves a verdict in "the same write" as that closing work, so the reading decides which release's rule identity the verdict carries (`internal/runtime/settled-verdicts.js:18`). The result is recoverable, because a later release judges a stale identity again.

## F6. Minor: several commitments have no acceptance evidence

Quoted passage: "The suite of commitment 19 [...] holds:" followed by seven groups.

No line in the suite or in "Beyond the suite" shows these:

- Commitment 18: the launcher passes on a refusal's code, names a missing argument, and treats a vanished file as absent. Two carried fixes in the feature record depend on it.
- Commitment 17: v4 replaces the hooks of 3.3.x and leaves the records and copies of 3.3.x untouched.
- Commitment 4: "a refusal that named a deleted operation names a way that still exists".
- Commitment 7: "the closed record says which evidence was lost".
- Commitment 14: copies are never deleted automatically.

Concrete case: the delivery ships with the launcher still returning `retained-bootstrap-unavailable` for every service refusal (`internal/releases/bootstrap.js:140`, by the release map, which I did not re-read at that line). The suite passes, unless the differential test happens to include such a refusal, and then the difference must already be on the approved list.

## F7. Minor: the feature record and the spec disagree on the close guard, and the record lacks decisions of 2026-12-16

Quoted passages: spec commitment 14, "What goes. Hook generations, activations, the guard in `close` that reads them". Feature record, Carried fixes: "The replacement guard warns only about what the user can clear and names a remedy that works."

Concrete case: at retirement of the carried fix, a reader of the record expects a replacement guard and finds none. The spec is the later text, so the record is the stale side. The record's Decisions also do not hold these decisions, which the spec and the brief date to 2026-12-16: the recorded wait, the publication wait of commitment 20, the old-store check at every handover, `close` on the installed release, and stores staying in `.claude/runs`. The spec says "The feature record holds the earlier decisions", so this does not mislead an implementer.

## Checked and not raised

- All six bug titles and both drafts that the spec names exist under those titles (`.nightshift/BUGS.md:34`, `:40`, `:230`, `:515`, `:541`, `:595`; `.nightshift/FEATURES.md:649`, `:653`).
- Commitment 12 agrees with the linked section of `.nightshift/features/stalled-owner-recovery.md` (lines 30-38). The spec's fallback is stricter than the record's, and the spec governs.
- An old session whose hooks v4 replaced does not write the 3.3.x hooks back. Its preparation refuses when the hooks are unconfigured, and it calls setup only for a missing, pending or preparing registration (`internal/releases/preparation.js:50-61`). I found no hook contest between the two release systems.
- A verdict saved at completion by the run's own release, under commitment 16, fits the existing rule that a later runtime judges a stale rule identity again (`internal/runtime/settled-verdicts.js:11-18`).
- Setup rewrites paths inside a store that it moves out of `.claude` (`internal/setup.js:360-390`). Commitment 1 ends that move. The user settled that those stores stay, so I raise nothing.

## What I could not check

- I ran no tests and no runtime operation. Every claim rests on reading code and text.
- I did not verify how Claude Code or Codex loads replaced hook definitions into an open session, or what an open 3.3.x session does after its hooks are replaced beyond the preparation path above.
- I did not read the specs listed under "Earlier specs", `VISION.md`, `WORKFLOW.md` or `.nightshift/REVIEW.md` in full, so a conflict with one of them may remain unseen.
- I did not confirm whether an in-host subagent sends runtime operations under the owner's session in practice (F3). The runtime reference at line 93 only shows that such workers are registered.
- I did not verify the maps' line references except where a finding cites a file that I opened myself: `progress.js`, `continuation-health.js`, `notice.js`, `preparation.js`, `settled-verdicts.js`, `store.js:55-71`, `lifecycle.js:1606` and `:2207`, and `REFERENCE.md:37`, `:129-135`.
- I did not assess whether the differential test against 3.3.58 can be produced through public operations, including the adoption step.
