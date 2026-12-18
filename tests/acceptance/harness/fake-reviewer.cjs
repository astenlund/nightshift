'use strict';

// Stands in for a model host in a review dispatch, as the runtime review tests' mock agent does. It reads the request record beside
// its attempt folder and answers with a complete report. A lead closes every finding pending closure, and a skeptic confirms every
// finding assigned to it. A scenario that wants a lead to raise findings lists them in the plan file that ACCEPTANCE_REVIEWER_PLAN
// names: each entry is {kind, findings}, and the first unused entry whose kind matches a fresh lead dispatch supplies its findings.
// Like the real hosts, it calls the dispatch's onProcess and onSession callbacks before it answers.

const fs = require('node:fs');
const path = require('node:path');

function planned(kind) {
  const file = process.env.ACCEPTANCE_REVIEWER_PLAN;
  if (!file || !fs.existsSync(file)) return [];
  const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
  const entry = plan.find(item => !item.used && item.kind === kind);
  if (!entry) return [];
  entry.used = true;
  fs.writeFileSync(file, JSON.stringify(plan) + '\n');

  return entry.findings;
}

function report(request) {
  const coverage = request.dimensions.map(dimension => ({ dimension, evidence: 'The fake reviewer assessed the concrete change' }));
  const common = { requestId: request.id, status: 'complete', coverage, probes: [], summary: 'Fake reviewer assessment', toolFailure: '' };
  if (request.kind === 'skeptic') {
    const findings = request.findings.map(finding => ({ id: finding.id, verdict: 'confirmed', evidence: 'The fake skeptic reproduced the claim', value: 'The claim holds', repairProposal: 'Correct the value the claim names', surfaces: [] }));

    return { ...common, findings };
  }
  const continued = Boolean(request.continues) && !request.dialogue;
  const closures = continued ? request.pendingClosures.map(finding => ({ id: finding.id, closed: true, evidence: 'The repair resolves the finding' })) : [];

  return { ...common, findings: continued ? [] : planned(request.kind), closures, positions: [], applicability: [] };
}

let sessions = 0;

function fakeReviewer(options) {
  fs.mkdirSync(options.artifacts, { recursive: true });
  const request = JSON.parse(fs.readFileSync(path.join(options.artifacts, '..', 'request.json'), 'utf8'));
  const output = report(request);
  // A resumed attempt continues the session it was asked to resume; a fresh one gets a session of its own.
  const session = options.session ?? `fake-reviewer-${request.id}-${++sessions}`;
  // The real hosts report the process they launched and then the session that the host's first event names, so the runtime's handling
  // of both reports is exercised. This process stands in for the launched one, since it is alive while the dispatch runs.
  options.onProcess?.(process.pid);
  options.onSession?.(session);
  const events = options.host === 'codex'
    ? [{ id: 2, result: { thread: { id: session }, model: options.model } }, { method: 'item/completed', params: { threadId: session, item: { type: 'agentMessage', text: JSON.stringify(output) } } }, { method: 'turn/completed', params: { threadId: session, turn: { status: 'completed' } } }]
    : [{ type: 'assistant', session_id: session, message: { model: options.model, content: [] } }, { type: 'result', session_id: session, subtype: 'success', is_error: false, structured_output: output }];
  fs.writeFileSync(path.join(options.artifacts, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n');

  return { host: options.host, model: options.model, effort: options.effort, session, attributionVerified: true, status: 'complete', output, tokens: 0 };
}

module.exports = { fakeReviewer };
