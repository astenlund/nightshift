'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { COUNTERPART, LEAD, finding, fixture, raise, raiseAndRepair } = require('./fixtures/review-run');

// Sends a dispatch that must be refused, and establishes that the refusal reserved no worker, started no model and left the run as it was.
async function refusedDispatch(f, review) {
  const before = f.store.read();
  const calls = [];
  const refusal = await f.dispatch(review, { calls }).then(() => null, error => error);
  assert.equal(calls.length, 0);
  assert.deepEqual(f.store.read(), before);

  return { code: refusal?.code, message: refusal?.message };
}

const implement = (f, id) => f.act({ action: 'dispose', findingId: id, disposition: 'implement', reason: 'Required outcome', obligation: { classification: 'required', basis: 'The accepted outcome' } });

for (const kind of [undefined, 'code', 'docs']) {
  test(`a ${kind ?? 'default'} dispatch that carries review.findings is refused before any worker or model, naming the kind`, async t => {
    // Arrange
    const f = fixture(t);

    // Act
    const refusal = await refusedDispatch(f, { kind, candidates: [LEAD], findings: [finding('boundary')] });

    // Assert
    assert.equal(refusal.code, 'unexpected-findings');
    assert.match(refusal.message, new RegExp(`a ${kind ?? 'code'} dispatch does not read it`));
  });
}

test('a skeptic dispatch without assigned findings is refused before any worker or model', async t => {
  // Arrange
  const f = fixture(t);

  // Act
  const absent = await refusedDispatch(f, { kind: 'skeptic', candidates: [COUNTERPART] });
  const empty = await refusedDispatch(f, { kind: 'skeptic', candidates: [COUNTERPART], findings: [] });

  // Assert
  for (const refusal of [absent, empty]) {
    assert.equal(refusal.code, 'invalid-skeptic-assignment');
    assert.match(refusal.message, /needs at least one assigned finding/);
  }
});

test('a skeptic dispatch names every assigned id that the task does not hold, and only those', async t => {
  // Arrange: the task holds one finding; a local id and an invented id are no finding of it.
  const f = fixture(t);
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [finding('boundary')] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const [held] = f.task().findings;

  // Act
  const refusal = await refusedDispatch(f, { kind: 'skeptic', candidates: [COUNTERPART], findings: [held, { ...held, id: 'boundary' }, { ...held, id: 'invented' }] });

  // Assert
  assert.equal(refusal.code, 'unknown-finding');
  assert.match(refusal.message, /assigned ids: boundary, invented\. /);
  assert.ok(!refusal.message.includes(held.id));
});

test('a dialogue turn of a skeptic names every id that the task does not hold, and only those', async t => {
  // Arrange: the skeptic has validated the one finding that the task holds.
  const f = fixture(t);
  const { skeptic, findings: [held] } = await raise(f);
  const dialogue = { findingIds: [held.id, 'boundary', 'invented'], message: 'Confirm your verdict' };

  // Act
  const refusal = await refusedDispatch(f, { kind: 'skeptic', resume: skeptic.receipt.requestId, dialogue });

  // Assert
  assert.equal(refusal.code, 'unknown-finding');
  assert.match(refusal.message, /holds none with these ids: boundary, invented$/);
});

test('a resume of a finished reviewer that owes nothing is refused, and says so', async t => {
  // Arrange: a complete report without findings.
  const f = fixture(t);
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });

  // Act
  const refusal = await refusedDispatch(f, { kind: 'code', resume: lead.receipt.requestId });

  // Assert
  assert.equal(refusal.code, 'nothing-to-answer');
  assert.match(refusal.message, /owes no check of a repair/);
});

test('a resume sent before the repair is recorded says which repair to record, and runs once it is', async t => {
  // Arrange: the finding is to be implemented and the file is edited, but no repair is recorded.
  const f = fixture(t);
  const { lead, findings: [raised] } = await raise(f);
  await implement(f, raised.id);
  const resume = { kind: 'code', resume: lead.receipt.requestId };

  // Act
  const refusal = await refusedDispatch(f, resume);
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: [raised.id] });
  const admitted = await f.dispatch(resume);

  // Assert
  assert.equal(refusal.code, 'nothing-to-answer');
  assert.ok(refusal.message.includes(`record the repair of ${raised.id} with repair first`), refusal.message);
  assert.equal(admitted.receipt.continues.purpose, 'repairs');
});

test('a reviewer whose repairs are all answered is not resumed again', async t => {
  // Arrange
  const f = fixture(t);
  const { lead } = await raiseAndRepair(f);
  const answered = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId });
  await f.act({ action: 'review', receipt: f.receipt(answered) });

  // Act
  const refusal = await refusedDispatch(f, { kind: 'code', resume: answered.receipt.requestId });

  // Assert
  assert.equal(refusal.code, 'nothing-to-answer');
  assert.match(refusal.message, /owes no check of a repair/);
});

test('a reviewer with an unfinished report is resumed, also after a dialogue turn', async t => {
  // Arrange: an incomplete report that raised a finding, then a complete dialogue reply on the same session.
  const f = fixture(t);
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { status: 'incomplete', findings: [finding('boundary')] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const [raised] = f.task().findings;
  const reply = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId, dialogue: { findingIds: [raised.id], message: 'Does the boundary hold?' } });

  // Act
  const resumed = await f.dispatch({ kind: 'code', resume: reply.receipt.requestId });

  // Assert
  assert.equal(reply.receipt.status, 'complete');
  assert.equal(resumed.receipt.status, 'complete');
});

test('a finished reviewer is resumed for a finding whose file changed, and for a dialogue turn', async t => {
  // Arrange: a finding that names the file it concerns, which has no verdict yet.
  const f = fixture(t);
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [{ ...finding('boundary'), surfaces: [{ path: 'subject.txt', location: '', evidence: 'The line' }] }] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const [raised] = f.task().findings;

  // Act
  const reply = await f.dispatch({ kind: 'code', resume: lead.receipt.requestId, dialogue: { findingIds: [raised.id], message: 'Does the boundary hold?' } });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'edited before the verdict\r\n');
  const calls = [];
  await f.dispatch({ kind: 'code', resume: reply.receipt.requestId }, { calls, closures: [{ id: raised.id, closed: true, evidence: 'The edit removed it' }] });

  // Assert
  assert.equal(reply.receipt.positions.length, 1);
  assert.equal(calls.length, 1);
});
