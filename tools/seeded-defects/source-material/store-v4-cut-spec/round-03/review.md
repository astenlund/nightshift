clean

I read the changes to `C:/Git/nightshift/.nightshift/specs/store-v4-cut.md` between `6029d70f` and HEAD (`3749e887`) and reassessed the spec with them in place. "c4" means commitment 4.

## Whether each repair closes its finding

| Item | Closed | Note |
| --- | --- | --- |
| F14 (important) | Yes | c4 now says that setup no longer looks for retirement certificates in a run store, so no run store holds back an edit. The acceptance line now requires that setup applies template edits in a project with an old store, a v4 store or both. The list of earlier specs names setup's template adjudication. I checked that dropping the hold leaves no v4 gate exposed: the creation gate accepts a closed record on its own close row and does not re-read backlog destinations (`C:/Git/nightshift/internal/runtime/creation-consistency.js:97-115`), and only the retirement certificates, which c4 deletes, were checked against the backlog (lines 395-436). |
| F16 (minor) | Yes | c11 now separates the two reasons. The first reason comes with a way forward, and the second "is normal until the first turn ends and asks for nothing". |
| F18 (minor) | Yes | The section now applies to every conflicting earlier spec, has the delivery find each one, and names the three specs that I listed. |
| The wait's three places | Yes | c10 keeps status only. The acceptance line already said "shows in status". |
| The general rule about warnings | Yes | c18 no longer carries it, and c14 names the guard in `close` that reads activations among what goes, which settles the carried fix by removal. |

The new wording in c12 and its acceptance case ("complete and its report is delivered") agrees with today's code, where a complete delivery whose report awaits its recipient stays open (`C:/Git/nightshift/internal/runtime/run-overview.js:136-145`).

## Remaining issues

I found no critical or important issue, and no regression from this round's repairs.

### F21. c12 still uses "finished" once beside the new wording (minor)

Quoted: c12, "a new run starts as it would in any other session when the previous run is complete and its report is delivered. A live test of `/clear` comes first and covers both a finished and an unfinished previous run."

The first sentence now defines the case exactly, and the next sentence names the same case with the word that the repair replaced. A reader of the live test's scope could take "finished" as complete only, which is the case that still refuses a new run. The acceptance list uses the exact wording, so the suite is not affected.

## What I could not check

- I ran no tests and no host. The `/clear` behavior, hook reloading in open sessions and Codex trust remain as others recorded them.
- I did not read the second skeptic's full report. I took its verdicts from the coordinator's message.
- I did not read the three newly listed earlier specs in full, so I cannot say that the list now names every conflicting spec. The section no longer depends on the list being complete.
- For F14 I confirmed the gate's treatment of closed records in `creation-consistency.js` and did not trace every other reader of a close approval's follow-up destinations.
