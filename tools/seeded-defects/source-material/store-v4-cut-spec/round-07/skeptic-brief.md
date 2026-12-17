# Brief: fifth skeptic for the store v4 cut spec review

You are a read-only skeptic with fresh context, from another model family than the reviewer. Your mandate is refutation: try to show that each finding is wrong, against concrete evidence in the code and the records, and do not judge by plausibility. Change nothing in the repository.

Read, in this order:

1. `.tmp/step5-912dcd4d/spec-review-brief-fresh-2.md`: the reviewer's brief, with the governing requirement, the settled points, the evidence and the definitions of the severities. They apply to you unchanged.
2. `.nightshift/specs/store-v4-cut.md`: the spec under review, at HEAD.
3. `.tmp/step5-912dcd4d/review-r7-fable-final.md`: the report that you test. Its author is a fresh Claude Fable reviewer. It found the spec clean, with nine minor findings.

These directions were agreed by the user on 2026-12-16 and are settled: v4 checks the old store at every handover and asks again only about work that no decision covers; the list holds only what the old store states directly; every event that restores reminders today keeps doing so; `close` and operations on a finished run use the installed release; run stores in `.claude` stay where they are; status says "confirmed" only after the owning session's first Stop event; and a recorded wait silences the Stop hook.

Test the findings F1 to F9. Where a finding has several cases or bullets, rule on each.

For each, answer two questions. Is the observation true, in the spec and in the code it cites? Can ordinary use produce the concrete case, or does another part of the spec, the code or a decision of the user already prevent it?

Give each a verdict: "confirmed", "refuted" or "unverified" (it then survives). Give the severity that the evidence supports, and say whether you kept, lowered or raised it. A harm that the user or the system recovers from without help ranks far below lost work or a stuck project.

For each confirmed finding, also say what an implementer who follows the spec as written would probably deliver wrongly, or that the gap would probably not change the result.

Whether a change is worth making is not your question. Propose no fix and no wording. List any problem that the reviewer did not report separately at the end, marked as untested.

Report each in order with its verdict, severity and the deciding evidence with file and line. Then give one line of counts. End with what you could not check. Keep it under 1,500 words.
