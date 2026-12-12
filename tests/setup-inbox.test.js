'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { initialize } = require('../internal/setup');
const { OWN_IGNORE, applyInbox, inspectInbox, ownFileShape } = require('../internal/setup-inbox');
const { main: initBacklog } = require('../skills/init-backlog/init-backlog');

function git(root, args, statuses = [0]) {
  const result = spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
  assert.ok(statuses.includes(result.status), result.stderr);

  return result;
}

function fixture(t, options = {}) {
  const parent = path.resolve(__dirname, '../.tmp/setup-inbox-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'case-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  if (options.git !== false) {
    git(root, ['init', '--quiet']);
    git(root, ['config', 'core.autocrlf', 'false']);
  }

  return root;
}

function write(root, file, content) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function ownFile(root) {
  const target = path.join(root, OWN_IGNORE);

  return fs.existsSync(target) ? fs.readFileSync(target) : null;
}

function staged(root, file) {
  return git(root, ['ls-files', '--error-unmatch', '--', file], [0, 1]).status === 0;
}

function ignored(root, file) {
  return git(root, ['check-ignore', '-q', '--no-index', '--', file], [0, 1]).status === 0;
}

const REPORT = '.nightshift/inbox/2026-12-12-sample.md';

test('fresh setup creates an empty undecided inbox, and with no answer a report is neither ignored nor tracked', t => {
  const root = fixture(t);
  const result = initialize(root);
  assert.equal(result.inbox.created, true);
  assert.equal(result.inbox.choice, 'undecided');
  assert.equal(result.inbox.question, true);
  assert.equal(result.inbox.applied, null);
  assert.deepEqual(fs.readdirSync(path.join(root, '.nightshift/inbox')), []);
  write(root, REPORT, '# Sample\n');
  assert.equal(ignored(root, REPORT), false);
  assert.equal(staged(root, REPORT), false);
});

test('inspect reports the inbox choice without creating or writing anything', t => {
  const root = fixture(t);
  const report = initBacklog(['inspect', root]);
  assert.equal(report.inbox.exists, false);
  assert.equal(report.inbox.choice, 'undecided');
  assert.equal(report.inbox.question, true);
  assert.equal(fs.existsSync(path.join(root, '.nightshift/inbox')), false);
});

test('ignore writes the self-ignoring shape, and a rerun reports it from its own file, asking and writing nothing', t => {
  const root = fixture(t);
  const result = initialize(root, { inboxChoice: 'ignore' });
  assert.equal(result.inbox.applied, 'ignore');
  assert.deepEqual(ownFile(root), Buffer.from('*\r\n'));
  assert.equal(staged(root, OWN_IGNORE), false);
  assert.equal(ignored(root, REPORT), true);
  assert.equal(ignored(root, OWN_IGNORE), true);
  const rerun = initialize(root, { inboxChoice: 'track' });
  assert.equal(rerun.inbox.choice, 'ignored');
  assert.deepEqual(rerun.inbox.source, { kind: 'own-file', file: OWN_IGNORE });
  assert.equal(rerun.inbox.question, false);
  assert.equal(rerun.inbox.applied, null);
  assert.deepEqual(ownFile(root), Buffer.from('*\r\n'));
});

test('track writes one comment line, stages only that file, and a rerun reports it tracked, asking and writing nothing', t => {
  const root = fixture(t);
  write(root, REPORT, '# Existing report\n');
  const result = initialize(root, { inboxChoice: 'track' });
  assert.equal(result.inbox.applied, 'track');
  assert.equal(ownFileShape(ownFile(root)), 'track');
  assert.equal(staged(root, OWN_IGNORE), true);
  assert.equal(staged(root, REPORT), false);
  assert.equal(git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], [1]).status, 1);
  const before = ownFile(root);
  const rerun = initialize(root, { inboxChoice: 'ignore' });
  assert.equal(rerun.inbox.choice, 'tracked');
  assert.deepEqual(rerun.inbox.source, { kind: 'own-file', file: OWN_IGNORE, staged: true });
  assert.equal(rerun.inbox.question, false);
  assert.equal(rerun.inbox.applied, null);
  assert.deepEqual(ownFile(root), before);
});

