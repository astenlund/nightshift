'use strict';

// Preloaded with --require into a 3.3.x runtime child: while the file that ACCEPTANCE_LARGE_SNAPSHOT names exists, a snapshot of the
// paths that the file lists also covers enough further declared paths to make the stored body larger than ACCEPTANCE_LARGE_BYTES. It
// stands in for a project large enough that a real snapshot exceeds 64 MiB, such as the inventory review of about 600,000 files that
// the bug "A superseded snapshot over 64 MiB makes a completed delivery unavailable" in .nightshift/BUGS.md names. The build's own
// snapshot function records every path, so the further paths, which name no file, are recorded as missing exactly as a real snapshot
// records a missing declared path, and later reads compare them with the disk as they compare any recorded path. The runtime's own
// writer then stores the body, so the body is valid JSON, its identity is the digest of its bytes, and every state that cites it was
// written by the runtime. Only the module's exported snapshot function is wrapped, which is the one that a check calls.

const fs = require('node:fs');
const Module = require('node:module');

const marker = process.env.ACCEPTANCE_LARGE_SNAPSHOT;
const target = Number(process.env.ACCEPTANCE_LARGE_BYTES);
// Each further path is about five thousand characters long, so that some fourteen thousand paths make the body large. The build
// inspects each recorded path's names one by one, so a path with one long name costs far less to read than a path of the same length
// in many short names, and measured runs read five thousand characters faster than twenty thousand. No file system holds a name this
// long, so every such path is recorded as missing.
const NAME = 'd'.repeat(5000);
const further = index => `inventory/${NAME}-${String(index).padStart(6, '0')}.txt`;
// A recorded missing path costs its own length plus the fixed text of its entry, {"path":"","sha256":null}, and a comma.
const ENTRY_OVERHEAD = 28;

function wrap(evidence) {
  const original = evidence.snapshot;
  evidence.snapshot = function (root, paths, ...rest) {
    const listed = marker && fs.existsSync(marker) ? JSON.parse(fs.readFileSync(marker, 'utf8')) : null;
    if (!Array.isArray(listed) || !Array.isArray(paths) || JSON.stringify([...paths].sort()) !== JSON.stringify([...listed].sort())) return original.call(this, root, paths, ...rest);
    const count = Math.ceil(target / (further(0).length + ENTRY_OVERHEAD)) + 1;

    return original.call(this, root, [...paths, ...Array.from({ length: count }, (_, index) => further(index))], ...rest);
  };
  evidence.snapshot.acceptanceLarge = true;
}

const load = Module._load;
Module._load = function (...args) {
  const exported = load.apply(this, args);
  // The 3.3.x evidence module is the one that exports both snapshot and inventorySnapshot.
  if (exported && typeof exported.snapshot === 'function' && typeof exported.inventorySnapshot === 'function' && !exported.snapshot.acceptanceLarge) wrap(exported);

  return exported;
};
