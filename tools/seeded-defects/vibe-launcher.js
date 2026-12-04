'use strict';

// Evaluation launcher for a Vibe model in a stage the runtime does not admit it for, injected into the runtime's review dispatch by
// the seeded-defect harness: a GLM skeptic, or a lead or skeptic of a model no admitted family holds, such as Mistral Large 4. The
// harness names a gate candidate so the runtime accepts the dispatch, and this launcher runs it on Vibe through the same isolated
// runtime launcher, which needs a table entry for the model. It goes through the runtime's runAgent, which creates the attempt's
// artifact folder that the Vibe launcher writes its prompt into.

const path = require('node:path');

const { runAgent } = require(path.resolve(__dirname, '../../internal/runtime/hosts.js'));

function runVibe(options) {
  return runAgent({ ...options, host: 'vibe' });
}

module.exports = { runVibe };
