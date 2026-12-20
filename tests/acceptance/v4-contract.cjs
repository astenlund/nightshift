'use strict';

// The names that the v4 cases assume for behavior that the governing spec states without naming it. The spec says what happens, such
// as that a handover waits for the user's decision about unfinished work in an old store, but not which refusal code, action or status
// field carries it. Each name below is a proposal that the user approves with the suite; the cut adopts it or changes it here, in
// this one place, and every case follows.

module.exports = {
  // Commitment 2: the refusal of a handover or a new review context while an old store holds unfinished work that no decision covers.
  // Its message names each unfinished record and says that the work can be continued only on 3.3.x, and its conditions offer the
  // user's decision to leave the work as a way forward, whose operation is LEAVE_OLD_WORK.
  OLD_STORE_WAIT: 'old-store-unfinished',
  // Commitment 2: the refusal when an old store stays busy after the retries. It asks for a retry and offers no decision to leave work
  // that it could not list.
  OLD_STORE_BUSY: 'old-store-busy',
  // Commitment 12: the warning in the notice after /clear that Nightshift checks only the workers the run recorded.
  CLEARED_WARNING: /checks only the workers the run recorded/i,
  // Commitment 2: how the report of unfinished work names a compaction that 3.3.x left interrupted as its cause.
  INTERRUPTED_COMPACTION: /interrupted compaction|compaction .*interrupted|pre-compaction/i,
  // Commitment 2: how the report names an old store that the runtime could not read as its cause. It is a structured cause, not a
  // phrase: the refusal holds a condition with the code UNREADABLE_STORE whose subject is that store file's path, relative to the project
  // and with forward slashes, such as ".nightshift/runs/state.sqlite". unreadableStores returns those paths, sorted, so wording about
  // anything else cannot stand in for it.
  UNREADABLE_STORE: 'old-store-unreadable',
  unreadableStores: result => (Array.isArray(result?.conditions) ? result.conditions.filter(condition => condition?.code === 'old-store-unreadable').map(condition => condition.subject).sort() : []),
  // Commitment 18: which argument a launcher refusal says is wrong, and whether a request arrived on standard input outside hook mode,
  // as structured fields of the refusal rather than its wording. The refusal's `argument` names the argument, LAUNCHER_REGISTRATION or
  // LAUNCHER_REQUEST_FILE, and its `problem` says MISSING or MALFORMED. Its `input` is STANDARD_INPUT when the launcher refused because a
  // request arrived on standard input outside hook mode, and absent otherwise. The message still states the expected call.
  // launcherArgument returns the three, `input` as null when absent, or null for a refusal that names no argument.
  LAUNCHER_REGISTRATION: 'registration-key',
  LAUNCHER_REQUEST_FILE: 'request-file',
  MISSING: 'missing',
  MALFORMED: 'malformed',
  STANDARD_INPUT: 'standard-input',
  launcherArgument: refusal => (typeof refusal?.argument === 'string' ? { argument: refusal.argument, problem: refusal.problem ?? null, input: refusal.input ?? null } : null),
  // Commitment 2: the runtime action that records the user's decision to leave the listed work, with the user's words as authority.
  LEAVE_OLD_WORK: 'leave-old-work',
  // Commitment 2: where Ready lists the unfinished work of an old store, as records with their ids.
  readyOldStore: ready => ready?.runState?.oldStore?.unfinished ?? null,
  // Commitment 10: the runtime action that records a wait, with its reason, and the status field that shows the latest one.
  RECORD_WAIT: 'record-wait',
  statusWait: status => status?.wait ?? null,
  // Commitment 9: the history kinds that one review dispatch adds, in order: its worker's registration and its result. 3.3.58 names the
  // registration 'dispatch-started' and writes its result, like every progress tick, as 'dispatch-progress'; the cut gives the result a
  // kind of its own.
  DISPATCH_HISTORY: ['dispatch-started', 'dispatch-finished'],
  // Commitment 11: the status field that says whether the Stop hook protects the run.
  hookEvidence: status => status?.hookEvidence ?? null,
  HOOK_CONFIRMED: 'confirmed',
  HOOK_UNCONFIRMED: 'unconfirmed',
  // The two reasons of an unconfirmed session: no SessionStart event, or no turn that has ended with a Stop event yet.
  NO_SESSION_START: 'no-session-start',
  NO_STOP_YET: 'no-stop-yet',
  // Deferred point 3 of the feature record: the field of a handover's result that names the release the new run uses, so that a
  // session that loaded the skills of an earlier release learns which release's instructions now apply. The spec leaves this open;
  // the case states one answer for the user to approve or replace.
  creationRelease: result => result?.release?.version ?? null,
  // Commitment 7: the identities that a closed record's closure names as the evidence that could not be read, sorted. The closure keeps
  // them in `lostEvidence`, each entry either an identity or an object that carries one as `id`.
  lostIds: closure => (Array.isArray(closure?.lostEvidence) ? closure.lostEvidence.map(entry => (typeof entry === 'string' ? entry : entry?.id)).sort() : null),
  // Commitment 4: the refusal of the small administrative entry, which the adapter reaches as `migration`, for an action it does not
  // have, such as the deleted compact-history. 3.3.58 uses this code for an unknown migration action.
  UNKNOWN_ADMIN_ACTION: 'invalid-migration-request',
  // The actions that such a refusal offers, from its list: after "accepted actions:", the form the runtime already uses for an unknown
  // action, or after "Choose migration", the form 3.3.58's administrative entry uses. The refusal may still echo the rejected name
  // outside that list. These two wordings are part of the proposed contract that the user approves: a refusal that lists its actions
  // in other words yields no offered action, so the cut either words the list one of these ways or changes this function here.
  offeredAdminActions: message => {
    const list = String(message ?? '').split(/accepted actions:|Choose migration/i)[1];

    return list === undefined ? [] : list.split(/,|\bor\b/).map(item => item.trim().replace(/[.;]+$/, '')).filter(Boolean);
  },
  // How a way forward or a refusal's text names an administrative operation that the cut deletes; no way that a refusal offers may
  // name one. A refusal's message may still echo a name the user supplied. The bare names inventory and manifest count where prose uses
  // them as a command, after a verb such as "run" or before a word such as "action", but not inside close-manifest or in another sense,
  // such as "an inventory of files" or "the manifest hash". tests/acceptance/contract.test.js checks these patterns on sample text.
  DELETED_OPERATIONS: [
    /compact-history/,
    /migration inventory|\binventory\b(?= (?:page|of the migration))/i,
    /raw[- ]inspect/i,
    /\bretire\b(?!d)|\bretirement\b/i,
    /migration manifest|`manifest`/i,
    /^\s*(inventory|manifest)\s*$/i,
    /\b(?:run|use|call|request|choose|try|send|start)(?: the)? [`'"]?(?:inventory|manifest)(?![-a-z0-9_])/i,
    /(?<![-a-z0-9_])[`'"]?(?:inventory|manifest)[`'"]? (?:action|request|operation|command)\b/i,
  ],
};
