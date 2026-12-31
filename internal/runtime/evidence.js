'use strict';

const fs = require('node:fs');
const { AsyncLocalStorage } = require('node:async_hooks');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { requireCondition, text } = require('./errors');

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function relativeParts(relative) {
  text(relative, 'artifact path');
  const parts = relative.split('/');
  requireCondition(!relative.includes('\\') && !path.isAbsolute(relative) && !parts.some(part => ['', '.', '..'].includes(part)), 'unsafe-path', 'Evidence paths must be project-relative with forward slashes');
  return parts;
}

function fileIdentity(root, relative) {
  const metadata = fs.lstatSync(path.join(root, ...relativeParts(relative)), { throwIfNoEntry: false, bigint: true });
  requireCondition(metadata === undefined || metadata.ino !== 0n, 'file-identity-unavailable', 'Cannot safely distinguish aliases for this filesystem entry');
  return { key: metadata ? `entry:${metadata.dev}:${metadata.ino}` : `path:${relative}`, exists: metadata !== undefined, directory: metadata?.isDirectory() ?? false };
}

function projectFile(root, relative) {
  const parts = relativeParts(relative);
  let current = fs.realpathSync.native(root);
  for (const segment of parts) {
    current = path.join(current, segment);
    const metadata = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!metadata) continue;
    requireCondition(!metadata.isSymbolicLink() && (metadata.isDirectory() || metadata.isFile() && metadata.nlink === 1), 'unsafe-path', `Unsupported reviewed entry ${relative}: linked or special files require explicit reconciliation`);
  }
  return current;
}

const GIT_OPTIONS = { windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30000 };

// Finish a batch once its captured content reaches this threshold. Fixtures can lower the threshold.
const LIMITS = { batchBytes: 64 * 1024 * 1024 };

const gitObjectId = (bytes, format) => createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

