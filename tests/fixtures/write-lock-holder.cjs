'use strict';

// Holds the write lock of a project's runtime store for a while, as another process does while it writes the run. It prints `held` once
// the lock is taken. Usage: node write-lock-holder.cjs <folder of the run store> <milliseconds>
const { acquireLock } = require('../../internal/unwrap-lock');
const { WRITE_LEASE } = require('../../internal/runtime/store-files');

const [directory, milliseconds] = process.argv.slice(2);
const lock = acquireLock(directory, { name: WRITE_LEASE, label: 'runtime project', codePrefix: 'runtime-ownership' });
process.stdout.write('held\n');
setTimeout(() => lock.close(), Number(milliseconds));
