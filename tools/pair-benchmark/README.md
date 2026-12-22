# Pair review benchmark

The [benchmark spec](../../.nightshift/specs/pair-review-benchmark.md) defines both arms and the decision policy. Use Node 22 and Git. The hosts use Sol 6.2 on Codex and Opus 5.5 on Claude Code. The blind final assessment uses GLM 5.3 through the Nightshift Vibe launcher.

From the Nightshift repository, prepare the FeatherPod pilot in a fresh directory to inspect its two-commit replay without dispatching a model.

```powershell
node tools/pair-benchmark/cli.js prepare tools/pair-benchmark/cases/pilot.json .tmp/pilot-prepare
```

Preparing a case reads the case's run from the project's delivery store: the v4 store, or `.nightshift/runs/state.sqlite` for a case mined before 4.0.0, which covers every current case. Keep that old store while its cases are replayed, even after its work is settled, because deleting it by hand, as the release reference describes for old stores, stops those cases from preparing.

A run prepares its own case. Start a real run only after the user has authorized it and its token budget. For a pilot case, the maintainer first confirms the truth list by setting `draft` to `false` in its truth file; the harness refuses a real pilot run until then. Every real run needs an explicit `--cap`. The pilot allocates up to 15 million tokens to each arm.

```powershell
node tools/pair-benchmark/cli.js run tools/pair-benchmark/cases/pilot.json .tmp/pilot-arm-a A --cap 15000000
```

Use a new output directory for each run. To use canned replies, pass `--stub <replies.json>`. The file contains an array in dispatch order with `kind`, optional `family`, `reply` and optional `tokens`. Include a `final-assessment` reply from `vibe`. Put `$requestId` in an arm A reply's `requestId` field to echo the current request ID. A writable stub step can use `edits` entries with `path`, `before` and `after` to simulate the controller's edits. Run the fixtures with `node --test tests/pair-benchmark.test.js`.

The harness reserves the largest observed cost per step kind in the case. Repeat `--prior-run <directory>` to include earlier executions of that case. Use `--estimates <file.json>` for per-kind initial costs, or `--default-estimate`, which defaults to 250,000 tokens. Parallel steps reserve together. The harness reserves the final assessment before the arm starts and records any spending above the cap. With `--skip-final`, the harness reserves nothing for the final assessment, runs only the case checks on the final state and records the final assessment as skipped, so that the final reviews can run later outside the arm. The default deadline is 15 minutes per model call and `--deadline-ms` overrides it. Claude's CLI accepts an API dollar ceiling. The harness sets that ceiling at USD 100 per million remaining tokens after it sets aside the final assessment and any peer reservation. This is a benchmark assumption. Cache and token types have different prices, so the dollar ceiling cannot enforce a token limit. Use `--claude-max-budget-usd` to lower the derived ceiling. The Vibe launcher receives the remaining allowance, including its reservation, through its native `--max-tokens` flag.

Claude Code and Codex receive a reply schema on every dispatch and resume. Pair leads return the verdict as a JSON field. Pair skeptics use null severity for refutations and a named severity for confirmed or unverified findings. The harness validates the reply against the assignment and can extract JSON from fallback text. Vibe receives its schema in the prompt because its launcher exposes no native structured output option.

The output directory holds the rebuilt case, prompts, exact replies, native usage records, policy decisions, checks and `summary.json`. Both arms can resume a reviewer or skeptic with probe results from an isolated copy. List any extra allowed commands in the case's `probes` array. The harness counts a fresh round when its lead, or both pair leads, complete their reports. It records the arm's time and tokens before running the final checks and blind GLM assessment. The host adapters subtract the last recorded session total on resumes. If they cannot establish the resumed invocation's usage, the harness stops.

Each reviewer and skeptic starts with a private copy outside the run output. A resumed reviewer keeps its working directory and receives only the evidence its procedure calls for. The harness removes the copies when the round ends. It keeps the run records separate and removes their paths from the check output it gives reviewers. Codex read-only mode and Claude's tool allowlist do not confine reads to the working directory. The benchmark relies on reviewer instructions for access to other paths the operating system still allows.

A case definition may list `acknowledgements`, strings that every reviewer in both arms receives among the settled choices from the start, for example to say that evidence the requirement names is not part of the replay.

Each truth entry needs an `id`, a `presentInitially` boolean and a `surfaces` array of project-relative `path` and `location` pairs. Mark a historical regression with `presentInitially: false`. Use human adjudication to resolve unmatched findings and uncertain known-defect outcomes. Set `known` entries to `fixed` or `escaped` by truth ID. In `findings` and `finalFindings`, use the reported finding ID as the key and give `trueDefect` and, for true defects, `presentInitially`. The blind GLM assessment has no host-enforced schema, so the grader lists any final finding it cannot read as `finalMalformed` rather than discarding the assessment. Adjudicate each one in `finalMalformed`, keyed by its ID, or by `#` and its position when it has none, in the same form; the regression count stays open until every such finding, and every unmatched finding of the arm and of the final assessment, is adjudicated. It never closes for a run whose in-run final assessment was skipped or did not complete. Supply the same `defectId` for repeated reports of a defect if their locations differ. The summary records edits whose assigned findings do not name the edited file. Set `scope[round][path]` to `in-scope` or `out-of-scope` after reading the change. The grader also counts edited findings that you determine were false.

```powershell
node tools/pair-benchmark/cli.js grade tools/pair-benchmark/cases/pilot.json .tmp/pilot-arm-a --adjudication .tmp/pilot-arm-a-adjudication.json
```

For a case with two repetitions, supply one output directory per repetition in the same order for each arm.

```powershell
node tools/pair-benchmark/cli.js grade tools/pair-benchmark/cases/pilot.json --arm-a .tmp/a1 --arm-a .tmp/a2 --arm-b .tmp/b1 --arm-b .tmp/b2
```

