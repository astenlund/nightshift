'use strict';

// Acceptance evidence, "No lockout" (commitments 5 and 7). These cases failed on 3.3.58 until the cut landed in 4.0.0, except where a case notes that
// 3.3.58 already behaves as v4 must.

const assert = require('node:assert/strict');
const test = require('node:test');
const { candidateFacts, expected } = require('./builds');

const MODULE = 'scenarios/no-lockout.cjs';
const LIMIT = 64 * 1024 * 1024;

test('a store with many settled records hands over without reading the evidence of any record that was already judged', async t => {
  const facts = await candidateFacts(t, MODULE, 'manySettled');
  // A trace that captured no statement shows broken plumbing, not a handover without evidence reads, which v4 may well make.
  for (const [label, traced] of [['earlier', facts.earlier], ['later', facts.later]]) {
    assert.ok(traced.statements > 0, `SETUP: the trace of the ${label} handover captured no SQL statement`);
  }
  assert.equal(facts.earlier.outcome.ok, true, expected('the earlier handover proceeds', facts.earlier));
  assert.equal(facts.later.outcome.ok, true, expected('the later handover proceeds', facts.later));
  for (const [label, traced] of [['earlier', facts.earlier], ['later', facts.later]]) {
    assert.deepEqual({ earlierRead: traced.earlierRead, scans: traced.scans }, { earlierRead: [], scans: 0 }, expected(`the ${label} handover reads no evidence that settled records stored before it`, traced));
  }
});

// A stopped delivery was never judged at completion, so the administrative close must judge it. Its two current check snapshots are
// both needed, and only the older one is over 64 MiB, so naming exactly that one as lost shows that the close examined each body's size or
// availability, whether by its identity or through one query over the run's bodies. The intact case shows that the close names nothing
// when nothing is lost, so a close that names bodies without examining them fails one of the two. The trace's largeReached, which
// counts only a lookup by identity, is kept for the reader of a failure and is not required.
test('a stopped delivery with one of two needed bodies over 64 MiB is closed, the closed record names exactly that body, and a handover follows', async t => {
  const facts = await candidateFacts(t, MODULE, 'largeStopped');
  assert.ok(facts.largest > LIMIT, `SETUP: the fixture stored no body over 64 MiB (${facts.largest})`);
  assert.equal(facts.unitIntact, true, 'SETUP: the large body is not valid JSON under the digest of its bytes, so the case would test damage, not size');
  assert.equal(facts.close.close?.ok, true, expected('the administrative close settles a record whose evidence is too large to read', facts.close));
  assert.deepEqual(facts.close.lost, [facts.snapshots.unit], expected(`the closed record names exactly the large evidence ${facts.snapshots.unit} as lost`, facts));
  assert.equal(facts.handover.ok, true, expected('a handover follows the close', facts.handover));
});

test('a stopped delivery whose evidence is intact is closed and the closed record names no lost evidence (3.3.58 already does)', async t => {
  const facts = await candidateFacts(t, MODULE, 'intactStopped');
  assert.ok(facts.largest <= LIMIT, `SETUP: the intact fixture holds a body over 64 MiB (${facts.largest})`);
  assert.equal(facts.close.close?.ok, true, expected('the administrative close settles the intact stopped record', facts.close));
  assert.deepEqual(facts.close.lost ?? [], [], expected('the closed record names no lost evidence', facts));
  assert.equal(facts.handover.ok, true, expected('a handover follows the close', facts.handover));
});

test('a completed delivery with a superseded body over 64 MiB, which no judgment needs, still hands over', async t => {
  const facts = await candidateFacts(t, MODULE, 'largeSuperseded');
  assert.ok(facts.largest > LIMIT, `SETUP: the fixture stored no body over 64 MiB (${facts.largest})`);
  assert.equal(facts.largeIntact, true, 'SETUP: the large body is not valid JSON under the digest of its bytes, so the case would test damage, not size');
  assert.equal(facts.largeReached, false, expected('no judgment looks up the superseded large body by its identity', facts));
  assert.equal(facts.scans, 0, expected('no judgment scans the evidence bodies, which would reach the superseded large body too', facts));
  assert.equal(facts.handover.ok, true, expected('a body that no judgment reads never blocks the next handover', facts.handover));
});

test('a delivery with lost evidence can be closed, the closed record names the loss, and a handover follows', async t => {
  const facts = await candidateFacts(t, MODULE, 'lostEvidence');
  assert.equal(facts.close.close?.ok, true, expected('the administrative close settles a record whose evidence was lost', facts.close));
  assert.deepEqual(facts.close.lost, [facts.lostId], expected(`the closed record names exactly the lost evidence ${facts.lostId}`, facts.close));
  assert.equal(facts.handover.ok, true, expected('a handover follows the close', facts.handover));
});
