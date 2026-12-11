'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const { format } = require('../tools/ways');

const SCRIPT = path.join(__dirname, '..', 'tools', 'ways.js');

const RESUME = {
  operation: 'dispatch',
  fields: { taskId: 'task-a', review: { kind: 'code', resume: 'af3b9d7c', relevance: { decision: 'applicability', changedPaths: ['spec.md'] } } },
};

const RESULT = {
  id: 'run-1',
  kind: 'delivery',
  revision: 7,
  status: 'running',
  next: [{ id: 'task-a', stage: 'review' }],
  assessmentApplicability: [{ taskId: 'task-a', next: 'Rerun the release gate before resuming the assessment.' }],
  conditions: [
    { code: 'review-required', subject: 'task-a', cause: 'needs review', ways: [RESUME, { operation: null, outside: true, step: 'Inspect the probe' }] },
    { code: 'closing-required', subject: 'run', ways: [] },
  ],
};

test('format prints a condition way whole, nested bindings included', () => {
  const output = format(RESULT);

  assert.ok(output.includes(`  - ${JSON.stringify(RESUME)}`), output);
  assert.ok(output.includes('"relevance":{"decision":"applicability","changedPaths":["spec.md"]}'), output);
  assert.ok(output.includes('  - {"operation":null,"outside":true,"step":"Inspect the probe"}'), output);
  assert.ok(output.includes('[1] {"code":"closing-required","subject":"run"}\n  ways: none'), output);
});

test('format lists every top-level field with its type, so an absent field shows by its absence', () => {
  const output = format(RESULT);

  assert.ok(output.includes('id "run-1", kind "delivery", revision 7, status "running"'), output);
  assert.ok(output.includes('fields: id (string), kind (string), revision (number), status (string), next (array(1)), assessmentApplicability (array(1)), conditions (array(2))'), output);
  assert.ok(format({ revision: 3 }).includes('conditions: undefined'));
  assert.ok(format({ conditions: null }).includes('conditions: null'));
});

test('format keeps a failed continuation out of the ways', () => {
  const continuation = { verified: false, kind: 'stop-hook', status: 'failed', operation: 'continuation', reason: 'The Stop hook serves another run.' };
  const output = format({ ...RESULT, continuation });

  assert.ok(output.includes('continuation (object)'), output);
  assert.ok(!output.includes('other ways:'), output);
});

test('format prints an error result whole', () => {
  const output = format({ error: 'run-stopped', message: 'The run is stopped' });

  assert.ok(output.startsWith('error: {"error":"run-stopped","message":"The run is stopped"}\n'), output);
});

test('format names a result that is not an object', () => {
  assert.equal(format([1]), 'the result is array(1), not an object\n');
});

test('the command reads a saved result with a byte order mark and refuses a wrong argument count', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ways-'));
  try {
    const file = path.join(folder, 'result.json');
    fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(RESULT))]));

    const run = spawnSync(process.execPath, [SCRIPT, file], { encoding: 'utf8' });
    const usage = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
    const missing = spawnSync(process.execPath, [SCRIPT, path.join(folder, 'absent.json')], { encoding: 'utf8' });

    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, format(RESULT));
    assert.equal(usage.status, 2);
    assert.match(usage.stderr, /usage: node tools[/]ways[.]js/);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /ENOENT/);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
