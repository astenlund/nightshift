# Pair review benchmark

Status: run and adjudicated on 2026-12-02 and 2026-12-03, with a supplementary repetition adjudicated on 2026-12-04; the results section holds the outcome. The draft parameters were agreed with the user in chat on 2026-12-02, together with the user's answers that day to the decisions the first draft left open. A plain review by Sol on 2026-12-02 raised six findings; the user had the fixes applied the same day. The publication review of 2026-12-04, by GLM reviewers whose findings a Sol skeptic tested, covered the revised text, and the user had its confirmed findings repaired. The user set the aggregate budget on 2026-12-03, as the section on budget and pacing says. It is the start of the second version of the suite that [the seeded-defect suite spec](seeded-defect-suite.md) anticipates, and it serves the decision that [Nightshift-hosted pair review](../features/pair-review.md) leaves to evidence: whether pair review should replace the single-lead loop.

## Question and hypotheses

The benchmark compares two ways of reviewing a change until it is clean: the single-lead loop that Nightshift ran at the time of the benchmark, before 4.0.2 started the fresh reviewer beside the resumed one (arm A), and the pair review recipe that the user has run by hand (arm B). The user's reasoning for pair review gives three hypotheses:

- **Diversity.** Two reviewers from different model families each assess the change on their own, so neither is anchored to the other, and they then work out the fixes together.
- **Continuity.** The reviewer that raised a finding helps fix it.
- **Blind spots.** The controller, which wrote the change, does not write the fixes. It checks the result after the pair finishes, so it can still catch gaps or misunderstandings.

The user predicts that arm B produces better fixes, takes fewer turns and less wall-clock time, and spends slightly more tokens because every round starts with two assessments. The benchmark states each prediction as a measurable comparison before any case runs, so that the result can confirm or refute the reasoning, not only pick a winner.

Two known differences between the arms could produce the predicted result without the three hypotheses. Arm B ends a round as clean under its own rule, and in arm B the skeptic's severity replaces the reviewer's, while in arm A the reviewer's severity still decides routing. The benchmark records each arm's deferrals and severity changes, so that a reader can see whether the stop rule rather than the shape of the loop explains a difference. Arm B also differs from the hosted pair mode here: as [the pair-review record](../features/pair-review.md) decided, the hosted mode drops severities and routes each finding by a fix-now or defer judgment, so the benchmark does not test that rule.

## Arms

Both arms run outside the Nightshift runtime, so that friction from the runtime, such as stale-evidence refusals and Stop hook text, affects neither arm. Both arms use the same two model families: Sol on Codex and Opus on Claude Code. GLM is left out, because it is admitted as a lead only and cannot take both sides of a pair. In both arms the controller is a fresh agent on Opus that is given its arm's procedure, the decision policy below, the case's governing requirement and the material that each of its steps needs. No role runs at max reasoning effort.

**Arm A: the single-lead loop.** A fresh Sol lead assesses the change with the prompt, schema, lens, severity rubric and review model that `buildPrompt` in `internal/runtime/review.js` builds, as the suite already does. A fresh Opus skeptic validates every finding. The controller disposes of each validated finding and repairs those it implements. It then resumes the raising reviewer to close each repaired critical or important finding. As the operating brief requires, that resumed reviewer also reassesses the full cumulative change, and a new required finding it raises is validated, disposed of and repaired before the fresh gate. A batch that repaired only minor findings goes straight to the fresh gate, as 3.3.45 provides, and the skeptic judges consequence and recovery, as 3.3.47 provides. A fresh lead then assesses the result. The case is clean when a fresh lead's first assessment has no critical or important finding that survives its skeptic and no surviving finding that an agreed commitment makes required.

