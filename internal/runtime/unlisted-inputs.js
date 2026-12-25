'use strict';

// Files outside Git's listing reach a reviewer only by selection, and a selection shares the content that the file had then, not whatever
// the same path holds later. A dispatch that carries such a file on its own may therefore copy only content that was shared before. For
// new content its request names the file, or leaves it out.
const { projectInventory, snapshot, snapshotAdmits } = require('./evidence');
const { requireCondition } = require('./errors');

// The recorded content of those of the given files that Git does not list, compared by file identity. An entry that no snapshot admits,
// such as a hard link, is left to the refusals that name it.
function unlistedContent(root, paths) {
  const files = [...new Set(paths)];
  if (files.length === 0) return [];
  const listed = new Set(projectInventory(root));
  const unlisted = projectInventory(root, [], files).filter(file => !listed.has(file) && snapshotAdmits(root, file));

  return unlisted.length > 0 ? snapshot(root, unlisted).files : [];
}

// The recorded files of a dispatch's copy that Git did not list when the copy was made.
function unlistedEntries(contextSnapshot) {
  const unlisted = new Set(contextSnapshot.includedOnlyPaths ?? []);

  return contextSnapshot.files.filter(file => unlisted.has(file.path));
}

// Refuses content that no earlier dispatch shared, unless the request answers for the file.
function requireSharedContent(entries, { shared, answered }) {
  const open = entries.filter(entry => entry.sha256 !== null && !shared(entry) && !answered(entry.path)).map(entry => entry.path);
  requireCondition(open.length === 0, 'unconfirmed-review-input', `Git does not list ${open.join(', ')}, and the content changed since an earlier reviewer received it. Name each file in review.artifactPaths when the user's authority covers sharing its whole content with the reviewer. Otherwise leave it out through review.excludedPaths, for which an applicability call has to give way to a fresh assessment, and report that limit on coverage`);
}

module.exports = { requireSharedContent, unlistedContent, unlistedEntries };
