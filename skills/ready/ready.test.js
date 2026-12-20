#!/usr/bin/env node
'use strict';

// Fixture-based tests for ready.js. Run with: node ready.test.js
// No test framework; plain asserts with a tiny harness. Exit code 1 on
// any failure.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const {
  analyze,
  analyzeCatalog,
  stripStable,
  normalizeSliceName,
  splitTopLevelCommas,
  nodeKey,
  findCycles,
  groupCycleEdges,
  extractEntries,
  findRequires,
  parseSlices,
  findSlicesByNormalizedName,
  buildRegistry,
  EXCLUDED_SECTIONS,
  collectEntryEdges,
  createBreakoutLoader,
  readFileIfPresent,
  runCli,
  readInbox,
  readRunState,
  scanUnlinkedBacklogFiles,
  scanDependencyLines,
  scanBreakoutTargets,
  countCarriedFixes,
} = require('./ready.js');
const { analyzeBacklogLinks, extractLinks, headingAnchors, resolveLink } = require('../../internal/backlog-links.js');

let passed = 0;
const failures = [];

const SQLITE_WARNING = /\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\r?\n\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n/;

// A fixture project has no run stores or inbox, so the CLI's run state is empty and its inbox null, and it runs without an admitted
// context, so its release is development mode; the catalog adapter has none of these fields to compare.
function withoutCliFields(report) {
  const { runState, inbox, release, ...rest } = report;
  assert.deepStrictEqual(runState, { records: [], unavailable: [], notices: [], oldStore: null });
  assert.strictEqual(inbox, null);
  assert.deepStrictEqual(release, { mode: 'development' });

  return rest;
}

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (e) {
    failures.push(name);
    console.error(`FAIL - ${name}\n  ${e.message}`);
  }
}

function titles(arr) {
  return arr.map((x) => x.title);
}

function findByTitle(arr, title) {
  return arr.find((x) => x.title === title);
}

test('extractEntries ignores a fenced heading lookalike', () => {
  const parsed = extractEntries(`## Area
\`\`\`
### [Fake](features/fake.md)
\`\`\`
### [Real](features/real.md)`, []);

  assert.deepStrictEqual(parsed.entries.map((entry) => entry.title), ['Real'], 'fenced heading must not create an entry');
});

test('extractEntries recognizes only column-zero backlog entry tokens', () => {
  const features = extractEntries(`  ## Indented section
  ### [Indented parent](features/indented-parent.md)
##\tTabbed section
###\t[Tabbed entry](features/tabbed.md)
## Area
  ### [Indented entry](features/indented-entry.md)
### [Real](features/real.md)`, []);
  const quickWins = extractEntries(`## Area
* Star entry
+ Plus entry
  - Indented entry
- Real entry`, EXCLUDED_SECTIONS.QUICK_WINS, { bullets: true, noticeProse: true });

  assert.deepStrictEqual(features.entries.map((entry) => entry.title), ['Real']);
  assert.deepStrictEqual(quickWins.entries.map((entry) => entry.title), ['Real entry']);
});

test('extractEntries closes an active section at an outside-fence column-zero level-one heading', () => {
  const features = extractEntries(`## Area
### [Real](features/real.md)
# Appendix
### [Ghost](features/ghost.md)`, []);
  const fenced = extractEntries(`## Area
### [Real](features/real.md)
\`\`\`
# Fenced appendix
\`\`\`
### [Still real](features/still-real.md)`, []);
  const quickWins = extractEntries(`## Area
- Real entry
  continuation
# Appendix
- Ghost entry`, EXCLUDED_SECTIONS.QUICK_WINS, { bullets: true, noticeProse: true });

  assert.deepStrictEqual(features.entries.map((entry) => entry.title), ['Real']);
  assert.deepStrictEqual(fenced.entries.map((entry) => entry.title), ['Real', 'Still real']);
  assert.deepStrictEqual(quickWins.entries.map((entry) => entry.title), ['Real entry continuation']);
});

test('extractEntries ignores headings, Requires, and Slices labels inside every raw HTML block type', () => {
  const blocks = [
    '<script>\n# Phantom\n</script>',
    '<!--\n# Phantom\n-->',
    '<?\n# Phantom\n?>',
    '<!DOCTYPE\n# Phantom\n>',
    '<![CDATA[\n# Phantom\n]]>',
    '<div>\n# Phantom\n\n**Requires:** [Ghost](ghost.md)\n**Slices:**\n- Ghost\n',
    '<custom-tag>\n# Phantom\n\n**Requires:** [Ghost](ghost.md)\n**Slices:**\n- Ghost\n',
  ];

  for (const block of blocks) {
    const parsed = extractEntries(`## Active\n${block}\n### Real\nBody.\n`, [], { bullets: false, noticeProse: false });

    assert.deepEqual(parsed.entries.map((entry) => entry.title), ['Real']);
    assert.deepEqual(parsed.entries[0].bodyLines, ['Body.']);
  }
});

test('extractEntries resumes after blank-terminated HTML and keeps same-line closes local', () => {
  const parsed = extractEntries('## Active\n<div>\n# Phantom\n\n### Real\nBody.\n<script># Same line</script>\n### Later\nBody.\n', [], { bullets: false, noticeProse: false });

  assert.deepEqual(parsed.entries.map((entry) => entry.title), ['Real', 'Later']);
});

test('extractEntries does not mask inline HTML in ordinary entry text', () => {
  const parsed = extractEntries('## Active\n### Real\nText <span>inline</span>.\n', [], { bullets: false, noticeProse: false });

  assert.deepEqual(parsed.entries.map((entry) => entry.title), ['Real']);
  assert.deepEqual(parsed.entries[0].bodyLines, ['Text <span>inline</span>.']);
});

test('extractEntries preserves fenced and raw HTML body text while hiding structural labels', () => {
  const parsed = extractEntries('## Active\n### Real\n<div>\n**Requires:** [Ghost](ghost.md)\n**Slices:**\n- Ghost\n\n```md\n**Requires:** [Fenced](fenced.md)\n**Slices:**\n- Fenced\n```\nVisible body.\n', [], { bullets: false, noticeProse: false });

  assert.deepEqual(parsed.entries[0].bodyLines, [
    '<div>',
    '**Requires:** [Ghost](ghost.md)',
    '**Slices:**',
    '- Ghost',
    '',
    '```md',
    '**Requires:** [Fenced](fenced.md)',
    '**Slices:**',
    '- Fenced',
    '```',
    'Visible body.',
  ]);
  const result = analyze({ FEATURES: '## Active\n### Real\n<div>\n**Requires:** [Ghost](ghost.md)\n**Slices:**\n- Ghost\n\n```md\n**Requires:** [Fenced](fenced.md)\n**Slices:**\n- Fenced\n```\nVisible body.\n' });
  assert.equal(findByTitle(result.structuralErrors, 'Real')?.problem, 'missing **Requires:** line (silence is not the same as `none.`; the dependency review has not been done)');
  assert.ok(!result.ready.some((entry) => entry.title.includes('Real:')));
});

test('raw HTML and fenced prose still trigger a prose-only notice', () => {
  const parsed = extractEntries('## Area\n<div>\nprose in HTML\n\n```md\nprose in fence\n```\n', [], { bullets: false, noticeProse: true });

  assert.deepEqual(parsed.proseOnlySections, ['Area']);
});

test('Requires none stops before a following raw HTML block', () => {
  const result = analyze({ FEATURES: '## Active\n### [Ready](features/ready.md)\n**Requires:** none.\n<script>\nnot a dependency\n</script>\nLater prose.\n' });

  assert.ok(findByTitle(result.ready, 'Ready'));
});

test('Requires none stops before a following fenced block', () => {
  const result = analyze({ FEATURES: '## Active\n### [Ready](features/ready.md)\n**Requires:** none.\n```md\nnot a dependency\n```\nLater prose.\n' });

  assert.ok(findByTitle(result.ready, 'Ready'));
});

test('analyze keeps unambiguous fixture JSON byte-for-byte stable', () => {
  const output = JSON.stringify(analyze({ FEATURES: `## Area
### [Real](features/real.md)

**Requires:** none.
` }));

  assert.strictEqual(output, '{"indexes":{"found":["FEATURES.md"],"missing":["QUICK_WINS.md","BUGS.md","PATTERNS.md"]},"ready":[{"index":"FEATURES.md","title":"Real","excerpt":""}],"blocked":[],"external":[],"exploring":[],"structuralErrors":[],"notices":[],"breakoutTargets":[{"index":"FEATURES.md","title":"Real","target":"features/real.md"}]}');
});

