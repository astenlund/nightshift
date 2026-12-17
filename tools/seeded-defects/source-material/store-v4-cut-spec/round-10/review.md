clean

I found no critical or important finding in `C:/Git/nightshift/.nightshift/specs/store-v4-cut.md`. I report five minor findings below. Each is an improvement that the spec works without.

## Findings

### F1 (minor): the spec does not say which release's instructions a controller follows when its session loaded another release

Quoted passage, commitment 16: "A session that takes over a run therefore works with that run's release, even if it used another release before. A new run uses the installed release".

Concrete case: a Claude Code session opens under v4.0 and loads that release's skill text. Another session starts later, the plugin updates, and its preparation makes v4.1 the installed release. The first session then hands over. Under commitment 16 the new run uses the v4.1 runtime, but the controller holds the handover skill and the operating brief of v4.0. Today the session keeps one release for instructions and runtime together.

Evidence:
- `C:/Git/nightshift/internal/releases/service.js` line 763 loads the hook handler from the bundle that the session is bound to, and the SessionStart text at line 766 tells the session "Bound resources: ... Use this binding for all Nightshift work".
- The release map (`C:/Git/nightshift/.tmp/step5-912dcd4d/release-map.md`, section 5 item 3) says that a bound session keeps its release for a new handover (`service.js:453`). I did not re-read line 453 itself.
- `C:/Git/nightshift/skills/handover/SKILL.md` line 18 points the controller at the brief by a path relative to the skill.

Commitment 13 also keeps "the lookup from a session or run to its release", and the spec does not say what a session's release still decides once a new run uses the installed release.

Consequence if unfixed: an implementer can satisfy the commitment while a controller follows an older brief against a newer runtime. I expect mismatches to show up mostly as refusals that name a way forward, so I rate this minor. I could not check which copy of a skill an open Claude Code session reads after a plugin update.

### F2 (minor): the report of unfinished work commits to one way forward only

Quoted passage, commitment 2: "Every v4 handover, and every new review context, looks at the old store and waits while the list holds work that no earlier decision covers, until the user decides to leave it."

Concrete case: a user whose marketplace updates the plugin automatically has a stopped 3.3.x run that they mean to finish. The next session runs v4. The handover lists the run and waits for a decision to leave it. Commitment 20 puts the instruction to finish on 3.3.x in the release notes, which this user did not read before the update. Nothing in commitment 2 or in the acceptance line "An old store" requires the report to say that the work can still be finished by going back to 3.3.58, whose copies and records stay on disk (commitment 17).

Evidence: the governing requirement gives two outcomes ("the user finishes it on 3.3.x before upgrading, or decides to leave it"), and the spec's own text carries only the second into the report. Commitment 4 holds refusals to a higher standard: "a refusal that named a deleted operation names a way that still exists".

Consequence if unfixed: a user may leave work that they wanted to finish because the report offers no other choice. The work is not lost, and the user can recover once they learn the route, so this is minor.

### F3 (minor): "each pass keeps at least one" is stated without the exception that commitment 7 creates

Quoted passage, commitment 5: "Where a verdict is missing, each pass keeps at least one, so repeated attempts always advance, and no project can reach a state from which neither a handover nor a close is possible."

Concrete case: the only record without a verdict is a completed delivery whose judgment must read a body over 64 MiB, or lost evidence. No pass can keep a verdict for it, so repeated handovers do not advance. The way forward is the `close` of commitment 7, and the acceptance line "No lockout" accepts "a handover or a close" for exactly this store.

Evidence: `verifyArtifacts` refuses a body over its bound in `C:/Git/nightshift/internal/runtime/artifact-hydration.js` (the store map cites line 74; the 64 MiB limit is at line 7 by the same map), and the bug "A superseded snapshot over 64 MiB makes a completed delivery unavailable" in `C:/Git/nightshift/.nightshift/BUGS.md` line 595 records the writer as uncapped.

Consequence if unfixed: an implementer may read the first clause as an unconditional property and write a test for it that cannot pass, or may tell the user to retry a handover that can never advance. The final clause of the sentence and commitment 7 together still give the right outcome, so this is minor. It also means a legitimately completed delivery with a large body that its judgment reads ends as an administratively closed record that names "lost" evidence. The spec accepts that in its acceptance line, so I raise it only as part of this finding.

### F4 (minor): the feature record does not hold three decisions that the spec rests on

Quoted passage, spec: "On 2026-12-17 the user agreed that a Claude Code controller no longer records a continuation outcome, as commitment 11 says." Also: "The same day the user agreed the recorded wait in commitment 10 and commitment 20".

