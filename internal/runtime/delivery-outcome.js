'use strict';

// The post-completion closing outcome (.nightshift/specs/post-completion-closing-hold.md): what holds a complete delivery back from
// discharge, the routes that apply to it, and the read-only judgment that status, Ready and the administrative close share with the
// creation gate, which judges through the same judgeRecord and reads the same saved verdicts.
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');
const { RUNS, STORES } = require('./store-files');

const DISCHARGED = 'discharged';
const HELD = 'held';
const UNAUTHENTICATED = 'unauthenticated';
const UNAVAILABLE = 'unavailable';

const CLOSE_ROUTE = 'Any session can drop it through the administrative close on the user\'s authority: run the migration entry\'s close-manifest for it, present that manifest and run close with the user\'s reply and reason';
const RECOVERY_ROUTE = 'Restore the store\'s capacity or the evidence it cannot read, or close it on the user\'s decision, which settles a record whose evidence is lost or too large and names that evidence';

function resourceLimit(error) {
  return error?.limitExceeded === true;
}

// A cause that is not closing work: `evidence` makes the outcome unauthenticated, `accounting` and `bound` unavailable.
function cause(kind, subject, message, code = null) {
  return { kind, concern: kind, subject, message, needs: [], ...(code ? { code } : {}) };
}

// The cause a thrown refusal stands for: a bound whenever it is a resource limit, otherwise `fallback`.
function causeOf(error, fallback) {
  return cause(resourceLimit(error) ? 'bound' : fallback, null, error?.message ?? String(error), error?.code ?? null);
}

function judgment(causes) {
  const kinds = new Set(causes.map(entry => entry.kind));
  const outcome = kinds.has('accounting') || kinds.has('bound') ? UNAVAILABLE : kinds.has('evidence') ? UNAUTHENTICATED : kinds.has('work') ? HELD : DISCHARGED;

  return { outcome, causes };
}

// Why the owner cannot discharge a held delivery itself, as {reason}, or null while it can: runtime mutations reach only the current
// selection, and a reopened task cannot be unblocked on a complete record.
function ownerBlocked({ causes }, { current }) {
  if (!current) return { reason: 'only the current selection can be changed by its owner' };
  if (causes.some(entry => entry.needs.includes('unroutable'))) return { reason: 'a task reopened after completion cannot be unblocked on a complete record' };

  return null;
}

const LIMITS_NOTE = 'The run\'s deadline and dispatch allowance, and the working Git checkout an assessment dispatch needs, may refuse some of that work; the owner\'s own actions decide whether they do';

// The owner's closing work named from the hold's causes, so the route never prescribes an action no cause needs.
function ownerWork(causes) {
  const concerns = new Set(causes.map(entry => entry.concern));
  const steps = [
    ...(causes.some(entry => entry.needs.includes('rerun')) ? ['rerun each failed or pending closing check until it passes'] : []),
    ...(concerns.has('finding') || concerns.has('closure') ? ['settle the closing findings and closures'] : []),
    ...(concerns.has('worker') ? ['reconcile its workers'] : []),
    ...(causes.some(entry => entry.needs.includes('review')) || concerns.has('review') ? ['obtain a fresh complete closing docs review'] : []),
  ];
  const work = steps.length > 0 ? steps : ['settle what the causes name'];

  return work.length === 1 ? work[0] : `${work.slice(0, -1).join(', ')} and ${work.at(-1)}`;
}

// The routes that apply to a delivery now, from its outcome and saved state: `owner`, `close`, `recovery`, or `none` naming the close
// eligibility refusal (`closeRefusal`, {code, message}) that leaves no route until it is resolved. `ownerUnavailable` says why a held
// delivery has no owner route.
function routes(state, value, { current = false, closeRefusal = null } = {}) {
  if (value.outcome === DISCHARGED) return { list: [], ownerUnavailable: null };
  const blocked = value.outcome === HELD ? ownerBlocked(value, { current }) : { reason: value.outcome === UNAVAILABLE ? 'its judgment is unavailable' : 'its evidence could not be authenticated' };
  const list = [];
  if (!blocked) list.push({ route: 'owner', message: `The owning session finishes the closing work: ${ownerWork(value.causes)}. ${LIMITS_NOTE}` });
  if (value.outcome === UNAVAILABLE) list.push({ route: 'recovery', message: RECOVERY_ROUTE });
  if (closeRefusal) list.push({ route: 'none', code: closeRefusal.code, message: closeRefusal.message });
  else list.push({ route: 'close', message: CLOSE_ROUTE });

  return { list, ownerUnavailable: blocked?.reason ?? null };
}