// The Git object ids these exact bytes would have as committed content: as read, and with CRLF line endings converted to LF.
function normalizedCandidates(bytes, format) {
  const candidates = [gitObjectId(bytes, format)];
  if (bytes.includes(13)) candidates.push(gitObjectId(Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1'), format));
  return candidates;
}

// Every write moves a file's change time, so an unchanged stamp shows that no write landed between two observations.
function writeStamp(target) {
  const metadata = fs.statSync(target, { bigint: true, throwIfNoEntry: false });
  return metadata ? `${metadata.size}:${metadata.mtimeNs}:${metadata.ctimeNs}` : null;
}

// With an object format, keep the bytes used for each file's raw hash and normalized candidates, and the write stamp taken before the read.
function readIdentities(root, paths, format = null) {
  return [...new Set(paths)].sort().map(relative => {
    const target = projectFile(root, relative);
    if (!fs.existsSync(target)) return { path: relative, sha256: null };
    requireCondition(fs.statSync(target).isFile(), 'unsafe-path', `Unsupported reviewed entry ${relative}: snapshots require regular files; submodule directories need explicit reconciliation`);
    const stamp = format ? writeStamp(target) : null;
    const bytes = fs.readFileSync(target);
    return format ? { path: relative, sha256: hash(bytes), candidates: normalizedCandidates(bytes, format), target, stamp, bytes } : { path: relative, sha256: hash(bytes) };
  });
}

// Whether a snapshot would admit a path, judged without reading it by the rules readIdentities applies: a missing path is recorded as
// absent, and a present one must be a regular file reached through no link. A path that cannot be inspected is not admitted.
function snapshotAdmits(root, relative) {
  try {
    const target = projectFile(root, relative);
    return !fs.existsSync(target) || fs.statSync(target).isFile();
  } catch {
    // A refused entry or a failed inspection, such as denied access, leaves the path for the controller to restore.
    return false;
  }
}

function fileSha256(root, relative) {
  return compareOnce(JSON.stringify(['sha256', root, relative]), () => readIdentities(root, [relative])[0].sha256);
}

// The worktree's object format, or null outside a Git worktree or when Git cannot report it.
function gitObjectFormat(root) {
  return compareOnce(JSON.stringify(['object-format', root]), () => readObjectFormat(root), format => format !== null);
}

function readObjectFormat(root) {
  const result = spawnSync('git', ['rev-parse', '--is-inside-work-tree', '--show-object-format'], { ...GIT_OPTIONS, cwd: root });
  if (result.error || result.status !== 0) return null;
  const [inside, format] = result.stdout.split('\n').map(line => line.trim());
  return inside === 'true' && ['sha1', 'sha256'].includes(format) ? format : null;
}

const OBJECT_ID = { sha1: /^[0-9a-f]{40}$/, sha256: /^[0-9a-f]{64}$/ };

// Hash the observed bytes through the path's attributes. Omit the id if Git cannot report one, or if those bytes have to be read again and
// the file cannot be read or no longer holds them.
function transformedBlob(root, file, format) {
  const bytes = file.bytes ?? observedAgain(file);
  if (bytes === null) return null;
  const result = spawnSync('git', ['hash-object', '--stdin', `--path=${file.path}`], { ...GIT_OPTIONS, cwd: root, encoding: 'buffer', input: bytes });
  if (result.error || result.status !== 0) return null;
  const id = result.stdout.toString('utf8').trim();
  return OBJECT_ID[format].test(id) ? id : null;
}

function observedAgain(file) {
  try {
    const bytes = fs.readFileSync(file.target);
    return hash(bytes) === file.sha256 ? bytes : null;
  } catch {
    // The failure concerns this file only, so the other files of its batch keep their ids.
    return null;
  }
}

// Git reads the files from disk in the batch. When an id matches a candidate, keep it only if the write stamp still matches.
// When the id falls outside the candidates, hash the observed bytes through the path's attributes in a separate Git process.
function verifiedBlobs(root, files, format) {
  const verified = new Map();
  if (files.length === 0 || files.some(file => file.path.includes('\n'))) return verified;
  const result = spawnSync('git', ['hash-object', '--stdin-paths'], { ...GIT_OPTIONS, cwd: root, input: files.map(file => file.path).join('\n') + '\n' });
  if (result.error || result.status !== 0) return verified;
  const ids = result.stdout.split('\n').map(line => line.trim()).filter(Boolean);
  if (ids.length !== files.length) return verified;
  files.forEach((file, index) => {
    if (file.candidates.includes(ids[index])) {
      if (writeStamp(file.target) === file.stamp) verified.set(file.path, ids[index]);
      return;
    }
    const id = transformedBlob(root, file, format);
    if (id) verified.set(file.path, id);
  });
  return verified;
}

// Each distinct path's raw sha256 and, when Git can verify it, its blob id, as a map in path order. Git processes a batch as a whole, so
// the other files in a batch can change what it reports for one file. A comparison scope therefore shares ids only between requests for
// the same files, and only when every present file has one. With tolerate, a file that cannot be read is left out, so that the other files
// keep their ids.
function blobIdentities(root, paths, format, tolerate = false) {
  const files = [...new Set(paths)].sort();
  const established = identities => identities.size === files.length && [...identities.values()].every(({ sha256, blob }) => !format || sha256 === null || blob !== undefined);
  return compareOnce(JSON.stringify(['blobs', root, format, files]), () => readBlobIdentities(root, files, format, tolerate), established);
}

// Read each path's raw identity and verify blob ids in batches. Release each batch's buffers before reading the next batch.
function readBlobIdentities(root, paths, format, tolerate) {
  if (!format) return new Map(readIdentities(root, paths).map(file => [file.path, { sha256: file.sha256 }]));
  const identities = new Map();
  let batch = [];
  let size = 0;
  const verify = () => {
    for (const [file, id] of verifiedBlobs(root, batch, format)) identities.get(file).blob = id;
    batch = [];
    size = 0;
  };
  for (const relative of paths) {
    let file;
    try {
      file = observedFile(root, relative, format);
    } catch (error) {
      if (!tolerate) throw error;
      continue;
    }
    identities.set(file.path, { sha256: file.sha256 });
    if (file.sha256 === null) continue;
    batch.push(file);
    size += file.size;
    if (size >= LIMITS.batchBytes) verify();
  }
  verify();
  return identities;
}

// One file's identity for a batch. A comparison scope shares it between batches without its bytes, so only the batch that read the file
// holds them. A later batch opens the file again without reading it, because one file that Git cannot open fails the whole batch.
function observedFile(root, relative, format) {
  let read = null;
  const observed = compareOnce(JSON.stringify(['observed', root, format, relative]), () => {
    const [{ bytes, ...identity }] = readIdentities(root, [relative], format);
    read = { ...identity, size: bytes?.length ?? 0, bytes };
    return { ...identity, size: read.size };
  });
  if (read) return read;
  if (observed.sha256 !== null) fs.closeSync(fs.openSync(observed.target, 'r'));
  return observed;
}

// The digest covers each recorded blob id, so evidence cannot gain a normalized identity that its dispatch did not record.
function snapshot(root, paths) {
  requireCondition(Array.isArray(paths) && paths.length > 0, 'empty-evidence', 'Snapshot requires artifact paths');
  const files = [...blobIdentities(root, paths, gitObjectFormat(root))].map(([file, identity]) => ({ path: file, ...identity }));
  return { digest: hash(JSON.stringify(files)), files };
}

// The marker for an entry that can no longer be read as a regular project file, such as one replaced by a directory or a link.
const UNREADABLE = Symbol('unreadable');

// The current sha256 of each distinct recorded path, null for a missing file. With tolerate, an unreadable entry maps to
// UNREADABLE instead of throwing, so it counts as changed without stopping the comparison of other paths.
function currentSha256(root, files, tolerate = false) {
  return new Map([...new Set(files.map(file => file.path))].sort().map(relative => {
    try {
      return [relative, fileSha256(root, relative)];
    } catch (error) {
      if (!tolerate) throw error;
      // Whatever stops the read, the recorded identity cannot be matched.
      return [relative, UNREADABLE];
    }
  }));
}

// The recorded files whose bytes changed, and among them those whose recorded blob id lets a renormalization be recognized:
// both versions exist and the record carries a blob id; evidence recorded without blob ids keeps the byte comparison.
function byteChanges(root, files, current = currentSha256(root, files)) {
  const changed = files.filter(file => current.get(file.path) !== file.sha256);
  return { changed, candidates: changed.filter(file => file.sha256 !== null && typeof current.get(file.path) === 'string' && typeof file.blob === 'string') };
}

// Verify the blob ids for the changed files with one object-format query and one hash per batch. Run a separate hash for each file
// whose batched id falls outside its candidates. A file whose id cannot be verified has no id in the result, nor, with tolerate, one that cannot be read.
function currentBlobs(root, candidates, tolerate = false) {
  if (candidates.length === 0) return new Map();
  const format = gitObjectFormat(root);
  if (!format) return new Map();
  return new Map([...blobIdentities(root, candidates.map(file => file.path), format, tolerate)].map(([file, { blob }]) => [file, blob]));
}

// The candidates Git would commit with their recorded content, as after a line-ending renormalization or a rewrite a clean filter removes.
function renormalizedPaths(root, candidates) {
  const blobs = currentBlobs(root, candidates);
  return new Set(candidates.filter(file => blobs.get(file.path) === file.blob).map(file => file.path));
}

// Git's refusal when discovery found no repository at all. An unusable GIT_DIR or .git file draws a different refusal that names
// the path it could not use, so only this wording is evidence of a project outside Git.
const NO_REPOSITORY = /not a git repository \(or any of the parent directories\)/i;

function samePath(left, right) {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

// Whether root or an ancestor Git would search holds a .git entry of any kind; discovery never enters a ceiling directory.
function gitEntryInDiscovery(root) {
  const ceilings = (process.env.GIT_CEILING_DIRECTORIES ?? '').split(path.delimiter).filter(Boolean).map(entry => path.resolve(entry));
  for (let directory = path.resolve(root); ; directory = path.dirname(directory)) {
    if (fs.lstatSync(path.join(directory, '.git'), { throwIfNoEntry: false })) return true;
    const parent = path.dirname(directory);
    if (parent === directory || ceilings.some(ceiling => samePath(ceiling, parent))) return false;
  }
}

// True only when every sign shows root outside any Git worktree: no GIT_DIR or GIT_WORK_TREE redirects discovery, no .git entry
// of any kind lies on the discovery path, even a broken one Git would skip, and Git itself refuses with its no-repository wording.
// Anything else, including a Git failure, is no evidence and returns false. Messages are forced untranslated for that match.
function outsideGitWorktree(root) {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || gitEntryInDiscovery(root)) return false;
  const result = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { ...GIT_OPTIONS, cwd: root, env: { ...process.env, LC_ALL: 'C', LANGUAGE: 'C' } });
  return !result.error && result.status === 128 && NO_REPOSITORY.test(result.stderr ?? '');
}

// Unchanged bytes are fresh. Changed bytes are fresh only when Git would commit the same content, as after a line-ending renormalization
// or a rewrite a clean filter removes.
function fresh(root, evidence) {
  return freshAll(root, [evidence])[0];
}

// Apply the same freshness rule to several snapshots. One byte comparison per distinct file serves every snapshot.
// Verify the candidates together with one object-format query and one hash per batch. Run a separate hash for each file whose batched
// id falls outside its candidates.
// Judging never throws: an inventory or entry that cannot be read leaves its snapshot not fresh and the others unaffected, so a
// status brief can name the stale evidence instead of failing, while every gate that needs fresh evidence still refuses.
function freshAll(root, evidences) {
  const comparable = evidences.map(evidence => {
    if (!evidence || !Array.isArray(evidence.files) || evidence.files.length === 0) return false;
    if (hash(JSON.stringify(evidence.files)) !== evidence.digest) return false;
    if (evidence.inventory) {
      try {
        const current = projectInventory(root, evidence.excludedPaths ?? [], evidence.includedPaths ?? []);
        if (JSON.stringify(current) !== JSON.stringify(evidence.files.map(file => file.path))) return false;
      } catch {
        // An inventory that cannot be established cannot show the snapshot current.
        return false;
      }
    }
    return true;
  });
  const sha256 = currentSha256(root, evidences.filter((_, index) => comparable[index]).flatMap(evidence => evidence.files), true);
  const decided = evidences.map((evidence, index) => {
    if (!comparable[index]) return false;
    const { changed, candidates } = byteChanges(root, evidence.files, sha256);
    if (changed.length === 0) return true;
    // A change that no blob id can explain decides the answer without consulting Git.
    return candidates.length === changed.length ? candidates : false;
  });
  let blobs = new Map();
  try {
    blobs = currentBlobs(root, decided.filter(Array.isArray).flat(), true);
  } catch {
    // A candidate that became unreadable after the byte comparison stays unverified, which never counts as unchanged.
  }
  return decided.map(result => (Array.isArray(result) ? result.every(file => blobs.get(file.path) === file.blob) : result));
}

// Comparison results, and the file and Git reads behind them, live only for one synchronous status evaluation. Never reuse them across
// operations or writes.
const comparisonScope = new AsyncLocalStorage();

function withEvidenceComparisons(callback) {
  return comparisonScope.run(new Map(), callback);
}

// One evaluation's result for a key, computed once within the comparison scope and every time outside it. A result that is not
// established, such as that of a Git process that failed, is not kept, so the next comparison computes its own.
function compareOnce(key, compute, established = () => true) {
  const cache = comparisonScope.getStore();
  if (cache?.has(key)) return cache.get(key);
  const result = compute();
  if (established(result)) cache?.set(key, result);
  return result;
}

// A snapshot of the whole reviewable project inventory, in the form a review's context snapshot takes.
function inventorySnapshot(root, excluded = [], included = []) {
  const paths = projectInventory(root, excluded, included);
  const ordinary = included.length ? new Set(projectInventory(root, excluded)) : null;
  return { ...snapshot(root, paths), inventory: true, excludedPaths: excluded, includedPaths: included,
    ...(ordinary ? { includedOnlyPaths: paths.filter(file => !ordinary.has(file)) } : {}) };
}

// The paths that appeared, disappeared or changed content since an inventory snapshot, sorted; null when that cannot be established.
function changedPaths(root, evidence) {
  const result = compareOnce(JSON.stringify([root, evidence]), () => computeChangedPaths(root, evidence));
  return result === null ? null : [...result];
}

function computeChangedPaths(root, evidence) {
  if (evidence?.inventory !== true || !Array.isArray(evidence.files) || hash(JSON.stringify(evidence.files)) !== evidence.digest) return null;
  try {
    const current = projectInventory(root, evidence.excludedPaths ?? [], evidence.includedPaths ?? []);
    const recorded = new Set(evidence.files.map(file => file.path));
    const present = new Set(current);
    for (const file of evidence.files) if (!present.has(file.path)) fileSha256(root, file.path);
    const changed = new Set([...current.filter(file => !recorded.has(file)), ...[...recorded].filter(file => !present.has(file))]);
    const { changed: altered, candidates } = byteChanges(root, evidence.files.filter(file => present.has(file.path)));
    const renormalized = renormalizedPaths(root, candidates);
    for (const file of altered) if (!renormalized.has(file.path)) changed.add(file.path);

    return [...changed].sort();
  } catch {
    // An unreadable or unsafe entry means the difference cannot be established, which never counts as confined.
    return null;
  }
}

// Private copies have no tracked inventory. Enumerate their regular inputs explicitly so additions and unsafe entries cannot
// evade the assignment check, including original inputs supplied for relevance. Empty directories carry no reviewed content.
function privateInputsCurrent(root, evidence) {
  try {
    const paths = [];
    const visit = (directory, prefix) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const relative = prefix + entry.name;
        const target = projectFile(root, relative);
        if (entry.isDirectory()) visit(target, relative + '/');
        else paths.push(relative);
      }
    };
    visit(root, '');
    const expected = evidence.files.filter(file => file.sha256 !== null).map(file => file.path).sort();
    const actualKeys = paths.map(file => fileIdentity(root, file).key);
    const expectedKeys = expected.map(file => fileIdentity(root, file).key);
    return new Set(actualKeys).size === actualKeys.length && new Set(expectedKeys).size === expectedKeys.length
      && JSON.stringify(actualKeys.sort()) === JSON.stringify(expectedKeys.sort()) && fresh(root, { ...evidence, inventory: false });
  } catch {
    return false;
  }
}

