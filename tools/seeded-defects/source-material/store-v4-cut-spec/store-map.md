# Store map for the v4 cut

I read the code at commit `23644655` and ran no tests. Paths without a folder are under `internal/runtime`, except that `service.js` and `bootstrap.js` are under `internal/releases`. `template-text` and `setup.js` are under `internal`. "The record" is `.nightshift/features/store-v4-cut.md`. Statements about v4 are inferences from today's code. The store figures come from `store-facts.js` and `open-items.js` beside this file.

The 2026-12-02 note in step 5 names five entries, not four. It includes the Exploring draft "Hold a mid-run dialog without repeated continuation text", and it predates "A superseded snapshot over 64 MiB".

## Findings that matter most

1. **An old store in place locks its project out of almost everything, not only handover.** The release service reads the store before it starts most entries, so setup, unwrap and the session-start text fail too (section 3).
2. **Moving the old store aside does not clear the lockout by itself.** The registry keeps references to the old runs, and it refuses project work when a referenced run is missing.
3. **After the upgrade, no v4 route can close a stopped or held v3 record.** The administrative entry always runs the current release.
4. **Deleting `legacy-*.js` whole would break surviving code.** The survivors need parts of five of the seven files. In setup the failure is silent.
5. **`compact-history` has nothing to do on a store that starts at v4.**

## Module map

Section 4 covers the tests.

### Modules that the scope deletes

| Module (lines) | Purpose | Importers | What the code supports |
|---|---|---|---|
| `progress-store.js` (269) | Reads, replays and saves the reminder accounting of a run. | `store.js:237,260,402,409`; `cli.js:371`; `close.js:232`; `creation-consistency.js:12`; `delivery-outcome.js:136`; `legacy-inventory.js:14` | Deletable after a replacement exists for `resolve` (line 36), which the discharge judgment uses to read evidence within a budget (`creation-consistency.js:231`). |
| `provenance-store.js` (151) | Saves one independent accounting record per revision. | `store.js:240,403`; `cli.js:372`; `close.js:233`; `creation-consistency.js:13`; `delivery-outcome.js:137`; `progress-store.js` (six places); `legacy-inventory.js:15` | Deletable. The gate accepts a modern record only with current provenance (`creation-consistency.js:122-144`); that condition needs a successor or must go. |
| `discharge.js` (86) | Admits closing evidence through capabilities private to a transaction. | `store.js:238,407`; `cli.js:300`; `lifecycle.js:2298,2734`; `operations.js:61,119,122`; `provenance-store.js:6` | Deletable with edits to its callers. The closing record's `occurrence` already identifies it without accounting (`lifecycle.js:53-61`). |
| `legacy-approval-v1.js` (108) | Defines the first format of a retirement approval. | `legacy-certificates.js:6` | Deletable. |
| `legacy-report.js` (68) | Describes a saved report for a retirement manifest. | `legacy-inventory.js:10`; `legacy-migration.js:16` | Deletable. |
| `legacy-certificates.js` (147) | Validates retirement certificates. | `creation-consistency.js:17`; `close.js:15`; `legacy-inventory.js:7`; `legacy-migration.js:12`; `template-text/certificates.js:19` | Relocate three limits that `close` uses: `MAX_AUTHORITY_BYTES`, `MAX_CERTIFICATE_BYTES` and `MAX_MANIFEST_BYTES`. |
| `legacy-inventory.js` (386) | Classifies records and builds retirement manifests. | `cli.js:26`; `close.js:368`; `legacy-migration.js:15` | Relocate `normalizeFollowups` (line 55), which `close` uses. `status` loses `legacyFollowups` (`cli.js:50-59`). |
| `legacy-backlog.js` (130) | Resolves and hashes a tracked backlog entry. | `close.js:14`; `legacy-certificates.js:5`; `legacy-inventory.js:6`; `legacy-migration.js:10`; `template-text/certificates.js:36` | Cannot be deleted whole. `close` reaches `targetEntry` through `normalizeFollowups` and uses `MAX_TARGET_READ_BYTES`. |
| `legacy-store.js` (184) | Defines table shapes, store checks, retirement guards and artifact access. | `store.js:10`; `cli.js:27,70`; `close.js:98`; `creation-consistency.js:18`; `delivery-outcome.js:135,237`; `history-compaction.js:9`; `run-overview.js:197`; `migration-cli.js:9`; `template-text/certificates.js:18`; three other `legacy-*` files | Relocate `ACTIVE_TABLE_SQL`, `schemaState`, `requireIntactStore`, `MAX_DELIVERY_RECORDS`, `MAX_RUN_ID_BYTES` and `sha256`. The retirement parts can go. |
| `legacy-migration.js` (237) | Dispatches every administrative action and performs `retire`. | `migration-cli.js:15` | Split. The admission check and the dispatch of `close` and `close-manifest` (202-210) survive. |

