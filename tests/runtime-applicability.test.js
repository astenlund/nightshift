'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { applicability, differences, identity } = require('../internal/runtime/applicability');
const { hash, inventorySnapshot, snapshot } = require('../internal/runtime/evidence');
const { validateReport } = require('../internal/runtime/review-receipt');

function fixture(t) {
  const parent = path.resolve(__dirname, '../.tmp/applicability-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'case-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = childProcess.spawnSync('git', ['init', '--quiet'], { cwd: root, windowsHide: true });
  assert.equal(git.status, 0);
  fs.writeFileSync(path.join(root, 'source.txt'), 'original source');
  fs.writeFileSync(path.join(root, 'context.txt'), 'original context');
  const tasks = ['first', 'second'].map(id => ({ id, agreement: { source: 'User', outcome: id } }));
  const commitments = Object.fromEntries(tasks.map(task => [task.id, { agreement: structuredClone(task.agreement), revision: 0 }]));
  const review = { requestId: 'original', kind: 'code', snapshot: inventorySnapshot(root, ['context.txt']), contextSnapshot: inventorySnapshot(root, ['context.txt']), commitments, coveredTaskIds: tasks.map(task => task.id) };
  const owner = { kind: 'code', reviews: [review] };
  const decide = (outcomes, overrides = {}) => {
    const decision = { requestId: 'decision', revision: owner.reviews.length + 1, relevance: { requestId: review.requestId, originalHash: identity(review), taskIds: Object.keys(outcomes) }, snapshot: inventorySnapshot(root, ['context.txt']), contextSnapshot: inventorySnapshot(root, ['context.txt']), commitments: structuredClone(commitments), attributionVerified: true, independent: true, strength: 'strong', status: 'complete', applicability: Object.entries(outcomes).map(([id, outcome]) => ({ id, outcome, evidence: 'Independently examined the change and interactions' })), ...overrides };
    owner.reviews.push(decision);
    return decision;
  };
  return { root, tasks, review, owner, decide, current: task => applicability(root, review, task ?? tasks[0], owner) };
}

test('scope preserves exclusions, detects inventory additions and removals, and rejects corrupt or unsafe evidence', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'context.txt'), 'excluded change');
  assert.equal(f.current().current, true);
  fs.writeFileSync(path.join(f.root, 'added.txt'), 'new file');
  assert.deepEqual(f.current().changedPaths, ['added.txt']);
  fs.unlinkSync(path.join(f.root, 'source.txt'));
  assert.deepEqual(f.current().changedPaths, ['added.txt', 'source.txt']);
  assert.equal(differences(f.root, { ...f.review.snapshot, digest: 'corrupt' }), null);
  fs.mkdirSync(path.join(f.root, 'source.txt'));
  assert.equal(f.current().status, 'structural-failure');
});

test('declared artifacts also depend on the context actually supplied to their assessment', t => {
  const f = fixture(t);
  f.review.snapshot = snapshot(f.root, ['source.txt']);
  f.review.contextSnapshot = inventorySnapshot(f.root);
  fs.writeFileSync(path.join(f.root, 'context.txt'), 'changed requirement context');
  assert.deepEqual(f.current().changedPaths, ['context.txt']);
  assert.equal(f.current().current, false);
});

test('shared decisions apply per task, exact later inputs and commitments, preserving superseded history', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'source.txt'), 'later source');
  f.decide({ first: 'preserve', second: 'unresolved' });
  assert.equal(f.current(f.tasks[0]).current, true);
  assert.equal(f.current(f.tasks[1]).current, false);
  f.decide({ second: 'reassess' }, { requestId: 'second-decision' });
  assert.equal(f.current(f.tasks[1]).status, 'reassess');
  f.decide({ second: 'preserve' }, { requestId: 'third-decision' });
  assert.equal(f.current(f.tasks[1]).current, true);
  f.tasks[1].agreement.outcome = 'new commitment';
  assert.equal(f.current(f.tasks[1]).current, false);
  assert.equal(f.current(f.tasks[1]).commitmentsChanged, true);
  assert.equal(f.owner.reviews.length, 4);
  fs.writeFileSync(path.join(f.root, 'source.txt'), 'another later source');
  assert.equal(f.current(f.tasks[0]).current, false);
});

test('relevance report validation refuses missing, duplicate, unsupported or evidence-free answers and closures', t => {
  const request = { id: 'request', kind: 'code', continues: { kind: 'resumed' }, relevance: { requestId: 'original', taskIds: ['first', 'second'], originalInputsAvailable: true } };
  const answer = id => ({ id, outcome: 'preserve', evidence: 'Concrete applicability evidence' });
  const report = { requestId: 'request', status: 'complete', toolFailure: '', summary: 'Independent decision', findings: [], coverage: [], closures: [], positions: [], probes: [], applicability: ['first', 'second'].map(answer) };
  assert.equal(validateReport(report, request), report);
  for (const answers of [[answer('first')], [answer('first'), answer('first')], [answer('first'), { ...answer('second'), outcome: 'unknown' }], [answer('first'), { ...answer('second'), evidence: '' }]]) {
    assert.throws(() => validateReport({ ...report, applicability: answers }, request));
  }
  assert.throws(() => validateReport({ ...report, closures: [{ id: 'finding', closed: true, evidence: 'Closed' }] }, request), { code: 'invalid-result' });
  assert.throws(() => validateReport(report, { ...request, relevance: { ...request.relevance, originalInputsAvailable: false } }), { code: 'missing-assessment-inputs' });
});

