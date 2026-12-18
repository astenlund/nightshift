'use strict';

// Checks the text patterns of v4-contract.cjs on sample sentences, so that a pattern that the v4 cases rely on is shown to accept the
// wording it means and to refuse wording that only resembles it. These checks do not depend on the cut and pass today.

const assert = require('node:assert/strict');
const test = require('node:test');
const contract = require('./v4-contract.cjs');

const deleted = text => contract.DELETED_OPERATIONS.some(pattern => pattern.test(text));

test('the deleted-operation patterns find a direction to a deleted operation in prose and nothing else', () => {
  for (const text of [
    'Run inventory before you leave the old work.',
    'Run manifest before you leave the old work.',
    'Use the `inventory` action to list the records.',
    'Send a manifest request first.',
    'Consult migration inventory, then retire it.',
    'Inspect it with raw-inspect.',
    'Run compact-history on the store.',
    'inventory',
  ]) assert.equal(deleted(text), true, `a direction that the patterns miss: ${text}`);
  for (const text of [
    'Run close-manifest, then close the record.',
    'close-manifest',
    'The report lists an inventory of files that the review read.',
    'The manifest hash binds the user\'s approval.',
    'The record was retired on 3.3.x.',
    'Leave the work through leave-old-work.',
  ]) assert.equal(deleted(text), false, `ordinary text that a pattern takes for a deleted operation: ${text}`);
});

test('the unreadable store is read from the condition that names it, and from nothing else', () => {
  const store = '.nightshift/runs/state.sqlite';
  assert.deepEqual(contract.unreadableStores({ conditions: [{ code: contract.UNREADABLE_STORE, subject: store }, { code: 'other', subject: 'decision' }] }), [store]);
  assert.deepEqual(contract.unreadableStores({ message: `The old store ${store} could not be read`, conditions: [{ code: contract.OLD_STORE_WAIT, subject: store }] }), [], 'a message or another condition does not stand in for the cause');
  assert.deepEqual(contract.unreadableStores({ conditions: null }), []);
});

test('the launcher\'s wrong argument is read from the refusal\'s fields, not from its message', () => {
  assert.deepEqual(contract.launcherArgument({ error: 'launcher-usage', argument: contract.LAUNCHER_REQUEST_FILE, problem: contract.MISSING, message: 'Expected a registration key and then a request file' }), { argument: contract.LAUNCHER_REQUEST_FILE, problem: contract.MISSING, input: null });
  assert.deepEqual(contract.launcherArgument({ error: 'launcher-usage', argument: contract.LAUNCHER_REQUEST_FILE, problem: contract.MISSING, input: contract.STANDARD_INPUT }), { argument: contract.LAUNCHER_REQUEST_FILE, problem: contract.MISSING, input: contract.STANDARD_INPUT });
  assert.equal(contract.launcherArgument({ error: 'retained-bootstrap-unavailable', message: 'Invalid Nightshift registration identity; the request file is missing' }), null, 'a message alone names no argument');
  assert.equal(contract.launcherArgument({ argument: contract.LAUNCHER_REQUEST_FILE, problem: contract.MISSING, message: 'Expected a request file. Alternatively, pass the request on standard input.' }).input, null, 'a mention of standard input in the message is not the cause');
  assert.equal(contract.launcherArgument(null), null);
});

test('the offered administrative actions are read from both list wordings that the contract names', () => {
  assert.deepEqual(contract.offeredAdminActions('Unknown action compact-history; accepted actions: close-manifest, close or leave-old-work.'), ['close-manifest', 'close', 'leave-old-work']);
  assert.deepEqual(contract.offeredAdminActions('Choose migration close-manifest or close.'), ['close-manifest', 'close']);
  assert.deepEqual(contract.offeredAdminActions('Unknown action.'), []);
});
