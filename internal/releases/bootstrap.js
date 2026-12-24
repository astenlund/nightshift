#!/usr/bin/env node
'use strict';

// This small router is copied to one fixed path beside the registry (.nightshift/specs/store-v4-cut.md, commitment 15), which the
// registered hooks name. It has no package imports, so plugin-cache removal cannot remove its ability to find a bundle. It verifies the
// installed release's copy against its manifest and starts that release's launcher, whose service then chooses the release that serves
// the operation: a run's own release for work on an unfinished run, the installed release otherwise.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

// The registry wait bounds of internal/releases/registry.js, repeated because this router imports nothing: a blocking connection
// waits LOCK_WAIT_MS for another process's write transaction, while a hook's blocking connection keeps HOOK_LOCK_WAIT_MS.
const LOCK_WAIT_MS = 30000;
const HOOK_LOCK_WAIT_MS = 5000;
// The one long wait of a Stop event, for the run store in the ownership read. It takes a third of the host's 60-second hook budget and
// leaves the rest to the later connections of the Stop path, which each keep the five-second hook bound.
const STOP_OWNER_WAIT_MS = 20000;
// The oldest major version that v4 runs, and its refusal code, repeated from internal/releases/administration.js for the same reason.
const OLDEST_MAJOR = 4;
const OLDER_RELEASE_CODE = 'older-release-unsupported';
const USAGE = `Call ${path.basename(__filename)} with the registration key and then the request file, or with the registration key and --hook for hook input on standard input`;

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

// A refusal of the router itself, with the structured fields that name what was wrong (commitment 18).
class RouterError extends Error {
  constructor(code, message, fields = {}) {
    super(message);
    this.code = code;
    this.fields = fields;
  }
}

const requireValue = (condition, message, code = 'retained-bootstrap-unavailable', fields = {}) => { if (!condition) throw new RouterError(code, message, fields); };

function readRecord(database, kind, key) {
  const row = database.prepare('SELECT value FROM records WHERE kind=? AND key=?').get(kind, key);
  return row ? JSON.parse(row.value) : null;
}

function verify(root, record) {
  requireValue(record && /^[a-f0-9-]{36}$/.test(record.key) && path.relative(root, record.root) === path.join('bundles', record.key), 'Invalid retained bundle location');
  const actualRoot = fs.realpathSync.native(record.root);
  requireValue(actualRoot === record.root && !fs.lstatSync(record.root).isSymbolicLink(), 'Retained bundle location changed');
  const manifestPath = 'internal/releases/payload.json';
  const manifestBytes = fs.readFileSync(path.join(actualRoot, manifestPath));
  requireValue(hash(manifestBytes) === record.manifestDigest, 'Retained manifest changed');
  const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes));
  requireValue(manifest.schema === 1 && manifest.name === 'nightshift' && `${manifest.version}-${record.manifestDigest}` === record.identity && Array.isArray(manifest.files) && manifest.files.length <= 10000, 'Unsupported retained manifest');
  const expected = new Set([manifestPath]);
  for (const file of manifest.files) {
    requireValue(typeof file.path === 'string' && file.path.split('/').every(part => part && part !== '.' && part !== '..') && !path.win32.isAbsolute(file.path) && !file.path.includes(String.fromCharCode(92)) && !file.path.includes(':'), 'Unsafe retained manifest path');
    const target = path.join(actualRoot, file.path);
    requireValue(fs.realpathSync.native(target) === target, 'Retained resource is linked');
    const stat = fs.lstatSync(target);
    requireValue(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size === file.bytes && stat.size <= 16 * 1024 * 1024, 'Retained resource shape changed');
    requireValue(hash(fs.readFileSync(target)) === file.sha256, 'Retained resource content changed');
    expected.add(file.path);
  }
  const walk = relative => fs.readdirSync(path.join(actualRoot, relative), { withFileTypes: true }).flatMap(entry => {
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    requireValue(!entry.isSymbolicLink(), 'Linked retained inventory entry');
    return entry.isDirectory() ? walk(name) : [name];
  });
  const actual = walk('');
  requireValue(actual.length === expected.size && actual.every(file => expected.has(file)), 'Retained inventory changed');
  return actualRoot;
}

