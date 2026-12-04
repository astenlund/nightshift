'use strict';

const text = { type: 'string' };
const boolean = { type: 'boolean' };
const integer = { type: 'integer' };
const nil = { type: 'null' };
const list = items => ({ type: 'array', items });
const object = properties => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const union = (...anyOf) => ({ anyOf });
const choice = (...values) => ({ type: 'string', enum: values });
const strings = list(text);

const severity = choice('critical', 'important', 'minor');
const surface = object({ path: text, location: text, evidence: text });
const probe = object({ executable: text, args: strings, cwd: choice('.'), purpose: text, inputs: strings, files: list(object({ path: text, content: text })) });

const pairLead = object({
  verdict: choice('clean', 'not clean', 'incomplete'),
  findings: list(object({ id: text, severity, required: boolean, consequence: text, evidence: text, surfaces: list(surface) })),
  unchecked: strings,
  probes: list(probe),
});

const skepticFinding = (verdict, reportedSeverity) => object({
  id: text, verdict, severity: reportedSeverity, evidence: text, severityChange: text,
});

const pairSkeptic = object({
  requestedCheck: union(probe, nil),
  findings: list(union(
    skepticFinding(choice('refuted'), nil),
    skepticFinding(choice('confirmed', 'unverified'), severity),
  )),
  unchecked: strings,
  counts: union(object({ criticalOrImportant: integer, minor: integer, refuted: integer }), nil),
  unassignedObservations: strings,
});

const edit = object({ path: text, before: union(text, nil), after: union(text, nil), findings: strings });
const proposalChoice = object({ id: text, question: text, options: list(object({ id: text, changes: list(edit) })) });
const pairTurn = object({
  accept: union(integer, nil),
  checks: union(text, nil),
  changes: list(edit),
  noChange: list(object({ id: text, reason: text })),
  choices: list(proposalChoice),
  differences: strings,
  peerPositions: strings,
  remaining: strings,
});

const controllers = {
  'repair-a': object({
    actions: list(object({ id: text, detail: text, files: strings })),
    userChoices: list(object({ question: text, answer: text, reason: text })),
  }),
  'refutations-b': object({ refutations: list(object({ id: text, corroborated: boolean, evidence: text })) }),
  'choices-b': object({ selections: list(object({ id: text, option: text, reason: text })) }),
  'verify-b': object({ assessment: text, gaps: list(surface) }),
  'probe-review': object({ approve: boolean, reason: text }),
};

module.exports = { pairLead, pairSkeptic, pairTurn, controllers };
