'use strict';

const { requireCondition } = require('./errors');

function recordKind(state) {
  const kind = state.kind === undefined ? 'delivery' : state.kind;
  requireCondition(kind === 'delivery' || kind === 'review', 'unsupported-record-kind', 'Runtime state must identify delivery or review ownership');
  return kind;
}

function isReviewContext(state) { return recordKind(state) === 'review'; }

function requireDelivery(state, action) {
  requireCondition(!isReviewContext(state), 'delivery-required', `${action} applies to a handed-over delivery run, not a standalone review context`);
}

// The sessions of the current and former controllers, none of which can review this record independently.
function forbiddenReviewSessions(state) {
  return new Set([state.controller.session, ...(state.adoptions ?? []).map(item => item.previousController.session)]);
}

module.exports = { forbiddenReviewSessions, recordKind, isReviewContext, requireDelivery };