### Modules that survive, some after relocation

| Module (lines) | Purpose | Importers | Needed change |
|---|---|---|---|
| `store.js` (449) | Opens, reads and writes both run stores. | 22 modules in `internal` and `skills`, many only for `requireCondition` | Remove the accounting in `save`, `remind` and `update`, and the schema upgrades. Both store kinds share `STORE_VERSIONS` (23), so the cut also covers `review-state.sqlite`. |
| `history-store.js` (247) | Reads and writes history as full rows and deltas. | `store.js:11`; `close.js:13`; `creation-consistency.js:14`; `delivery-outcome.js:172`; `settled-verdicts.js:5`; `run-overview.js:8`; `history-compaction.js:10`; three `legacy-*` files; `progress-store.js:7`; `tools/fortnight.js:16` | Keep. See the `COMPACT_VERSION` risk in section 4. |
| `history-compaction.js` (252) | Rewrites an older store as version 3. | `close.js:12`; `run-overview.js:9`; `legacy-migration.js:13` | Open (section 2). Relocate the file names `STORES`, `SIDECARS`, `BACKUP` and `BUILDING` if it goes. |
| `artifact-hydration.js` (82) | Expands or verifies evidence that a state references. | `store.js:126`; `close.js:123`; `creation-consistency.js:8,205`; `legacy-inventory.js:5` | Keep. Holds the 64 MiB limit of the superseded snapshot bug (line 7). |
| `creation-consistency.js` (658) | Decides whether a new delivery may start. | `store.js:34,227,282`; `close.js:192,542`; `delivery-outcome.js` (five places); `lifecycle.js:1948,1956`; `run-overview.js:135`; `legacy-migration.js:9` | Keep the judgment. Remove the accounting, certificate, retirement-preflight and legacy-group branches. |
| `settled-verdicts.js` (146) | Saves the gate's verdicts and freezes judged rows. | `creation-consistency.js:15`; `delivery-outcome.js:147,236`; `store.js:107` | Keep. Remove the `journal_revision` and `retirement` columns and the triggers on deleted tables. |
| `progress.js` (206) | Provides hashing and derives achievements for the reminder count. | `lifecycle.js:293,533`; `close.js:17,238`; `settled-verdicts.js:4`; `creation-consistency.js:11`; `delivery-outcome.js:195,223`; `store.js` (five places); `discharge.js:4`; both accounting stores; four `legacy-*` files | Remove 1 does not name it. Survivors need `canonical`, `fingerprint`, `HASH`, `encodedHash`, `snapshotIdentity` and `MAX_FRONTIER_BYTES`. The rest can go with the accounting. |
| `close.js` (591) | Shows and records the administrative close. | `delivery-outcome.js:75,117`; `run-overview.js:111,125`; `legacy-migration.js:14` | Keep. Remove the accounting requirements (225-246, 301-302, 532) and the version list (95). |
| `migration-cli.js` (33) | Command-line entry for administrative actions. | None by `require`; started by `service.js:25` | Becomes the small administrative entry. |
| `migration-actions.js` (12) | Lists administrative actions and which are read-only. | `migration-cli.js:7`; `service.js:15` | Keep, reduced. |
| `delivery-outcome.js` (296) | Judges a complete delivery for status, Ready and close. | `cli.js:74,91`; `close.js` (four places); `creation-consistency.js:16`; `run-overview.js:102,142,149` | The record does not name it. It depends on both accounting stores and on `legacy-store.js`. |

