#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { RunStore, storeFile } = require('./store');
const { obligationBrief, reportNotice, transition } = require('./lifecycle');
const { exhaustedLimit } = require('./limits');
const reminders = require('./reminders');

// A host may send its working directory in a spelling other than the canonical one, such as a lowercase drive letter or a path through
// a junction. The search returns the canonical root, because the run store records that root and refuses a read through any other.
function projectRoot(cwd) {
  let current = path.resolve(cwd);
  while (true) {
    if (fs.existsSync(path.join(current, '.git')) || fs.existsSync(path.join(current, '.nightshift'))) return fs.realpathSync.native(current);
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function reportInstruction(notice) {
  if (!notice.current) return 'The saved report is missing or changed. Rewrite it and record the report again before presenting it.';
  if (!notice.delivered) return 'Present the saved report, ending with its pending follow-ups and a plain question asking whether the user is ready to triage them, or with a plain statement that no decision is pending, record its delivery from the user\'s reply, then present each follow-up through the host\'s question tool, or leave them pending if the user is not ready.';
  return 'The report was delivered and follow-ups are pending. If the user has asked to triage them, present them one at a time through the host\'s question tool, starting with the first pending follow-up; otherwise ask whether the user is ready to triage them.';
}

// The morning report and its pending decisions are owed to the owner of a handed-over run whether or not the run has closed.
function withReportNotice(context, notice) {
  return notice ? `${context}\nNightshift morning report. ${reportInstruction(notice)}\n${JSON.stringify(notice)}` : context;
}

// The brief carries the conditions and their ways forward; these two rules have no condition of their own, so the text keeps them.
const CONTINUATION_RULES = 'Preserve writer ownership: change only the paths this run owns and leave other writers\' work as it is. Publication requires recorded authority.';

function continuationContext(brief) {
  return `Nightshift continuation. Reconcile the saved state and actual files before dependent actions. ${CONTINUATION_RULES}\n` + JSON.stringify(brief);
}

function sessionStartContext(context) {
  return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context } };
}

// The message with which Stop lets a turn end, or null while the run has work that its controller can do, which draws a reminder.
function yieldMessage(brief) {
  const quiet = brief.next.length === 0 && brief.workers.length === 0;
  const idle = quiet && !brief.finalReconciliationPending;
  const closingDue = brief.closing.ready && brief.closing.stage !== 'complete';
  const userBlockersOnly = brief.blockers.every(entry => entry.blocker.kind === 'user-decision');
  // A conversational pause: the only way forward is an answer from the user, so ask instead of closing first.
  const decisions = idle && userBlockersOnly && brief.blockers.length > 0;
  // The morning report ends on its triage question, so follow-ups that await the user's disposition are a wait on the user as well.
  const triage = quiet && userBlockersOnly && brief.closing.stage === 'triage' && brief.followups.length > 0;
  if (decisions || triage) {
    return [
      ...(decisions ? [`Nightshift is paused on user decisions for ${brief.blockers.map(entry => entry.id).join(', ')}.`] : []),
      ...(triage ? [`Nightshift is waiting on the user's triage decisions for ${brief.followups.map(item => item.id).join(', ')}. Its morning report was recorded at ${brief.report.path}.`] : []),
      'Progress is preserved; completion is not established.',
      ...(decisions && closingDue ? ['Session closing remains due when the run resumes or ends.'] : []),
    ].join(' ');
  }
  if (idle && !closingDue) return 'Nightshift has unfinished blocked work. Progress and unanswered decisions are preserved; completion is not established.';
  return null;
}

// A continuation file that cannot be written leaves the wait unused, so a pause still gets its message.
function usedWait(root, state, session, kindsAfter) {
  try {
    return reminders.useWait(root, state, session, kindsAfter);
  } catch {
    return false;
  }
}

// The Stop hook's reading of a run, without the project's write lock: another writer never ends continuation (commitment 10).
function stop(store, state, root, input) {
  if (!state.handover) return {};
  // A wait the controller recorded as its last step silences this end of a turn, and is used up by it, before any pause message: the wait
  // covers the next observed Stop whatever the run waits on.
  const kindsAfter = revision => store.transitions(state.id).filter(row => row.revision > revision).map(row => row.kind);
  if (usedWait(root, state, input.session_id, kindsAfter)) return {};
  const brief = conditions => obligationBrief(state, root, { verifyFreshness: false, conditions });
  const message = yieldMessage(brief(false));
  if (message !== null) return { systemMessage: message };
  const token = reminders.tokenOf(store.db, state.id) ?? `revision:${state.revision}`;
  const result = reminders.remind(root, state.id, token);
  if (!result.issued) return { continue: false, stopReason: 'Nightshift continuation made no recorded progress after three reminders. Work remains incomplete. Reconcile the saved state before resumption.' };

  return { decision: 'block', reason: continuationContext(brief(true)) };
}

