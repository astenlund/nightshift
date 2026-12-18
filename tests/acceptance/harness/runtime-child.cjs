'use strict';

// Runs one runtime request of the bundle that the release service launched, as its retained cli.js would, with the native host
// observations that a test process cannot have. The parent process of this child stands in for the live native host, and review
// dispatches reach a fake reviewer instead of a model host. Everything else, admission included, is the bundle's own code.

const fs = require('node:fs');
const path = require('node:path');
const [cli, root, requestFile] = process.argv.slice(2);
const bundle = path.resolve(path.dirname(cli), '../..');
const request = JSON.parse(fs.readFileSync(requestFile, 'utf8'));
const { admitEntry } = require(path.join(bundle, 'internal/releases/entry'));
const { isReadOnlyAction } = require(path.join(bundle, 'internal/runtime/actions'));
const { fakeReviewer } = require('./fake-reviewer.cjs');
const { information } = require(path.join(bundle, 'internal/releases/processes'));
const admitted = admitEntry(bundle, [root, requestFile], 0, { exactProject: true, diagnostic: isReadOnlyAction(request.action) });
// The host is the scenario process, observed as it really is, so that an operation that inspects processes itself, such as the
// administrative close, sees the same live owner.
const host = information(process.ppid, null, root);
const dependencies = {
  resourceContext: admitted.context,
  nativeOwner: () => host,
  ownerAlive: owner => owner?.pid === host.pid && owner.created === host.created,
  runAgent: fakeReviewer,
};

require(cli).execute(root, request, dependencies).then(result => {
  process.stdout.write(JSON.stringify(result) + '\n');
}).catch(error => {
  process.stderr.write(JSON.stringify({ error: error.code, message: error.message, ...(error.conditions ? { conditions: error.conditions } : {}) }) + '\n');
  process.exitCode = 1;
});
