'use strict';

const fs = require('node:fs');
const { isDeepStrictEqual } = require('node:util');
const { requireCondition } = require('./errors');
const { fileIdentity, fresh, hash, projectFile, snapshotAdmits } = require('./evidence');
const { differences } = require('./applicability');

const SURFACE_VERDICTS = Object.freeze(['confirmed', 'refuted', 'unverified']);

const nonempty = value => typeof value === 'string' && value.trim() !== '';

function surfaceIdentity(surface) {
  return JSON.stringify([surface.path, surface.location.trim()]);
}

// Refuses a malformed entry before any identity is computed, and joins the evidence of entries that share one.
function consolidatedSurfaces(entries) {
  requireCondition(Array.isArray(entries), 'invalid-finding', 'A finding\'s surfaces are a list');
  const surfaces = new Map();
  for (const entry of entries) {
    requireCondition(entry !== null && typeof entry === 'object' && nonempty(entry.path) && typeof entry.location === 'string' && nonempty(entry.evidence), 'invalid-finding', 'A surface needs a nonempty path, a location string and nonempty evidence');
    const identity = surfaceIdentity(entry);
    const known = surfaces.get(identity);
    if (known) known.evidence += `\n${entry.evidence}`;
    else surfaces.set(identity, { path: entry.path, location: entry.location.trim(), evidence: entry.evidence });
  }

  return [...surfaces.values()];
}

function consolidatedBasis(basis) {
  requireCondition(Array.isArray(basis) && basis.every(nonempty), 'invalid-finding', 'A finding\'s basis is a list of nonempty paths');

  return [...new Set(basis)];
}

// A supplied claim has no recorded finding to take these from; an absent list is a claim without them.
function claimSurfaces(claim) {
  return {
    ...(claim.surfaces === undefined ? {} : { surfaces: consolidatedSurfaces(claim.surfaces) }),
    ...(claim.basis === undefined ? {} : { basis: consolidatedBasis(claim.basis) }),
  };
}

// What a saved finding's fields can be trusted to hold. Admission of new claims stays strict; a damaged record counts as naming nothing.
function wellFormedSurface(entry) {
  return entry !== null && typeof entry === 'object' && nonempty(entry.path) && typeof entry.location === 'string' && nonempty(entry.evidence);
}

function savedSurfaces(finding) {
  return Array.isArray(finding?.surfaces) && finding.surfaces.every(wellFormedSurface) ? finding.surfaces : [];
}

function savedBasis(finding) {
  return Array.isArray(finding?.basis) && finding.basis.every(nonempty) ? finding.basis : [];
}

function validateLeadSurfaces(finding) {
  consolidatedSurfaces(finding.surfaces);
  consolidatedBasis(finding.basis);
}

// The finding's verdict follows its surfaces, each judged by whether the alleged problem exists there.
function validateSurfaceAnswers(assigned, finding) {
  const answers = finding.surfaces ?? [];
  requireCondition(Array.isArray(answers) && answers.every(answer => answer !== null && typeof answer === 'object' && typeof answer.path === 'string' && typeof answer.location === 'string'), 'missing-validation', 'Each surface answer names its path and location');
  const expected = new Set(assigned.map(surfaceIdentity));
  const answered = answers.map(surfaceIdentity);
  requireCondition(new Set(answered).size === answered.length && answered.length === expected.size && answered.every(identity => expected.has(identity)), 'missing-validation', 'A skeptic answers every assigned surface exactly once and adds none');
  if (assigned.length === 0) return;
  requireCondition(answers.every(answer => SURFACE_VERDICTS.includes(answer.verdict) && nonempty(answer.evidence)), 'invalid-verdict', 'Each surface answer carries a verdict and its evidence');
  const count = verdict => answers.filter(answer => answer.verdict === verdict).length;
  const follows = count('unverified') > 0 ? 'unverified' : count('confirmed') > 0 ? 'confirmed' : 'refuted';
  requireCondition(finding.verdict === follows, 'invalid-verdict', `The finding verdict follows its surfaces and is ${follows} here`);
}

