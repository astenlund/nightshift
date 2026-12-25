# Nightshift

**Hand over agreed engineering work and come back later to an account of what was built, how it was checked and what remains open.**

Nightshift is a plugin for Claude Code and Codex. You agree on the outcome and the limits. Nightshift takes the work from implementation through independent review and verification, and keeps every unfinished obligation explicit along the way. It ends with a report of what was delivered, what was checked and what still needs your decision.

[Get started](#getting-started), or read on for how it works.

## Why

Delegating work to a coding agent leaves a verification problem: how do you know the result meets the agreement without reading every diff or replaying the session yourself? Nightshift is designed around three ways delegated agent work goes wrong:

- **"Done" is a claim, not evidence.** An agent can report success on work that was never checked against what was agreed.
- **Reviewers are wrong too.** A reviewing agent can report a plausible defect that does not exist, and a reviewer that followed a repair can become anchored on the repaired finding and miss defects around it.
- **Long sessions forget.** When the context is compacted, unfinished obligations can disappear with it.

Nightshift's priority is reliability, through autonomy and trust together. Autonomy means the work keeps moving while you are away. Trust means you can rely on the result without auditing the code yourself. That trust is earned with evidence, not with a confident summary.

## How it works

```mermaid
flowchart LR
    A["Agree on the outcome and limits"] --> B["Implement and verify"]
    B --> C["Fresh independent review"]
    C --> D["A skeptic tests every finding against evidence"]
    D --> E{"Repairs needed?"}
    E -->|yes| F["Repair and re-check"]
    F --> C
    E -->|no| G["Update documentation, with its own review"]
    G --> H["Retrospective and report"]
    H --> I["Follow-up decisions, one at a time"]
```

Simplified. Work that cannot be finished within what you agreed stays open and appears in the report. It is never counted as done.

Two reviewer roles are kept apart on purpose: a reviewer that raised a finding can confirm its repair, but only a fresh reviewer can pass the review gate.

## Getting started

**Requirements.** Windows, Node.js 22.23 or later, Git, PowerShell 7, and a native install of Claude Code or Codex CLI. The verified baselines are Claude Code 2.1.268 and Codex CLI 0.154.0. Other operating systems are not yet verified.

GLM review optionally uses native Mistral Vibe 3.2.1 or later, with a working keyring credential or MISTRAL_API_KEY. Vibe is the preferred lead host when eligible; unavailable or ineligible Vibe falls back to the permitted Codex and Claude candidates with the reason recorded. Claude Code or Codex remains the controller host. See [runtime host and eligibility rules](internal/runtime/REFERENCE.md#independent-assessment) for details. On Windows, the eligibility check was run against installed Vibe 3.2.1; whether a live review was also run is in the release notes. Later versions are accepted under the documented version policy, not claimed as individually verified.

Claude Code:

```text
/plugin marketplace add astenlund/nightshift
/plugin install nightshift@astenlund
```

Codex:

```text
codex plugin marketplace add astenlund/nightshift
codex plugin add nightshift@astenlund
```

On Windows, profile-scoped retained-release administration supports Codex standalone packages inside the selected profile after verifying their canonical package layout and a valid OpenAI Authenticode signature. Project-local binaries and other placements inside the profile stay excluded. Missing or failed signature inspection leaves the package unavailable.

Then pick an entry point:

- **Revise a change you already made.** `/nightshift:revise-code` runs independent review, skeptic validation and repair through a durable review context. Standalone revision creates no delivery run.
- **Hand over a task.** Agree the task in conversation, then run `/nightshift:handover`. Handover creates the delivery run. The agent confirms acceptance and says you can leave. On Codex it reports the outcome of its native goal; on Claude Code it says when no SessionStart event shows that the hooks run.
- **Find ready work.** `/nightshift:init-backlog` sets up a backlog under `.nightshift/` in your project. `/nightshift:ready` lists work whose dependencies are met. Selecting an item requests handover after investigation; confirming its investigated scope accepts that request. Listing or selecting work alone starts no implementation. You can explicitly pause or request direct work.
- **Set review boundaries.** Setup seeds the user-editable `.nightshift/REVIEW.md`. Projects without that file use the bundled default. Handover readbacks surface consequential work-specific overrides, and a setup rerun can help merge divergent template changes with your approval.
- **Work left in an earlier release's store.** Release 4 keeps its runs in a new store beside the store that 3.3.x releases wrote, which it only reads. A handover or a new review context lists the work that the old store left unfinished and waits until you finish it on 3.3.x or decide to leave it; while an old store stays busy, the handover, the review context and the decision to leave ask you to retry once the other process has finished. The work there can be continued only on 3.3.x. See [Old stores](internal/runtime/REFERENCE.md#old-stores).

Claude Code exposes the skills as `/nightshift:<skill>`. On Codex they take a leading dollar sign instead, as in `$nightshift:revise-code`. Ordinary chat agreement stays direct work. Explicit revision invokes its assurance machinery, and confirmed handover releases delivery. The workflow requires explicit authority before anything is pushed, released or deployed.

The first time you invoke a skill other than `inbox`, Nightshift prepares itself. It keeps a manifest-verified copy of the release outside the plugin cache and registers its SessionStart, PreCompact and Stop hooks in your user profile, leaving unrelated hooks alone. It tells you when the host needs an approval or a reopened session.

Before you update from 3.3.x to release 4, finish on 3.3.x the work you mean to keep, on both hosts, and clear every completed delivery that 3.3.x still holds back; then update both hosts and restart every open session before the next run. To update, run `claude plugin update nightshift@astenlund` on Claude Code and restart it. On Codex, `codex plugin marketplace upgrade astenlund` refreshes the marketplace snapshot; whether that alone moves an installed plugin to a newer release is not yet verified. An unfinished run keeps the release that created it, whichever session continues it; a new run, and normally work on a finished one, uses the installed release. [Bound operations](internal/releases/REFERENCE.md#bound-operations) describes the exception for maintenance of a finished run. Uninstalling the plugin does not remove the hooks it registered. The [release reference](internal/releases/REFERENCE.md) describes the removal operation.

## Design decisions

No single agent's word is enough to call work complete: not the implementer's, not a reviewer's and not that of the agent running the workflow. Each decision below applies that to one way things go wrong.

| Problem | Response |
| --- | --- |
| An agent says it is finished | Completion is a recorded state, not a message. The runtime refuses to complete a code task without current checks and a current independent assessment. |
| A reviewer reports a defect that is not there | Every finding goes to a fresh skeptic that tests it against concrete evidence before any repair. Whether a finding is true, whether fixing it is authorized and whether it is worth fixing are three separate decisions. |
| A reviewer that followed the repair misses the rest | After every repair, a new reviewer assesses the whole change in a fresh context, and only that reviewer can pass the gate. At the same time, each reviewer that still owes a check of a repair of its own finding, or a replacement given its record, gives that check. A reviewer is normally asked for such checks only once. |
| A review outlives the code it covered | A review is recorded with the inputs it read. Before it can count toward completion, the runtime checks those inputs against the current files. |
| A long session loses track | Commitments, findings, evidence and follow-ups are saved in a local SQLite database, outside the conversation. After the context is compacted, hooks bring back the open obligations and the agent reconciles them with the actual files. |

One release's [acceptance report](.nightshift/reports/resumable-reviewer-dialogue-20261001.md) shows why the fresh pass matters. In a scripted campaign on installed hosts, a test fixture was repaired and the repair was confirmed closed. Fresh reviewers then found two defects the repaired code still had: a NaN counted as a number, and an overflow to Infinity. One fresh reviewer missed both defects; another found the overflow. A fresh pass improves the odds without being a guarantee. While the same release was being built, a reviewer raised an important finding that a fresh skeptic refuted from the spec and the source, so no code was changed to fix a defect that did not exist.

## What you get back

A handed-over run owes you a report, and the runtime does not let the run complete without one. It is written for a reader who saw nothing of the run, and it covers, in this order:

1. What was delivered and how it was verified, with stated limits.
2. Which of the review, documentation and retrospective workflows actually ran, and any that were skipped, blocked or recovered later.
3. Commits made, and whether anything was published.
4. What the retrospective found.
5. Whether continuation protected the run, recovery, holds and limits.
6. Each task or closing record that took six or more complete fresh reviews of one kind, with their number. When closing work follows after you have the report, the final message names each of them with its current number.
7. Every unresolved item: what it is, where it is, what failed, its impact and the choice in front of you.

Follow-up decisions then come to you one at a time, each with a recommendation.

## Skills

| Skill | What it does |
| --- | --- |
| `revise-code` | Independent review, skeptic validation and repair of code |
| `revise-spec` | Independent assessment and repair of a spec |
| `revise-docs` | Brings documentation and backlog in line with what was delivered, under its own review |
| `revise-lore` | Session retrospective that draws lessons from the run and may propose improvements to your agent instructions |
| `handover` | Creates delivery for an agreed task or queue, attempts continuation and carries the full lifecycle |
| `init-backlog` | Sets up or migrates the project backlog under `.nightshift/` |
| `ready` | Lists work whose dependencies are met and recommends what to take on, and lists the project inbox's reports |
| `exploring` | Shows unfinished drafts, kept apart from ready work |
| `inbox` | Files a report in a project's inbox, this project's or another one's, and triages this project's inbox when you ask |

A plain "review" request does not trigger the plugin. "Revise" does.

## Project inbox

Every project with a `.nightshift` folder has an inbox, `.nightshift/inbox/`, for raw suggestions and reports about that project. A report belongs to the project it is about, wherever someone noticed the problem, so an agent working in one project files a report about another project in that project's inbox. Setup creates the inbox and asks whether Git should track it, ignore it or leave the choice for later.

A report is one Markdown file named `YYYY-MM-DD-<slug>.md`, and a writer never overwrites an existing file. It says what was observed or suggested, where (the project, the operation and the version when known) and the evidence, and it marks what is uncertain. It leaves the design and the decision to triage, and it authorizes nothing. The `inbox` skill carries these rules, so you can ask an agent in any session to file a report, and agents that your own instructions direct to file reports follow it as well.

To file into another project, the skill uses a location that you or your instructions name, and otherwise asks you. It never searches the disk. Once it knows a project's location, it remembers the location in Nightshift's per-user data folder on this machine, so later sessions can file into that project by name.

Ready lists the inbox's reports in their own section, apart from backlog work. When you ask for triage, the `inbox` skill takes the reports one at a time. Once triage has finished and an independent check has confirmed each decision and its edits, it deletes the reports it decided. Backlog records may cite a report by its file name, but they never say whether it is still in the inbox.

## Evidence and limits

- **Tests.** A deterministic suite covers the runtime, setup and packaging, including real process-containment checks, and runs in CI on Windows with Node 22. No npm dependencies are required: the code uses Node's built-in modules, including SQLite.
- **Live evidence.** Acceptance reports under [.nightshift/reports](.nightshift/reports) record runs on installed Claude Code and Codex hosts with real models. The project distinguishes three kinds of evidence: deterministic tests, behavior observed on a real host, and behavior that depends on a model following guidance and has not been observed yet.
- **Self-hosting.** Handed-over implementation in this repository uses Nightshift's full lifecycle. Ordinary chat agreement creates no run.
- **Cost.** Independent review adds real model usage. Nightshift does not claim to be the cheapest way to get a change made.
- **Platform.** Windows is the only verified platform.
- **Checkout.** Among sessions on release 4, one delivery run owns a checkout at a time. A session or host that still runs 3.3.x works in the old store, and nothing serializes it with release 4, so update both hosts and restart open sessions as [Getting started](#getting-started) says; see [Old stores](internal/runtime/REFERENCE.md#old-stores). Durable standalone review contexts may coexist for isolated read-only assessment; their actual workers and canonical repairs still enforce shared writer ownership. Review covers regular, singly linked files: symbolic links, hard links and submodules get a diagnosis to reconcile first, as the [runtime reference](internal/runtime/REFERENCE.md) describes.
- **Hosts.** Either controller host is meant to carry the whole workflow. Lead review defaults to GLM on Vibe, then Sol on Codex, then Opus on Claude; skeptics run on Claude or Codex, and on GLM on Vibe only as a fallback, following the placement rule in the operating brief. Automatic continuation needs a mechanism: a persistent goal on Codex, a Stop hook on Claude Code. On Codex a goal that cannot be established is recorded with a follow-up. On Claude Code, status says whether a Stop event has confirmed the hook for the session that owns the run, and an unconfirmed hook never refuses work or creates a follow-up by itself. Either way, accepted work can continue in the current turn. New deliveries have no attended/unattended mode.
- **Recovery.** Saved state survives context compaction and a closed session. Nothing relaunches the host after a crash or reboot: work stops until you reopen the session, and the agent then reconciles saved state with the actual files.
- **Not a sandbox.** Reviewers work on private copies, which protects the files under review. Probes the agent authorizes run with your privileges and are not sandboxed.
- **Authority.** The workflow requires explicit authority before a push, release or deployment. That is an operating rule the agent follows, not a technical lock.

## Going deeper

- [WORKFLOW.md](WORKFLOW.md) and [VISION.md](VISION.md): the design and its reasoning. Both are working drafts that set direction.
- [The v3 feature](.nightshift/features/nightshift-v3.md): supported scope.
- [Operating brief](internal/workflow.md): the instructions the agent follows.
- [Runtime reference](internal/runtime/REFERENCE.md) and [release reference](internal/releases/REFERENCE.md): operations, setup, updates and removal.
- [Acceptance reports](.nightshift/reports): what was verified, where and with what qualifications.
- [Changelog](CHANGELOG.md): release notes.
- [AGENTS.md](AGENTS.md): development and verification commands.

## Author

Built by Andreas Stenlund. For questions about Nightshift, or about engineering work with AI coding agents, write to a.stenlund@gmail.com.

## License

MIT
