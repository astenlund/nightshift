'use strict';

// Preloaded with --require into the retained bootstrap. ACCEPTANCE_FAULT_FILE names the end of the path that the fault acts on, which
// the build's adapter supplies; for 3.3.x it is the registry's rollback journal, registry.sqlite-journal. That journal exists at the launcher's first inspection of
// it and is gone at every later one, as when another process's commit removes the journal while the launcher looks at it. The first
// inspection, through fs.existsSync, fs.lstatSync or fs.statSync, finds an ordinary file; later inspections meet the real absence. So
// a launcher that checks existence and then inspects the file meets the vanished file, while one that inspects the file once finds it
// present and is not refused either. The preload records in ACCEPTANCE_FAULT_MARKER that the launcher inspected the journal, so a case
// can tell that the launcher reached the check it means to test.

const fs = require('node:fs');

const marker = process.env.ACCEPTANCE_FAULT_MARKER;
const target = process.env.ACCEPTANCE_FAULT_FILE;
if (!target || !target.endsWith('-journal')) throw new Error('ACCEPTANCE_FAULT_FILE must name a journal file that ends in -journal');
const isJournal = file => typeof file === 'string' && file.endsWith(target);
const original = { existsSync: fs.existsSync, lstatSync: fs.lstatSync, statSync: fs.statSync };
let inspected = false;

// The first inspection sees the journal; it answers as an ordinary, singly linked file would, using the registry beside it.
function firstInspection(file) {
  inspected = true;
  original.existsSync.call(fs, marker) || fs.writeFileSync(marker, `${file}\n`);

  return original.lstatSync.call(fs, file.slice(0, -'-journal'.length));
}

fs.existsSync = function (file, ...rest) {
  if (isJournal(file) && !inspected && !original.existsSync.call(fs, file)) {
    firstInspection(file);

    return true;
  }

  return original.existsSync.call(fs, file, ...rest);
};
for (const method of ['lstatSync', 'statSync']) {
  fs[method] = function (file, ...rest) {
    if (isJournal(file) && !inspected && !original.existsSync.call(fs, file)) return firstInspection(file);

    return original[method].call(fs, file, ...rest);
  };
}
