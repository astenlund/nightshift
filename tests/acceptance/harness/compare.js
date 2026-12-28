'use strict';

// Compares two transcripts of the same scenario step by step and removes the differences that an approved intended difference covers.
// Messages are left out of the comparison: the suite compares statuses, refusal codes, conditions and reports, and a reworded
// message alone is not a change of behavior.
//
// An entry names its host ('*' for both) and either one `step` ('*' for every step) or a list of `steps`. An entry may also give
// `whereBaselineHas`, a path that the baseline step must hold for the entry to apply there, so an entry for a status field applies only
// to the steps that return a brief.
// An intended difference has one of three kinds. A `value` entry names a host, a step and a path and states the value each build holds
// there, as `baseline` and `candidate` or as lists of alternatives in `baselineAnyOf` and `candidateAnyOf`. In place of an exact
// baseline it may give `baselineIncludesAnyOf`, patterns of which the baseline object must hold every field; the baseline is 3.3.58's
// known behavior, and a pattern lets it vary only in the fields that the pattern leaves out. The candidate is always matched
// exactly, so an entry cannot hide a field that the candidate adds or changes. It removes that path from both sides only when both
// values match, so it cannot hide another change at the same path. The string "<absent>" stands for a path that does not exist.
// A value entry also states what the candidate may hold there and nothing else: at every step where the baseline matches an approved
// entry, the comparison reports the candidate's value at the entry's path as "disallowed by an approved entry" unless it is one of the
// entry's candidate values. It judges that value as the candidate holds it after every entry has applied, without numbering, so neither
// another entry nor a field that names the candidate's own run can make a kept or changed value pass, and a candidate that keeps the
// baseline's value is reported although the two sides are equal there. An entry that lists the baseline's value among its candidate
// values permits the change without requiring it.
// A string "<record-at:STEP:PATH>" inside a value entry's candidate stands for the identity that the candidate holds at that step and
// path, so an entry can say which record a field names although identities differ from run to run.
// A `dropped-condition` entry names a condition code that the candidate no longer raises: it removes the baseline's conditions with
// that code before the comparison and leaves the candidate's conditions as they are, so a candidate that still raises the condition,
// or drops another one, still differs.
// An `added-way` entry states a way forward that the candidate offers in addition. In every condition whose baseline ways resume a
// reviewer, the candidate must offer exactly that way directly after the last of them, and the entry removes only that way. A condition
// that lacks it is reported as "disallowed by an approved entry", and an added way anywhere else still differs.

const { isDeepStrictEqual } = require('node:util');

const ABSENT = '<absent>';

function withoutMessages(value) {
  if (Array.isArray(value)) return value.map(withoutMessages);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'message').map(([key, item]) => [key, withoutMessages(item)]));

  return value;
}

// Replaces each identity that harness/normalize.cjs tagged with a placeholder numbered by its first appearance in a side's steps, so two
// builds compare equal only when the same fields name the same records. A status whose continuation names another run than the status
// itself then differs. The walk visits object keys in sorted order, so the order in which a build prints its fields cannot change the
// numbers, and it runs after the approved entries have removed their fields, so an approved field that carries an identity of its own
// shifts no other number.
function numbering() {
  const numbers = new Map();
  const counts = new Map();
  const renumber = text => text.replace(/<(id|short-id):([0-9a-f_]+)>/g, (_tag, kind, value) => {
    const key = `${kind}:${value}`;
    if (!numbers.has(key)) {
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
      numbers.set(key, `<${kind}-${counts.get(kind)}>`);
    }

    return numbers.get(key);
  });

  return function walk(value) {
    if (typeof value === 'string') return renumber(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [renumber(key), walk(value[key])]));

    return value;
  };
}