test('a malformed persisted decision cannot preserve applicability through string task bindings', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'source.txt'), 'later source');
  const decision = f.decide({ first: 'preserve' });
  decision.relevance.taskIds = 'first';
  assert.equal(f.current().status, 'structural-failure');
  assert.equal(f.current().current, false);
});

test('late applicability imports use dispatch order and cannot revive a superseded preserving answer', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'source.txt'), 'later source');
  const older = f.decide({ first: 'preserve' }, { requestId: 'older' });
  const newer = f.decide({ first: 'reassess' }, { requestId: 'newer' });
  f.owner.reviews = [f.review, newer, { ...older, revision: newer.revision + 1 }];
  const state = { workers: [{ id: 'older' }, { id: 'newer' }] };
  assert.equal(applicability(f.root, f.review, f.tasks[0], f.owner, state).status, 'reassess');
  assert.deepEqual(require('../internal/runtime/applicability').preservedSnapshots(f.review, f.owner, [f.tasks[0]], value => value, state), []);
});

test('conflicting duplicate decision identities fail closed', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'source.txt'), 'later source');
  const decision = f.decide({ first: 'preserve' });
  f.owner.reviews.push({ ...decision, applicability: [{ id: 'first', outcome: 'reassess', evidence: 'Conflicting persisted answer' }] });
  assert.equal(f.current().status, 'structural-failure');
  assert.equal(f.current().current, false);
});


test('review progress uses the same complete-set ordering when dispatch history is mixed', () => {
  const reviews = [
    { requestId: 'A', kind: 'code', revision: 10 },
    { requestId: 'B', kind: 'code', revision: 20 },
    { requestId: 'C', kind: 'code', revision: 15, continues: { kind: 'resumed' } },
  ];
  const task = { id: 'task', kind: 'code', reviews, findings: [], checks: [] };
  const state = { tasks: [task], workers: [{ id: 'B' }, { id: 'A' }] };
  assert.deepEqual(require('../internal/runtime/lifecycle').reviewProgress('', state, task).freshDue, []);
});


test('a spec assessment that omitted its configured governing artifact never supplies assurance', t => {
  const f = fixture(t);
  f.review.kind = 'spec';
  f.tasks[0].agreement.spec = 'source.txt';
  f.review.commitments.first.agreement.spec = 'source.txt';
  f.review.snapshot = snapshot(f.root, ['context.txt']);
  const current = f.current();
  assert.equal(current.current, false);
  assert.equal(current.status, 'structural-failure');
});

test('an absent-at-capture spec artifact cannot supply assurance for its continued absence', t => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.root, 'source.txt'));
  f.review.kind = 'spec';
  f.tasks[0].agreement.spec = 'source.txt';
  f.review.commitments.first.agreement.spec = 'source.txt';
  f.review.snapshot = snapshot(f.root, ['source.txt']);
  assert.equal(f.current().current, false);
});

test('a newer preserving decision settles old negative history without approving subsequent changes', t => {
  // Arrange
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'source.txt'), 'candidate A');
  f.decide({ first: 'reassess' }, { requestId: 'negative' });
  fs.writeFileSync(path.join(f.root, 'source.txt'), 'candidate B');
  f.decide({ first: 'preserve' }, { requestId: 'preserving' });
  assert.equal(f.current().status, 'applicable-by-decision');

  // Act
  fs.writeFileSync(path.join(f.root, 'source.txt'), 'candidate C');

  // Assert
  assert.equal(f.current().status, 'pending');
  assert.equal(f.current().current, false);
  f.decide({ first: 'unresolved' }, { requestId: 'new-negative' });
  fs.writeFileSync(path.join(f.root, 'source.txt'), 'candidate D');
  assert.equal(f.current().status, 'unresolved');
});

test('ambiguous decision ordering fails closed and a unique later successor can settle it', t => {
  // Arrange
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'source.txt'), 'changed');
  f.decide({ first: 'reassess' }, { requestId: 'one', revision: 10 });
  f.decide({ first: 'preserve' }, { requestId: 'two', revision: 10 });

  // Act and Assert
  assert.equal(f.current().status, 'conflicting-decisions');
  assert.equal(f.current().current, false);
  assert.deepEqual(require('../internal/runtime/applicability').preservedSnapshots(f.review, f.owner, [f.tasks[0]], value => value), []);
  f.decide({ first: 'preserve' }, { requestId: 'successor', revision: 11 });
  assert.equal(f.current().status, 'applicable-by-decision');
});

