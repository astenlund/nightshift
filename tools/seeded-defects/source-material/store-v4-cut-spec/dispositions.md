# Store cut spec: review loop dispositions

Round 1. Reviewer: Claude Fable (fresh). Skeptic: gpt-6.2-sol (fresh).

| Finding | Severity after skeptic | Disposition |
| --- | --- | --- |
| F1 to F6 | important | fixed, in directions the user agreed on 2026-12-16 |
| F7 | refuted (was minor) | not acted on: commitment 20 places installation after completion, and a separate profile is possible |
| F8 to F13 | minor | fixed |
| Skeptic's extra: no busy-store test | untested by a second agent | fixed with an acceptance case |

Round 2. Reviewer: the same Fable, resumed (cache hit, 95 percent). Skeptic: gpt-6.2-sol (fresh).

| Finding | Severity after skeptic | Disposition |
| --- | --- | --- |
| F14 | important | fixed |
| F15 | refuted | settled direction: operations on a finished run use the installed release |
| F16 | minor | fixed |
| F17 | refuted | the spec deletes the accounting and keeps only the kinds of step; the suite tests each |
| F18 | minor | fixed |
| F19 | refuted | the suite can observe reads separately, as an existing fixture does |
| F20 | refuted | commitment 2 lists follow-ups separately and requires later work to be reported |
| A1, A3 (additions beyond need) | confirmed | removed |
| A2, A4 | refuted | kept |
| Skeptic's extra: undelivered report after /clear | untested by a second agent | fixed |

Round 3. Reviewer: the same Fable, resumed: clean, with F21 (minor) held for the next skeptic.

Round 4. Reviewer: a second Claude Fable (fresh). Skeptic: gpt-6.2-sol (fresh).

| Finding | Severity after skeptic | Disposition |
| --- | --- | --- |
| F1 fresh, continuation outcome on Claude Code | important | fixed; the user agreed on 2026-12-17 to remove the record there |
| F1 fresh, bundled notice | minor | fixed |
| F2 fresh, steps that restore reminders | important | fixed |
| F3, F4, F6, F7 fresh | minor | fixed |
| F5 fresh | refuted | settled direction: operations on a finished run use the installed release |
| F21 | minor | fixed |

Round 5. Reviewer: the second Fable, resumed (cache miss, 0 of 164,579 input tokens). Skeptic: gpt-6.2-sol (fresh).

| Finding | Severity after skeptic | Disposition |
| --- | --- | --- |
| F8, the recorded wait lasts too long | important | fixed: a wait covers one end of a turn |
| F9 | refuted | the suite can call the public launcher with a controlled fault, as release-recovery.test.js does |
| A1, refusals that name a deleted operation | minor | fixed |
| A2 | refuted | the retry answer is needed when contention outlasts the read |
| Skeptic's extra: a review context on a busy old store | untested by a second agent | fixed |

Round 6. Reviewer: the second Fable, resumed (cache hit, 97 percent): clean. Skeptic: gpt-6.2-sol (fresh).

| Finding | Severity after skeptic | Disposition |
| --- | --- | --- |
| F10, storage of a recorded wait | minor | fixed |

Round 7. Reviewer: a third Claude Fable (fresh): clean, nine minor findings. Skeptic: gpt-6.2-sol (fresh).

| Finding | Severity after skeptic | Disposition |
| --- | --- | --- |
| F1, F2, F4, F5, F7, F8, F9 final | minor | fixed, by the user's decision of 2026-12-17 |
| F3 final, a host with an older v4 release | minor | skipped, by the user's decision of 2026-12-17: the first v4 release produces no record that an older one cannot handle |
| F6 final | refuted | fortnight.js is a repository tool outside the shipped payload and can read old history itself |
| Skeptic's extra: the feature index | untested by a second agent | fixed |

Round 8. Reviewer: the third Fable, resumed (cache miss, 0 of 260,772 input tokens): clean. Skeptic: gpt-6.2-sol (fresh).

| Finding | Severity after skeptic | Disposition |
| --- | --- | --- |
| F10, busy store | minor | fixed: the hook needs no project write lock |
| F11, a worker's result after a wait | minor | fixed with an acceptance case |

Round 9. Reviewer: the third Fable, resumed: clean, no findings.

Round 10. Reviewer: a fourth Claude Fable (fresh): clean, five minor findings. Skeptic: gpt-6.2-sol (fresh).

| Finding | Severity after skeptic | Disposition |
| --- | --- | --- |
| F1, F2, F5 last | minor | deferred by the user on 2026-12-17 to the acceptance suite, recorded in features/store-v4-cut.md |
| F3, F4 last | minor | skipped by the user on 2026-12-17 |

Result: the loop ended clean at commit 585eb6c8.