test('defer writes nothing and a rerun asks again', t => {
  const root = fixture(t);
  const result = initialize(root, { inboxChoice: 'defer' });
  assert.equal(result.inbox.applied, null);
  assert.equal(result.inbox.choice, 'undecided');
  assert.equal(ownFile(root), null);
  assert.equal(initialize(root).inbox.question, true);
});

test('an unknown inbox answer is refused before setup writes anything', t => {
  const root = fixture(t);
  assert.throws(() => initialize(root, { inboxChoice: 'commit' }), error => error.code === 'invalid-policy');
  assert.equal(fs.existsSync(path.join(root, '.nightshift')), false);
});

const LINE_ENDING_CASES = [
  { name: 'core.autocrlf true', config: [['core.autocrlf', 'true']], crlf: true },
  { name: 'core.autocrlf input with core.eol crlf', config: [['core.autocrlf', 'input'], ['core.eol', 'crlf']], crlf: false },
  { name: 'core.autocrlf false with core.eol crlf and no text attribute', config: [['core.eol', 'crlf']], crlf: false },
  { name: 'core.eol crlf on a text path', config: [['core.eol', 'crlf']], attributes: '* text\n', crlf: true },
  { name: 'core.eol lf on a text path', config: [['core.eol', 'lf']], attributes: '* text\n', crlf: false },
  { name: 'an eol=crlf attribute', config: [], attributes: '* text eol=crlf\n', crlf: true },
  { name: 'an eol=lf attribute under core.autocrlf true', config: [['core.autocrlf', 'true']], attributes: '* text eol=lf\n', crlf: false },
];

for (const scenario of LINE_ENDING_CASES) {
  test(`track's line ending matches Git's checkout under ${scenario.name}`, t => {
    const root = fixture(t);
    for (const [key, value] of scenario.config) git(root, ['config', key, value]);
    if (scenario.attributes) write(root, '.gitattributes', scenario.attributes);
    initialize(root, { inboxChoice: 'track' });
    const bytes = ownFile(root);
    assert.equal(bytes.includes(Buffer.from('\r\n')), scenario.crlf);
    fs.rmSync(path.join(root, OWN_IGNORE));
    git(root, ['checkout-index', '--', OWN_IGNORE]);
    assert.deepEqual(ownFile(root), bytes);
  });
}

test('a project rooted in a repository subfolder gets its own-file source and the checkout line ending of its real path', t => {
  const repository = fixture(t);
  write(repository, '.gitattributes', '* text=auto eol=lf\n');
  const ignoring = path.join(repository, 'ignoring');
  write(ignoring, OWN_IGNORE, '*\r\n');
  assert.deepEqual(inspectInbox(ignoring).source, { kind: 'own-file', file: OWN_IGNORE });
  const tracking = path.join(repository, 'tracking');
  write(tracking, '.gitattributes', '* text eol=crlf\n');
  const result = applyInbox(tracking, 'track');
  assert.equal(result.applied, 'track');
  const bytes = ownFile(tracking);
  assert.equal(bytes.includes(Buffer.from('\r\n')), true);
  fs.rmSync(path.join(tracking, OWN_IGNORE));
  git(tracking, ['checkout-index', '--', OWN_IGNORE]);
  assert.deepEqual(ownFile(tracking), bytes);
});

test('an empty inbox ignored by a root rule is reported ignored with that rule, without a question or a write', t => {
  const root = fixture(t);
  write(root, '.gitignore', '/.nightshift/inbox/\n');
  const result = initialize(root, { inboxChoice: 'track' });
  assert.equal(result.inbox.choice, 'ignored');
  assert.deepEqual(result.inbox.source, { kind: 'rule', file: '.gitignore', line: 1, pattern: '/.nightshift/inbox/' });
  assert.equal(result.inbox.question, false);
  assert.equal(result.inbox.applied, null);
  assert.deepEqual(fs.readdirSync(path.join(root, '.nightshift/inbox')), []);
  // Setup's existing runs rule may follow, but no inbox rule is added to the project's ignore file.
  assert.deepEqual(fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split('\n').filter(line => line.includes('inbox')), ['/.nightshift/inbox/']);
});