test('an exact-current negative decision outranks original inputs while exact original reversion can restore coverage', t => {
  // Arrange
  const current = fixture(t);
  current.decide({ first: 'reassess' });
  const reverted = fixture(t);
  fs.writeFileSync(path.join(reverted.root, 'source.txt'), 'edited');
  reverted.decide({ first: 'unresolved' });

  // Act
  fs.writeFileSync(path.join(reverted.root, 'source.txt'), 'original source');

  // Assert
  assert.equal(current.current().status, 'reassess');
  assert.equal(reverted.current().status, 'applicable');
});

test('comparison reuse is bounded to one evaluation and cannot hide subsequent file changes', t => {
  // Arrange
  const f = fixture(t);
  const { withEvidenceComparisons, changedPaths } = require('../internal/runtime/evidence');
  const originalRead = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function (file, ...args) {
    if (file === path.join(f.root, 'source.txt')) reads++;
    return originalRead.call(this, file, ...args);
  };
  t.after(() => { fs.readFileSync = originalRead; });

  // Act and Assert
  withEvidenceComparisons(() => {
    assert.deepEqual(changedPaths(f.root, f.review.snapshot), []);
    assert.deepEqual(changedPaths(f.root, structuredClone(f.review.snapshot)), []);
  });
  assert.equal(reads, 1);
  fs.writeFileSync(path.join(f.root, 'source.txt'), 'later');
  assert.deepEqual(withEvidenceComparisons(() => changedPaths(f.root, f.review.snapshot)), ['source.txt']);
});

test('the assessments of one evaluation share one read of the review policy, and the next one notices a changed policy', t => {
  // Arrange: snapshots that leave the policy file out, so that only the comparison of review models reads it.
  const f = fixture(t);
  const { withEvidenceComparisons } = require('../internal/runtime/evidence');
  const { captureReviewModel } = require('../internal/runtime/review-model');
  const policyPath = '.nightshift/REVIEW.md';
  const policy = path.join(f.root, policyPath);
  fs.mkdirSync(path.dirname(policy));
  fs.writeFileSync(policy, 'project policy');
  const assess = (kind, requestId) => {
    const captured = () => inventorySnapshot(f.root, ['context.txt', policyPath]);
    return { ...f.review, kind, requestId, snapshot: captured(), contextSnapshot: captured(), reviewModel: { current: captureReviewModel(f.root, []) } };
  };
  const assessments = [assess('code', 'lead'), assess('docs', 'documentation')];
  const compare = () => assessments.map(review => applicability(f.root, review, f.tasks[0], { kind: 'code', reviews: assessments }).changedPaths);
  const originalRead = fs.readFileSync;
  let reads = 0;
  t.after(() => { fs.readFileSync = originalRead; });
  fs.readFileSync = function (file, ...args) {
    if (path.resolve(String(file)) === policy) reads++;
    return originalRead.call(this, file, ...args);
  };

  // Act
  const shared = withEvidenceComparisons(compare);

  // Assert
  assert.deepEqual(shared, [[], []]);
  assert.equal(reads, 1);
  fs.writeFileSync(policy, 'changed policy');
  assert.deepEqual(withEvidenceComparisons(compare), [[policyPath], [policyPath]]);
});

test('a Git process that fails for one assessment of a deleted file leaves the next assessment its own answer', t => {
  // Arrange: no inventory lists the file, so only Git can say whether an assessment saw that it is absent.
  const f = fixture(t);
  const { withEvidenceComparisons } = require('../internal/runtime/evidence');
  const { settlesHold } = require('../internal/runtime/closing-hold');
  const { DIMENSIONS } = require('../internal/runtime/lifecycle');
  Object.assign(f.review, { revision: 1, status: 'complete', strength: 'strong', independent: true, broad: true, coverageEvidence: 'Whole change', attributionVerified: true, dimensions: DIMENSIONS.code });
  const task = Object.assign(f.tasks[0], { kind: 'code', reviews: [f.review], findings: [] });
  const state = { root: f.root, status: 'running', tasks: [task], workers: [] };
  const settles = () => settlesHold(f.root, state, task, f.review, ['deleted.txt']);
  const previous = process.env.GIT_CONFIG_COUNT;
  const restore = () => {
    if (previous === undefined) delete process.env.GIT_CONFIG_COUNT;
    else process.env.GIT_CONFIG_COUNT = previous;
  };
  t.after(restore);

  // Act
  const answers = withEvidenceComparisons(() => {
    process.env.GIT_CONFIG_COUNT = 'invalid-count';
    const failed = settles();
    restore();
    return [failed, settles()];
  });

  // Assert
  assert.deepEqual(answers, [false, true]);
});