### Tables

| Table | Needed in v4 | Evidence |
|---|---|---|
| `runs`, `active`, `history`, `artifacts` | Yes | `store.js:86` |
| `settled_verdicts` | Yes, or an equivalent | `settled-verdicts.js:20` |
| `accounting_commits`, `discharge_index`, `legacy_retirements` | No | Only the accounting and retirement use them; `store.js:99`, `close.js:99`, `run-overview.js:200` and `service.js:46-48` tolerate the absence of the last |

## 1. What the v4 store must hold

- **History.** Every revision needs its kind, its time and its exact text. `close` finds the close row by revision and kind (`creation-consistency.js:101-116`), and the gate finds completion by kind (line 172).
- **The creation gate.** Each settled record needs a saved verdict that binds its revision and the sizes of its state and latest history row, plus the handover identity and the rule identity. Without provenance, the gate's remaining evidence is that the current state agrees with its latest history row (line 156), the history digests and the freeze triggers.
- **The property that the gate follows changes.** Verdicts meet it for parsing and judging. One scan does not: `runBoundArtifacts` makes SQLite check the JSON of every artifact body at each pass (`legacy-store.js:145-155`), which is 478 MB in this repository. The writers I found of artifacts that carry a top-level `runId` are the accounting and the certificates, so the scan appears to lose its purpose in the cut.
- **Progress when the allowance runs out.** A pass must always keep something. Today it can refuse before it keeps any verdict (lines 526-536), which is the lockout in the record.
- **Close and `close-manifest`.** Both stores need the approval as an artifact, the `closure` object in the state and a `close` history row (`close.js:513-531`).
- **The reminder cap.** Each hook call is its own process, so a count must be saved outside the revisioned state. The saved value needs the count and the basis that it was counted against.
- **Recorded decisions and the closing hold.** Their data is in the state or in artifacts that it references (`lifecycle.js:2711`, `store.js:157-160`), so they need no table.
- **The open run.** The store does not prevent a completed selection from moving to a later revision. Only the selected run can be changed (`store.js:388`), and it never receives a verdict (`creation-consistency.js:590`).

## 2. What `compact-history` is for

It converts a version 1 or 2 store to version 3, which stops history from costing one full state per revision. A fresh store already starts compact (`store.js:86`), and the action refuses a compact store (`history-compaction.js:222`).

A v4 store that starts compact therefore gives the action no input, unless the user decides to convert old stores. Deleting it also removes the compaction offers in Ready (`run-overview.js:160-167`, `skills/ready/SKILL.md:16`).

Both compaction bugs lose their cause but leave files behind:

- **A backup awaiting `finish`.** A v3 project in that state has no v4 command that verifies and deletes the backup.
- **An interrupted swap.** The store constructor checks for SQLite sidecars but not for a backup or a build file (`store.js:64-71`). A v4 handover would start an empty store beside them. `close` already recognises these files (`close.js:82`).

This repository's store is already version 3 and takes 1.27 GB. Its 763 full rows hold 655 MB, its artifacts 478 MB and its 41,856 deltas 17 MB. Worker progress ticks are 59 percent of its revisions.

## 3. Effect on running runs and existing stores

### What a v4 release meets

If v4 keeps the file name and accepts only version 4, the code refuses as follows:

| Surface | Result | Evidence |
|---|---|---|
| Runtime entries, `status` and handover included | `run-resource-state-unavailable` from the release service, before the runtime starts | `service.js:430`, `run-overview.js:30` |
| Setup and unwrap | The same refusal, because `resolve` reads the run for every entry except Ready and the administrative one | `service.js:430` |
| Session start and Stop hooks | No output. The run read fails first and the handler returns `{}`, so a new session does not learn its launcher or registration | `service.js:736-766` |
| Ready | Still works and lists the store as unavailable | `run-overview.js:177-182` |
| `close` and other writing administrative actions | Refused, since admission inventories the project | `service.js:613-621` |
| A development run, without the release service | `state-version` | `store.js:76-79` |

The refusals can cross projects, because reconciling a session reads the store of every project in its binding (`service.js:526-533`). An old store in project B can therefore refuse a handover in project A when one session has used both. Resource collection also needs every referenced store to be readable (lines 875-901).

