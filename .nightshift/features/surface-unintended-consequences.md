---
name: surface-unintended-consequences
description: Bring consequences of a design decision that the user may not have anticipated to the user, from design work through review to the morning report
metadata:
  type: feature
---

# Bring possible unintended consequences to the user

## Origin

Raised by the user on 2026-12-13, after the morning report of this repository's delivery `a510ae0e`, and tracked as a feature by the user's triage decision the same day. In the user's words: "bring potentially unintended consequences to the user. a design decision might have consequences that the user didn't anticipate. this should be pointed out as soon as possible; by the controller when brainstorming or doing other design work, by the controller at handover, or in the morning report if not caught earlier. review agents report these for disposition when discovered along with their other findings. the skeptics then include them in their assessment, and the controller makes sure the survivors are brought forward to the user."

## Direction

- The controller points out a consequence of a design decision that the user may not have anticipated as soon as it sees one: while brainstorming or doing other design work, at the readback and handover, and in the morning report when nothing earlier caught it.
- Reviewers report such consequences for disposition together with their other findings.
- Skeptics include them in their assessment.
- The controller makes sure that the consequences that survive reach the user.

## Current behavior

Checked on 2026-12-13: reviewers judge findings against the agreed commitments, so a consequence of a decision the user agreed to has no route to the user unless it also breaks a commitment. Delivery `a510ae0e` had an example. The agreed decision that the inbox skill binds no release also meant that invoking it no longer prepares Nightshift, which left statements in three design records and a README sentence stale; the docs reviews found those as stale text, not as a consequence for the user to weigh.

## Related work

[Add an optional "What you should know" section to the morning report](../QUICK_WINS.md#add-an-optional-what-you-should-know-section-to-the-morning-report) gives the morning report a place for points the user would want to know but might not expect. It is the report-side piece of this feature: a surviving consequence that needs no decision would land there, while one that needs a decision stays among the unresolved items that drive triage.

## Open questions

- What separates a possible unintended consequence from an ordinary finding, and how severity applies to it.
- Which reviewer rubric, lead prompt and skeptic prompt changes carry it, and how the controller's disposition records one that reaches the user.

The change touches shipped guidance and prompts that models act on, so it ships with a version increase and needs a decision on installed-host evidence. Tracking does not authorize implementation.
