'use strict';

const { createHash } = require('node:crypto');
const { requireCondition } = require('./errors');

const HASH = /^[a-f0-9]{64}$/;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

function fingerprint(value) {
  return createHash('sha256').update((JSON.stringify(canonical(value)) ?? 'undefined')).digest('hex');
}

function snapshotIdentity(snapshot) {
  requireCondition(snapshot && Array.isArray(snapshot.files) && HASH.test(snapshot.digest), 'progress-evidence-unavailable', 'Progress snapshot is missing or malformed');
  requireCondition(createHash('sha256').update(JSON.stringify(snapshot.files)).digest('hex') === snapshot.digest, 'progress-evidence-unavailable', 'Progress snapshot digest does not match its files');
  const files = snapshot.files.map(file => {
    requireCondition(typeof file.path === 'string' && (file.sha256 === null || HASH.test(file.sha256)), 'progress-evidence-unavailable', 'Progress snapshot file identity is malformed');
    return { path: file.path, sha256: file.sha256 };
  }).sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  return { files, inventory: snapshot.inventory === true, backlogOnly: snapshot.backlogOnly === true, includedPaths: [...new Set(snapshot.includedPaths ?? [])].sort(), excludedPaths: [...new Set(snapshot.excludedPaths ?? [])].sort() };
}

function requirementContext(task, resolve = value => value) {
  return { id: task.id, kind: task.kind ?? 'code', requires: [...new Set(task.requires ?? [])].sort(), outcome: task.agreement?.outcome, decisions: [...new Set(task.agreement?.decisions ?? [])], spec: task.agreement?.spec ?? null, specTask: task.specReviewTaskId || (task.agreement?.specReviewTaskId ?? null), specContent: task.specAcceptance?.snapshot ? snapshotIdentity(resolve(task.specAcceptance.snapshot)) : task.agreement?.specSnapshot ? snapshotIdentity(resolve(task.agreement.specSnapshot)) : null };
}

function findingSubject(finding) {
  return { severity: finding.severity, required: finding.required === true, consequence: finding.consequence, obligation: finding.obligation?.classification ?? null };
}

function usableReview(review, task) {
  const dimensions = { code: ['requirements-ux', 'correctness-integration', 'security-data-safety', 'design-maintainability', 'performance-resources', 'tests-evidence'], spec: ['intent-scope-acceptance', 'soundness-integration', 'failure-safety-recovery', 'clarity-consistency-proportionality'], docs: ['claim-accuracy', 'sweep-completeness', 'backlog-conventions', 'sibling-consistency', 'proportionality'] };
  const kind = review.kind ?? task.kind;
  return !review.relevance && review.status === 'complete' && review.strength === 'strong' && review.independent === true && review.attributionVerified === true && review.broad === true && typeof review.coverageEvidence === 'string' && review.coverageEvidence.trim() && dimensions[kind]?.every(dimension => review.dimensions?.includes(dimension)) && (task.kind === 'closing' || (review.revision ?? -1) >= (task.requirementsRevision ?? 0) && require('node:util').isDeepStrictEqual(review.commitments?.[task.id], { agreement: task.agreement, revision: task.requirementsRevision ?? 0 }));
}

function controlDelta(before, after) {
  const delta = [];
  if (before.status === 'stopped' && after.status === 'running') delta.push({ kind: 'resumed', controller: after.controller });
  if (before.status !== 'complete' && after.status === 'complete') delta.push({ kind: 'completed' });
  if (fingerprint(before.controller) !== fingerprint(after.controller)) delta.push({ kind: 'owner-transferred', controller: after.controller });
  return delta;
}

module.exports = { HASH, canonical, fingerprint, snapshotIdentity, requirementContext, findingSubject, usableReview, controlDelta };
