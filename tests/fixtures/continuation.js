'use strict';

// The continuation outcome a fixture handover carries: a Codex controller records its native goal, while a Claude Code controller records
// none (.nightshift/specs/store-v4-cut.md, commitment 11), so the fixture gives it no mechanism.
function fixtureContinuation(host = 'codex') {
  return host === 'claude' ? undefined : { verified: true, kind: 'goal', evidence: 'Deterministic fixture supplied a simulated active continuation mechanism' };
}

module.exports = { fixtureContinuation };
