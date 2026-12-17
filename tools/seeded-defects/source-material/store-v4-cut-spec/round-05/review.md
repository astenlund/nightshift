not clean

I reread the whole spec `C:/Git/nightshift/.nightshift/specs/store-v4-cut.md` and the feature record `C:/Git/nightshift/.nightshift/features/store-v4-cut.md` at HEAD (`ef2a3ddf`), and I read the diff from `3749e887`. One new important finding (F8) comes from the repair of F3. I did not read the skeptic's report, because the brief limits what I read in that folder.

## Repairs of the confirmed findings

| Finding | Closed? | Basis |
| --- | --- | --- |
| F1 (important) | Closed | Commitment 11 now says that on Claude Code the continuation record "and the refusal that asks for it go", that the handover tells the user when no SessionStart event shows the hooks run, and that Codex keeps its native goal. The Boundaries carry the exception, the authority paragraph dates the decision to 2026-12-17, and the acceptance line "On Claude Code, work starts after a handover without a continuation record" can show it. This covers both refusal sites (`internal/runtime/lifecycle.js:1606` and `:2207`). |
| F1, bundled notice (minor) | Closed | "The bundled notice warns only when the host setup is missing." This replaces the activation condition at `internal/releases/notice.js:30`. |
| F2 (important) | Closed | Commitment 8 now states the property once, against 3.3.58, without an enumeration, and the acceptance line follows the same wording. The suite must still enumerate the kinds from `internal/runtime/progress.js:133-204`, and the user approves the suite. |
| F3 (minor) | Closed as raised, but the repair opens F8 | The acts that end the wait are now defined, and the acceptance line tests a status read and the end of one of two workers. |
| F4 (minor) | Closed | Commitment 2 separates a briefly busy store from an unreadable one and asks for a retry, and the acceptance line covers it. |
| F6 (minor) | Closed | Acceptance lines now exist for commitments 4, 7, 14, 17 and 18. See F9 for one of them. |
| F7 (minor) | Closed for the guard, open for the decisions | The record's carried fix now says that the cut removes the guard. The record's Decisions still lack the decisions of 2026-12-16 that I listed, and the decision of 2026-12-17. The spec's authority paragraph carries them, so this misleads no implementer. |
| Commitment 12, "finished" (earlier reviewer, minor) | Closed | The live test now covers "a previous run that is complete with its report delivered, and an unfinished one". |

## F8. Important: after the repair, a recorded wait can silence the hook long after work has resumed

Quoted passage (commitment 10): "The wait ends by itself with the next recorded step that would restore the reminders, so it cannot stay on once work resumes. Reading status, waiting on a worker and the end of one worker do not end it."

Concrete case: a controller records a wait for the user's answer on an active task. The user answers at 23:00 and leaves. The controller starts implementing. The steps that restore reminders in 3.3.58 are credits such as a passed check on changed inputs, a usable review receipt, a task stage transition or a resolved follow-up (`internal/runtime/progress.js:150-193`). Editing files, registering a worker and sending a dispatch are not among them, and the task is already started, so `task-started` gives no new credit. Until the first check passes or the first receipt arrives, the wait stands, and "the hook lets turns end without reminders". If the controller's turn ends early in that stretch, nothing continues the run, and status still shows the wait. The same holds when a sole in-host subagent ends: "the end of one worker" does not end the wait, and the controller's integration work that follows earns no credit for some time.

The clause "so it cannot stay on once work resumes" therefore does not follow from the rule before it. The earlier text ended the wait when "the owner next works on the run", which was ambiguous (F3) but closed this window. The Exploring draft that commitment 10 claims to settle asks for a balance "against the risk of accidentally leaving the stop hook disabled" (`.nightshift/FEATURES.md:655`). The acceptance line tests only that the wait "ends with the next step that restores reminders", so the suite would pass with this window open.

The harm is a stalled unattended run, not lost data, and the user recovers it on return. I rate it important because the unattended run is the case that the Stop hook exists for. The last sentence, "Ending it needs no authority from the user", suggests that the controller can also end the wait itself, but the commitment does not say so, and a controller that forgets is the accident in question.

## F9. Minor: one new acceptance clause may not be producible under the suite's own rule

Quoted passages: "The suite of commitment 19 runs through the public operations, not through internal modules". New line: the launcher "survives a file that disappears during its check".

Concrete case: the vanished file is a race between `existsSync` and `lstatSync` (the feature record cites `internal/releases/registry.js`). No sequence of public operations produces that race on demand. The suite needs an injected fault, as the skeptic accepted for evidence reads with `tests/fixtures/creation-budget.cjs`. If the user accepts the same device here, this finding falls away. I raise it because the acknowledgement covers evidence reads only.

## Where a repair added more than it needed

- F3: the repair replaced one clause with a rule, three named exceptions and an acceptance clause. The exceptions are what opens F8.
- F6: the new **Refusals** group and the additions to **Releases** and **No lockout** are five acceptance clauses for five commitments. That is proportionate to the finding. "No refusal names a deleted operation" is a property of all refusal texts, which a suite of operation sequences can show only for the refusals it happens to produce.
- F4: the repair added a retry and a second kind of handover answer ("asks for a retry, not for a decision"). One sentence that a busy store is not unreadable would have carried the same commitment.
- F1, F2 and F7 removed or replaced text without adding machinery.

## No other regression found

- Commitment 8 and commitment 10 now share one definition of a restoring step, and the acceptance lines use it.
- Commitment 11, the Boundaries and the authority paragraph agree on the Claude Code change. The Stop hook handler is the same for both hosts (`internal/runtime/hook.js:72-126`), so "confirmed" keeps its meaning on Codex.
- Commitment 16 still says "operations on a finished run". The skeptic refuted F5, so I do not raise it again.

## What I could not check

- I ran no tests and no runtime operation.
- I did not read the skeptic's report, so I rely on the coordinator's account of its verdicts.
- I did not check whether a recorded decision on a task agreement always produces a new credit in 3.3.58. If it does, the first case in F8 narrows to answers that the controller does not record through the runtime, as in delivery `49f1ed35` in the continuation bug.
- I did not reread the earlier specs, `VISION.md`, `WORKFLOW.md` or `.nightshift/REVIEW.md` for conflicts with the repaired text.
- I did not verify that every site that reads the continuation outcome on Claude Code is covered by "that record and the refusal that asks for it go". I checked the two refusal sites in `lifecycle.js` and the reference paragraphs at `internal/runtime/REFERENCE.md:37` and `:129-137`.
