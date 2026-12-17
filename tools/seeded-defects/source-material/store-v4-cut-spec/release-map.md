# Map of the retained-release system for the store v4 cut

I read the working tree at 3.3.58 (`23644655`) and opened the installed registry read-only. I ran no tests and did not query Codex or Claude. Paths without a folder are in `internal/releases`. "The record" is `.nightshift/features/store-v4-cut.md`.

Terms: a **generation** is a digest of the host, the profile and the hook definitions (`service.js:304`). An **activation** is a registry record that a session's SessionStart hook ran under a generation (`service.js:719-734`). A **binding** is the registry record that ties a session to one release.

## Main findings

1. The figure of 700 lines covers only the core. `bootstrap`, `bundles`, `manifest`, `registry`, `io`, `launcher` and `administration` hold 706 lines today. Hook registration (`host-config`, 269), access to the native hosts (`native-host` and `codex-executable`, 253), process inspection and containment (`processes`, 141), operation admission (`entry`, 110) and the kept parts of `service` (916) come on top. The folder holds 2,620 lines of JavaScript.
2. The record names neither the operation leases nor `processes.js`, and the runtime depends on both.
3. Every generation seen on this machine is explained by a launcher whose bytes changed. This contradicts the cause that the Codex trust bug infers (section 4).
4. Old hooks, old launchers and sessions bound to 3.3.x will share one registry with the new release. "Running runs complete before the upgrade" does not cover them (section 5).

## Modules

| Module (lines) | Purpose | Importers outside the folder | Reduced system |
| --- | --- | --- | --- |
| `bootstrap.js` (156) | Standalone router copied to `launchers/<hash>/`; selects and verifies a bundle, then loads its `launcher.js` | `tests/release-adoption.test.js:12` | Keep selection, verification and `ownsRun` (61). Drop the route check (107-108) or change it |
| `launcher.js` (51) | Routes `prepare`, `setup`, `run`, `hook` and the maintenance actions | None in shipped code; loaded by path at `bootstrap.js:136` | Keep; fewer actions |
| `entry.js` (110) | Validates an operation's context in the child process; reads `executionResources` | `cli.js:20`, `evidence.js:384`, `legacy-migration.js:8`, `lifecycle.js:2093,2139`, `migration-cli.js:6`, `operations.js:12`, `ownership.js:158`, `review.js:17` (all `internal/runtime`); `internal/setup.js:482`; `init-backlog.js:29`, `unwrap.js:24`, `ready.js:2159`; `tools/seeded-defects.js:739` | Keep. Drop the adoption reference check (27-29); the administrative branch follows the new entry |
| `service.js` (916) | Setup, resolution, admission, leases, hooks, adoption references, retirement, collection | `internal/runtime/project-ownership.js:42`, `review-context.js:12` (only `readRun`, `readRunStore`) | Keep capture, lookup, `run`, hook dispatch, removal. Drop generations, activations and most reference reconciliation (489-593) |
| `registry.js` (103) | SQLite records and validation | `close.js:315`, `native-history.js:32` | Keep, with fewer kinds |
| `bundles.js` (150), `manifest.js` (84) | Copy, verify and delete bundles; manifest grammar | `tools/release-manifest.js:7` (manifest) | Keep copy and verification. Deletion depends on question 5 |
| `host-config.js` (269), `settings-write.ps1` (52) | Plans, writes, inspects and recovers hook configuration | Tests only | Keep writing and removal. Classification depends on question 4 |
| `native-host.js` (205), `codex-executable.js` (48), `executable-signature.ps1` (6) | Plugin discovery, enablement, effective settings, trusted `codex.exe` | Tests only | Keep discovery and Codex configuration |
| `processes.js` (141), `process-info.ps1` (25) | Process identity, liveness, contained execution | `cli.js:25`, `close.js:565,586`, `limits.js:4`, `operations.js:13`, `ownership.js:10`, `vibe-check.js:14`, `wait.js:41`; `tools/seeded-defects.js:738` | Keep all; it is not release code |
| `preparation.js` (96) | Automatic preparation on a skill's first use | None | Keep the binding and the current-release step; drop generation comparison |
| `admission.js` (59) | Checks hooks and activation per entry | Tests only | Mostly drops |
| `administration.js` (44) | Publishes the bootstrap; retained routes | None | Keep publication; drop `retainedRoutes` |
| `hook-diagnostics.js` (24) | Wordings of hook failures | `continuation-health.js:7` | Depends on question 4 |
| `notice.js` (37) | Bundled hook's notice when activation is unusable | `internal/runtime/hook.js:137` | Its condition (30) is an activation, so it needs a new one or goes |
| `io.js` (118), `store-location.js` (9) | File primitives; default store folder | `io`: `run-overview.js:6`, `legacy-backlog.js:7`, `legacy-report.js:6`; location: `skills/inbox/locations.js:10` | Keep |