function namedPaths(finding) {
  return [...finding.surfaces.map(surface => surface.path), ...finding.basis];
}

// Resolved once at import, so a finding carried into a replaced closing record needs no later reader of its raising review.
// A spec review's finding is bound to that review's deciding inputs, whatever it names, since the wider copy is orientation.
function resolveScope(finding, review, specOrigin) {
  if (specOrigin) return review.snapshot.files.map(file => file.path);
  if (finding.surfaces.length === 0) return null;
  const context = new Set((review.contextSnapshot ?? review.snapshot).files.map(file => file.path));
  const named = namedPaths(finding);
  if (!named.every(file => context.has(file))) return null;
  const governing = Object.values(review.commitments ?? {}).map(value => value?.agreement?.spec).filter(nonempty);

  return [...new Set([...named, ...governing])].sort();
}

// What a finding records at import. One from before surfaces existed records nothing, and so has no scope.
function recordedSurfaces(finding, review, specOrigin) {
  if (finding.surfaces === undefined && finding.basis === undefined) return {};
  const surfaces = consolidatedSurfaces(finding.surfaces ?? []);
  const basis = consolidatedBasis(finding.basis ?? []);
  const scope = resolveScope({ surfaces, basis }, review, specOrigin);

  return { surfaces, basis, ...(scope ? { scope } : {}) };
}

// A saved scope is trusted only while it is well formed and agrees with the paths its finding names.
function scopeOf(finding) {
  const scope = finding?.scope;
  if (!Array.isArray(scope) || scope.length === 0 || !scope.every(nonempty)) return null;
  if (!Array.isArray(finding.surfaces) || !Array.isArray(finding.basis) || !finding.surfaces.every(wellFormedSurface) || !finding.basis.every(nonempty)) return null;
  if (finding.reviewKind === 'spec') return scope;
  if (finding.surfaces.length === 0) return null;

  return namedPaths(finding).every(file => scope.includes(file)) ? scope : null;
}

function intactSnapshot(snapshot) {
  return Array.isArray(snapshot?.files) && hash(JSON.stringify(snapshot.files)) === snapshot.digest;
}

function singleFile(file) {
  return { files: [file], digest: hash(JSON.stringify([file])) };
}

function changedFiles(root, files) {
  return files.filter(file => !fresh(root, singleFile(file))).map(file => file.path).sort();
}

// Whether a skeptic or dialogue receipt is still current for the findings an operation concerns, given as their scopes, null for a
// finding without one. Every carried snapshot must be intact first: otherwise the comparison cannot be established, whatever the kind.
function receiptCurrency(root, evidence, scopes = []) {
  const carried = [evidence.snapshot, ...(evidence.contextSnapshot === undefined || evidence.contextSnapshot === null ? [] : [evidence.contextSnapshot])];
  if (!carried.every(intactSnapshot)) return { current: false, established: false, changedPaths: null };
  const context = evidence.contextSnapshot;
  if (context && scopes.length > 0 && scopes.every(Boolean)) {
    const recorded = new Map(context.files.map(file => [file.path, file]));
    const wanted = [...new Set(scopes.flat())];
    if (wanted.every(file => recorded.has(file))) {
      const changed = changedFiles(root, wanted.map(file => recorded.get(file)));

      return { current: changed.length === 0, established: true, changedPaths: changed };
    }
  }
  const whole = fresh(root, evidence.snapshot) && (evidence.kind === 'spec' || !context || isDeepStrictEqual(evidence.snapshot, context) || fresh(root, context));
  if (whole) return { current: true, established: true, changedPaths: [] };
  const changes = [evidence.snapshot, ...(context && evidence.kind !== 'spec' ? [context] : [])].map(snapshot => differences(root, snapshot));

  return { current: false, established: true, changedPaths: changes.some(paths => paths === null) ? null : [...new Set(changes.flat())].sort() };
}

function currencyRefusal(subject, result) {
  if (!result.established) return `${subject} could not be compared: a recorded snapshot failed its integrity check (changed paths: null). Restore the receipt, or obtain new evidence on current inputs`;
  const named = result.changedPaths?.length ? result.changedPaths.join(', ') : 'unknown';

  return `${subject} no longer match their files; changed: ${named}. Restore those files' reviewed content, or obtain new evidence on current inputs`;
}