const gitBlobId = content => createHash('sha1').update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest('hex');

const TIMED_OUT = { status: null, stdout: '', stderr: '', error: Object.assign(new Error('Git timed out'), { code: 'ETIMEDOUT' }) };

// A project whose two files had only their line endings rewritten since three snapshots, so that every comparison asks Git for blob ids,
// and a fresh copy of the evidence module that records its Git processes. A test sets `git.intercept` to answer a process itself.
function rewrittenProject(t) {
  const f = fixture(t);
  const modulePath = require.resolve('../internal/runtime/evidence');
  const loaded = require.cache[modulePath];
  const originalSpawn = childProcess.spawnSync;
  const git = { commands: [], intercept: () => undefined };
  childProcess.spawnSync = (file, args, options) => {
    git.commands.push([args[0], ...args.filter(value => value === '--stdin-paths')].join(' '));
    return git.intercept(args, options) ?? originalSpawn(file, args, options);
  };
  delete require.cache[modulePath];
  const evidence = require(modulePath);
  t.after(() => {
    childProcess.spawnSync = originalSpawn;
    require.cache[modulePath] = loaded;
  });
  assert.equal(originalSpawn('git', ['config', 'core.autocrlf', 'input'], { cwd: f.root, windowsHide: true }).status, 0);
  for (const name of ['source.txt', 'context.txt']) fs.writeFileSync(path.join(f.root, name), name + '\nsecond line\n');
  const whole = inventorySnapshot(f.root);
  const partial = inventorySnapshot(f.root, ['context.txt']);
  const [source, context] = ['source.txt', 'context.txt'].map(name => snapshot(f.root, [name]));
  for (const name of ['source.txt', 'context.txt']) fs.writeFileSync(path.join(f.root, name), name + '\r\nsecond line\r\n');
  return { root: f.root, evidence, git, whole, partial, source, context };
}

test('different snapshots share each file read and Git process of one evaluation, and the next one reads the files again', t => {
  // Arrange
  const f = rewrittenProject(t);
  const { withEvidenceComparisons, changedPaths, freshAll } = f.evidence;
  const { whole, partial, source: declared } = f;
  const originalRead = fs.readFileSync;
  const reads = new Map();
  t.after(() => { fs.readFileSync = originalRead; });
  fs.readFileSync = function (file, ...args) {
    if (path.dirname(String(file)) === f.root) reads.set(path.basename(file), (reads.get(path.basename(file)) ?? 0) + 1);
    return originalRead.call(this, file, ...args);
  };
  const compare = () => [changedPaths(f.root, whole), changedPaths(f.root, partial), changedPaths(f.root, whole), freshAll(f.root, [declared, whole])];
  f.git.commands.length = 0;

  // Act
  const shared = withEvidenceComparisons(compare);

  // Assert: one read for the raw bytes and one for the blob id of each file, one object-format query, one file list for both selections of
  // files, and one hash batch for each distinct set of changed files.
  assert.deepEqual(shared, [[], [], [], [true, true]]);
  assert.deepEqual(Object.fromEntries(reads), { 'source.txt': 2, 'context.txt': 2 });
  assert.deepEqual([...f.git.commands].sort(), ['hash-object --stdin-paths', 'hash-object --stdin-paths', 'ls-files', 'rev-parse']);
  assert.deepEqual(compare(), shared, 'the same comparisons without sharing give the same answers');
  fs.writeFileSync(path.join(f.root, 'source.txt'), 'later');
  fs.writeFileSync(path.join(f.root, 'added.txt'), 'added');
  assert.deepEqual(withEvidenceComparisons(compare), [['added.txt', 'source.txt'], ['added.txt', 'source.txt'], ['added.txt', 'source.txt'], [false, false]]);
});

test('unchanged spec inputs share the read of an inventory comparison and start no hash process, and an unreadable one has no answer', t => {
  // Arrange
  const f = rewrittenProject(t);
  const modulePath = require.resolve('../internal/runtime/applicability');
  const loaded = require.cache[modulePath];
  delete require.cache[modulePath];
  const { differences: compareInputs } = require(modulePath);
  const source = path.join(f.root, 'source.txt');
  const originalRead = fs.readFileSync;
  let reads = 0;
  t.after(() => {
    fs.readFileSync = originalRead;
    require.cache[modulePath] = loaded;
  });
  for (const name of ['source.txt', 'context.txt']) fs.writeFileSync(path.join(f.root, name), name + '\nsecond line\n');
  fs.readFileSync = function (file, ...args) {
    if (path.resolve(String(file)) === source) reads++;
    return originalRead.call(this, file, ...args);
  };
  f.git.commands.length = 0;

  // Act
  const compared = f.evidence.withEvidenceComparisons(() => [f.whole, f.source, structuredClone(f.source)].map(evidence => compareInputs(f.root, evidence)));

  // Assert
  assert.deepEqual(compared, [[], [], []]);
  assert.equal(reads, 1);
  assert.deepEqual(f.git.commands, ['ls-files']);
  fs.rmSync(source);
  assert.deepEqual(compareInputs(f.root, f.source), ['source.txt']);
  fs.mkdirSync(source);
  assert.equal(compareInputs(f.root, f.source), null);
});

