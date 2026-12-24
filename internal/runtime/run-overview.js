'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { requireValue } = require('../releases/io');
const { RUN_STORE_WAIT_MS, STORE_VERSION } = require('./store');
const { RUNS, SIDECARS, STORES, openReadOnly } = require('./store-files');
const { parseReviewState, reviewDatabase } = require('./review-inventory');

const MAX_STATE_BYTES = 64 * 1024 * 1024;
const OPENER_CODES = new Set(['run-resource-state-unavailable', 'review-resource-state-unavailable']);
const BUSY_MESSAGE = 'A SQLite journal, WAL or shared-memory file survives without its store';
const BOUND_MESSAGE = 'Current run states exceed the 64 MiB overview bound';

// A run store commit keeps readers out while it writes. Launcher operations wait for it as the runtime's own store connections
// do; a hook's preliminary read, made before it knows whether the session owns a run, passes no wait and keeps its earlier bound.
function runDatabase(root, waitMs = RUN_STORE_WAIT_MS) {
  const file = path.join(root, RUNS, STORES.delivery);
  if (!fs.existsSync(file)) return null;
  const stat = fs.lstatSync(file);
  requireValue(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1, 'run-resource-state-unavailable', 'Run database is not an ordinary file');
  const database = openReadOnly(file, waitMs);
  try {
    // Only the format this runtime writes can be inventoried; the stores of earlier formats are listed through old-stores.js.
    const version = database.prepare('PRAGMA user_version').get().user_version;
    // An interrupted first open leaves a file at version 0 with no tables; it holds no records, so it reads as absent.
    if (version === 0 && !database.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get()) {
      database.close();
      return null;
    }
    requireValue(version === STORE_VERSION, 'run-resource-state-unavailable', `Unsupported run database version ${version}`);
  } catch (error) {
    database.close();
    throw error;
  }

  return database;
}

function parseRunState(row, root) {
  const value = JSON.parse(row.state);
  requireValue(value?.schema === 1 && (value.kind === undefined || value.kind === 'delivery') && value.root === root && typeof value.id === 'string' && value.id === row.id && value.controller && require('./statuses').isRecordStatus(value.status) && Array.isArray(value.workers), 'run-resource-state-unavailable', 'Run reference state is unsupported or incomplete');
  return value;
}

const DEFINITIONS = Object.freeze([
  { store: 'delivery', file: STORES.delivery, open: root => runDatabase(root, RUN_STORE_WAIT_MS), parse: parseRunState },
  { store: 'review', file: STORES.review, open: root => reviewDatabase(root, RUN_STORE_WAIT_MS), parse: parseReviewState },
]);

function shorten(value) {
  if (typeof value !== 'string') return value ?? null;

  return value.length > 200 ? value.slice(0, 197) + '...' : value;
}

function sameSession(context, controller) {
  return Boolean(context && controller && context.host === controller.host && context.session === controller.session);
}

function routingRefusal(record, state, context) {
  if (record.store === 'delivery' && !record.current) return { reason: 'not-current', message: 'Only the project\'s current unfinished delivery run can be adopted' };
  if (sameSession(context, state.controller)) return { reason: 'owned-by-this-session', message: 'This session already owns the record' };
  if (context && state.resourceMode !== 'bound') return { reason: 'no-retained-release', message: 'The record has no retained release this session could adopt it through' };
  if (!context && state.resourceMode !== 'development') return { reason: 'not-development', message: 'Only a development-mode record can be adopted without a bound context' };

  return null;
}

// A complete delivery's pickup is the report it owes, and only the current selection owes one; any other complete delivery Ready lists,
// for its closing outcome alone, gets none.
function pickup(record, state, context, dependencies) {
  if (record.status === 'complete') {
    if (!reportOwed(state, record.current)) return null;

    return record.report ? { offer: 'present-report' } : { offer: 'none', reason: 'report-unrecorded', message: 'The delivery owes its morning report, but no saved report is recorded' };
  }
  const refusal = routingRefusal(record, state, context);
  if (refusal) return { offer: 'none', ...refusal };
  const verdict = require('./ownership').adoptionEligibility(state, {}, dependencies);

  return verdict.eligible ? { offer: 'adopt' } : { offer: 'none', reason: verdict.code, message: verdict.message };
}

function describe(store, state, current, context, dependencies, outcome = null) {
  const tasks = Array.isArray(state.tasks) ? state.tasks : [];
  const record = {
    store,
    id: state.id,
    kind: state.kind ?? 'delivery',
    status: state.status,
    objective: shorten(state.objective),
    updatedAt: state.updatedAt,
    current,
    stop: state.stop ? { kind: state.stop.kind ?? null, reason: shorten(state.stop.reason) } : null,
    tasks: { complete: tasks.filter(task => task?.status === 'complete').length, total: tasks.length },
    report: null,
    pickup: null,
    close: null,
  };
  if (state.status === 'complete') record.report = state.closing?.reportEvidence?.path ?? null;
  record.pickup = pickup(record, state, context, dependencies);
  const outcomes = require('./delivery-outcome');
  if (state.status === 'complete') {
    // A complete delivery the hold scan judged not discharged carries its outcome and causes, status and close-manifest giving its
    // routes, and is offered close from its outcome and the shared worker verdict alone, since the outcome already established its
    // accounting; one it did not judge, or judged discharged, keeps today's value. Readability and the older-release guard are left to
    // close-manifest.
    if (outcome && outcome.outcome !== outcomes.DISCHARGED) {
      const { causes } = outcomes.brief(state.id, outcome, { list: [], ownerUnavailable: null });
      record.outcome = { outcome: outcome.outcome, causes };
      const verdict = require('./close').closeVerdict(state, dependencies, outcome);
      record.close = verdict.eligible ? { offer: 'close' } : { offer: 'none', reason: verdict.code, message: verdict.message };
    }
    return record;
  }
  record.close = closeOffer(record, state, dependencies);
  // Tells Ready to warn about commands that the run did not record before the user takes over or closes the record.
  if (require('./ownership').clearedRecord(state, dependencies.requester)) record.clearedOwner = true;

  return record;
}

