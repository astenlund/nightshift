'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { git, NUL, relativeFile } = require('./case');

function copyReplaySource(project, checkout) {
  fs.mkdirSync(checkout);
  for (const file of String(git(project, ['ls-files', '-z'])).split(NUL).filter(Boolean)) {
    const source = relativeFile(project, file);
    if (!fs.lstatSync(source).isFile()) throw new Error(`Replay input is not a regular file: ${file}`);
    const target = relativeFile(checkout, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  }
}

function removeOwnedDirectory(parent, dir) {
  if (path.dirname(dir) !== parent || fs.realpathSync(dir) !== dir) throw new Error('Review directory changed identity before cleanup');
  fs.rmSync(dir, { recursive: true });
}

function reviewerWorkspace(parent, project, context) {
  const workspace = fs.mkdtempSync(path.join(parent, 'reviewer-'));
  fs.mkdirSync(path.join(workspace, 'context'));
  refreshReviewerWorkspace(workspace, project, context);
  return workspace;
}

function refreshReviewerWorkspace(workspace, project, context) {
  const target = path.join(workspace, 'project');
  if (fs.existsSync(target)) removeOwnedDirectory(workspace, target);
  copyReplaySource(project, target);
  for (const name of ['checks.json', 'diff.patch', 'manifest.json']) {
    fs.copyFileSync(path.join(context, name), path.join(workspace, 'context', name));
  }
}

function scrubEvidence(text, substitutions) {
  if (typeof text !== 'string') return text;
  for (const [directory, label] of substitutions) {
    text = text.replaceAll(directory, label).replaceAll(directory.split(path.sep).join('/'), label);
  }
  return text;
}

function reviewerCheckEvidence(checks, replacements) {
  return checks.map(({ executable, args, code, error, stdout, stderr, skipped }) => ({
    executable, args, code, skipped, error: scrubEvidence(error, replacements), stdout: scrubEvidence(stdout, replacements),
    stderr: scrubEvidence(stderr, replacements),
  }));
}

module.exports = { copyReplaySource, removeOwnedDirectory, reviewerWorkspace, refreshReviewerWorkspace, reviewerCheckEvidence, scrubEvidence };