**Arm B: the pair recipe.** The arm follows the recipe in the user's reference file for pair review, on the version of 2026-12-02. A Sol reviewer and an Opus reviewer each assess the change in a fresh context, and each reviewer's findings go to a skeptic from the other family. As the recipe requires, the controller then checks each refutation against the finding's own concrete case before the refutation counts. A refutation that fails the check leaves the finding unverified, and that finding survives at its reviewer's severity, because a refutation carries none of its own; a finding that the skeptic itself marks unverified keeps the skeptic's severity. When a critical or important finding survives, or a finding that an agreed commitment makes required, the two reviewers take alternating turns, starting with the reviewer a coin flip picks, until one turn accepts the other's complete proposal word for word or the pair reaches eight turns. A proposal quotes the exact current text and gives the exact new text. The harness applies the accepted proposal word for word and runs the checks, the controller reviews the result, and every round after an applied edit uses new reviewers. The case is clean when a round has no critical or important finding that survives its skeptics and no surviving finding that an agreed commitment makes required. Arm B uses this form of the recipe, in which the reviewers propose exact text and do not edit files, because it is the form the user has tested. The hosted form, in which reviewers commit in a worktree, waits for the confirmation run inside Nightshift, since how to confine a reviewer that can write files and how to set up dependencies in its worktree are not settled.

**Probes in both arms.** A reviewer or skeptic in either arm may return an incomplete assessment that asks for a deciding probe, as the first fresh assessment of more than one shortlisted case did. The harness runs the probe in an isolated copy of the case, and the same reviewer or skeptic is resumed with the result to complete its assessment. A probe may run only one of the case's configured commands, and may also supply files to write into the copy first, such as a mutated source for a mutation test. When the command is a check that depends on earlier checks, such as a test run that reuses the build, the harness runs those earlier checks in the same copy first, so that the probe tests what its files built. Because such files run with the user's rights and the copy is not a sandbox, the Opus controller inspects the command and every file before a probe that supplies files runs, as the operating brief requires of a controller, and declines any probe whose effects would leave the copy; the user chose this on 2026-12-02. A probe that supplies no files runs a configured command unchanged, so the controller does not inspect it. A reviewer that is still incomplete and has nothing left to ask for, whether its probes ran or were denied, is resumed once with an instruction to complete its assessment and mark what stays unverified. That resumed turn completes the same assessment, so it is not a new fresh round, and its tokens and time count toward the round it completes.

## Decision policy

In a real run, the user makes some decisions that a benchmark cannot wait for. Both arms apply the same written policy in place of the user, and record every decision the policy makes:

- Fix every finding that a surviving critical or important severity, or an agreed commitment, makes required.
- Defer every optional minor finding. In arm B, the harness drops any edit in a pair proposal that answers no required finding, and records each dropped edit, so that both arms leave optional findings unfixed. The user decided this on 2026-12-02 for comparison's sake, while hosted pair review will let the pair decide which optional findings get fixes, as [the pair-review record](../features/pair-review.md) states.
- Where a fix depends on a choice that only the user could make, choose the option that changes least.
- When arm B's pair reaches its eight-turn limit, apply nothing for the findings still in dispute and count them as not fixed, so that a real defect among them shows as an escaped defect, and record that the case reached the limit.
- Record every point that would have gone to the user, with the policy's answer.

## Cases

The cases are review cycles that took several rounds in real deliveries. They are mined from the run stores and Git history of projects that use Nightshift. The mining is read-only and spends no model tokens. A case qualifies when:

- its change is in the code category, preferably software source code, which no pair review run had tested before this benchmark;
- the historical loop took between three and eight completed fresh assessments of that kind, an incomplete assessment counting only once its resumed turn completed it;
- the state that the first fresh assessment reviewed can be rebuilt, either because it matches a commit or because the runtime's input cache still holds it; and
- its change is small among the qualifying cases, since fixture size dominates cost.

The benchmark uses six to eight cases, at most one of them from this repository, because its changes are heavy on instruction prose. Every case needs at least one confirmed critical or important historical finding: under the decision policy an arm defers every optional minor finding, so a case whose history holds only minor findings would come out clean in its first round and exercise no repair. Such a case may run as an optional control, which checks that both arms stop quickly when nothing serious is wrong.

The mining of 2026-12-02 read the run stores of disco-elysium-companion, FeatherPod-Private, Ring-O-Meter-Private, McpTools and this repository, and proposes these cases, identified by delivery run and task:

| Project | Run | Task | Fresh code dispatches | Completed fresh code assessments | Confirmed findings (critical or important) |
| --- | --- | --- | --- | --- | --- |
| FeatherPod-Private | `e7d1a3cd` | `probe-then-download` | 5 | 3 | 6 (2) |
| disco-elysium-companion | `3765cdf2` | `exhaustion-turn` | 5 | 4 | 17 (9) |
| Nightshift | `801754d2` | `completion-row-allowance` | 6 | 6 | 9 (1) |
| disco-elysium-companion | `7d13da3f` | `unoffered-file-tools` | 3 | 2 | 3 (2) |
| disco-elysium-companion | `5a3f909b` | `watcher-readout` | 3 | 2 | 5 (4) |
| FeatherPod-Private | `e86c2123` | `key-attempt-intake` | 5 | not counted | 3 (0) |
| Ring-O-Meter-Private | `e8720918` | `precommit-chain` | 6 | not counted | 7 (0) |

The counts come from each run's latest state; completed assessments were counted for the first five rows only. Under the rule on completed assessments, `unoffered-file-tools` and `watcher-readout` no longer qualify: each completed only two fresh assessments, below the minimum of three, because its first fresh assessment was incomplete and asked for a probe; that incomplete assessment had also raised most of the confirmed critical or important findings. Several confirmed critical or important findings also concern a design record, a report or a changelog rather than source code: the only one of `completion-row-allowance`, on `CHANGELOG.md`; both of `unoffered-file-tools`; and three of the four of `watcher-readout`. The last two rows have no confirmed critical or important finding, so they can serve only as controls. The set therefore needs further mining before it reaches six cases.

The mining of 2026-12-03 read the same run stores, the only ones on the machine, and checked each candidate's findings rather than counting them. Fifteen of nineteen candidates had a confirmed critical or important finding in source or tests whose files were all unchanged between the first reviewed snapshot and the snapshot of the assessment that raised it. For the cases considered for the set, a further check required that the run repaired the finding or the user kept it as required. `late-upload-outcome` in FeatherPod-Private run `11946094` had three, but none was repaired or kept, because the user closed that run before repairing them. The user then chose, for easier judging, cases whose historical known defects all lie in code. The adjudication after the runs later added minor defects in prose to several answer keys, such as bug records and history entries that a change left stale. With the pilot, the set is these six cases, each with an answer key, the case's truth file under `tools/pair-benchmark/cases`, that the user confirmed: the others on 2026-12-03, and the pilot's over 2026-12-02 and 2026-12-03, as the paragraph on its adjudication below describes:

| Project | Run | Task | Known defects |
| --- | --- | --- | --- |
| FeatherPod-Private | `e7d1a3cd` | `probe-then-download` | the pilot's adjudicated key |
| disco-elysium-companion | `7d13da3f` | `footprint-analyzer-hardening` | 1 critical, 1 important |
| disco-elysium-companion | `5a3f909b` | `provider-start-retry` | 1 important |
| disco-elysium-companion | `a69edaac` | `helper-cwd-length` | 1 important |
| disco-elysium-companion | `65584d32` | `concurrent-scratch-cleanup` | 1 important |
| Nightshift | `49f1ed35` | `repair-trace-survives-revalidation` | 1 important |

Four of the six cases come from one project, disco-elysium-companion, because the other projects had no further case whose known defects all lie in code, so the result speaks less for other kinds of code. Every case's first reviewed state was rebuilt from Git objects with each file's recorded hash verified, and its checks passed on the rebuilt state before any arm ran.

The pilot is `probe-then-download`, which changes C# source and tests. Its first fresh assessment (`0368387c`) raised one minor finding. The next (`aa45bed4`) raised the important finding `F1` on `FFprobeAudioDurationProbe.cs` and `TranscriptionBackgroundService.cs`, and both files were unchanged between those two snapshots, so `F1` was present in the first reviewed state and the historical first round missed it. After `F1`'s repair, `FFprobeAudioDurationProbe.cs` changed, and the following assessment (`2da15353`) raised the critical finding `url-probe-follows-urls-inside-uploads` on that changed file. The first draft of the answer key therefore recorded it as a historical regression, but on 2026-12-02 an independent Astra tester found it present in the first reviewed state, and the user agreed to record it as a known defect.