function handleHook(input) {
  if (!input.cwd || !input.session_id) return {};
  const starting = input.hook_event_name === 'SessionStart';
  const bindingText = `Nightshift session binding: ${input.session_id}. Use this actual session identity when starting an explicitly authorized Nightshift run.`;
  const sessionBinding = starting ? sessionStartContext(bindingText) : {};
  const root = projectRoot(input.cwd);
  if (!root) return sessionBinding;
  // Hook events are recorded per session outside the revisioned state, as evidence that the hooks run (commitment 11). Before setup the
  // hook creates no `.nightshift` folder, so a SessionStart event waits in the Git directory for a run that the session creates later.
  if (['SessionStart', 'Stop'].includes(input.hook_event_name)) {
    try {
      if (fs.existsSync(path.join(root, '.nightshift'))) reminders.recordHookEvent(root, input.session_id, input.hook_event_name);
      else if (starting) reminders.recordPendingSessionStart(root, input.session_id);
    } catch {
      // Evidence that cannot be recorded leaves the session unconfirmed, which never refuses work.
    }
  }
  if (!fs.existsSync(storeFile(root, 'delivery'))) return sessionBinding;
  const store = new RunStore(root);
  try {
    const state = store.read(undefined, { hydrate: false });
    if (!state || state.controller.session !== input.session_id) return starting ? clearedStart(state, input, root, bindingText) : sessionBinding;
    // Nothing else is restored for a finished run; reportNotice owes no notice for a closed one, so SessionStart gives the binding only.
    if (['complete', 'stopped', 'closed'].includes(state.status)) return starting ? sessionStartContext(withReportNotice(bindingText, reportNotice(state, root))) : sessionBinding;
    const exhausted = exhaustedLimit(state);
    if (exhausted) {
      store.update(state.controller, state.revision, 'limit-reached', current => transition(current, { action: 'stop', kind: 'resource-limit', reason: exhausted }));
      return { continue: false, stopReason: exhausted };
    }
    if (input.hook_event_name === 'Stop') return stop(store, state, root, input);
    if (starting) return sessionStartContext(withReportNotice(continuationContext(obligationBrief(state, root, { verifyFreshness: false, conditions: true })), reportNotice(state, root)));
    if (input.hook_event_name === 'PreCompact') return { systemMessage: 'Nightshift saved state is authoritative for outstanding commitments, findings, evidence and ownership. Reconcile it after compaction.' };
    return {};
  } finally { store.close(); }
}

// What the /clear notice says to the agent, and to the user, about a morning report that has no recorded reply yet.
function clearedReport(report) {
  if (!report || report.delivered) return { context: '', message: ' To continue it here, ask Claude to take it over.' };
  if (!report.current) return { context: ` Its morning report at ${report.path} is missing or has changed, so a session that takes the run over records the report again before the user answers it.`, message: ` Its morning report at ${report.path} is missing or has changed; to have it recorded again and answer it here, ask Claude to take the run over.` };
  const triage = report.followups.length > 0;

  return {
    context: ` Its morning report at ${report.path} still awaits the user's reply: a user who wants to answer it here takes the run over, and this session then presents the report${triage ? ', records the reply and triages the pending follow-ups' : ' and records the reply'}.`,
    message: ` Its morning report at ${report.path} still awaits your reply; to answer it${triage ? ' and triage its follow-ups' : ''} here, ask Claude to take the run over.`,
  };
}

// Given to the user before they choose a takeover or a close after `/clear`: a command the earlier session started outside the run's
// workers may still be writing to the project.
const CLEARED_WARNING = 'Before the user chooses, warn them that Nightshift checks only the workers the run recorded: a command the earlier session started in some other way may still be running and writing to the project.';

// The SessionStart notice after `/clear` on Claude Code (commitment 12): the project's run is marked running and its owner is an earlier
// session of the process that this hook observed, so this window's earlier session owns the run.
function clearedNotice(state, input, root) {
  if (!state || state.status !== 'running' || state.controller.host !== 'claude' || !input.ownerProcess) return null;
  const claimed = state.controllerClaim?.process;
  if (!claimed || claimed.pid !== input.ownerProcess.pid || claimed.created !== input.ownerProcess.created) return null;
  const report = clearedReport(reportNotice(state, root));
  const context = `Nightshift run ${state.id} is still running and is owned by this window's earlier session ${state.controller.session}. Return to that session with /resume, or take the run over in this session: ask the user, then adopt it with the previous controller ${JSON.stringify(state.controller)}, or close it through the administrative close.${report.context} ${CLEARED_WARNING}`;
  const message = `Nightshift run ${state.id} is still running and belongs to this window's earlier session ${state.controller.session}.${report.message} To return to that session, use /resume.`;

  return { context, message };
}

// The model reads the notice as context and may not mention it, so the user also gets a short message of their own.
function clearedStart(state, input, root, bindingText) {
  const notice = clearedNotice(state, input, root);
  if (!notice) return sessionStartContext(bindingText);

  return { ...sessionStartContext([bindingText, notice.context].join('\n')), systemMessage: notice.message };
}

async function main() {
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 4 * 1024 * 1024) throw new Error('Hook input exceeds its limit');
  }
  const parsed = JSON.parse(input);
  const host = process.argv[2];
  const output = await require('../releases/notice').handleNotice(parsed, host);
  process.stdout.write(JSON.stringify(output) + '\n');
}

if (require.main === module) {
  main().catch(() => {
    // A failed state check is not permission to announce completion.
    process.stdout.write(JSON.stringify({}) + '\n');
    process.exitCode = 0;
  });
}

module.exports = { handleHook, projectRoot, yieldMessage };
