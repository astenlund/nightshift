'use strict';

const { isDeepStrictEqual } = require('node:util');
const { RunError, requireCondition } = require('./errors');
const { recordKind } = require('./records');
const { isClosed, isRecordStatus } = require('./statuses');
const { evidenceBudget, resolveArtifact } = require('./artifact-hydration');
const { validReportDelivery } = require('./report-delivery');
const { workerIsActive } = require('./workers');
const { HistoryReader, latestRevision, latestRevisionOfKind, sha256 } = require('./history-store');
const verdicts = require('./settled-verdicts');
const outcomes = require('./delivery-outcome');

// The creation gate of a v4 delivery store (.nightshift/specs/store-v4-cut.md, commitments 5 to 7). The write that completes or closes
// a delivery, and later closing work on a completed one, saves the gate's verdict on it, so a handover reads saved verdicts and judges
// only a record that has none under this runtime's rule. Each pass judges records within a shared input allowance, but it always judges
// at least one record that lacks a verdict, so repeated handovers always advance.

// Read at call time so fixtures can narrow them for one assessment. `input` is the allowance shared across one pass; `completionRow`
// bounds each completed record's completion row on its own. A store holds at most `records` deliveries, each id at most `idBytes`.
const BOUNDS = { input: 64 * 1024 * 1024, completionRow: 64 * 1024 * 1024, records: 100000, idBytes: 256 };
const CODE = 'delivery-consistency-unavailable';

// A handed-over delivery's morning report stays owed to its recipient until report-delivered binds that exact report.
function reportAwaitsRecipient(state) {
  const report = state.closing?.reportEvidence;

  return Boolean(state.handover) && !validReportDelivery(state, report?.sha256);
}

// The closing work recorded since completion, as discharge causes (see dischargeCauses in lifecycle.js), and `covered(check)`, which
// says whether the latest qualifying closing assessment saw a check's inputs; it is false while no assessment qualifies. A completion
// discharges the closing record as it stood then: a record opened after it, by renewed triage or a closing reset, stays undischarged
// until the delivery completes again. resolve turns a stored snapshot reference into its {files} content.
function closingSince(current, completed, resolve) {
  const now = current.closing?.docs ?? null;
  const then = completed.closing?.docs ?? null;
  const uncovered = () => false;
  const replaced = { causes: [{ kind: 'evidence', concern: 'evidence', subject: null, message: 'The closing record was replaced after completion', needs: [] }], covered: uncovered };
  if ((now?.occurrence ?? null) !== (then?.occurrence ?? null)) return replaced;
  if (isDeepStrictEqual(now, then)) return { causes: [], covered: uncovered };
  if (!now || !then) return replaced;
  const { DIMENSIONS, completeAssessment } = require('./lifecycle');
  const latest = require('./applicability').latestEntry(now.reviews.filter(review => !review.relevance).map(review => ({ review })), current)?.review;
  const qualifies = latest?.kind === 'docs' && completeAssessment(latest) && latest.attributionVerified === true && DIMENSIONS.docs.every(dimension => latest.dimensions?.includes(dimension));
  const absent = sha256 => sha256 === null || sha256 === undefined;
  // An unresolvable snapshot is no coverage: the resolver has already recorded its failure as a cause of its own.
  const filesOf = value => (Array.isArray(value?.files) ? value.files : null);
  const seenFiles = snapshot => (files => (files ? new Map(files.map(file => [file.path, file.sha256 ?? null])) : null))(filesOf(snapshot));
  // The latest assessment's own snapshot is tried first, then each snapshot its preserving applicability decisions carry, each hydrated
  // only when every earlier candidate failed to cover a check.
  const stored = qualifies ? [latest.snapshot] : [];
  let expanded = false;
  const hydrated = new Map();
  const candidateAt = index => {
    if (!hydrated.has(index)) hydrated.set(index, seenFiles(resolve(stored[index])));
    return hydrated.get(index);
  };
  const covered = check => {
    if (!qualifies) return false;
    const checked = filesOf(resolve(check.snapshot));
    if (checked === null) return false;
    const matches = seen => checked.every(file => (absent(file.sha256) ? absent(seen.get(file.path)) : seen.get(file.path) === file.sha256));
    for (let index = 0; ; index++) {
      if (index === stored.length && !expanded) {
        const tasks = (current.tasks ?? []).filter(task => latest.coveredTaskIds?.includes(task.id));
        stored.push(...require('./applicability').preservedSnapshots(latest, now, tasks, resolve, current));
        expanded = true;
      }
      if (index === stored.length) return false;
      const seen = candidateAt(index);
      if (seen && matches(seen)) return true;
    }
  };
  const identity = check => check.attemptId ?? JSON.stringify(check);
  const earlierChecks = new Set(then.checks.map(identity));
  // As the lifecycle's check gates do, a later invocation of a named check supersedes an earlier one.
  const later = [...new Map(now.checks.map(check => [check.name, check])).values()].filter(check => !earlierChecks.has(identity(check)));
  const causes = later.filter(check => !covered(check)).map(check => ({ kind: 'work', concern: 'check', subject: check.name, message: `Closing check "${check.name}" was recorded after completion and the latest closing assessment has not seen its files`, needs: ['closing', 'dispatch', 'review'] }));

  return { causes, covered };
}