// Close eligibility as Ready can judge it from a running or stopped record, independently of the pickup's adoption-only routing: the
// status and the adoption-eligibility evidence.
function closeOffer(record, state, dependencies) {
  if (!['running', 'stopped'].includes(state.status)) return null;
  const verdict = require('./close').closeVerdict(state, dependencies);

  return verdict.eligible ? { offer: 'close' } : { offer: 'none', reason: verdict.code, message: verdict.message };
}

function reportOwed(state, current) {
  return current && state.status === 'complete' && require('./creation-consistency').reportAwaitsRecipient(state);
}

// A complete delivery is open while it owes the current selection's report or its closing outcome is not discharged.
function isOpen(state, current, outcome = null) {
  if (state.status === 'running' || state.status === 'stopped') return true;

  return reportOwed(state, current) || state.status === 'complete' && Boolean(outcome) && outcome.outcome !== require('./delivery-outcome').DISCHARGED;
}

// The closing outcome of every complete, unretired delivery that has no current settled-record verdict, judged read-only within one
// shared input allowance; a shortfall leaves the rest unjudged and becomes a store-level notice. The per-record judgment is total, so a
// refusal of the scan is the store's own, and the store is reported unavailable.
function scanOutcomes(database, root, result) {
  const { byId, shortfall } = require('./delivery-outcome').readOutcomes(database, root, { shared: true, inTransaction: true });
  if (shortfall) result.notices.push({ store: 'delivery', code: 'closing-outcome-shortfall', message: 'Some complete deliveries could not be judged within the shared input allowance, so whether they hold back the next handover is unknown' });

  return byId;
}

// An opener refusal keeps the opener's code; anything else that stops the opener, such as a busy timeout, is a read error.
function unavailableFrom(store, error) {
  return { store, code: OPENER_CODES.has(error?.code) ? error.code : 'run-overview-unavailable', message: error?.message ?? String(error) };
}

function readStore(root, definition, context, dependencies, result) {
  const file = path.join(root, RUNS, definition.file);
  // Beside an existing store, the opener waits out a live writer and rolls back a journal that an interrupted write left.
  if (!fs.existsSync(file)) {
    if (SIDECARS.some(suffix => fs.existsSync(file + suffix))) result.unavailable.push({ store: definition.store, code: 'run-overview-busy', message: BUSY_MESSAGE });
    return;
  }
  let database;
  try {
    database = definition.open(root);
  } catch (error) {
    result.unavailable.push(unavailableFrom(definition.store, error));
    return;
  }
  if (!database) return;
  try {
    // One read transaction holds every row a record is built from, the closing-outcome scan's included, so they share one snapshot;
    // it ends before any record is described.
    database.exec('BEGIN');
    const total = database.prepare('SELECT coalesce(sum(length(CAST(state AS BLOB))), 0) AS bytes FROM runs').get().bytes;
    if (total > MAX_STATE_BYTES) {
      result.unavailable.push({ store: definition.store, code: 'run-overview-bound', message: BOUND_MESSAGE });
      return;
    }
    // Workers are judged on the progress they reported since their run's last save, as close judges them.
    const { overlayWorkerProgress } = require('./store');
    const states = database.prepare('SELECT id, state FROM runs').all().map(row => overlayWorkerProgress(database, definition.parse(row, root)));
    const active = definition.store === 'delivery' ? database.prepare('SELECT id FROM active WHERE singleton=1').get()?.id ?? null : null;
    const records = [];
    const judged = definition.store === 'delivery' && states.some(state => state.status === 'complete') ? scanOutcomes(database, root, result) : new Map();
    // Every row is read; the eligibility checks below inspect processes, which must not hold the store's read transaction open.
    database.exec('ROLLBACK');
    for (const state of states) {
      const current = definition.store === 'delivery' && state.id === active;
      const outcome = judged.get(state.id)?.judgment ?? null;
      if (isOpen(state, current, outcome)) records.push(describe(definition.store, state, current, context, dependencies, outcome));
    }
    result.records.push(...records);
  } catch (error) {
    // Once the opener has admitted the store, a failure is a read error, even when a state check throws an opener's code.
    result.unavailable.push({ store: definition.store, code: 'run-overview-unavailable', message: error?.message ?? String(error) });
  } finally {
    if (database.isTransaction) database.exec('ROLLBACK');
    database.close();
  }
}

// Read-only summary of a project's open delivery runs and review contexts, for Ready, and the unfinished work of its old stores that no
// decision covers (oldStore, or null). Only the closing-outcome scan of complete deliveries reads history and artifacts, in a read-only
// transaction that writes no verdict; a store it cannot read is listed as unavailable, never as empty, and a store-level scan
// shortfall is a notice.
function overview(root, { context = null, dependencies = {} } = {}) {
  const result = { records: [], unavailable: [], notices: [], oldStore: null };
  // The release service observed the requester's process when the takeover rule after /clear can matter.
  if (context?.requesterProcess) dependencies = { requester: { host: context.host, session: context.session, process: context.requesterProcess }, ...dependencies };
  for (const definition of DEFINITIONS) readStore(root, definition, context, dependencies, result);
  try { result.oldStore = require('./old-store-gate').readyList(root); } catch (error) {
    result.unavailable.push({ store: 'old', code: 'old-store-unavailable', message: error?.message ?? String(error) });
  }

  return result;
}

module.exports = { overview, parseRunState, runDatabase };
