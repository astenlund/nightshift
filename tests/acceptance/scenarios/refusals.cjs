'use strict';

// Acceptance evidence, "Refusals" (commitment 18 and the last sentence of commitment 4), through the real retained launcher.

const fs = require('node:fs');
const path = require('node:path');
const contract = require('../v4-contract.cjs');
const { oldStore } = require('../harness/old-stores.cjs');
const { handoverRequest, outcome } = require('./common.cjs');

function envelopeFile(context, request, entry = 'runtime') {
  const file = path.join(context.work, 'envelope.json');
  fs.writeFileSync(file, JSON.stringify({ action: 'run', entry, session: 'owner', project: context.api.project, ...(request ? { request } : {}) }) + '\n');

  return file;
}

// The launcher passes on the code and message of a refusal from the release it starts. The adapter installs a release whose launcher
// refuses every request.
async function passesRefusal(context) {
  const { api, fact } = context;
  await api.setup();
  const result = api.launcher([api.registration, envelopeFile(context, { action: 'status' })]);
  fact('result', result.error);
  fact('resultExit', result.code);
}

// The launcher names a missing or malformed argument and the expected call, and a request that arrives on standard input outside hook
// mode.
async function namesArguments(context) {
  const { api, fact } = context;
  await api.setup();
  // Each call records the refusal and, beside it, the exit status, because a refusal is a nonzero exit with an error object.
  const exits = {};
  const refuse = (name, args, input) => {
    const outcome = api.launcher(args, input);
    exits[name] = outcome.code;
    fact(name, outcome.error);
  };
  refuse('noArguments', []);
  refuse('noRequestFile', [api.registration]);
  // A registration key of the wrong form, with a request file that exists, so only the key is wrong.
  refuse('malformedKey', ['not a registration key', envelopeFile(context, { action: 'status' })]);
  const piped = JSON.stringify({ action: 'run', entry: 'runtime', session: 'owner', project: api.project, request: { action: 'status' } });
  refuse('standardInput', [api.registration], piped);
  // A second argument that is neither --hook nor a readable request file: a mistyped hook flag with hook input on standard input, and
  // a request file that does not exist with nothing on standard input.
  refuse('mistypedHook', [api.registration, '--hok'], piped);
  refuse('unreadableRequestFile', [api.registration, path.join(context.work, 'absent-request.json')]);
  fact('exits', exits);
}

// A refusal that sent the user to a deleted operation in 3.3.58 names a way that exists. Both builds run this scenario on a fresh
// project: a handover over an old store whose selected record is a completed delivery and which also holds a stopped record. The
// handover therefore creates a new run, so 3.3.58's creation gate judges the stopped record and refuses with a message that sends the
// user to migration inventory, which the case requires of the baseline before it judges the candidate.
async function noDeletedOperation(context) {
  const { api, step, fact } = context;
  oldStore(api.project, { version: 2, kinds: ['complete', 'stopped'] });
  await api.setup();
  await api.hook('owner', 'SessionStart');
  const result = await step('handover over a stopped old record', () => api.runtime('owner', handoverRequest(api)));
  fact('result', { ...outcome(result), ways: (result.conditions ?? []).flatMap(condition => (condition.ways ?? []).map(way => way.operation ?? way.step)) });
  const ways = (result.conditions ?? []).flatMap(condition => (condition.ways ?? []).map(way => way.operation ?? way.step ?? ''));
  fact('named', contract.DELETED_OPERATIONS.filter(pattern => ways.some(way => pattern.test(way))).map(String));
  // 3.3.58 gives its directions in a refusal's text as well, so the text of the refusal and of its conditions is checked too. The
  // request is a plain handover that names no operation, so no name in the text can be an echo of the user's words.
  const texts = [result.message, ...(result.conditions ?? []).flatMap(condition => [condition.message, condition.cause, condition.guidance])].filter(text => typeof text === 'string');
  fact('namedInText', contract.DELETED_OPERATIONS.filter(pattern => texts.some(text => pattern.test(text))).map(String));
}

// A registry file that disappears while the launcher inspects it counts as absent. The adapter installs a release whose launcher
// routes into its real release service with the test's native observations, and a preload in the launcher process reports the
// registry's journal as present after it is gone, which is the race between the existence check and the inspection.
async function vanishingFile(context) {
  const { api, fact } = context;
  await api.setup();
  const marker = path.join(context.work, 'fault-fired.txt');
  // The same request without the fault shows that the launcher serves it, so the faulted outcome is the race's alone.
  const control = api.launcher([api.registration, envelopeFile(context, null, 'ready')]);
  fact('control', { code: control.code, error: control.code === 0 ? null : control.error });
  // The adapter names the fault and the file it acts on, since only it knows which registry file its launcher inspects.
  const fault = api.journalFault(marker);
  fact('faultApplies', fault !== null);
  if (fault === null) return;
  const result = api.launcher([api.registration, envelopeFile(context, null, 'ready')], '', fault);
  fact('faultFired', fs.existsSync(marker));
  fact('result', { code: result.code, error: result.code === 0 ? null : result.error });
}

module.exports = { namesArguments, noDeletedOperation, passesRefusal, vanishingFile };
