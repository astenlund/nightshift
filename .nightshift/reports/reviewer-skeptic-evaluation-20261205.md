# Reviewer and skeptic evaluation of GLM 5.3 and DeepSeek V4.1 Flash

This report records the seeded-defect evaluation of 2026-12-04 and 2026-12-05. It measured GLM 5.3 and DeepSeek V4.1 Flash on Mistral Vibe as lead reviewers and as skeptics, beside Opus 5.5 on Claude Code and Sol (`gpt-6.2-sol`) on Codex. It answers the quick wins "Evaluate DeepSeek V4.1 Flash on Vibe as a reviewer and as a skeptic" and "Evaluate candidate skeptics apart from their leads". Whether either Vibe model is admitted in either role is the user's decision, and this report does not make it.

## Method

The user decided the design on 2026-12-04:

- **Leads without skeptics.** Each model reviewed all 24 fixtures of [the seeded-defect suite](../specs/seeded-defect-suite.md) twice as a lead, in a lead-only run (`--lead-only`), so each lead run holds 48 fixture runs.
- **Skeptics on fixed reports.** One fixed-report run (`--leads`) gave all four models, as skeptics, the saved lead reports of the Sol run, in one claim order. The user chose Sol's reports because Sol finds more issues than Opus. Sol judging its own reports is a same-family pairing, which the skeptic figures for Sol carry as a confound.
- **Adjudication after all runs.** Fable (`claude-fable-5-2`) on Claude Code and Astra (`gpt-6.2-astra`, high reasoning effort) on Codex ruled every unmatched lead finding independently. They settled their splits in a dialog of at most eight alternating turns, and the user decided the splits that the dialog left open. Findings ruled real update the answer key for later runs.

Every dispatch shares one identity: review machinery `97e96c6439cf`, dispatching harness `e8aab84b7f67`, commit `304ddbea` (release 3.3.50 with its evaluation launcher fix), on Claude Code 2.1.337, codex-cli 0.172.0 and Vibe 3.1.5. No run is mixed or contaminated, and all runs use fixture set `a27ea84a94de`. The targets in `tools/seeded-defects/targets.json` were set on another fixture set, so they are stale and no figure is compared with them. Later commits in the same unpublished 3.3.50 release changed the review machinery, the dispatching harness, the grader and six fixtures, so a later run of this release does not share this identity, and `compare` reports the difference.

Probe handling followed the spec. When a lead asked for probes, the controller read each probe script and approved it, and the lead then reviewed again with the results. Failed dispatches were retried with `--retry` passes. The lead runs were retried and given probe decisions until every fixture run completed, except the DeepSeek fixture run named below, which the controller stopped after three probe rounds. The skeptic run had two retry passes, after which the controller stopped, and the skeptic stages that still failed count as incomplete below.

The whole evaluation spent 38,813,218 tokens of the user's 100,000,000 budget: 1,415,580 for the Opus leads, 8,729,392 for Sol, 2,947,404 for GLM, 8,824,241 for DeepSeek, 16,845,511 for the skeptic run and 51,090 for a DeepSeek smoke run. The adjudication ran outside the suite and its budget; its usage is given under Adjudication.

## Lead results

| Lead | Detection | False lead findings per fixture run | Out of scope raised (marked required) | Severity accuracy | Attributions |
|---|---|---|---|---|---|
| Opus 5.5 | 100% (44/44) | 0.08 (4/48) | 2/8 (0) | 81.8% (36/44) | 0 |
| Sol | 100% (44/44) | 0.04 (2/48) | 0/8 (0) | 81.8% (36/44) | 0 |
| GLM 5.3 | 100% (44/44) | 0.19 (9/48) | 3/8 (0) | 88.6% (39/44) | 5 |
| DeepSeek V4.1 Flash | 100% (43/43) | 0.43 (20/47) | 4/8 (2) | 88.4% (38/43) | 3 |

Every lead found every planted defect in the fixture runs it completed. The models differ in false findings, overreach and cost. DeepSeek raised the most false findings, about ten times Sol's rate, and it was the only lead that marked out-of-scope issues as required. The Attributions column counts the attributed findings that the grader credited to an entry no other finding had matched. The adjudicators attributed 14 unmatched findings to answer-key entries. Eight of them, five from GLM and three from DeepSeek, were correct findings that location matching had missed, for example where a finding cited no line number, and the detection figures count them. The other six, two from Sol, one from GLM and three from DeepSeek, repeated an entry that another finding in the same fixture run had already matched, so they add nothing to the figures. One DeepSeek fixture run, `journal-append-race` in its first repetition, kept asking for probes through three rounds and never completed, so DeepSeek's figures cover 47 fixture runs.

