not clean

One new important finding remains (F14). Every earlier finding that survived the skeptic is closed. I reread the whole spec at HEAD (`6029d70f`), the changed Scope sentence of the feature record and the changed Takeover bullet. "c2" means commitment 2 of `C:/Git/nightshift/.nightshift/specs/store-v4-cut.md`.

## Whether each repair closes its finding

| Finding | Closed | Note |
| --- | --- | --- |
| F1 | Yes | c2 now checks the old store at every handover and every new review context, and c17 states that nothing serializes 3.3.x writers and drops the message to old sessions. The acceptance list covers work added after a decision. |
| F2 | Yes | c2 lists only what the store states directly, counts retired and closed records as finished, and says the closing hold is not listed. c20 adds the user's confirmation for it. |
| F3 | Yes | c8 keeps every step that restores reminders today, and the acceptance list tests each kind. See F17 for a side effect. |
| F4 | Yes | c16 limits the run's release to operations that continue an unfinished run, and the acceptance list has a later release closing a run. See F15 for a side effect. |
| F5 | Yes | c1 stops setup from moving a store out of `.claude`, the definition of an old store names that folder, and the acceptance list covers it. |
| F6 | Yes | c11 says "confirmed" only after the owning session's first Stop event and states the limit. The `/clear` case became two cases that the host can produce. See F16. |
| F8 | Yes | Status and Ready show the wait. |
| F9 | Yes | c14 has the release reference say how to delete leftover compaction files. |
| F10 | Yes | The Scope sentence matches c1 and c2, and c18 carries both missing parts of the carried fixes. |
| F11 | Yes | c7 names "lost or too large", and the acceptance list separates a body that the judgment reads from one that it does not. |
| F12 | Mostly | c4 names the removed operations, c11 creates no failure or follow-up, c2 covers review contexts, and a section on earlier specs exists. The list of earlier specs is incomplete (F18). |
| F13 | Yes in the commitment | c5 says that the gate reads no evidence of a record with a verdict. The acceptance line may not be producible as worded (F19). |

The close claim in the Takeover bullet is correct: `closeVerdict` calls `adoptionEligibility` (`C:/Git/nightshift/internal/runtime/close.js:270`).

## Remaining issues

### F14. Setup's certificate hold has no stated fate, and it reads the old store through code that c4 deletes (important)

Quoted: c4, "the retirement and migration of legacy records are deleted with their tables. Code that surviving modules use from those files moves to a surviving owner." Acceptance, "Setup ... work in a project that holds only an old store, only a v4 store, or both, and setup says when it holds back an edit."

Case. The user runs init-backlog under v4 in any upgraded project, all of which keep `.nightshift/runs/state.sqlite`. Setup's template adjudication opens that file and reads its retirement certificates through `legacy-store`, `legacy-certificates` and `legacy-backlog` (`C:/Git/nightshift/internal/template-text/certificates.js:13-39`). When that read fails, it returns `unverifiable`, and setup then holds the edits to all four indexes, as the store map records (item 1 of its section 4). The hold exists so that a template edit does not stale a certificate that the 3.3.x creation gate checks. Under c2, v4 counts a retired record as finished from what the store states and checks no certificate, so the hold protects nothing in v4. The spec does not say that the hold goes. An implementer who follows c4's relocation sentence keeps the certificate reader, the artifact reader and the backlog entry hashing alive for old stores. An implementer who deletes them leaves every upgraded project with held template edits until the user deletes the old store by hand. The acceptance phrase "says when it holds back an edit" reads as if the hold stays. `setup-index-text-adjudication.md` states the hold as its commitment 13 and is not in the list of earlier specs. I did not raise this in the first round, although the store map named it.

### F15. "Finished" means two things, and one meaning moves an owner's closing work to another release (minor)

Quoted: c16, "so do `close`, `close-manifest` and operations on a finished run". c2, "A project whose old store holds only finished, retired or closed records hands over without a question" (acceptance).

