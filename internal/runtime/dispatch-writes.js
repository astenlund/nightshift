'use strict';

const { RUN_STORE_WAIT_MS } = require('./store');
const { sleep } = require('./store-files');

// Review dispatches of one run may overlap, and each writes the run when it registers and when it ends, a Vibe candidate's pre-launch
// check included. A dispatch also writes the run when the host of the session that it resumes is refused. Such a write leaves everything
// else as it was, so another dispatch continues over it.
const VIBE_CHECK_WRITES = Object.freeze({ reserved: 'vibe-check-reserved', completed: 'vibe-check-completed', failed: 'vibe-check-failed' });
const RESUME_REFUSED = 'resume-refused';
const DISPATCH_WRITES = Object.freeze(['dispatch-started', 'dispatch-finished', RESUME_REFUSED, ...Object.values(VIBE_CHECK_WRITES)]);

// Whether every revision that a run gained after the given one was written by a dispatch.
function onlyDispatchesSince(store, state, revision) {
  if (!Number.isSafeInteger(revision) || revision < 0 || revision > state.revision) return false;

  return store.kindsBetween(state.id, revision + 1, state.revision).every(kind => DISPATCH_WRITES.includes(kind));
}

// How often a write may be overtaken, and how long it pauses while another process holds the write lock.
const OVERTAKEN = 20;
const PAUSE_MS = 25;

// Runs a write that a concurrent dispatch's own write can overtake or lock out, from a fresh read each time. Each overtaken write follows
// another dispatch's completed write, so that bound only guards against a defect. A held lock is waited for as long as a held database.
function overDispatchWrites(write) {
  const deadline = Date.now() + RUN_STORE_WAIT_MS;
  for (let overtaken = 0; ;) {
    try {
      return write();
    } catch (error) {
      if (error.code === 'runtime-ownership-busy' && Date.now() < deadline) sleep(PAUSE_MS);
      else if (error.code !== 'stale-state' || ++overtaken === OVERTAKEN) throw error;
    }
  }
}

module.exports = { RESUME_REFUSED, VIBE_CHECK_WRITES, onlyDispatchesSince, overDispatchWrites };