function describe(id, value, { list, ownerUnavailable }) {
  const verb = value.outcome === UNAUTHENTICATED ? 'unauthenticated (its evidence could not be authenticated)' : value.outcome;
  const causes = value.causes.map(entry => entry.message).join('; ');
  const owner = ownerUnavailable && value.outcome === HELD ? ` No owner route: ${ownerUnavailable}.` : '';
  const named = list.map(entry => (entry.route === 'none' ? `none until ${entry.code} is resolved: ${entry.message}` : `${entry.route}: ${entry.message}`)).join('; ');

  return `Delivery ${id} is ${verb}: ${causes}.${owner} Routes: ${named || 'none'}.`;
}

// The status brief's reading of a judged delivery: its outcome, causes and routes, and its way forward, which is never null while it
// is held, unauthenticated or unavailable.
function brief(id, value, routed) {
  return {
    outcome: value.outcome,
    causes: value.causes.map(({ kind, concern, subject, message, code }) => ({ kind, concern, subject, message, ...(code ? { code } : {}) })),
    routes: routed.list,
    ownerUnavailable: routed.ownerUnavailable,
    next: value.outcome === DISCHARGED ? null : describe(id, value, routed),
  };
}

// The routes that apply to a delivery, which status alone computes, together with the saved workers' close verdict that qualifies them:
// a delivery whose workers the shared adoption-eligibility check refuses names that refusal in place of the close route. `verdict` is
// null for a discharged one.
function routesFor(state, value, { current = false, dependencies = {} } = {}) {
  const verdict = value.outcome !== DISCHARGED ? require('./close').closeVerdict(state, dependencies, value) : null;
  const closeRefusal = verdict && !verdict.eligible ? { code: verdict.code, message: verdict.message } : null;

  return { routed: routes(state, value, { current, closeRefusal }), verdict };
}

// Opens the v4 delivery store read-only, or returns null when it is absent.
function openStore(root) {
  const file = path.join(root, RUNS, STORES.delivery);
  if (!fs.existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  db.exec('PRAGMA busy_timeout=5000');

  return db;
}

// Judges complete deliveries read-only, writing nothing: a saved verdict under this runtime's rule stands for its record, and every
// other complete record is judged from its rows. `ids` limits the judgment to those records. `shared` charges every judgment to one
// input allowance, as a creation pass does, and sets `shortfall` when it ends first. `inTransaction` says the caller already holds the
// read transaction. Returns {byId, shortfall}, where each entry is {judgment, verdicted?}.
function readOutcomes(db, root, { ids = null, shared = false, inTransaction = false } = {}) {
  const gate = require('./creation-consistency');
  const byId = new Map();
  let shortfall = false;
  if (!inTransaction) db.exec('BEGIN');
  try {
    const rows = db.prepare("SELECT id FROM runs WHERE json_extract(state, '$.status')='complete'").all().map(row => row.id).filter(id => !ids || ids.includes(id));
    if (rows.length) {
      const surveyed = gate.survey(db, root, { ids: rows, write: false });
      if (!shared) {
        for (const id of rows.filter(id => surveyed.records.find(record => record.id === id)?.unjudged)) {
          const single = gate.survey(db, root, { ids: [id], write: false });
          surveyed.records = surveyed.records.map(record => (record.id === id ? single.records[0] : record));
        }
      } else shortfall = surveyed.shortfall;
      for (const record of surveyed.records) if (record.outcome) byId.set(record.id, { judgment: record.outcome, ...(record.verdicted ? { verdicted: true } : {}) });
    }
  } finally {
    if (!inTransaction) db.exec('ROLLBACK');
  }

  return { byId, shortfall };
}

// One complete delivery's outcome, judged alone, or null for a record that gets none.
function outcomeOf(root, id) {
  const db = openStore(root);
  if (!db) return null;
  try { return readOutcomes(db, root, { ids: [id] }).byId.get(id) ?? null; }
  finally { db.close(); }
}

module.exports = { DISCHARGED, HELD, UNAUTHENTICATED, UNAVAILABLE, brief, cause, causeOf, describe, judgment, openStore, outcomeOf, readOutcomes, routes, routesFor };
