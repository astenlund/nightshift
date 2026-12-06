#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { RunStore } = require('./store');
const { obligationBrief, reportNotice, transition } = require('./lifecycle');
const { exhaustedLimit } = require('./limits');

function projectRoot(cwd) {
  let current = path.resolve(cwd);
  while (true) {
    if (fs.existsSync(path.join(current, '.git')) || fs.existsSync(path.join(current, '.nightshift'))) return current;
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

// The message with which Stop lets a turn end, or null while the run has work that its controller can do, which draws a reminder. The
// Stop handler and the store's recheck inside the reminder transaction both read it, so the two cannot disagree.
function yieldMessage(brief) {
  const quiet = brief.next.length === 0 && brief.workers.length === 0;
  const idle = quiet && !brief.finalReconciliationPending;
  const closingDue = brief.closing.ready && brief.closing.stage !== 'complete';
  const userBlockersOnly = brief.blockers.every(entry => entry.blocker.kind === 'user-decision');
  // A conversational pause: the only way forward is an answer from the user, so ask instead of closing first.
  const decisions = idle && userBlockersOnly && brief.blockers.length > 0;
  // The morning report ends on its triage question, so follow-ups that await the user's disposition are a wait on the user as well,
  // whether or not the reply that records delivery has arrived. With none left, the remaining closing work is the controller's again.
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

function reminderEligible(state, root) {
  if (state.status !== 'running' || !state.handover || exhaustedLimit(state)) return false;
  // The recheck runs inside the reminder transaction and reads no conditions, so it derives none.
  return yieldMessage(obligationBrief(state, root, { verifyFreshness: false, conditions: false })) === null;
}

function handleHook(input) {
  if (!input.cwd || !input.session_id) return {};
  const starting = input.hook_event_name === 'SessionStart';
  const bindingText = `Nightshift session binding: ${input.session_id}. Use this actual session identity when starting an explicitly authorized Nightshift run.`;
  const sessionBinding = starting ? sessionStartContext(bindingText) : {};
  const root = projectRoot(input.cwd);
  if (!root || !fs.existsSync(path.join(root, '.nightshift/runs/state.sqlite'))) return sessionBinding;
  const store = new RunStore(root);
  let ownerKnown = false;
  try {
    if (input.hook_event_name === 'Stop') {
      const row = store.db.prepare('SELECT r.state FROM runs r JOIN active a ON a.id=r.id WHERE a.singleton=1').get();
      if (row) {
        const candidate = JSON.parse(row.state);
        ownerKnown = candidate.root === store.root && (candidate.kind ?? 'delivery') === 'delivery' && candidate.controller?.session === input.session_id;
      }
    }
    const state = store.read(undefined, { hydrate: false });
    if (!state || state.controller.session !== input.session_id) return sessionBinding;
    ownerKnown = true;
    // Nothing else is restored for a finished run; reportNotice owes no notice for a closed one, so SessionStart gives the binding only.
    if (['complete', 'stopped', 'closed'].includes(state.status)) return starting ? sessionStartContext(withReportNotice(bindingText, reportNotice(state, root))) : sessionBinding;
    const exhausted = exhaustedLimit(state);
    if (exhausted) {
      store.update(state.controller, state.revision, 'limit-reached', current => transition(current, { action: 'stop', kind: 'resource-limit', reason: exhausted }));
      return { continue: false, stopReason: exhausted };
    }
    if (input.hook_event_name === 'Interrupt') {
      store.update(state.controller, state.revision, 'user-interrupt', current => transition(current, { action: 'stop', kind: 'user-stop', reason: 'The host reported an explicit user interruption' }));
      return {};
    }
    const brief = conditions => obligationBrief(state, root, { verifyFreshness: false, conditions });
    if (input.hook_event_name === 'Stop') {
      const protectedRun = Boolean(state.handover);
      if (!protectedRun) return {};
      // Whether the turn may end reads no conditions; only the continuation the reminder returns carries them.
      const message = yieldMessage(brief(false));
      if (message !== null) return { systemMessage: message };
      const result = store.remind(state.controller, state.revision, current => reminderEligible(current, root));
      if (!result.issued) {
        if (result.reason === 'ineligible') return {};
        const reason = result.reason === 'exhausted' ? 'Nightshift continuation made no recorded progress after three reminders.' : `Nightshift automatic continuation accounting is unavailable (${result.diagnostic}).`;
        return { continue: false, stopReason: `${reason} Work remains incomplete. Reconcile the saved state and continuation failure before resumption.` };
      }
      const reminded = result.state;
      // The reminder write advances the revision, so the resumed controller's brief is built from the state it wrote.
      return { decision: 'block', reason: continuationContext(obligationBrief(reminded, root, { verifyFreshness: false })) };
    }
    if (starting) return sessionStartContext(withReportNotice(continuationContext(brief(true)), reportNotice(state, root)));
    if (input.hook_event_name === 'PreCompact') return { systemMessage: 'Nightshift saved state is authoritative for outstanding commitments, findings, evidence and ownership. Reconcile it after compaction.' };
    return {};
  } catch (error) {
    if (ownerKnown && input.hook_event_name === 'Stop') return { continue: false, stopReason: `Nightshift automatic continuation accounting could not be established (${error.code ?? 'state-unavailable'}). Work remains incomplete; reconcile the saved state before resumption.` };
    throw error;
  } finally { store.close(); }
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
  main().catch(error => {
    // A failed state check is not permission to announce completion.
    process.stdout.write(JSON.stringify({}) + '\n');
    process.exitCode = 0;
  });
}

module.exports = { handleHook, projectRoot };
