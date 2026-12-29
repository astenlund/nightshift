# Origin of the bugs and quick wins added from 2026-12-14 to 2026-12-27

Dec 28, 2026

This report holds the classification by hand behind number 8 of the fortnightly check in [the assessment worklist](assessment-worklist-20261018.md), for the check of 2026-12-27. It covers every entry that a commit added to [BUGS.md](../BUGS.md) or [QUICK_WINS.md](../QUICK_WINS.md) after `234854fb6ffa37e7a41e79182d738aca318f4f14`, the last commit that [the previous report](origin-classification-20261214.md) counted. The last commit counted here is `844c68a5ae251a61253af22c93e39fea0e5716d9`, authored on 2026-12-25, because no later commit authored by 2026-12-27 touches the indexes. The rules are those of the previous report, unchanged, and that report states them in full. In short, a bug counts as a review fix only when a repair that answered a review finding introduced the defect. A quick win counts as a review fix whenever a review raised it.

The maintainer accepted this classification on 2026-12-29, with the doubts under [Contestable classifications](#contestable-classifications). The column "Now in" shows where each entry stood at `d63e11ae`, before the pruning pass of 2026-12-28 to 29 merged or moved several of them.

## Method

A scratch script compared the `### ` headings that the window's commits add to either index with the headings that the six index and history files held at the start. Of the 50 commits that touch either index, the first is `3cfc68bd`. The script found 36 new titles, 12 of them bugs. Four titles are left out because they are not new entries:

- The quick wins "Correct the instruction texts deferred from 3.3.51 and report an uninspectable wait helper as unknown" and "Correct backlog template claims and close their procedure gaps" merge earlier entries.
- The bug "A review can describe content other than what its private copy holds" merges three bugs that are counted here one by one.
- The bug "A release-recovery test fails under the full suite's default concurrency" is a new name for an entry that the previous report counted.

That leaves 32 entries, 10 bugs and 22 quick wins. Each was classified from its whole text as it was first added. The commit `d63e11ae`, which added four quick wins, was authored on 2026-12-28, so those entries belong to the next check.

## Results

| Window | Entries | Bugs: original, review fix, instruction change, unclear | Quick wins: original, review fix, instruction change, unclear | Number 8 |
| --- | --- | --- | --- | --- |
| 2026-12-14 to 2026-12-27 (read 2026-12-28) | 32 | 9, 0, 0, 1 | 6, 12, 4, 0 | 0 bugs and 12 quick wins |

Ten of the 12 review-fix quick wins come from the delivery `04601ebb` of release 4.0.0, and one comes from the delivery `f4778563` of release 4.0.1. Reviews in other projects raised the last one.

## 2026-12-14 to 2026-12-27

| Entry | Added | Index | Now in | Origin | Deciding text |
| --- | --- | --- | --- | --- | --- |
| A spec review can record a snapshot of its spec that differs from what the reviewer read | 2026-12-14 | BUGS.md | merged into "A review can describe content other than what its private copy holds" | original implementation | the two reads "predate 3.3.58" |
| A review's patch can show content that its private copy does not hold | 2026-12-14 | BUGS.md | merged into the same bug | original implementation | "Version 3.3.57 already built the tracked and untracked patches between capturing the context snapshot and copying the files" |
| A review can receive check evidence that does not match its private copy | 2026-12-14 | BUGS.md | merged into the same bug | original implementation | "reads the live checkout again after capturing the context snapshot" |
| A lead can keep asking for narrower probes with no per-lineage bound | 2026-12-14 | BUGS.md | BUGS_HISTORY.md | original implementation | "Neither the operating brief nor the runtime limits how often one lineage is resumed after probes" |
| Setup inserts a missing history section after the entries | 2026-12-14 | BUGS.md | BUGS.md | original implementation | "`composeFile` ... appends the new section when it finds none" |
| The Vibe pre-launch check refused a Vibe version it had passed, and its message points at the version gap | 2026-12-20 | BUGS.md | BUGS.md | unclear | "Nobody established what made Vibe exit with code 2" |
| The Stop hook mishandles failed and contended reads on a known owner's Stop | 2026-12-23 | BUGS.md | BUGS.md | original implementation | "Fresh code assessments raised each of them"; no case names a repair as its cause |
| A v4 session can publish a 3.3.x bootstrap as the v4 launcher after a downgrade | 2026-12-23 | BUGS.md | BUGS_HISTORY.md | original implementation | the release service "publishes any installed release that ships `administration.js`" |
| Hooks find no project from a junction into a checkout's subdirectory | 2026-12-23 | BUGS.md | BUGS.md | original implementation | "3.3.58 behaves the same way" |
| 4.0.0 never re-registers its hooks once its store holds a registration | 2026-12-24 | BUGS.md | BUGS_HISTORY.md | original implementation | "preparation runs `service.setup` only when the registration is missing, pending or still preparing" |
| Tell reviewers how a bare probe executable resolves on Windows | 2026-12-14 | QUICK_WINS.md | merged into another quick win on 2026-12-15 | instruction change | "Review-prompt or reference changes" |
| Close procedure gaps in the backlog templates | 2026-12-14 | QUICK_WINS.md | merged into "Correct backlog template claims and close their procedure gaps" | review fix | "Reviews in other projects found each gap" |
| Report when a run changes the review model that judges it | 2026-12-16 | QUICK_WINS.md | QUICK_WINS.md | original implementation | "neither status nor the dispatch says that the run changed its own review rules" |
| Remove the progress and legacy-input code that the store v4 cut left unreachable | 2026-12-23 | QUICK_WINS.md | QUICK_WINS.md | original implementation | "The cut removed the only caller of `establishClosingContext`" |
| Parse only the settled records that lack a verdict at handover | 2026-12-23 | QUICK_WINS.md | QUICK_WINS.md | review fix | "which the third fresh code assessment raised" |
| Count only judgments that can save a verdict toward a creation pass's guarantee | 2026-12-23 | QUICK_WINS.md | QUICK_WINS.md | review fix | "which the fourth fresh code assessment raised" |
| Retire the .claude layout handling | 2026-12-23 | QUICK_WINS.md | QUICK_WINS.md | review fix | "which the fifth fresh code assessment raised" |
| Judge the active selection first on Ready's read-only path | 2026-12-23 | QUICK_WINS.md | QUICK_WINS.md | review fix | "which the sixth fresh code assessment raised" |
| Open v4 stores through the shared read-only helper in the fortnight tool | 2026-12-23 | QUICK_WINS.md | QUICK_WINS.md | review fix | "which the seventh fresh code assessment raised" |
| Tell Ready which process asks after /clear | 2026-12-23 | QUICK_WINS.md | QUICK_WINS_HISTORY.md | review fix | "which the eighth fresh code assessment raised" |
| Open the v4 store through runDatabase in the pair benchmark | 2026-12-23 | QUICK_WINS.md | QUICK_WINS.md | review fix | "which a closure resume of the eleventh fresh code assessment raised" |
| Serve SessionStart from the installed release when no unfinished run is owned | 2026-12-23 | QUICK_WINS.md | QUICK_WINS.md | review fix | "which a closure resume of the thirteenth fresh code assessment raised" |
| Gate the release manifest on the launch table's entries | 2026-12-23 | QUICK_WINS.md | QUICK_WINS.md | review fix | "which the fourteenth fresh code assessment raised" |
| Allow inline Exploring drafts | 2026-12-23 | QUICK_WINS.md | QUICK_WINS.md | review fix | "which its last fresh closing review raised" |
| Show the /clear notice to the user and name a pending morning report | 2026-12-24 | QUICK_WINS.md | QUICK_WINS_HISTORY.md | original implementation | "The notice reaches only the model"; seen in the installed-host checks |
| Close the wording gaps left in the 4.0.1 documentation | 2026-12-24 | QUICK_WINS.md | QUICK_WINS.md | review fix | "The last fresh documentation review of the task raised the others" |
| Refuse recorded checks that cannot test anything | 2026-12-25 | QUICK_WINS.md | QUICK_WINS.md | original implementation | "the runtime's `check` operation accepts a request that cannot give the evidence that the check's name promises" |
| Raise departures from the agreement before the first review | 2026-12-25 | QUICK_WINS.md | QUICK_WINS.md | instruction change | the operating brief "names no moment at which the controller checks for them" |
| Warn about unrecorded workers before every takeover | 2026-12-25 | QUICK_WINS.md | QUICK_WINS.md | instruction change | "The handover skill ... gives that warning only after `/clear`" |
| Say that new hooks may already work after setup | 2026-12-25 | QUICK_WINS.md | QUICK_WINS.md | original implementation | "The text is in `hookEvidence` in `internal/runtime/reminders.js`" |
| Name the wrong operation when review receives a skeptic's receipt | 2026-12-25 | QUICK_WINS.md | QUICK_WINS.md | original implementation | "Only afterwards does it refuse the kind with `wrong-review-kind`" |
| Remove inbox reports once a session has handled them | 2026-12-25 | QUICK_WINS.md | QUICK_WINS.md | instruction change | "Add a lighter route to the skill" |

## Contestable classifications

- "Close procedure gaps in the backlog templates" is a review fix because reviews found each gap, as the previous report read the entry about template claims. Read as field reports from the inbox, it would be an instruction change, and number 8 would read 11 quick wins.
- "Say that new hooks may already work after setup" is original implementation because the text that it changes first is in runtime code. The skill, the operating brief and the reference relay that text, so it could be read as an instruction change. Number 8 would not change.
- "The Stop hook mishandles failed and contended reads on a known owner's Stop" and "A v4 session can publish a 3.3.x bootstrap as the v4 launcher after a downgrade" come from a delivery that had at least 14 fresh code assessments. Neither entry says whether a repair in that delivery introduced the defect, and nobody traced it. A trace could move them to review fix and change the bug half of number 8.
