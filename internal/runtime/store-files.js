'use strict';

// The files of a project's run stores. Store version 4 keeps each store in a file of its own beside the older ones, which a v4 runtime
// only reads: an older store is opened read-only to report the work it left unfinished, and nothing in v4 writes, moves, renames or
// deletes it or the files a compaction left beside it.

// The project-relative folder that holds the run stores, and the folder of the layout before .nightshift.
const RUNS = '.nightshift/runs';
const EARLIER_RUNS = '.claude/runs';
// The v4 stores and the file whose lock serializes a project's v4 writers.
const STORES = Object.freeze({ delivery: 'store-v4.sqlite', review: 'review-store-v4.sqlite' });
const WRITE_LEASE = 'write-ownership-v4.sqlite';
// The stores of versions 1 to 3, by kind, and the suffixes a 3.3.x compaction leaves beside one: the store it was building and the
// original it kept as a backup.
const OLD_STORES = Object.freeze({ delivery: 'state.sqlite', review: 'review-state.sqlite' });
const BUILDING = '.compacting';
const BACKUP = '.pre-compaction';
const SIDECARS = Object.freeze(['-journal', '-wal', '-shm']);
// SQLite's extended result code for a read-only connection that finds a hot rollback journal, which only a writable one may roll back.
const SQLITE_READONLY_ROLLBACK = 776;

// The project's runs folder, created when absent with the ignore file that keeps everything in it out of Git, whichever writer comes
// first: a store, or the hook that records a session's events.
function runsDirectory(root) {
  const fs = require('node:fs');
  const path = require('node:path');
  const existed = fs.existsSync(path.join(root, RUNS));
  const directory = require('./safe-directory').safeDirectory(root, RUNS, true);
  if (!existed) fs.writeFileSync(path.join(directory, '.gitignore'), '*\r\n', { flag: 'wx' });

  return directory;
}

// Opens an existing v4 store file read-only, with `timeout` as its busy wait. A write that a process stopped before it finished can leave
// a hot rollback journal, which a read-only connection refuses. A writable connection then lets SQLite roll the journal back to the
// committed state, and the file is opened read-only again. SQLite treats a journal as hot only when no live writer holds the file's
// lock, so a live writer is waited out, never rolled back. Never open a store of an earlier format this way: v4 only reads those.
function openReadOnly(file, timeout = 0) {
  const { DatabaseSync } = require('node:sqlite');
  const reader = () => new DatabaseSync(file, { readOnly: true, timeout });
  const database = reader();
  try {
    database.prepare('PRAGMA user_version').get();

    return database;
  } catch (error) {
    database.close();
    if (error?.errcode !== SQLITE_READONLY_ROLLBACK) throw error;
  }
  const writable = new DatabaseSync(file, { timeout });
  try { writable.prepare('PRAGMA user_version').get(); } finally { writable.close(); }

  return reader();
}

// Pauses this process between two attempts at a store file that another process holds.
function sleep(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

module.exports = { BACKUP, BUILDING, EARLIER_RUNS, OLD_STORES, RUNS, SIDECARS, STORES, WRITE_LEASE, openReadOnly, runsDirectory, sleep };
