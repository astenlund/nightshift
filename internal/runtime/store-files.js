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

module.exports = { BACKUP, BUILDING, EARLIER_RUNS, OLD_STORES, RUNS, SIDECARS, STORES, WRITE_LEASE, runsDirectory };