test('a file that Git cannot hash changes no other answer of the evaluation, in any order of comparisons', t => {
  // Arrange: both files have recorded blob ids, then a line-ending rewrite changes only the bytes of one, and the filter of the other fails.
  const f = fixture(t);
  const { withEvidenceComparisons, changedPaths, fresh } = require('../internal/runtime/evidence');
  const git = (args, input) => childProcess.spawnSync('git', args, { cwd: f.root, windowsHide: true, encoding: 'utf8', input });
  const configure = (...args) => assert.equal(git(['config', ...args]).status, 0);
  fs.writeFileSync(path.join(f.root, '.gitattributes'), 'source.txt text eol=lf\ncontext.txt -text filter=failing\n');
  fs.writeFileSync(path.join(f.root, 'source.txt'), 'line\n');
  const whole = inventorySnapshot(f.root);
  const single = snapshot(f.root, ['source.txt']);
  assert.ok(whole.files.every(file => file.blob));
  fs.writeFileSync(path.join(f.root, 'source.txt'), 'line\r\n');
  fs.writeFileSync(path.join(f.root, 'context.txt'), 'edited context');
  configure('filter.failing.clean', 'exit 1');
  configure('filter.failing.required', 'true');
  const batch = git(['hash-object', '--stdin-paths'], 'context.txt\nsource.txt\n');
  assert.match(batch.stderr, /context[.]txt: clean filter 'failing' failed/);
  const broad = () => changedPaths(f.root, whole);
  const narrow = () => fresh(f.root, single);
  const separate = { broad: broad(), narrow: narrow() };

  // Act
  const broadFirst = withEvidenceComparisons(() => ({ broad: broad(), narrow: narrow() }));
  const narrowFirst = withEvidenceComparisons(() => ({ narrow: narrow(), broad: broad() }));

  // Assert
  assert.deepEqual(separate, { broad: ['context.txt', 'source.txt'], narrow: true });
  assert.deepEqual(broadFirst, separate);
  assert.deepEqual(narrowFirst, separate);
});

const batchedFiles = (args, options) => (args.includes('--stdin-paths') ? options.input.trim().split('\n') : []);

for (const [problem, answer] of [
  ['cannot complete', () => TIMED_OUT],
  // As when an optional filter gives up on one file and Git hashes the rest of the batch unfiltered.
  ['hashes without a filter', files => ({ status: 0, stdout: files.map(file => gitBlobId(file + '\r\nsecond line\r\n') + '\n').join('') })],
]) {
  test(`a batch that Git ${problem} neither changes nor takes the answer for one of its files alone`, t => {
    // Arrange: only a batch of both files has the problem.
    const f = rewrittenProject(t);
    const { withEvidenceComparisons, fresh, freshAll } = f.evidence;
    f.git.intercept = (args, options) => {
      const files = batchedFiles(args, options);
      return files.length > 1 ? answer(files) : undefined;
    };
    const narrow = () => [fresh(f.root, f.source), fresh(f.root, f.context)];
    const grouped = () => freshAll(f.root, [f.source, f.context]);
    const separate = { narrow: narrow(), grouped: grouped() };

    // Act
    const narrowFirst = withEvidenceComparisons(() => ({ narrow: narrow(), grouped: grouped() }));
    const groupedFirst = withEvidenceComparisons(() => ({ grouped: grouped(), narrow: narrow() }));

    // Assert
    assert.deepEqual(separate, { narrow: [true, true], grouped: [false, false] });
    assert.deepEqual(narrowFirst, separate);
    assert.deepEqual(groupedFirst, separate);
  });
}

for (const [failure, matches, result] of [
  ['an object-format query that times out', args => args[0] === 'rev-parse', TIMED_OUT],
  ['an object-format query that Git refuses', args => args[0] === 'rev-parse', { status: 128, stdout: '', stderr: 'fatal: unknown error occurred while reading the configuration files' }],
  ['a hash batch that times out', args => args.includes('--stdin-paths'), TIMED_OUT],
]) {
  test(`${failure} once decides no later comparison of the evaluation`, t => {
    // Arrange
    const f = rewrittenProject(t);
    const { withEvidenceComparisons, fresh } = f.evidence;
    const compare = () => {
      let failed = false;
      f.git.intercept = args => {
        if (failed || !matches(args)) return undefined;
        failed = true;
        return result;
      };
      return [fresh(f.root, f.source), fresh(f.root, f.source), fresh(f.root, f.context)];
    };
    const separate = compare();

    // Act
    const shared = withEvidenceComparisons(compare);

    // Assert
    assert.deepEqual(separate, [false, true, true]);
    assert.deepEqual(shared, separate);
  });
}

