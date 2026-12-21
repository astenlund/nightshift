'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const { FILE, list, lookup, main, readLocations, remember } = require('../skills/inbox/locations');

const SCRIPT = path.resolve(__dirname, '../skills/inbox/locations.js');

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-locations-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = path.join(root, 'store');
  const project = name => {
    const folder = path.join(root, name);
    fs.mkdirSync(path.join(folder, '.nightshift'), { recursive: true });
    return folder;
  };
  return { root, store, project };
}

test('an unknown name has no remembered location, also before the file exists', t => {
  const { store } = sandbox(t);
  assert.deepEqual(lookup(store, 'Pluri-Bot'), { name: 'Pluri-Bot', path: null, state: 'unknown-name' });
  assert.deepEqual(list(store), []);
});

test('a remembered location is found by name in any letter case and usable while it holds .nightshift', t => {
  const { store, project } = sandbox(t);
  const folder = project('Pluri-Bot');
  const result = remember(store, 'Pluri-Bot', folder);
  assert.deepEqual(result, { name: 'Pluri-Bot', path: folder, state: 'ok', replaced: null });
  assert.deepEqual(lookup(store, 'pluri-bot'), { name: 'Pluri-Bot', path: folder, state: 'ok' });
  assert.deepEqual(fs.readdirSync(store), [FILE]);
});

test('remembering a name again replaces its entry whatever the letter case', t => {
  const { store, project } = sandbox(t);
  remember(store, 'Pluri-Bot', project('old'));
  const moved = project('new');
  assert.equal(remember(store, 'PLURI-BOT', moved).replaced, 'Pluri-Bot');
  assert.deepEqual(readLocations(store), { 'PLURI-BOT': moved });
});

test('a name with surrounding spaces replaces its entry and is found again', t => {
  const { store, project } = sandbox(t);
  remember(store, 'Pluri-Bot', project('old'));
  const moved = project('new');
  assert.equal(remember(store, '  pluri-bot ', moved).replaced, 'Pluri-Bot');
  assert.deepEqual(readLocations(store), { 'pluri-bot': moved });
  assert.equal(lookup(store, ' Pluri-Bot ').path, moved);
});

test('a remembered location that moved or stopped using Nightshift is reported, not used', t => {
  const { store, project } = sandbox(t);
  const gone = project('gone');
  const plain = project('plain');
  remember(store, 'gone', gone);
  remember(store, 'plain', plain);
  fs.rmSync(gone, { recursive: true });
  fs.rmSync(path.join(plain, '.nightshift'), { recursive: true });
  assert.equal(lookup(store, 'gone').state, 'missing');
  assert.equal(lookup(store, 'plain').state, 'no-nightshift');
  assert.deepEqual(list(store).map(entry => entry.state).sort(), ['missing', 'no-nightshift']);
});

test('remember refuses a relative path, a missing folder and a folder without .nightshift, writing nothing', t => {
  const { root, store } = sandbox(t);
  fs.mkdirSync(path.join(root, 'plain'));
  assert.throws(() => remember(store, 'x', 'relative/path'), { code: 'invalid-path' });
  assert.throws(() => remember(store, 'x', path.join(root, 'absent')), { code: 'missing' });
  assert.throws(() => remember(store, 'x', path.join(root, 'plain')), { code: 'no-nightshift' });
  assert.throws(() => remember(store, ' ', path.join(root, 'plain')), { code: 'invalid-name' });
  assert.equal(fs.existsSync(store), false);
});

test('an unreadable location file is reported and never overwritten', t => {
  const { store, project } = sandbox(t);
  fs.mkdirSync(store, { recursive: true });
  for (const content of ['{not json', JSON.stringify({ schema: 2, projects: {} }), JSON.stringify({ schema: 1, projects: { a: 1 } })]) {
    fs.writeFileSync(path.join(store, FILE), content);
    assert.throws(() => lookup(store, 'a'), { code: 'unreadable' });
    assert.throws(() => remember(store, 'a', project('a')), { code: 'unreadable' });
    assert.equal(fs.readFileSync(path.join(store, FILE), 'utf8'), content);
  }
});

test('the command line reports usage errors and results as JSON, resolving the store from LOCALAPPDATA', t => {
  const { root, project } = sandbox(t);
  const folder = project('DLSS5-Bot');
  const run = (...args) => {
    const result = spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, LOCALAPPDATA: root }, encoding: 'utf8' });
    return { status: result.status, output: JSON.parse(result.stdout) };
  };
  assert.deepEqual(run('set', 'DLSS5-Bot', folder), { status: 0, output: { name: 'DLSS5-Bot', path: folder, state: 'ok', replaced: null } });
  assert.ok(fs.existsSync(path.join(root, 'Nightshift', 'v4', FILE)));
  assert.deepEqual(run('get', 'dlss5-bot'), { status: 0, output: { name: 'DLSS5-Bot', path: folder, state: 'ok' } });
  const usage = run('get');
  assert.equal(usage.status, 1);
  assert.equal(usage.output.error, 'usage');
  assert.equal(run('set', 'x', 'relative').output.error, 'invalid-path');
  assert.throws(() => main(['forget', 'x'], path.join(root, 'Nightshift')), { code: 'usage' });
});