function closingDischargedSince(current, completed, resolve) {
  return closingSince(current, completed, resolve).causes.length === 0;
}

// A closed delivery is discharged by its own close row: the revision right after closure.previousRevision is kind close and holds the
// same closure.
function closeRowDischarges(history, state, latest = null) {
  const closure = state.closure;
  if (!closure || typeof closure !== 'object' || !Number.isSafeInteger(closure.previousRevision) || closure.previousRevision < 0 || !/^[a-f0-9]{64}$/.test(closure.manifestHash ?? '')) return false;
  const revision = closure.previousRevision + 1;
  const row = latest?.revision === revision ? latest : history.text(revision, BOUNDS.input);
  if (row?.kind !== 'close') return false;
  const closed = JSON.parse(row.state);

  return closed.id === state.id && closed.status === 'closed' && isDeepStrictEqual(closed.closure, closure);
}

// Why a record's current row cannot be judged as its present state, or null: it was rolled back behind surviving history.
function rollbackProblem(db, state) {
  return latestRevision(db, state.id) === state.revision ? null : 'Current delivery was rolled back behind surviving revision evidence';
}

// Why a record's current row contradicts its latest history row, or null: the two must hold the same text.
function agreementProblem(stateText, latestText) {
  return typeof latestText === 'string' && latestText === stateText ? null : 'Current delivery contradicts its committed state';
}

// The latest history row of a closed record as {revision, kind, state} when it holds the current row's exact text, otherwise null. A
// compact store records each row's length and digest, which show the agreement without reading the row, so a closed record whose state
// is past the input bound still counts its close row.
function agreeingCloseRow(db, history, state, text) {
  if (!history.compact) {
    const latest = history.text(state.revision, BOUNDS.input);

    return agreementProblem(text, latest?.state) ? null : latest;
  }
  const recorded = db.prepare('SELECT revision, kind, bytes, digest FROM history WHERE run_id=? AND revision=?').get(state.id, state.revision);

  return recorded && recorded.bytes === Buffer.byteLength(text) && recorded.digest === sha256(text) ? { revision: recorded.revision, kind: recorded.kind, state: text } : null;
}