// The project of rewrittenProject with a clean filter that removes spaces from both files, so that their ids lie outside the ids of their
// own bytes and Git hashes each file separately after the batch.
function filteredProject(t) {
  const f = rewrittenProject(t);
  const configured = childProcess.spawnSync('git', ['config', 'filter.spaces.clean', "tr -d ' '"], { cwd: f.root, windowsHide: true });
  assert.equal(configured.status, 0);
  fs.writeFileSync(path.join(f.root, '.gitattributes'), 'source.txt -text filter=spaces\ncontext.txt -text filter=spaces\n');
  const names = ['source.txt', 'context.txt'];
  for (const name of names) fs.writeFileSync(path.join(f.root, name), 'a b\n');
  const [source, context] = names.map(name => f.evidence.snapshot(f.root, [name]));
  for (const name of names) fs.writeFileSync(path.join(f.root, name), 'a  b\n');
  return { ...f, source, context };
}

test('a file that Git could not hash separately leaves no part of that comparison to a later one', t => {
  // Arrange: the first comparison fails for source.txt, and the second one fails for context.txt.
  const f = filteredProject(t);
  const { withEvidenceComparisons, freshAll } = f.evidence;
  const compare = () => {
    const failing = ['--path=source.txt', '--path=context.txt'];
    f.git.intercept = args => {
      if (!args.includes(failing[0])) return undefined;
      failing.shift();
      return TIMED_OUT;
    };
    const grouped = () => freshAll(f.root, [f.source, f.context]);
    return [grouped(), grouped(), grouped()];
  };
  const separate = compare();

  // Act
  const shared = withEvidenceComparisons(compare);

  // Assert
  assert.deepEqual(separate, [[false, true], [true, false], [true, true]]);
  assert.deepEqual(shared, separate);
});

test('a file that cannot be read again after a failed batch leaves the other files of the next batch their ids', t => {
  // Arrange: the first batch times out after both files were read, and source.txt cannot be read again for its separate hash.
  const f = filteredProject(t);
  const { withEvidenceComparisons, freshAll } = f.evidence;
  const originalRead = fs.readFileSync;
  t.after(() => { fs.readFileSync = originalRead; });
  let failed = false;
  f.git.intercept = args => {
    if (failed || !args.includes('--stdin-paths')) return undefined;
    failed = true;
    fs.readFileSync = function (file, ...args) {
      if (path.basename(String(file)) === 'source.txt') throw Object.assign(new Error('locked'), { code: 'EBUSY' });
      return originalRead.call(this, file, ...args);
    };
    return TIMED_OUT;
  };
  const grouped = () => freshAll(f.root, [f.source, f.context]);

  // Act
  const results = withEvidenceComparisons(() => {
    const locked = [grouped(), grouped()];
    fs.readFileSync = originalRead;
    return [...locked, grouped()];
  });

  // Assert
  assert.deepEqual(results, [[false, false], [false, true], [true, true]]);
});

for (const [observation, observe] of [
  ['compared the bytes of', f => f.evidence.fresh(f.root, f.current)],
  ['asked Git about', f => f.evidence.fresh(f.root, f.source)],
]) {
  test(`a file that gets locked after the evaluation ${observation} it changes the answer for no other file`, t => {
    // Arrange: the lock stops reads by this process and by Git.
    const f = rewrittenProject(t);
    const { withEvidenceComparisons, changedPaths, freshAll } = f.evidence;
    f.current = f.evidence.snapshot(f.root, ['source.txt']);
    const original = { readFileSync: fs.readFileSync, openSync: fs.openSync };
    t.after(() => Object.assign(fs, original));
    const lock = () => {
      for (const name of Object.keys(original)) {
        fs[name] = function (file, ...args) {
          if (path.basename(String(file)) === 'source.txt') throw Object.assign(new Error('locked'), { code: 'EBUSY' });
          return original[name].call(this, file, ...args);
        };
      }
      f.git.intercept = (args, options) => (batchedFiles(args, options).includes('source.txt') ? { status: 128, stdout: '', stderr: 'fatal: could not open' } : undefined);
    };
    const compare = () => ({ grouped: freshAll(f.root, [f.source, f.context]), inventory: changedPaths(f.root, f.whole) });

    // Act
    const shared = withEvidenceComparisons(() => {
      const before = observe(f);
      lock();
      return { before, ...compare() };
    });

    // Assert
    assert.deepEqual(shared, { before: true, grouped: [false, true], inventory: null });
    assert.deepEqual(compare(), { grouped: [false, true], inventory: null }, 'the same comparisons without sharing give the same answers');
  });
}

