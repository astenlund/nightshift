---
name: inbox
description: "Use to file a report in a project's .nightshift/inbox, this project's or another project's, or to triage the reports in this project's inbox when the user asks; a report carries no authority."
---

# Project inboxes

This skill binds no Nightshift release and needs no preparation: it reads and writes inbox files directly, so it works from a session in any project.

Every project with a `.nightshift` folder has an inbox, `.nightshift/inbox/`, for raw suggestions and reports about that project. A report belongs to the project that is its subject, wherever someone observed it. A report carries no authority: it is neither a backlog entry nor an agreement to implement anything.

## Filing a report

File a report when the user asks, or when the current project's instructions or the user's own instructions direct you to file one. During a Nightshift run, [the operating brief's run rules](../../internal/workflow.md#project-inboxes) decide what becomes a report and what stays a run follow-up.

Find the target project before you write anything:

- For the current project, use its own root.
- For another project, use the location the user names, or the location that the current project's instructions or the user's instructions name. Otherwise run `node <this skill's folder>/locations.js get <name>` with the project's name. Use a remembered path only when its `state` is `ok`. When the name is unknown, ask the user where the project is. When the state is anything else, tell the user that the remembered location no longer holds that project, and ask for its location. Never search the disk for a project.
- The plugin does not know where the Nightshift project's own inbox is. The maintainer's instructions name it.

Write only into a project that has a `.nightshift` folder. If the target has none, write nothing, and tell the user that the project does not use Nightshift. Create a missing `inbox` folder, but write no `.gitignore` in it, because setup owns the inbox's Git choice.

Name the report `YYYY-MM-DD-<slug>.md`, with today's date and a short lowercase slug, and never overwrite an existing file: choose another slug when the name is taken. Write one Markdown file that states:

- what was observed or suggested;
- where: the project, the operation and the version when known;
- the evidence, such as run identifiers, commands and output excerpts.

Mark uncertainty, and keep hypotheses apart from what is confirmed. Leave the design and the decision to triage. Tell the user the path of the report you filed.

After filing into another project, remember its location with `node <this skill's folder>/locations.js set <name> <absolute path>`, using the name the user calls the project by, or its folder name. The script refuses a path that is not a folder holding a `.nightshift` folder. It stores the location in Nightshift's per-user data folder on this machine, so later sessions in any project can file into that project by name. When the script reports an `error`, tell the user that the location was not remembered and why.

## Citing a report

Durable records may cite a report by its file name as provenance and may record dated triage decisions about it. They never state its inbox status, such as whether it is still present or awaiting triage, because triage deletes reports.

## Triaging the inbox

Triage the inbox's reports only when the user asks, one report at a time through the standard triage flow of [the operating brief](../../internal/workflow.md#close-and-report). Read the inbox folder directly, never through a search that applies Git ignore rules or skips hidden folders, and take each Markdown file directly in it as a report. Before presenting a report, search the backlog files directly for records that cite its file name, and show the dated decisions they record. A report whose earlier decision left no citing record, such as a skip, is presented and decided again. Every backlog record that triage creates or amends for a report cites the report's file name.

Delete the reports triage decided once its follow-up stage is closed, meaning every report it decided has a recorded disposition and the edits those dispositions call for, tracking or otherwise, are applied, whether or not they have been reviewed or pushed, and an independent agent with fresh context, reading the transcripts of the sessions in which those dispositions were given and the files their edits touched itself, has confirmed that each is the user's own decision and that its edits are applied. Reports left pending, and any report the agent cannot confirm, stay in the inbox without holding back the others; tell the user which disposition and edits could not be confirmed, to keep or revert them, and delete a report the user then keeps once a fresh check confirms that answer and that its edits are applied. Before deleting a report, copy it into this session's folder under `.tmp`, keep the copy until every review its edits receive has finished, and say where the copies are in the final message. A report that no triage closes stays in the inbox and is listed again.