// Judges a recorded completion into its closing outcome (.nightshift/specs/post-completion-closing-hold.md commitment 1). The completion
// row is bounded on its own. The discharge check reads the evidence the judgment needs, charged to `evidence`, a budget of this record's
// own; a body the judgment does not read is never read, so its size or loss cannot change the outcome. With `convert`, a failure to read
// evidence becomes a cause, a bound making the outcome unavailable and any other failure unauthenticated; without it the failure throws.
// The bytes of the completion row it reads are added to `reads`, which a pass charges to its shared allowance. `superseded` marks a record
// that a later delivery has followed.
function judgeCompletion({ db, history, state, evidence = evidenceBudget(), convert, reads = { bytes: 0 }, superseded = false }) {
  const failures = [];
  const causes = [];
  const convertible = error => convert && error instanceof RunError;
  const completionRevision = latestRevisionOfKind(db, state.id, 'complete');
  const noCompletion = outcomes.cause('evidence', null, 'The record is complete but has no recorded completion row');
  if (completionRevision === undefined && !convert) return outcomes.judgment([noCompletion]);
  const readCompletion = () => {
    if (completionRevision === undefined) {
      causes.push(noCompletion);
      return null;
    }
    const completion = history.text(completionRevision, BOUNDS.completionRow);
    reads.bytes += completion?.bytes ?? 0;
    if (completion?.kind !== 'complete') {
      requireCondition(convert, CODE, `Delivery ${state.id} completion history exceeds its own read bound`);
      causes.push(outcomes.cause('bound', null, `Delivery ${state.id} completion history exceeds its own read bound`));
      return null;
    }
    let completed;
    try { completed = JSON.parse(completion.state); }
    catch { requireCondition(false, CODE, `Delivery ${state.id} recorded completion row is unreadable`); }
    requireCondition(completed && typeof completed === 'object' && completed.id === state.id && completed.revision === completion.revision && completed.status === 'complete', CODE, 'Recorded completion identity is contradictory');

    return completed;
  };
  try {
    let completed = null;
    try { completed = readCompletion(); }
    catch (error) {
      if (!convertible(error)) throw error;
      causes.push(outcomes.causeOf(error, 'evidence'));
    }
    const resolve = value => {
      try { return resolveArtifact(db, value, evidence); }
      catch (error) {
        if (!convertible(error) || error.limitExceeded) throw error;
        failures.push(error);

        return null;
      }
    };
    const snapshotValid = (value, empty = false) => {
      const resolved = resolve(value);
      if (Array.isArray(resolved?.files) && resolved.files.length === 0) return empty && resolved.digest === require('node:crypto').createHash('sha256').update('[]').digest('hex');
      try { require('./progress').snapshotIdentity(resolved); }
      catch (error) {
        if (!convertible(error)) throw error;

        return false;
      }
      return true;
    };
    // A snapshot is resolved when the judgment first reads it, once, so superseded evidence the judgment never consults is not read.
    const lazily = (object, keys) => {
      for (const key of keys) {
        const stored = object[key];
        let read = false;
        let resolved;
        Object.defineProperty(object, key, { enumerable: true, configurable: true, get() {
          if (!read) {
            resolved = resolve(stored);
            read = true;
          }
          return resolved;
        } });
      }
      return object;
    };
    const target = value => ({ ...value, checks: value.checks.map(check => lazily({ ...check }, ['snapshot'])), reviews: value.reviews.map(review => lazily({ ...review }, review.contextSnapshot ? ['snapshot', 'contextSnapshot'] : ['snapshot'])), ...(value.docsExemption ? { docsExemption: lazily({ ...value.docsExemption }, ['snapshot']) } : {}) });
    const historicalState = { ...state, tasks: state.tasks.map(target), closing: { ...state.closing, ...(state.closing?.docs ? { docs: { ...target(state.closing.docs), baseline: resolve(state.closing.docs.baseline) } } : {}) } };
    const since = completed ? closingSince(state, completed, resolve) : { causes: [], covered: () => false };
    const discharge = require('./lifecycle').dischargeCauses(historicalState, snapshotValid, { closingCovered: since.covered, superseded });
    const failing = new Set(historicalState.closing?.docs ? require('./lifecycle').latestChecks(historicalState.closing.docs).filter(check => check.pending || !check.passed).map(check => check.name) : []);
    causes.push(...since.causes.filter(entry => !failing.has(entry.subject)), ...discharge);
    for (const message of new Set(failures.map(error => error.message))) causes.push(outcomes.cause('evidence', null, `Referenced evidence could not be read: ${message}`));

    return outcomes.judgment(causes);
  } catch (error) {
    if (!convertible(error)) throw error;

    return outcomes.judgment([...causes, ...[...new Set(failures.map(entry => entry.message))].map(message => outcomes.cause('evidence', null, `Referenced evidence could not be read: ${message}`)), outcomes.causeOf(error, 'evidence')]);
  }
}