Renaming or deleting the old store moves the problem. While a session binding still refers to one of its runs, canonical work is refused because "Known project ownership state is missing" (lines 537-545).

### Running runs

A session bound to 3.3.x keeps its own release for ordinary runtime operations and hooks, because the bootstrap selects the bound bundle (`bootstrap.js:114`). A running run can therefore continue in its own session, provided that the reduced release system still honours that binding. Three gaps remain:

- **A new session cannot adopt a v3 run.** It starts in the v4 service, which cannot read the run to find its release.
- **An older session can create a v3 store after the upgrade.** A bound session keeps its release for a new handover (`service.js:453`). In a project without a store, 3.3.x would create version 3, which v4 then refuses.
- **I found nothing in the code I read that makes "running runs complete before the upgrade" happen.** The rule omits stopped runs, held deliveries, undelivered reports and open review contexts, which also lose their route.

Once a project has a v4 store, every 3.3.x release refuses it, because their version lists end at 3 (`store.js:23`).

In this repository, nothing is running, both stopped deliveries are retired and the selected delivery's report is delivered. Three unretired completed deliveries still hold 12 pending follow-ups (2, 8 and 2), and I did not check whether the backlog tracks them.

### The decision that an old settled run does not reopen

Refusing the store satisfies the rule for v4, because v4 cannot read the run. The rule still requires three things:

- The refusal, or the guidance beside it, sends a defect in old work to a new run.
- If the cut lets v4 read or convert old records, they must be permanently read-only, marked by their origin.
- No 3.3.x release gains reopening.

## 4. Hidden couplings and risks

1. **Setup would hold template edits without an error.** If the legacy modules are gone, `template-text/certificates.js` catches the failure (lines 16-32) and returns `unverifiable`. Setup then holds edits to all four active indexes (`template-text/index.js:179,372`) wherever a store exists.
2. **Setup could stop halfway through a `.claude` migration.** It relocates the old store and then opens it with `RunStore` (`setup.js:310-313,361`). A v4 `RunStore` refuses after the files have moved, and the resumed run opens it again (line 274).
3. **Raising `COMPACT_VERSION` to 4 breaks readers of version 3.** The constant means both "the newest version" and "history is compact" (`history-store.js:10,21`). `tools/fortnight.js` would read version 3 as the earlier layout and fail.
4. **Recovery advice would name deleted commands.** `close.js:256,283` and `delivery-outcome.js:75` send the user to migration inventory, retirement and `raw-inspect`. The record moves only `close`, `close-manifest` and `compact-history`.
5. **Ready would stop offering close.** It requires `state.progress.status` to be `current` (`run-overview.js:129`), a field that the cut removes.
6. **Removing the reminder's revision write does not end every revision race.** Background dispatches and checks also advance the revision as they report progress (`cli.js:305-308`). The reminder write also cannot change `hookIntegration.observedAt`, because the store rejects any change outside its accounting fields (`store.js:39-42,232`). The record and the continuation bug therefore repeat attributions that name the wrong field, although the reminder does advance the revision.
7. **A separate counter can keep the busy failure.** `remind` takes the project write lock, which does not wait (`store.js:177`, `internal/unwrap-lock.js:94`). The hook turns a busy lock into the end of continuation (`hook.js:124`). A cap that takes the same lock keeps this part of the continuation bug.
8. **`close` uses registry data that Remove 4 deletes.** Its older-release guard reads activations, activation failures and registrations (`close.js:314-358`). Older releases cannot open a v4 store, so most of the guard's purpose may also disappear.
9. **Old bootstraps know the entry name `migration`.** They route that name to the current release (`bootstrap.js:113`). Under a new name, an old bootstrap would route a bound session to its old bundle.
10. **The release gate pins the deleted files.** `tools/verdict-rule-pin.js` lists 30 source files, including seven that the scope deletes. It fails when a pinned file requires an unlisted module, so relocated code must be added.
11. **A reopened run may have lost its release.** Collection keeps a bundle for unfinished runs and bound sessions (`service.js:890-899`). A completed run whose session was retired can lose its bundle before the user reopens it.

