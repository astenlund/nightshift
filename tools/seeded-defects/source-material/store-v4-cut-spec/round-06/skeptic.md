clean

**F10 confirmed. Minor, severity kept.** Commitment 10 requires a recorded wait to silence exactly one turn end and remain visible in status. It leaves open where the runtime stores the wait and how it records that the Stop hook used it. Commitment 11 puts hook events outside the revisioned state, which allows the runtime to infer that a wait was used from a Stop event. It also permits a separate write that marks the wait as used. Commitment 8 protects reminders, and the acceptance check protects reminders and progress reports. Neither covers that separate write. [Spec at HEAD](C:/Git/nightshift/.nightshift/specs/store-v4-cut.md:31)

In 3.3.58, an issued reminder advances the revision and saves `continuation-reminder`. A Stop event that encounters an exhausted run resource limit also advances the revision through `update`, which saves `limit-reached`. When the hook yields for blocked work or refuses another reminder at the cap, it does not advance the revision. The reminder path does not write `hookIntegration.observedAt`. [Stop hook](C:/Git/nightshift/internal/runtime/hook.js:94), [reminder transaction](C:/Git/nightshift/internal/runtime/store.js:250), [update transaction](C:/Git/nightshift/internal/runtime/store.js:386)

DLSS5-Bot delivery `54eb000d` shows that a background dispatch can read status before the turn ends and submit its request afterward. If v4 advances the revision when the hook uses a wait, dispatch can again refuse with `stale-owner`, the race the feature record carries forward. A retry with the current revision clears that refusal. [Incident](C:/Git/nightshift/.nightshift/BUGS.md:545), [dispatch admission](C:/Git/nightshift/internal/runtime/cli.js:184), [feature record](C:/Git/nightshift/.nightshift/features/store-v4-cut.md:41)

Counts for F10 only: 1 confirmed, 0 refuted, 0 unverified.

I traced the code without running a live host. The cause of the revision changes in `54eb000d` remains unverified.
