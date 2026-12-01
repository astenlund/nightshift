# Isolate Vibe reviewers on Vibe 3.1.5

## Outcome and authority

A GLM lead on installed Vibe 3.1.5 runs under the isolation that [the Vibe reviewer host](vibe-reviewer-host.md) promises. A Vibe installation whose effective configuration differs from the launcher's expectation in a way that a run without the real credential shows is refused before the dispatch reserves time or spends any model usage. A difference that appears only with the real account is still refused after the attempt. This fixes the bug "The Vibe reviewer host fails its configuration check on Vibe 3.1.5" in [BUGS.md](../BUGS.md).

## Cause, as probed on 2026-12-01

Vibe 3.1.5 no longer lets an agent file set `enable_telemetry`, `enable_mcp`, `enable_connectors`, `enable_subagents`, `enable_background_processes`, `include_commit_signature`, `include_project_context`, `experimental_enable_registry_skills` or `experiments`. It ignores each of them with a warning. It also renamed `experimental_enable_model_catalog` to `enable_model_catalog`. The export of the GLM lead in dispatch `0520c6c1` records eight of the nine settings at Vibe's default, which turns those capabilities on, and records the model catalog on. Registry skills stayed off, because Vibe's default for them is off. The launcher's comparison refused the result only after the attempt had run, and that attempt spent 3,827,580 tokens over 38 model calls. With connectors on, Vibe also loads the account's Mistral connectors over the network at startup.

The probes ran installed Vibe 3.1.5 in a throwaway home with the launcher's allowlisted environment and an invalid `MISTRAL_API_KEY`. Vibe stopped before any model call and wrote `export.json` with outcome `config_error`, error code `invalid_api_key`, zero usage and exit code 1. They established these facts:

- Every one of the nine settings takes effect when the Vibe home's `config.toml` sets it, and the connector load no longer happens.
- A `.vibe/config.toml` in the untrusted working directory is ignored, so a project cannot override the home's settings.
- With `strict_config = true` in the home's `config.toml`, Vibe refuses a configuration that holds a setting Vibe does not use, before any model call.
- The model entry, `system_prompt_id`, `active_model` and `enabled_tools` still take effect from the agent file without a warning.
- After the move, the remaining differences come from Vibe's own schema changes. 3.1.5 removed `routed_default_model`, `routed_model_config`, `routed_extra_models` and `experimental_enable_model_catalog`. It changed the defaults of `default_agent` (now `"default"`, since the approval policy moved to `default_approval_policy`) and `tools` (now `write_file` and `edit` with permission `always`). It also changed the default of `enable_system_trust_store` to on, as its schema states and the export of dispatch `0520c6c1` records; the probe's home configuration set that key off, so the saved probe export does not show the default. It added 36 keys, counting those inside the model and provider entries, that the launcher records and does not compare, among them `enable_auto_approve`, `outside_workdir`, `enabled_plugins`, `max_subagents` and `experimental_target_runtime`.

`vibe config schema` prints 3.1.5's configuration schema without starting a session.

## Commitments

1. **Where the settings live.** The launcher writes the isolation settings to `config.toml` in the attempt's Vibe home, with `enable_model_catalog` off in place of the retired name, and adds `strict_config = true`. The agent file keeps only what an agent may set: its name and description, the system prompt id, the active model, the enabled tools and the model entry. On installed 3.1.5, a launch prints no warning about a setting that Vibe ignores.

2. **Version floor.** The floor rises to 3.1.5, the only version installed and verified here. A lower version is refused before reservation as `vibe-version-unsupported`, as today. The exception that lets 3.1.0 and later omit `tool_paths` and `smart_approve_default` goes away with the 3.0.0 contract.

3. **The 3.1.5 contract.** The expected configuration and the allowlist are rebuilt by classifying every key of the 3.1.5 schema against the existing property: a key is allowlisted only when its value cannot change the reviewer's instructions, tools, agents, prompts, model or endpoint. Keys that bear on approvals, plugins, subagents or file access outside the working directory are compared. Each compared key expects the launcher's own value where it sets one and 3.1.5's built-in default otherwise. A key the 3.1.5 schema lacks, which only a later version can add, is recorded by name and not compared, under the existing accepted risk for newer versions.

4. **Pre-launch check.** Eligibility, which runs before reservation, launches the installed Vibe once in the candidate's throwaway isolation with an invalid API key in place of the credential. The check passes only on positive evidence: the export records the stop that Vibe makes when it refuses the credential before any model call, records zero usage, holds an effective configuration that matches the expected configuration, and names the version that eligibility read. Every other outcome makes the candidate ineligible under the check's own eligibility code, naming the differing keys where there are any. Such outcomes include a differing or missing key, a missing or unreadable export, a version mismatch, a time-limit stop, another stop or error, an unexpected exit, and usage above zero. Like any ineligible candidate, it consumes no dispatch and no reserved time, and the receipt's `ineligible` list records it. The check runs inside the runtime's Windows job like an attempt, and it counts as finished only when the runtime has positive evidence that the check's process tree ended. Without that evidence, whether the check passed or refused, the request fails with `termination-unverified` before reservation, names the isolation that the check leaves behind, and starts no other candidate. The check never passes the real credential.

5. **Post-run check stays.** The comparison after each attempt stays as it is. The pre-launch check cannot see a managed configuration that Mistral serves to the real account, or a change between eligibility and launch.

6. **Records that state the old contract.** Every current statement of the agent file's settings, the 3.0.0 floor, the 3.0.0 schema classification and the retired-field exception is updated in the same release, wherever it stands, the README's setup guidance included. Historical records, such as acceptance and evaluation reports, keep what they recorded. The bug entry retires to the bugs history.

## Boundaries

- Admission, the models table, roles, resume, receipt import and the report rules do not change. A resumed attempt is isolated with the new layout like a fresh one.
- The approval policy stays at Vibe's default. In the failed attempt of dispatch `0520c6c1`, the reviewer read files through `read_file`, and the default approval policy denied its two `bash` calls. Hardening the approval policy further is later work if a probe shows a need.
- Verifying an older Vibe version, or supporting several Vibe contracts at once, is out of scope.

## Acceptance evidence

- Deterministic tests: the home's `config.toml` and the trimmed agent file; the floor refusing 3.1.4 and accepting 3.1.5 and later; the 3.1.5 comparison refusing a changed compared key, including one of the newly compared keys, and passing an off-default allowlisted key; the pre-launch check making a candidate ineligible, under its code and before reservation, for a differing key, a missing export, a version mismatch, and a matching export whose stop or usage differs from the expected refused-credential stop, against the fake Vibe, and the check admitting a conforming candidate; a check whose process tree is not proven ended failing the request with `termination-unverified` without starting the fallback candidate; the post-run check unchanged. Each new refusal test asserts its specific code and keys, and fails against the code without the change.
- Installed-host evidence: the pre-launch check itself, run through the eligibility path against installed 3.1.5, admits a GLM candidate. Its record shows the refused-credential stop, zero usage, the version that eligibility read, an empty comparison and no ignored-setting warning. One live GLM lead dispatch on a small change passes the post-run check, or the release notes mark the live path unverified.
- The seeded-defect suite's launcher shares the changed module, so its review machinery hash moves; the release notes say so.
- The release gate passes with one version increase over 3.3.47, with notes in CHANGELOG.md and a regenerated manifest.