test('an unreadable entry stays changed however many comparisons of one evaluation read it', t => {
  // Arrange
  const f = fixture(t);
  const { withEvidenceComparisons, changedPaths, freshAll } = require('../internal/runtime/evidence');
  const whole = inventorySnapshot(f.root);
  fs.unlinkSync(path.join(f.root, 'source.txt'));
  fs.mkdirSync(path.join(f.root, 'source.txt'));

  // Act
  const results = withEvidenceComparisons(() => [freshAll(f.root, [f.review.snapshot]), changedPaths(f.root, whole), changedPaths(f.root, whole), freshAll(f.root, [whole])]);

  // Assert
  assert.deepEqual(results, [[false], null, null, [false]]);
});

test('private-copy integrity accepts directory casing aliases but refuses duplicate identities and additions', t => {
  // Arrange
  const f = fixture(t);
  const { privateInputsCurrent, hash } = require('../internal/runtime/evidence');
  const directory = path.join(f.root, 'Docs');
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'a.md'), 'a');
  fs.writeFileSync(path.join(directory, 'b.md'), 'b');
  const inputs = inventorySnapshot(f.root);
  if (process.platform === 'win32') {
    const file = inputs.files.find(file => file.path === 'Docs/b.md');
    file.path = 'docs/b.md';
    inputs.digest = hash(JSON.stringify(inputs.files));
  }

  // Act and Assert
  assert.equal(privateInputsCurrent(f.root, inputs), false);
  // The fixture's .git directory is not part of a real private copy.
  fs.rmSync(path.join(f.root, '.git'), { recursive: true, force: true });
  assert.equal(privateInputsCurrent(f.root, inputs), true);
  const duplicate = structuredClone(inputs);
  duplicate.files.push({ ...duplicate.files.find(file => file.path === 'Docs/a.md') });
  duplicate.digest = hash(JSON.stringify(duplicate.files));
  assert.equal(privateInputsCurrent(f.root, duplicate), false);
  fs.writeFileSync(path.join(directory, 'added.md'), 'added');
  assert.equal(privateInputsCurrent(f.root, inputs), false);
});

test('an assessment without retained inputs permits only nonpreserving relevance answers', t => {
  // Arrange
  const f = fixture(t);
  const { resolveRelevance, validateRelevanceReport } = require('../internal/runtime/relevance');
  const state = { tasks: f.tasks, workers: [] };
  const requested = { requestId: f.review.requestId, taskIds: ['first'] };

  // Act and Assert
  for (const retainedInputs of [undefined, false]) {
    f.review.retainedInputs = retainedInputs;
    const relevance = resolveRelevance(f.root, state, f.owner, requested);
    assert.equal(relevance.originalInputsAvailable, false);
    assert.ok(relevance.originalInputsReason);
    for (const outcome of ['unresolved', 'reassess']) validateRelevanceReport({ status: 'complete', coverage: [], applicability: [{ id: 'first', outcome, evidence: 'Original source unavailable' }] }, { relevance });
    assert.throws(() => validateRelevanceReport({ status: 'complete', coverage: [], applicability: [{ id: 'first', outcome: 'preserve', evidence: 'Unsupported preservation' }] }, { relevance }), { code: 'missing-assessment-inputs' });
  }
});

test('shared cached original source remains usable without its original worker registration', t => {
  // Arrange
  const f = fixture(t);
  const { resolveRelevance } = require('../internal/runtime/relevance');
  const source = path.join(f.root, '.tmp', 'original');
  fs.mkdirSync(source, { recursive: true });
  for (const file of f.review.contextSnapshot.files) {
    if (file.sha256 === null) continue;
    const target = path.join(source, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(f.root, file.path), target);
  }
  Object.assign(f.review, require('../internal/runtime/review-inputs').retain(f.root, source, f.review.contextSnapshot));
  assert.equal(f.review.retainedInputs.kind, 'cache-v1');

  // Act
  const relevance = resolveRelevance(f.root, { tasks: f.tasks, workers: [] }, f.owner, { requestId: f.review.requestId, taskIds: ['first'] });

  // Assert
  assert.equal(relevance.originalInputsAvailable, true);
  assert.equal(relevance.originalInputsReason, null);
});

for (const outcome of ['preserve', 'reassess', 'unresolved']) {
  test('corrupt ' + outcome + ' decision evidence reports structural failure before original reversion', t => {
    // Arrange
    const f = fixture(t);
    const decision = f.decide({ first: outcome });
    decision.snapshot.digest = 'corrupt';

    // Act
    const result = f.current();

    // Assert
    assert.equal(result.status, 'structural-failure');
    assert.equal(result.current, false);
    assert.equal(result.changedPaths, null);
  });
}

test('decision comparison failures remain scoped and cannot be hidden by a later current answer', t => {
  // Arrange
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'source.txt'), 'later');
  const broken = f.decide({ first: 'preserve' }, { requestId: 'broken' });
  broken.contextSnapshot.digest = 'corrupt';
  f.decide({ first: 'preserve' }, { requestId: 'later-valid' });

  // Act and Assert
  assert.equal(f.current().status, 'structural-failure');
  assert.equal(f.current(f.tasks[1]).status, 'pending');
});