Other files in scope:

- `hooks/claude.json` and `hooks/codex.json` (7 lines each) are the bundled hooks. Both run `internal/runtime/hook.js`, whose `main` only prints the notice (129-139).
- `internal/runtime/hook.js` (149) also holds `handleHook`, which registered hooks reach through the bound bundle (`service.js:763`).
- `internal/setup.js` (564) sets up a backlog, not a host, and uses only `helperArguments` (482).

Twenty runtime modules import the folder today, and sixteen will once the four legacy and migration modules go. The worklist says sixteen and twelve.

## 1. Paths today

**Plugin install or update.** The host changes its plugin cache, and no Nightshift code runs. Nothing is copied until a skill sends `prepare` or someone runs `setup`.

1. `prepare` checks the locator and registration, then inspects the hooks (`preparation.js:22-60`).
2. For a first registration, a pending one or one still `preparing`, it calls `setup` (55-56). `setup` reserves an operation, captures the bundle, publishes the bootstrap, computes definitions and generation, writes hooks under a journal, and publishes the locator (`service.js:271-351`). The pending record and journal protect the settings write against a crash or a concurrent edit.
3. For an existing registration, it captures the installed release, publishes its bootstrap and moves `baseBundle`, but keeps the hook definitions and generation (`preparation.js:61-69`). Earlier bootstraps stay valid as `routes`, so old hooks keep working without new trust.
4. It binds the session (72) and rewrites the locator.

**First hook event of a session.**

1. The registered hook runs its bootstrap, which checks that its own path and hash match a registered route (`bootstrap.js:107-108`). It selects the session's bundle, or the base bundle for an unbound session (110-130), verifies every file, and records a lease (131-133).
2. `service.hook` records the activation by walking the process ancestry to the host (`service.js:749`, 719-734). A failure is saved as `activation-failure`.
3. An unbound session gets the launcher and registration in its context (751).
4. A bound session also passes the activation check, which includes hook inspection, then plugin enablement and another bundle verification, before `handleHook` runs (759-763).

On Claude, the inspection starts a headless session (`native-host.js:87`) and the enablement check runs `claude plugin list` (153-154). The assessment measured 1.4 to 1.7 seconds per hook (`assessment-20261018.md:92`).

**SessionStart after an update during a running run.** The binding still names the old release, so the old bundle's `handleHook` restores the run. If the update was followed only by `prepare`, the generation is unchanged. If a setup changed the hook text, the generation differs. New SessionStart events then record the new generation, but a session that stays open keeps its old activation and is refused (`service.js:384`) or reported as `unobserved` (`admission.js:49`).

**Stop.** The path is the same without a new activation. `requireActivation` runs at every Stop (759), so by my reading a changed generation also keeps the Stop hook from reaching `handleHook`, and the owner sees only a message (770). One report in the stranded-session bug says that the hook kept working after such a change, and I could not explain that.

**Adopting a stalled run from another session.**

1. Service: the same store and bound mode (`service.js:442`), a source binding that still holds the run (`requireAdoptionSource`, 559-565), no different binding on the target (452), and `ADOPTION_PROTOCOL === 1` in the bundle (469).
2. Registry: a `pendingAdoption` reference is written before launch (475). It protects the bundle if the process dies between the two stores' commits. The child refuses without it (`entry.js:27-29`).
3. Runtime: the same store and release identity (`ownership.js:162`), then the dead-process and worker checks (130-149), then the transfer (171-182).
4. Afterwards both references are reconciled (`service.js:507-557`), and the source reference becomes `historical`.