const RAISING_REQUEST = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The dispatch whose saved assignment holds the inputs a finding was raised on: the raising review, until a later dispatch of its lineage
// answers the finding on changed inputs, which its closure records, and becomes its baseline. The finding itself gains no field, so its
// recorded identity, which closing accounting fingerprints, stays as import left it.
function raisingRequest(finding) {
  const answered = Array.isArray(finding?.closures) ? finding.closures.findLast(closure => closure?.inputsChanged === true) : undefined;
  const requestId = answered?.requestId ?? finding?.raisedBy?.requestId;

  return typeof requestId === 'string' && RAISING_REQUEST.test(requestId) ? requestId : null;
}

// What a finding was raised on, from its baseline dispatch's saved assignment: the recorded files of the paths it names, or for a finding a
// spec review raised its scope, the deciding inputs; and for a finding without a scope, of any kind, the whole inventory that dispatch
// copied, compared with additions and removals. A governing spec is left out of a finding that no spec review raised, since changing it
// changes commitments rather than what the finding concerns. A baseline that was never saved, as for a finding imported without a dispatch
// record, is unavailable; one saved but unreadable, damaged or missing a path the finding names is not established.
function raisedInputs(root, finding) {
  const requestId = raisingRequest(finding);
  if (!requestId) return { available: false, requestId: null };
  const file = projectFile(root, `.nightshift/runs/reviews/${requestId}/request.json`);
  if (!fs.existsSync(file)) return { available: false, requestId };
  let assignment;
  try {
    assignment = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // A saved assignment that cannot be read cannot show what the finding was raised on.
    return { available: true, established: false, requestId };
  }
  const context = assignment?.contextSnapshot ?? assignment?.snapshot;
  const carried = [assignment?.snapshot, context].filter(Boolean);
  if (carried.length === 0 || !carried.every(intactSnapshot)) return { available: true, established: false, requestId };
  const governing = finding.reviewKind === 'spec' ? new Set() : new Set(Object.values(assignment.commitments ?? {}).map(value => value?.agreement?.spec).filter(nonempty));
  const scope = scopeOf(finding);
  if (!scope) return { available: true, established: true, requestId, inventory: context, governing };
  const recorded = new Map([...context.files, ...assignment.snapshot.files].map(entry => [entry.path, entry]));
  const paths = finding.reviewKind === 'spec' ? scope : namedPaths(finding);
  if (!paths.every(entry => recorded.has(entry))) return { available: true, established: false, requestId };

  return { available: true, established: true, requestId, files: [...new Set(paths)].map(entry => recorded.get(entry)) };
}

// Whether a finding's own inputs changed since it was raised. Without a saved baseline nothing can be compared, so the finding keeps the
// checks it had before baselines were compared; a baseline that cannot be read or compared counts as changed, with its paths unknown.
function raisedDrift(root, finding) {
  const inputs = raisedInputs(root, finding);
  const result = changedPaths => ({ changed: changedPaths === null || changedPaths.length > 0, established: changedPaths !== null, changedPaths, requestId: inputs.requestId });
  if (!inputs.available) return { changed: false, established: false, changedPaths: [], requestId: inputs.requestId };
  if (!inputs.established) return result(null);
  if (inputs.inventory) {
    const changed = differences(root, inputs.inventory);
    return result(changed === null ? null : changed.filter(entry => !inputs.governing.has(entry)));
  }
  if (inputs.files.length === 0 || fresh(root, { files: inputs.files, digest: hash(JSON.stringify(inputs.files)) })) return result([]);

  return result(changedFiles(root, inputs.files));
}

// A finding's baseline dispatch's saved assignment, or null when it cannot be read.
function baselineAssignment(root, finding) {
  const requestId = raisingRequest(finding);
  if (!requestId) return null;
  try {
    return JSON.parse(fs.readFileSync(projectFile(root, `.nightshift/runs/reviews/${requestId}/request.json`), 'utf8'));
  } catch {
    // Without a readable baseline there is nothing to carry or route by; the comparison itself reports the baseline as unreadable.
    return null;
  }
}

