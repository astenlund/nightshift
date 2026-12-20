'use strict';

// The actions of the small administrative entry that the store v4 cut keeps (.nightshift/specs/store-v4-cut.md, commitment 4): the
// read-only close-manifest and the close it computes. The entry keeps the name `migration`, which earlier bootstraps route to the
// current release.
const READ_ONLY_MIGRATION_ACTIONS = new Set(['close-manifest']);
// close stays non-read-only: its admission then requires the requester's live session and refuses while another project operation runs.
const MIGRATION_ACTIONS = new Set([...READ_ONLY_MIGRATION_ACTIONS, 'close']);

function isMigrationAction(action) { return MIGRATION_ACTIONS.has(action); }

function isReadOnlyMigrationAction(action) { return READ_ONLY_MIGRATION_ACTIONS.has(action); }

// The refusal message for an action the entry does not have, listing the ones it offers.
function unknownMigrationMessage(action) {
  return `${action === undefined ? 'The administrative request names no action' : `${JSON.stringify(action)} is not an administrative action`}; accepted actions: ${[...MIGRATION_ACTIONS].join(', ')}`;
}

module.exports = { MIGRATION_ACTIONS, isMigrationAction, isReadOnlyMigrationAction, unknownMigrationMessage };
