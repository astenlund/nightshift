'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { git, LF, modelJsonText, writeJson } = require('./case');
const { copyReplaySource, reviewerCheckEvidence } = require('./workspace');
const { parseReport } = require('../../internal/runtime/review');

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

function parseFinal(reply) {
  const report = parseReport(modelJsonText(reply));
  const ids = new Set();
  if (!Array.isArray(report?.unchecked) || report.unchecked.some(item => typeof item !== 'string')
    || !Array.isArray(report.findings) || report.findings.some(item => {
      if (typeof item?.id !== 'string' || !item.id || ids.has(item.id)
        || !['critical', 'important', 'minor'].includes(item.severity) || !item.consequence || !item.evidence
        || !Array.isArray(item.surfaces) || !item.surfaces.length
        || item.surfaces.some(surface => typeof surface?.path !== 'string' || !surface.path || typeof surface.location !== 'string' || !surface.evidence)) return true;
      ids.add(item.id);
      return false;
    })) throw new Error('Final assessor returned an invalid report');
  return report;
}

module.exports = { blindAssessmentInput, parseFinal };