// The outcome of one record from its own rows, judged in full: a record-local failure is its Unavailable outcome. Returns
// {state, stateText, outcome} where outcome is null for a running or stopped record, which no outcome describes. The bytes the judgment
// reads beyond the current row, its history rows and the evidence bodies it resolves, are added to `reads` as they are read.
function judgeRecord(db, root, id, reads = { bytes: 0 }) {
  const row = db.prepare('SELECT id, revision, state FROM runs WHERE id=?').get(id);
  const state = JSON.parse(row.state);
  requireCondition(state?.schema === 1 && state.id === row.id && state.root === root && recordKind(state) === 'delivery' && state.revision === row.revision && isRecordStatus(state.status) && Array.isArray(state.tasks) && Array.isArray(state.workers), CODE, `Delivery ${id} identity, shape or revision is unsupported`);
  const history = new HistoryReader(db, state.id);
  if (!['complete', 'closed'].includes(state.status)) return { state, stateText: row.state, outcome: null };
  const rolledBack = rollbackProblem(db, state);
  if (rolledBack) return { state, stateText: row.state, outcome: outcomes.judgment([outcomes.cause('accounting', null, rolledBack)]) };
  const contradiction = () => ({ state, stateText: row.state, outcome: outcomes.judgment([outcomes.cause('accounting', null, agreementProblem(row.state, undefined))]) });
  if (isClosed(state)) {
    const latest = agreeingCloseRow(db, history, state, row.state);
    if (!latest) return contradiction();

    return { state, stateText: row.state, outcome: outcomes.judgment(closeRowDischarges(history, state, latest) ? [] : [outcomes.cause('evidence', null, 'Its close row does not count it discharged')]) };
  }
  const latest = history.text(state.revision, BOUNDS.input);
  reads.bytes += latest?.bytes ?? 0;
  if (agreementProblem(row.state, latest?.state)) return contradiction();
  const evidence = evidenceBudget();
  const superseded = db.prepare('SELECT id FROM active').get()?.id !== state.id;
  try {
    const outcome = judgeCompletion({ db, history, state, evidence, reads, convert: true, superseded });
    // Whether an outdated closing review holds the delivery depends on the project's files, which change without a write to the record.
    if (!superseded && state.closing?.docs?.reviewOutdated) outcome.provisional = true;

    return { state, stateText: row.state, outcome };
  }
  finally { reads.bytes += evidence.bytes; }
}

// Whether a judgment settles its record's outcome until the record changes. A provisional one does not, nor one with a provisional cause,
// such as a report which the system could not read, since a later read can find another outcome.
function settledBy(outcome) {
  return !outcome.provisional && !outcome.causes.some(entry => entry.provisional);
}

// The verdict a completed or closed record's write saves, from a judgment of the record as it now stands.
function saveVerdict(db, root, id) {
  const judged = judgeRecord(db, root, id);
  if (!judged.outcome) return null;
  if (!settledBy(judged.outcome)) return judged.outcome;
  const metadata = verdicts.metadataOf(db, id);
  verdicts.save(db, verdicts.verdictFor(judged.state, judged.stateText, metadata, judged.outcome));

  return judged.outcome;
}

// The refusal for a selection whose morning report awaits its recipient, shared with the store's replaceability check.
const REPORT_PENDING = 'The latest delivery\'s morning report awaits its recipient: present the saved report, record report-delivered with the user\'s reply, then accept the new delivery';
const WHERE_TO_LOOK = "Status, which reaches any record by its ID, and close-manifest give each named record's causes and routes; Ready lists its outcome and causes.";

// The bytes a judgment of a record is known to read before it starts: its current row and, for a complete record, its latest history
// row and its completion row. The evidence bodies its judgment resolves are known only once they are read.
function knownReads(db, row) {
  if (row.status !== 'complete') return row.bytes;
  const history = new HistoryReader(db, row.id);
  const size = revision => (revision === undefined ? 0 : history.meta(revision)?.bytes ?? 0);

  return row.bytes + size(row.revision) + size(latestRevisionOfKind(db, row.id, 'complete'));
}

