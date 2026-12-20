'use strict';

// Makes a recorded value comparable between builds: identities, times, digests, absolute paths and the build's own release version
// differ from run to run and from build to build without saying anything about behavior, so each becomes a placeholder that keeps the
// value's kind. Identities stay tagged with their value until the comparison numbers them, because which fields name the same record is
// behavior. The version becomes '<release>', so a report that names its release differs between builds only if it names it
// differently, not because the candidate is a later release. Each build's own release store becomes '<store>' before the roots are
// replaced, since the harness chooses its folder: a v4 build keeps its store apart from the one 3.3.x uses.

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g;
const DIGEST = /\b[0-9a-f]{64}\b|\b[0-9a-f]{40}\b/g;
const SHORT_ID = /\b[0-9a-f]{8}\b/g;

function spellings(folder) {
  return new Set([folder, folder.split('\\').join('/'), folder.split('\\').join('\\\\')]);
}

function normalizeText(text, roots, release, stores) {
  let result = text;
  for (const store of stores) {
    for (const spelling of spellings(store)) result = result.split(spelling).join('<store>');
  }
  for (const root of roots) {
    for (const spelling of spellings(root)) result = result.split(spelling).join('<root>');
  }
  if (release) result = result.split(release).join('<release>');

  // Identities keep their value inside a tag, so harness/compare.js can number them by first appearance and compare which values refer
  // to the same record. A UUID's hyphens become underscores in the tag, so no later pattern matches a part of it.
  return result.replace(UUID, id => `<id:${id.toLowerCase().split('-').join('_')}>`).replace(TIME, '<time>').replace(DIGEST, '<digest>').replace(SHORT_ID, id => `<short-id:${id}>`);
}

function normalize(value, roots, release, stores = []) {
  if (typeof value === 'string') return normalizeText(value, roots, release, stores);
  if (Array.isArray(value)) return value.map(item => normalize(item, roots, release, stores));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item, roots, release, stores)]));

  return value;
}

module.exports = { normalize };