// Steps keyed by label and occurrence, so a step that one build skips shows as a missing step rather than shifting every later one.
function keyed(transcript) {
  const seen = new Map();
  const steps = new Map();
  for (const entry of transcript.steps) {
    const count = (seen.get(entry.step) ?? 0) + 1;
    seen.set(entry.step, count);
    const { step: _label, ...rest } = entry;
    steps.set(count === 1 ? entry.step : `${entry.step} #${count}`, withoutMessages(rest));
  }
  if (transcript.setupFailure) steps.set('setup failure', { step: transcript.setupFailure.step, code: transcript.setupFailure.code });

  return steps;
}

const segments = path => (path === '' ? [] : path.split('.'));

function at(value, path) {
  const found = segments(path).reduce((current, key) => (current === undefined || current === null || !Object.hasOwn(current, key) ? undefined : current[key]), value);

  return found === undefined ? ABSENT : found;
}

function without(value, path) {
  const keys = segments(path);
  if (keys.length === 0) return undefined;
  const copy = structuredClone(value);
  const parent = keys.slice(0, -1).reduce((current, key) => current?.[key], copy);
  if (parent && typeof parent === 'object') delete parent[keys.at(-1)];

  return copy;
}

const matches = (actual, exact, alternatives) => (alternatives ?? [exact]).some(expected => isDeepStrictEqual(actual, expected));

// Whether an object holds every key of a pattern with the pattern's value, so an entry can state the fields that matter of a value
// whose other fields, such as an evidence text, vary from step to step.
const includes = (actual, pattern) => Boolean(actual) && typeof actual === 'object' && Object.entries(pattern).every(([key, value]) => isDeepStrictEqual(actual[key], value));

function baselineMatches(entry, actual) {
  if (entry.baselineIncludesAnyOf) return entry.baselineIncludesAnyOf.some(pattern => includes(actual, pattern));

  return matches(actual, entry.baseline, entry.baselineAnyOf);
}

const RECORD_AT = /^<record-at:([^:]+):([^>]+)>$/;

// Replaces each "<record-at:STEP:PATH>" with the value that the candidate holds there.
function resolved(expected, steps) {
  if (typeof expected === 'string') {
    const reference = RECORD_AT.exec(expected);

    return reference ? at(steps.get(reference[1]), reference[2]) : expected;
  }
  if (Array.isArray(expected)) return expected.map(item => resolved(item, steps));
  if (expected && typeof expected === 'object') return Object.fromEntries(Object.entries(expected).map(([key, item]) => [key, resolved(item, steps)]));

  return expected;
}

// The candidate is matched exactly, against `candidate` or one of `candidateAnyOf`.
function candidateMatches(entry, actual, steps) {
  return matches(actual, resolved(entry.candidate, steps), resolved(entry.candidateAnyOf, steps));
}

const resumes = way => way.operation === 'dispatch' && way.fields?.review?.resume !== undefined;

// Removes the entry's way from each candidate condition that must offer it, and lists the conditions that do not.
function withoutAddedWay(entry, left, right) {
  const missing = [];
  if (!Array.isArray(left?.fields?.conditions) || !Array.isArray(right?.fields?.conditions)) return { left, right, missing };
  const kept = structuredClone(right);
  left.fields.conditions.forEach((condition, index) => {
    const position = condition.ways.findLastIndex(resumes) + 1;
    if (position === 0) return;
    const ways = kept.fields.conditions[index]?.ways;
    if (isDeepStrictEqual(ways?.[position], entry.way)) ways.splice(position, 1);
    else missing.push({ path: `fields.conditions.${index}.ways.${position}`, baseline: condition.ways[position] ?? ABSENT, candidate: ways?.[position] ?? ABSENT });
  });

  return { left, right: kept, missing };
}

function scoped(entry, host, step, left) {
  const named = Array.isArray(entry.steps) ? entry.steps.includes(step) : [step, '*'].includes(entry.step);
  const applicable = entry.whereBaselineHas === undefined || (left !== undefined && at(left, entry.whereBaselineHas) !== ABSENT);

  return entry.approved === true && [host, '*'].includes(entry.host) && named && applicable;
}

