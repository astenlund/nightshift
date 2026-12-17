clean

No critical or important finding. Nine minor findings follow, in my order of weight. I read the spec, the feature record, both maps, the worklist's Step 5 and Remove/Add items, the six bugs and the Exploring draft that the spec settles, and I checked the code at HEAD where a finding rests on it.

## Findings

### F1 (minor). A recorded wait can silence an unrelated turn end

Passage, commitment 10: "A recorded wait covers the next end of a turn and nothing after it: the hook lets that turn end without a reminder and without printing the run's state. [...] so the hook cannot stay silent by accident."

Case: a controller records a wait for the user's answer on one task and, as `WORKFLOW.md` line 25 directs ("pauses dependent work while independent items continue"), keeps working on independent tasks in the same turn. The answer or the subagent result arrives meanwhile, the controller works on, and it ends the turn an hour later for another reason while work it can do remains. The stale wait is still unused, so the hook lets that turn end silently, and nothing continues an unattended run. The wait expires only by a turn end, not by a later recorded step or by time, so the spec's claim that the hook cannot stay silent by accident does not hold for this order of events. The acknowledged choice (one turn end per wait) stands; this is about what else may use the wait up.

Evidence: today a turn end with controller work always draws a reminder (`C:/Git/nightshift/internal/runtime/hook.js` lines 104 to 118, `yieldMessage` null leads to `store.remind`). The Exploring draft at `C:/Git/nightshift/.nightshift/FEATURES.md` line 655 names this risk: "needs to be balanced against the risk of accidentally leaving the stop hook disabled". The run is recoverable when the user returns, so minor.

### F2 (minor). WORKFLOW.md still requires the record that commitment 11 removes

Passage, commitment 11: "on Claude Code that record and the refusal that asks for it go". Passage, Earlier specs: "Where an earlier spec conflicts with this one, the earlier one gives way, and the delivery finds each such spec and says so in it."

Case: `C:/Git/nightshift/WORKFLOW.md` line 31 says "After durable acceptance and the recorded continuation outcome, emit the separate visible acknowledgement" and "Use turn-ending acknowledgement only with verified continuation; otherwise keep working in the active turn", and line 33 says "record the actual failure and follow-up". WORKFLOW.md is not a spec, so the give-way sentence does not reach it, and the spec does not say that WORKFLOW.md is amended or what the "You can leave" acknowledgement rests on in v4. On Claude Code, status is "unconfirmed" at every handover until the first turn ends, so under the unamended sentence a controller could never end its first turn on the acknowledgement. Since the refusal goes, nothing forces the delivery to touch that text. The section also names no scope or criteria for the sweep that finds conflicting documents, which the user's convention on sweeps asks for.

### F3 (minor). "The installed release" can be older than the run's release

Passage, commitment 16: "A new run uses the installed release, and so do `close`, `close-manifest` and operations on a finished run, so a fix in a later release reaches a run that its own release cannot finish."

Case: Claude Code updates to a later v4 release and completes a delivery there. Codex has not been restarted and still has the earlier v4 release installed. A Codex session in the same project confirms that delivery's report, triages its follow-ups or closes it. Under commitment 16 the earlier release now writes a record that a later release created. The stated reason assumes that the installed release is the later one. The spec gives no rule for the other direction, for example a refusal or a promise that v4 releases read and write each other's records.

Evidence: today a mutation is refused unless it runs through the run's exact release (`C:/Git/nightshift/internal/runtime/cli.js` line 182, `bound-runtime-required`), so this cross-release write is new. Both hosts share one registry folder (`C:/Git/nightshift/internal/releases/store-location.js` line 7), and the release map records the two hosts at different releases on this machine (3.3.58 and 3.3.42). The choice that finished runs use the installed release is acknowledged; the gap is the missing rule for a lagging host. No harm exists while only one v4 release exists.

### F4 (minor). Two things "come first", and the suite's `/clear` line depends on the other

Passages: commitment 12, "A live test of `/clear` comes first [...] If it does not, the takeover returns to the user before it is built, and the notice ships alone." Commitment 19, "The first deliverable is a small suite [...] which the user approves before any code is deleted." Acceptance, "With an unfinished one, the notice names the run, and the new session can take it over or close it and then start a new run."