// Whether the hook's session owns a running run of this registration in its project's v4 store: `owned` is true or false when the store
// could be read, and null when it could not, so that a busy store is never taken for a session that owns nothing. A Stop waits out a
// commit that keeps readers out of the store, since a Stop that misses its owner ends the turn without a reminder (commitment 10); other
// hooks do not wait. For an owner, `run` names the run and the progress token that its reminders count against, as currentToken in
// internal/runtime/reminders.js reads it, so that the release service can still count a reminder when contention later keeps it from
// the store (commitment 8); `run` is null when the token could not be read.
function ownership(input, registration, store) {
  if (!input?.cwd || !input.session_id) return { owned: false, run: null };
  let current = path.resolve(input.cwd);
  while (true) {
    const file = path.join(current, '.nightshift/runs/store-v4.sqlite');
    if (fs.existsSync(file)) {
      let database;
      try {
        database = new DatabaseSync(file, { readOnly: true, timeout: input.hook_event_name === 'Stop' ? STOP_OWNER_WAIT_MS : 0 });
        const row = database.prepare('SELECT r.id, r.revision, r.state FROM runs r JOIN active a ON a.id=r.id WHERE a.singleton=1').get();
        const state = row && JSON.parse(row.state);
        const resources = state && (Object.hasOwn(state, 'executionResources') ? state.executionResources : state.resources);
        const owned = state?.controller?.session === input.session_id && state.status === 'running' && resources?.registration === registration && resources.store === store;
        if (!owned) return { owned, run: null };
        let token = null;
        try {
          token = database.prepare('SELECT token FROM continuation_progress WHERE run_id=?').get(row.id)?.token ?? `revision:${row.revision}`;
        } catch { /* A token that cannot be read leaves a later contended Stop uncounted; ownership stays known. */ }

        return { owned, run: token ? { id: row.id, token } : null };
      } catch { return { owned: null, run: null }; }
      finally { database?.close(); }
    }
    if (fs.existsSync(path.join(current, '.git'))) return { owned: false, run: null };
    const parent = path.dirname(current);
    if (parent === current) return { owned: false, run: null };
    current = parent;
  }
}

function ownsRun(input, registration, store) {
  return ownership(input, registration, store).owned;
}

// The contention test of internal/releases/service.js, repeated because this router imports nothing: SQLite refused because another
// connection held the database past the wait.
function isBusy(error) {
  return [5, 6].includes(error?.errcode) || /database (?:table )?is locked|database is busy/i.test(error?.message ?? '');
}

// What a hook prints when the router fails: nothing for a session known to own no running run, and otherwise a message, also when the
// ownership read could not run, so that a failure never ends an owner's turn silently. The router never continues a turn itself, because
// only the release service can establish that Nightshift is enabled (commitment 13); a hook reads the registry past another process's
// write lock, so that contention there still reaches the service.
function hookFailure(owned, error) {
  if (owned === false) return {};
  if (owned === true) return { systemMessage: `Nightshift retained resources are unavailable: ${error.message}. Saved work remains incomplete; recover its bound resources before dependent operations.` };

  return { systemMessage: `Nightshift could not read this project's run store or reach its retained resources: ${error.message}. If this session owns a running run, its work remains incomplete; recover its bound resources before dependent operations.` };
}

// How long a refused call waits for a request on standard input, so that a caller that leaves an unused input open still gets the refusal.
const STDIN_PROBE_MS = 1000;

// Whether a request arrived on standard input, asked only when the call's arguments are refused outside hook mode. A console carries
// none. The probe takes the first chunk or waits STDIN_PROBE_MS at most, and then closes the stream, so that an input the caller keeps
// open never holds the refusal.
async function stdinCarriesData() {
  try {
    if (fs.fstatSync(0).isCharacterDevice()) return false;
  } catch { return false; }

  return new Promise(resolve => {
    const input = process.stdin;
    const finish = carried => {
      clearTimeout(timer);
      input.off('data', onData).off('end', onEnd).off('error', onEnd);
      input.destroy();
      resolve(carried);
    };
    const onData = chunk => finish(chunk.length > 0);
    const onEnd = () => finish(false);
    const timer = setTimeout(() => finish(false), STDIN_PROBE_MS);
    input.on('data', onData).once('end', onEnd).once('error', onEnd);
  });
}

// Reads the call's arguments and its request: the registration key, then the request file or --hook with hook input on standard input.
// Each refusal names the argument that is missing or malformed, and a request on standard input outside hook mode, apart from the
// message that states the expected call.
async function readCall(argv) {
  const registrationKey = argv[2];
  const hook = argv[3] === '--hook';
  // Hook input belongs on standard input, so a call that names --hook in either place never reports it.
  const hookMode = hook || argv[2] === '--hook';
  const refuse = async (argument, problem, statement) => {
    const piped = !hookMode && await stdinCarriesData();
    throw new RouterError('launcher-arguments-invalid', `${statement}${piped ? '; a request arrived on standard input, which only hook mode reads' : ''}. ${USAGE}`, { argument, problem, ...(piped ? { input: 'standard-input' } : {}) });
  };
  if (!(typeof registrationKey === 'string' && registrationKey.length > 0)) await refuse('registration-key', 'missing', 'The registration key is missing');
  if (!/^[a-f0-9]{64}$/.test(registrationKey)) await refuse('registration-key', 'malformed', 'The registration key is malformed: expected 64 lowercase hexadecimal digits');
  if (!hook && !(typeof argv[3] === 'string' && argv[3].length > 0)) await refuse('request-file', 'missing', 'The request file is missing');
  let bytes;
  try {
    bytes = fs.readFileSync(hook ? 0 : argv[3]);
  } catch (error) {
    if (hook) throw error;
    await refuse('request-file', 'malformed', `The second argument ${JSON.stringify(argv[3])} is neither --hook nor a readable request file (${error.code ?? error.message})`);
  }
  requireValue(bytes.length <= 4 * 1024 * 1024, 'Nightshift request exceeds its bound');

  return { registrationKey, hook, input: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) };
}

