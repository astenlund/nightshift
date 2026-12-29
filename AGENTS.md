# Nightshift repository instructions

## Purpose and workflow

Nightshift is a Claude Code and Codex plugin for carrying agreed engineering work through implementation, independent review, verification, documentation, session retrospective and follow-up triage.

Use [VISION.md](VISION.md) and [WORKFLOW.md](WORKFLOW.md) for the agreed direction, [the v3 feature](.nightshift/features/nightshift-v3.md) for supported scope, and [the operating brief](internal/workflow.md) for execution. Historical proposals and migration records preserve reasoning; they do not reinstate retired requirements or authorize implementation.

The repository is self-hosting: Nightshift workflows run here exactly as in any other project. Accepted delivery and explicit revise requests follow [the operating brief](internal/workflow.md) and [the runtime interface](internal/runtime/REFERENCE.md); the other skills follow their own instructions. This file holds only what is specific to developing the plugin.

Keep model-specific instructions to the minimum needed for correct execution as models and their capabilities change. General workflow guidance should describe roles, capabilities and required strength.

## Project artifacts and backlog

`CLAUDE.md` imports this file; keep repository guidance canonical here.

**Current focus (set 2026-10-20).** For the time being, the focus in this repository is working through [the assessment](.nightshift/reports/assessment-20261018.md) and [its worklist](.nightshift/reports/assessment-worklist-20261018.md); the backlog is secondary until the user says otherwise. When the user invokes the `ready` skill here, remind them of this focus before presenting the ready set, and still present it. Remove this paragraph when the user ends this focus.

Consult relevant indexes before proposing or starting related work, and follow the conventions each index states when editing it:

- [FEATURES.md](.nightshift/FEATURES.md): features and Exploring drafts, with design records under `.nightshift/features`.
- [BUGS.md](.nightshift/BUGS.md): known defects; longer diagnoses belong under `.nightshift/bugs`.
- [QUICK_WINS.md](.nightshift/QUICK_WINS.md): smaller work items.
- [PATTERNS.md](.nightshift/PATTERNS.md): reusable concerns spanning features, with supporting files under `.nightshift/patterns`.

[MIGRATION_STATUS.md](.nightshift/MIGRATION_STATUS.md) and [V3-MIGRATION.md](V3-MIGRATION.md) retain the v2 dispositions; `.nightshift/migration/v2` holds the original indexes and, under `features/`, the retired and replaced v2 records that no active entry tracks.