// The files that a finding's baseline dispatch selected explicitly, beyond the project's ordinary inventory.
function baselineIncludedPaths(root, finding) {
  const included = baselineAssignment(root, finding)?.contextSnapshot?.includedPaths;

  return Array.isArray(included) ? included.filter(nonempty) : [];
}

// What a dispatch that judges a finding copies so that its copy holds the finding's baseline, which follows the comparison: the paths of its
// scope for a scoped finding, and for a finding without a scope, whose baseline is the whole copy, the files that copy selected explicitly,
// an ignored or removed file among them.
function baselineSelection(root, finding) {
  return scopeOf(finding) ?? baselineIncludedPaths(root, finding);
}

// The paths that a copy judging a finding may not exclude, since its baseline copy held them: the scope of a scoped finding, and for one
// without a scope every path its baseline copy recorded.
function baselineHeld(root, finding) {
  return scopeOf(finding) ?? (baselineAssignment(root, finding)?.contextSnapshot?.files ?? []).map(entry => entry?.path).filter(nonempty);
}

// What a dispatch that examines the repair of a finding copies, and what it may not exclude. The scope of a spec finding is every deciding
// input of its review, and the controller chooses the inputs of the next one, so there only the deciding inputs in which the finding
// locates the problem count. One that the repair removed is left out, because a spec assessment has to read every input that it names.
// A finding without a scope does not show which file was repaired, so once an assessment has seen its repair, a later one may leave out
// what the finding's own review did not select explicitly. A path that the repair turned into a directory names no file any more, and the
// files in that directory are part of the ordinary copy.
function repairInputs(root, finding, seen) {
  const files = paths => withoutDirectories(root, paths);
  if (finding.reviewKind !== 'spec') {
    const selection = files(baselineSelection(root, finding));
    return { selection, held: seen ? selection : files(baselineHeld(root, finding)) };
  }
  const located = new Set((finding.surfaces ?? []).map(surface => surface.path));
  const paths = files(scopeOf(finding) ?? []).filter(file => located.has(file) && fs.existsSync(projectFile(root, file)));

  return { selection: paths, held: paths };
}

// The paths that do not name a directory now. One that cannot be inspected stays, so that the dispatch that uses it can refuse it by name.
function withoutDirectories(root, paths) {
  return paths.filter(file => {
    try {
      return !fileIdentity(root, file).directory;
    } catch {
      return true;
    }
  });
}

// The content that a finding's baseline copy recorded, as a map from path to hash; empty without a readable baseline.
function recordedContent(root, finding) {
  const assignment = baselineAssignment(root, finding);

  return new Map([...(assignment?.contextSnapshot?.files ?? []), ...(assignment?.snapshot?.files ?? [])].map(entry => [entry.path, entry.sha256]));
}

// Whether a continued review's copy covers a finding's current baseline, so that it can stand as the finding's baseline in its place: for a
// scoped finding it recorded every path the finding names, and for one without a scope it carried every file the baseline selected
// explicitly and excluded nothing the baseline did not. Judged before the continued review's closure is recorded, so the baseline is still
// the earlier one.
function recordsNamedPaths(root, review, finding) {
  const context = review.contextSnapshot ?? review.snapshot ?? { files: [] };
  const scope = scopeOf(finding);
  if (scope) {
    const recorded = new Set([...context.files, ...(review.snapshot?.files ?? [])].map(entry => entry.path));
    return (finding.reviewKind === 'spec' ? scope : namedPaths(finding)).every(entry => recorded.has(entry));
  }
  const carried = new Set(context.includedPaths ?? []);
  const baselineExcluded = new Set(baselineAssignment(root, finding)?.contextSnapshot?.excludedPaths ?? []);

  return baselineIncludedPaths(root, finding).every(entry => carried.has(entry)) && (context.excludedPaths ?? []).every(entry => baselineExcluded.has(entry));
}

