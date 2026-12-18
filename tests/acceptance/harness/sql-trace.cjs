'use strict';

// Preloaded with --require into a runtime child, or required by the adapter in the scenario process, where the release service runs:
// appends to a JSON-lines file one line for every statement that the process prepares or runs directly, with the database file it
// targets, and one line for every read of rows, with the file of the database that prepared the statement. A preloaded child writes to
// the file that ACCEPTANCE_SQL_TRACE names; the scenario process sets its file with traceTo. A case counts evidence reads from the read
// lines and tells from the file names which store an operation touched. Each line is written before the statement runs, so a statement
// that waits for another process's lock is already in the trace while it waits. When the statement returns or throws, a second line
// with the method `done` records whether it succeeded and, if it threw, its error code, so a case can tell a read that met a lock and
// then succeeded from one that failed. Every line carries the process id of the process that wrote it and the time it was written. A
// process runs its statements one at a time, so a statement's `done` line is the next line of the same process.

const fs = require('node:fs');
const { DatabaseSync, StatementSync } = require('node:sqlite');

let file = process.env.ACCEPTANCE_SQL_TRACE || null;
const record = entry => {
  if (file) fs.appendFileSync(file, JSON.stringify({ ...entry, pid: process.pid, at: Date.now() }) + '\n');
};
const traceTo = next => { file = next; };
const where = database => {
  try { return database.location(); } catch { return null; }
};
// The database file of each prepared statement, so a read of rows names the store it reads.
const origins = new WeakMap();

function traced(entry, run) {
  record(entry);
  try {
    const result = run();
    record({ method: 'done', of: entry.method, sql: entry.sql, file: entry.file, ok: true });

    return result;
  } catch (error) {
    record({ method: 'done', of: entry.method, sql: entry.sql, file: entry.file, ok: false, code: error?.code ?? null, errcode: error?.errcode ?? null });
    throw error;
  }
}

for (const method of ['prepare', 'exec']) {
  const original = DatabaseSync.prototype[method];
  DatabaseSync.prototype[method] = function (sql, ...args) {
    const target = where(this);
    const result = traced({ method, sql, file: target }, () => original.call(this, sql, ...args));
    if (method === 'prepare' && result) origins.set(result, target);

    return result;
  };
}
for (const method of ['get', 'all', 'iterate']) {
  const original = StatementSync.prototype[method];
  StatementSync.prototype[method] = function (...args) {
    // The bound text values, such as the identity of an evidence body, say which rows the read asked for.
    const entry = { method, sql: this.sourceSQL, file: origins.get(this) ?? null, args: args.filter(value => typeof value === 'string' && value.length <= 128) };

    return traced(entry, () => original.apply(this, args));
  };
}

module.exports = { traceTo };
