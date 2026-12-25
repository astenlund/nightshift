# Codex native goal: field observations

This report collects the evidence for the temporary field evaluation `codex-native-goal`, which [the evaluation index](../../internal/field-evaluations.md#codex-native-goal) registers. The evaluation asks whether a Codex controller, in actual work, attempts its native persistent goal before it records the continuation outcome. The index entry does not link to this report yet, because the index is part of the shipped plugin and the triage below changed no shipped file.

## Field observations

### 2026-12-23: the attempt came first, but the connection closed

Recorded at the user's inbox triage of 2026-12-25, which kept the evaluation and its instructions unchanged. The user also chose to track no work for the failed connection. The source is two maintainer inbox reports about the same run: `2026-12-23-codex-native-goal-hostcheck-2b8dfcf4.md`, written by the run's controller, and `2026-12-23-codex-native-goal-lookup-connection-closed.md`, written during the installed-host checks of 4.0.0.

The run was delivery `2b8dfcf4-10da-4be4-80bd-ac1b14c3ce00` in the scratch project `C:/Git/ns-hostcheck-20261223/codex`. It ran on a throwaway 4.0.1 build of the 4.0.0 candidate, under Codex with `gpt-6.2-sol`.

- After the handover was accepted, the controller searched its tools for names that contain `goal`. It then contacted Codex's app-server directly to look up the goal.
- The connection closed with Windows error 10054. The controller could neither read the goal's state nor submit a goal.
- The controller then recorded the continuation outcome as failed, which created a follow-up. It finished the work in the active turn and presented the morning report.

The attempt therefore came before the recorded outcome, as the evaluation asks, but it did not reach a goal.

## Limits

- This is one observation, made in a scratch project for host checks and not in ordinary work.
- The reports do not establish why the connection closed.
- The controller's report says that the session offered no native goal tool. The other report found no call to a named goal tool, and it says that whether the session offered one was not established. The tool search returned three objects that nobody identified.
