clean

I read the diff from `ef2a3ddf` to HEAD (`20c7c04f`) of `C:/Git/nightshift/.nightshift/specs/store-v4-cut.md` and reassessed the changed passages against the rest of the spec, which is otherwise the text I reread in the previous round. The feature record did not change in this step. I did not open the skeptic's report.

## Repairs

| Finding | Closed? | Basis |
| --- | --- | --- |
| F8 (important) | Closed | Commitment 10 now says that a recorded wait "covers the next end of a turn and nothing after it", and that a controller that forgets "gets an ordinary reminder". The window in my case is gone: after the user's answer, the first turn that ends without a new wait draws a reminder. The acceptance line tests exactly this ("the next turn that ends without a new wait, while work remains, draws a reminder"). The three cases in the continuation bug (`.nightshift/BUGS.md:541-549`) and the Exploring draft (`.nightshift/FEATURES.md:655`) are still served, because each of them is one turn end followed by a notice or an answer that starts a new turn. The repair also removed text: the rule with its three exceptions is gone. |
| "No refusal names a deleted operation" (minor) | Closed | The acceptance line now reads "A refusal that sent the user to a deleted operation in 3.3.58 names a way that exists", which a suite can show for a known set of refusals and which matches commitment 4. |
| Commitment 2, busy store at a new review context (skeptic's note) | Closed | Commitment 2 now names "a handover or a new review context". |
| F9 and the retry answer | Refuted by the skeptic | I do not raise them again. |

## F10. Minor: commitment 10 does not say that using up a wait writes no revision

Quoted passages: commitment 10, "A recorded wait covers the next end of a turn and nothing after it: the hook lets that turn end without a reminder". Commitment 8: "The count lives outside the revisioned state, so a reminder never makes a request stale." Acceptance: "neither a reminder nor a progress report makes a concurrent request stale".

Concrete case: a controller launches a background script that reads status and then sends a dispatch, records a wait for that work, and ends its turn. This is the pattern in DLSS5-Bot delivery `54eb000d` in the continuation bug (`.nightshift/BUGS.md:545`). With a wait that lasts one turn end, the Stop hook must now mark the wait as used when the turn ends, so the hook writes at the moment when a request stamped with the earlier revision is in flight. Commitment 8 puts the reminder count outside the revisioned state for this reason, and commitment 11 does the same for hook events. Commitment 10 says nothing about where the wait or its use is stored, and the acceptance line names only reminders and progress reports. An implementer who keeps the wait in the run's state, so that status can show it, and clears it from the hook brings back the refusal `stale-owner` that the carried fix on the Stop hook reminder race removes (feature record, Carried fixes). The harm is a refused request that a retry clears, so I rate it minor. An implementer who reads commitments 8 and 11 would probably choose correctly, which is why I do not rate it higher.

## No other issue or regression found

- Commitments 8, 10 and 11 are consistent with each other: a wait neither counts as a reminder nor restores the reminders, and a turn that ends under a wait can still record the Stop event that makes status say "confirmed".
- The sentence "Status shows the latest wait with its reason and time" still has what it needs after the start time was dropped.
- The remaining text is unchanged from the previous round, and my earlier findings on it are closed, refuted or settled.

## What I could not check

- I ran no tests and no runtime operation.
- I did not read the skeptic's report, so I rely on the coordinator's account of its verdicts.
- I did not verify on a live host that a subagent's completion notice or a task notification always starts a new turn of the controller on Claude Code and on Codex. The one-turn wait depends on that, and the bug entry reports it for Claude Code only.
- I did not reread the earlier specs, `VISION.md`, `WORKFLOW.md` or `.nightshift/REVIEW.md` in this round.
