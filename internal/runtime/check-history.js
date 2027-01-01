'use strict';

const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');

function checkCommand(check) {
  return [check.executable, ...(check.args ?? [])];
}

// Windows paths compare without regard to case, so a check's inputs and executable match however they were spelled.
function pathKey(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

// A record written without an executable, which only the CLI's check operation guarantees, pairs only with another record without one.
function commandKey(check) {
  return [typeof check.executable === 'string' ? pathKey(path.normalize(check.executable)) : null, ...(check.args ?? [])];
}

function sameCommand(left, right) {
  return isDeepStrictEqual(commandKey(left), commandKey(right));
}

// A record without an exit code reports its outcome only through passed.
function succeeded(check) {
  return !check.error && (check.exitCode === undefined ? check.passed === true : check.exitCode === 0);
}

// A pending run has no outcome yet, and one that exited cleanly while its inputs changed proves neither a failure nor a pass.
function settled(check) {
  return !check.pending && !(succeeded(check) && check.passed === false);
}

// The failed run of a check name whose command the latest run no longer uses, with that latest run, or null. The command that failed first
// stays the one to answer for until it passes under the name, whatever other commands ran in between. A run without a collected result,
// such as one that exceeded its time limit, counts as failed here. Earlier releases recorded no command for it, so theirs are left out.
function replacedFailure(history, name) {
  const runs = history.filter(check => check.name === name && !(check.pending && check.executable === undefined));
  let failed = null;
  for (const run of runs.filter(check => check.pending || settled(check))) {
    if (failed === null) failed = succeeded(run) ? null : run;
    else if (sameCommand(run, failed)) failed = succeeded(run) ? null : run;
  }

  return failed !== null && !sameCommand(runs.at(-1), failed) ? { failed, latest: runs.at(-1) } : null;
}

module.exports = { checkCommand, commandKey, pathKey, replacedFailure, sameCommand, settled, succeeded };
