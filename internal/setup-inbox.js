'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { requireCondition } = require('./runtime/errors');
const { projectFile } = require('./runtime/evidence');
const { safeDirectory } = require('./runtime/safe-directory');

// The project inbox and the Git choice recorded in its own .gitignore, as the project-inboxes spec commits them.
const INBOX = '.nightshift/inbox';
const OWN_IGNORE = INBOX + '/.gitignore';
// Git judges a pathname whether or not the file exists, so this name stands for any report filed later.
const PROBE_REPORT = INBOX + '/0000-00-00-nightshift-inbox-probe.md';
// Self-ignoring files are never committed, so this one keeps the form setup and the runtime already write.
const IGNORE_TEXT = '*\r\n';
const TRACK_TEXT = '# Nightshift inbox: Git tracks the reports filed here.\n';
const INBOX_CHOICES = ['track', 'ignore', 'defer'];
const LITERAL_PATHSPEC_COMMANDS = ['ls-files', 'add'];

class InboxGitError extends Error {}

function runGit(root, args, input) {
  const argumentsForGit = LITERAL_PATHSPEC_COMMANDS.includes(args[0]) ? ['--literal-pathspecs', ...args] : args;
  const result = spawnSync('git', argumentsForGit, { cwd: root, windowsHide: true, timeout: 30000, maxBuffer: 16 * 1024 * 1024, input });
  if (result.error) throw new InboxGitError(`git ${args[0]} could not run: ${result.error.message}`);

  return result;
}

function gitText(root, args, allowed = [0], input) {
  const result = runGit(root, args, input);
  if (!allowed.includes(result.status)) throw new InboxGitError(`git ${args[0]} failed (exit ${result.status}): ${result.stderr.toString('utf8').trim()}`);

  return { status: result.status, stdout: result.stdout.toString('utf8') };
}

// The project root's path inside its repository, such as `sub/` or the empty string at the top level, or null outside any repository.
// A folder outside any repository gets no inbox question; any other failure is uncertainty, never evidence of absence.
function repositoryPrefix(root) {
  const result = runGit(root, ['rev-parse', '--is-inside-work-tree', '--show-prefix']);
  const [inside, prefix = ''] = result.stdout.toString('utf8').split(/\r?\n/);
  if (result.status === 0 && inside === 'true') return prefix;
  if (result.status === 128 && /not a git repository/i.test(result.stderr.toString('utf8'))) return null;
  throw new InboxGitError(`git rev-parse failed (exit ${result.status}): ${result.stderr.toString('utf8').trim()}`);
}

function validateInboxChoice(answer) {
  requireCondition(answer === undefined || INBOX_CHOICES.includes(answer), 'invalid-policy', 'inboxChoice must be track, ignore or defer');
}

// The shapes setup recognizes in the inbox's own .gitignore; an empty file counts as no file, so an interrupted write never reads as custom.
function ownFileShape(bytes) {
  if (bytes === null || bytes.length === 0) return bytes === null ? 'absent' : 'empty';
  const lines = bytes.toString('utf8').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  if (lines.length === 1 && lines[0] === '*') return 'ignore';
  const content = lines.filter(line => line.trim() !== '');
  if (content.length > 0 && content.every(line => line.startsWith('#'))) return 'track';

  return 'other';
}

function readOwnFile(root) {
  const target = projectFile(root, OWN_IGNORE);
  const metadata = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!metadata) return null;
  requireCondition(metadata.isFile(), 'unsafe-path', `The inbox's own .gitignore is not a regular file: ${OWN_IGNORE}`);

  return fs.readFileSync(target);
}

// With -v, check-ignore also reports a path that a negation rule matched, which leaves the path visible, so only a non-negated match ignores.
// Git names the rule's file relative to the repository's top level, so a file inside the project is reported relative to the project.
// A warning, such as for an excludes source Git could not read, means Git judged without part of its rules, so neither answer is trusted.
function ignoreSource(root, prefix) {
  const result = runGit(root, ['check-ignore', '--no-index', '-v', '-z', '--stdin'], Buffer.from(PROBE_REPORT + '\0'));
  const stderr = result.stderr.toString('utf8').trim();
  if (![0, 1].includes(result.status) || stderr !== '') throw new InboxGitError(`git check-ignore failed (exit ${result.status}): ${stderr}`);
  if (result.status === 1) return null;
  const [file, line, pattern] = result.stdout.toString('utf8').split('\0');
  if (pattern.startsWith('!')) return null;
  const inProject = prefix !== '' && file.startsWith(prefix);

  return { file: inProject ? file.slice(prefix.length) : file, line: Number(line), pattern, ...(prefix !== '' && !inProject ? { relativeTo: 'repository' } : {}) };
}

