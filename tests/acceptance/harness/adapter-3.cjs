'use strict';

// The adapter for a 3.3.x build. The scenarios talk to the operations it exposes. Together with the files it launches or installs
// into a build's copy, it holds everything the suite knows about how a 3.3.x build is constructed and what it needs injected:
// - runtime-child.cjs, which loads the bundle's entry admission, action list and process inspection and calls its cli's execute
//   with injected native observations and the fake reviewer;
// - fixture-launcher.cjs and refusing-launcher.cjs, which replace the copy's launcher and use its release service;
// - sql-trace.cjs, which reads node:sqlite statements, and the evidence helpers below, which know the 3.3.x artifacts table;
// - large-snapshot.cjs, which knows the 3.3.x evidence module whose snapshot function a check calls;
// - vanishing-journal.cjs, which journalFault aims at the 3.3.x registry's rollback journal.
// The cut adds an adapter of its own for the v4 build, with its own versions of those files where the construction differs, and
// keeps the operations' shape.

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { traceTo } = require('./sql-trace.cjs');

// How long one child the release service launches may run. A 3.3.x runtime compares every recorded path of a snapshot with the disk at
// each read, so after a case records a snapshot over 64 MiB, one operation can take minutes.
const TIMEOUT_MS = 120000;
const LARGE_TIMEOUT_MS = 900000;

const traceLines = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []);

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);

  return result.stdout.trim();
}

// A committed project with the four backlog indexes, whose scratch and run folders Git ignores, so a run can complete. A project that
// an earlier scenario process made in the same folder is reused as it stands.
function makeProject(root) {
  fs.mkdirSync(root, { recursive: true });
  const project = fs.realpathSync.native(root);
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    fs.writeFileSync(path.join(project, file), content);
  };
  if (fs.existsSync(path.join(project, '.git'))) return { project, baseSha: git(project, ['rev-list', '--max-parents=0', 'HEAD']), write };
  git(project, ['init', '--quiet']);
  write('.gitignore', '/.tmp/\n/.nightshift/runs/\n');
  for (const name of ['FEATURES', 'BUGS', 'QUICK_WINS', 'PATTERNS']) write(`.nightshift/${name}.md`, `# ${name}\n`);
  write('src.js', 'module.exports = 1;\n');
  write('README.md', '# Project\n');
  git(project, ['add', '.']);
  git(project, ['-c', 'user.name=Nightshift acceptance', '-c', 'user.email=a.stenlund@gmail.com', 'commit', '--quiet', '-m', 'test(acceptance): establish the project']);

  return { project, baseSha: git(project, ['rev-parse', 'HEAD']), write };
}