The pilot's first repetition ran on 2026-12-02. Both arms came out clean after one round and made no edits, so both ended with the same project tree, `0188c869`. Arm A's final assessment failed on a harness defect that was fixed afterwards. Because the final assessment receives only the final state, the diff, the requirement and the checks' recorded results, which are the same for the same tree, arm B's final assessment of that tree also stands as arm A's for this repetition, and arm A was not rerun for it.

The user adjudicated the pilot on 2026-12-02 and 2026-12-03 from the verdict table of the final assessment recipe below. The answer key holds 14 known defects present in the first reviewed state: the SSRF-style defect (critical), `F1` and a gap in the routing tests, which do not check that the URL probe precedes the download (both important), and eleven minor ones. One of the minor ones is the second SAS signing, which the user lowered from important: the user could not recall whether the requirement's "via the SAS URL" meant reusing the probed URL, and chose the controller's reading that it means a SAS URL for the original blob. The key also holds three minor regressions that repairs introduced, two of them from every repair that added a probe deadline and one from arm A's fix of the SSRF-style defect. One master-list entry, about a null event log in the test harness, was a false finding. The user left one more entry, a build warning about vulnerable transitive packages, out of the answer key. Of the three known defects rated important or higher, each arm fixed 4 of 9 over the three repetitions.

The replay was tried on 2026-12-02 with `unoffered-file-tools`, before it was found not to qualify. Its reviewed state was rebuilt from Git objects into a new repository holding a base commit and a change commit. All 571 files matched the hashes the first fresh assessment's receipt recorded, one of them after its CRLF line endings were restored. The change was 8 files, +26/-12, and the case's changed test file passed all 38 tests in the rebuilt state, with packages copied from the live checkout because the lockfiles were identical.

Each case is replayed from its first reviewed state in a fresh directory with no Git history after that state. A worktree is not enough, because it shares the project's object database, and a reviewer that can run Git could read the later fix.

## Truth and grading

A case's known defects are the historical findings that a skeptic confirmed and that the historical run repaired or the user kept as required, and that were present in the first reviewed state. Refuted and deferred historical findings are not known defects. A finding counts as present in the first state when every file it names is unchanged between the first reviewed snapshot and the snapshot of the assessment that raised it, or when the maintainer confirms it by reading the first state. A historical finding against code that a repair introduced is recorded as a historical regression and is not a known defect. The maintainer settles these historical entries when the case is built, before any arm runs. The answer keys also hold later entries: after the arms ran, the final assessment recipe below found further defects in the first reviewed state, and the user's adjudication recorded them as known defects, almost all of them minor. Only these later entries depend on the arms' output, because the master list merges the findings of the arms and of the final reviewers. In the pilot, one of them is important: the gap in the routing tests.

Because this truth comes from the historical loop, which had the shape of arm A, it favors arm A on recall. The maintainer therefore adjudicates by hand every finding of either arm that matches no known defect, and an adjudicated true finding counts for the arm that raised it. No model grades either arm. The maintainer also decides by hand whether each known defect was fixed or escaped. The grader's matching of findings to known defects by file and location is only a suggestion, since in the pilot it matched none of the findings that described the known defect.

**The final assessment.** When an arm ends clean, with failing checks after a clean round, at a cap or at arm B's turn limit, the harness runs the case's checks on the arm's final state, and one fresh GLM reviewer assesses the final state against the case's governing requirement, with no record of the arm's run. GLM takes neither side in either arm, so it judges both arms' results from outside both. Both arms' final states get the same brief and model. The maintainer adjudicates each finding of the final assessment that matches no known defect. A true defect that is present in the final state and was not present in the first state is a regression introduced by the arm, whether or not the arm's own rounds caught it.

## Final assessment recipe

The pilot showed that one final reviewer is not enough: on the same five final states, GLM, Sol and Opus each missed real defects the others found, all three agreed on a defect only once, and one GLM finding proved false. The user agreed on 2026-12-02 that each case's final states are graded by this recipe, the final assessment recipe, after both arms of every repetition have run; it goes beyond the in-run final assessment that the section above describes:

1. **Three blind reviewers per final state.** GLM 5.3, Sol and Opus each review every distinct final state with the same input: the final project, the diff, the governing requirement, the case's recorded check results and the same reviewer instruction. Their input sits outside the run records. Final states with the same project tree are reviewed once.
2. **A master list.** The controller merges every finding of every final reviewer, across the repetitions and both arms, together with any critical or important finding an arm raised during its rounds, into one list of distinct defects. Each entry states a claim about the code that a tester can check, and the concrete case it enables.
3. **One tester per state.** One Astra agent per state tests every master-list entry against that state, read-only: the first reviewed state (the baseline) and each distinct final state. States carry neutral labels, so no tester knows which arm produced a state, and each tester returns present, absent, partly present or undecided for every entry, with the deciding file and line. For each entry that holds in its state, the tester also says whether the entry's concrete case follows there, and checks the facts the case rests on, such as what bounds a call, what the tests exercise and what the code did before the change. The tester sets no severity. A copy holds the project's tracked and new files without Git history, the recorded build output for entries that only a build can decide, and the diff of the change as first submitted for review, so that the tester can check claims about the code before the change. The pilot's testers were first asked only whether each claim holds, and skeptics had refuted three of the entries they found present for their consequence alone; a second question to the same testers about the consequence found, for one of them, a case that the skeptics had missed, and the user then recorded that entry as an important known defect.
4. **A verdict table.** The controller maps the labels back and builds a table of entries against states. An entry present in the baseline and absent in a final state was fixed by that arm; an entry absent in the baseline and present in a final state was introduced by a repair. Where two states have the same tree, their verdicts measure the testers' consistency: in the pilot they agreed on 18 of 19 entries.
5. **Adjudication.** The maintainer adjudicates from the table and sets each entry's severity from the testers' answers on its consequence. An entry present in the baseline becomes a known defect in the answer key; an entry absent everywhere is a false finding.

In the pilot, the recipe's three final reviewers cost about 5.6M tokens beyond the in-run GLM final assessments, and the six testers 3.5M on Codex, between 0.43M and 0.71M each, and 2.8M more when they were resumed with the consequence question, about 12M in all. The scripts that ran it in the pilot were session tools, not part of the harness.

## Measures

Each arm runs each case twice, because repairs are model-owned and vary between runs.

- Fresh rounds to clean, counting completed fresh assessments, and fix turns within a round.
- Wall-clock time from the first dispatch to the clean verdict.
- Tokens to clean, by role, read from each host's native event files.
- Known defects still present in the final state.
- Regressions that a repair introduced: those a later round of the arm caught, and those only the final assessment or the final assessment recipe found.
- Fixes outside the agreed scope, and fixes of findings that were not defects.
- Deferrals and severity changes, by arm.
- For arm B, the attribution that tests the hypotheses: findings that only one family raised, changes that the second reviewer made to the first reviewer's proposal, and gaps that only the controller's check caught.

The round cap is six fresh rounds per arm and case. A case that reaches the cap without a clean verdict is recorded as not converged, with its measures at the cap.

## Criteria for a settled result

The criteria are fixed before any case runs. Each case's two arms are compared directly, run by run.

- **Quality is a gate.** If arm B lets more known defects escape or introduces more regressions than arm A, summed over the cases and counting the regressions that only the final assessment or the final assessment recipe found, arm B loses, whatever its speed.
- **Arm B wins a case** when, in both repetitions, it needs fewer fresh rounds to clean and less wall-clock time than arm A's run of the same repetition. A split between the repetitions, or a repetition in which arm B wins on only one of the two measures, is no win for arm B in that case.
- **A run stopped by the round cap or the token cap** loses on rounds and time against a run that converged, and its remaining known defects count as escaped. Two stopped runs of the same repetition tie on rounds and time. The harness's comparison command also scores a run that ended at arm B's eight-turn limit as stopped; no counted run reached that limit.
- **Arm B wins the benchmark** when it passes the gate and wins at least five of six cases, or the same share of a larger case set.
- **The token prediction** holds when arm B spends at most 1.5 times arm A's tokens over the whole benchmark; more than twice arm A's tokens refutes it.
- **Any other result is inconclusive.** The staged plan in the pair-review record then applies: pair review ships as an opt-in mode, and its receipts inform the decision on the default.