The dead-process check uses the controller claim saved in the run (`ownership.js:133-135`), not an activation, so it can survive the cut unchanged.

## 2. What the dropped mechanisms protect against

| Mechanism | Failure it prevents | Does the reduced system prevent it? |
| --- | --- | --- |
| Generation | A session relies on hook text it never loaded | No. The failure narrows if the text never changes, but a session opened before the first registration still has it |
| Activation | Work proceeds although the Stop hook never ran in this session | No. Hook inspection shows configuration and trust, not execution. Current runtimes already treat this as a recorded weakness, not a refusal (`admission.js:17-20`, 47-50) |
| Activation requirement for `setup`, `unwrap` and migration writes (`admission.js:30`) | I found no hook-dependent step in those entries | The bug "Missing session activation blocks agreed work" loses its cause. Process identity and ownership checks remain |
| Retained `routes` | Old hook text stops working after an update | Not needed if the path is stable, except for hooks registered before the cut |
| Re-registration | Hooks run an outdated bootstrap | Only if the stable file is replaced on update |
| Adoption references and protocol check | Collection or retirement removes a bundle that an adopted run needs | Only if collection reads runs directly, or never deletes |

**The carried fixes:**

- **Stranded session.** Without generations and activations, the refusals at `service.js:384` and `admission.js:49` go. The route check is a second way to strand sessions: an old hook fails with "bootstrap registration changed" when its bootstrap is no longer listed. The cut must keep old routes or accept that loss.
- **Close's no-activation warning.** The warning (`close.js:332-335`) goes with activations, but so does the guard's only evidence that an old session is alive (337-343). The guard concerns releases older than 3.3.26 (`close.js:20`). Those runtimes should refuse a v4 store by its version, as today's runtime does (`store.js:75-78`), so the session part may be unnecessary. I did not trace the older releases.
- **Registry `ENOENT`.** The race is at `registry.js:51-55`, where `existsSync` precedes `lstatSync`. Dropping activations does not fix it. The cut needs an explicit change, or a registry without sidecar files. `bootstrap.js:99` inspects only the main file.
- **Misleading refusal.** The cause is `bootstrap.js:93`, and line 94 reads standard input only for hooks. Every service refusal also leaves the bootstrap as `retained-bootstrap-unavailable` (140), so callers lose the real code. The record does not mention this second defect.

## 3. Registry identifiers in the run state

`savedResources` writes `{schema, store, registration, session, identity}` (`entry.js:72-74`). `identity` is the version joined to the manifest digest. The fields are:

- **`resources`** is set at creation and never changes. It is also copied into `acceptance` (`delivery-acceptance.js:9`) and a review's `opening` (`store.js:375`).
- **`executionResources`** is set by adoption (`ownership.js:175`) and falls back to `resources` (`entry.js:77`). Four places implement this fallback separately: `entry.js:77`, `bootstrap.js:72`, `service.js:744` and `close.js:68`.
- **`resourceMode`** is `bound`, `development` or absent, which means legacy.
- **`adoptions[]`** holds the previous and new resources for each transfer.

Readers that refuse on a mismatch:

- every mutation (`cli.js:181-183`) and a report confirmation (`cli.js:99`)
- acceptance replay (`store.js:301`, `delivery-acceptance.js:15`)
- adoption (`ownership.js:159-167`)
- receipt import, against the assignment and worker (`review.js:762,770`)
- the service's owner check (`service.js:631`) and the hook's owner check (`service.js:754`, `bootstrap.js:73`)

Release selection (`service.js:437-453`), Ready's pickup offers (`run-overview.js:63-64`), close's guard (`close.js:423`), status (`lifecycle.js:2093,2138-2139`) and the legacy migration also read them.