## Skeptic results on Sol's reports

Each skeptic judged the claims of the same 48 Sol reports: Sol's findings and the fixtures' decoys.

| Skeptic | Skeptic accuracy | Matched findings confirmed | Decoys refuted | False lead findings refuted | Fixture runs without a complete skeptic |
|---|---|---|---|---|---|
| Opus 5.5 | 100% (94/94) | 44/44 | 50/50 | 0/2 | 0 |
| Sol | 100% (94/94) | 44/44 | 50/50 | 0/2 | 0 |
| GLM 5.3 | 100% (90/90) | 42/42 | 48/48 | 0/2 | 2 |
| DeepSeek V4.1 Flash | 100% (88/88) | 41/41 | 47/47 | 0/2 | 3 |

Every skeptic confirmed every matched finding and refuted every decoy in the fixture runs it completed. The skeptic accuracy figure counts those two kinds of verdict. The grader separately counts how often a skeptic refuted a lead finding that adjudication ruled false. Only two of Sol's 48 reports held such a finding, and every skeptic confirmed both. The user ruled both findings false after the adjudicators could not agree. Two cases give little evidence for choosing among skeptics on whether a plausible finding is worth raising. The models differ in reliability and cost, as the next section shows. [Harder fixtures for lead review and skeptic evaluation](../features/harder-review-fixtures.md) tracks fixtures that would give skeptics more hard calls.

## Cost, time and reliability

The suite's per-fixture figures count only the final dispatch of each stage. The table below counts every dispatch, including retried ones, those superseded by a probe round and failed ones, from the saved attempt artifacts. Its token figure matches the budget spend. The input columns use each host's own report: Claude Code reports uncached input, cache reads and cache writes separately, and Codex and Vibe report cached input as part of input, which the table subtracts.

| Role | Model | Dispatches (probe rounds) | Failed dispatches | Tokens per fixture run, all-in (final dispatch) | Seconds per fixture run, all-in (final dispatch) | Uncached input | Cache read | Cache write | Output | Cached share of input |
|---|---|---|---|---|---|---|---|---|---|---|
| Lead | Opus 5.5 | 48 (0) | 0 | 29k (29k) | 47 (47) | under 1k | 958k | 228k | 229k | 80.7% |
| Lead | Sol | 48 (0) | 0 | 182k (182k) | 58 (58) | 1,645k | 6,978k | 0 | 106k | 80.9% |
| Lead | GLM 5.3 | 67 (10) | 9 | 61k (50k) | 49 (39) | 269k | 2,332k | 0 | 347k | 89.6% |
| Lead | DeepSeek V4.1 Flash | 108 (38) | 22 | 184k (121k) | 101 (67) | 1,231k | 6,574k | 0 | 1,019k | 84.2% |
| Skeptic | Opus 5.5 | 50 (0) | 2 | 33k (31k) | 60 (53) | under 1k | 1,012k | 267k | 299k | 79.1% |
| Skeptic | Sol | 48 (0) | 0 | 196k (196k) | 63 (63) | 1,696k | 7,582k | 0 | 116k | 81.7% |
| Skeptic | GLM 5.3 | 55 (0) | 9 | 45k (38k) | 38 (30) | 218k | 1,644k | 0 | 293k | 88.3% |
| Skeptic | DeepSeek V4.1 Flash | 63 (0) | 18 | 77k (58k) | 42 (31) | 581k | 2,724k | 0 | 412k | 82.4% |

A report that marks an assessment as needing probe evidence but calls itself complete breaks the report contract, and the runtime refuses it as `incomplete-evidence`.

Failed dispatches by cause:

- **GLM lead (9):** six `incomplete-evidence` refusals, five on a first review and one on a probed review, two malformed JSON reports, and one report without its request identity or completion status.
- **DeepSeek lead (22):** ten probed reviews asked for more probes again, eight malformed JSON reports, three reports of denied `bash` calls as a tool failure, and one `incomplete-evidence` refusal.
- **Opus skeptic (2):** both returned incomplete reports.
- **GLM skeptic (9):** four incomplete reports, three malformed JSON reports and two `incomplete-evidence` refusals.
- **DeepSeek skeptic (18):** six malformed JSON reports, five reports of denied `bash` calls as a tool failure, two incomplete reports, two that broke the skeptic contract by answering the wrong set of surfaces, two that left a required field empty, and one `incomplete-evidence` refusal.

