'use strict';

// Leaves a hot rollback journal beside a store, as a process that is stopped inside a large write does: a child process begins a
// write, changes every run's revision, adds enough data to make SQLite spill changed pages into the store file before commit, and is
// killed. The journal then holds the committed pages, and no live writer holds the store's lock.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');

const MARKER = 'Write spilled before commit';
// The first bytes of a rollback journal whose header SQLite has synced.
const JOURNAL_MAGIC = 'd9d505f920a163d7';

if (require.main === module) {
  const writer = new DatabaseSync(process.argv[2]);
  writer.exec('PRAGMA synchronous=FULL; PRAGMA cache_size=-256; BEGIN IMMEDIATE; UPDATE runs SET revision=revision+1000; CREATE TABLE hot_filler (body BLOB); INSERT INTO hot_filler VALUES (randomblob(8 * 1024 * 1024));');
  console.log(MARKER);
  setInterval(() => {}, 60000);
}

async function leaveHotJournal(file) {
  const child = spawn(process.execPath, [__filename, file], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const ended = once(child, 'close');
  let timer;
  try {
    const marker = await Promise.race([once(child.stdout, 'data'), ended.then(() => []), new Promise(resolve => { timer = setTimeout(() => resolve([]), 15000); })]);
    assert.match(String(marker[0]), new RegExp(MARKER), 'SETUP: the writer did not reach its uncommitted write');
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await ended;
  }
  assert.equal(fs.readFileSync(file + '-journal').subarray(0, 8).toString('hex'), JOURNAL_MAGIC, 'SETUP: the killed writer did not leave a hot journal');
  const reader = new DatabaseSync(file, { readOnly: true });
  try { assert.throws(() => reader.prepare('PRAGMA user_version').get(), { errcode: 776 }, 'SETUP: a read-only open did not meet the hot journal'); } finally { reader.close(); }
}

module.exports = { leaveHotJournal };