// Runtime-owned folders that no review inventory lists, whatever Git reports.
const UNINVENTORIED_DIRECTORIES = Object.freeze(['.nightshift/runs/', '.nightshift/inbox/', '.tmp/']);

// Whether a path lies in the ordinary project inventory, before exclusions and explicit selections: Git tracks it or does not ignore
// it, outside the runtime-owned folders. Null when Git cannot answer.
function inventoryVisible(root, file) {
  if (UNINVENTORIED_DIRECTORIES.some(directory => file.startsWith(directory))) return false;
  const result = spawnSync('git', ['check-ignore', '-q', '--', file], { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 30000 });
  if (result.error) return null;
  return result.status === 1 ? true : result.status === 0 ? false : null;
}

function projectInventory(root, excluded = [], included = []) {
  return [...compareOnce(JSON.stringify(['inventory', root, excluded, included]), () => readInventory(root, excluded, included))];
}

// The files that Git lists in the project, tracked or not, before any review's exclusions and inclusions.
function listedFiles(root) {
  const result = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30000 });
  requireCondition(!result.error && result.status === 0, 'inventory-failed', result.error?.message ?? result.stderr);
  return result.stdout.split('\0').filter(file => file && !UNINVENTORIED_DIRECTORIES.some(directory => file.startsWith(directory)));
}

