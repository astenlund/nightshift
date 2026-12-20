'use strict';

const { createHash } = require('node:crypto');
const { RunError, requireCondition } = require('./errors');

// The largest single body a verification pass reads; a pass has no total, since it keeps no body after checking it.
const MAX_VERIFIED_BODY_BYTES = 64 * 1024 * 1024;

function hydrateArtifact(db, value, seen = new Set(), budget = null) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.hasOwn(value, '$artifact')) {
    const id = value.$artifact;
    if (budget?.referenced && typeof id === 'string') budget.referenced.add(id);
    requireCondition(Object.keys(value).length === 1 && /^[a-f0-9]{64}$/.test(id) && !seen.has(id), 'invalid-evidence', 'Immutable evidence envelope is malformed or recursive');
    if (budget?.artifactsAvailable === false) requireCondition(false, 'missing-evidence', 'Referenced immutable evidence is missing');
    const cached = budget?.cache?.get(id);
    if (cached) {
      budget.expandedBytes = (budget.expandedBytes ?? 0) + cached.bytes;
      requireCondition(budget.expandedBytes <= budget.maximum, 'migration-evidence-bound', 'Expanded referenced evidence exceeds the migration read bound');

      return hydrateArtifact(db, cached.value, new Set([...seen, id]), budget);
    }
    if (budget) requireCondition(!budget.visited.has(id), 'migration-evidence-bound', 'A previous referenced evidence read failed');
    const remaining = budget ? budget.maximum - budget.bytes : null;
    if (remaining !== null) {
      const size = db.prepare('SELECT length(CAST(body AS BLOB)) AS bytes FROM artifacts WHERE id=?').get(id)?.bytes;
      requireCondition(size !== undefined, 'missing-evidence', 'Referenced immutable evidence is missing');
      requireCondition(size <= remaining, 'migration-evidence-bound', 'Referenced evidence exceeds the migration read bound');
    }
    const row = remaining === null ? db.prepare('SELECT body FROM artifacts WHERE id=?').get(id) : db.prepare('SELECT body FROM artifacts WHERE id=? AND length(CAST(body AS BLOB))<=?').get(id, remaining);
    requireCondition(row, remaining === null ? 'missing-evidence' : 'migration-evidence-bound', remaining === null ? 'Referenced immutable evidence is missing' : 'Referenced evidence changed during the bounded read');
    requireCondition(createHash('sha256').update(row.body).digest('hex') === id, 'changed-evidence', 'Immutable evidence no longer matches its content identity');
    if (budget) {
      const size = Buffer.byteLength(row.body);
      budget.bytes += size;
      budget.visited.add(id);
      requireCondition(budget.bytes <= budget.maximum, 'migration-evidence-bound', 'Referenced evidence exceeds the migration read bound');
      budget.expandedBytes = (budget.expandedBytes ?? 0) + size;
      requireCondition(budget.expandedBytes <= budget.maximum, 'migration-evidence-bound', 'Expanded referenced evidence exceeds the migration read bound');
    }
    const parsed = JSON.parse(row.body);
    if (budget) {
      budget.cache ??= new Map();
      budget.cache.set(id, { bytes: Buffer.byteLength(row.body), value: parsed });
    }

    return hydrateArtifact(db, parsed, new Set([...seen, id]), budget);
  }
  if (Array.isArray(value)) return value.map(item => hydrateArtifact(db, item, seen, budget));

  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, hydrateArtifact(db, item, seen, budget)]));
}

function verificationPass(artifactsAvailable, maximum = MAX_VERIFIED_BODY_BYTES) {
  return { verified: new Set(), artifactsAvailable, maximum };
}

