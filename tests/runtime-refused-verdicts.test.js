'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { COUNTERPART, LEAD, finding, fixture, raise, verdict } = require('./fixtures/review-run');

test('review refuses a skeptic receipt by its kind and names validate, also after an unrelated file changed', async t => {
  // Arrange: the finding names its file, so an edit to another file while the skeptic runs leaves the verdict usable.
  const f = fixture(t);
  const surface = { path: 'subject.txt', location: '', evidence: 'The line' };
  const lead = await f.dispatch({ kind: 'code', candidates: [LEAD] }, { findings: [{ ...finding('boundary'), surfaces: [surface] }] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const findings = f.task().findings;
  const edit = { during: () => fs.writeFileSync(path.join(f.root, 'unrelated.txt'), 'written while the skeptic ran\r\n') };
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [COUNTERPART], findings }, { findings: findings.map(item => ({ ...verdict(item.id), surfaces: [{ ...surface, verdict: 'confirmed' }] })), ...edit });

  const before = f.store.read();

  // Act
  const refusal = await f.act({ action: 'review', receipt: f.receipt(skeptic) }).then(() => null, error => error);
  const after = f.store.read();
  await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: findings[0].id });

  // Assert
  assert.equal(refusal?.code, 'wrong-review-kind');
  assert.match(refusal.message, /receipt of a skeptic; record each of its verdicts with validate/);
  assert.deepEqual(after, before);
  assert.equal(f.task().findings[0].validation.verdict, 'confirmed');
});

test('validate says whether findingId is missing or unknown, before it reads the receipt', async t => {
  // Arrange: a receipt that does not exist shows that neither refusal read it.
  const f = fixture(t);
  await raise(f);
  const receipt = '.nightshift/runs/reviews/absent/receipt.json';
  const validate = fields => f.act({ action: 'validate', receipt, ...fields }).then(() => null, error => error);
  const before = f.store.read();

  // Act
  const missing = await validate({});
  const unknown = await validate({ findingId: 'boundary' });

  // Assert
  assert.equal(missing?.code, 'invalid-request');
  assert.match(missing.message, /validate needs findingId/);
  assert.equal(unknown?.code, 'unknown-finding');
  assert.match(unknown.message, /holds no finding with the id boundary/);
  assert.deepEqual(f.store.read(), before);
});
