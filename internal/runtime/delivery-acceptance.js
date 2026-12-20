'use strict';

const { isDeepStrictEqual } = require('node:util');
const { runtimeId } = require('./record-ids');
const { requireCondition } = require('./errors');
const { isFinished } = require('./statuses');

function acceptanceInput(input) {
  if (input.handoverId !== undefined) runtimeId(input.handoverId, 'handoverId');
  return { handoverId: input.handoverId ?? null, controller: input.controller, authority: input.authority, objective: input.objective, tasks: input.tasks, limits: input.limits ?? {}, publication: input.publication ?? { authorized: false }, resources: input.resources ?? null };
}

// Whether a replay presents the resources its record saved. The installed release serves every operation on a finished record, so a
// replay of one may run on a release other than the one that created it; its store, registration and session must still match
// (commitment 16).
function sameReplayResources(record, saved, requested) {
  const binding = value => isFinished(record) && value ? { ...value, identity: null } : value ?? null;
  return isDeepStrictEqual(binding(saved), binding(requested));
}

function replayAcceptance(previous, input) {
  const accepted = acceptanceInput(input);
  if (!previous || accepted.handoverId === null || previous.acceptance?.handoverId !== accepted.handoverId) return false;
  const { resources: savedResources, ...saved } = previous.acceptance;
  const { resources, ...requested } = accepted;
  requireCondition(isDeepStrictEqual(saved, requested) && sameReplayResources(previous, savedResources, resources), 'handover-conflict', 'This handover identity already binds different authority, scope, owner or resources');
  return true;
}

module.exports = { acceptanceInput, replayAcceptance, sameReplayResources };