Concrete case: a reader who takes the record as the owner of scope and decisions, as the worklist's Step 5 line says it is ("which owns the scope and decisions", `C:/Git/nightshift/.nightshift/reports/assessment-worklist-20261018.md` line 20), finds no entry for the recorded wait, for the confirmation before publication, or for the removal of the continuation record on Claude Code. The record's last decision is dated 2026-12-16 (`C:/Git/nightshift/.nightshift/features/store-v4-cut.md` line 28), and its list for that day also omits several readback items that the spec carries (worker ticks outside the revision, the verdict saved at completion, hook text identical across releases, copies never deleted).

A second point in the same record: the decision of 2026-11-09 (line 22) still says that `compact-history` moves to the surviving administrative entry. Only the entry of 2026-12-16 six lines later reverses it, and the earlier entry carries no note.

Consequence if unfixed: the spec governs, so the delivery builds the right thing. The record misleads only a reader who stops at it.

### F5 (minor): three commitments have no acceptance line of their own

Quoted passages:
- Commitment 11: "A Codex controller still attempts and records its native goal as today."
- Commitment 16: "A new run uses the installed release".
- Commitment 3: "The `compact-history` action, its offers in Ready and its leftover handling are deleted."

Concrete case: the acceptance line "Hook evidence" tests only the Claude Code side ("On Claude Code, work starts after a handover without a continuation record"). The removal touches code that both hosts share: `CONTINUATION_KINDS` and `continuationOutcomeCurrent` in `C:/Git/nightshift/internal/runtime/continuation-health.js` (lines 9 and 92 to 99) and the refusal at `C:/Git/nightshift/internal/runtime/lifecycle.js` lines 1606 and 2207. An implementer who removes the refusal for both hosts passes every listed line unless the differential test happens to include a Codex sequence, which the spec does not require. The "Releases" line likewise shows that an update leaves a running run alone, but not that the next new run uses the updated release.

Consequence if unfixed: the suite that the user approves could pass while the Codex goal step is gone. The differential test may cover it, so this is minor.

## Points I checked and found consistent

- **Freeze triggers against later closing work (commitments 5 and 6).** The triggers in `C:/Git/nightshift/internal/runtime/settled-verdicts.js` lines 28 to 51 admit a run that moves to a higher revision, so a verdict saved at completion does not block the closing writes that follow it.
- **Reading an old store without changing it (commitment 1).** `C:/Git/nightshift/internal/runtime/store.js` line 74 sets no WAL mode, and the runtime already opens stores read-only in `close.js` lines 90 to 227, so a read leaves no sidecar files.
- **The busy read (commitment 10).** The code `runtime-ownership-busy` comes from the project write lock (`store.js` line 177, `C:/Git/nightshift/internal/unwrap-lock.js` lines 18 and 94), and `hook.js` line 124 turns it into the end of continuation. The commitment removes that path.
- **`/clear` (commitment 12).** `close` reads the same eligibility as adoption (`close.js` line 270, `ownership.js` line 135), as the commitment says. A report can be confirmed by a session other than the owner (`cli.js` lines 96 to 104), so a cleared window is not stuck on a complete run.
- **Session identity without a SessionStart event (commitment 11).** The handover skill carries `${CLAUDE_SESSION_ID}` (`skills/handover/SKILL.md` line 8), so "unconfirmed" with no SessionStart event can still start work on Claude Code.
- **Entries the spec settles.** I read the six bug entries and the Exploring draft. Each open question in them maps to a commitment (2, 7, 10, 11, 14), and the Codex trust bug stays open for the part that the Boundaries name.
- **The feature record's carried fixes.** All six map to commitments 5, 8, 14 and 18.

## What I could not check

- I ran no tests and no prototype. Every statement about v4 is a reading of the spec against the 3.3.58 code.
- I did not read `VISION.md`, `WORKFLOW.md` or `.nightshift/REVIEW.md` in full. I searched `VISION.md` and `WORKFLOW.md` for continuation and hook rules only. `WORKFLOW.md` lines 31 and 33 conflict with commitment 11, and the spec's "Earlier text" section names that file for amendment.
- I did not read the specs that the spec lists as superseded, nor the 23 other spec files that mention the removed machinery, so I cannot say whether the list under "Among the superseded specs" misses one that matters.
- I could not check host behavior: whether Claude Code loads newly registered hooks into an open session, which skill text an open session reads after a plugin update, and what Codex ties hook trust to.
- I did not verify that 3.3.58 can run under a differential harness through its public operations, or that the suite can produce "one process, two sessions" for the `/clear` cases without the injected dependencies that today's tests use (`service.js` line 723, `nativeOwner`).
- I did not read `tests/` or `tools/` beyond the file names that the maps cite, and I did not open the live registry.
- The brief was not on disk when I started. I listed file names in `C:/Git/nightshift/.tmp/step5-912dcd4d` to look for it, and I read only the brief and the two maps there.
