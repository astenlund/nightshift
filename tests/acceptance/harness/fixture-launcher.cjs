'use strict';

// Replaces a package copy's launcher, so that the real retained bootstrap routes a request into the copy's real release service with
// the native observations a test process can give: the installed copy named by ACCEPTANCE_PLUGIN_ROOT and ACCEPTANCE_PLUGIN_VERSION,
// usable hook settings, and the process named by ACCEPTANCE_HOST_PID as the live host. Registry access, admission and the contained
// launch of the entry are the copy's own code.

const { ReleaseService } = require('./service');
const { information } = require('./processes');

async function route(request, context = {}) {
  const host = information(Number(process.env.ACCEPTANCE_HOST_PID), null, process.cwd());
  const service = new ReleaseService(context.store, {
    discover: async () => ({ root: process.env.ACCEPTANCE_PLUGIN_ROOT, version: process.env.ACCEPTANCE_PLUGIN_VERSION }),
    inspectHooks: async () => ({ configured: true, disabled: false, usable: true, entries: [] }),
    nativeOwner: () => host,
    ownerAlive: owner => owner?.pid === host.pid && owner.created === host.created,
  }, context);
  if (request.action === 'hook') {
    process.stdout.write(JSON.stringify(await service.hook(context.registration, request.hookInput)) + '\n');

    return;
  }
  const exit = await service.run(context.registration, request);
  process.stdout.write(exit.stdout);
  process.stderr.write(exit.stderr);
  process.exitCode = exit.code ?? 1;
}

module.exports = { route };