## Budget and pacing

The first estimate, 30M to 100M tokens, was a guess. The shortlisted tasks used between 9M and 127M tokens each in their historical runs, although those sums also count reviews that covered other tasks, so 24 runs could cost well over 100M. The benchmark therefore starts with a pilot: `probe-then-download`, one run per arm, capped at about 30M tokens across both arms, split evenly so that one arm cannot spend the other's share. The pilot's measured cost sets the aggregate budget for the rest. In the end the pilot ran three repetitions per arm.

On 2026-12-03 the user set the aggregate budget for the cases after the pilot at 600M tokens and the cap at 20M tokens per arm and run. The pilot measured about 13M tokens per repetition for both arms together, from 3M to 22M. Its final assessment recipe cost about 12M beyond the in-run GLM final assessments over its three repetitions, and the estimate took that figure as the recipe's cost for a case at two repetitions. An average case therefore costs about 40M, and the cap bounds one at about 90M. The pilot also spent 17M tokens on runs that harness defects ended, which a new case can repeat. After the results, the user raised the aggregate budget to 800M tokens on 2026-12-03 for a supplementary repetition of the three cases in which a run hit the cap: both arms, one repetition each, with a 30M cap per arm and run. That repetition asks whether each arm converges, and to what quality, when the cap does not bind; it supplements the results and does not replace them.

The benchmark runs one case at a time. Through the pilot it paused after each case until the user gave the go-ahead for the next, because the user's usage budget reset daily; on 2026-12-03 the user lifted that pause, so later cases run back to back within the aggregate budget.

**What a cap guarantees.** No harness can stop a model session partway through a turn without losing that turn, so a cap bounds spending to the cap plus the overruns of the steps that started together in the last batch, such as arm B's two leads. Before each step, the harness reserves the largest cost seen so far for a step of the same kind in the case, or a configured default when there is none, and starts the step only when that reservation fits in what remains. Steps that run in parallel reserve together. Where a host offers a hard limit for one session, the harness also sets it. A run that stops on the cap is recorded as stopped, with its measures at that point, and the report states any overrun.

## Results

The five cases after the pilot ran on 2026-12-03, two repetitions each, with a 20M-token cap per arm and run, and the user adjudicated the results of their final assessment recipe the same day. From `footprint-analyzer-hardening` on, the two arms of each repetition ran at the same time, and from then on the in-run GLM final assessment was skipped, because the recipe's three blind final reviewers ran afterwards outside the arms. Runs that a harness or case defect ended were rerun from scratch and are not counted; the defects are listed below.

**Rounds, time and tokens.** Each cell gives the status, the completed fresh rounds, the arm's tokens and its wall-clock minutes.

| Case | Repetition | Arm A | Arm B | Repetition result |
| --- | --- | --- | --- | --- |
| `provider-start-retry` | 1 | clean, 3, 12.6M, 47 | clean, 3, 16.4M, 40 | no win for B |
| `provider-start-retry` | 2 | clean, 2, 6.8M, 27 | clean, 2, 6.8M, 21 | no win for B |
| `footprint-analyzer-hardening` | 1 | clean, 2, 5.0M, 12 | clean, 3, 11.4M, 21 | no win for B |
| `footprint-analyzer-hardening` | 2 | clean, 2, 3.2M, 9 | clean, 2, 8.0M, 16 | no win for B |
| `helper-cwd-length` | 1 | clean, 2, 13.4M, 39 | capped, 3, 19.1M, 50 | A |
| `helper-cwd-length` | 2 | clean, 2, 12.2M, 34 | capped, 2, 18.0M, 40 | A |
| `concurrent-scratch-cleanup` | 1 | clean, 2, 7.4M, 41 | clean, 3, 11.5M, 35 | no win for B |
| `concurrent-scratch-cleanup` | 2 | capped, 3, 19.7M, 104 | clean, 4, 15.7M, 52 | B |
| `repair-trace-survives-revalidation` | 1 | capped, 1, 18.8M, 54 | capped, 2, 18.8M, 27 | tie |
| `repair-trace-survives-revalidation` | 2 | clean, 1, 2.9M, 7 | clean, 1, 7.4M, 9 | no win for B |