// The outcomes of every record a pass reaches, from saved verdicts where they are usable and from a judgment otherwise. The shared
// input allowance bounds the judgments. Each judgment charges it with every row and evidence body it read, and a record is judged only
// while its known reads fit what remains, except that a pass judges at least one record without a usable verdict. Returns {records,
// kept, shortfall}, where each record is {id, status, state, outcome, verdicted} and `kept` counts the verdicts the pass saved.
function survey(db, root, { write = false, ids = null } = {}) {
  const stats = db.prepare('SELECT count(*) AS count, coalesce(max(length(CAST(id AS BLOB))), 0) AS idBytes FROM runs').get();
  requireCondition(stats.count <= BOUNDS.records && stats.idBytes <= BOUNDS.idBytes, CODE, 'Delivery identity inventory exceeds its bound');
  const saved = verdicts.readVerdicts(db, BOUNDS.records) ?? { rows: [], byRun: new Map() };
  const rows = db.prepare("SELECT id, revision, json_extract(state, '$.status') AS status, length(CAST(state AS BLOB)) AS bytes FROM runs ORDER BY id").all().filter(row => !ids || ids.includes(row.id));
  const records = [];
  let spent = 0;
  let judged = 0;
  let kept = 0;
  let shortfall = false;
  for (const row of rows) {
    const verdict = usableVerdict(db, saved.byRun.get(row.id));
    if (verdict) {
      records.push({ id: row.id, status: row.status, state: null, outcome: verdict, verdicted: true });
      continue;
    }
    if (judged > 0 && spent + knownReads(db, row) > BOUNDS.input) {
      shortfall = true;
      records.push({ id: row.id, status: row.status, state: null, outcome: null, unjudged: true });
      continue;
    }
    judged += 1;
    const reads = { bytes: 0 };
    let result;
    try { result = judgeRecord(db, root, row.id, reads); }
    catch (error) {
      if (!(error instanceof RunError || error instanceof SyntaxError)) throw error;
      records.push({ id: row.id, status: row.status, state: null, outcome: outcomes.judgment([outcomes.causeOf(error, 'accounting')]) });
      continue;
    } finally { spent += row.bytes + reads.bytes; }
    records.push({ id: row.id, status: result.state.status, state: result.state, outcome: result.outcome, verdicted: false });
    if (write && result.outcome && settledBy(result.outcome) && !result.state.workers.some(workerIsActive)) {
      if (verdicts.save(db, verdicts.verdictFor(result.state, result.stateText, verdicts.metadataOf(db, row.id), result.outcome))) kept += 1;
    }
  }

  return { records, kept, shortfall };
}

function usableVerdict(db, verdict) {
  return verdict ? verdicts.usable(verdict, verdicts.metadataOf(db, verdict.run_id)) : null;
}