### Tests that pin removed behaviour

| Test file in `tests` | What it pins |
|---|---|
| `runtime-progress.test.js` (38 test declarations) | Accounting, replay and provenance. Lines 50, 65, 82 and 99 state which events restore reminders. |
| `runtime-legacy-migration.test.js` (102 test declarations), `release-migration.test.js` | Inventory, retirement, certificates and administrative admission. |
| `history-compaction.test.js`, `release-close-migration.test.js`, `run-overview.test.js` (193, 209) | Compaction and its offers. |
| `runtime-creation-consistency.test.js`, `runtime-closing-outcome.test.js`, `runtime-closing-outcome-repairs.test.js`, `runtime-delivery.test.js` (217-317) | Damaged accounting, legacy groups and allowances. |
| `runtime-settled-verdicts.test.js` | Verdicts, which survive, with journal, retirement and compaction cases. |
| `runtime-close.test.js` (429-505, 573, 600, 744) | The older-release guard, the accounting requirement and compaction leftovers. |
| `runtime-hooks.test.js` (51) | The reminder advancing the revision. |
| `setup-templates.test.js` (344, 475, 514-584) | The certificate hold. |
| `release-delivery.test.js` (447), `fortnight.test.js` (72, 215) | Handling of older store versions. |

## 5. Decisions for a person

1. **What happens to an old store file?**
   - Leave it in place and refuse.
   - Give v4 a new file name, so both coexist. The registry must then also stop reading the old file.
   - Archive it through an explicit command that also clears the registry references.
   - Convert settled records as read-only history. This conflicts with "refuses older ones".

   Evidence: the first option locks the project, and a plain rename does too while references remain.

2. **Who may finish what an old store still holds?** The options are to settle every record first, to have the last 3.3.x release check this, or to let v4 drop the remainder on the user's authority. Evidence: the administrative entry always runs the current release, so after the upgrade only a session already bound to 3.3.x can act.

3. **Does the cut include the review store?** Both stores share one class and one version list, and an old review store alone refuses delivery work (`service.js:65-68`).

4. **Where does the reminder count live, and what restores it?** The count can live in a new table, in an unversioned column or in a file. It can be restored by any new receipt, check or transition, or only by new kinds of proof, as now. Simple counts would let a repeated identical check restore reminders, which `runtime-progress.test.js:82` forbids. The person must also decide whether a busy lock counts as "pending".

5. **How does the gate guarantee progress?**
   - Write the verdict when a run completes or closes, not only when the next handover judges it.
   - Judge at least one record per pass, outside the shared allowance.
   - Allow a close that does not need the pass.

   Closing work after completion changes the revision, so the first option must refresh the verdict.

6. **What replaces provenance as proof of a genuine record?** One option is to rely on state and history agreement, digests and triggers. The other is to keep a small independent record. The first drops detection that `runtime-progress.test.js` exercises.

7. **Is `compact-history` deleted?** It has a purpose only if old stores are converted. If it goes, decide who handles the leftover files in section 2.

8. **Which inspection and recovery commands survive?** The options are to keep a reduced `raw-inspect`, to let close proceed without reading lost evidence, or to document manual recovery. This decision also settles the bug "A modern record with unreadable evidence has no administrative route".

9. **How is an unread snapshot over 64 MiB treated?** The options are to check only its identity and size, to hash it in parts, or to limit what is written. Today verification refuses the body (`artifact-hydration.js:74`), although the writer sets no limit (`store.js:136-138`).

10. **Does a v4 close need the older-release guard?** It could go, shrink to review stores and live sessions, or be rebuilt on the reduced registry. The carried fix about the `no-activation` warning assumes that a guard remains.

11. **Should worker progress advance the revision?** Moving the ticks out would remove most revisions and another cause of `stale-owner`.

## What I could not determine

- I did not run a v4 prototype, so section 3 follows from reading the refusal paths.
- I did not read the live registry or other projects' stores, so I do not know which sessions refer to old runs or which projects hold unfinished records.
- Every statement about the registry describes the code before Remove 4 reduces it.
- I did not trace every assertion in the listed tests.