function trackedFiles(root) {
  return gitText(root, ['ls-files', '-z', '--', INBOX]).stdout.split('\0').filter(Boolean);
}

function classify(root, prefix) {
  const shape = ownFileShape(readOwnFile(root));
  const tracked = trackedFiles(root);
  const ownStaged = tracked.includes(OWN_IGNORE);
  const ignored = ignoreSource(root, prefix);
  if (ignored) {
    const ownRule = ignored.file === OWN_IGNORE && shape === 'ignore';
    const parts = [];
    if (tracked.length > 0) parts.push({ kind: 'tracked-files', files: tracked });
    if (shape === 'track' && !ownStaged) parts.push({ kind: 'tracked-shape', file: OWN_IGNORE, staged: false });

    return { choice: 'ignored', source: ownRule ? { kind: 'own-file', file: OWN_IGNORE } : { kind: 'rule', ...ignored }, parts };
  }
  if (shape === 'track' || tracked.length > 0) {
    const source = shape === 'track' ? { kind: 'own-file', file: OWN_IGNORE, staged: ownStaged } : { kind: 'tracked-files', files: tracked };

    return { choice: 'tracked', source, parts: [], finishTrack: shape === 'track' && !ownStaged };
  }
  if (shape === 'other' || shape === 'ignore') return { choice: 'custom', source: { kind: 'own-file', file: OWN_IGNORE }, parts: [] };

  return { choice: 'undecided', source: null, parts: [], emptyOwnFile: shape === 'empty' };
}

// Inspect reports the inbox's choice without writing anything.
function inspectInbox(root) {
  const exists = fs.existsSync(path.join(root, ...INBOX.split('/')));
  try {
    const prefix = repositoryPrefix(root);
    if (prefix === null) return { path: INBOX, exists, git: false, choice: null, question: false };
    const state = classify(root, prefix);

    return { path: INBOX, exists, git: true, ...state, question: state.choice === 'undecided' };
  } catch (error) {
    if (!(error instanceof InboxGitError)) throw error;

    return { path: INBOX, exists, git: null, choice: 'unknown', error: error.message, question: false };
  }
}

// The bytes Git's own checkout would give the tracked .gitignore under the project's attributes and configuration. hash-object resolves
// --path from the working directory, but cat-file resolves it from the repository's top level, so only cat-file gets the prefix.
function checkoutBytes(root) {
  const prefix = repositoryPrefix(root);
  const blob = gitText(root, ['hash-object', '-w', '--stdin', '--path=' + OWN_IGNORE], [0], Buffer.from(TRACK_TEXT)).stdout.trim();
  const result = runGit(root, ['cat-file', '--filters', '--path=' + prefix + OWN_IGNORE, blob]);
  if (result.status !== 0) throw new InboxGitError(`git cat-file failed (exit ${result.status}): ${result.stderr.toString('utf8').trim()}`);

  return result.stdout;
}

// Track applies only while Git keeps reports visible, but a rule such as one re-including only `*.md` can still ignore the marker itself.
function stageOwnFile(root) {
  gitText(root, ['add', '--force', '--', OWN_IGNORE]);
}

// The answer replaces only an absent or empty own .gitignore, the two shapes an undecided inbox can hold.
function writeOwnFile(root, bytes) {
  fs.writeFileSync(projectFile(root, OWN_IGNORE), bytes);
}

function applyAnswer(root, answer) {
  if (answer === 'ignore') {
    writeOwnFile(root, Buffer.from(IGNORE_TEXT));

    return;
  }
  const bytes = checkoutBytes(root);
  writeOwnFile(root, bytes);
  try { stageOwnFile(root); }
  catch (error) {
    fs.rmSync(projectFile(root, OWN_IGNORE));
    throw error;
  }
}

// Setup creates the inbox when absent and applies the user's answer only while the choice is undecided.
function applyInbox(root, answer) {
  validateInboxChoice(answer);
  const created = !fs.existsSync(path.join(root, ...INBOX.split('/')));
  safeDirectory(root, INBOX, true);
  const before = inspectInbox(root);
  const result = { created, answer: answer ?? null, applied: null };
  if (before.choice === 'unknown' || before.git !== true) return { ...before, ...result };
  try {
    if (before.finishTrack) {
      stageOwnFile(root);
      result.applied = 'finished-track';
    } else if (before.choice === 'undecided' && (answer === 'ignore' || answer === 'track')) {
      applyAnswer(root, answer);
      result.applied = answer;
    }
  } catch (error) {
    if (!(error instanceof InboxGitError)) throw error;

    return { ...before, ...result, choice: 'unknown', error: error.message, question: false };
  }

  return { ...inspectInbox(root), ...result };
}

module.exports = { INBOX, INBOX_CHOICES, OWN_IGNORE, applyInbox, inspectInbox, ownFileShape, validateInboxChoice };
