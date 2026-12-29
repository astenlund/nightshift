'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { MINUTES, groupsOf, minutesOf, parseGroup, testFiles } = require('../tools/ci-tests');

const ROOT = path.join(__dirname, '..');
const WORKFLOW = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
const GROUPS = /group: \[([^\]]+)\]/.exec(WORKFLOW)[1].split(',').map(Number);

test('the CI groups together run every tracked test file exactly once', () => {
  // Arrange: Git lists the test files of the whole repository, apart from those of the sample projects that the seeded-defect suite reviews. CI runs the two files under skills as steps of their own.
  const listed = spawnSync('git', ['-C', ROOT, 'ls-files', '--cached', '--others', '--exclude-standard', '--', '*.test.js', ':!tools/seeded-defects/fixtures'], { encoding: 'utf8' });
  assert.equal(listed.status, 0, listed.stderr);
  const all = listed.stdout.trim().split('\n').filter(file => fs.existsSync(path.join(ROOT, file)));
  const separate = all.filter(file => WORKFLOW.includes(`run: node ${file}\n`));

  // Act
  const grouped = groupsOf(testFiles(ROOT), GROUPS.length).flat();

  // Assert
  assert.deepEqual([...grouped, ...separate].sort(), all.sort());
  assert.deepEqual(separate.sort(), ['skills/init-backlog/unwrap.test.js', 'skills/ready/ready.test.js']);
});

test('the CI workflow numbers its groups from one without a gap', () => {
  assert.deepEqual(GROUPS, GROUPS.map((_, index) => index + 1));
});

test('every file with a recorded duration exists', () => {
  const files = testFiles(ROOT);
  assert.deepEqual([...MINUTES.keys()].filter(file => !files.includes(file)), []);
});

test('the slowest files go to different groups, and a new file joins the group with the least work', () => {
  const [first, second] = [...MINUTES.keys()].sort((a, b) => minutesOf(b) - minutesOf(a));
  assert.deepEqual(groupsOf(['tests/new.test.js', second, first], 2), [[first], [second, 'tests/new.test.js']]);
});

test('a group must lie within the number of groups', () => {
  assert.deepEqual(parseGroup('8/8'), { index: 8, total: 8 });
  for (const text of ['0/8', '9/8', '1', '1/0', '1/8/2', '', undefined]) assert.equal(parseGroup(text), null, String(text));
});