test('an inbox that no rule ignores and that holds tracked reports is reported tracked without a question or a write', t => {
  const root = fixture(t);
  write(root, REPORT, '# Tracked\n');
  git(root, ['add', '--', REPORT]);
  const result = initialize(root, { inboxChoice: 'ignore' });
  assert.equal(result.inbox.choice, 'tracked');
  assert.deepEqual(result.inbox.source, { kind: 'tracked-files', files: [REPORT] });
  assert.equal(result.inbox.question, false);
  assert.equal(ownFile(root), null);
});

test('an own .gitignore of other content is the project\'s custom choice, reported without a question or a write', t => {
  const root = fixture(t);
  write(root, OWN_IGNORE, '*.tmp\n');
  const result = initialize(root, { inboxChoice: 'ignore' });
  assert.equal(result.inbox.choice, 'custom');
  assert.deepEqual(result.inbox.source, { kind: 'own-file', file: OWN_IGNORE });
  assert.equal(result.inbox.question, false);
  assert.deepEqual(ownFile(root), Buffer.from('*.tmp\n'));
});

test('an inbox whose reports a negation rule keeps visible is not ignored, so an empty one gets the question', t => {
  const root = fixture(t);
  write(root, '.gitignore', '/.nightshift/inbox/*\n!/.nightshift/inbox/*.md\n');
  const state = inspectInbox(root);
  assert.equal(state.choice, 'undecided');
  assert.equal(state.question, true);
  const result = initialize(root, { inboxChoice: 'track' });
  assert.equal(result.inbox.applied, 'track');
  assert.equal(staged(root, OWN_IGNORE), true);
});

test('an inbox ignored by a root rule that also holds a tracked report is reported part by part without a write', t => {
  const root = fixture(t);
  write(root, '.gitignore', '/.nightshift/inbox/*\n!/.nightshift/inbox/keep.md\n');
  write(root, '.nightshift/inbox/keep.md', '# Kept\n');
  git(root, ['add', '--', '.nightshift/inbox/keep.md']);
  const result = initialize(root, { inboxChoice: 'track' });
  assert.equal(result.inbox.choice, 'ignored');
  assert.equal(result.inbox.source.file, '.gitignore');
  assert.deepEqual(result.inbox.parts, [{ kind: 'tracked-files', files: ['.nightshift/inbox/keep.md'] }]);
  assert.equal(result.inbox.applied, null);
  assert.equal(ownFile(root), null);
});

test('an ignored inbox that also holds the tracked shape is reported part by part and left unstaged', t => {
  const root = fixture(t);
  write(root, '.gitignore', '/.nightshift/inbox/*\n');
  write(root, OWN_IGNORE, '# Tracked by an earlier answer\n');
  const result = initialize(root);
  assert.equal(result.inbox.choice, 'ignored');
  assert.deepEqual(result.inbox.parts, [{ kind: 'tracked-shape', file: OWN_IGNORE, staged: false }]);
  assert.equal(result.inbox.applied, null);
  assert.equal(staged(root, OWN_IGNORE), false);
});

test('an untracked, empty own .gitignore gets the question, and an answer replaces it', t => {
  const root = fixture(t);
  write(root, OWN_IGNORE, '');
  assert.equal(inspectInbox(root).choice, 'undecided');
  assert.equal(inspectInbox(root).question, true);
  const result = initialize(root, { inboxChoice: 'ignore' });
  assert.equal(result.inbox.applied, 'ignore');
  assert.deepEqual(ownFile(root), Buffer.from('*\r\n'));
});

test('an interrupted track, written but not staged, is staged on rerun', t => {
  const root = fixture(t);
  write(root, OWN_IGNORE, '# Nightshift inbox: Git tracks the reports filed here.\n');
  const state = inspectInbox(root);
  assert.equal(state.choice, 'tracked');
  assert.equal(state.finishTrack, true);
  const result = initialize(root);
  assert.equal(result.inbox.applied, 'finished-track');
  assert.equal(staged(root, OWN_IGNORE), true);
});

test('an existing inbox and its files survive setup and reruns unchanged', t => {
  const root = fixture(t);
  write(root, REPORT, '# Report\r\n');
  write(root, '.nightshift/inbox/attachments/log.txt', 'log\n');
  initialize(root);
  initialize(root);
  assert.equal(fs.readFileSync(path.join(root, REPORT), 'utf8'), '# Report\r\n');
  assert.equal(fs.readFileSync(path.join(root, '.nightshift/inbox/attachments/log.txt'), 'utf8'), 'log\n');
  assert.equal(ownFile(root), null);
});