function create(build, work, options = {}) {
  const manifest = require(path.join(build, 'internal/releases/manifest'));
  const { ReleaseService } = require(path.join(build, 'internal/releases/service'));
  const version = JSON.parse(fs.readFileSync(path.join(build, '.claude-plugin/plugin.json'), 'utf8')).version;
  const host = options.host ?? 'codex';
  // Scenarios that hand one project from a 3.3.x process to a candidate process name a shared folder for the profile, store and project.
  const shared = options.shared ? path.resolve(work, '..', '..', options.shared) : work;
  // A scenario can name a profile of its own, as a second host that still runs 3.3.x has, beside the shared store and project.
  const profile = path.join(shared, `profile-${options.profile ?? host}`);
  // A build's release store; a v4 build keeps its own beside the one 3.3.x uses, as an installed v4 does (commitment 17).
  const store = path.join(shared, options.storeFolder ?? 'store');
  fs.mkdirSync(profile, { recursive: true });
  const { project, baseSha, write } = makeProject(path.join(shared, 'project'));

  // A copy of the build's shipped payload under its own manifest, as an installed plugin cache holds it. A copy made for an update
  // can carry a changed launcher, as a release whose bootstrap changed does.
  const packageCopy = (copyVersion, { changedLauncher = false, withoutClose = false } = {}) => {
    const target = path.join(work, `source-${copyVersion}`);
    if (fs.existsSync(target)) return target;
    for (const file of manifest.payloadFiles(build)) {
      fs.mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
      fs.copyFileSync(path.join(build, file), path.join(target, file));
    }
    for (const file of ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json']) {
      const value = JSON.parse(fs.readFileSync(path.join(target, file), 'utf8'));
      value.version = copyVersion;
      fs.writeFileSync(path.join(target, file), JSON.stringify(value, null, 2) + '\n');
    }
    if (changedLauncher) fs.appendFileSync(path.join(target, 'internal/releases/bootstrap.js'), `// Launcher of the fixture release ${copyVersion}\n`);
    // A release that cannot close a run: in 3.3.x, close enters through the administrative migration entry.
    if (withoutClose) fs.rmSync(path.join(target, 'internal/runtime/migration-cli.js'));
    if (options.refusingLauncher) fs.copyFileSync(path.join(__dirname, 'refusing-launcher.cjs'), path.join(target, 'internal/releases/launcher.js'));
    if (options.fixtureLauncher) fs.copyFileSync(path.join(__dirname, 'fixture-launcher.cjs'), path.join(target, 'internal/releases/launcher.js'));
    const files = manifest.payloadFiles(target);
    fs.writeFileSync(path.join(target, manifest.MANIFEST_PATH), manifest.encodeManifest(manifest.makeManifest(files, file => fs.readFileSync(path.join(target, file)))));

    return target;
  };

  // What the native host would report: the installed copy, its enablement and the hook settings. The live host is this process.
  const native = { source: packageCopy(version), version, enabled: true, configured: true, disabled: false, trusted: true };
  const runtimeChild = path.join(__dirname, 'runtime-child.cjs');
  const { information } = require(path.join(build, 'internal/releases/processes'));
  let observed = null;
  const self = () => (observed ??= information(process.pid, null, work));
  const trace = { file: null };
  const migrationPreload = { file: null };
  // `recorded` stays set once a case has asked for a large snapshot, since every later read that compares it with the disk is slow.
  const large = { marker: null, bytes: 0, recorded: false };
  // The release whose retained copy the release service launched for the latest operation, read from the copy that holds the entry.
  const served = { release: null };
  const bundleVersion = entry => {
    for (let folder = path.dirname(entry); path.dirname(folder) !== folder; folder = path.dirname(folder)) {
      const manifestFile = path.join(folder, '.claude-plugin/plugin.json');
      if (fs.existsSync(manifestFile)) return JSON.parse(fs.readFileSync(manifestFile, 'utf8')).version;
    }

    return null;
  };
  // On Claude Code, setup writes the hook commands into the profile's settings.json through the build's own host configuration, and
  // inspection reads them back from there; only the host's effective-settings answer is supplied, since it needs a native session. On
  // Codex the settings live behind the native app-server, which a test cannot start, so registration and inspection are simulated.
  const hostConfig = require(path.join(build, 'internal/releases/host-config'));
  const readSettings = async () => ({ effective: native.disabled ? { disableAllHooks: true } : {}, sources: [] });
  const hooks = host === 'claude'
    ? {
      inspectHooks: (registration, cwd, inspection = {}) => hostConfig.inspectHooks(registration, cwd, { ...inspection, readSettings }),
      applyHooks: (registration, cwd, remove, beforeWrite, application = {}) => hostConfig.applyHooks(registration, cwd, remove, beforeWrite, { ...application, readSettings }),
    }
    : {
      inspectHooks: async () => ({ configured: native.configured, disabled: native.disabled, usable: native.trusted && native.configured && !native.disabled, entries: [] }),
      applyHooks: async () => {},
    };
  const service = new ReleaseService(store, {
    discover: async () => {
      if (!native.enabled) throw Object.assign(new Error('The fixture plugin is disabled'), { code: 'installation-unavailable' });

      return { root: native.source, version: native.version };
    },
    ...hooks,
    // The live host is this process, observed as it really is, so the administrative entry's own process inspection agrees.
    nativeOwner: () => self(),
    ownerAlive: owner => owner?.pid === process.pid && owner.created === self().created,
    runContained: async (executable, args, launch) => {
      served.release = bundleVersion(args[0]);
      launch.onPrepared?.({ runnerPid: process.pid });
      launch.onStarted?.({ pid: process.pid, runnerPid: process.pid, contained: true });
      const runtime = path.basename(args[0]) === 'cli.js' && path.basename(path.dirname(args[0])) === 'runtime';
      // A traced operation logs the SQL statements of every child the service launches, the runtime, Ready and the administrative entry
      // alike, so a case can see what one operation read, a close included.
      const traced = trace.file ? ['--require', path.join(__dirname, 'sql-trace.cjs')] : [];
      // While a case records a large snapshot, the runtime records it through harness/large-snapshot.cjs.
      const enlarged = runtime && large.marker ? ['--require', path.join(__dirname, 'large-snapshot.cjs')] : [];
      const env = {
        ...launch.env,
        ...(trace.file ? { ACCEPTANCE_SQL_TRACE: trace.file } : {}),
        ...(enlarged.length ? { ACCEPTANCE_LARGE_SNAPSHOT: large.marker, ACCEPTANCE_LARGE_BYTES: String(large.bytes) } : {}),
      };
      // A controlled fault in the administrative entry, such as a rename that another handle blocks.
      const faulted = path.basename(args[0]) === 'migration-cli.js' && migrationPreload.file ? ['--require', migrationPreload.file] : [];
      const result = spawnSync(executable, runtime ? [...traced, ...enlarged, runtimeChild, ...args] : [...traced, ...faulted, ...args], { cwd: launch.cwd, env, windowsHide: true, encoding: 'utf8', timeout: large.recorded ? LARGE_TIMEOUT_MS : TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
      const exit = { code: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr, descendantsReclaimed: !result.error, error: result.error?.message };
      launch.onFinished?.(exit);
      if (result.error) throw result.error;

      return exit;
    },
  });

  let registration = null;
  const parse = text => {
    try { return JSON.parse(text); } catch { return null; }
  };
  // A refusal's JSON line is not always the last one: Node 22 prints its SQLite warning after it.
  const refusalLine = stderr => stderr.split('\n').map(parse).findLast(value => typeof (value?.error ?? value?.message) === 'string') ?? null;
  const envelope = (session, entry, extra) => ({ session, project, entry, ...extra });
  // A refusal of the release service itself, raised before any child ran, is returned like a runtime refusal.
  const settle = async promise => {
    try {
      const exit = await promise;
      if (exit.code === 0) return { ok: true, value: parse(exit.stdout) ?? exit.stdout };
      const error = refusalLine(exit.stderr) ?? { error: 'operation-failed', message: exit.stderr };

      return { ok: false, code: error.error ?? 'operation-failed', message: error.message, conditions: error.conditions ?? null };
    } catch (error) {
      return { ok: false, code: error.code ?? 'operation-failed', message: error.message, conditions: null, launcher: true };
    }
  };

  const api = {
    version,
    host,
    project,
    baseSha,
    write,
    native,
    service,
    git: args => git(project, args),
    commit: message => {
      git(project, ['add', '-A']);
      git(project, ['-c', 'user.name=Nightshift acceptance', '-c', 'user.email=a.stenlund@gmail.com', 'commit', '--quiet', '-m', message]);
    },
    async setup() {
      const result = await service.setup({ host, profile });
      registration = result.registration;

      return result;
    },
    get registration() { return registration; },
    // 3.3.x asks every delivery for its continuation outcome: the native goal on Codex and the Stop hook on Claude Code. A scenario that
    // needs a delivery, without testing continuation, hands over with this.
    continuationMechanism: () => ({ verified: true, kind: host === 'claude' ? 'stop-hook' : 'goal', evidence: 'Simulated native continuation' }),
    // The project-relative file whose SQLite lock serializes a project's writers: the write lease of 3.3.x.
    paths: { profile, store, project, shared, writeLease: '.nightshift/runs/write-ownership.sqlite' },
    // A later version of the build's own major release, so that an update stays within the release series under test: 3.4.0 and then
    // 3.5.0 for a 3.3.x build.
    laterVersion(step = 1) {
      const [major, minor] = version.split('.').map(Number);

      return `${major}.${minor + step}.0`;
    },
    // The release a saved run executes with: in 3.3.x, the version that leads the identity of its current execution resources.
    releaseOf(state) {
      const identity = (state?.executionResources ?? state?.resources)?.identity;

      return typeof identity === 'string' ? identity.split('-')[0] : null;
    },
    // The release that served the latest operation the release service launched, and a way to clear it before an operation, so that
    // an operation the service refuses before any launch shows null.
    servedRelease: () => served.release,
    clearServed() { served.release = null; },
    // Runs the next administrative entry with a preload, such as a controlled fault; null removes it.
    preloadMigration(file) { migrationPreload.file = file; },
    // Installs a copy of the same build under another version, as a plugin update would.
    update(nextVersion, copyOptions) {
      native.source = packageCopy(nextVersion, copyOptions);
      native.version = nextVersion;
    },
    hook: (session, event, extra = {}) => service.hook(registration, { cwd: project, session_id: session, hook_event_name: event, ...(event === 'SessionStart' ? { source: 'startup' } : {}), ...extra }),
    runtime: (session, request) => settle(service.run(registration, envelope(session, 'runtime', { request }))),
    migration: (session, request) => settle(service.run(registration, envelope(session, 'migration', { request }))),
    ready: session => settle(service.run(registration, envelope(session, 'ready', {}))),
    releaseStatus: () => service.status(),
    // Runs the real retained launcher that setup published, with the arguments and standard input a host or a controller gives it.
    // A preload runs inside the launcher process before the bootstrap, as a controlled fault does. A copy installed with the fixture
    // launcher reads the installed copy and the live host from the environment set here.
    launcher(args, input, { preload = null, env = {} } = {}) {
      const bootstrap = locatorBootstrap();
      const observed = { ...process.env, ACCEPTANCE_HOST_PID: String(process.pid), ACCEPTANCE_PLUGIN_ROOT: native.source, ACCEPTANCE_PLUGIN_VERSION: native.version, ...env };
      const result = spawnSync(process.execPath, [...(preload ? ['--require', preload] : []), bootstrap, ...args], { cwd: project, input: input ?? '', env: observed, windowsHide: true, encoding: 'utf8', timeout: 120000 });

      return { code: result.status, stdout: result.stdout, stderr: result.stderr, error: refusalLine(result.stderr) ?? parse(result.stdout.trim()) };
    },
    // The fault that makes a registry file vanish while the launcher inspects it: the preload to run in the launcher and the environment
    // that names the file it faults, which in 3.3.x is the registry's rollback journal. An adapter whose launcher inspects no such file
    // returns null, so a case can tell a fault that does not apply from one that missed.
    journalFault: marker => ({ preload: path.join(__dirname, 'vanishing-journal.cjs'), env: { ACCEPTANCE_FAULT_MARKER: marker, ACCEPTANCE_FAULT_FILE: 'registry.sqlite-journal' } }),
    // The hook commands that the host settings hold, sorted, as setup registered them. On Claude Code they are read from the profile's
    // settings.json, which setup writes; Codex keeps them behind its native app-server, so there the command cannot be observed.
    hookCommands() {
      if (host !== 'claude') throw new Error('Hook commands can be observed only on Claude Code, whose settings live in the profile');
      const file = path.join(profile, 'settings.json');
      if (!fs.existsSync(file)) return [];
      const commands = [];
      const walk = value => {
        if (Array.isArray(value)) value.forEach(walk);
        else if (value && typeof value === 'object') {
          // A Claude Code hook names its program and its arguments apart; the command text is both.
          if (typeof value.command === 'string') commands.push([value.command, ...(Array.isArray(value.args) ? value.args : [])].join(' '));
          Object.values(value).forEach(walk);
        }
      };
      walk(JSON.parse(fs.readFileSync(file, 'utf8')).hooks ?? {});

      return commands.sort();
    },
    // Traces the statements of the runtime children and of this process, where the release service reads a project's runs.
    traceSql(file) {
      trace.file = file;
      traceTo(file);
    },
    // What a trace captured: every statement, so that a case can tell a trace that never ran from one with no evidence reads, and the
    // evidence reads, which in a 3.3.x store are reads of the artifacts table.
    // Evidence reads name the body they want by its identity, which the trace keeps as a bound value; a read without one, such as a scan
    // of every run-bound body, reads all evidence and is listed under `evidenceScans`.
    readTrace: file => {
      // The lines that record a statement's result, and a lock holder's release, are not statements.
      const entries = traceLines(file).filter(entry => !['done', 'released'].includes(entry.method));
      const reads = entries.filter(entry => ['get', 'all', 'iterate'].includes(entry.method) && /\bFROM\s+artifacts\b/i.test(entry.sql));
      const identity = /^[0-9a-f]{64}$/;
      const named = reads.filter(entry => (entry.args ?? []).some(value => identity.test(value)));

      return {
        statements: entries.length,
        evidenceReads: reads.length,
        evidenceIds: [...new Set(named.flatMap(entry => entry.args.filter(value => identity.test(value))))].sort(),
        evidenceScans: reads.length - named.length,
      };
    },
    // What a trace that a lock holder in `trace` mode shared shows about a project file. `met` says that a statement on it met the
    // lock: one failed while the lock was held (`failedWhileHeld`, with the error codes), or one started while the lock was held and
    // returned only after the release (`waitedThrough`, with its SQL). A statement that needs no lock returns at once and counts as
    // neither. `readAfter` says whether a read of a table's rows from it, not a pragma or the schema, succeeded after the release. A
    // trace in which the holder never released has none of these.
    lockedReads(file, relative) {
      const held = path.resolve(project, relative).toLowerCase();
      const lines = traceLines(file);
      const on = entry => typeof entry.file === 'string' && path.resolve(entry.file).toLowerCase() === held;
      const rows = entry => ['get', 'all', 'iterate'].includes(entry.of) && /\bFROM\s+(?!sqlite_master\b|sqlite_schema\b)\w+/i.test(entry.sql ?? '') && !/^\s*PRAGMA\b/i.test(entry.sql ?? '');
      const released = lines.findIndex(entry => entry.method === 'released' && on(entry));
      if (released < 0) return { met: false, failedWhileHeld: [], waitedThrough: [], readAfter: false };
      const failedWhileHeld = lines.slice(0, released).filter(entry => on(entry) && entry.method === 'done' && !entry.ok).map(entry => entry.errcode ?? entry.code);
      // A process runs one statement at a time, so a statement's result is the next line of the same process.
      const waitedThrough = lines.slice(0, released).flatMap((entry, index) => {
        if (!on(entry) || entry.method === 'done') return [];
        const result = lines.findIndex((later, position) => position > index && later.pid === entry.pid);

        return result > released ? [entry.sql] : [];
      });

      return {
        met: failedWhileHeld.length > 0 || waitedThrough.length > 0,
        failedWhileHeld,
        waitedThrough,
        readAfter: lines.slice(released + 1).some(entry => on(entry) && entry.method === 'done' && entry.ok && rows(entry)),
      };
    },
    // Holds a write lock on a project file in another process until the returned promise's process ends. With `trace`, the holder keeps
    // the lock until a traced statement on the file has met it, by failing or by waiting, and `exited` resolves to 0 when one did and
    // to 2 when none did in time. With `release`, it keeps the lock until that file exists, and `exited` resolves to 0, or to 2 when the
    // time ran out first.
    holdLock(relative, milliseconds, mode = 'immediate', { trace: traceFile = null, release = null } = {}) {
      const extra = traceFile ? ['trace', traceFile] : release ? ['release', release] : [];
      const child = spawn(process.execPath, [path.join(__dirname, 'hold-lock.cjs'), path.join(project, relative), String(milliseconds), mode, ...extra], { windowsHide: true });
      const held = new Promise((resolve, reject) => {
        child.stdout.once('data', () => resolve());
        child.once('exit', code => reject(new Error(`the lock holder ended with ${code} before taking the lock`)));
      });
      const exited = new Promise(resolve => child.once('exit', resolve));

      return { held, exited };
    },
    // Evidence bodies of the 3.3.x delivery store.
    evidence: {
      rows: () => withStore(db => db.prepare('SELECT id, length(CAST(body AS BLOB)) AS size, substr(body, 1, 400) AS head FROM artifacts ORDER BY rowid').all().map(row => ({ ...row }))),
      // Whether a stored body parses as JSON and its identity is the SHA-256 of its bytes, as the runtime's writer stores every body.
      intact(id) {
        const body = withStore(db => db.prepare('SELECT body FROM artifacts WHERE id=?').get(id)?.body);
        if (typeof body !== 'string' || createHash('sha256').update(body).digest('hex') !== id) return false;
        try { JSON.parse(body); } catch { return false; }

        return true;
      },
      // Deletes a body, which stands for loss that no operation of the project causes.
      lose: id => withStore(db => db.prepare('DELETE FROM artifacts WHERE id=?').run(id)),
      // Until the returned stop runs, every snapshot that the runtime records of exactly the given paths also records enough further
      // declared paths, which name no file, to make its body larger than the given size, as the snapshot of a very large project is.
      // The runtime writes the body and every state that cites it, so the body is valid JSON whose identity is the digest of its bytes.
      // From then on, the children of this adapter may run for LARGE_TIMEOUT_MS.
      large(paths, bytes) {
        large.marker = path.join(work, 'large-snapshot.json');
        large.bytes = bytes;
        large.recorded = true;
        fs.writeFileSync(large.marker, JSON.stringify(paths) + '\n');

        return {
          stop() {
            fs.rmSync(large.marker, { force: true });
            large.marker = null;
          },
        };
      },
      // Which bodies are check snapshots of a project file, oldest first. A large snapshot lists its further paths first, so the file's
      // entry is searched in the whole body.
      snapshotsOf: file => withStore(db => db.prepare('SELECT id FROM artifacts WHERE substr(body, 1, length(?)) = ? AND instr(body, ?) > 0 ORDER BY rowid').all('{"digest"', '{"digest"', `"path":"${file}"`).map(row => row.id)),
    },
  };

  // The host locator that setup publishes names the launcher that registered hooks run.
  function locatorBootstrap() {
    return JSON.parse(fs.readFileSync(path.join(profile, 'nightshift-resources.json'), 'utf8')).bootstrap;
  }

  function withStore(action) {
    const db = new DatabaseSync(path.join(project, '.nightshift/runs/state.sqlite'));
    try { return action(db); } finally { db.close(); }
  }

  return api;
}

module.exports = { create };