function assessment(store) {
  requireCondition(store.writing && store.kind === 'delivery', CODE, 'Delivery consistency requires its current transaction');
  const rows = store.db.prepare('SELECT id FROM runs LIMIT 1').all();
  if (!rows.length) {
    requireCondition(!store.db.prepare('SELECT 1 FROM history LIMIT 1').get(), 'missing-predecessor', 'Known delivery evidence is not empty-store creation');

    return { current: null, replaceable: true };
  }
  const selections = store.db.prepare('SELECT id FROM active LIMIT 2').all();
  requireCondition(selections.length === 1 && store.db.prepare('SELECT 1 FROM runs WHERE id=?').get(selections[0].id), 'missing-predecessor', 'Delivery selection is absent or dangling');
  const selectedId = selections[0].id;
  const { records, kept, shortfall } = survey(store.db, store.root, { write: true });
  const list = [];
  const own = [];
  let selected = null;
  for (const record of records) {
    const isSelected = record.id === selectedId;
    if (isSelected) selected = record;
    if (record.unjudged) continue;
    if (record.outcome && record.outcome.outcome !== outcomes.DISCHARGED) list.push({ record, code: record.outcome.outcome === outcomes.HELD ? 'overlapping-run' : CODE, text: `Delivery ${record.id} is ${record.outcome.outcome}.` });
    else if (!record.outcome && !isSelected) list.push({ record, code: CODE, text: `Delivery ${record.id} (${record.status ?? 'unknown'}) has unresolved obligations.` });
  }
  const selectedState = selected?.state ?? (selected ? store.read(selectedId, { hydrate: false }) : null);
  if (selected && !selected.unjudged) {
    if (['running', 'stopped'].includes(selectedState.status)) own.push({ record: selected, code: 'overlapping-run', text: `Delivery ${selected.id} (selected) is ${selectedState.status}.` });
    else if (selected.outcome?.outcome === outcomes.DISCHARGED && !isClosed(selectedState) && reportAwaitsRecipient(selectedState)) own.push({ record: selected, code: 'report-delivery-pending', text: `Delivery ${selected.id} (selected) owes its morning report.` });
  }
  if (selectedState?.workers.some(workerIsActive) && !own.length) own.push({ record: selected, code: 'overlapping-run', text: `Delivery ${selectedId} has an active or uncertain worker.` });
  const all = [...list, ...own];
  const named = all.length ? `. Blocking: ${all.map(entry => entry.text).join(' ')} ${WHERE_TO_LOOK}` : '';
  if (shortfall) {
    const refusal = new RunError(CODE, `Delivery consistency input exceeds its byte bound; the ${kept} settled record(s) this pass judged keep their verdicts, so a later handover judges less${named}`);
    refusal.unkeptMessage = `Delivery consistency input exceeds its byte bound${named}`;
    refusal.creationBlocker = true;
    refusal.keepWrites = true;
    throw refusal;
  }
  const reportPending = own.some(entry => entry.code === 'report-delivery-pending');
  if (list.some(entry => entry.record !== selected || entry.code === CODE)) {
    const consistency = list.some(entry => entry.code === CODE);
    const code = consistency ? CODE : reportPending ? 'report-delivery-pending' : 'overlapping-run';
    const refusal = new RunError(code, `${code === CODE ? 'Another surviving delivery still has unresolved or unavailable obligations' : code === 'report-delivery-pending' ? REPORT_PENDING : 'A surviving delivery still holds closing work'}${named}`);
    refusal.creationBlocker = true;
    refusal.keepWrites = kept > 0;
    if (code === 'report-delivery-pending') refusal.replayRefusal = { selected: selectedState, code: 'overlapping-run', message: `A surviving delivery still holds closing work${named}` };
    throw refusal;
  }
  const discharged = selected?.outcome?.outcome === outcomes.DISCHARGED;

  return { current: selectedState, replaceable: discharged && !reportPending && !selectedState.workers.some(workerIsActive), reportPending, blocking: named };
}

// Runs a pass that writes nothing over `store`'s current transaction, to learn whether it would count each record in `ids` discharged:
// a Map from id to {discharged, shortfall, failure}.
function judgeRecords(store, ids) {
  let result;
  try { result = survey(store.db, store.root, { ids }); }
  catch (error) {
    if (!(error instanceof RunError)) throw error;

    return new Map(ids.map(id => [id, { discharged: false, shortfall: false, failure: error }]));
  }

  return new Map(ids.map(id => [id, { discharged: result.records.find(entry => entry.id === id)?.outcome?.outcome === outcomes.DISCHARGED, shortfall: result.shortfall, failure: null }]));
}

function creationAssessment(store) {
  try { return assessment(store); }
  catch (error) {
    if (error.code === 'missing-predecessor' || error.code === CODE || error.creationBlocker) throw error;
    requireCondition(false, CODE, 'Delivery consistency cannot be established: ' + error.message);
  }
}

module.exports = { BOUNDS, CODE, REPORT_PENDING, agreementProblem, closeRowDischarges, closingDischargedSince, closingSince, creationAssessment, judgeCompletion, judgeRecord, judgeRecords, reportAwaitsRecipient, rollbackProblem, saveVerdict, survey, usableVerdict };
