'use strict';

// Holds a SQLite write lock on a file, as another writer's transaction would, and says on stdout when it has the lock.
// Usage: node hold-lock.cjs <file> <milliseconds> <immediate|exclusive> [trace <file> | release <file>]
// Without a mode it holds the lock for the given time and exits 0. With `trace` and the JSON-lines file of harness/sql-trace.cjs, it
// holds the lock until the trace shows that a statement on the held file met the lock, by failing or by waiting without returning,
// then a little longer, and exits 0; when it lets the lock go, it appends a line with the method `released` to the trace. With `release`, it holds the lock until the
// named file exists and exits 0. In both modes it gives up after the given time and exits 2, which tells a case that what it waited
// for did not happen while the lock was held.

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const [file, milliseconds, mode = 'immediate', waitFor = null, target = null] = process.argv.slice(2);
const MET_HOLD_MS = 500;
const WAIT_MS = 300;
const db = new DatabaseSync(file);
db.exec(`BEGIN ${mode === 'exclusive' ? 'EXCLUSIVE' : 'IMMEDIATE'}`);
process.stdout.write('held\n');

const held = path.resolve(file).toLowerCase();

// In `trace` mode, the release is written into the trace as a line of its own, so a case can tell which statements on the file ran
// while it was locked and which ran after.
const release = code => {
  db.exec('ROLLBACK');
  db.close();
  if (waitFor === 'trace') fs.appendFileSync(target, JSON.stringify({ method: 'released', file: path.resolve(file), pid: process.pid, at: Date.now() }) + '\n');
  process.exitCode = code;
};
// A line that the traced process is still writing does not parse yet; it is read again at the next poll.
const parsed = line => {
  try { return JSON.parse(line); } catch { return null; }
};
const onHeld = entry => typeof entry?.file === 'string' && path.resolve(entry.file).toLowerCase() === held;
// Whether a traced statement on the held file has met the lock: one failed on it, or one has run for WAIT_MS without returning. A
// statement that needs no lock, such as a pragma that only sets the connection's busy timeout, returns at once and does not count.
const traced = () => {
  if (!fs.existsSync(target)) return false;
  const entries = fs.readFileSync(target, 'utf8').split('\n').map(parsed).filter(Boolean);
  if (entries.some(entry => entry.method === 'done' && entry.ok === false && onHeld(entry))) return true;
  const last = new Map();
  for (const entry of entries) last.set(entry.pid, entry);

  return [...last.values()].some(entry => entry.method !== 'done' && onHeld(entry) && Date.now() - entry.at >= WAIT_MS);
};

if (!waitFor) setTimeout(() => release(0), Number(milliseconds));
else {
  const deadline = Date.now() + Number(milliseconds);
  const poll = setInterval(() => {
    if (waitFor === 'trace' ? traced() : fs.existsSync(target)) {
      clearInterval(poll);
      setTimeout(() => release(0), waitFor === 'trace' ? MET_HOLD_MS : 0);
    } else if (Date.now() > deadline) {
      clearInterval(poll);
      release(2);
    }
  }, 50);
}
