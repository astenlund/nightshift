'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { requireCondition, text } = require('./errors');
const { compareOnce } = require('./evidence');
const { assessedChanges, identity, missingSpecInputs, validRelevanceTaskIds } = require('./applicability');
const { governingArtifacts } = require('./documentation-paths');
const inputs = require('./review-inputs');

function relevanceBinding(relevance) {
  if (!relevance) return null;
  const binding = { ...relevance };
  delete binding.original;
  return binding;
}

function validateRelevanceBinding(value) {
  requireCondition(value && typeof value.requestId === 'string' && value.requestId.trim() && validRelevanceTaskIds(value.taskIds), 'invalid-relevance', 'Relevance names an original assessment and unique covered tasks');
}

function validateRelevanceRequest(options) {
  if (options.relevance === undefined || options.relevance === null) return;
  requireCondition(options.kind !== 'skeptic' && !options.dialogue && (options.resume !== undefined || options.replaces !== undefined || options.continuation), 'invalid-relevance', 'Relevance resumes or replaces a lead reviewer without a finding dialogue');
  validateRelevanceBinding(options.relevance);
}

// Cached source belongs to its immutable manifest, not the original worker's continuing presence.
function retainedSource(root, original) {
  if (original.retainedInputs?.kind !== 'cache-v1') return { available: false, reason: original.retainedInputsReason ?? 'Original inputs are not retained' };

  return inputs.load(root, original.retainedInputs, original.contextSnapshot);
}

// Whether an assessment's original inputs appear retained, so a relevance decision on it could preserve its applicability. Status
// asks this, so it never writes, decodes or hashes retained source: a cached entry is probed read-only. Each
// answer is computed once per evaluation; resolveRelevance verifies the bytes before a dispatch relies on them.
function originalInputsRetained(root, original) {
  const key = JSON.stringify(['retained-inputs', root, original.requestId ?? null, original.retainedInputs ?? null, original.contextSnapshot?.digest ?? null]);

  return compareOnce(key, () => original.retainedInputs?.kind === 'cache-v1' && inputs.cached(root, original.retainedInputs, original.contextSnapshot));
}

// All fields besides the original identity and selected tasks are controller-owned and rederived before dispatch.
function resolveRelevance(root, state, owner, requested) {
  validateRelevanceBinding(requested);
  const original = owner.reviews.find(review => review.requestId === requested.requestId && !review.relevance);
  requireCondition(original, 'unknown-assessment', 'Relevance names an imported assessment on this target');
  requireCondition(requested.taskIds.every(id => original.coveredTaskIds?.includes(id) && state.tasks.some(task => task.id === id)), 'foreign-assessment', 'Relevance names tasks covered by the original assessment');
  const kind = owner.kind === 'closing' ? 'docs' : original.kind ?? (owner.kind === 'spec' ? 'spec' : 'code');
  const tasks = state.tasks.filter(task => requested.taskIds.includes(task.id));
  const changes = assessedChanges(root, original, kind, state, governingArtifacts(tasks, [original])).changedPaths;
  requireCondition(changes !== null, 'uncomparable-assessment', 'Reconcile the original assessment evidence before relevance');
  if ((original.kind ?? owner.kind) === 'spec') {
    const missing = missingSpecInputs(root, original);
    requireCondition(!missing.length, 'missing-spec', 'Restore the missing declared spec inputs, or reconcile the governing agreement and obtain a fresh assessment with revised deciding scope: ' + missing.join(', '));
  }
  const available = retainedSource(root, original);
  return { requestId: original.requestId, originalHash: identity(original), taskIds: [...requested.taskIds], original: structuredClone(original), changes, originalInputsAvailable: available.available, originalInputsReason: available.available ? null : available.reason };
}

function prepareOriginal(root, relevance, workspace) {
  const context = path.join(workspace, 'context');
  fs.writeFileSync(path.join(context, 'original-assessment.json'), JSON.stringify(relevance.original));
  if (!relevance.originalInputsAvailable) return;
  const restored = inputs.restore(root, relevance.original.retainedInputs, relevance.original.contextSnapshot, path.join(workspace, 'original'));
  relevance.originalInputsAvailable = restored.available;
  relevance.originalInputsReason = restored.reason;
}

function validateRelevanceReport(report, request) {
  validateRelevanceBinding(request?.relevance);
  const assigned = request.relevance.taskIds;
  requireCondition(Array.isArray(report?.coverage) && report.coverage.length === 0, 'invalid-relevance', 'A relevance decision does not claim new dimension coverage');
  requireCondition(Array.isArray(report.applicability) && report.applicability.length === assigned.length, 'missing-relevance', 'Relevance answers every assigned task');
  const answered = new Set();
  for (const answer of report.applicability) {
    requireCondition(assigned.includes(answer?.id) && !answered.has(answer.id), 'missing-relevance', 'Relevance answers each assigned task exactly once');
    answered.add(answer.id);
    requireCondition(['preserve', 'reassess', 'unresolved'].includes(answer.outcome), 'invalid-relevance', 'Unknown applicability outcome');
    text(answer.evidence, 'applicability.evidence');
    requireCondition(answer.outcome !== 'preserve' || request.relevance.originalInputsAvailable === true && report.status === 'complete', 'missing-assessment-inputs', 'Preserving applicability requires the original inputs and a completed relevance decision');
  }
}

function relevancePrompt(request, { workspace }) {
  return `Decide applicability of the original assessment to each named task on the supplied later inputs and commitments. This is a relevance decision, not a fresh assessment or finding closure. Read context/original-assessment.json and original/ when available under ${workspace}, alongside the current project and context. A replacement independently examines the basis. Missing evidence leaves the answer unresolved. Preserve only with a concrete reason explaining why affected coverage and interactions still apply; otherwise require reassessment or leave unresolved. New concrete findings use the ordinary finding shape. Leave coverage, closures and positions empty. Each applicability entry has id (the task id), outcome (preserve, reassess or unresolved) and evidence. Original assessment: ${request.relevance.requestId}. Named tasks: ${JSON.stringify(request.relevance.taskIds)}. Changed paths: ${JSON.stringify(request.relevance.changes)}. Original source available: ${request.relevance.originalInputsAvailable}. Source availability detail: ${request.relevance.originalInputsReason ?? (request.relevance.originalInputsAvailable ? 'available' : 'not available')}. Current commitments: ${JSON.stringify(request.commitments)}.`;
}

module.exports = { originalInputsRetained, relevanceBinding, prepareOriginal, relevancePrompt, resolveRelevance, validateRelevanceReport, validateRelevanceRequest };