Case: the user approves the suite with the takeover line, and the live test then fails its condition. The approved suite now holds a line that cannot be met, and the notice that "ships alone" would still offer a takeover that does not exist, because the notice agreed in `C:/Git/nightshift/.nightshift/features/stalled-owner-recovery.md` line 36 "gives the two ways forward". The spec orders neither item against the other and does not say what the acceptance line becomes. Two related points: the live test must show that one process "never" keeps two sessions able to act, which a test can show only for the routes it tries, and the spec names run states to cover but not the routes that the feature record names ("`/resume` and background sessions included", line 38). That record also gives a different fallback ("the takeover needs the user-directed stop on Claude Code as well").

### F5 (minor). "Counts as pending" does not say what the hook does

Passage, commitment 10: "A store that is briefly busy counts as pending and never ends continuation." Acceptance: "A busy store does not end continuation."

Case: the controller ends a turn while another writer holds the project write lock (`runtime-ownership-busy`, from `transaction` in `C:/Git/nightshift/internal/runtime/store.js` line 177). An implementer can meet both sentences by returning an empty hook answer. The turn then ends with no reminder, and an unattended run stalls exactly as it does today, only without the message (`hook.js` line 124 today returns `continue: false`). Commitment 2 says for the old store that "v4 tries again"; commitment 10 does not say whether the hook retries, holds the turn or lets it end. The bug entry (`C:/Git/nightshift/.nightshift/BUGS.md` line 549) uses the same word, so the bug could be retired with the stall still possible.

### F6 (minor). The outcome sentence and the fortnight acceptance line pull in different directions

Passages: Outcome, "the runtime no longer carries code for records of earlier stores beyond reading what they left unfinished". Beyond the suite, "Setup, unwrap, Ready and `tools/fortnight.js` work in a project that holds only an old store, only a v4 store, or both".

Case: `C:/Git/nightshift/tools/fortnight.js` line 16 reads history through the runtime's `history-store.js`, which decides between full rows and deltas by store version (`history-store.js` lines 10 and 21). If "work" means that the tool still computes its rows from a version 1, 2 or 3 store, the runtime keeps history-reading code for earlier stores, against the outcome sentence. If "work" means only that the tool does not fail, the fortnightly check in the worklist loses every number whose baseline lies in the old stores. The spec does not say which. The store map (section 4, item 3) flags the same coupling.

### F7 (minor). Entries that the cut changes are not in the list of settled entries, and the spec states a list where a property is needed

Passage, Entries this cut settles: "The delivery retires these entries when their commitments ship: [...]".

Cases, found by a search of `BUGS.md`, `QUICK_WINS.md` and `FEATURES.md` for `compact-history`, `raw-inspect`, "hook generation", "activation" and `collect` (a keyword search, so the list may be incomplete):

- `QUICK_WINS.md` line 353, "Say when registered hooks run an older bootstrap than the installed release", rests on preparation keeping hook definitions to preserve the generation. Commitments 14 and 15 remove that mechanism.
- `BUGS.md` line 449, in "Run store keeps a full state copy for every revision", names `compact-history` as the route for earlier stores and says "progress ticks stay full revisions, so their revision remains the concurrency token". Commitments 3 and 9 reverse both statements.
- `BUGS.md` line 459, "Retained release reports omit retained payload size", describes `collect`, which commitment 14 deletes.

A reader of those entries after the cut would act on machinery that no longer exists. The spec lists entries to retire but does not commit to reconciling every entry that names deleted machinery.

### F8 (minor). Acceptance lines are missing for three commitments

- Commitment 2: "Every v4 handover, and every new review context, looks at the old store and waits". The old-store acceptance line covers only a handover. A standalone revise that opens a review context without the check would pass the suite.
- Commitment 2: "Ready shows the list." No acceptance line reads Ready's output for an old store with unfinished work; the line beyond the suite says only that Ready "works".
- Commitment 13 keeps "the check that keeps registered hooks inert while the plugin is disabled". Nothing in the suite or the installed-host check covers it, and the differential test compares "statuses, refusals and reports", not hook behavior under a disabled plugin. The cut rewrites the hook path that carries this check (`C:/Git/nightshift/internal/releases/preparation.js` line 35 and, per the release map, `service.js` line 760).