Arm A spent 101.9M tokens and arm B 133.1M, 1.31 times as many. Arm A's ten runs took 374 minutes in total (37.4 on average) and arm B's 311 (31.1 on average); over the converged runs only, arm A's eight took 216 minutes (27.0 on average) and arm B's seven 194 (27.7 on average). Arm B was often faster, but in no repetition did it need fewer rounds than a converged arm A.

**Known defects and regressions.** Each arm met 12 instances of a known defect rated critical or important, one per run and such defect: the six such defects that the case table lists for the five cases after the pilot, over two repetitions. The answer keys also hold the minor known defects that the adjudication found in the first reviewed state, and the table counts none of them. A known defect counts as fixed where its tester found it absent, or, by the user's decision, partly present with a consequence that no longer follows.

| Measure | Arm A | Arm B |
| --- | --- | --- |
| Known defects fixed, of 12 | 7, and 1 partly | 7 |
| Known defects escaped | 4 | 5 |
| Regressions rated important | 1 (`repair-trace-survives-revalidation` repetition 1, a capped run) | 2 (`concurrent-scratch-cleanup`, both repetitions) |
| Regressions rated minor | 10 | 11 |

Both arms missed the second known defect of `footprint-analyzer-hardening`, an untested command path, in every run; no reviewer raised it. Arm B's important regression left the scratch-cleanup helper unchanged while its bug record claimed that the fixture had not reproduced the failure, although the recorded check had; that is also why the case's known defect escaped in both of arm B's runs. Arm A's made the historical reader count another task's repair against a task that an earlier release had completed. The minor regressions are mostly history and bug-record entries that the repairs wrote with missing or wrong details. Seven master-list entries were false findings. One case had a setup artefact: the check list of `helper-cwd-length` names `runtime/test/launch-directory.test.ts`, which the first reviewed state lacks, because the list was taken from the delivery's later records; Node's test runner skips a named file that does not exist, and the findings about it were left untested.

**Against the criteria.** With the pilot, arm B wins none of the six cases. It also fails the quality gate: over the five cases it let one more known defect escape and introduced two more regressions than arm A, and in the pilot both arms let five escape while arm B introduced four regressions to arm A's three. Under the criteria, arm B therefore loses. The token prediction holds: over the pilot and the main runs, which the criterion covers, arm B spent 1.27 times arm A's tokens, 1.31 times in the main runs and 1.09 times in the pilot. The supplementary repetition below asked a different question under a higher cap, so the user decided on 2026-12-04 that it does not count toward the criterion; with it, the ratio is 1.502, just above the 1.5 that the prediction allows. Four of the six cases come from one project, so the result speaks most for that project's kind of code. The pilot ran three repetitions, and the harness's comparison command takes two per arm, so the pilot's repetitions were compared by hand under the same criterion: arm B won the second, in which arm A hit the cap, but not the first, in which both arms took one round, or the third, in which arm A took two rounds and 16 minutes and arm B four rounds and 33 minutes.

**What the result does not settle.** Arm B could not use probes that write files, although the section on arms promises them to both arms, because its reply schema had no field for them until the harness fix of 2026-12-04. Over the pilot, the main runs and the supplement, arm A's leads requested 74 probes, 62 of them with files, and arm B's reviewers requested none. The result therefore cannot separate the pair recipe from the missing probe tool. Every critical or important known defect in the six cases lies in code. Several changes also edited documentation and records, and `repair-trace-survives-revalidation` edited agent instructions, but the cases were chosen for their defects in code, so the benchmark says little about how either arm reviews prose. The user reports, from pair reviews of agent instructions run by hand, that the two reviewers there seldom accepted each other's text unchanged and revised it over several turns before they settled, and that findings of that kind had taken many iterations in the single-lead loop. The user's view is that pair review may still pay off for such work. In the benchmark's code cases, 13 of arm B's 30 proposal conversations ended with the opening proposal accepted unchanged, 12 took one counterproposal and 4 took two or three. The 30th was cut off after two turns, when its run hit the token cap.