test('relevance report validation rejects malformed task bindings with a coded diagnosis', () => {
  // Arrange
  const { validateRelevanceReport } = require('../internal/runtime/relevance');
  const report = { status: 'complete', coverage: [], applicability: [{ id: 'task', outcome: 'unresolved', evidence: 'Missing input' }] };

  // Act and Assert
  for (const taskIds of [undefined, null, 'task', [], ['task', 'task'], [null], [' '], Array(1), ['task', ...Array(1)]]) {
    assert.throws(() => validateRelevanceReport(report, { relevance: { requestId: 'original', taskIds } }), { code: 'invalid-relevance' });
  }
});

test('historical preserved snapshots reject malformed task bindings without dereferencing them', t => {
  // Arrange
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'source.txt'), 'changed');
  const decision = f.decide({ first: 'preserve' });

  // Act and Assert
  for (const taskIds of [null, 17, 'first', [], ['first', 'first']]) {
    decision.relevance.taskIds = taskIds;
    assert.deepEqual(require('../internal/runtime/applicability').preservedSnapshots(f.review, f.owner, [f.tasks[0]], value => value), []);
  }
});

test('historical retained coverage requires the same unique decision selection as live coverage', t => {
  // Arrange
  const f = fixture(t);
  const { DIMENSIONS, commitmentsFor, historicalDischarge } = require('../internal/runtime/lifecycle');
  const task = f.tasks[0];
  Object.assign(task, { kind: 'lore', status: 'complete', checks: [], findings: [], requirementsRevision: 2 });
  Object.assign(f.review, { revision: 1, status: 'complete', strength: 'strong', independent: true, broad: true, coverageEvidence: 'Whole change', attributionVerified: true, dimensions: DIMENSIONS.code });
  task.agreement = { ...task.agreement, outcome: 'Amended accepted outcome' };
  task.reviews = f.owner.reviews;
  const preserving = f.decide({ first: 'preserve' }, { requestId: 'preserving', revision: 3, commitments: commitmentsFor([task]) });
  const state = { root: f.root, status: 'complete', tasks: [task], workers: [], closing: { retrospectiveEvidence: 'Recorded', triageEvidence: 'Recorded' } };
  assert.equal(historicalDischarge(state, () => true), true);
  const negative = { ...structuredClone(preserving), applicability: [{ id: 'first', outcome: 'reassess', evidence: 'Conflicting answer' }] };

  // Act and Assert
  for (const pair of [[preserving, negative], [negative, preserving]]) {
    task.reviews = [f.review, ...pair];
    assert.equal(historicalDischarge(state, () => true), false);
  }
  task.reviews = [f.review, preserving, { ...negative, requestId: 'tied' }];
  assert.equal(historicalDischarge(state, () => true), false);
});

test('missing declared spec inputs name restoration or revised-scope reassessment instead of relevance', t => {
  // Arrange
  const f = fixture(t);
  f.review.kind = 'spec';
  f.tasks[0].kind = 'spec';
  f.tasks[0].agreement.spec = 'source.txt';
  f.review.commitments.first.agreement = structuredClone(f.tasks[0].agreement);
  fs.unlinkSync(path.join(f.root, 'source.txt'));

  // Act
  const result = f.current();

  // Assert
  assert.equal(result.current, false);
  assert.deepEqual(result.missingPaths, ['source.txt']);
  assert.ok(result.next.includes('Restore'));
  assert.ok(result.next.includes('fresh assessment'));
  assert.equal(result.next.includes('resume or replace'), false);
  assert.throws(() => require('../internal/runtime/relevance').resolveRelevance(f.root, { tasks: f.tasks, workers: [] }, f.owner, { requestId: 'original', taskIds: ['first'] }), { code: 'missing-spec' });
});

test('missing spec diagnostics preserve a negative obligation and refresh after restoration', t => {
  // Arrange
  const f = fixture(t);
  const { commitmentsFor } = require('../internal/runtime/lifecycle');
  f.review.kind = 'spec';
  f.tasks[0].kind = 'spec';
  f.tasks[0].agreement.spec = 'source.txt';
  f.review.commitments.first.agreement = structuredClone(f.tasks[0].agreement);
  f.decide({ first: 'reassess' }, { kind: 'spec', commitments: commitmentsFor([f.tasks[0]]) });
  fs.unlinkSync(path.join(f.root, 'source.txt'));

  // Act and Assert
  const missing = f.current();
  assert.equal(missing.status, 'reassess');
  assert.equal(missing.current, false);
  assert.deepEqual(missing.missingPaths, ['source.txt']);
  fs.writeFileSync(path.join(f.root, 'source.txt'), 'original source');
  const restored = f.current();
  assert.equal(restored.status, 'reassess');
  assert.equal(restored.missingPaths, undefined);
});