// Checks every artifact a value references, transitively, as hydration would, without building the hydrated value: a pass reads,
// identity-checks and parses each distinct body once and drops it after checking its own references, so a repeat reference costs
// nothing and the pass holds only the bodies on the reference chain it is checking.
function verifyArtifacts(db, value, pass, path = new Set()) {
  if (value === null || typeof value !== 'object') return;
  if (!Object.hasOwn(value, '$artifact')) {
    for (const item of Array.isArray(value) ? value : Object.values(value)) verifyArtifacts(db, item, pass, path);

    return;
  }
  const id = value.$artifact;
  requireCondition(Object.keys(value).length === 1 && /^[a-f0-9]{64}$/.test(id) && !path.has(id), 'invalid-evidence', 'Immutable evidence envelope is malformed or recursive');
  if (pass.verified.has(id)) return;
  requireCondition(pass.artifactsAvailable !== false, 'missing-evidence', 'Referenced immutable evidence is missing');
  const size = db.prepare('SELECT length(CAST(body AS BLOB)) AS bytes FROM artifacts WHERE id=?').get(id)?.bytes;
  requireCondition(size !== undefined, 'missing-evidence', 'Referenced immutable evidence is missing');
  requireCondition(size <= pass.maximum, 'migration-evidence-bound', 'Referenced evidence exceeds the per-body read bound');
  const row = db.prepare('SELECT body FROM artifacts WHERE id=? AND length(CAST(body AS BLOB))<=?').get(id, pass.maximum);
  requireCondition(row, 'migration-evidence-bound', 'Referenced evidence changed during the bounded read');
  requireCondition(createHash('sha256').update(row.body).digest('hex') === id, 'changed-evidence', 'Immutable evidence no longer matches its content identity');
  verifyArtifacts(db, JSON.parse(row.body), pass, new Set([...path, id]));
  pass.verified.add(id);
}

// The byte allowance of one record's evidence reads in a judgment, and a budget that tracks it. The budget keeps each body it read by
// its identity, so a body is read and charged once however often the judgment resolves it, and the charge equals what was read.
const MAX_JUDGED_EVIDENCE_BYTES = 8 * 1024 * 1024;

function evidenceBudget(limit = MAX_JUDGED_EVIDENCE_BYTES) {
  return { bytes: 0, artifacts: new Map(), artifactLimit: limit };
}

// Reads one stored body by its identity, checking that it still matches it and charging its size to `budget` before reading it, so a
// body past the allowance is never read. A body the budget already read gives the value or the failure of that read again, without
// reading it again; callers only read the value. The refusals name the evidence by its identity, which a closed record lists as lost.
function artifactBody(db, id, budget) {
  requireCondition(/^[a-f0-9]{64}$/.test(id ?? ''), 'invalid-evidence', 'An evidence identity is malformed');
  const earlier = budget?.artifacts.get(id);
  if (earlier?.failure) throw earlier.failure;
  if (earlier) return earlier.value;
  const size = db.prepare('SELECT length(CAST(body AS BLOB)) AS bytes FROM artifacts WHERE id=?').get(id)?.bytes;
  requireCondition(size !== undefined, 'missing-evidence', `Referenced evidence ${id} is missing`);
  if (budget) {
    if (budget.bytes + size > budget.artifactLimit) throw Object.assign(new RunError('evidence-bound', `Referenced evidence ${id} exceeds the judgment's read allowance`), { limitExceeded: true, evidenceId: id });
    budget.bytes += size;
  }
  try {
    const row = db.prepare('SELECT body FROM artifacts WHERE id=?').get(id);
    requireCondition(row && createHash('sha256').update(row.body).digest('hex') === id, 'changed-evidence', `Referenced evidence ${id} no longer matches its content identity`);
    const value = JSON.parse(row.body);
    budget?.artifacts.set(id, { value });

    return value;
  } catch (failure) {
    budget?.artifacts.set(id, { failure });
    throw failure;
  }
}

// Turns a stored evidence reference into its value, following nested references, within `budget`.
function resolveArtifact(db, value, budget, seen = new Set()) {
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, '$artifact')) return value;
  requireCondition(Object.keys(value).length === 1 && !seen.has(value.$artifact), 'invalid-evidence', 'An evidence envelope is malformed or recursive');
  seen.add(value.$artifact);

  return resolveArtifact(db, artifactBody(db, value.$artifact, budget), budget, seen);
}

module.exports = { MAX_JUDGED_EVIDENCE_BYTES, MAX_VERIFIED_BODY_BYTES, artifactBody, evidenceBudget, hydrateArtifact, resolveArtifact, verificationPass, verifyArtifacts };
