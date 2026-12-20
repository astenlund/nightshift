'use strict';

// Preloaded with --require into 3.3.x's administrative entry: one rename of a compaction's swap fails as it does when another open handle
// blocks it on Windows, and 3.3.58 refuses with compaction-swap-incomplete. ACCEPTANCE_BLOCKED_RENAME names the rename:
// - `second` (the default): moving the verified .compacting build into place. 3.3.58 leaves the renamed original as its
//   .pre-compaction backup beside the build, with no store under the usual name.
// - `first`: moving the original aside as .pre-compaction. 3.3.58 leaves the original under its usual name beside the build.
// Either is an interrupted swap that a v4 handover must report.

const fs = require('node:fs');

const blocked = process.env.ACCEPTANCE_BLOCKED_RENAME === 'first' ? (from, to) => to.endsWith('.pre-compaction') : from => from.endsWith('.compacting');
const renameSync = fs.renameSync;
fs.renameSync = function (from, to, ...rest) {
  if (typeof from === 'string' && typeof to === 'string' && blocked(from, to)) throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${from}'`), { code: 'EBUSY' });

  return renameSync.call(fs, from, to, ...rest);
};