// Applies one entry to a step's two sides. The result's `governs` is set when a value entry's baseline matches but the candidate's
// value is not one the entry allows, so that the caller judges the candidate's value once every entry has applied.
function apply(entry, left, right, candidate) {
  if (entry.kind === 'added-way') return withoutAddedWay(entry, left, right);
  if (entry.kind === 'dropped-condition') {
    if (!Array.isArray(left?.fields?.conditions)) return { left, right };
    const kept = structuredClone(left);
    kept.fields.conditions = kept.fields.conditions.filter(condition => condition.code !== entry.code);

    return { left: kept, right };
  }
  const before = at(left, entry.path);
  const after = at(right, entry.path);
  if (!baselineMatches(entry, before)) return { left, right };
  if (!candidateMatches(entry, after, candidate)) return { left, right, governs: left !== undefined && right !== undefined };

  return { left: without(left, entry.path), right: without(right, entry.path) };
}

// Every leaf of a value by its path, and the kind of every container, so that an array that became an object keyed by its indices, or
// the reverse, differs at the container's path although its leaves are the same.
function leaves(value, prefix, out) {
  if (value && typeof value === 'object') {
    out.set(`${prefix}<container>`, Array.isArray(value) ? 'array' : 'object');
    for (const [key, item] of Object.entries(value)) leaves(item, prefix === '' ? key : `${prefix}.${key}`, out);
  } else out.set(prefix, value);

  return out;
}

function differences(host, baselineTranscript, candidateTranscript, intended) {
  const baseline = keyed(baselineTranscript);
  const candidate = keyed(candidateTranscript);
  const number = (steps, order) => {
    const walk = numbering();

    return new Map([...order.keys()].filter(step => steps.has(step)).map(step => [step, walk(steps.get(step))]));
  };
  // The approved entries apply first; each side's identities are then numbered over its own steps in its own order.
  const adjusted = { left: new Map(), right: new Map() };
  const disallowed = [];
  for (const step of new Set([...baseline.keys(), ...candidate.keys()])) {
    let left = baseline.get(step);
    let right = candidate.get(step);
    const governing = [];
    for (const entry of intended) {
      if (!scoped(entry, host, step, left)) continue;
      const applied = apply(entry, left, right, candidate);
      for (const place of applied.missing ?? []) disallowed.push({ host, step, ...place, entry: entry.id, reason: 'disallowed by an approved entry' });
      if (applied.governs) governing.push({ entry, baseline: at(left, entry.path) });
      ({ left, right } = applied);
    }
    // Each entry whose baseline matched judges the candidate's value at its path as it stands after every entry has applied.
    for (const { entry, baseline: value } of governing) {
      const held = at(right, entry.path);
      if (!candidateMatches(entry, held, candidate)) disallowed.push({ host, step, path: entry.path, baseline: value, candidate: held, entry: entry.id, reason: 'disallowed by an approved entry' });
    }
    adjusted.left.set(step, left);
    adjusted.right.set(step, right);
  }
  const numberedLeft = number(adjusted.left, baseline);
  const numberedRight = number(adjusted.right, candidate);
  const found = [...disallowed];
  for (const step of new Set([...baseline.keys(), ...candidate.keys()])) {
    const left = numberedLeft.get(step);
    const right = numberedRight.get(step);
    if (isDeepStrictEqual(left, right)) continue;
    const a = leaves(left, '', new Map());
    const b = leaves(right, '', new Map());
    const before = found.length;
    for (const path of new Set([...a.keys(), ...b.keys()])) {
      if (!isDeepStrictEqual(a.get(path), b.get(path))) found.push({ host, step, path, baseline: a.get(path) ?? ABSENT, candidate: b.get(path) ?? ABSENT });
    }
    // Two steps that differ always report a difference, even one that no path above can name.
    if (found.length === before) found.push({ host, step, path: '', baseline: left ?? ABSENT, candidate: right ?? ABSENT });
  }

  return found;
}

module.exports = { ABSENT, differences };