In the code a finished run is one that is complete or closed (`C:/Git/nightshift/internal/runtime/statuses.js:12`). A complete run can still owe its report delivery and triage. In c2 such a run is unfinished work. In c16, read as the code reads it, the owner's report delivery and triage switch to the installed release when an update arrived during the run, while the session still follows the instructions of the run's release. Today a bound session keeps its own release for those operations (`C:/Git/nightshift/internal/releases/service.js:446-452`). The repair for F4 needed only close, `close-manifest` and a session other than the owner.

### F16. Every run starts as "unconfirmed" (minor)

Quoted: c11, "'unconfirmed' until then, with the reason: no SessionStart event from the session, or no turn that has ended with a Stop event yet. 'Unconfirmed' comes with a way forward".

Case. The user hands over and leaves. Status at handover always says "unconfirmed", because no turn has ended. A first turn can last hours. The normal start and a hook that never loaded differ only in the reason text, and the spec names no way forward for the normal start, where none is needed. A reader may learn to ignore the word.

### F17. c8 can be read as keeping the accounting that c4 deletes (minor)

Quoted: c8, "Every recorded step that restores the reminders today still does". c4, "The reminder accounting ... deleted".

Today a step restores reminders when it adds a new credit to a set of hashed achievements (`C:/Git/nightshift/internal/runtime/progress.js:140-196`). Exact equality with today, which the differential test could also demand, would need that set. The spec does not say that only the kinds of step carry over, and not the present method of telling a new step from a repeated one.

### F18. The list of earlier specs misses at least two (minor)

Quoted: "Where they conflict with this spec, these give way to it".

`ready-run-state.md` mentions compaction in 12 lines, including the offers that c3 deletes. `setup-index-text-adjudication.md` holds the certificate hold of F14. `post-completion-closing-hold.md` mentions accounting in 15 lines, and I did not read whether they conflict. The sentence limits the rule to the listed specs, so an unlisted spec formally stays in force.

### F19. One acceptance line needs a measure that public operations do not expose (minor)

Quoted: "Adding settled records and their evidence does not add evidence reads to a later handover." The suite "runs through the public operations, not through internal modules".

No result of a public operation that I know of reports how many evidence bodies a handover read. The suite needs a stated observable, or this line cannot be produced inside the suite.

### F20. c2 does not say what a decision covers (minor)

Quoted: c2, "waits while the list holds work that no earlier decision covers".

Case. The user leaves a running old run. A Codex session on 3.3.x later continues that run and adds follow-ups. The spec does not say whether the decision covers the run by its id, which would hide the new follow-ups, or covers each listed item. The acceptance line "Work added to the old store after a decision is reported" fits either reading for a new run and only the second for an old one.

## Where a repair added more than it needed

- c10 now shows the wait in three places: a line from the hook at each turn end, status and Ready. F8 needed one visible place. Status alone would do.
- c11 still records SessionStart events per session, but the verdict now rests only on the owner's Stop event. The SessionStart record serves only the wording of the reason.
- c18 gained a general rule, "A warning names only what the user can clear, with a way that works". The carried fix concerned one warning in close, which disappears with activations under c14. The general rule has no acceptance line.
- c12 gained "After `/clear`, a new run starts without a refusal when the previous run is finished". That follows from c14, which removes the activation that caused the refusal, so the sentence restates a consequence. Its acceptance case is still useful.

I found no contradiction that a repair introduced between commitments, apart from the points above.

## What I could not check

- I ran no tests and no host. The `/clear` behavior, hook reloading in open sessions and Codex trust remain as recorded by others.
- I did not read the skeptic's full report, only its lines on F1, F7 and F12.
- For F14 I read `certificates.js` and relied on the store map for the lines in `internal/template-text/index.js` that turn `unverifiable` into held edits.
- For F18 I counted matching lines in the three specs and did not read each match.
- For F19 I did not search every operation result for a read count.
