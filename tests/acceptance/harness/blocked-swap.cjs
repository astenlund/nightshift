'use strict';

// Preloaded with --require into 3.3.x's administrative entry: the rename that would move a compaction's verified build into place fails
// as it does when another open handle blocks it on Windows. 3.3.58 then refuses with compaction-swap-incomplete and leaves the
// renamed original as its .pre-compaction backup beside the verified .compacting build, which is the interrupted swap that a v4
// handover must report.

const fs = require('node:fs');

const renameSync = fs.renameSync;
fs.renameSync = function (from, to, ...rest) {
  if (typeof from === 'string' && from.endsWith('.compacting')) throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${from}'`), { code: 'EBUSY' });

  return renameSync.call(fs, from, to, ...rest);
};