async function main() {
  const root = fs.realpathSync.native(path.resolve(__dirname, '../..'));
  let call = null;
  let owner = { owned: undefined, run: null };
  let database;
  let lease;
  try {
    call = await readCall(process.argv);
    const { registrationKey, hook, input } = call;
    if (hook) owner = ownership(input, registrationKey, root);
    const registryFile = path.join(root, 'registry.sqlite');
    const registryStat = fs.lstatSync(registryFile);
    requireValue(registryStat.isFile() && !registryStat.isSymbolicLink() && registryStat.nlink === 1, 'Retained registry is not an ordinary file');
    database = new DatabaseSync(registryFile);
    // The wait applies before the first read, since a commit in progress elsewhere keeps readers out too. A hook waits unless its session
    // is known to own no running run.
    database.exec(`PRAGMA busy_timeout=${hook ? (owner.owned === false ? 0 : HOOK_LOCK_WAIT_MS) : LOCK_WAIT_MS};`);
    requireValue(database.prepare('PRAGMA user_version').get().user_version === 1, 'Unsupported Nightshift store protocol');
    // A hook reads its records without the write lock, which another process's write transaction does not keep from a reader, so that
    // the release service still checks enablement and answers the hook (commitment 13).
    database.exec(hook ? 'BEGIN;' : 'BEGIN IMMEDIATE;');
    const registration = readRecord(database, 'registration', registrationKey);
    const plan = registration?.bootstrap ? registration : registration?.pending;
    requireValue(plan && path.resolve(plan.bootstrap) === fs.realpathSync.native(__filename), 'Nightshift bootstrap registration changed');
    const selectedRecord = readRecord(database, 'bundle', plan.baseBundle);
    const selected = verify(root, selectedRecord);
    // 4.0.0 could save a 3.3.x copy here after a downgrade. Verification has tied the record's identity to the copy's manifest version.
    requireValue(Number.parseInt(selectedRecord.identity, 10) >= OLDEST_MAJOR, `Nightshift ${selectedRecord.version} is older than version ${OLDEST_MAJOR}, whose launcher and records it cannot serve; install ${OLDEST_MAJOR}.0.0 or later, then use any Nightshift skill`, OLDER_RELEASE_CODE);
    const session = hook ? input.session_id : input.session;
    const leaseKey = randomUUID();
    const insertLease = () => database.prepare('INSERT INTO records(kind,key,value) VALUES(?,?,?)').run('operation', leaseKey, JSON.stringify({ schema: 1, kind: 'bootstrap', state: 'running', pid: process.pid, registration: registrationKey, session: session ?? null, bundle: selectedRecord.key }));
    if (hook) {
      database.exec('COMMIT;');
      // The lease only lets later operations reconcile this process, so a hook that another writer keeps from it goes on without one.
      try {
        database.exec('BEGIN IMMEDIATE;');
        insertLease();
        database.exec('COMMIT;');
        lease = leaseKey;
      } catch (error) {
        if (database.isTransaction) database.exec('ROLLBACK;');
        if (!isBusy(error)) throw error;
      }
    } else {
      insertLease();
      database.exec('COMMIT');
      lease = leaseKey;
    }
    database.close();
    database = null;
    const handler = require(path.join(selected, 'internal/releases/launcher.js'));
    await handler.route({ ...input, action: hook ? 'hook' : input.action, hookInput: hook ? input : undefined }, { store: root, registration: registrationKey, implementationBundle: selectedRecord.key, bootstrapOperation: lease, nativeHook: hook, ...(hook ? { ownsRun: owner.owned, ownedRun: owner.run } : {}) });
  } catch (error) {
    if (call?.hook) process.stdout.write(JSON.stringify(hookFailure(owner.owned, error)) + '\n');
    else {
      // A refusal from the started release keeps its code and message; only the router's own failures use its own code.
      process.stderr.write(JSON.stringify({ error: error.code ?? 'retained-bootstrap-unavailable', message: error.message, ...(error.fields ?? {}), ...(error.conditions ? { conditions: error.conditions } : {}) }) + '\n');
      process.exitCode = 1;
    }
  } finally {
    database?.close();
    if (lease) {
      let cleanup;
      try {
        cleanup = new DatabaseSync(path.join(root, 'registry.sqlite'));
        cleanup.exec(`PRAGMA busy_timeout=${call?.hook ? HOOK_LOCK_WAIT_MS : LOCK_WAIT_MS};`);
        cleanup.prepare('DELETE FROM records WHERE kind=? AND key=?').run('operation', lease);
      } catch { /* A dead bootstrap lease can be reconciled without discarding work. */ }
      finally { cleanup?.close(); }
    }
  }
}

if (require.main === module) main();
module.exports = { ownership, ownsRun, verify };
