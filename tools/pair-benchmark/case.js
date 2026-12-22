'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { OLD_STORES, RUNS, STORES } = require('../../internal/runtime/store-files');

const LF = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const TAB = String.fromCharCode(9);
const NUL = String.fromCharCode(0);
const BACKSLASH = String.fromCharCode(92);
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

// The JSON text of a fallback reply: the reply itself when it starts with a JSON value, otherwise the
// last fenced block, which models add after a prose summary; a reply with neither is returned as is, so that parsing it fails.
function modelJsonText(reply) {
  const trimmed = reply.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return trimmed;
  const blocks = [...trimmed.matchAll(/```[a-z]*[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/gi)];

  return blocks.length ? blocks.at(-1)[1].trim() : trimmed;
}
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + LF);

function git(cwd, args, options = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';

  return execFileSync('git', ['-c', `safe.directory=${cwd.split(path.sep).join('/')}`, '-C', cwd, ...args], { env, maxBuffer: 512 * 1024 * 1024, timeout: 120000, stdio: ['pipe', 'pipe', 'pipe'], ...options });
}

function relativeFile(root, file) {
  if (typeof file !== 'string' || path.isAbsolute(file) || file.includes(BACKSLASH) || file.includes(':')
    || file.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git' || /[. ]$/.test(part))
    || file.split('/').some(part => /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:[.]|$)/i.test(part))
    || [...file].some(character => character.charCodeAt(0) < 32)) {
    throw new Error(`Invalid project path: ${file}`);
  }
  return path.join(root, ...file.split('/'));
}

function loadCase(file) {
  const definition = readJson(file);
  if (!path.isAbsolute(definition.root ?? '') || !ID.test(definition.runId) || !ID.test(definition.receiptId)
    || !SHA.test(definition.baseCommit) || !definition.taskId || typeof definition.requirement !== 'string' || !definition.requirement.trim()
    || typeof definition.truth !== 'string' || !Array.isArray(definition.checks) || !definition.checks.length) {
    throw new Error(`Invalid case definition: ${file}`);
  }
  if (definition.probes !== undefined && !Array.isArray(definition.probes)) throw new Error('Case probes must be an array');
  if (definition.acknowledgements !== undefined && (!Array.isArray(definition.acknowledgements)
    || !definition.acknowledgements.every(item => typeof item === 'string' && item.trim()))) throw new Error('Case acknowledgements must be nonempty strings');
  for (const check of [...definition.checks, ...(definition.probes ?? [])]) {
    if (typeof check.executable !== 'string' || !check.executable || !Array.isArray(check.args) || !check.args.every(arg => typeof arg === 'string')
      || (Object.hasOwn(check, 'dependsOnPrevious') && typeof check.dependsOnPrevious !== 'boolean')
      || (Object.hasOwn(check, 'timeoutMs') && (!Number.isSafeInteger(check.timeoutMs) || check.timeoutMs < 1 || check.timeoutMs > 2147483647))) {
      throw new Error(`Invalid check in case definition: ${file}`);
    }
  }
  return { ...definition, truth: path.resolve(path.dirname(file), definition.truth) };
}

// The stored state of a run, or undefined when the store file is absent or does not hold the run. The file is opened read-only.
function readRunState(file, runId) {
  if (!fs.existsSync(file)) return undefined;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('SELECT state FROM runs WHERE id = ?').get(runId)?.state;
  } finally {
    db.close();
  }
}

// The agreed outcome of a task. A case mined before store v4 names a run in the old delivery store, which v4 leaves in place
// and never migrates, so the lookup reads the v4 store first and the old store second, and uses the first one that holds the run.
function readRequirement(root, runId, taskId) {
  let state;
  for (const name of [STORES.delivery, OLD_STORES.delivery]) {
    state = readRunState(path.join(root, RUNS, name), runId);
    if (state !== undefined) break;
  }
  const outcome = state && JSON.parse(state).tasks.find(task => task.id === taskId)?.agreement?.outcome;
  if (typeof outcome !== 'string' || !outcome.length) throw new Error(`Run store lacks an agreed outcome for ${runId}/${taskId}`);

  return outcome;
}

function include(file) {
  return !file.startsWith('.nightshift/runs/') && !file.startsWith('.tmp/') && !file.split('/').includes('node_modules');
}

function tree(root, commit) {
  return new Map(git(root, ['ls-tree', '-r', '-z', commit], { encoding: 'utf8' }).split(NUL).filter(Boolean).map(entry => {
    const separator = entry.indexOf(TAB);
    const file = entry.slice(separator + 1);
    const [mode, type, id] = entry.slice(0, separator).split(' ');
    return [file, { mode, type, id }];
  }).filter(([file]) => include(file)));
}

function blobs(root, ids) {
  const unique = [...new Set(ids)];
  const output = git(root, ['cat-file', '--batch'], { input: unique.join(LF) + LF });
  const result = new Map();
  let offset = 0;
  while (offset < output.length) {
    const end = output.indexOf(10, offset);
    const [id, type, length] = output.subarray(offset, end).toString('ascii').split(' ');
    offset = end + 1;
    if (type === 'missing') continue;
    const size = Number(length);
    if (type !== 'blob' || !Number.isSafeInteger(size) || size < 0 || output[offset + size] !== 10) throw new Error(`Invalid Git blob response for ${id}`);
    result.set(id, output.subarray(offset, offset + size));
    offset += size + 1;
  }
  return result;
}

function readCache(root, receipt) {
  const { snapshot, retainedInputs } = receipt;
  if (retainedInputs?.kind !== 'cache-v1' || retainedInputs.digest !== snapshot.digest
    || hash(JSON.stringify(snapshot.files)) !== snapshot.digest) return new Map();
  const file = path.join(root, '.nightshift/runs/review-inputs.sqlite');
  if (!fs.existsSync(file)) return new Map();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (db.prepare('PRAGMA application_id').get().application_id !== 0x4e534943 || db.prepare('PRAGMA user_version').get().user_version !== 1) {
      throw new Error('Review input cache has an unsupported identity');
    }
    const row = db.prepare('SELECT body, checksum FROM inputs WHERE digest = ? AND length(CAST(body AS BLOB)) <= ?').get(snapshot.digest, 48 * 1024 * 1024);
    if (!row) return new Map();
    if (hash(row.body) !== row.checksum) throw new Error('Review input cache checksum mismatch');
    return new Map(JSON.parse(row.body).filter(entry => typeof entry.content === 'string').map(entry => [entry.path, Buffer.from(entry.content, 'base64')]));
  } finally {
    db.close();
  }
}

function sources(definition, receipt, base) {
  const present = receipt.snapshot.files.filter(file => include(file.path) && file.sha256 !== null);
  const bytes = blobs(definition.root, [...base.values()].map(item => item.id).concat(present.map(file => file.blob).filter(id => SHA.test(id ?? ''))));
  const result = { exact: 0, crlf: 0, cache: 0 };
  const reviewed = new Map();
  let cache;
  for (const file of present) {
    const baseEntry = base.get(file.path);
    const blob = bytes.get(file.blob ?? baseEntry?.id);
    const exact = blob && hash(blob) === file.sha256;
    const crlf = !exact && blob && Buffer.from(blob.toString('latin1').split(LF).map(line => line.endsWith(CR) ? line.slice(0, -1) : line).join(CR + LF), 'latin1');
    const converted = !exact && crlf && hash(crlf) === file.sha256;
    if (!exact && !converted) cache ??= readCache(definition.root, receipt);
    const restored = exact ? blob : converted ? crlf : cache.get(file.path);
    if (!restored || hash(restored) !== file.sha256) {
      throw new Error(`Cannot rebuild ${file.path}: ${restored || blob ? 'recorded SHA-256 mismatch' : 'recorded bytes unavailable'}`);
    }
    result[exact ? 'exact' : converted ? 'crlf' : 'cache']++;
    reviewed.set(file.path, { bytes: restored, mode: baseEntry?.mode ?? '100644' });
  }
  const baseFiles = new Map([...base].map(([file, { id, mode }]) => {
    if (!bytes.has(id)) throw new Error(`Missing base blob for ${file}`);
    return [file, { bytes: bytes.get(id), mode }];
  }));
  return { baseFiles, reviewed, verified: result };
}

function verifyPaths(root, receipt, base) {
  const seen = new Set();
  for (const file of receipt.snapshot.files.filter(entry => include(entry.path))) {
    relativeFile(root, file.path);
    const key = process.platform === 'win32' ? file.path.toLowerCase() : file.path;
    if (seen.has(key) || (file.sha256 !== null && !/^[0-9a-f]{64}$/.test(file.sha256))) throw new Error(`Invalid receipt entry for ${file.path}`);
    seen.add(key);
  }
  for (const [file, entry] of base) {
    relativeFile(root, file);
    if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) throw new Error(`Unsupported base file type: ${file}`);
  }
}

function writeTree(root, entries, previous = new Map()) {
  for (const file of previous.keys()) fs.unlinkSync(relativeFile(root, file));
  const directories = new Set();
  for (const file of previous.keys()) {
    for (let parent = path.dirname(relativeFile(root, file)); parent !== root; parent = path.dirname(parent)) directories.add(parent);
  }
  for (const directory of [...directories].sort((a, b) => b.length - a.length)) fs.rmdirSync(directory);
  for (const [file, { bytes, mode }] of entries) {
    const target = relativeFile(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes, { flag: 'wx', mode: mode === '100755' ? 0o755 : 0o644 });
  }
  git(root, ['add', '--all', '--force']);
  for (const [file, { mode }] of entries) {
    if (mode === '100755') git(root, ['update-index', '--chmod=+x', '--', file]);
  }
}

function directoriesToCopy(root, reviewed) {
  const directories = new Set([...reviewed.keys()].filter(file => LOCKFILES.includes(path.posix.basename(file))).map(file => path.posix.dirname(file)));
  const copies = [];
  for (const directory of directories) {
    const prefix = directory === '.' ? '' : directory + '/';
    for (const lock of LOCKFILES) {
      const file = prefix + lock;
      const wanted = reviewed.get(file)?.bytes;
      const live = relativeFile(root, file);
      if (Boolean(wanted) !== fs.existsSync(live) || (wanted && !wanted.equals(fs.readFileSync(live)))) throw new Error(`Dependency lockfile differs: ${file}`);
    }
    const modules = prefix + 'node_modules';
    if (fs.existsSync(relativeFile(root, modules))) copies.push(modules);
  }
  return copies;
}

function copyModules(source, target) {
  const root = fs.realpathSync(source);
  if (!fs.lstatSync(source).isDirectory()) throw new Error(`Dependency directory must be local: ${source}`);
  fs.cpSync(source, target, {
    recursive: true,
    verbatimSymlinks: true,
    errorOnExist: true,
    force: false,
    filter(file) {
      if (fs.lstatSync(file).isSymbolicLink()) {
        const link = fs.readlinkSync(file);
        const relative = path.relative(root, fs.realpathSync(file));
        if (path.isAbsolute(link) || path.isAbsolute(relative) || relative === '..' || relative.split(path.sep)[0] === '..') {
          throw new Error(`Dependency link leaves the copied directory: ${file}`);
        }
      }
      return true;
    },
  });
}

function replayDestination(source, destination) {
  const out = path.resolve(destination);
  if (fs.lstatSync(out, { throwIfNoEntry: false })) throw new Error(`Output directory exists: ${out}`);
  let ancestor = path.dirname(out);
  while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor);
  const resolved = path.resolve(fs.realpathSync(ancestor), path.relative(ancestor, out));
  const relative = path.relative(fs.realpathSync(source), resolved);
  if (!relative || (!path.isAbsolute(relative) && !relative.split(path.sep).includes('..') && !relative.startsWith('.tmp' + path.sep))) {
    throw new Error('Prepare the case outside the live project or under its .tmp directory');
  }
  return resolved;
}

function prepare(definition, destination) {
  const root = fs.realpathSync(definition.root);
  const out = replayDestination(root, destination);
  const requirement = readRequirement(root, definition.runId, definition.taskId);
  if (requirement !== definition.requirement) throw new Error('Case requirement differs from the agreed outcome in the run store');
  const receipt = readJson(path.join(root, '.nightshift/runs/reviews', definition.receiptId, 'receipt.json'));
  if (receipt.requestId !== definition.receiptId || receipt.runId !== definition.runId || receipt.taskId !== definition.taskId
    || receipt.kind !== 'code' || !Array.isArray(receipt.snapshot?.files)) throw new Error('Receipt does not identify this code assessment');

  const base = tree(root, definition.baseCommit);
  verifyPaths(out, receipt, base);
  const { baseFiles, reviewed, verified } = sources({ ...definition, root }, receipt, base);
  const copies = directoriesToCopy(root, reviewed);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.mkdirSync(out);
  git(out, ['init', '--quiet', '--template=']);
  const info = path.join(out, '.git/info');
  fs.mkdirSync(info, { recursive: true });
  fs.writeFileSync(path.join(info, 'exclude'), ['node_modules/', '/.tmp/', '/.nightshift/runs/', ''].join(LF));
  for (const [key, value] of Object.entries({
    'core.autocrlf': 'false',
    'core.hooksPath': '.git/disabled-hooks',
    'commit.gpgsign': 'false',
    'user.name': 'Pair benchmark',
    'user.email': 'benchmark@invalid',
  })) git(out, ['config', key, value]);
  writeTree(out, baseFiles);
  git(out, ['commit', '--quiet', '--allow-empty', '-m', 'base']);
  writeTree(out, reviewed, baseFiles);
  git(out, ['commit', '--quiet', '--allow-empty', '-m', 'change']);
  for (const [file, item] of reviewed) {
    if (!item.bytes.equals(fs.readFileSync(relativeFile(out, file)))) throw new Error(`Prepared bytes differ for ${file}`);
  }
  for (const directory of copies) copyModules(relativeFile(root, directory), relativeFile(out, directory));
  return { baseCommit: git(out, ['rev-parse', 'HEAD^'], { encoding: 'utf8' }).trim(),
    changeCommit: git(out, ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), verified, dependencies: copies };
}

module.exports = { LF, NUL, git, hash, loadCase, modelJsonText, prepare, readJson, relativeFile, replayDestination, writeJson };
