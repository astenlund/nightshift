'use strict';

// Replaces a package copy's launcher so that the release the retained bootstrap starts refuses every request with a code of its own.
// A case then sees whether the bootstrap passes that code and message on, without starting a real native host.

async function route() {
  throw Object.assign(new Error('The started release refused this request for a reason of its own'), { code: 'fixture-release-refusal' });
}

module.exports = { route };