test('a folder that is not a Git repository gets an inbox and no question', t => {
  const root = fixture(t, { git: false });
  const ceiling = path.dirname(root);
  const previous = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = ceiling;
  t.after(() => { if (previous === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = previous; });
  const result = applyInbox(root, 'ignore');
  assert.equal(result.git, false);
  assert.equal(result.question, false);
  assert.equal(result.applied, null);
  assert.equal(fs.statSync(path.join(root, '.nightshift/inbox')).isDirectory(), true);
  assert.equal(ownFile(root), null);
});

test('a failed Git check reports the choice unknown and writes nothing, the line-ending check of a track answer included', t => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, '.nightshift/inbox'), { recursive: true });
  const childProcess = require('node:child_process');
  const original = childProcess.spawnSync;
  t.after(() => { childProcess.spawnSync = original; });
  childProcess.spawnSync = (command, args, options) => (args.includes('cat-file') ? { status: 128, stdout: Buffer.alloc(0), stderr: Buffer.from('fatal: fixture failure') } : original(command, args, options));
  const freshModule = () => {
    delete require.cache[require.resolve('../internal/setup-inbox')];

    return require('../internal/setup-inbox');
  };
  const failingCheckout = freshModule().applyInbox(root, 'track');
  assert.equal(failingCheckout.choice, 'unknown');
  assert.match(failingCheckout.error, /cat-file failed .*fixture failure/);
  assert.equal(ownFile(root), null);
  childProcess.spawnSync = (command, args, options) => (args.includes('check-ignore') ? { status: 128, stdout: Buffer.alloc(0), stderr: Buffer.from('fatal: fixture failure') } : original(command, args, options));
  const failingInspection = freshModule().applyInbox(root, 'ignore');
  assert.equal(failingInspection.choice, 'unknown');
  assert.match(failingInspection.error, /check-ignore failed/);
  assert.equal(ownFile(root), null);
  childProcess.spawnSync = original;
  freshModule();
});

test('a check-ignore warning, as from an unreadable excludes source, makes the choice unknown and writes nothing', t => {
  const root = fixture(t);
  const childProcess = require('node:child_process');
  const original = childProcess.spawnSync;
  t.after(() => { childProcess.spawnSync = original; delete require.cache[require.resolve('../internal/setup-inbox')]; });
  childProcess.spawnSync = (command, args, options) => (args.includes('check-ignore') ? { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.from("warning: unable to access 'C:/excludes/ignore': Permission denied\n") } : original(command, args, options));
  delete require.cache[require.resolve('../internal/setup-inbox')];
  const inbox = require('../internal/setup-inbox');
  const state = inbox.inspectInbox(root);
  assert.equal(state.choice, 'unknown');
  assert.equal(state.question, false);
  assert.match(state.error, /unable to access/);
  const result = inbox.applyInbox(root, 'track');
  assert.equal(result.choice, 'unknown');
  assert.equal(result.applied, null);
  childProcess.spawnSync = original;
  assert.equal(ownFile(root), null);
  assert.equal(staged(root, OWN_IGNORE), false);
});

test('a Git failure after a track answer is applied still reports what apply wrote', t => {
  const root = fixture(t);
  const childProcess = require('node:child_process');
  const original = childProcess.spawnSync;
  t.after(() => { childProcess.spawnSync = original; delete require.cache[require.resolve('../internal/setup-inbox')]; });
  let checks = 0;
  childProcess.spawnSync = (command, args, options) => (args.includes('check-ignore') && ++checks === 2 ? { status: 128, stdout: Buffer.alloc(0), stderr: Buffer.from('fatal: fixture failure') } : original(command, args, options));
  delete require.cache[require.resolve('../internal/setup-inbox')];
  const result = require('../internal/setup-inbox').applyInbox(root, 'track');
  assert.equal(checks, 2);
  assert.equal(result.choice, 'unknown');
  assert.equal(result.applied, 'track');
  assert.equal(ownFileShape(ownFile(root)), 'track');
  childProcess.spawnSync = original;
  assert.equal(staged(root, OWN_IGNORE), true);
});
