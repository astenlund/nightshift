#!/usr/bin/env node
'use strict';
// Runs one of several groups of test files, so that CI can run the groups on separate machines.
// Every test file belongs to exactly one group, because the groups are computed from the files that exist.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.basename(process.argv[1] || 'ci-tests.js', '.js');
const FOLDERS = ['tests', 'tests/acceptance'];
// The minutes that the slowest files took on a CI machine on 2026-12-28. A file that is not listed counts as DEFAULT_MINUTES.
// An outdated figure only makes the groups less even, so correct the figures when one group takes much longer than the others.
const DEFAULT_MINUTES = 0.7;
const MINUTES = new Map(Object.entries({
  'tests/acceptance/v4-no-lockout.test.js': 11.7,
  'tests/acceptance/differential.test.js': 12,
  'tests/acceptance/v4-continuation.test.js': 7.9,
  'tests/acceptance/v4-deferred.test.js': 2.4,
  'tests/acceptance/v4-old-store.test.js': 7.1,
  'tests/acceptance/v4-releases.test.js': 3.7,
  'tests/acceptance/v4-hooks.test.js': 3.9,
  'tests/pair-benchmark.test.js': 5.5,
  'tests/release-delivery.test.js': 4.8,
  'tests/release-hook-repair.test.js': 4.1,
  'tests/release-recovery.test.js': 5,
  'tests/releases.test.js': 1.8,
  'tests/runtime-closing-outcome-repairs.test.js': 2.2,
  'tests/runtime-conditions.test.js': 4,
  'tests/runtime-docs-review.test.js': 8,
  'tests/runtime-finding-scope.test.js': 6.1,
  'tests/runtime-missing-baseline.test.js': 2.2,
  'tests/runtime-paired-review.test.js': 12.5,
  'tests/runtime-paired-review-closing.test.js': 11.7,
  'tests/runtime-paired-review-passes.test.js': 10.7,
  'tests/runtime-paired-review-recovery.test.js': 10.7,
  'tests/runtime-paired-review-unfinished.test.js': 10.2,
  'tests/runtime-recorded-decisions.test.js': 3.3,
  'tests/runtime-resume.test.js': 11.1,
  'tests/runtime-resume-inputs.test.js': 10.6,
  'tests/runtime-resume-offers.test.js': 9.6,
  'tests/runtime-resume-relevance.test.js': 7,
  'tests/runtime-resume-routing.test.js': 11.6,
  'tests/runtime-review.test.js': 5.6,
  'tests/runtime-spec-readiness.test.js': 3.7,
  'tests/runtime-vibe.test.js': 4.9,
  'tests/seeded-defects.test.js': 9.4,
}));

function testFiles(root) {
  return FOLDERS.flatMap(folder => fs.readdirSync(path.join(root, folder)).filter(name => name.endsWith('.test.js')).map(name => `${folder}/${name}`)).sort();
}

const minutesOf = file => MINUTES.get(file) ?? DEFAULT_MINUTES;

// Gives each file, slowest first, to the group with the least work so far.
function groupsOf(files, total) {
  const groups = Array.from({ length: total }, () => ({ minutes: 0, files: [] }));
  const slowestFirst = [...files].sort((a, b) => minutesOf(b) - minutesOf(a) || (a < b ? -1 : 1));
  for (const file of slowestFirst) {
    const group = groups.reduce((least, candidate) => (candidate.minutes < least.minutes ? candidate : least));
    group.files.push(file);
    group.minutes += minutesOf(file);
  }
  return groups.map(group => group.files);
}

function parseGroup(text) {
  const match = /^([1-9][0-9]*)[/]([1-9][0-9]*)$/.exec(text ?? '');
  if (!match) return null;
  const [index, total] = [Number(match[1]), Number(match[2])];
  return index <= total ? { index, total } : null;
}

function main(argv) {
  const group = argv.length === 1 ? parseGroup(argv[0]) : null;
  if (!group) {
    process.stderr.write(`usage: node tools/${SCRIPT}.js <group>/<number of groups>\n`);
    return 2;
  }
  const root = path.join(__dirname, '..');
  const files = groupsOf(testFiles(root), group.total)[group.index - 1];
  if (!files.length) {
    process.stderr.write(`${SCRIPT}: group ${group.index} of ${group.total} has no test files\n`);
    return 2;
  }
  process.stdout.write(`${files.join('\n')}\n`);
  const result = spawnSync(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

module.exports = { MINUTES, groupsOf, minutesOf, parseGroup, testFiles };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