Two related fields come from activation: `hookIntegration` and Claude's failed `stop-hook` continuation, both written by `observeIntegration` (`continuation-health.js:82-90`). Its input is the operation's `integration` value (`admission.js:42-55`). Without that value, the function writes nothing, and status keeps the last saved health.

## 4. Can the hook text stay identical?

Yes, as far as Nightshift controls it. `definitions` (`host-config.js:22-26`) builds the text from five parts. `node`, the registration key, `--hook` and the 60-second timeout are constant, since the key is a digest of the host and canonical profile (`registry.js:35-39`). Only the launcher path varies, because it contains the hash of `bootstrap.js` (`administration.js:12-20`). Six commits have touched that file, the last on 2026-10-15.

I recomputed every generation in the installed registry from the saved launchers and the canonical profile path, and all five matched exactly:

| Host | Generation | Launcher | Activations recorded |
| --- | --- | --- | --- |
| Codex | `5170fa7d` | `f7a82dc7` | 2026-09-20 to 2026-11-02 |
| Codex | `5720c9e1` | `0ebcf193` | from 2026-11-05 |
| Claude | `9f3b3231` | `f7a82dc7` | 2026-09-18 to 2026-10-06 |
| Claude | `5456b1dd` | `18537d4d` | 2026-10-06 to 2026-10-23 |
| Claude | `932b2968` | `0ebcf193` | from 2026-10-23 |

So the Codex generation change of 2026-11-03 came with a changed hook command. The bug entry says that the text matched and infers a differently spelled profile. The evidence points instead to the launcher change, which would also explain why Codex asked for trust again. Trust entries for the three user hooks now exist in `~/.codex/config.toml`.

Three limits remain:

- The cut itself changes the text once if it moves to a stable path. Codex trust keys contain the source file, event and position, so moving to `hooks.json` at the same time costs one approval instead of two.
- The bundled hooks' text is already constant, but their trust entries carry a shared `trusted_content_hash`. I could not tell what it digests or whether a plugin update changes it.
- A stable path gives up authentication by file name. The registration stores `bootstrapHash`, and `bootstrap.js:108` compares it with the running file. Replacing the file and the record is then not one atomic step.

## 5. Couplings and risks the record does not mention

1. **Old launchers load new code.** For unbound sessions and for `prepare`, `handover`, Ready and migration, a retained bootstrap loads `internal/releases/launcher.js` from the base bundle and calls `route(request, context)` (`bootstrap.js:113,127-137`). The new release must keep that file, export and context shape while any old hook or launcher path is in use.
2. **The registry is shared and strictly validated.** Retained 3.3.x code rejects a registration without a 64-character `generation`, `bootstrapHash` and a `launchers/` path (`registry.js:22-26`), and rejects any `user_version` but 1 (`bootstrap.js:104`). Dropping fields or raising the version breaks every old-bound session at once, in every project. The registry holds 261 sessions, 260 of them bound. Claude's base release is 3.3.58, while Codex's is still 3.3.42, so the hosts cross the cut at different times.
3. **Bindings never move.** A resumed session bound to 3.3.x keeps running 3.3.x (`service.js:453`). In a project with a v4 store, that runtime should refuse the store.
4. **Old `ownsRun` reads the run store directly** (`bootstrap.js:70`), expecting `runs.state` and `active`. If v4 changes those tables, old hooks take the owner for a stranger and hide their failures.
5. **Leases do real work.** `operation` records serialize a project's writers (`service.js:620`), keep bundles in use, and authenticate the child (`entry.js:20-26`). The record neither keeps nor drops them.
6. **Enablement is enforced by the hook.** Registered hooks survive disabling or uninstalling the plugin, and the check at `service.js:760` is what makes them inert.
7. **Nothing prunes activations.** The registry holds 3,345 of them and 61 bundles (91 MB). Collection keeps the identity of every bound session (`service.js:890`), so it can remove little.
8. **The release gate can pass without checking.** `tools/release-gate.js:128` checks the manifest only if `internal/releases/launcher.js` exists. Renaming that file skips the check silently.
9. **The verdict pin names release files.** `tools/verdict-rule-pin.js:60,61,65` excludes `io.js`, `entry.js` and `service.js`, and its pinned sources include legacy, progress and provenance modules. Removing or moving these needs a new pin.

