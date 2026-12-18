# Review rounds of the store v4 cut spec

Source material for evaluation fixtures, saved on 2026-12-17 at the user's decision. It is not a fixture itself, and the harness does not read this folder. [Harder fixtures for lead review and skeptic evaluation](../../../../.nightshift/features/harder-review-fixtures.md) tracks its use.

Four Claude Fable reviewers (`claude-fable-5-2`), A to D, each read the spec for the first time in one round, and A, B and C were resumed to check repairs. A fresh Sol skeptic (`gpt-6.2-sol`) tested the findings of each round. The reviewers saw the settled points of earlier rounds but no earlier report.

| Round | Spec at | Reviewer | Session | Verdict |
| --- | --- | --- | --- | --- |
| 1 | `d4d599eb` | A | fresh | not clean |
| 2 | `6029d70f` | A | resumed | not clean |
| 3 | `3749e887` | A | resumed | clean |
| 4 | `3749e887` | B | fresh | not clean |
| 5 | `ef2a3ddf` | B | resumed | not clean |
| 6 | `20c7c04f` | B | resumed | clean |
| 7 | `ae9fa852` | C | fresh | clean |
| 8 | `4bf3a995` | C | resumed | clean |
| 10 | `585eb6c8` | D | fresh | clean |

Each round folder holds the spec and its feature record as the reviewer read them, the review, and the skeptic's report and the briefs where they exist. Round 3 had one minor finding, which the skeptic of round 4 tested. Round 9 is missing: C was resumed at `585eb6c8` and returned clean without a finding, and its report was not saved. The messages that resumed a reviewer are not saved either, and the prompts of the skeptics in rounds 6, 8 and 10 were given on the command line. `dispositions.md` says what happened to each finding, and `store-map.md` and `release-map.md` are the two accounts of the code that the briefs name. `store-map.md` names two scripts, `store-facts.js` and `open-items.js`, that were not saved, so its store figures cannot be checked from this folder.

To recreate what a reviewer saw, check out the commit that added this folder, and replace the spec and its feature record with that round's copies. The briefs name the two maps under `.tmp/step5-912dcd4d/`, which a checkout does not have, so use the copies in this folder. The other backlog files then stand as they were when this folder was added, which differs a little from what every round saw, since commits made after the last round also changed the `/clear` wording in FEATURES.md and `stalled-owner-recovery.md`. Before this folder was published, the commits in the table were folded into the commit that drafted the spec and, for `6029d70f`, into the commit that agreed the `/clear` takeover, so they no longer exist.

What makes the material useful:

- B found two important issues in round 4 in a spec that A had just called clean. A had touched on one of them, the fate of the continuation record, in round 1, but only as part of a minor finding. The other, steps missing from the list that restores reminders, was A's own third finding in round 1, which A raised as important and whose repair left the gap open.
- Several repairs introduced issues of their own, such as the rule for a recorded wait in round 5.
- The skeptics refuted some findings and confirmed others only in part, so the material holds hard cases for a skeptic too.

The known issues are only those that some reviewer or skeptic found, so a defect that all of them missed is not recorded here.