### F9 (minor). The feature record and the spec differ in three places

- The record's Scope (`C:/Git/nightshift/.nightshift/features/store-v4-cut.md` line 14) reduces the release system "to the bundle copy, bootstrap, locator, registration and lookup". Commitment 13 also keeps the operation leases, process inspection and the disabled-plugin check. The record names process inspection but not the other two.
- The record's Decisions end on 2026-12-16 and hold neither the decision of 2026-12-17 on the Claude Code continuation record, nor the recorded wait of commitment 10, nor commitment 20. The spec says that the record "holds the earlier decisions", so this is not a contradiction, but the record's last decision still reads as the full scope.
- The record says "Keep the runtime-derived reminder cap" (Scope) and "derived reminder cap" (carried fix on the reminder race). Commitment 8 has a stored count outside the revisioned state that the 3.3.58 kinds of step restore. The acknowledged choice explains the difference; the record's wording still describes the earlier design.

## Points I checked and found sound

- Commitment 12's claim that `close` "refuses for the same reason today" holds: `closeVerdict` in `C:/Git/nightshift/internal/runtime/close.js` line 270 calls `adoptionEligibility`.
- Commitment 5 fits the code: the hold on a completed delivery is judged from the record's own state (`C:/Git/nightshift/internal/runtime/delivery-outcome.js` lines 33 to 39), so saving the verdict with each write to the run can keep it current.
- An old store can be opened without a write: the store uses SQLite's default rollback journal (no `journal_mode` setting in `store.js`), and `run-overview.js` line 25 already opens it read-only. A journal left by an interrupted 3.3.x write falls under "cannot be read".
- A 3.3.x session does not rewrite the hooks that v4 replaced: `prepare` calls `setup` only for a missing, pending or unfinished registration (`preparation.js` lines 55 to 57), and a 3.3.x `setup` would refuse a foreign hook that carries its registration key (`host-config.js`, the "An owned ... hook was edited" guard in `planHooks`). So the two releases do not fight over the settings file. The same guard means that a return to 3.3.x after v4's setup needs a hand edit, which the agreed "finish before upgrading" already implies.
- The differential test can obtain 3.3.58: commit `23644655` exists, and CI checks out full history (`.github/workflows/ci.yml` line 15). No tag marks 3.3.58, so the commit hash in the spec is the only anchor.
- Run statuses in the code are running, stopped, complete and closed, so commitment 2's "running or stopped" misses none.
- The six bugs and the Exploring draft are each covered by a commitment. I found none left partly open beyond F5.

## What I could not check

- Whether Claude Code or Codex loads newly registered hooks into an open session. If not, the first v4 session on each host is "unconfirmed" until a restart after v4's first setup, and commitment 20's instruction to "restart open sessions before the next run" would need one more restart. Commitment 11's message covers the case either way.
- Host behavior behind commitment 12 (`/clear`, `/resume`, background sessions) and behind commitment 15's "Codex asks for trust once more", including whether a plugin update alone resets trust of the bundled hooks, which the Codex trust bug records as unverified.
- The shape of version 1 and 2 stores and of a store in `.claude/runs`, and whether "what the store states directly" can be read from each. I read only the 3.3.58 readers.
- Whether a template edit by v4's setup can stale a retirement certificate that a host still on 3.3.x would judge again. `internal/template-text/certificates.js` exists to prevent that, and commitment 4 removes the hold. I did not trace whether 3.3.x re-validates a retired record whose verdict is saved, and the mixed-host state is declared unsupported.
- I ran no tests and no code. Statements about v4 are inferences from the spec and from the code at HEAD.
- I did not read the other earlier specs named in the spec, apart from the commitments of `settled-record-verdicts.md`, so I cannot say that the list of conflicting specs is complete.
- The backlog search in F7 was by keyword over three index files only.