test('analyzeCatalog reproduces CLI JSON from exact catalog records and uses predicted contents without filesystem access', () => {
  const items = [
    { target: 'features/beta.md', contents: '# Beta\n' },
    { target: 'FEATURES.md', contents: `## Area
### [Alpha](features/alpha.md)

**Requires:** none.

### [Beta](features/beta.md)

**Requires:** [Alpha](features/alpha.md).

### [Missing](features/missing.md)

**Requires:** none.
` },
    { target: 'features/alpha.md', contents: '# Alpha\n' },
  ];
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-catalog-test-${process.pid}`);
  const backlogDir = path.join(tmpRoot, '.nightshift');
  fs.mkdirSync(path.join(backlogDir, 'features'), { recursive: true });
  try {
    for (const item of items) {
      fs.writeFileSync(path.join(backlogDir, item.target), item.contents);
    }
    const cli = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'ready.js'), '--development', tmpRoot], { encoding: 'utf8' }));
    const readFileSync = fs.readFileSync;
    let catalog;
    try {
      fs.readFileSync = () => {
        throw new Error('analyzeCatalog must not read the filesystem');
      };
      catalog = analyzeCatalog(items);
    } finally {
      fs.readFileSync = readFileSync;
    }

    const { evidence, ...publicCatalog } = catalog;
    assert.deepStrictEqual(publicCatalog, withoutCliFields(cli));
    assert.deepStrictEqual(evidence, {
      structuralErrors: [],
      notices: [{ kind: 'notices', ordinal: 0, evidencePaths: ['FEATURES.md'] }],
      legacyHistory: [],
    });
    assert.deepStrictEqual(catalog.ready.map((entry) => entry.title), ['Alpha', 'Missing']);
    assert.deepStrictEqual(catalog.blocked.map((entry) => entry.title), ['Beta']);
    assert.ok(catalog.notices.some((notice) => notice.includes('features/missing.md')));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('the CLI reads a legacy .claude directory as the backlog root and names the directory it looked for', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-legacy-${process.pid}`);
  const legacyDir = path.join(tmpRoot, '.claude');
  fs.mkdirSync(path.join(legacyDir, 'features'), { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'FEATURES.md'), '## Area\n\n### [Alpha](features/alpha.md)\n\n**Requires:** none.\n');
  fs.writeFileSync(path.join(legacyDir, 'features', 'alpha.md'), '# Alpha\n\n**Requires:** none.\n');
  const run = (target) => spawnSync(process.execPath, [path.join(__dirname, 'ready.js'), '--development', target], { encoding: 'utf8' });
  try {
    const legacy = run(legacyDir);
    assert.strictEqual(legacy.status, 0);
    const report = JSON.parse(legacy.stdout);
    assert.deepStrictEqual(report.indexes.found, ['FEATURES.md']);
    assert.deepStrictEqual(report.structuralErrors.map((entry) => entry.title), ['Alpha']);
    const missing = run(tmpRoot);
    assert.strictEqual(missing.status, 1);
    assert.match(JSON.parse(missing.stdout).error, /^no \.nightshift directory found at .*; run \/nightshift:init-backlog to scaffold the four-index layout$/);
    const absent = run(path.join(tmpRoot, 'elsewhere', '.claude'));
    assert.strictEqual(absent.status, 1);
    assert.match(JSON.parse(absent.stdout).error, /^no \.claude directory found at [^;]*$/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('a run overview that fails is reported as the run state error, not as an empty run state', () => {
  const runOverview = require('../../internal/runtime/run-overview.js');
  const original = runOverview.overview;
  runOverview.overview = () => {
    throw new Error('fixture overview failure');
  };
  try {
    assert.deepStrictEqual(readRunState(__dirname, null), { error: 'fixture overview failure' });
  } finally {
    runOverview.overview = original;
  }
});

test('the CLI passes its admitted context and canonical project root to the run overview and reports its result', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-run-state-${process.pid}`);
  const runOverview = require('../../internal/runtime/run-overview.js');
  const original = runOverview.overview;
  const write = process.stdout.write;
  const calls = [];
  let output = '';
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.mkdirSync(path.join(tmpRoot, '.nightshift'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, '.nightshift', 'QUICK_WINS.md'), '# Quick wins\n\n## Current\n\n### Tidy\n\nA tidy-up.\n');
  const context = { host: 'claude', session: 'fixture-session' };
  const canonicalRoot = fs.realpathSync.native(tmpRoot);
  runOverview.overview = (root, options) => {
    calls.push({ root, options });
    return { records: [], unavailable: [{ store: 'review', code: 'run-overview-busy', message: 'fixture' }], notices: [], oldStore: null };
  };
  try {
    process.stdout.write = (chunk) => { output += chunk; return true; };
    runCli(path.join(tmpRoot, '.nightshift'), { context });
  } finally {
    process.stdout.write = write;
    runOverview.overview = original;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].root, canonicalRoot);
  assert.deepStrictEqual(calls[0].options, { context });
  assert.deepStrictEqual(JSON.parse(output).runState.unavailable, [{ store: 'review', code: 'run-overview-busy', message: 'fixture' }]);
  assert.deepStrictEqual(JSON.parse(output).release, { mode: 'bound', version: null });
});

test('the inbox listing is null when absent and lists nothing for an empty inbox or one holding only its .gitignore', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-inbox-empty-${process.pid}`);
  const backlogDir = path.join(tmpRoot, '.nightshift');
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.mkdirSync(backlogDir, { recursive: true });
  try {
    assert.strictEqual(readInbox(backlogDir), null);
    fs.mkdirSync(path.join(backlogDir, 'inbox'));
    assert.deepStrictEqual(readInbox(backlogDir), { reports: [], others: [] });
    fs.writeFileSync(path.join(backlogDir, 'inbox', '.gitignore'), '*\r\n');
    assert.deepStrictEqual(readInbox(backlogDir), { reports: [], others: [] });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('the inbox listing separates Markdown reports from every other entry and reaches the CLI report', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-inbox-entries-${process.pid}`);
  const backlogDir = path.join(tmpRoot, '.nightshift');
  const inbox = path.join(backlogDir, 'inbox');
  const write = process.stdout.write;
  let output = '';
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.mkdirSync(path.join(inbox, 'attachments'), { recursive: true });
  fs.writeFileSync(path.join(backlogDir, 'QUICK_WINS.md'), '# Quick wins\n\n## Current\n\n### Tidy\n\nA tidy-up.\n');
  fs.writeFileSync(path.join(inbox, '2026-12-12-b-report.md'), '# B\n');
  fs.writeFileSync(path.join(inbox, '2026-12-11-a-report.MD'), '# A\n');
  fs.writeFileSync(path.join(inbox, 'notes.txt'), 'notes\n');
  fs.writeFileSync(path.join(inbox, '.gitignore'), '*\r\n');
  try {
    const expected = { reports: ['2026-12-12-b-report.md'], others: ['2026-12-11-a-report.MD', 'attachments', 'notes.txt'] };
    assert.deepStrictEqual(readInbox(backlogDir), expected);
    process.stdout.write = (chunk) => { output += chunk; return true; };
    runCli(backlogDir);
    process.stdout.write = write;
    const report = JSON.parse(output);
    assert.deepStrictEqual(report.inbox, expected);
    assert.ok(![...report.notices, ...report.structuralErrors.map((entry) => JSON.stringify(entry))].some((text) => /inbox|report\.md/i.test(text)));
  } finally {
    process.stdout.write = write;
    process.exitCode = undefined;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('an inbox that cannot be read gives an error, not an empty listing', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-inbox-unreadable-${process.pid}`);
  const backlogDir = path.join(tmpRoot, '.nightshift');
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.mkdirSync(backlogDir, { recursive: true });
  fs.writeFileSync(path.join(backlogDir, 'inbox'), 'not a folder\n');
  const original = fs.readdirSync;
  try {
    assert.match(readInbox(backlogDir).error, /is not a directory$/);
    fs.rmSync(path.join(backlogDir, 'inbox'));
    fs.mkdirSync(path.join(backlogDir, 'inbox'));
    fs.readdirSync = () => { throw Object.assign(new Error('EACCES: permission denied, scandir'), { code: 'EACCES' }); };
    assert.deepStrictEqual(readInbox(backlogDir), { error: 'EACCES: permission denied, scandir' });
  } finally {
    fs.readdirSync = original;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('the CLI reports the version of the release its admitted context is bound to', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-release-${process.pid}`);
  const write = process.stdout.write;
  let output = '';
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.mkdirSync(path.join(tmpRoot, '.nightshift'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, '.nightshift', 'QUICK_WINS.md'), '# Quick wins\n\n## Current\n\n### Tidy\n\nA tidy-up.\n');
  try {
    process.stdout.write = (chunk) => { output += chunk; return true; };
    runCli(path.join(tmpRoot, '.nightshift'), { context: { host: 'claude', session: 'fixture-session', identity: `3.3.25-${'a'.repeat(64)}` } });
  } finally {
    process.stdout.write = write;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  assert.deepStrictEqual(JSON.parse(output).release, { mode: 'bound', version: '3.3.25' });
});

test('--check keeps the report and exits 1 unless the parse is clean', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-check-${process.pid}`);
  const backlogDir = path.join(tmpRoot, '.nightshift');
  const cleanBacklog = {
    'FEATURES.md': '# Features\n\n## Area\n\n### [Alpha](features/alpha.md)\n\nAlpha feature.\n\n**Requires:** none.\n',
    'features/alpha.md': '# Alpha\n\nAlpha record.\n',
    'BUGS.md': '# Bugs\n\n## Current\n\n### Crash\n\nA crash.\n\n**Requires:** none.\n',
    'QUICK_WINS.md': '# Quick wins\n\n## Current\n\n### Tidy\n\nA tidy-up.\n',
    'PATTERNS.md': '# Patterns\n',
  };
  const writeBacklog = (files) => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.mkdirSync(path.join(backlogDir, 'features'), { recursive: true });
    for (const [target, contents] of Object.entries(files)) {
      if (contents !== null) fs.writeFileSync(path.join(backlogDir, target), contents);
    }
  };
  const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, 'ready.js'), ...args], { encoding: 'utf8' });
  const assertBothModes = (expectedCheckStatus, inspect) => {
    const plain = run('--development', tmpRoot);
    const checked = run('--development', tmpRoot, '--check');
    assert.strictEqual(plain.status, 0, 'without --check the parser keeps exiting 0 after assessing the backlog');
    assert.strictEqual(checked.status, expectedCheckStatus);
    assert.strictEqual(checked.stdout, plain.stdout, '--check must not change the report');
    inspect(JSON.parse(checked.stdout));
  };
  try {
    writeBacklog(cleanBacklog);
    assertBothModes(0, (report) => {
      assert.deepStrictEqual([report.structuralErrors, report.notices, report.indexes.missing], [[], [], []]);
    });
    for (const args of [['--check', '--development', tmpRoot], ['--development', '--check', tmpRoot]]) {
      assert.strictEqual(run(...args).status, 0, `the flag is accepted in position ${args.indexOf('--check')}`);
    }

    writeBacklog({ ...cleanBacklog, 'BUGS.md': '# Bugs\n\n## Current\n\n### Crash\n\nA crash.\n' });
    assertBothModes(1, (report) => {
      assert.deepStrictEqual(report.structuralErrors.map((error) => error.title), ['Crash']);
      assert.deepStrictEqual([report.notices, report.indexes.missing], [[], []]);
    });
    assert.strictEqual(run('--check', '--development', tmpRoot).status, 1, 'a leading flag still fails an unclean parse');

    writeBacklog({ ...cleanBacklog, 'features/alpha.md': null });
    assertBothModes(1, (report) => {
      assert.ok(report.notices.length > 0 && report.notices.every((notice) => notice.includes('features/alpha.md')), JSON.stringify(report.notices));
      assert.deepStrictEqual([report.structuralErrors, report.indexes.missing], [[], []]);
    });

    writeBacklog({ ...cleanBacklog, 'PATTERNS.md': null });
    assertBothModes(1, (report) => {
      assert.deepStrictEqual([report.structuralErrors, report.notices, report.indexes.missing], [[], [], ['PATTERNS.md']]);
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('analyzeCatalog carries parser-owned structural, breakout, cycle, and notice evidence', () => {
  const features = `## Area
### [Bad](features/bad.md)

### [Cycle A](features/a.md)

**Requires:** [Cycle B](features/b.md).

### [Cycle B](features/b.md)

**Requires:** [Cycle A](features/a.md).

### [Missing](features/missing.md)

**Requires:** none.
`;
  const result = analyzeCatalog([
    { target: 'FEATURES.md', contents: features },
    { target: 'features/a.md', contents: '# Cycle A\n' },
    { target: 'features/b.md', contents: '# Cycle B\n' },
    { target: 'features/bad.md', contents: '# Bad\n\n**Requires:** none.\n' },
  ]);

  assert.deepStrictEqual(result.evidence.structuralErrors, [
    { kind: 'structuralErrors', ordinal: 0, evidencePaths: ['FEATURES.md'] },
    { kind: 'structuralErrors', ordinal: 1, evidencePaths: ['FEATURES.md', 'features/a.md', 'features/b.md'] },
    { kind: 'structuralErrors', ordinal: 2, evidencePaths: ['FEATURES.md', 'features/bad.md'] },
  ]);
  assert.deepStrictEqual(result.evidence.notices, [
    { kind: 'notices', ordinal: 0, evidencePaths: ['FEATURES.md'] },
  ]);
  assert.ok(!Object.hasOwn(result, 'breakoutTargets'));
});

test('countCarriedFixes counts column-0 bullets under level-two Carried fixes headings only', () => {
  const record = `# Alpha

## Direction

- Not a carried fix.

## Carried fixes

- Drops quoted phrases in formatQuery; the tokenizer must keep them; [evidence](../reports/a.md).
* Second fix, star bullet.
+ Third fix, plus bullet.
  - A nested bullet is detail, not a fix.
Continuation text is not a fix.
- - -

### Detail under the section

- Fourth fix, still in the section.

~~~md
- A fenced bullet is not a fix.
~~~

<div>
- A raw HTML bullet is not a fix.
</div>

## carried Fixes ##

- Fifth fix, in a second section whose heading has a closing sequence.

## Later

### Carried fixes

- A level-three heading opens no section.
`;

  assert.strictEqual(countCarriedFixes(record), 5);
  assert.strictEqual(countCarriedFixes('# Plain\n'), 0);
  assert.strictEqual(countCarriedFixes(`# Empty

## Carried fixes

Nothing carried yet.
`), 0);
});

const CARRIED_FIXES_BACKLOG = [
  { target: 'FEATURES.md', contents: `# Features

## Area

### [Alpha](features/alpha.md)

**Requires:** none.

### [Plain](features/plain.md)

**Requires:** none.

### [Blocked](features/blocked.md)

**Requires:** [Alpha](features/alpha.md).

### [Sliced](features/sliced.md)

**Slices:**

- ~~MVP. Core.~~ (Shipped.)
- **Paging.** Adds paging.
- **Sorting.** Adds sorting.

**Requires:** none.

## Exploring

### [Draft](features/draft.md)

A draft that would rewrite the renderer.

### [Quiet draft](features/quiet.md)

A draft without fixes.
` },
  { target: 'BUGS.md', contents: `# Bugs

## Current

### [Crash](bugs/crash.md)

**Requires:** none.
` },
  { target: 'QUICK_WINS.md', contents: `# Quick wins

## Current

### Tidy

A tidy-up.
` },
  { target: 'PATTERNS.md', contents: '# Patterns\n' },
  { target: 'features/alpha.md', contents: `# Alpha

## Carried fixes

- One.
- Two.
` },
  { target: 'features/plain.md', contents: '# Plain\n' },
  { target: 'features/blocked.md', contents: `# Blocked

## Carried fixes

- One.
` },
  { target: 'features/sliced.md', contents: `# Sliced

## Carried fixes

- One.
` },
  { target: 'features/draft.md', contents: `# Draft

## Carried fixes

- One.
- Two.
- Three.
` },
  { target: 'features/quiet.md', contents: '# Quiet draft\n' },
  { target: 'bugs/crash.md', contents: `# Crash

## Carried fixes

- One.
` },
];

test('ready feature units carry their record\'s carried-fix count and an Exploring draft carrying fixes draws a notice', () => {
  const result = analyzeCatalog(CARRIED_FIXES_BACKLOG);

  assert.deepStrictEqual(result.ready.map(({ title, carriedFixes }) => [title, carriedFixes]), [
    ['Tidy', undefined],
    ['Alpha', 2],
    ['Plain', undefined],
    ['[Sliced: Paging]', 1],
    ['[Sliced: Sorting]', 1],
    ['Crash', undefined],
  ]);
  assert.ok(result.ready.filter((unit) => unit.carriedFixes === undefined).every((unit) => !Object.hasOwn(unit, 'carriedFixes')), 'a zero count is absent, not written');
  assert.deepStrictEqual(result.blocked.map(({ title, carriedFixes }) => [title, carriedFixes]), [['Blocked', undefined]]);
  assert.deepStrictEqual(result.exploring.map((draft) => [draft.title, Object.hasOwn(draft, 'carriedFixes')]), [['Draft', false], ['Quiet draft', false]]);
  assert.strictEqual(result.notices.length, 1, JSON.stringify(result.notices));
  assert.match(result.notices[0], /^FEATURES\.md Exploring draft "Draft" has a record \(features\/draft\.md\) carrying 3 fixes; an Exploring draft cannot carry fixes/);
  assert.deepStrictEqual(result.evidence.notices, [{ kind: 'notices', ordinal: 0, evidencePaths: ['FEATURES.md', 'features/draft.md'] }]);
  assert.deepStrictEqual(result.structuralErrors, []);
});

test('the CLI reports carried fixes like analyzeCatalog, and only the draft notice fails --check', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-carried-fixes-${process.pid}`);
  const backlogDir = path.join(tmpRoot, '.nightshift');
  const writeBacklog = (items) => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    for (const item of items) {
      fs.mkdirSync(path.dirname(path.join(backlogDir, item.target)), { recursive: true });
      fs.writeFileSync(path.join(backlogDir, item.target), item.contents);
    }
  };
  const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, 'ready.js'), '--development', ...args, tmpRoot], { encoding: 'utf8' });
  try {
    writeBacklog(CARRIED_FIXES_BACKLOG);
    const { evidence, ...catalog } = analyzeCatalog(CARRIED_FIXES_BACKLOG);
    const checked = run('--check');
    assert.strictEqual(checked.status, 1);
    assert.deepStrictEqual(withoutCliFields(JSON.parse(checked.stdout)), catalog);

    const withoutDraftFixes = CARRIED_FIXES_BACKLOG.map((item) => item.target === 'features/draft.md' ? { ...item, contents: '# Draft\n' } : item);
    writeBacklog(withoutDraftFixes);
    const clean = run('--check');
    assert.strictEqual(clean.status, 0, clean.stdout);
    const report = JSON.parse(clean.stdout);
    assert.deepStrictEqual(report.notices, []);
    assert.strictEqual(findByTitle(report.ready, 'Alpha').carriedFixes, 2, 'a carried-fix count alone keeps the parse clean');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('analyzeCatalog preserves recursively discovered nested catalog identities in evidence', () => {
  const result = analyzeCatalog([
    { target: 'FEATURES.md', contents: `## Area
### [Nested](features/deep/nested.md)

**Requires:** none.
` },
    { target: 'features/deep/nested.md', contents: '# Nested\n\n**Requires:** none.\nwrapped\n' },
    { target: 'features/deep/unlinked.md', contents: '# Unlinked\nFirst\nSecond\n' },
  ]);

  assert.deepStrictEqual(result.evidence.structuralErrors, [
    { kind: 'structuralErrors', ordinal: 0, evidencePaths: ['FEATURES.md', 'features/deep/nested.md'] },
  ]);
  assert.deepStrictEqual(result.evidence.notices, [
    { kind: 'notices', ordinal: 0, evidencePaths: ['features/deep/nested.md'] },
    { kind: 'notices', ordinal: 1, evidencePaths: ['features/deep/unlinked.md'] },
    { kind: 'notices', ordinal: 2, evidencePaths: ['features/deep/unlinked.md'] },
  ]);
  assert.match(result.notices[2], /^1 backlog record is not reachable by links from any backlog index: features\/deep\/unlinked\.md;/);
});

test('analyzeCatalog requires whitespace before an ATX trailing closure', () => {
  const result = analyzeCatalog([
    { target: 'QUICK_WINS.md', contents: '## Implemented#\n\n- Not a legacy section.\n' },
    { target: 'FEATURES.md', contents: '## Implemented #\n\n- Legacy section.\n' },
    { target: 'BUGS.md', contents: '## Fixed #\n\n- Legacy bug.\n' },
  ]);

  assert.deepStrictEqual(result.evidence.legacyHistory, [
    { indexPath: '.nightshift/BUGS.md', historyPath: '.nightshift/BUGS_HISTORY.md' },
    { indexPath: '.nightshift/FEATURES.md', historyPath: '.nightshift/FEATURES_HISTORY.md' },
  ]);
});

test('analyzeCatalog evidence uses only exact catalog identities', () => {
  const missing = analyzeCatalog([
    { target: 'FEATURES.md', contents: `## Area
### [Missing](features/missing.md)

**Requires:** none.
` },
  ]);
  assert.deepStrictEqual(missing.evidence.notices, [
    { kind: 'notices', ordinal: 0, evidencePaths: ['FEATURES.md'] },
  ]);

  // A malformed breakout link is the entry's own defect: it surfaces as the
  // broken-link notice whose evidence carries only the exact catalog identity
  // of the index file, never the malformed target itself.
  for (const target of [
    'features\\alpha.md',
    'features/foo:bar.md',
    'features/foo?.md',
    'features/./alpha.md',
    'features/deep/../alpha.md',
    'features//alpha.md',
  ]) {
    const malformed = analyzeCatalog([
      { target: 'FEATURES.md', contents: `## Area
### [Malformed](${target})

**Requires:** none.
` },
    ]);
    assert.deepStrictEqual(malformed.notices, [
      `FEATURES.md entry "Malformed" links to ${target}, which does not exist; remove the broken link or create the file (its Requires line still resolves normally)`,
    ], target);
    assert.deepStrictEqual(malformed.evidence.notices, [
      { kind: 'notices', ordinal: 0, evidencePaths: ['FEATURES.md'] },
    ], target);
  }
});

test('analyzeCatalog reports only populated unmasked legacy sections when history is missing', () => {
  const result = analyzeCatalog([
    { target: 'QUICK_WINS.md', contents: '## Implemented\n\n- Shipped.\n' },
    { target: 'FEATURES.md', contents: '## Implemented\n\n<!-- populated -->\n\n## Area\n' },
    { target: 'BUGS.md', contents: '## Fixed\n\n```markdown\nold\n```\n' },
    { target: 'QUICK_WINS_HISTORY.md', contents: '# Existing history\n' },
  ]);

  assert.deepStrictEqual(result.evidence.legacyHistory, [
    { indexPath: '.nightshift/BUGS.md', historyPath: '.nightshift/BUGS_HISTORY.md' },
    { indexPath: '.nightshift/FEATURES.md', historyPath: '.nightshift/FEATURES_HISTORY.md' },
  ]);
});

test('legacy history evidence shares excluded-section case and period normalization', () => {
  const result = analyzeCatalog([
    { target: 'FEATURES.md', contents: '## implemented.\n\n### Shipped feature\n' },
    { target: 'BUGS.md', contents: '## FIXED.\n\n### Fixed bug\n' },
  ]);

  assert.deepStrictEqual(result.evidence.legacyHistory, [
    { indexPath: '.nightshift/BUGS.md', historyPath: '.nightshift/BUGS_HISTORY.md' },
    { indexPath: '.nightshift/FEATURES.md', historyPath: '.nightshift/FEATURES_HISTORY.md' },
  ]);
});

test('analyzeCatalog ignores bare, whitespace-only, wrong-pairing, and masked legacy headings', () => {
  const result = analyzeCatalog([
    { target: 'QUICK_WINS.md', contents: '## Implemented\n\n## Area\n' },
    { target: 'FEATURES.md', contents: '## Fixed\n\n- Wrong pairing.\n\n## Area\n' },
    { target: 'BUGS.md', contents: '```markdown\n## Fixed\n\n- Masked.\n```\n' },
    { target: 'FEATURES_HISTORY.md', contents: '# Existing\n' },
    { target: 'BUGS_HISTORY.md', contents: '# Existing\n' },
  ]);

  assert.deepStrictEqual(result.evidence.legacyHistory, []);
});

test('analyzeCatalog rejects duplicate, out-of-scope, and non-portable catalog targets with TypeError', () => {
  const contents = '# Features\n';

  assert.throws(() => analyzeCatalog([{ target: 'FEATURES.md', contents }, { target: 'FEATURES.md', contents }]), TypeError);
  assert.throws(() => analyzeCatalog([{ target: '../FEATURES.md', contents }]), TypeError);
  assert.throws(() => analyzeCatalog([{ target: 'features\\alpha.md', contents }]), TypeError);
  assert.throws(() => analyzeCatalog([{ target: 'plans/stale.md', contents }]), TypeError);
  assert.throws(() => analyzeCatalog([{ target: 'AGENTS.md', contents }]), TypeError);
  assert.throws(() => analyzeCatalog([{ target: 'features/foo:bar.md', contents }]), TypeError);
  assert.throws(() => analyzeCatalog([{ target: 'features/foo?.md', contents }]), TypeError);
  assert.throws(() => analyzeCatalog([{ target: 'features/CON.md', contents }]), TypeError);
});

test('analyzeCatalog rejects control characters, trailing dot/space components, and malformed item shapes with TypeError', () => {
  const contents = '# Features\n';

  assert.throws(() => analyzeCatalog([{ target: `features/foo${String.fromCharCode(1)}bar.md`, contents }]), TypeError);
  assert.throws(() => analyzeCatalog([{ target: 'features/sub./file.md', contents }]), TypeError);
  assert.throws(() => analyzeCatalog([{ target: 'features/sub /file.md', contents }]), TypeError);
  assert.throws(() => analyzeCatalog('FEATURES.md'), TypeError);
  assert.throws(() => analyzeCatalog([{ target: 'FEATURES.md', contents, extra: 1 }]), TypeError);
  assert.throws(() => analyzeCatalog([{ target: 'FEATURES.md', contents: 123 }]), TypeError);
});

test('ready structural parsing ignores fenced lookalikes and unclosed fences', () => {
  const fenced = `## Area
### [Parent](features/parent.md)

\`\`\`markdown
### [Fake](features/fake.md)
- Fake work unit
**Requires:** [Fake](features/fake.md)
**Slices:**
- **MVP - Fake slice.**
  **Requires:** [Fake](features/fake.md)
\`\`\`not-a-closer
### [Still fake](features/still-fake.md)
`;
  const unclosed = `## Area
### [Real](features/real.md)

**Requires:** none.

\`\`\`
### [Hidden](features/hidden.md)
**Requires:** [Real](features/real.md)
`;
  const fencedResult = analyze({ FEATURES: fenced });
  const unclosedResult = analyze({ FEATURES: unclosed });

  assert.deepStrictEqual(fencedResult.ready.map((entry) => entry.title), []);
  assert.deepStrictEqual(fencedResult.structuralErrors.map((entry) => entry.title), ['Parent']);
  assert.match(fencedResult.structuralErrors[0].problem, /missing \*\*Requires:\*\* line/);
  assert.deepStrictEqual(fencedResult.blocked, []);
  assert.deepStrictEqual(unclosedResult.ready.map((entry) => entry.title), ['Real']);
  assert.deepStrictEqual(unclosedResult.blocked, []);
});

test('Requires ignores a following fenced fake declaration and its opener', () => {
  const result = analyze({ FEATURES: `## Area
### [Real](features/real.md)

**Requires:** none.
\`\`\`
**Requires:** outside system approval
\`\`\`
` });

  assert.deepStrictEqual(result.ready.map((entry) => entry.title), ['Real']);
  assert.deepStrictEqual(result.external, []);
});

test('Slices skips a fenced fake bullet and resumes at a real outside-fence slice', () => {
  const slices = parseSlices([
    '**Slices:**',
    '\`\`\`',
    '- **MVP - Fake slice.**',
    '\`\`\`',
    '- **MVP - Real slice.**',
  ]);

  assert.deepStrictEqual(slices.map((slice) => slice.declaration), ['- **MVP - Real slice.**']);
});

test('parseSlices preserves colliding declarations and finds every normalized match', () => {
  const slices = parseSlices([
    '**Slices:**',
    '- **MVP - Shared work.**',
    '- **Continuation - Shared work.**',
  ]);

  assert.deepStrictEqual(slices.map((slice) => slice.declaration), ['- **MVP - Shared work.**', '- **Continuation - Shared work.**']);
  assert.deepStrictEqual(findSlicesByNormalizedName(slices, 'shared work').map((slice) => slice.declaration), ['- **MVP - Shared work.**', '- **Continuation - Shared work.**']);
});

test('colliding slice dependency suffix is structural ambiguity', () => {
  const result = analyze({ FEATURES: `## Area
### [Parent](features/parent.md)

**Requires:** none.

**Slices:**
- **MVP - Shared work.**
- **Continuation - Shared work.**

### [Child](features/child.md)

**Requires:** [Parent: Shared work](features/parent.md).
` });

  assert.match(findByTitle(result.structuralErrors, 'Child').problem, /matches multiple bullets/);
});

test('registry indexes each parent slice name once across qualified references', () => {
  const sliceCount = 100;
  let nameReads = 0;
  const slices = Array.from({ length: sliceCount }, (_, index) => {
    const slice = { displayName: `Slice ${index}`, struck: false };
    Object.defineProperty(slice, 'name', {
      enumerable: true,
      get() {
        nameReads += 1;

        return `slice ${index}`;
      },
    });

    return slice;
  });
  const records = [
    { index: 'FEATURES.md', entry: { dependencyProblems: [], requiresContent: 'none.', selfTarget: 'features/parent.md', slices, title: 'Parent' } },
    {
      index: 'FEATURES.md',
      entry: {
        dependencyProblems: [],
        requiresContent: Array.from({ length: sliceCount }, (_, index) => `[Parent: Slice ${index}](features/parent.md)`).join(', '),
        selfTarget: 'features/dependent.md',
        slices: [],
        title: 'Dependent',
      },
    },
  ];
  const registry = buildRegistry(records);
  const edges = collectEntryEdges(records, registry);

  assert.strictEqual(nameReads, sliceCount);
  assert.strictEqual(edges.length, sliceCount);
});

// ---------- fixtures ----------

const QUICK_WINS = `# Quick wins

Intro prose.

## Extractions

### Shared helper extraction

Dedupe the path-joining helper across the three scripts.

## Misc

- **Rename the thing.** Quick rename across call sites.

## Wrapped title

- **A title that wraps
  onto the next line.** Description after title.

## Loose notes

A paragraph-style item that is neither a bullet nor a heading.

## History

Pointer prose.
`;

const FEATURES = `# Features

Intro prose.

## Requires lines

Convention prose that must not produce entries or notices.

## Slicing

More convention prose.

## Progression

### [Alpha](features/alpha.md)

Core engine for the thing.

**Requires:** none.

### [Beta](features/beta.md)

Depends on alpha, an external, and a quick win.

**Requires:** [Alpha](features/alpha.md),
[shared helper extraction](QUICK_WINS.md#shared-helper-extraction).
**External:** vendor SDK
support for streaming.

### [Gamma](features/gamma.md)

Missing requires line entirely.

### [Delta](features/delta.md)

Sliced feature, MVP struck.

**Slices:**

- ~~MVP \u2014 floating-reference core.~~ (Shipped \u2014 see FEATURES_HISTORY.md.)
- **Re-anchor events.** Manual UI re-anchor plumbing.
- **Late-join replay.** Pull endpoint.
  **Requires:** [Delta: re-anchor events](features/delta.md).
- **\`RepertoireSource\`.** Drop-in replacement.
  **Requires:** [Epsilon](features/epsilon.md).
  **External:** approval from
  the platform team.
- **Freebie.** Independent extension with no gates of its own.

**Requires:** none.

### [Epsilon](features/epsilon.md)

References a struck slice (stale).

**Requires:** [Delta: floating-reference core](features/delta.md).

### [Zeta](features/zeta.md)

Bare link to sliced parent whose MVP already shipped (stale).

**Requires:** [Delta](features/delta.md).

### [Eta](features/eta.md)

Broken reference.

**Requires:** [Nonexistent](features/nonexistent.md).

### [Sigma](features/sigma.md)

Purely external gate.

**Requires:** none.
**External:** vendor firmware update.

## Exploring

### [Draft thing](features/draft.md)

Pre-dependency brainstorm; must be excluded.

## Implemented

### [Old thing](features/old.md)

Legacy section; must be excluded.

## History

Pointer prose.
`;

const BUGS = `# Bugs

Intro prose.

## Requires lines

Convention prose.

## Open

### Flaky reconnect

Dropped websocket reconnect loops forever.

**Requires:** [Alpha](features/alpha.md).

### Torn config write

Config file can tear on concurrent write.

**Requires:** none.

## Fixed

### Old fixed bug

Legacy section; must be excluded.

## History

Pointer prose.
`;

const FEATURES_GATES = `# Features

## Area

### [Theta](features/theta.md)

Sliced, MVP unshipped.

**Slices:**

- **MVP \u2014 base layer.** The base.
- **Extension.** Extra layer with no explicit gates.

**Requires:** none.

### [Iota](features/iota.md)

Empty slices block; still being scoped.

**Slices:**

**Requires:** none.

### [Kappa](features/kappa.md)

All slices shipped, parent not graduated.

**Slices:**

- ~~MVP \u2014 first.~~ (Shipped.)
- ~~Second bit.~~ (Shipped.)

**Requires:** none.
`;

const EDGE_FEATURES = `# Features

## Area

### [Anna](features/anna.md)

A.

**Requires:** [Bob](features/bob.md).

### [Bob](features/bob.md)

B.

**Requires:** none.

### [Self](features/self.md)

Self-reference.

**Requires:** [Self: later](features/self.md).

**Slices:**

- **First.**
- **later.**

### [Broken](features/broken.md)

Broken + valid link -> masked.

**Requires:** [Dead](features/dead.md), [Anna](features/anna.md).
`;

// ---------- unit tests ----------

test('stripStable unwraps nested markers until stable', () => {
  assert.strictEqual(stripStable('**`Identifier`.**'), 'Identifier');
  assert.strictEqual(stripStable('~~MVP \u2014 core.~~'), 'MVP \u2014 core');
  assert.strictEqual(stripStable('  plain.  '), 'plain');
});

test('normalizeSliceName strips slice-type prefix and case-folds', () => {
  assert.strictEqual(normalizeSliceName('~~MVP \u2014 floating-reference core.~~'), 'floating-reference core');
  assert.strictEqual(normalizeSliceName('floating-reference core'), 'floating-reference core');
  assert.strictEqual(normalizeSliceName('Slice 2 \u2014 Foo Bar.'), 'foo bar');
  assert.strictEqual(normalizeSliceName('**`RepertoireSource`.**'), 'repertoiresource');
});

test('normalizeSliceName accepts hyphen and en-dash prefix separators', () => {
  assert.strictEqual(normalizeSliceName('MVP - base layer'), 'base layer');
  assert.strictEqual(normalizeSliceName('Slice 2 \u2013 foo'), 'foo');
  assert.strictEqual(normalizeSliceName('floating-reference core'), 'floating-reference core');
});

test('normalizeSliceName drops only the leading marker, never an internal dash phrase', () => {
  assert.strictEqual(normalizeSliceName('MVP - collector - phase one'), 'collector - phase one');
  assert.strictEqual(normalizeSliceName('Slice 2 \u2014 alpha \u2014 beta.'), 'alpha \u2014 beta');
  assert.strictEqual(normalizeSliceName('Continuation \u2013 parser \u2013 second pass'), 'parser \u2013 second pass');
  assert.strictEqual(normalizeSliceName('MVP - base layer'), 'base layer');
  assert.strictEqual(normalizeSliceName('~~MVP \u2014 floating-reference core.~~'), 'floating-reference core');
});

test('splitTopLevelCommas ignores commas inside links', () => {
  const items = splitTopLevelCommas('a, [b, c](x), d');
  assert.deepStrictEqual(items, ['a', '[b, c](x)', 'd']);
});

test('nodeKey uses path-qualified self link, else index+title', () => {
  assert.strictEqual(
    nodeKey({ index: 'FEATURES.md', entry: { selfTarget: 'features/ann.md', title: 'Ann' } }),
    'features/ann',
  );
  assert.strictEqual(
    nodeKey({ index: 'BUGS.md', entry: { selfTarget: null, title: 'Torn config write' } }),
    'BUGS.md::torn config write',
  );
});

test('findCycles reports only >=2-node components, deterministically', () => {
  assert.deepStrictEqual(findCycles([{ from: 'a', to: 'b' }]), []);
  assert.deepStrictEqual(findCycles([{ from: 'a', to: 'a' }]), []); // self-loop excluded
  assert.strictEqual(findCycles([{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }]).length, 1);
  assert.strictEqual(
    findCycles([{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'c', to: 'a' }])[0].members.join(','),
    'a,b,c',
  );
});

test('findCycles handles a deep acyclic graph without call-stack recursion', () => {
  const edges = [];
  for (let index = 0; index < 20000; index++) {
    edges.push({ from: `node-${String(index).padStart(5, '0')}`, to: `node-${String(index + 1).padStart(5, '0')}` });
  }

  assert.deepStrictEqual(findCycles(edges), []);
});

test('groupCycleEdges reads each dependency edge only once per endpoint', () => {
  const cycles = [];
  const edges = [];
  let endpointReads = 0;
  for (let index = 0; index < 1000; index++) {
    const left = `left-${index}`;
    const right = `right-${index}`;
    cycles.push({ members: [left, right] });
    for (const [from, to] of [[left, right], [right, left]]) {
      edges.push({
        get from() { endpointReads += 1; return from; },
        get to() { endpointReads += 1; return to; },
      });
    }
  }

  const grouped = groupCycleEdges(cycles, edges);

  assert.strictEqual(endpointReads, edges.length * 2);
  assert.strictEqual(grouped.length, cycles.length);
  assert.ok(grouped.every((cycleEdges) => cycleEdges.length === 2));
});

test('collectEntryEdges sources edges only from top-level Requires, drops intra-entry, masks structural', () => {
  const parsed = Object.fromEntries(
    ['FEATURES'].map((n) => [n, extractEntries(EDGE_FEATURES, EXCLUDED_SECTIONS[n], { bullets: false, noticeProse: false })]),
  );
  const records = [];
  for (const name of ['FEATURES']) {
    for (const e of parsed[name].entries) {
      const req = findRequires(e.bodyLines);
      e.requiresContent = req ? req.content : null;
      e.slices = parseSlices(e.bodyLines);
      records.push({ index: `${name}.md`, entry: e });
    }
  }
  const registry = buildRegistry(records);
  const edges = collectEntryEdges(records.filter((r) => r.index !== 'QUICK_WINS.md'), registry);
  // Anna -> Bob is a real edge; Self intra-entry dropped; Broken masked.
  assert.deepStrictEqual(
    edges.map((e) => `${e.from}|${e.to}`).sort(),
    ['features/anna|features/bob'],
  );
});

// ---------- analyze() on the main fixture set ----------

const result = analyze({ QUICK_WINS, FEATURES, BUGS, PATTERNS: '# Patterns\n' });

test('quick wins are always ready, both h3 and bullet shapes', () => {
  const ready = titles(result.ready);
  assert.ok(ready.includes('Shared helper extraction'), `missing h3 QW in ${ready}`);
  assert.ok(ready.includes('Rename the thing'), `missing bullet QW in ${ready}`);
});

function quickWinDependencyFixture(quickWins) {
  return analyze({
    QUICK_WINS: quickWins,
    FEATURES: '# Features\n\n## Area\n\n### [Alpha](features/alpha.md)\n\nCore.\n\n**Requires:** none.\n',
    BUGS: '# Bugs\n\n## Open\n\n### Torn write\n\nTears.\n\n**Requires:** none.\n',
    PATTERNS: '# Patterns\n',
  });
}

const QUICK_WIN_DEPENDENCY_NOTICE_TAIL = 'quick wins are always ready and carry neither line, so Ready ignores such a line; remove it, or move the entry to FEATURES.md or BUGS.md if it depends on other work';

test('dependency lines on quick wins draw one notice for the index and leave every entry ready', () => {
  const result = quickWinDependencyFixture([
    '# Quick wins', '', '## Area', '',
    '### None line', '', 'Body.', '', '**Requires:** none.', '',
    '### External line', '', 'Body.', '', '**External:** vendor support for streaming', '',
    '### Linked line', '', 'Body.', '', '**Requires:** [Alpha](features/alpha.md).', '',
    '### Indented line', '', 'Body.', '', '  **Requires:** none.', '',
    '### Clean', '', 'Mentions `**Requires:**` inline only.', '', '```md', '**Requires:** none.', '```', '',
    '## Misc', '',
    '- **Bullet entry.** A loose quick win.', '',
    '- **Bullet requires.** A loose quick win.', '  **Requires:** none.', '',
    '- **Bullet external.** A loose quick win.', '  **External:** vendor support for streaming', '',
  ].join('\n'));

  assert.deepStrictEqual(result.notices, [
    `QUICK_WINS.md has 6 quick wins with a **Requires:** or **External:** line (first: "None line"); ${QUICK_WIN_DEPENDENCY_NOTICE_TAIL}`,
  ]);
  for (const title of ['None line', 'External line', 'Linked line', 'Indented line', 'Clean', 'Bullet entry', 'Bullet requires', 'Bullet external']) {
    assert.ok(findByTitle(result.ready, title), `${title} missing from ready: ${titles(result.ready)}`);
  }
  assert.deepStrictEqual(result.blocked, []);
  assert.deepStrictEqual(result.external, []);
  assert.deepStrictEqual(result.structuralErrors, []);
});

test('a single quick win with a dependency line draws the singular notice', () => {
  const result = quickWinDependencyFixture('# Quick wins\n\n## Area\n\n### Only one\n\nBody.\n\n**External:** a user decision\n');

  assert.deepStrictEqual(result.notices, [
    `QUICK_WINS.md has 1 quick win with a **Requires:** or **External:** line (first: "Only one"); ${QUICK_WIN_DEPENDENCY_NOTICE_TAIL}`,
  ]);
});

test('a bullet quick win is scanned by its physical lines, so a continuation or opening label is counted and named first', () => {
  const result = quickWinDependencyFixture([
    '# Quick wins', '', '## Area', '',
    '- **Bullet first.** Body.', '  **Requires:** none.', '',
    '- **Requires:** none.', '',
    '### Heading after', '', 'Body.', '', '**External:** a user decision', '',
  ].join('\n'));

  assert.deepStrictEqual(result.notices, [
    `QUICK_WINS.md has 3 quick wins with a **Requires:** or **External:** line (first: "Bullet first"); ${QUICK_WIN_DEPENDENCY_NOTICE_TAIL}`,
  ]);
  const bullet = findByTitle(result.ready, 'Bullet first');
  assert.ok(bullet, `Bullet first missing from ready: ${titles(result.ready)}`);
  assert.strictEqual(bullet.excerpt, '**Bullet first.** Body. **Requires:** none.');
});

test('quick wins without dependency lines draw no dependency notice', () => {
  const result = quickWinDependencyFixture('# Quick wins\n\n## Area\n\n### Plain\n\nBody naming `**External:**` in a code span.\n\n## Misc\n\n- **Bullet.** Body.\n');

  assert.deepStrictEqual(result.notices, []);
  assert.ok(findByTitle(result.ready, 'Plain'), `Plain missing from ready: ${titles(result.ready)}`);
  assert.ok(findByTitle(result.ready, 'Bullet'), `Bullet missing from ready: ${titles(result.ready)}`);
});

test('wrapped quick-win title and excerpt join continuation lines', () => {
  const wrapped = findByTitle(result.ready, 'A title that wraps onto the next line');
  assert.ok(wrapped, `missing wrapped QW in ${titles(result.ready)}`);
  assert.strictEqual(wrapped.excerpt, '**A title that wraps onto the next line.** Description after title.');
});

test('wrapped quick-win titles finalize at every entry boundary', () => {
  const boundaries = [
    { name: 'h2', tail: '\n## Next section\n' },
    { name: 'h3', tail: '\n### Next entry\n' },
    { name: 'next bullet', tail: '\n- **Next title.** Next body.\n' },
    { name: 'non-indented prose', tail: '\nLoose prose.\n' },
    { name: 'end of file', tail: '' },
  ];

  for (const boundary of boundaries) {
    const content = `# Quick wins\n\n## Section\n\n- **A title that wraps\n  across lines.** Body.${boundary.tail}`;
    const parsed = extractEntries(content, EXCLUDED_SECTIONS.QUICK_WINS, { bullets: true, noticeProse: true });
    const entry = parsed.entries[0];
    assert.strictEqual(entry.title, 'A title that wraps across lines', `${boundary.name} title`);
    assert.deepStrictEqual(entry.bodyLines, ['**A title that wraps across lines.** Body.'], `${boundary.name} body`);
  }
});

test('prose-only quick-win section produces a notice', () => {
  assert.ok(
    result.notices.some((n) => n.includes('Loose notes')),
    `no notice for Loose notes in ${JSON.stringify(result.notices)}`,
  );
});

test('convention sections produce no notices', () => {
  assert.ok(!result.notices.some((n) => n.includes('Requires lines')));
  assert.ok(!result.notices.some((n) => n.includes('Slicing')));
});

test('Requires: none. classifies as ready', () => {
  assert.ok(titles(result.ready).includes('Alpha'));
  assert.ok(titles(result.ready).includes('Torn config write'));
});

test('wrapped Requires and External lines join across physical lines; a link plus an External line is Blocked', () => {
  const beta = findByTitle(result.blocked, 'Beta');
  assert.ok(beta, `Beta not in blocked: ${titles(result.blocked)}`);
  assert.ok(beta.blockers.includes('Alpha'), JSON.stringify(beta.blockers));
  assert.ok(beta.blockers.includes('Shared helper extraction'), JSON.stringify(beta.blockers));
  assert.deepStrictEqual(beta.externals, ['vendor SDK support for streaming']);
  assert.ok(!findByTitle(result.external, 'Beta'), 'Beta must not double-report under External');
});

test('hard-wrapped prose in an index file produces one notice per file naming the count and first line', () => {
  const wrapped = analyze({
    QUICK_WINS: '# Quick wins\n\nIntro line one\nintro line two\n\n## Area\n\n- **Entry.** Starts\n  and continues.\n',
    FEATURES: '# Features\n\n## Area\n### [Real](features/real.md)\n\n**Requires:** none.\n',
    PATTERNS: '# Patterns\n\nline one\nline two\n',
  });
  assert.deepStrictEqual(wrapped.notices, [
    'QUICK_WINS.md has 2 hard-wrapped lines (first at line 4); backlog prose is one paragraph or bullet per physical line; run the bundled skills/init-backlog/unwrap.js on the named backlog file to unwrap',
    'PATTERNS.md has 1 hard-wrapped line (first at line 4); backlog prose is one paragraph or bullet per physical line; run the bundled skills/init-backlog/unwrap.js on the named backlog file to unwrap',
  ]);
  assert.ok(result.notices.some((n) => n.startsWith('FEATURES.md has ') && n.includes('hard-wrapped')), 'the main fixture wraps its Requires lines on purpose and must be reported');
});

test('missing Requires line is a structural error', () => {
  const gamma = findByTitle(result.structuralErrors, 'Gamma');
  assert.ok(gamma, titles(result.structuralErrors).join(', '));
  assert.ok(gamma.problem.includes('missing **Requires:**'));
});

test('sliced feature expands into per-slice work units', () => {
  assert.ok(titles(result.ready).includes('[Delta: Re-anchor events]'), titles(result.ready).join(' | '));
  const lateJoin = findByTitle(result.blocked, '[Delta: Late-join replay]');
  assert.ok(lateJoin, titles(result.blocked).join(' | '));
  assert.ok(lateJoin.blockers.some((b) => b.includes('Re-anchor events')), JSON.stringify(lateJoin.blockers));
  const repertoire = findByTitle(result.blocked, '[Delta: RepertoireSource]');
  assert.ok(repertoire, titles(result.blocked).join(' | '));
  assert.deepStrictEqual(repertoire.blockers, ['Epsilon']);
});

test('reference to a struck slice is a stale-reference structural error', () => {
  const eps = findByTitle(result.structuralErrors, 'Epsilon');
  assert.ok(eps, titles(result.structuralErrors).join(', '));
  assert.ok(eps.problem.includes('stale reference'), eps.problem);
});

test('bare link to sliced parent with struck MVP is a stale-reference structural error', () => {
  const zeta = findByTitle(result.structuralErrors, 'Zeta');
  assert.ok(zeta, titles(result.structuralErrors).join(', '));
  assert.ok(zeta.problem.includes('MVP has shipped'), zeta.problem);
});

test('unresolvable reference is a structural error', () => {
  const eta = findByTitle(result.structuralErrors, 'Eta');
  assert.ok(eta, titles(result.structuralErrors).join(', '));
  assert.ok(eta.problem.includes('does not resolve'), eta.problem);
});

test('bug entry blocks on an in-backlog feature', () => {
  const bug = findByTitle(result.blocked, 'Flaky reconnect');
  assert.ok(bug);
  assert.deepStrictEqual(bug.blockers, ['Alpha']);
});

test('Exploring and legacy Implemented/Fixed sections are excluded everywhere', () => {
  const all = [
    ...titles(result.ready), ...titles(result.blocked),
    ...titles(result.external), ...titles(result.structuralErrors),
  ].join(' | ');
  assert.ok(!all.includes('Draft thing'), all);
  assert.ok(!all.includes('Old thing'), all);
  assert.ok(!all.includes('Old fixed bug'), all);
});

test('exploring drafts are collected with full item shape', () => {
  assert.deepStrictEqual(result.exploring, [{
    index: 'FEATURES.md',
    title: 'Draft thing',
    link: 'features/draft.md',
    excerpt: 'Pre-dependency brainstorm; must be excluded.',
  }]);
});

test('draft breakout targets are recorded with the draft flag', () => {
  const draft = result.breakoutTargets.find((t) => t.target === 'features/draft.md');
  assert.deepStrictEqual(draft, {
    index: 'FEATURES.md',
    title: 'Draft thing',
    target: 'features/draft.md',
    draft: true,
  });
});

// ---------- analyze() on the gates fixture ----------

const gates = analyze({ FEATURES: FEATURES_GATES });

test('missing indexes are reported and do not abort', () => {
  assert.ok(gates.indexes.missing.includes('QUICK_WINS.md'));
  assert.ok(gates.indexes.missing.includes('BUGS.md'));
  assert.ok(gates.indexes.found.includes('FEATURES.md'));
});

test('exploring is always present and empty without an Exploring section', () => {
  assert.deepStrictEqual(gates.exploring, []);
  assert.deepStrictEqual(analyze({}).exploring, []);
});

test('first unshipped slice uses the top-level Requires line', () => {
  assert.ok(
    titles(gates.ready).includes('[Theta: MVP \u2014 base layer]'),
    titles(gates.ready).join(' | '),
  );
});

test('continuation is never ready while MVP is unshipped (implicit gate)', () => {
  const ext = findByTitle(gates.blocked, '[Theta: Extension]');
  assert.ok(ext, titles(gates.blocked).join(' | '));
  assert.ok(ext.blockers.some((b) => b.includes('implicit MVP gate')), JSON.stringify(ext.blockers));
});

test('empty Slices block is not flagged; entry classifies normally', () => {
  assert.ok(titles(gates.ready).includes('Iota'), titles(gates.ready).join(' | '));
  assert.ok(!findByTitle(gates.structuralErrors, 'Iota'));
});

test('all slices shipped flags the parent as ready to graduate', () => {
  const kappa = findByTitle(gates.structuralErrors, 'Kappa');
  assert.ok(kappa, titles(gates.structuralErrors).join(', '));
  assert.ok(kappa.problem.includes('graduate parent'), kappa.problem);
});

test('purely external entry classifies as External with its primitives', () => {
  const sigma = findByTitle(result.external, 'Sigma');
  assert.ok(sigma, `Sigma not in external: ${titles(result.external)}`);
  assert.deepStrictEqual(sigma.primitives, ['vendor firmware update']);
  assert.ok(!titles(result.ready).includes('Sigma'), 'Sigma must not be Ready');
  assert.ok(!findByTitle(result.blocked, 'Sigma'), 'Sigma must not be Blocked');
});

test('gateless continuation is ready even while a sibling continuation is unshipped', () => {
  assert.ok(titles(result.ready).includes('[Delta: Freebie]'), titles(result.ready).join(' | '));
});

test('wrapped inline slice annotations join their continuation lines', () => {
  const repertoire = findByTitle(result.blocked, '[Delta: RepertoireSource]');
  assert.ok(repertoire, titles(result.blocked).join(' | '));
  assert.deepStrictEqual(repertoire.blockers, ['Epsilon']);
  assert.deepStrictEqual(repertoire.externals, ['approval from the platform team']);
});

// ---------- analyze() on the collision fixture ----------

const COLLISION_FEATURES = `# Features

## Area

### [Shared](features/shared.md)

Feature that shares a file basename with a bug.

**Requires:** none.

### [Twin](features/twin.md)

Directory-qualified reference must resolve to the bug, not the feature.

**Requires:** [shared bug](bugs/shared.md).

### [Ambi](features/ambi.md)

Bare-basename reference cannot pick between the two shared.md files.

**Requires:** [Shared thing](shared.md).

### [Plain](features/plain.md)

No slices block.

**Requires:** none.

### [Suffixer](features/suffixer.md)

Slice-suffixed reference at a parent without slices.

**Requires:** [Plain: some slice](features/plain.md).

### [Foo: Bar](features/foo-bar.md)

Colon-titled entry without slices.

**Requires:** none.

### [Colonref](features/colonref.md)

Reference whose display text is exactly the colon-containing title.

**Requires:** [Foo: Bar](features/foo-bar.md).
`;

const COLLISION_BUGS = `# Bugs

## Open

### [Shared bug](bugs/shared.md)

Bug that shares a file basename with a feature.

**Requires:** none.
`;

const collisions = analyze({ FEATURES: COLLISION_FEATURES, BUGS: COLLISION_BUGS });

test('directory-qualified reference resolves across same-basename files', () => {
  const twin = findByTitle(collisions.blocked, 'Twin');
  assert.ok(twin, titles(collisions.blocked).join(' | '));
  assert.deepStrictEqual(twin.blockers, ['Shared bug']);
});

test('bare-basename reference to colliding files is an ambiguity structural error', () => {
  const ambi = findByTitle(collisions.structuralErrors, 'Ambi');
  assert.ok(ambi, titles(collisions.structuralErrors).join(', '));
  assert.ok(ambi.problem.includes('ambiguous reference'), ambi.problem);
});

test('colon-titled whole-entry reference resolved via path is a plain blocker, not a structural error', () => {
  const colonref = findByTitle(collisions.blocked, 'Colonref');
  assert.ok(colonref, `Colonref not in blocked: ${titles(collisions.blocked).join(' | ')}`);
  assert.deepStrictEqual(colonref.blockers, ['Foo: Bar']);
  assert.ok(!findByTitle(collisions.structuralErrors, 'Colonref'), JSON.stringify(collisions.structuralErrors));
});

test('slice-suffixed reference to a slice-less parent is a structural error', () => {
  const suffixer = findByTitle(collisions.structuralErrors, 'Suffixer');
  assert.ok(suffixer, titles(collisions.structuralErrors).join(', '));
  assert.ok(suffixer.problem.includes('no Slices block'), suffixer.problem);
});

// ---------- analyze() on the cycle fixtures ----------

const CYCLE_FEATURES = `# Features

## Area

### [Anna](features/anna.md)

A.

**Requires:** [Bob](features/bob.md).

### [Bob](features/bob.md)

B.

**Requires:** [Anna](features/anna.md).
`;

const CONT_FEATURES = `# Features

## Area

### [X](features/x.md)

**Requires:** [Y](features/y.md).

### [Y](features/y.md)

**Slices:**

- **MVP.** Base.
- **Cont.** Extra.
  **Requires:** [X](features/x.md).

**Requires:** none.
`;

const INTRA_FEATURES = `# Features

## Area

### [R](features/r.md)

**Slices:**

- **MVP.** Base.
- **Later.** Extra.

**Requires:** [R: Later](features/r.md).
`;

const RING_FEATURES = `# Features

## Area

### [Anna](features/anna.md)

**Requires:** [Bob](features/bob.md).

### [Bob](features/bob.md)

**Requires:** [Cara](features/cara.md).

### [Cara](features/cara.md)

**Requires:** [Anna](features/anna.md).
`;

const MIX_FEATURES = `# Features

## Area

### [Anna](features/anna.md)

**Requires:** [Bob](features/bob.md).

### [Bob](features/bob.md)

**Requires:** [Anna](features/anna.md).

### [Charlie](features/charlie.md)

Genuinely blocked on Delta.

**Requires:** [Delta](features/delta.md).

### [Delta](features/delta.md)

**Requires:** none.
`;

const EXTCYCLE_FEATURES = `# Features

## Area

### [Anna](features/anna.md)

**Requires:** [Bob](features/bob.md).

### [Bob](features/bob.md)

**Requires:** [Anna](features/anna.md).
**External:** vendor integration SDK.
`;

const BARECYCLE_FEATURES = `# Features

## Area

### [Carl](features/carl.md)

**Requires:** [Dana](features/dana.md), vendor SDK.

### [Dana](features/dana.md)

**Requires:** [Carl](features/carl.md).
`;

const EXTLINK_CYCLE_FEATURES = `# Features

## Area

### [Anna](features/anna.md)

**Requires:** [Bob](features/bob.md).

### [Bob](features/bob.md)

**Requires:** [Anna](features/anna.md).
**External:** [Anna](features/anna.md).
`;

const SLICED_CYCLE_FEATURES = `# Features

## Area

### [Anna](features/anna.md)

**Requires:** [Bob](features/bob.md).

### [Bob](features/bob.md)

**Slices:**

- **MVP.** Base.
- **Cont.** Extra.
  **Requires:** [Anna](features/anna.md), vendor SDK.
  **External:** [Anna](features/anna.md).

**Requires:** [Anna](features/anna.md).
`;

const MISSING_REQ_EXT_FEATURES = `# Features

## Area

### [Gamma](features/gamma.md)

No Requires line at all.

**External:** none.
`;

const cycleRs = analyze({ FEATURES: CYCLE_FEATURES });
const contRs = analyze({ FEATURES: CONT_FEATURES });
const intraRs = analyze({ FEATURES: INTRA_FEATURES });
const ringRs = analyze({ FEATURES: RING_FEATURES });
const mixRs = analyze({ FEATURES: MIX_FEATURES });
const extCycleRs = analyze({ FEATURES: EXTCYCLE_FEATURES });
const bareCycleRs = analyze({ FEATURES: BARECYCLE_FEATURES });
const extLinkCycleRs = analyze({ FEATURES: EXTLINK_CYCLE_FEATURES });
const slicedCycleRs = analyze({ FEATURES: SLICED_CYCLE_FEATURES });
const missingReqExtRs = analyze({ FEATURES: MISSING_REQ_EXT_FEATURES });

test('two-entry mutual cycle is a structural error; both members excluded', () => {
  assert.ok(!titles(cycleRs.ready).includes('Anna'));
  assert.ok(!titles(cycleRs.ready).includes('Bob'));
  assert.ok(!findByTitle(cycleRs.blocked, 'Anna'));
  assert.ok(!findByTitle(cycleRs.blocked, 'Bob'));
  const cyc = findByTitle(cycleRs.structuralErrors, '2-node cycle');
  assert.ok(cyc, titles(cycleRs.structuralErrors).join(', '));
  assert.ok(cyc.index === '[cycle]', cyc.index);
  assert.ok(cyc.problem.includes('Anna') && cyc.problem.includes('Bob'), cyc.problem);
});

test('continuation inline Requires never forms a false cross-entry cycle', () => {
  assert.ok(findByTitle(contRs.blocked, 'X'), titles(contRs.blocked).join(' | '));
  assert.ok(findByTitle(contRs.ready, '[Y: MVP]'), titles(contRs.ready).join(' | '));
  assert.ok(findByTitle(contRs.blocked, '[Y: Cont]'), titles(contRs.blocked).join(' | '));
  assert.ok(!titles(contRs.structuralErrors).some((t) => t.includes('cycle')), JSON.stringify(contRs.structuralErrors));
});

test('intra-feature slice reference produces no self-loop error (anti-goal)', () => {
  assert.ok(findByTitle(intraRs.blocked, '[R: MVP]'), titles(intraRs.blocked).join(' | '));
  assert.ok(findByTitle(intraRs.blocked, '[R: Later]'), titles(intraRs.blocked).join(' | '));
  assert.ok(!titles(intraRs.structuralErrors).some((t) => t.includes('cycle')), JSON.stringify(intraRs.structuralErrors));
});

test('three-entry ring is one structural error; all members excluded', () => {
  const cyc = findByTitle(ringRs.structuralErrors, '3-node cycle');
  assert.ok(cyc, titles(ringRs.structuralErrors).join(', '));
  for (const n of ['Anna', 'Bob', 'Cara']) {
    assert.ok(!titles(ringRs.ready).includes(n), `ring member ${n} must not be ready`);
    assert.ok(!findByTitle(ringRs.blocked, n), `ring member ${n} must not be blocked`);
  }
  assert.ok(cyc.problem.includes('Anna') && cyc.problem.includes('Cara'), cyc.problem);
});

test('a cycle coexists with a genuinely blocked non-member; non-member stays blocked', () => {
  const cyc = findByTitle(mixRs.structuralErrors, '2-node cycle');
  assert.ok(cyc, titles(mixRs.structuralErrors).join(', '));
  assert.ok(!findByTitle(mixRs.blocked, 'Anna'));
  assert.ok(!findByTitle(mixRs.blocked, 'Bob'));
  const charlie = findByTitle(mixRs.blocked, 'Charlie');
  assert.ok(charlie, titles(mixRs.blocked).join(' | '));
  assert.ok(charlie.blockers.includes('Delta'), JSON.stringify(charlie.blockers));
  assert.ok(titles(mixRs.ready).includes('Delta'), titles(mixRs.ready).join(' | '));
  // Only one per-cycle record for the single cycle.
  assert.strictEqual(mixRs.structuralErrors.filter((e) => e.index === '[cycle]').length, 1);
});

test('a cycle member\'s external blocker is subsumed by whole-entry exclusion', () => {
  const cyc = findByTitle(extCycleRs.structuralErrors, '2-node cycle');
  assert.ok(cyc, titles(extCycleRs.structuralErrors).join(', '));
  assert.ok(!findByTitle(extCycleRs.blocked, 'Bob'));
  assert.ok(!findByTitle(extCycleRs.external, 'Bob'), 'Bob must not appear under External (whole-entry exclusion)');
});

test('a link in External on a cycle member is reported alongside the cycle error', () => {
  assert.ok(findByTitle(extLinkCycleRs.structuralErrors, '2-node cycle'), titles(extLinkCycleRs.structuralErrors).join(', '));
  const bob = findByTitle(extLinkCycleRs.structuralErrors, 'Bob');
  assert.ok(bob, `Bob must file its own External grammar error: ${titles(extLinkCycleRs.structuralErrors).join(', ')}`);
  assert.ok(bob.problem.includes('link "Anna" in **External:**'), bob.problem);
  assert.ok(!findByTitle(extLinkCycleRs.blocked, 'Bob'), 'an excluded member is never Blocked');
  assert.ok(!findByTitle(extLinkCycleRs.external, 'Bob'), 'an excluded member is never External');
  assert.ok(!findByTitle(extLinkCycleRs.structuralErrors, 'Anna'), 'a well-formed member files nothing of its own');
});

test('a sliced cycle member reports its continuation slice grammar problems in one joined error', () => {
  assert.ok(findByTitle(slicedCycleRs.structuralErrors, '2-node cycle'), titles(slicedCycleRs.structuralErrors).join(', '));
  const cont = findByTitle(slicedCycleRs.structuralErrors, '[Bob: Cont]');
  assert.ok(cont, `the continuation slice must file its own error: ${titles(slicedCycleRs.structuralErrors).join(', ')}`);
  const requiresAt = cont.problem.indexOf('bare text "vendor SDK" in **Requires:**');
  const externalAt = cont.problem.indexOf('link "Anna" in **External:**');
  assert.ok(requiresAt >= 0 && externalAt > requiresAt, `Requires problem first, then External, in one error: ${cont.problem}`);
  assert.strictEqual(slicedCycleRs.structuralErrors.filter((e) => e.title === '[Bob: Cont]').length, 1);
  assert.ok(!findByTitle(slicedCycleRs.structuralErrors, '[Bob: MVP]'), 'a well-formed first slice files nothing');
  assert.ok(!slicedCycleRs.blocked.some((e) => e.title.startsWith('[Bob:')), 'excluded slices are never Blocked');
  assert.ok(!slicedCycleRs.external.some((e) => e.title.startsWith('[Bob:')), 'excluded slices are never External');
});

test('an entry with no Requires line and External none. reports only the missing-line error', () => {
  const gamma = missingReqExtRs.structuralErrors.filter((e) => e.title === 'Gamma');
  assert.strictEqual(gamma.length, 1, titles(missingReqExtRs.structuralErrors).join(', '));
  assert.ok(gamma[0].problem.startsWith('missing **Requires:** line'), gamma[0].problem);
  assert.ok(!gamma[0].problem.includes('**External:**'), `External must not be validated past the missing-Requires return: ${gamma[0].problem}`);
});

test('bare text on a top-level Requires line masks the entry edge set, so no cycle is reported', () => {
  assert.ok(findByTitle(bareCycleRs.structuralErrors, 'Carl'), 'Carl must carry the bare-text error');
  assert.ok(!bareCycleRs.structuralErrors.some((e) => e.index === '[cycle]'), JSON.stringify(bareCycleRs.structuralErrors));
  assert.ok(findByTitle(bareCycleRs.blocked, 'Dana'), 'Dana still resolves its link to Carl and is Blocked');
});

test('acyclic existing fixtures produce no cycle structural errors', () => {
  for (const r of [result, gates, collisions]) {
    assert.ok(!titles(r.structuralErrors).some((t) => t.includes('cycle')), JSON.stringify(r.structuralErrors));
  }
});

// ---------- analyze() on the exploring fixture ----------

const FEATURES_EXPLORING = `# Features

## Progression

### [Consumer](features/consumer.md)

References a draft; must be a structural error.

**Requires:** [Bare draft idea](features/draft-b.md).

## Exploring

### Bare draft idea

Unlinked heading draft.

### [Linked draft](features/draft-b.md)

Draft with a historical Requires line.

**Requires:** [Consumer](features/consumer.md).

### [External idea](https://example.com/idea)

Draft whose heading links off-repo.

### [Empty target]()

Draft whose heading link has no target.
`;

const exploringRs = analyze({ FEATURES: FEATURES_EXPLORING });

test('unlinked exploring heading yields link: null', () => {
  const bare = exploringRs.exploring.find((e) => e.title === 'Bare draft idea');
  assert.deepStrictEqual(bare, {
    index: 'FEATURES.md',
    title: 'Bare draft idea',
    link: null,
    excerpt: 'Unlinked heading draft.',
  });
});

test('http exploring heading keeps its link verbatim', () => {
  const ext = exploringRs.exploring.find((e) => e.title === 'External idea');
  assert.strictEqual(ext.link, 'https://example.com/idea');
});

test('http exploring links produce no breakout target', () => {
  assert.ok(!exploringRs.breakoutTargets.some((t) => t.title === 'External idea'));
});

test('empty exploring link target normalizes to link: null', () => {
  const empty = exploringRs.exploring.find((e) => e.title === 'Empty target');
  assert.deepStrictEqual(empty, {
    index: 'FEATURES.md',
    title: 'Empty target',
    link: null,
    excerpt: 'Draft whose heading link has no target.',
  });
  assert.ok(!exploringRs.breakoutTargets.some((t) => t.title === 'Empty target'));
});

test('a Requires reference at an exploring draft stays a structural error', () => {
  const err = findByTitle(exploringRs.structuralErrors, 'Consumer');
  assert.ok(err, JSON.stringify(exploringRs.structuralErrors));
  assert.ok(err.problem.includes('does not resolve'), err.problem);
});

test('a historical Requires line on an exploring draft is ignored', () => {
  assert.ok(!findByTitle(exploringRs.blocked, 'Linked draft'));
  assert.ok(!titles(exploringRs.ready).includes('Linked draft'));
  const linked = exploringRs.exploring.find((e) => e.title === 'Linked draft');
  assert.strictEqual(linked.link, 'features/draft-b.md');
});

// ---------- Requires/External grammar ----------

const GRAMMAR_FEATURES = `# Features

## Area

### [BareTop](features/bare-top.md)

Bare text on the top-level line.

**Requires:** [Anchor](features/anchor.md), vendor SDK.

### [EmptyReq](features/empty-req.md)

Empty Requires label.

**Requires:**

### [Anchor](features/anchor.md)

**Requires:** none.

### [LinkExt](features/link-ext.md)

A link parked in External.

**Requires:** none.
**External:** [Anchor](features/anchor.md).

### [NoneExt](features/none-ext.md)

none. in External.

**Requires:** none.
**External:** none.

### [EmptyExt](features/empty-ext.md)

Empty External label.

**Requires:** none.
**External:**

### [ProseLink](features/prose-link.md)

External prose that merely contains a link.

**Requires:** none.
**External:** vendor support tracked in [RFC 9110](https://example.invalid).

### [Wrapped](features/wrapped.md)

Wrapped External line.

**Requires:** none.
**External:** first primitive,
second primitive.

### [Sliced](features/sliced.md)

Sliced with inline annotations.

**Slices:**

- **MVP \u2014 base.** The base.
- **Ext only.** Later slice gated only on a primitive.
  **External:** Node 24 test runner.
- **Bare inline.** Later slice with bare text in its inline Requires.
  **Requires:** [Anchor](features/anchor.md), vendor SDK.

**Requires:** none.
**External:** vendor toolchain.
`;

const grammarRs = analyze({ FEATURES: GRAMMAR_FEATURES });

function problemFor(rs, title) {
  const rec = findByTitle(rs.structuralErrors, title);
  assert.ok(rec, `${title} not in structuralErrors: ${titles(rs.structuralErrors)}`);
  return rec.problem;
}

test('bare text in a top-level Requires line is a structural error with a move-to-External remedy', () => {
  const problem = problemFor(grammarRs, 'BareTop');
  assert.ok(problem.includes('bare text "vendor SDK" in **Requires:**'), problem);
  assert.ok(problem.includes('move it to **External:**'), problem);
  assert.ok(!findByTitle(grammarRs.blocked, 'BareTop') && !findByTitle(grammarRs.external, 'BareTop'), 'entry-level error replaces classification');
});

test('an empty Requires label is a structural error telling the author to write none.', () => {
  const problem = problemFor(grammarRs, 'EmptyReq');
  assert.ok(problem.includes('empty **Requires:** label'), problem);
  assert.ok(problem.includes('write none.'), problem);
});

test('a link in External is a structural error with a move-to-Requires remedy', () => {
  const problem = problemFor(grammarRs, 'LinkExt');
  assert.ok(problem.includes('link "Anchor" in **External:**'), problem);
  assert.ok(problem.includes('move it to **Requires:**'), problem);
});

test('none. in External is a structural error telling the author to delete the line', () => {
  const problem = problemFor(grammarRs, 'NoneExt');
  assert.ok(problem.includes('none. in **External:**'), problem);
  assert.ok(problem.includes('delete the line'), problem);
});

test('an empty External label is a structural error telling the author to delete the line', () => {
  const problem = problemFor(grammarRs, 'EmptyExt');
  assert.ok(problem.includes('empty **External:** label'), problem);
  assert.ok(problem.includes('delete the line'), problem);
});

test('External prose that merely contains a link is bare text, classified External with no error', () => {
  const entry = findByTitle(grammarRs.external, 'ProseLink');
  assert.ok(entry, titles(grammarRs.external).join(' | '));
  assert.deepStrictEqual(entry.primitives, ['vendor support tracked in [RFC 9110](https://example.invalid)']);
  assert.ok(!findByTitle(grammarRs.structuralErrors, 'ProseLink'));
});

test('a wrapped External line joins across physical lines', () => {
  const entry = findByTitle(grammarRs.external, 'Wrapped');
  assert.ok(entry, titles(grammarRs.external).join(' | '));
  assert.deepStrictEqual(entry.primitives, ['first primitive', 'second primitive']);
});

test('bare text in an inline per-slice Requires annotation is a structural error with its remedy', () => {
  const problem = problemFor(grammarRs, '[Sliced: Bare inline]');
  assert.ok(problem.includes('bare text "vendor SDK" in **Requires:**'), problem);
  assert.ok(problem.includes('move it to **External:**'), problem);
});

test('a continuation slice with an External line and an unshipped MVP is Blocked, externals parenthetical', () => {
  const unit = findByTitle(grammarRs.blocked, '[Sliced: Ext only]');
  assert.ok(unit, titles(grammarRs.blocked).join(' | '));
  assert.deepStrictEqual(unit.blockers, ['Sliced: MVP \u2014 base (implicit MVP gate)']);
  assert.deepStrictEqual(unit.externals, ['Node 24 test runner']);
  assert.ok(!findByTitle(grammarRs.external, '[Sliced: Ext only]'), 'must not double-report');
});

test('the top-level External line governs the first unshipped slice, not later continuations', () => {
  const mvp = findByTitle(grammarRs.external, '[Sliced: MVP \u2014 base]');
  assert.ok(mvp, titles(grammarRs.external).join(' | '));
  assert.deepStrictEqual(mvp.primitives, ['vendor toolchain']);
  const extOnly = findByTitle(grammarRs.blocked, '[Sliced: Ext only]');
  assert.ok(extOnly, titles(grammarRs.blocked).join(' | '));
  assert.deepStrictEqual(extOnly.externals, ['Node 24 test runner']);
});

// ---------- breakout scan ----------

test('scanDependencyLines finds Requires and External labels at any indentation, outside fences, never in inline backticks', () => {
  const contents = [
    '# Title',
    '',
    'Prose mentioning `**Requires:**` inline never matches.',
    '```',
    '**Requires:** fenced example never matches',
    '```',
    '  **External:** indented primitive.',
    '',
    '**Requires:** none.',
    '',
  ].join('\n');

  assert.deepStrictEqual(scanDependencyLines(contents), [
    { label: 'External', line: 7 },
    { label: 'Requires', line: 9 },
  ]);
});

test('scanDependencyLines returns an empty array for a clean breakout', () => {
  assert.deepStrictEqual(scanDependencyLines('# Title\n\n## Requirements\n\n- Needs a parser.\n'), []);
});

test('scanDependencyLines ignores dependency labels inside every raw HTML block type', () => {
  const blocks = [
    '<script>\n**Requires:** [Ghost](ghost.md)\n</script>',
    '<!--\n**Requires:** [Ghost](ghost.md)\n-->',
    '<?\n**Requires:** [Ghost](ghost.md)\n?>',
    '<!DOCTYPE\n**Requires:** [Ghost](ghost.md)\n>',
    '<![CDATA[\n**Requires:** [Ghost](ghost.md)\n]]>',
    '<div>\n**Requires:** [Ghost](ghost.md)\n\n',
    '<custom-tag>\n**Requires:** [Ghost](ghost.md)\n\n',
  ];

  for (const block of blocks) {
    assert.deepStrictEqual(scanDependencyLines(`${block}\n**External:** [Real](real.md)\n`), [
      { label: 'External', line: block.split('\n').length + 1 },
    ]);
  }
});

test('scanDependencyLines does not mask inline HTML', () => {
  assert.deepStrictEqual(scanDependencyLines('Text <span>inline</span>.\n**Requires:** [Real](real.md)\n'), [
    { label: 'Requires', line: 2 },
  ]);
});

test('breakout loading reuses one full read across canonical path aliases', () => {
  let canonicalizations = 0;
  const reads = [];
  const load = createBreakoutLoader('/repo/.nightshift', '/repo/.nightshift', {
    canonicalize: (target) => { canonicalizations += 1; return target.toLowerCase(); },
    contains: () => true,
    readFile: (target) => { reads.push(target); return '# Breakout\n'; },
    resolvePath: (root, target) => `${root}/${target}`,
  });

  const first = load('features/Case.md');
  const repeated = load('features/Case.md');
  const second = load('features/case.md');

  assert.strictEqual(canonicalizations, 2);
  assert.strictEqual(reads.length, 1);
  assert.strictEqual(reads[0], '/repo/.nightshift/features/case.md');
  assert.strictEqual(first, second);
  assert.strictEqual(first, repeated);
  assert.strictEqual(first.identity, '/repo/.nightshift/features/case.md');
});

test('top-level index loading reads only the canonical contained identity', () => {
  const reads = [];
  const contents = readFileIfPresent('/repo/.nightshift/FEATURES.md', '/repo/.nightshift', {
    canonicalize: () => '/repo/.nightshift/canonical/features.md',
    contains: () => true,
    readFile: (target) => { reads.push(target); return '# Features\n'; },
  });

  assert.strictEqual(contents, '# Features\n');
  assert.deepStrictEqual(reads, ['/repo/.nightshift/canonical/features.md']);
});

test('unlinked backlog loading reads only collected canonical identities', () => {
  const reads = [];
  const notices = scanUnlinkedBacklogFiles('/repo/.nightshift', new Set(), {
    canonicalize: (target) => target.toLowerCase(),
    collectFiles: () => ['/repo/.nightshift/features/Case.md'],
    readFile: (target) => { reads.push(target); return '# Clean\n'; },
  });

  assert.deepStrictEqual(notices, []);
  assert.deepStrictEqual(reads, ['/repo/.nightshift/features/case.md']);
});

test('scanBreakoutTargets classifies a missing file, a directory, and a dependency line without a pre-read existence probe', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-scan-${process.pid}`);
  const backlogDir = path.join(tmpRoot, '.nightshift');
  fs.mkdirSync(path.join(backlogDir, 'features', 'as-dir.md'), { recursive: true });
  fs.writeFileSync(path.join(backlogDir, 'features', 'dirty.md'), '# Dirty\n\n**Requires:** none.\n');
  fs.writeFileSync(path.join(backlogDir, 'features', 'clean.md'), '# Clean\n\nProse only.\n');
  fs.writeFileSync(path.join(backlogDir, 'features', 'wrapped.md'), '# Wrapped\n\nProse line one\nprose line two\n');
  try {
    const targets = [
      { index: 'FEATURES.md', title: 'Missing', target: 'features/missing.md', draft: false },
      { index: 'FEATURES.md', title: 'Missing draft', target: 'features/missing-draft.md', draft: true },
      { index: 'FEATURES.md', title: 'Missing structural', target: 'features/missing-structural.md', outcome: 'structural' },
      { index: 'FEATURES.md', title: 'Missing cycle', target: 'features/missing-cycle.md', outcome: 'cycle' },
      { index: 'FEATURES.md', title: 'As dir', target: 'features/as-dir.md', draft: false },
      { index: 'BUGS.md', title: 'Dirty', target: 'features/dirty.md#anchor', draft: false },
      { index: 'FEATURES.md', title: 'Clean', target: 'features/clean.md', draft: false },
      { index: 'FEATURES.md', title: 'Wrapped', target: 'features/wrapped.md', draft: false },
      { index: 'BUGS.md', title: 'Wrapped again', target: 'features/wrapped.md#other', draft: false },
    ];
    const scanned = scanBreakoutTargets(targets, backlogDir);
    assert.deepStrictEqual(scanned.notices, [
      'FEATURES.md entry "Missing" links to features/missing.md, which does not exist; remove the broken link or create the file (its Requires line still resolves normally)',
      'FEATURES.md entry "Missing draft" links to features/missing-draft.md, which does not exist; remove the broken link or create the file (exploring draft; Requires lines do not apply)',
      'FEATURES.md entry "Missing structural" links to features/missing-structural.md, which does not exist; remove the broken link or create the file (its own classification already reports a structural error)',
      'FEATURES.md entry "Missing cycle" links to features/missing-cycle.md, which does not exist; remove the broken link or create the file (it is a dependency-cycle member; see the cycle error)',
      'FEATURES.md entry "As dir" links to features/as-dir.md, which exists but cannot be read as a file (EISDIR); fix the link',
      'breakout file features/wrapped.md has 1 hard-wrapped line (first at line 4); backlog prose is one paragraph or bullet per physical line; run the bundled skills/init-backlog/unwrap.js on the named backlog file to unwrap',
    ]);
    assert.deepStrictEqual(scanned.structuralErrors, [{
      index: 'BUGS.md',
      title: 'Dirty',
      problem: 'breakout file features/dirty.md#anchor carries a **Requires:** line (line 3); delete the breakout line, the index entry is the sole dependency authority (hygiene error: the entry\'s classification stands)',
    }]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('scanBreakoutTargets treats traversal, absolute, and backslash targets as broken links and never reads outside the backlog', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-confine-${process.pid}`);
  const backlogDir = path.join(tmpRoot, '.nightshift');
  fs.mkdirSync(path.join(backlogDir, 'features'), { recursive: true });
  // A real file outside the backlog directory that the traversal target would
  // reach; its dependency line and hard wrap must never surface in the scan.
  fs.writeFileSync(path.join(tmpRoot, 'outside.md'), '# Outside\n\n**Requires:** none.\n\nwrapped line one\nwrapped line two\n');
  try {
    const targets = [
      { index: 'FEATURES.md', title: 'Traversal', target: '../outside.md', draft: false },
      { index: 'FEATURES.md', title: 'Absolute', target: '/outside.md', draft: false },
      { index: 'FEATURES.md', title: 'Backslash', target: 'features\\outside.md', draft: false },
    ];
    const scanned = scanBreakoutTargets(targets, backlogDir);
    assert.deepStrictEqual(scanned.notices, [
      'FEATURES.md entry "Traversal" links to ../outside.md, which does not exist; remove the broken link or create the file (its Requires line still resolves normally)',
      'FEATURES.md entry "Absolute" links to /outside.md, which does not exist; remove the broken link or create the file (its Requires line still resolves normally)',
      'FEATURES.md entry "Backslash" links to features\\outside.md, which does not exist; remove the broken link or create the file (its Requires line still resolves normally)',
    ]);
    assert.deepStrictEqual(scanned.structuralErrors, [], 'the outside file\'s Requires line must never be scanned');
    assert.deepStrictEqual([...scanned.scannedFiles], [], 'no file may be read for a rejected target');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('scanBreakoutTargets treats a breakout through an external directory link as broken and never reads it', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-linked-breakout-${process.pid}`);
  const backlogDir = path.join(tmpRoot, '.nightshift');
  const outside = path.join(tmpRoot, 'outside');
  fs.mkdirSync(backlogDir, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'leak.md'), '# Leak\n\n**Requires:** none.\n');
  fs.symlinkSync(outside, path.join(backlogDir, 'bugs'), 'junction');
  try {
    const scanned = scanBreakoutTargets([
      { index: 'BUGS.md', title: 'Leak', target: 'bugs/leak.md', draft: false },
    ], backlogDir);
    assert.deepStrictEqual(scanned.notices, [
      'BUGS.md entry "Leak" links to bugs/leak.md, which does not exist; remove the broken link or create the file (its Requires line still resolves normally)',
    ]);
    assert.deepStrictEqual(scanned.structuralErrors, [], 'the external file dependency line must never be scanned');
    assert.deepStrictEqual([...scanned.scannedFiles], [], 'the external file must never enter the scanned identity set');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('the ready CLI ignores a top-level index link outside the backlog root', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-linked-index-${process.pid}`);
  const backlogDir = path.join(tmpRoot, '.nightshift');
  const outside = path.join(tmpRoot, 'outside-features.md');
  fs.mkdirSync(backlogDir, { recursive: true });
  fs.writeFileSync(outside, '# Features\n\n## External heading\n\n### Secret\n\n**Requires:** none.\n');
  fs.symlinkSync(outside, path.join(backlogDir, 'FEATURES.md'), 'file');
  try {
    const output = execFileSync(process.execPath, [path.join(__dirname, 'ready.js'), '--development', tmpRoot], { encoding: 'utf8' });
    assert.ok(!output.includes('External heading'), output);
    assert.ok(!output.includes('Secret'), output);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('the ready CLI rejects a backlog root junction outside the repository root', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-linked-root-${process.pid}`);
  const repoRoot = path.join(tmpRoot, 'repo');
  const backlogDir = path.join(repoRoot, '.nightshift');
  const outside = path.join(tmpRoot, 'outside');
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'FEATURES.md'), '# Features\n\n## External heading\n\n### Secret root link\n\n**Requires:** none.\n');
  try {
    try {
      fs.symlinkSync(outside, backlogDir, 'junction');
    } catch {
      return;
    }
    const completion = spawnSync(process.execPath, [path.join(__dirname, 'ready.js'), '--development', repoRoot], { encoding: 'utf8' });
    assert.notStrictEqual(completion.status, 0, 'an escaping backlog root must fail closed');
    assert.ok(!completion.stdout.includes('External heading'), completion.stdout);
    assert.ok(!completion.stdout.includes('Secret root link'), completion.stdout);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('analyzeCatalog treats traversal, absolute, and backslash breakout links as broken links and never throws', () => {
  const features = `# Features

## Area

### [Traversal](../outside.md)

**Requires:** none.

### [Absolute](/outside.md)

**Requires:** none.

### [Backslash](features\\outside.md)

**Requires:** none.
`;
  const result = analyzeCatalog([{ target: 'FEATURES.md', contents: features }]);
  assert.deepStrictEqual(result.notices, [
    'FEATURES.md entry "Traversal" links to ../outside.md, which does not exist; remove the broken link or create the file (its Requires line still resolves normally)',
    'FEATURES.md entry "Absolute" links to /outside.md, which does not exist; remove the broken link or create the file (its Requires line still resolves normally)',
    'FEATURES.md entry "Backslash" links to features\\outside.md, which does not exist; remove the broken link or create the file (its Requires line still resolves normally)',
  ]);
  assert.deepStrictEqual(result.evidence.notices, [
    { kind: 'notices', ordinal: 0, evidencePaths: ['FEATURES.md'] },
    { kind: 'notices', ordinal: 1, evidencePaths: ['FEATURES.md'] },
    { kind: 'notices', ordinal: 2, evidencePaths: ['FEATURES.md'] },
  ]);
  assert.deepStrictEqual(result.structuralErrors, [], 'a broken link is a notice, not a structural error');
});

const HOSTILE_CYCLE_FEATURES = `# Features

## Area

### [Alpha](../outside.md)

**Requires:** [Beta](/elsewhere.md).

### [Beta](/elsewhere.md)

**Requires:** [Alpha](../outside.md).
`;

test('hostile qualified dependencies are structural and never form cycle edges', () => {
  const result = analyzeCatalog([{ target: 'FEATURES.md', contents: HOSTILE_CYCLE_FEATURES }]);
  assert.ok(!result.structuralErrors.some((e) => e.index === '[cycle]'), JSON.stringify(result.structuralErrors));
  for (const title of ['Alpha', 'Beta']) {
    const problem = findByTitle(result.structuralErrors, title)?.problem ?? '';
    assert.match(problem, /does not resolve to any active backlog entry/, `${title}: ${problem}`);
  }
  assert.deepStrictEqual(
    result.evidence.structuralErrors,
    [
      { kind: 'structuralErrors', ordinal: 0, evidencePaths: ['FEATURES.md'] },
      { kind: 'structuralErrors', ordinal: 1, evidencePaths: ['FEATURES.md'] },
    ],
    'a traversing or absolute self-target is never offered as an evidence path',
  );
});

const DUPLICATE_SELF_TARGET_FEATURES = `# Features

## Area

### [First claimant](features/dup.md)

**Requires:** none.

### [Second claimant](features/dup.md)

**Requires:** none.

### [Dependent](features/dependent.md)

**Requires:** [First claimant](features/dup.md).
`;

test('a duplicate self-target path is a structural error naming every claimant', () => {
  const result = analyze({ FEATURES: DUPLICATE_SELF_TARGET_FEATURES });
  const duplicate = result.structuralErrors.find((e) => e.index === '[duplicate]');
  assert.ok(duplicate, JSON.stringify(result.structuralErrors));
  assert.strictEqual(duplicate.title, 'features/dup');
  assert.strictEqual(
    duplicate.problem,
    'duplicate self-target "features/dup" declared by FEATURES.md "First claimant" and FEATURES.md "Second claimant"; give each entry its own breakout file',
  );
  for (const classification of [result.ready, result.blocked, result.external]) {
    assert.ok(!classification.some((entry) => ['First claimant', 'Second claimant'].includes(entry.title)), JSON.stringify(classification));
  }
  assert.deepStrictEqual(
    result.breakoutTargets.filter((target) => ['First claimant', 'Second claimant'].includes(target.title)).map((target) => target.outcome),
    ['structural', 'structural'],
  );
});

test('duplicate self-target claimants across Quick Wins and Features are never ready', () => {
  const result = analyze({
    QUICK_WINS: '# Quick wins\n\n## Area\n\n### [Quick claimant](features/shared.md)\n',
    FEATURES: '# Features\n\n## Area\n\n### [Feature claimant](features/shared.md)\n\n**Requires:** none.\n',
  });

  assert.ok(result.structuralErrors.some((entry) => entry.index === '[duplicate]'), JSON.stringify(result.structuralErrors));
  assert.ok(!result.ready.some((entry) => ['Quick claimant', 'Feature claimant'].includes(entry.title)), JSON.stringify(result.ready));
  assert.deepStrictEqual(result.breakoutTargets.find((target) => target.title === 'Feature claimant')?.outcome, 'structural');
});

test('a link to a duplicated self-target resolves to neither claimant', () => {
  const result = analyze({ FEATURES: DUPLICATE_SELF_TARGET_FEATURES });
  const dependent = findByTitle(result.structuralErrors, 'Dependent');
  assert.ok(dependent, JSON.stringify(result.structuralErrors));
  assert.ok(
    dependent.problem.includes('several active entries declare the self-target path "features/dup"'),
    dependent.problem,
  );
  assert.ok(dependent.problem.includes('give each entry its own breakout file'), dependent.problem);
  assert.ok(
    !titles(result.blocked).includes('Dependent'),
    `an ambiguous link must not silently block on one claimant: ${titles(result.blocked).join(' | ')}`,
  );
  assert.ok(!titles(result.ready).includes('Dependent'), titles(result.ready).join(' | '));
});

const HOSTILE_DUPLICATE_SELF_TARGET_FEATURES = `# Features

## Area

### [First hostile](../dup.md)

**Requires:** none.

### [Second hostile](../dup.md)

**Requires:** none.

### [Dependent](features/dependent.md)

**Requires:** [First hostile](../dup.md).
`;

test('a qualified link outside the catalog grammar resolves to neither hostile claimant', () => {
  const result = analyze({ FEATURES: HOSTILE_DUPLICATE_SELF_TARGET_FEATURES });
  const dependent = findByTitle(result.structuralErrors, 'Dependent');
  assert.ok(dependent, JSON.stringify(result.structuralErrors));
  assert.ok(dependent.problem.includes('does not resolve to any active backlog entry'), dependent.problem);
  assert.ok(
    !titles(result.blocked).includes('Dependent'),
    `a hostile duplicate must not silently block on one claimant: ${titles(result.blocked).join(' | ')}`,
  );
  assert.ok(!titles(result.ready).includes('Dependent'), titles(result.ready).join(' | '));
  assert.deepStrictEqual(
    result.structuralErrors.filter((e) => e.index === '[duplicate]'),
    [],
    'a self-target outside the catalog grammar stays a broken-link notice, never a duplicate report',
  );
});

const HOSTILE_SLUG_COLLISION_FEATURES = `# Features

## Area

### [Valid claimant](features/dup.md)

**Requires:** none.

### [Hostile claimant](../dup.md)

**Requires:** none.

### [Dependent](features/dependent.md)

**Requires:** [Hostile claimant](../dup.md).
`;

test('a qualified hostile link does not fall back to a valid entry sharing its basename', () => {
  const result = analyze({ FEATURES: HOSTILE_SLUG_COLLISION_FEATURES });
  const dependent = findByTitle(result.structuralErrors, 'Dependent');
  assert.ok(dependent, JSON.stringify(result.structuralErrors));
  assert.ok(dependent.problem.includes('does not resolve to any active backlog entry'), dependent.problem);
  assert.ok(
    !titles(result.blocked).includes('Dependent'),
    `the link must not silently resolve to either claimant: ${titles(result.blocked).join(' | ')}`,
  );
  assert.ok(!titles(result.ready).includes('Dependent'), titles(result.ready).join(' | '));
  assert.ok(titles(result.ready).includes('Valid claimant'), titles(result.ready).join(' | '));
  assert.deepStrictEqual(
    result.structuralErrors.filter((e) => e.index === '[duplicate]'),
    [],
    'one catalog-grammar claimant and one hostile claimant are not a duplicate self-target',
  );
});

const HOSTILE_CYCLE_NODE_IDENTITY_FEATURES = `# Features

## Area

### [Alpha](../dup.md)

**Requires:** [Beta](FEATURES.md#beta).

### [Beta](/other.md)

**Requires:** [Alpha](FEATURES.md#alpha).

### [Gamma](/dup.md)

**Requires:** none.
`;

test('two hostile self-targets sharing a path are distinct cycle nodes', () => {
  const result = analyze({ FEATURES: HOSTILE_CYCLE_NODE_IDENTITY_FEATURES });
  const cycle = result.structuralErrors.find((e) => e.index === '[cycle]');
  assert.ok(cycle, JSON.stringify(result.structuralErrors));
  assert.strictEqual(cycle.title, '2-node cycle');
  assert.ok(
    cycle.problem.includes('FEATURES.md/Alpha') && cycle.problem.includes('FEATURES.md/Beta'),
    `the cycle must name its own members, not a same-path bystander: ${cycle.problem}`,
  );
  assert.ok(!cycle.problem.includes('FEATURES.md/Gamma'), cycle.problem);
  assert.ok(
    titles(result.ready).includes('Gamma'),
    `a bystander sharing a hostile self-target path must not inherit the cycle exclusion: ${titles(result.ready).join(' | ')}`,
  );
});

test('breakoutTargets include entries whose classification terminated in a structural error', () => {
  assert.ok(gates.breakoutTargets.some((t) => t.target === 'features/kappa.md'), JSON.stringify(gates.breakoutTargets));
});

const MIXED_SLICE_FEATURES = `# Features

## Area

### [Mu](features/mu.md)

**Slices:**

- **MVP.** Base.
- **Cont.** Extra.
  **Requires:** vendor SDK.

**Requires:** none.
`;

const mixedSliceRs = analyze({ FEATURES: MIXED_SLICE_FEATURES });

function breakoutOutcome(rs, target) {
  const rec = rs.breakoutTargets.find((t) => t.target === target);
  assert.ok(rec, `${target} not in breakoutTargets: ${JSON.stringify(rs.breakoutTargets)}`);
  return rec.outcome;
}

test('breakoutTargets carry a structural outcome for a non-sliced entry whose classification failed', () => {
  assert.strictEqual(breakoutOutcome(gates, 'features/kappa.md'), 'structural');
  assert.strictEqual(breakoutOutcome(missingReqExtRs, 'features/gamma.md'), 'structural');
});

test('breakoutTargets carry a cycle outcome for a well-formed cycle member and structural for a malformed one', () => {
  assert.strictEqual(breakoutOutcome(extCycleRs, 'features/anna.md'), 'cycle');
  assert.strictEqual(breakoutOutcome(extCycleRs, 'features/bob.md'), 'cycle');
  assert.strictEqual(breakoutOutcome(extLinkCycleRs, 'features/anna.md'), 'cycle');
  assert.strictEqual(breakoutOutcome(extLinkCycleRs, 'features/bob.md'), 'structural', 'structural wins over cycle');
});

test('breakoutTargets carry a structural outcome for a sliced entry mixing a ready slice with a structural slice', () => {
  assert.ok(findByTitle(mixedSliceRs.ready, '[Mu: MVP]'), titles(mixedSliceRs.ready).join(', '));
  assert.ok(findByTitle(mixedSliceRs.structuralErrors, '[Mu: Cont]'), titles(mixedSliceRs.structuralErrors).join(', '));
  assert.strictEqual(breakoutOutcome(mixedSliceRs, 'features/mu.md'), 'structural');
});

test('breakoutTargets omit the outcome field for a resolved entry', () => {
  const iota = gates.breakoutTargets.find((t) => t.target === 'features/iota.md');
  assert.ok(iota, JSON.stringify(gates.breakoutTargets));
  assert.ok(!('outcome' in iota), JSON.stringify(iota));
});

test('real structural and cycle outcomes reach the missing-breakout notice end to end', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-outcome-${process.pid}`);
  const backlogDir = path.join(tmpRoot, '.nightshift');
  fs.mkdirSync(backlogDir, { recursive: true });
  try {
    const structural = scanBreakoutTargets(mixedSliceRs.breakoutTargets, backlogDir);
    assert.deepStrictEqual(structural.notices, [
      'FEATURES.md entry "Mu" links to features/mu.md, which does not exist; remove the broken link or create the file (its own classification already reports a structural error)',
    ]);
    const cycle = scanBreakoutTargets(extCycleRs.breakoutTargets, backlogDir);
    assert.deepStrictEqual(cycle.notices, [
      'FEATURES.md entry "Anna" links to features/anna.md, which does not exist; remove the broken link or create the file (it is a dependency-cycle member; see the cycle error)',
      'FEATURES.md entry "Bob" links to features/bob.md, which does not exist; remove the broken link or create the file (it is a dependency-cycle member; see the cycle error)',
    ]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ---------- CLI smoke test ----------

test('CLI rejects malformed UTF-8 in indexes and linked breakouts without changing the bytes', () => {
  const invalidBytes = Buffer.from([0xc3, 0x28]);
  const cases = [
    {
      name: 'FEATURES.md',
      prepare: (backlogDir) => fs.writeFileSync(path.join(backlogDir, 'FEATURES.md'), invalidBytes),
    },
    {
      name: 'features/bad.md',
      prepare: (backlogDir) => {
        fs.mkdirSync(path.join(backlogDir, 'features'), { recursive: true });
        fs.writeFileSync(path.join(backlogDir, 'FEATURES.md'), '# Features\n\n## Active\n\n### [Bad](features/bad.md)\n\n**Requires:** none.\n');
        fs.writeFileSync(path.join(backlogDir, 'features', 'bad.md'), invalidBytes);
      },
    },
  ];
  for (const fixture of cases) {
    const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-invalid-utf8-${process.pid}-${fixture.name.replaceAll('/', '-')}`);
    const backlogDir = path.join(tmpRoot, '.nightshift');
    fs.mkdirSync(backlogDir, { recursive: true });
    try {
      fixture.prepare(backlogDir);
      const target = path.join(backlogDir, ...fixture.name.split('/'));
      const completion = spawnSync(process.execPath, [path.join(__dirname, 'ready.js'), '--development', tmpRoot], { encoding: 'utf8' });

      assert.notStrictEqual(completion.status, 0);
      assert.strictEqual(completion.stderr, '');
      assert.deepStrictEqual(JSON.parse(completion.stdout), { error: `backlog file ${fixture.name} is not valid UTF-8; repair or replace the file and retry` });
      assert.deepStrictEqual(fs.readFileSync(target), invalidBytes);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
});

test('CLI preserves valid UTF-8, byte-order marks, and line endings', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-valid-utf8-${process.pid}`);
  const backlogDir = path.join(tmpRoot, '.nightshift');
  const title = `Caf${String.fromCharCode(0xe9)}`;
  const featuresBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# Features\r\n')]);
  const quickWinsBytes = Buffer.from(`# Quick wins\n\n## Active\n\n- **${title}**: preserve valid bytes.\n`);
  fs.mkdirSync(backlogDir, { recursive: true });
  fs.writeFileSync(path.join(backlogDir, 'FEATURES.md'), featuresBytes);
  fs.writeFileSync(path.join(backlogDir, 'QUICK_WINS.md'), quickWinsBytes);
  try {
    const completion = spawnSync(process.execPath, [path.join(__dirname, 'ready.js'), '--development', tmpRoot], { encoding: 'utf8' });
    const result = JSON.parse(completion.stdout);

    assert.equal(completion.status, 0);
    assert.equal(completion.stderr.replace(SQLITE_WARNING, ''), '');
    assert.equal(result.ready.some((entry) => entry.title.includes(title)), true);
    assert.deepEqual(fs.readFileSync(path.join(backlogDir, 'FEATURES.md')), featuresBytes);
    assert.deepEqual(fs.readFileSync(path.join(backlogDir, 'QUICK_WINS.md')), quickWinsBytes);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('CLI acquires a missing backlog root without an existence precheck or later traversal', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-missing-${process.pid}`);
  const backlogDir = path.join(tmpRoot, '.nightshift');
  fs.mkdirSync(tmpRoot, { recursive: true });
  const originalExistsSync = fs.existsSync;
  const originalLstatSync = fs.lstatSync;
  const originalReaddirSync = fs.readdirSync;
  const originalWrite = process.stdout.write;
  const originalExitCode = process.exitCode;
  let existsProbes = 0;
  let traversals = 0;
  let stdout = '';
  fs.existsSync = () => {
    existsProbes += 1;

    return false;
  };
  fs.lstatSync = (target, options) => {
    if (path.resolve(target) === path.resolve(backlogDir)) {
      const error = new Error('missing during root acquisition');
      error.code = 'ENOENT';
      throw error;
    }

    return originalLstatSync(target, options);
  };
  fs.readdirSync = (...args) => {
    traversals += 1;

    return originalReaddirSync(...args);
  };
  process.stdout.write = (chunk) => {
    stdout += chunk;

    return true;
  };
  process.exitCode = undefined;
  try {
    runCli(tmpRoot);
    assert.strictEqual(existsProbes, 0, 'root acquisition must not use existsSync');
    assert.strictEqual(traversals, 0, 'a missing root stops before traversal');
    assert.strictEqual(process.exitCode, 1);
    assert.deepStrictEqual(JSON.parse(stdout), { error: `no .nightshift directory found at ${backlogDir}; run /nightshift:init-backlog to scaffold the four-index layout` });
  } finally {
    fs.existsSync = originalExistsSync;
    fs.lstatSync = originalLstatSync;
    fs.readdirSync = originalReaddirSync;
    process.stdout.write = originalWrite;
    process.exitCode = originalExitCode;
    fs.rmSync(tmpRoot, { force: true, recursive: true });
  }
});

test('CLI maps backlog root removal during traversal to the missing-root result', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-removed-${process.pid}`);
  const backlogDir = path.join(tmpRoot, '.nightshift');
  fs.mkdirSync(backlogDir, { recursive: true });
  const originalReaddirSync = fs.readdirSync;
  const originalWrite = process.stdout.write;
  const originalExitCode = process.exitCode;
  let traversals = 0;
  let stdout = '';
  fs.readdirSync = (target, options) => {
    if (path.resolve(target) === path.resolve(backlogDir)) {
      traversals += 1;
      fs.rmSync(backlogDir, { force: true, recursive: true });
      const error = new Error('removed after root acquisition');
      error.code = 'ENOENT';
      throw error;
    }

    return originalReaddirSync(target, options);
  };
  process.stdout.write = (chunk) => {
    stdout += chunk;

    return true;
  };
  process.exitCode = undefined;
  try {
    runCli(tmpRoot);
    assert.strictEqual(traversals, 1, 'the failure occurs during traversal after root acquisition');
    assert.strictEqual(process.exitCode, 1);
    assert.deepStrictEqual(JSON.parse(stdout), { error: `no .nightshift directory found at ${backlogDir}; run /nightshift:init-backlog to scaffold the four-index layout` });
  } finally {
    fs.readdirSync = originalReaddirSync;
    process.stdout.write = originalWrite;
    process.exitCode = originalExitCode;
    fs.rmSync(tmpRoot, { force: true, recursive: true });
  }
});

test('CLI reports nested traversal disappearance without claiming the backlog root is missing', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-nested-removed-${process.pid}`);
  const backlogDir = path.join(tmpRoot, '.nightshift');
  const featuresDir = path.join(backlogDir, 'features');
  fs.mkdirSync(featuresDir, { recursive: true });
  const originalReaddirSync = fs.readdirSync;
  const originalWrite = process.stdout.write;
  const originalExitCode = process.exitCode;
  let stdout = '';
  fs.readdirSync = (target, options) => {
    if (path.resolve(target) === path.resolve(featuresDir)) {
      const error = new Error('nested directory removed during traversal');
      error.code = 'ENOENT';
      throw error;
    }

    return originalReaddirSync(target, options);
  };
  process.stdout.write = (chunk) => {
    stdout += chunk;

    return true;
  };
  process.exitCode = undefined;
  try {
    runCli(tmpRoot);
    const result = JSON.parse(stdout);
    assert.strictEqual(fs.statSync(backlogDir).isDirectory(), true, 'the backlog root remains present');
    assert.strictEqual(process.exitCode, 1);
    assert.ok(result.structuralErrors.some(error => error.title === 'Unwrap recovery discovery'));
    assert.ok(result.notices.includes('backlog tree changed during traversal; retry; unlinked backlog files and backlog links were not checked this run'));
    assert.strictEqual(Object.hasOwn(result, 'error'), false);
  } finally {
    fs.readdirSync = originalReaddirSync;
    process.stdout.write = originalWrite;
    process.exitCode = originalExitCode;
    fs.rmSync(tmpRoot, { force: true, recursive: true });
  }
});

test('CLI reports an unreadable backlog directory as a controlled traversal notice', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-nested-unreadable-${process.pid}`);
  const backlogDir = path.join(tmpRoot, '.nightshift');
  const featuresDir = path.join(backlogDir, 'features');
  fs.mkdirSync(featuresDir, { recursive: true });
  const originalReaddirSync = fs.readdirSync;
  const originalWrite = process.stdout.write;
  const originalExitCode = process.exitCode;
  let stdout = '';
  fs.readdirSync = (target, options) => {
    if (path.resolve(target) === path.resolve(featuresDir)) {
      const error = new Error('synthetic directory denial');
      error.code = 'EACCES';
      throw error;
    }

    return originalReaddirSync(target, options);
  };
  process.stdout.write = (chunk) => {
    stdout += chunk;

    return true;
  };
  process.exitCode = undefined;
  try {
    runCli(tmpRoot);
    const result = JSON.parse(stdout);
    assert.strictEqual(process.exitCode, 1);
    assert.ok(result.structuralErrors.some(error => error.title === 'Unwrap recovery discovery'));
    assert.ok(result.notices.includes('backlog tree could not be fully traversed (EACCES); retry; unlinked backlog files and backlog links were not checked this run'));
    assert.strictEqual(Object.hasOwn(result, 'error'), false);
  } finally {
    fs.readdirSync = originalReaddirSync;
    process.stdout.write = originalWrite;
    process.exitCode = originalExitCode;
    fs.rmSync(tmpRoot, { force: true, recursive: true });
  }
});

test('CLI rejects a contained backlog-root replacement before breakout traversal', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-root-replaced-${process.pid}`);
  const repoRoot = path.join(tmpRoot, 'repo');
  const backlogDir = path.join(repoRoot, '.nightshift');
  const replacement = path.join(repoRoot, 'replacement');
  const displaced = path.join(repoRoot, 'displaced');
  fs.mkdirSync(backlogDir, { recursive: true });
  fs.mkdirSync(replacement, { recursive: true });
  fs.writeFileSync(path.join(backlogDir, 'FEATURES.md'), '# Features\n');
  fs.writeFileSync(path.join(replacement, 'FEATURES.md'), '# Replacement\n');
  const originalLstatSync = fs.lstatSync;
  const originalWrite = process.stdout.write;
  const originalExitCode = process.exitCode;
  let rootStats = 0;
  let stdout = '';
  fs.lstatSync = (target, options) => {
    if (path.resolve(target) === path.resolve(backlogDir)) {
      rootStats += 1;
      if (rootStats === 3) {
        fs.renameSync(backlogDir, displaced);
        fs.symlinkSync(replacement, backlogDir, 'junction');
      }
    }

    return originalLstatSync(target, options);
  };
  process.stdout.write = (chunk) => {
    stdout += chunk;

    return true;
  };
  process.exitCode = undefined;
  try {
    runCli(repoRoot);
    assert.strictEqual(rootStats, 3, 'the replacement occurs at the first post-index revalidation');
    assert.strictEqual(process.exitCode, 1);
    assert.deepStrictEqual(JSON.parse(stdout), { error: `the .nightshift directory escapes its repository authority: ${backlogDir}` });
  } finally {
    fs.lstatSync = originalLstatSync;
    process.stdout.write = originalWrite;
    process.exitCode = originalExitCode;
    fs.rmSync(tmpRoot, { force: true, recursive: true });
  }
});

test('CLI reads a .nightshift dir and emits the same JSON shape', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-test-${process.pid}`);
  const backlogDir = path.join(tmpRoot, '.nightshift');
  fs.mkdirSync(backlogDir, { recursive: true });
  try {
    fs.writeFileSync(path.join(backlogDir, 'QUICK_WINS.md'), QUICK_WINS);
    fs.writeFileSync(path.join(backlogDir, 'FEATURES.md'), FEATURES
      .replace('### [Draft thing](features/draft.md)', '### [Linked draft](features/draft-linked.md)\n\nSecond draft, whose breakout exists on disk.\n\n### [Draft thing](features/draft.md)')
      .replace('Core engine for the thing.', 'Core engine for the thing. See [stale plan](plans/stale-plan.md) for historical context (body prose, not a breakout target).'));
    fs.writeFileSync(path.join(backlogDir, 'BUGS.md'), BUGS);
    fs.mkdirSync(path.join(backlogDir, 'features'), { recursive: true });
    fs.writeFileSync(path.join(backlogDir, 'features', 'beta.md'), '# Beta\n\n**Requires:** [Alpha](alpha.md).\n');
    fs.writeFileSync(path.join(backlogDir, 'features', 'draft-linked.md'), '# Draft\n\n  **External:** something.\n');
    fs.writeFileSync(path.join(backlogDir, 'features', 'gamma.md'), '# Gamma\n\nSee `**Requires:**` in the index.\n\n```\n**Requires:** example\n```\n');
    fs.mkdirSync(path.join(backlogDir, 'features', 'sigma.md'));
    const HISTORY_ONLY_TITLE = 'Retired baseline';
    fs.writeFileSync(path.join(backlogDir, 'FEATURES_HISTORY.md'), `# Features history\n\n## Entries\n\n### [${HISTORY_ONLY_TITLE}](features/retired-baseline.md)\n\n**Requires:** [Alpha](features/alpha.md).\n`);
    fs.mkdirSync(path.join(backlogDir, 'plans'), { recursive: true });
    fs.writeFileSync(path.join(backlogDir, 'plans', 'stale-plan.md'), '# Plan\n\nWrapped plan prose\nstays out of scope.\n\n**Requires:** [Alpha](features/alpha.md).\n');
    fs.writeFileSync(path.join(backlogDir, 'BUGS_HISTORY.md'), '# Bugs history\n\nA fixed bug whose entry\nis hard-wrapped.\n');
    fs.mkdirSync(path.join(backlogDir, 'patterns'), { recursive: true });
    fs.writeFileSync(path.join(backlogDir, 'patterns', 'wrapped.md'), '# Pattern\n\nPattern prose\nhard-wrapped.\n');
    fs.writeFileSync(path.join(backlogDir, 'features', 'orphan.md'), '# Orphan\n\nNo index entry links here\nand it is hard-wrapped.\n');
    const stdout = execFileSync(process.execPath, [path.join(__dirname, 'ready.js'), '--development', tmpRoot], { encoding: 'utf8' });
    const cli = JSON.parse(stdout);
    const hardWrapNotices = cli.notices.filter((n) => n.startsWith('backlog file ') && n.includes('hard-wrapped'));
    assert.deepStrictEqual(hardWrapNotices.map((n) => n.split(' has ')[0]), [
      'backlog file BUGS_HISTORY.md',
      'backlog file features/orphan.md',
      'backlog file patterns/wrapped.md',
    ], `every unlinked backlog file is noticed once and plans are not: ${JSON.stringify(hardWrapNotices)}`);
    assert.ok(Array.isArray(cli.ready) && cli.ready.length > 0);
    assert.ok(cli.indexes.missing.includes('PATTERNS.md'));
    assert.ok(
      cli.notices.some((n) => n.includes('features/alpha.md')),
      `broken breakout-file links should be noticed: ${JSON.stringify(cli.notices)}`,
    );
    assert.ok(
      cli.notices.some((n) => n.includes('features/alpha.md') && n.includes('(its Requires line still resolves normally)')),
      `non-draft notices must keep the Requires-resolution tail: ${JSON.stringify(cli.notices)}`,
    );
    assert.ok(
      cli.notices.some((n) => n.includes('features/draft.md') && n.includes('(exploring draft; Requires lines do not apply)')),
      `broken exploring links should carry the draft tail: ${JSON.stringify(cli.notices)}`,
    );
    assert.ok(
      !cli.notices.some((n) => n.includes('features/draft.md') && n.includes('Requires line still resolves')),
      'draft notices must not claim Requires resolution',
    );
    const betaError = cli.structuralErrors.find((e) => e.title === 'Beta');
    assert.ok(betaError, JSON.stringify(cli.structuralErrors));
    assert.ok(betaError.problem.includes('breakout file features/beta.md carries a **Requires:** line'), betaError.problem);
    assert.ok(betaError.problem.includes('delete the breakout line'), betaError.problem);
    assert.ok(cli.blocked.some((b) => b.title === 'Beta'), 'hygiene error coexists with the entry classification');
    const draftError = cli.structuralErrors.find((e) => e.title === 'Linked draft');
    assert.ok(draftError && draftError.problem.includes('**External:**'), JSON.stringify(cli.structuralErrors));
    assert.ok(!cli.structuralErrors.some((e) => e.title === 'Gamma' && e.problem.includes('breakout file')), 'backticked and fenced mentions never match');
    assert.ok(
      cli.notices.some((n) => n.includes('features/sigma.md') && n.includes('cannot be read as a file')),
      `directory target must be a notice: ${JSON.stringify(cli.notices)}`,
    );
    assert.ok(Array.isArray(cli.ready) && cli.ready.length > 0, 'report still emitted');
    assert.ok(
      !cli.structuralErrors.some((e) => e.index.includes('HISTORY')),
      `no structural error is attributed to a history archive index: ${JSON.stringify(cli.structuralErrors)}`,
    );
    assert.ok(
      !cli.notices.some((n) => n.includes('HISTORY') && !n.includes('hard-wrapped')),
      `no dependency notice references a history archive (only the line-discipline sweep reads it): ${JSON.stringify(cli.notices)}`,
    );
    assert.ok(
      !cli.structuralErrors.some((e) => e.title === HISTORY_ONLY_TITLE) &&
        !cli.ready.some((r) => r.title === HISTORY_ONLY_TITLE) &&
        !cli.blocked.some((b) => b.title === HISTORY_ONLY_TITLE) &&
        !cli.external.some((x) => x.title === HISTORY_ONLY_TITLE),
      'the entry that lives only in FEATURES_HISTORY.md must never surface in any classification',
    );
    assert.ok(
      !cli.structuralErrors.some((e) => e.problem.includes('plans/stale-plan.md')),
      `a body-prose link into plans/ is never treated as a breakout target: ${JSON.stringify(cli.structuralErrors)}`,
    );
    assert.ok(
      !cli.notices.some((n) => n.includes('plans/stale-plan.md')),
      `a body-prose link into plans/ never produces a breakout notice: ${JSON.stringify(cli.notices)}`,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('balanced parentheses in catalog links resolve through headings and Requires lines', () => {
  const result = analyzeCatalog([
    { target: 'FEATURES.md', contents: `## Area
### [Parent](features/parent(v2).md)

**Requires:** none.

### [Child](features/child.md)

**Requires:** [Parent](features/parent(v2).md).
` },
    { target: 'features/parent(v2).md', contents: '# Parent\n' },
    { target: 'features/child.md', contents: '# Child\n' },
  ]);

  assert.ok(findByTitle(result.ready, 'Parent'), JSON.stringify(result));
  assert.deepStrictEqual(findByTitle(result.blocked, 'Child').blockers, ['Parent']);
  assert.deepStrictEqual(result.structuralErrors, []);
  assert.deepStrictEqual(result.notices, []);
});

test('none is exclusive across top-level and inline Requires lines and masks cycle edges', () => {
  const result = analyze({ FEATURES: `## Area
### [Parent](features/parent.md)

**Requires:** none.

**Slices:**
- **MVP - Base.**
- **Continuation - Follow-up.**
  **Requires:** none., [Dependency](features/dependency.md).

### [Dependency](features/dependency.md)

**Requires:** none.

### [Mixed first](features/mixed-first.md)

**Requires:** none., [Cycle peer](features/cycle-peer.md).

### [Mixed last](features/mixed-last.md)

**Requires:** [Dependency](features/dependency.md), none.

### [Cycle peer](features/cycle-peer.md)

**Requires:** [Mixed first](features/mixed-first.md).
` });

  const inlineProblem = result.structuralErrors.find((error) => error.title.startsWith('[Parent:'))?.problem ?? '';
  assert.match(inlineProblem, /none\. must be the only item in \*\*Requires:\*\*/i, inlineProblem);
  for (const title of ['Mixed first', 'Mixed last']) {
    const problem = findByTitle(result.structuralErrors, title)?.problem ?? '';
    assert.match(problem, /none\. must be the only item in \*\*Requires:\*\*/i, `${title}: ${problem}`);
  }
  assert.ok(!result.structuralErrors.some((error) => error.index === '[cycle]'), JSON.stringify(result.structuralErrors));
});

test('duplicate top-level dependency labels are structural and mask cycle edges', () => {
  const result = analyze({ FEATURES: `## Area
### [Alpha](features/alpha.md)

**Requires:** [Beta](features/beta.md).

**Requires:** none.

**External:** service one.

**External:** service two.

### [Beta](features/beta.md)

**Requires:** [Alpha](features/alpha.md).
` });

  const problem = findByTitle(result.structuralErrors, 'Alpha')?.problem ?? '';
  assert.match(problem, /duplicate \*\*Requires:\*\* labels/i, problem);
  assert.match(problem, /duplicate \*\*External:\*\* labels/i, problem);
  assert.ok(!result.structuralErrors.some((error) => error.index === '[cycle]'), JSON.stringify(result.structuralErrors));
  assert.ok(!findByTitle(result.ready, 'Alpha'), JSON.stringify(result.ready));
  assert.ok(!findByTitle(result.blocked, 'Alpha'), JSON.stringify(result.blocked));
  assert.ok(!findByTitle(result.external, 'Alpha'), JSON.stringify(result.external));
});

test('duplicate top-level Slices labels are structural for their parent entry', () => {
  const result = analyze({ FEATURES: `## Area
### [Parent](features/parent.md)

**Slices:**
- **MVP.** Base.

**Slices:**
- **Continuation.** Follow-up.

**Requires:** none.
` });

  const problem = findByTitle(result.structuralErrors, 'Parent')?.problem ?? '';
  assert.match(problem, /duplicate \*\*Slices:\*\* labels/i, problem);
  assert.ok(!findByTitle(result.ready, '[Parent: MVP]'), JSON.stringify(result.ready));
  assert.ok(!findByTitle(result.ready, '[Parent: Continuation]'), JSON.stringify(result.ready));
});

test('duplicate External labels remain structural without masking valid cycle edges', () => {
  const result = analyze({ FEATURES: `## Area
### [Alpha](features/alpha.md)

**Requires:** [Beta](features/beta.md).

**External:** service one.

**External:** service two.

### [Beta](features/beta.md)

**Requires:** [Alpha](features/alpha.md).
` });

  const problem = findByTitle(result.structuralErrors, 'Alpha')?.problem ?? '';
  assert.match(problem, /duplicate \*\*External:\*\* labels/i, problem);
  assert.ok(findByTitle(result.structuralErrors, '2-node cycle'), JSON.stringify(result.structuralErrors));
  assert.ok(!findByTitle(result.ready, 'Alpha'), JSON.stringify(result.ready));
  assert.ok(!findByTitle(result.blocked, 'Alpha'), JSON.stringify(result.blocked));
  assert.ok(!findByTitle(result.external, 'Alpha'), JSON.stringify(result.external));
});

test('duplicate inline dependency labels are structural for their slice', () => {
  const result = analyze({ FEATURES: `## Area
### [Parent](features/parent.md)

**Slices:**
- **MVP.** Base.
- **Continuation.** Follow-up.
  **Requires:** none.
  **Requires:** [Dependency](features/dependency.md).
  **External:** service one.
  **External:** service two.

**Requires:** none.

### [Dependency](features/dependency.md)

**Requires:** none.
` });

  const problem = findByTitle(result.structuralErrors, '[Parent: Continuation]')?.problem ?? '';
  assert.match(problem, /duplicate \*\*Requires:\*\* labels/i, problem);
  assert.match(problem, /duplicate \*\*External:\*\* labels/i, problem);
  assert.ok(!findByTitle(result.ready, '[Parent: Continuation]'), JSON.stringify(result.ready));
  assert.ok(!findByTitle(result.blocked, '[Parent: Continuation]'), JSON.stringify(result.blocked));
  assert.ok(!findByTitle(result.external, '[Parent: Continuation]'), JSON.stringify(result.external));
});

test('only case-insensitive HTTP URLs are excluded from breakout scanning', () => {
  const result = analyze({ FEATURES: `## Exploring
### [Remote](HTTPS://example.invalid/idea)

### [Local](features/http-local.md)
` });

  assert.strictEqual(findByTitle(result.exploring, 'Remote').link, 'HTTPS://example.invalid/idea');
  assert.strictEqual(findByTitle(result.exploring, 'Local').link, 'features/http-local.md');
  assert.deepStrictEqual(result.breakoutTargets.map((target) => target.target), ['features/http-local.md']);
});

test('dependency lookup rejects invalid and mismatched qualified targets without weaker fallback', () => {
  const result = analyze({ FEATURES: `## Area
### [Parent](features/parent.md)

**Requires:** none.

### [Wrong path](features/wrong-path.md)

**Requires:** [Parent](features/typo.md).

### [Traversal](features/traversal.md)

**Requires:** [Parent](../features/parent.md).

### [Remote](features/remote.md)

**Requires:** [Parent](https://example.invalid/parent.md).

### [Empty](features/empty.md)

**Requires:** [Parent]().

### [Bare basename](features/bare.md)

**Requires:** [Parent](parent.md).

### [Index anchor](features/index-anchor.md)

**Requires:** [Parent](FEATURES.md#parent).
` });

  for (const title of ['Wrong path', 'Traversal', 'Remote', 'Empty']) {
    const problem = findByTitle(result.structuralErrors, title)?.problem ?? '';
    assert.match(problem, /does not resolve to any active backlog entry/, `${title}: ${problem}`);
    assert.ok(!findByTitle(result.blocked, title), `${title} must not acquire a fallback blocker`);
  }
  assert.deepStrictEqual(findByTitle(result.blocked, 'Bare basename').blockers, ['Parent']);
  assert.deepStrictEqual(findByTitle(result.blocked, 'Index anchor').blockers, ['Parent']);
});

test('index-anchor lookup stays bound to the exact active index', () => {
  const result = analyze({
    QUICK_WINS: `## Area
- **Quick Parent**: Ready work.
`,
    FEATURES: `## Area
### [Feature Parent](features/feature-parent.md)

**Requires:** none.

### [Shared](features/shared.md)

**Requires:** none.

### [Wrong index](features/wrong-index.md)

**Requires:** [Bug Parent](FEATURES.md#bug-parent).

### [Feature valid](features/feature-valid.md)

**Requires:** [Feature Parent](FEATURES.md#feature-parent).

### [Bug valid](features/bug-valid.md)

**Requires:** [Bug Parent](BUGS.md#bug-parent).

### [Quick valid](features/quick-valid.md)

**Requires:** [Quick Parent](QUICK_WINS.md#quick-parent).

### [Duplicate valid](features/duplicate-valid.md)

**Requires:** [Shared](FEATURES.md#shared).

### [History](features/history.md)

**Requires:** [Feature Parent](FEATURES_HISTORY.md#feature-parent).

### [Quick history](features/quick-history.md)

**Requires:** [Quick Parent](QUICK_WINS_HISTORY.md#quick-parent).

### [Bug history](features/bug-history.md)

**Requires:** [Bug Parent](BUGS_HISTORY.md#bug-parent).

### [Pattern index](features/pattern-index.md)

**Requires:** [Feature Parent](PATTERNS.md#feature-parent).

### [Traversal index](features/traversal-index.md)

**Requires:** [Feature Parent](../FEATURES.md#feature-parent).

### [Nested index](features/nested-index.md)

**Requires:** [Feature Parent](nested/FEATURES.md#feature-parent).

### [Case-variant index](features/case-variant-index.md)

**Requires:** [Feature Parent](features.md#feature-parent).
`,
    BUGS: `## Area
### [Bug Parent](bugs/bug-parent.md)

**Requires:** [Wrong index](BUGS.md#wrong-index).

### [Shared](bugs/shared.md)

**Requires:** none.
`,
  });

  assert.deepStrictEqual(findByTitle(result.blocked, 'Feature valid').blockers, ['Feature Parent']);
  assert.deepStrictEqual(findByTitle(result.blocked, 'Bug valid').blockers, ['Bug Parent']);
  assert.deepStrictEqual(findByTitle(result.blocked, 'Quick valid').blockers, ['Quick Parent']);
  assert.deepStrictEqual(findByTitle(result.blocked, 'Duplicate valid').blockers, ['Shared']);
  for (const title of ['Wrong index', 'History', 'Quick history', 'Bug history', 'Pattern index', 'Traversal index', 'Nested index', 'Case-variant index']) {
    const problem = findByTitle(result.structuralErrors, title)?.problem ?? '';
    assert.match(problem, /does not resolve to any active backlog entry/, `${title}: ${problem}`);
    assert.ok(!findByTitle(result.blocked, title), `${title} must not acquire a cross-index blocker`);
  }
  assert.ok(!result.structuralErrors.some((error) => error.index === '[cycle]'), JSON.stringify(result.structuralErrors));
});

test('legacy history detection handles repeated empty and populated sections', () => {
  const result = analyzeCatalog([
    { target: 'FEATURES.md', contents: `## Implemented

## Area

## Implemented

### Shipped item

## Later
` },
  ]);

  assert.deepStrictEqual(result.evidence.legacyHistory, [
    { indexPath: '.nightshift/FEATURES.md', historyPath: '.nightshift/FEATURES_HISTORY.md' },
  ]);
});

test('legacy history detection masks type-one raw HTML opened at end of line', () => {
  const result = analyzeCatalog([
    { target: 'FEATURES.md', contents: `<script
## Implemented

### Not backlog history
</script>

## Area
` },
  ]);

  assert.deepStrictEqual(result.evidence.legacyHistory, []);
});

test('legacy history detection masks type-six raw HTML opened at end of line', () => {
  const result = analyzeCatalog([
    { target: 'FEATURES.md', contents: `<div
## Implemented

### Not backlog history

## Area
` },
  ]);

  assert.deepStrictEqual(result.evidence.legacyHistory, []);
});

test('legacy history detection masks every type-six block tag', () => {
  const tags = ['basefont', 'frame', 'frameset', 'noframes', 'optgroup', 'option'];

  for (const tag of tags) {
    const result = analyzeCatalog([{ target: 'FEATURES.md', contents: `<${tag}\n## Implemented\n\n### Not backlog history\n\n## Area\n` }]);

    assert.deepStrictEqual(result.evidence.legacyHistory, [], tag);
  }
});

test('malformed long HTML tag candidates remain bounded and preserve later entries', () => {
  const contents = `# Features

<x ${' '.repeat(3000)}<

## Area

### [Ready](features/ready.md)

**Requires:** none.
`;
  const startedAt = process.hrtime.bigint();
  const result = analyzeCatalog([{ target: 'FEATURES.md', contents }]);
  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;

  assert.ok(elapsedMs < 2000, `malformed HTML probing took ${elapsedMs.toFixed(1)}ms`);
  assert.ok(findByTitle(result.ready, 'Ready'), JSON.stringify(result));
});

// ---------- backlog link notices ----------

const LINK_FIXTURE = [
  { target: 'QUICK_WINS.md', contents: `# Quick wins

## Current

### [Linked win](features/win-record.md)

See [the missing record](features/absent.md) and [a report](reports/elsewhere.md) and [the web](https://example.test/x.md).

### [Unlinked heading win](features/missing-win.md)
` },
  { target: 'FEATURES.md', contents: `# Features

## Area

### [Alpha](features/alpha.md)

Alpha links [its section](features/alpha.md#design-notes), [a bad section](features/alpha.md#no-such-section), [shipped work](FEATURES_HISTORY.md#shipped-thing) and [the area](#area). Code \`[not a link](features/code.md)\` stays literal.

**Requires:** [Missing dependency](features/gone.md).

### [Drifted title](features/drift.md)

**Requires:** none.

### [Missing record](features/missing.md)

**Requires:** none.

## Exploring

### [Draft](features/draft.md)

A draft.
` },
  { target: 'BUGS.md', contents: '# Bugs\n\n## Current\n\nNothing tracked yet.\n' },
  { target: 'PATTERNS.md', contents: '# Patterns\n\n## Current\n\n### [Pattern name](patterns/shared.md)\n' },
  { target: 'FEATURES_HISTORY.md', contents: '# Features history\n\n## Entries\n\n### Shipped thing\n\n- [Shipped thing](features/shipped.md): shipped. [Dead history link](features/long-gone.md) is not checked.\n' },
  { target: 'features/win-record.md', contents: '# `Linked` win\n' },
  { target: 'features/alpha.md', contents: '# Alpha\n\n## Design notes\n\nBack to [the index entry](../FEATURES.md#alpha) and [a sibling](child/leaf.md) and [a stale sibling](child/stale.md).\n' },
  { target: 'features/child/leaf.md', contents: '# Leaf\n' },
  { target: 'features/drift.md', contents: '# Original title\n' },
  { target: 'features/draft.md', contents: '# Draft idea\n' },
  { target: 'features/shipped.md', contents: '# Shipped thing\n' },
  { target: 'features/orphan.md', contents: '# Orphan\n' },
  { target: 'bugs/lonely.md', contents: '# Lonely\n' },
  { target: 'patterns/shared.md', contents: '# Different pattern\n' },
];

const LINK_FIXTURE_NOTICES = [
  'FEATURES.md entry "Missing record" links to features/missing.md, which does not exist; remove the broken link or create the file (its Requires line still resolves normally)',
  'FEATURES.md line 7 links to features/alpha.md#no-such-section, but features/alpha.md has no heading with that anchor; fix the anchor or the heading',
  'QUICK_WINS.md line 7 links to features/absent.md, which does not exist; fix or remove the link',
  'QUICK_WINS.md line 9 links to features/missing-win.md, which does not exist; fix or remove the link',
  'features/alpha.md line 5 links to child/stale.md, which does not exist; fix or remove the link',
  'FEATURES.md entry "Drifted title" links to features/drift.md, whose title is "Original title"; align the entry title and the record heading',
  'FEATURES.md entry "Draft" links to features/draft.md, whose title is "Draft idea"; align the entry title and the record heading',
  'PATTERNS.md entry "Pattern name" links to patterns/shared.md, whose title is "Different pattern"; align the entry title and the record heading',
  '2 backlog records are not reachable by links from any backlog index: bugs/lonely.md, features/orphan.md; link each from the index entry, history entry or parent record that tracks it, or move it out of the backlog directories',
];

test('link notices report broken links and anchors, title drift and unreachable records without duplicating existing checks', () => {
  const result = analyzeCatalog(LINK_FIXTURE);

  assert.deepStrictEqual(result.notices, LINK_FIXTURE_NOTICES);
  assert.deepStrictEqual(result.evidence.notices.map((item) => item.evidencePaths), [
    ['FEATURES.md'],
    ['FEATURES.md', 'features/alpha.md'],
    ['QUICK_WINS.md'],
    ['QUICK_WINS.md'],
    ['features/alpha.md'],
    ['FEATURES.md', 'features/drift.md'],
    ['FEATURES.md', 'features/draft.md'],
    ['PATTERNS.md', 'patterns/shared.md'],
    ['bugs/lonely.md', 'features/orphan.md'],
  ]);
  assert.ok(result.structuralErrors.some((error) => error.title === 'Alpha' && error.problem.includes('features/gone.md')), 'the Requires link stays a structural error');
  assert.ok(!result.notices.some((notice) => notice.includes('features/gone.md') || notice.includes('long-gone') || notice.includes('reports/') || notice.includes('example.test') || notice.includes('code.md')), 'dependency, history, out-of-scope and code-span links are not link notices');
});

test('link notices from the CLI match the catalog adapter exactly', () => {
  const tmpRoot = path.join(__dirname, '..', '..', '.tmp', `ready-links-${process.pid}`);
  const backlogDir = path.join(tmpRoot, '.nightshift');
  try {
    for (const item of LINK_FIXTURE) {
      fs.mkdirSync(path.dirname(path.join(backlogDir, item.target)), { recursive: true });
      fs.writeFileSync(path.join(backlogDir, item.target), item.contents);
    }
    const cli = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'ready.js'), '--development', tmpRoot], { encoding: 'utf8' }));
    const { evidence, ...catalog } = analyzeCatalog(LINK_FIXTURE);

    assert.ok(evidence);
    assert.deepStrictEqual(catalog, withoutCliFields(cli));
    assert.deepStrictEqual(cli.notices, LINK_FIXTURE_NOTICES);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('records stay reachable through parent records, history entries and dependency lines', () => {
  const result = analyzeCatalog([
    { target: 'FEATURES.md', contents: '## Area\n\n### [Parent](features/parent.md)\n\n**Requires:** [Other](features/other.md).\n\n### [Other](features/other.md)\n\n**Requires:** none.\n' },
    { target: 'BUGS_HISTORY.md', contents: '# Bugs history\n\n- [Fixed](bugs/fixed.md): fixed.\n' },
    { target: 'features/parent.md', contents: '# Parent\n\nSee [the child](parent/child.md).\n' },
    { target: 'features/parent/child.md', contents: '# Child\n\nSee [the grandchild](grandchild.md).\n' },
    { target: 'features/parent/grandchild.md', contents: '# Grandchild\n' },
    { target: 'features/other.md', contents: '# Other\n' },
    { target: 'bugs/fixed.md', contents: '# Fixed\n' },
  ]);

  assert.deepStrictEqual(result.notices, []);
});

test('link extraction reads rendered inline and used reference links, and marks dependency declarations', () => {
  const links = extractLinks([
    '[![badge](img/badge.png)](features/a.md) [spaced](<features/a b.md>) [titled](features/t.md "Title") [paren](features/p(1).md)',
    'Escaped \\[not](features/no.md) and `[code](features/code.md)` stay literal; see [the full][Ref], [ref][] and [ref].',
    '',
    '[ref]: features/ref.md',
    '[unused]: features/unused.md',
    '',
    '```',
    '[fenced](features/fenced.md)',
    '```',
    '',
    '    [indented](features/indented.md)',
    '',
    '**Requires:** [dep](features/dep.md),',
    '  [wrapped dep](features/wrapped.md).',
    '',
    'After [prose](features/prose.md), a mid-line **External:** label opens nothing: [still prose](features/still.md).',
  ].join('\n'));

  assert.deepStrictEqual(links.map(({ line, raw, dependency }) => [line, raw, dependency]), [
    [1, 'features/a.md', false],
    [1, 'img/badge.png', false],
    [1, 'features/a b.md', false],
    [1, 'features/t.md', false],
    [1, 'features/p(1).md', false],
    [4, 'features/ref.md', false],
    [13, 'features/dep.md', true],
    [14, 'features/wrapped.md', true],
    [16, 'features/prose.md', false],
    [16, 'features/still.md', false],
  ]);
});

test('heading anchors follow GitHub slugs for ATX and setext headings, entities, duplicates and explicit anchors', () => {
  const anchors = headingAnchors([
    '# Whole-backlog coherence audit: MVP - manual audit',
    '',
    '## Repeat',
    '',
    '## Repeat',
    '',
    '### [`Linked` **title**](features/x.md)',
    '',
    'Setext title',
    '============',
    '',
    'Fish &amp; Chips',
    '----------------',
    '',
    '```',
    '## Fenced',
    '<a id="fenced-anchor"></a>',
    '```',
    '',
    '    ## Indented code',
    '',
    '<a id="Custom-Anchor"></a>',
  ].join('\n'));

  assert.deepStrictEqual([...anchors].sort(), ['custom-anchor', 'fish--chips', 'linked-title', 'repeat', 'repeat-1', 'setext-title', 'whole-backlog-coherence-audit-mvp---manual-audit']);
});

test('link notices follow rendered Markdown at block boundaries', () => {
  const fixture = (prose, body = '') => [
    { target: 'FEATURES.md', contents: `## Area\n\n### [Record](features/record.md)\n\n**Requires:** none.\n\n${prose}\n` },
    { target: 'features/record.md', contents: `# Record\n\n${body}\n` },
  ];
  const orphan = { target: 'features/orphan.md', contents: '# Orphan\n' };
  const unreachableOrphan = '1 backlog record is not reachable by links from any backlog index: features/orphan.md; link each from the index entry, history entry or parent record that tracks it, or move it out of the backlog directories';
  const cases = [
    { name: 'setext and entity headings', items: fixture('[One](features/record.md#detail) [Two](features/record.md#fish--chips)', 'Detail\n------\n\n## Fish &amp; Chips'), notices: [] },
    { name: 'unused reference definitions', items: [...fixture('[unused]: features/orphan.md\n\n[dead]: features/missing.md'), orphan], notices: [unreachableOrphan] },
    { name: 'indented code', items: [...fixture('    [Example](features/missing.md) [Orphan](features/orphan.md)'), orphan], notices: [unreachableOrphan] },
    { name: 'fenced explicit anchor', items: fixture('[Ghost](features/record.md#ghost)', '```html\n<a id="ghost"></a>\n```'), notices: ['FEATURES.md line 7 links to features/record.md#ghost, but features/record.md has no heading with that anchor; fix the anchor or the heading'] },
    { name: 'commented explicit anchor and link', items: fixture('[Ghost](features/record.md#ghost) and <!-- [hidden](features/missing.md) -->', '<!--\n<a id="ghost"></a>\n-->'), notices: ['FEATURES.md line 7 links to features/record.md#ghost, but features/record.md has no heading with that anchor; fix the anchor or the heading'] },
    { name: 'reference link inside a heading', items: fixture('[Design](features/record.md#design)', '## [Design][section]\n\n[section]: https://example.test/'), notices: [] },
    { name: 'shadowed reference definition', items: [...fixture('', '[Child][ref]\n\n[ref]: child.md\n\n[ref]: orphan.md\n\n[Gone][gone]\n\n[gone]: child.md\n\n[gone]: missing.md'), { target: 'features/child.md', contents: '# Child\n' }, orphan], notices: [unreachableOrphan] },
    { name: 'quoted heading and quoted fence', items: fixture('[Design](features/record.md#design)', '> ## Design\n>\n> ```md\n> [Example](missing.md)\n> ```'), notices: [] },
    // Block structure precedes inline parsing, so a heading ends the paragraph an unclosed inline comment opened in.
    { name: 'inline comments in headings and paragraphs', items: fixture('[Top](features/record.md#details) [Ghost](features/record.md#ghost)', '## Details<!-- hidden -->\n\nIntro <!--\n## Ghost\n-->'), notices: [] },
    {
      name: 'blank-separated nested list items and code inside an item',
      items: [...fixture('', '- Parent\n\n    - [Child](child.md)\n    - [Sibling](sibling.md)\n\n- Other\n\n        [Code example](missing.md)'), { target: 'features/child.md', contents: '# Child\n' }, { target: 'features/sibling.md', contents: '# Sibling\n' }],
      notices: [],
    },
    {
      name: 'fence and heading inside list items',
      items: [...fixture('[Details](features/record.md#details) [More](features/record.md#more)', '- ## Details\n\n  Details prose.\n\n- Parent\n\n    ## More\n\n- Example\n\n    ```md\n    [Example](missing.md) [Orphan](orphan.md)\n    ```'), orphan],
      notices: [unreachableOrphan],
    },
    { name: 'named and numeric character references in headings', items: fixture('[Accent](features/record.md#caf%C3%A9) [Numeric](features/record.md#na%C3%AFve)', '## Caf&eacute;\n\n## Na&#239;ve'), notices: [] },
    { name: 'shortcut reference before a colon', items: [...fixture('Related [Child]: see the record.\n\n[child]: features/child.md'), { target: 'features/child.md', contents: '# Child\n' }], notices: [] },
    { name: 'named references with digits', items: [...fixture('[Scan](features/record.md#on-scan) [Squared](features/n&sup2;.md)', '## O(n&sup2;) scan'), { target: `features/n${String.fromCharCode(0xb2)}.md`, contents: '# Squared\n' }], notices: [] },
    {
      name: 'reference link on a dependency line',
      items: [
        { target: 'FEATURES.md', contents: '## Area\n\n### [Record](features/record.md)\n\n**Requires:** [Ghost][ghost].\n\n[ghost]: features/ghost.md\n' },
        { target: 'features/record.md', contents: '# Record\n' },
      ],
      notices: [],
      structural: true,
    },
    {
      name: 'character references in destinations',
      items: [...fixture('[Child](features/a&amp;b.md) [Literal](features/c\\&amp;d.md)'), { target: 'features/a&b.md', contents: '# Child\n' }],
      notices: ['FEATURES.md line 7 links to features/c&amp;d.md, which does not exist; fix or remove the link'],
    },
    {
      name: 'entry heading linking another index',
      items: [
        { target: 'QUICK_WINS.md', contents: '## Current\n\n### [Inspect bug backlog](BUGS.md)\n' },
        { target: 'BUGS.md', contents: '# Bugs\n' },
      ],
      notices: [],
    },
    {
      name: 'escaped destinations',
      items: [...fixture('[Missing](features/missing\\(old\\).md) [Child](features/child\\_one.md)'), { target: 'features/child_one.md', contents: '# Child\n' }],
      notices: ['FEATURES.md line 7 links to features/missing(old).md, which does not exist; fix or remove the link'],
    },
    {
      name: 'literal and paired emphasis in titles',
      items: [
        { target: 'FEATURES.md', contents: '## Area\n\n### [Import *.csv](features/import.md)\n\n**Requires:** none.\n\n### [**Bold** title](features/bold.md)\n\n**Requires:** none.\n' },
        { target: 'features/import.md', contents: '# Import .csv\n' },
        { target: 'features/bold.md', contents: '# Bold title<!-- note -->\n' },
      ],
      notices: ['FEATURES.md entry "Import *.csv" links to features/import.md, whose title is "Import .csv"; align the entry title and the record heading'],
    },
    {
      name: 'anchored title drift',
      items: [
        { target: 'FEATURES.md', contents: '## Area\n\n### [Wrong title](features/record.md#detail)\n\n**Requires:** none.\n' },
        { target: 'features/record.md', contents: '# Record\n\n## Detail\n' },
      ],
      notices: ['FEATURES.md entry "Wrong title" links to features/record.md, whose title is "Record"; align the entry title and the record heading'],
    },
  ];
  for (const { name, items, notices, structural = false } of cases) {
    const result = analyzeCatalog(items);

    assert.strictEqual(result.structuralErrors.length > 0, structural, `${name}: ${JSON.stringify(result.structuralErrors)}`);
    assert.deepStrictEqual(result.notices, notices, name);
  }

  for (const [name, contents] of [
    ['wrapped Requires', '## Area\n\n### [Record](features/record.md)\n\n**Requires:**\n  [Ghost](features/ghost.md).\n'],
    ['wrapped External', '## Area\n\n### [Record](features/record.md)\n\n**Requires:** none.\n\n**External:** vendor SDK,\n  [Ghost](features/ghost.md).\n'],
  ]) {
    const result = analyzeCatalog([{ target: 'FEATURES.md', contents }, { target: 'features/record.md', contents: '# Record\n' }]);

    assert.ok(result.structuralErrors.some((error) => error.problem.includes('Ghost')), `${name}: ${JSON.stringify(result.structuralErrors)}`);
    assert.ok(!result.notices.some((notice) => notice.includes('features/ghost.md')), `${name}: ${JSON.stringify(result.notices)}`);
  }
});

test('link resolution keeps only targets inside the backlog catalog scope', () => {
  assert.deepStrictEqual(resolveLink('features/a.md', '../FEATURES.md#Entry'), { file: 'FEATURES.md', anchor: 'Entry' });
  assert.deepStrictEqual(resolveLink('FEATURES.md', '#area'), { file: 'FEATURES.md', anchor: 'area' });
  assert.deepStrictEqual(resolveLink('FEATURES.md', 'features/a%20b.md'), { file: 'features/a b.md', anchor: null });
  for (const raw of ['../AGENTS.md', 'reports/r.md', 'MIGRATION_STATUS.md', 'features/image.png', 'https://example.test/FEATURES.md', 'mailto:x@example.test', '/FEATURES.md', 'features\\a.md', 'features/a.md?x', '#', '']) {
    assert.strictEqual(resolveLink('FEATURES.md', raw), null, raw);
  }
});

test('an unreadable backlog file skips its own links and the reachability check with a notice', () => {
  const notices = analyzeBacklogLinks({
    files: [
      { target: 'FEATURES.md', contents: '## Area\n\n[missing](features/missing.md)\n' },
      { target: 'features/locked.md', contents: undefined },
      { target: 'features/open.md', contents: '[broken](gone.md)\n' },
    ],
    linkedEntries: [{ index: 'FEATURES.md', title: 'Locked', target: 'features/locked.md' }],
    coveredTargets: new Set(),
    normalizeTitle: (title) => title.toLowerCase(),
  });

  assert.deepStrictEqual(notices.map((item) => item.notice), [
    'FEATURES.md line 3 links to features/missing.md, which does not exist; fix or remove the link',
    'features/open.md line 1 links to gone.md, which does not exist; fix or remove the link',
    'backlog records were not checked for reachability this run because a backlog file could not be read; retry',
  ]);
});

// ---------- summary ----------

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  process.exitCode = 1;
}