**The two backlog entries.** The draft "Run the published release's checks on records the candidate writes" rests on sessions of different releases judging each other's records in one store. The reduced system keeps bundles per session, so that premise survives between v4 releases unless bindings move or the verdicts change. The release cut alone does not retire it. "Verify the verdict tripwire's call-graph exclusions" depends on whether v4 keeps the pin.

**Tests that pin dropped behavior:**

- `tests/releases.test.js`: activation admission, generation-preserving preparation, owner inspection and routing (for example 112, 165, 262, 321, 528, 546, 600, 689).
- `tests/release-adoption.test.js`: nearly all of it pins references, cancellation and exact-release rules (190-444).
- `tests/release-recovery.test.js`: activation waits and retirement (382, 576, 632, 802).
- `tests/release-delivery.test.js`: diagnostics and integration (205-261, 313-385) and bindings (503-528).
- `tests/release-migration.test.js`, `tests/release-close-migration.test.js` and `tests/release-closed-records.test.js`: administrative admission and collection.
- `tests/runtime-close.test.js` (469, 505): the session guard. `tests/runtime-hook-diagnostics.test.js`: failure wordings.
- `tests/release-fixtures.js` supplies `activate` to most of these suites. `tests/release-hosts.test.js` mostly covers hook writing, which stays.
- `tests/package.test.js` (28-50, 52-56) fixes the bundled hooks' events, command shape and manifest bytes.

## 6. Decisions for a person

1. **How does the stable hook path reach current code?** Options: one fixed `bootstrap.js` replaced on update; a small fixed stub that hands over to a content-addressed launcher, as the bug entry suggests; or only the bundled hooks, with no user hooks. The first gives up the hash check. The second keeps it for the launcher behind the stub. The third runs from the plugin cache, which the host can replace during a run.
2. **What happens to sessions bound to 3.3.x?** Options: keep their bundles and the old registry format working; move a session without an unfinished run to the new release; or start a separate registry and leave the old one untouched. The second changes the rule that bindings never move. The third isolates the old validation, but a profile has only one locator.
3. **Does a later session or an adopter run the run's release or the current one?** Today both must match exactly (`ownership.js:162`, `service.js:452`). "Only the ownership and dead-process check" permits either pinning the adopter to the run's release or letting v4 releases share a store version. The second needs a compatibility promise between v4 releases.
4. **What replaces activation as evidence that the Stop hook works?** Options: hook inspection alone; a light "last hook seen" stamp without a generation; or no health record. Inspection alone reports a session healthy that opened before registration. A stamp writes state on the hook path. Dropping the record also removes `hookIntegration` and its follow-ups.
5. **Are old bundles ever deleted?** Options: never; explicit collection that reads runs directly; or automatic pruning. 61 bundles take 91 MB after three months. Never deleting lets `retire`, `recover`, `collect`, deletion journals and reference tracking go.
6. **Does the registry stay in SQLite?** A run already names its release, so a session-to-bundle lookup could be derived or kept in small files, which would end the sidecar race. Leases and concurrent bundle copies use its transactions today.
7. **What does each hook still check?** Candidates are plugin enablement, hook settings and full bundle verification. Enablement protects a deliberate opt-out but starts a host process for each event. It could run only at SessionStart.
8. **How safe must the settings write remain?** The journal, pending owner and recovery (`service.js:220-264`, `host-config.js:186-267`) cover a crash or a concurrent edit. With constant text, writes become rare, but the file holds the user's own settings.
9. **Does Codex registration move to `hooks.json` in this cut?** The bug entry asks for one combined move. Nobody has established whether `config/batchWrite` can write that file.

## What I could not determine

- Whether Claude or Codex loads newly registered hooks into an open session, which bears on question 4.
- What triggered the Claude generation change of 2026-10-23. Reports blame an automatic preparation, but `prepare` calls `setup` only for a missing, pending or unfinished registration. A pending record from another setup is possible but unproven.
- Whether the hook cost in the assessment still holds.
