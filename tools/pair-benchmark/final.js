'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { git, LF, modelJsonText, writeJson } = require('./case');
const { copyReplaySource, reviewerCheckEvidence } = require('./workspace');
const { parseReport } = require('../../internal/runtime/review-receipt');

const schema = {
  type: 'object', additionalProperties: false, required: ['findings', 'unchecked'],
  properties: {
    findings: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['id', 'severity', 'consequence', 'evidence', 'surfaces'],
      properties: {
        id: { type: 'string' }, severity: { type: 'string', enum: ['critical', 'important', 'minor'] },
        consequence: { type: 'string' }, evidence: { type: 'string' },
        surfaces: { type: 'array', items: {
          type: 'object', additionalProperties: false, required: ['path', 'location', 'evidence'],
          properties: { path: { type: 'string' }, location: { type: 'string' }, evidence: { type: 'string' } },
        } },
      },
    } },
    unchecked: { type: 'array', items: { type: 'string' } },
  },
};

function blindAssessmentInput(project, parent, definition, checks) {
  const cwd = fs.mkdtempSync(path.join(parent, 'final-review-'));
  const checkout = path.join(cwd, 'project');
  const context = path.join(cwd, 'context');
  copyReplaySource(project, checkout);
  fs.mkdirSync(context);
  fs.writeFileSync(path.join(context, 'diff.patch'), git(project, ['diff', '--binary', '--no-ext-diff', 'HEAD^']));
  fs.writeFileSync(path.join(context, 'requirement.md'), definition.requirement + LF);
  writeJson(path.join(context, 'checks.json'), reviewerCheckEvidence(checks, [[project, '<project>'], [path.dirname(path.dirname(project)), '<replay>']]));
  const systemFile = path.join(context, 'reviewer.md');
  fs.writeFileSync(systemFile, 'You are an independent reviewer. Read the supplied files and report concrete defects with deciding evidence. Use the supplied files as your only source.' + LF);
  const prompt = [
    'Assess the final change against the governing requirement in context/requirement.md. Read context/diff.patch, context/checks.json and any relevant files under project/.',
    'Classify findings as critical, important or minor. Give each finding its concrete consequence, evidence, and every affected project-relative path and location. Use a function, section or line as the location, or an empty string for a whole file. Report any evidence you could not check.',
    'Report findings for the current state and leave grading to the maintainer.',
  ].join(LF);
  return { family: 'vibe', kind: 'final-assessment', role: 'final-reviewer', cwd, systemFile, prompt, schema };
}

function validFinding(item, ids) {
  return typeof item?.id === 'string' && item.id && !ids.has(item.id)
    && ['critical', 'important', 'minor'].includes(item.severity) && item.consequence && item.evidence
    && Array.isArray(item.surfaces) && item.surfaces.length
    && item.surfaces.every(surface => typeof surface?.path === 'string' && surface.path && typeof surface.location === 'string' && surface.evidence);
}

// Vibe has no host-enforced schema, so one malformed finding must not cost the arm its independent assessment: the valid findings
// are graded, and the malformed ones are kept whole for the maintainer to adjudicate. Only a reply without a findings list fails.
function parseFinal(reply) {
  const report = parseReport(modelJsonText(reply));
  if (!Array.isArray(report?.findings)) throw new Error('Final assessor returned no findings list');
  const ids = new Set();
  const findings = [];
  const malformed = [];
  for (const item of report.findings) {
    if (validFinding(item, ids)) {
      ids.add(item.id);
      findings.push(item);
    } else {
      malformed.push(item);
    }
  }
  const unchecked = Array.isArray(report.unchecked) ? report.unchecked.filter(item => typeof item === 'string') : [];

  return { findings, malformed, unchecked };
}

module.exports = { blindAssessmentInput, parseFinal };