// Whether a finding a spec review raised lost one of its deciding inputs, its scope or, without one, its baseline's deciding snapshot: a
// missing file, or one that can no longer be read as a regular project file, such as a hard link. A spec review cannot run without it, so
// only restoring it can recover the finding. Judging never throws.
function lostDecidingInput(root, finding) {
  if (finding?.reviewKind !== 'spec') return false;
  const deciding = scopeOf(finding) ?? (baselineAssignment(root, finding)?.snapshot?.files ?? []).map(entry => entry?.path).filter(nonempty);
  const lost = entry => {
    try {
      return !fs.existsSync(projectFile(root, entry)) || !snapshotAdmits(root, entry);
    } catch {
      // A path the project refuses to read as a regular file, such as a hard link, cannot be a deciding input until it is restored.
      return true;
    }
  };

  return deciding.some(lost);
}

// The change to a finding's own inputs since it was raised, while it awaits validation and disposition, or null. A disposition authorizes
// edits, so a disposed finding, its repair and closure included, is judged by the rules for disposed findings instead.
function changedSinceRaised(root, finding) {
  if (!finding || finding.disposition || finding.pendingClosure) return null;
  const drift = raisedDrift(root, finding);

  return drift.changed ? drift : null;
}

// Refuses a skeptic assignment or validation of findings whose own inputs changed after they were raised: a skeptic would judge other
// content than its reviewer did, so a verdict would no longer test the claim as raised.
function requireRaisedInputs(root, findings) {
  const drifted = findings.map(finding => ({ finding, drift: changedSinceRaised(root, finding) })).filter(entry => entry.drift).map(entry => ({ ...entry, lost: lostDecidingInput(root, entry.finding) }));
  const restore = 'restore the content its review saw, from context/diff.patch and context/manifest.json in that review\'s folder under .nightshift/runs/reviews';
  requireCondition(drifted.length === 0, 'raised-inputs-changed', drifted.map(({ finding, drift, lost }) => {
    const named = drift.established ? `changed since it was raised: ${drift.changedPaths.join(', ')}` : `its saved baseline in .nightshift/runs/reviews/${drift.requestId} could not be read, so whether its inputs changed is unknown`;
    const route = lost ? `a spec review cannot run without the deciding input it lost, so only restoring it can recover it: ${restore}` : `${restore}, or resume or replace the reviewer that raised it, which then answers it on current inputs and makes them its new baseline`;
    return `Finding ${finding.id}: ${named}; ${route}`;
  }).join('. '));
}

// The paths that the findings of a target still lacking a disposition are bound to, which an edit would stale before those findings are
// validated and disposed, and the findings without a resolved scope, for which any edit would; such a finding's named paths are still
// listed, since they are the files it concerns.
function heldPaths(targets) {
  const paths = new Set();
  const unscoped = [];
  for (const target of targets) {
    for (const finding of target.findings ?? []) {
      if (finding.disposition) continue;
      const scope = scopeOf(finding);
      if (scope) scope.forEach(entry => paths.add(entry));
      else {
        unscoped.push(finding.id);
        savedSurfaces(finding).forEach(surface => paths.add(surface.path));
        savedBasis(finding).forEach(entry => paths.add(entry));
      }
    }
  }

  return { paths: [...paths].sort(), unscopedFindings: unscoped };
}

// The surface verdicts status names for a finding, or nothing before any were recorded.
function surfaceVerdicts(finding) {
  const answers = finding.validation?.surfaces;

  return Array.isArray(answers) && answers.length > 0 ? answers.map(surface => ({ path: surface?.path, location: surface?.location, verdict: surface?.verdict })) : null;
}

module.exports = { baselineHeld, baselineSelection, recordedContent, withoutDirectories, changedSinceRaised, claimSurfaces, lostDecidingInput, consolidatedSurfaces, currencyRefusal, heldPaths, intactSnapshot, raisedDrift, receiptCurrency, recordsNamedPaths, recordedSurfaces, repairInputs, changedFiles, requireRaisedInputs, savedBasis, savedSurfaces, scopeOf, singleFile, surfaceVerdicts, validateLeadSurfaces, validateSurfaceAnswers };