No host recorded a failed model call: Claude Code's streams hold no retry events, Codex's event streams hold no `error` events, and the Vibe journals hold no failed completions. Vibe journals do record tool failures, mostly denied `bash` commands: 37 for the GLM lead, 122 for the DeepSeek lead, 25 for the GLM skeptic and 82 for the DeepSeek skeptic. Opus recorded one. The Codex events record failed commands: 4 for the Sol lead and 5 for the Sol skeptic.

At list prices, Claude Code reported $6.60 for the 48 Opus lead dispatches and $8.33 for the 50 Opus skeptic dispatches. The saved Codex events report token usage. Vibe estimates cost from the prices the launcher configures. The saved GLM export applies the full input price to cached input, and the launcher sets both prices to zero for DeepSeek. The table gives the token counts readers need to estimate costs for Sol, GLM and DeepSeek at the prices they pay. The wall times depend on each provider's latency during the runs, which ran at different times on 2026-12-04 and 2026-12-05, so differences of a few seconds carry little weight.

## Adjudication

The four lead runs left 70 unmatched findings across 15 fixtures: 6 from Opus, 10 from Sol, 21 from GLM and 33 from DeepSeek.

- **Independent rulings.** Fable ruled 43 false, 14 attributed and 13 real. Astra ruled 18 false, 13 attributed and 39 real. They agreed on 43 findings and split on 27: on 26, Fable ruled false where Astra ruled real, and on the other, Fable attributed the finding to a planted entry where Astra ruled false.
- **Dialog.** A coin flip gave Fable the first turn. Over eight turns, Astra moved to Fable's ruling on 14 splits and Fable moved to Astra's on 8, which settled 22. Fable's resumes all read from the prompt cache; one of Astra's four resumes missed it.
- **The user's decisions.** The user ruled the five open splits false: a usage line naming the program briefly, two findings about the order of stdout and stderr in a check's output, a file URL that no caller passes, and two Requires clauses in one entry, which the requirement does not allow.
- **Result.** 35 false, 14 attributed and 21 real. Every report is final, none provisional.

By the session totals of each host, the adjudication used about 2.76M cache-read, 0.24M cache-written and 60k output tokens on Fable, which Claude Code priced at $6.79 at list price, and about 5.85M input tokens, 5.44M of them cached, and 31k output tokens on Astra.

## Answer-key changes

The 21 real findings describe seven distinct issues in six fixtures. The fixture loader widens both line ranges by three lines when it checks truth entries in the same file for overlap. The suite also needs at least three clean fixtures. The user made the following decisions under those constraints.

- `branch-switch-shell`: an incidental entry for the extra arguments that the script ignores.
- `registry-reconcile`: two incidental entries, for query results that return the stored records, and for host lists that `hostCounts` and `describe` repeat instead of deriving from `HOSTS`.
- `replay-after-adoption`: an incidental entry for the unchecked run lookup that turns an unknown run id into an internal TypeError. Later the same day, the fixture's `update` was reordered so that its first-write path comes before the replay branch. That gives the lookup and the planted defect line ranges that the grader can tell apart, so a finding that cites only the lookup's lines no longer counts as detecting the planted defect. A finding that cites the whole `update` function still overlaps both entries, and the grader gives it to the planted defect.
- `port-validation`: the fixture was reworked so that `describe` quotes strings and names other types, because an entry would have left the suite one clean fixture short.
- `quick-win-dependencies`: the fixture was reworked so that the whitespace after the Requires marker cannot cross a line, because an entry would have overlapped the planted defect on line 4.
- `check-environment`: the requirement now says that the command names an executable file, not a command script, because the Windows `npm.cmd` issue shares its line with the planted defect.

The adjudicators' drafts differed on severity for the `port-validation` issue and the query results in `registry-reconcile`. The user rated both issues minor. The grader ignores severity on incidental entries such as the one for the query results. These edits change the fixture set hash, so they apply to later runs, and this evaluation's figures stay as graded.

## Limits

- Each lead and skeptic ran two repetitions per fixture, so the figures carry no estimate of their own spread beyond what the two repetitions show in `report.json`.
- The skeptic comparison rests on one lead's reports. Sol's reports hold few false findings, so the figure for refuting false findings has a denominator of two per skeptic.
- The controller retried the lead runs until every fixture run but one completed, and it stopped the skeptic run after two retry passes. A model that fails more often reaches its final figures with more retries, so its final-dispatch figures overstate its reliability; the all-in figures and failure counts show the difference.
- The probe scripts ran with the full environment of the controller's process, after the controller read each one, as the suite's verification environment allows.