**Deferred findings.** Every deferred finding was minor by the rating that routed it: the lead's in arm A and the skeptic's in arm B. In the main runs of the five cases after the pilot, arm A's 15 deferred findings named 16 defects of the first reviewed state, and arm B's 30 named 22 such defects and three regressions that its own repairs had introduced; at the end of the runs, 15 of arm A's 16 and 16 of arm B's 22 defects were still present. An agent matched each deferred finding to the master lists, and the testers' verdicts decided whether a defect held. In `concurrent-scratch-cleanup`, arm A twice deferred a finding that describes the case's important known defect. In repetition 2 its Sol lead rated it minor and its Opus skeptic rated it important, and arm A routes by the lead's rating; the controller repaired it anyway in the same round, as a recorded deviation from the policy, because the requirement asked for the root's absence to be verified. In the supplement both rated it minor, and the defect escaped.

**Defects found by running the cases.** The harness gained these fixes during the runs, each with a test that failed first: edits written with LF line endings now apply to files that use CRLF; a pair proposal's explanatory no-change note that names no finding no longer fails the run; a round's checks are judged by their latest pass, not by a pass that a later repair superseded; a case can give every reviewer acknowledgements; and a run can skip its in-run final assessment. Two cases received acknowledgements for evidence that their requirements name and the replay cannot hold. One case had to run from a shorter folder, because its tests failed with the project at a path of 112 characters and passed at 91. Runs that these defects ended, and one Claude skeptic that exhausted its structured-output retries, were rerun.

### Supplementary repetition with a 30M cap

On 2026-12-03 and 2026-12-04, the three cases in which a run had hit the cap ran once more, both arms, with a 30M-token cap per arm and run and the same final assessment recipe. The user adjudicated the result on 2026-12-04. The cells use the same form as the main table.

| Case | Arm A | Arm B |
| --- | --- | --- |
| `helper-cwd-length` | clean, 3, 19.6M, 54 | clean, 4, 28.3M, 62 |
| `concurrent-scratch-cleanup` | clean, 1, 2.5M, 24 | clean, 4, 14.4M, 51 |
| `repair-trace-survives-revalidation` | clean, 1, 4.8M, 6 | capped, 2, 25.8M, 44 |

Arm A spent 26.9M tokens and 84 minutes, and arm B 68.5M tokens, 2.54 times as many, and 157 minutes. Arm A converged in every case and in fewer rounds than arm B, so the raised cap gives arm B no win. Arm B converged in two of the three cases and hit the raised cap again in `repair-trace-survives-revalidation`.

Arm A fixed the known defect of `helper-cwd-length` and let the known defects of the other two cases escape; its two one-round runs left those cases essentially as their first reviewed state. Arm B fixed the known defects of `helper-cwd-length` and `repair-trace-survives-revalidation`, let the one of `concurrent-scratch-cleanup` escape, and also repaired more of the minor defects present in the first reviewed state. Neither arm introduced a regression rated important. The user rated three regressions minor: arm A's run and arm B's run of `helper-cwd-length` both left the backend checking the canonical spelling of the companion root only after the helper service has started, and arm B's run also made the boundary probe fail on a host where a launch at 259 characters succeeds and repeated the probe's reading of any broker exit 125 as a refusal, which arm B's two earlier runs had also introduced.

With the cap out of the way, arm B's extra tokens bought it one more fixed known defect and more cleanup, at about two and a half times arm A's tokens and more rounds in every case. The supplement does not change the result above. It suggests that arm B's quality depends more on its budget than arm A's does.

In the supplement, the Claude skeptic of arm A in `repair-trace-survives-revalidation` exhausted its structured-output retries, and the run was rerun from scratch; the skeptic that failed in the main runs served the same case and arm. That case's project is this repository; the cause of either failure is not established.

## Later confirmation

Once Nightshift hosts pair review, both arms run again inside Nightshift on a subset of the cases. That run measures what the runtime adds to each arm and informs the decision on the default.

## Open decisions

- **The same-family ablation**, an optional arm B with two reviewers from one family. It is left out of the first pass, and runs only if arm B wins and the findings that only one family raised are too few to show whether the second family earns its cost.