Exceptional implementation plans belong in ignored `.nightshift/plans` and are temporary working aids; preserve existing plans unless their cleanup is authorized. `.nightshift/inbox` and `.nightshift/runs` are ignored here. This repository's inbox is the Nightshift project's inbox, so it receives the reports about Nightshift that agents raise in any project; the plugin's own inbox guidance governs it as it governs every project's inbox. Temporary scripts, probes, raw acceptance evidence and every other file or folder you create under `.tmp` belong in a folder under `.tmp` named uniquely for your session or run, such as by its id (a one-off script may instead be saved in the host's session scratchpad); clean up only that folder and what your session or run created in it, and preserve evidence still needed for resumption or assessment. Folders that repository code and its tests create for themselves under `.tmp` stay where that code puts them.

## Architecture

The nine public skills are `exploring`, `handover`, `inbox`, `init-backlog`, `ready`, `revise-code`, `revise-docs`, `revise-lore` and `revise-spec`. Their instructions live under `skills`; shared operating rules live in `internal/workflow.md`.

- `internal/runtime/cli.js` exposes the operations documented in `internal/runtime/REFERENCE.md`; `internal/runtime/migration-cli.js` exposes the separate current-release administrative migration entry. Runtime modules separate SQLite storage, lifecycle gates, evidence and review, host dispatch, private probes and worker ownership.
- `hooks/claude.json` and `hooks/codex.json` provide bundled setup notices. User hooks registered by `internal/releases` provide retained SessionStart, PreCompact and Stop integration through `internal/runtime/hook.js`. Hook configuration is not proof that continuation is loaded or trusted on a host.
- `skills/init-backlog/init-backlog.js` delegates setup and migration to `internal/setup.js`, with reference translation in `internal/migration-references.js`.
- `skills/ready/ready.js` owns dependency analysis, using `internal/backlog-catalog.js` for catalog primitives and `internal/markdown.js` for scanning, and `internal/backlog-links.js` for its link, title-drift and reachability notices, which reads block structure through the unwrap scanner's model. Unwrapping shares `internal/backlog-catalog.js`. The administrative close's follow-up dispositions in `internal/runtime/backlog-targets.js` use both shared modules to resolve tracked destinations and bind their entry hashes. Keep setup, Ready, unwrap and that close path coherent when changing these shared modules; add meaningful fixture coverage for grammar changes. Setup's template adjudication (`internal/template-text`) also hashes backlog text through the shared block model and Ready's exported entry grammar, so a change that alters a block's comparison text needs `COMPARISON_RULES` in `internal/template-text/document.js` increased and `node tools/retired-guidance.js --write` run, and presents projects' remembered keeps again.

Resolve bundled resources from the executing skill/plugin root and target-project paths from the actual checkout under review. Derive probe payloads, commands and cleanup paths from that root rather than hardcoding the canonical clone.

## Development and verification

The verified host target is Windows with Node.js 22.23 or later, Git, PowerShell 7 and native Claude Code/Codex executables. Other operating systems and command-shim-only installations remain unverified. Node uses built-in modules, including SQLite; no package installation is needed.

Run commands from the repository root, using `pwsh -NoProfile` for PowerShell:

- Catalog: `node skills/ready/ready.js --development .` (add `--check` to exit nonzero unless the parse is clean, as a recorded check needs).
- Backlog line check: `node skills/init-backlog/unwrap.js --development .nightshift` (add `--write` only for an intended repair).
- Parser fixtures: `node skills/ready/ready.test.js`
- Unwrap fixtures: `node skills/init-backlog/unwrap.test.js`
- Packaging: `node tools/release-manifest.js` and `node --test tests/package.test.js`; regenerate the shipped raw-byte manifest with `node tools/release-manifest.js --write` after payload edits.
- Release gate: `node tools/release-gate.js` compares `HEAD` with `origin/main` (or `--baseline <ref>`); fixtures: `node --test tests/release-gate.test.js tests/retired-guidance.test.js tests/verdict-rule-pin.test.js`. The gate also checks the settled-record verdict tripwire: after changing a runtime module that `tools/verdict-rule-pin.js` lists, follow the rule-identity rule in the settled-record verdict paragraph of [the runtime reference](internal/runtime/REFERENCE.md), which decides whether the rule identity changes, then re-pin with `node tools/verdict-rule-pin.js --write`, adding `--statement "<why>"` where that rule calls for one
- Retired template guidance: `node tools/retired-guidance.js` verifies the bundled list (`--write` regenerates it after a template's guidance changes); setup template adjudication fixtures: `node --test tests/setup-templates.test.js`
- Fortnightly numbers: `node tools/fortnight.js <path to a project's .nightshift/runs/store-v4.sqlite>` (an earlier release's `state.sqlite` reads the same way) prints the store-derived rows of the fortnightly check in [the assessment worklist](.nightshift/reports/assessment-worklist-20261018.md), read-only; fixtures: `node --test tests/fortnight.test.js`
- To read the ways in a saved runtime result, run `node tools/ways.js <saved result .json>`. The helper prints each condition with its complete ways. Read the original JSON for other result details. Run `node --test tests/ways.test.js` to check the helper.
- Seeded-defect suite: `node tools/seeded-defects.js run|grade|compare`, governed by [its spec](.nightshift/specs/seeded-defect-suite.md); a `run` dispatches real models and needs an explicit `--budget`, and an agent running it for the user inspects and decides any probes it reports awaiting a decision, as the spec directs, rather than handing them back, while `grade` dispatches nothing and rewrites the run folder's `report.json` and `report.md` from its saved artifacts, and `compare` reads two graded run folders; fixtures: `node --test tests/seeded-defects.test.js`
- Runtime or migration changes: use `node --test` with the relevant explicit filenames from `tests/runtime*.test.js`, `tests/release-migration.test.js` and `tests/setup.test.js`.

[CI](.github/workflows/ci.yml) defines the full deterministic suite on Windows and Node 22. It runs the files in `tests` and `tests/acceptance` in parallel groups, which `node tools/ci-tests.js <group>/<number of groups>` computes from the durations recorded in that tool. Node runs the tests of one file one after another, so split a test file that takes much longer than the others. Run `node --test tests/ci-tests.test.js` to check the groups. Choose checks appropriate to the change; repository prose edits do not justify replaying the native acceptance campaign. Actual model-owned behavior needs installed-host evidence when changed. Real-model campaigns require an explicit aggregate budget and reliable usage accounting; unverified or interrupted outcomes stay qualified.

## Packaging and publication

Edit this clone, never an installed plugin cache. Keep `.claude-plugin/plugin.json` and `.codex-plugin/plugin.json` versions equal. Each unpublished batch changing shipped plugin behavior needs one monotonic version increase over upstream. Behavior includes bundled non-test code and resources under `skills`, `internal` and `hooks`, plus non-version fields in either plugin manifest. Repository-only documentation, tests, CI, marketplace metadata and repository guidance do not independently require a version increase. `tools/release-gate.js` enforces these rules mechanically against the published baseline; enable it as the pre-push hook once per clone with `git config core.hooksPath .githooks`; the hook gates pushes to `main` against the remote tip and skips other refs, CI runs it against the push or pull-request baseline, and a rewritten `main` leaves that baseline unreachable so the CI step fails closed until the baseline exists again. Because that setting replaces any global or system hooks folder for the clone, `.githooks/pre-commit` and `.githooks/commit-msg` run that folder's hooks of the same name when Git would run them there. Versions must be plain `x.y.z`; anything else is rejected. The gate also keeps `skills/init-backlog/retired-guidance.json` complete: guidance an init-backlog template drops since the baseline must be listed, a listed hash may not be dropped under unchanged comparison rules, and a new list or new rules must equal what `node tools/retired-guidance.js --write` produces from the baseline's history, which CI verifies with `node tools/retired-guidance.js`; after changing a template's guidance, run `--write`. The gate also refuses a push in which a seeded-defect fixture names, as the origin of a planted defect, a bug title that neither `BUGS.md` nor `BUGS_HISTORY.md` holds. When you rename a bug entry, update the fixtures that cite its title. The README announces no version; record each release's notes in [CHANGELOG.md](CHANGELOG.md), newest first, with their evidence qualifications.

When adding temporary field-reporting instructions, register their question, introduced version, every location and retirement evidence in [the temporary evaluation index](internal/field-evaluations.md). Consult that index during release preparation; retire instructions whose evaluation approved retirement together with their registered copies and preserve the decision and evidence, leaving unevaluated entries, and entries an evaluation kept, active.

Keep the Claude plugin description synchronized with its plugin entry in `.claude-plugin/marketplace.json`; the marketplace uses `source: "./"`. Cross-check documentation and consumers when changing public skills, runtime operations, artifact locations or packaging. Pushes remain user-directed and require current independent review coverage. Use [README.md](README.md) for installation guidance, and verify candidate installations separately from the published release.

For manual maintenance, `claude plugin update nightshift@astenlund` updates the Claude Code plugin (restart to apply); `codex plugin marketplace upgrade astenlund` refreshes the configured Codex Git marketplace snapshot. Check current CLI help for scope and confirmation options.