function readInventory(root, excluded, included) {
  const visible = compareOnce(JSON.stringify(['listed-files', root]), () => listedFiles(root));
  const identities = new Map();
  const identity = file => {
    if (!identities.has(file)) identities.set(file, fileIdentity(root, file));
    return identities.get(file);
  };
  const exclusions = new Set(excluded.map(file => {
    const entry = identity(file);
    requireCondition(!entry.directory, 'invalid-review-paths', 'Exclusions must name individual file entries, not directories');
    return entry.key;
  }));
  const selected = new Map();
  for (const file of visible) {
    const key = identity(file).key;
    if (!exclusions.has(key) && !selected.has(key)) selected.set(key, file);
  }
  for (const file of included) {
    const key = identity(file).key;
    requireCondition(!exclusions.has(key), 'conflicting-review-paths', 'An explicitly selected artifact cannot also be excluded');
    if (!selected.has(key)) selected.set(key, file);
  }
  return [...selected.values()].sort();
}

function executeCommand(root, request) {
  text(request.name, 'check.name');
  text(request.executable, 'check.executable');
  requireCondition(!/\.(?:cmd|bat)$/i.test(request.executable), 'shell-required', 'Invoke Windows command shims through an explicit shell script, for example pwsh -NoProfile -File <script.ps1>');
  requireCondition(Array.isArray(request.args) && request.args.every(arg => typeof arg === 'string'), 'invalid-check', 'Check arguments must be a string array');
  requireCondition(request.timeoutMs === undefined || Number.isSafeInteger(request.timeoutMs) && request.timeoutMs > 0, 'invalid-check', 'Check timeout must be a positive integer');
  const resourceMode = request.resourceMode ?? 'inherit';
  requireCondition(request.resourceMode !== null, 'invalid-check-resource-mode', 'Check resourceMode cannot be null');
  const env = require('../releases/entry').verificationEnvironment(resourceMode);
  const startedAt = new Date().toISOString();
  const result = spawnSync(request.executable, request.args, { cwd: root, env, shell: false, windowsHide: true, encoding: 'utf8', timeout: request.timeoutMs ?? 120000, maxBuffer: 4 * 1024 * 1024 });
  return { name: request.name, executable: request.executable, args: request.args, resourceMode, startedAt, finishedAt: new Date().toISOString(), exitCode: result.status, error: result.error?.message ?? null, output: (result.stdout ?? '') + (result.stderr ?? '') };
}

function sameSnapshotBytes(before, after) {
  return before.files.length === after.files.length && before.files.every((file, index) => {
    const current = after.files[index];
    return file.path === current.path && file.sha256 === current.sha256;
  });
}

function verifyCommand(root, request) {
  const before = snapshot(root, request.paths);
  const result = executeCommand(root, request);
  const after = snapshot(root, request.paths);
  const inputsUnchanged = sameSnapshotBytes(before, after);
  return { ...result, snapshot: after, inputsUnchanged, passed: !result.error && result.exitCode === 0 && inputsUnchanged };
}

module.exports = { withEvidenceComparisons, compareOnce, privateInputsCurrent, changedPaths, executeCommand, fileIdentity, fileSha256, fresh, freshAll, hash, inventorySnapshot, inventoryVisible, LIMITS, outsideGitWorktree, projectFile, projectInventory, relativeParts, sameSnapshotBytes, snapshot, snapshotAdmits, verifyCommand };
