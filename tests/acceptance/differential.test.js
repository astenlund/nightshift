'use strict';

// Acceptance evidence, "A differential test": the same delivery sequence runs against 3.3.58 and the candidate on each host, and any
// difference in statuses, refusals, conditions or reports fails unless intended-differences.json lists it with the user's approval.

const assert = require('node:assert/strict');
const test = require('node:test');
const { builds, requireTranscript, runScenario, workFolder } = require('./builds');
const { differences } = require('./harness/compare');
const intended = require('./intended-differences.json');

const SCENARIO = { module: 'scenarios/delivery.cjs', name: 'delivery' };

test('the comparison reports a changed step and an entry whose values do not match does not hide it', () => {
  const step = (ok, code) => ({ step: 'advance', ok, ...(code ? { code } : {}), fields: { conditions: [{ code: 'held', subject: 'run' }] } });
  const baseline = { steps: [step(false, 'review-required')] };
  const candidate = { steps: [step(true)] };
  const found = differences('codex', baseline, candidate, []);
  assert.deepEqual(found.map(item => item.path).sort(), ['code', 'ok']);
  const unapproved = { kind: 'value', host: 'codex', step: 'advance', path: '', baseline: baseline.steps[0], candidate: candidate.steps[0], approved: false };
  assert.equal(differences('codex', baseline, candidate, [unapproved]).length, 2, 'an unapproved entry covers nothing');
  const wrongValue = { ...unapproved, approved: true, candidate: { ok: false, code: 'other' } };
  assert.equal(differences('codex', baseline, candidate, [wrongValue]).length, 2, 'an entry covers only the values it states');
  const { step: _label, ...left } = baseline.steps[0];
  const { step: _other, ...right } = candidate.steps[0];
  assert.deepEqual(differences('codex', baseline, candidate, [{ ...unapproved, approved: true, baseline: left, candidate: right }]), []);
  const otherValue = differences('codex', baseline, candidate, [{ ...unapproved, approved: true, baseline: left, candidate: { ok: false, code: 'other' } }]);
  assert.ok(otherValue.some(item => item.reason === 'disallowed by an approved entry' && item.path === ''), 'an entry whose baseline matches reports a candidate value that it does not allow');
  const dropped = { kind: 'dropped-condition', host: '*', step: '*', code: 'held', approved: true };
  const kept = { steps: [{ ...baseline.steps[0], fields: { conditions: [] } }] };
  assert.deepEqual(differences('codex', baseline, kept, [dropped]).filter(item => item.path.startsWith('fields')), []);
  assert.ok(differences('codex', kept, baseline, [dropped]).some(item => item.path === 'fields.conditions.0.code'), 'a condition the candidate still raises differs');
  const list = { steps: [{ step: 'ready', ok: true, fields: { records: [{ status: 'complete' }] } }] };
  const keyedByIndex = { steps: [{ step: 'ready', ok: true, fields: { records: { 0: { status: 'complete' } } } }] };
  assert.deepEqual(differences('codex', list, keyedByIndex, []).map(item => item.path), ['fields.records<container>'], 'an array that became an object keyed by its indices differs');
  const run = id => `<id:${id}>`;
  const status = (own, continued) => ({ steps: [{ step: 'status', ok: true, fields: { id: run(own), continuation: { runId: run(continued) } } }] });
  assert.deepEqual(differences('codex', status('aaaa', 'aaaa'), status('bbbb', 'bbbb'), []), [], 'two builds whose own identities differ but refer alike do not differ');
  // Numbering runs in sorted key order, so the difference shows at whichever of the two fields is numbered second.
  assert.deepEqual(differences('codex', status('aaaa', 'aaaa'), status('bbbb', 'cccc'), []).map(item => item.path), ['fields.id'], 'a continuation that names another run than its status differs');
  const created = (first, second) => ({ steps: [{ step: 'handover', ok: true, fields: Object.fromEntries([first, second]) }] });
  const runId = ['id', run('aaaa')];
  const handoverId = ['acceptance', { handoverId: run('dddd') }];
  assert.deepEqual(differences('codex', created(runId, handoverId), { steps: [{ step: 'handover', ok: true, fields: Object.fromEntries([['acceptance', { handoverId: run('eeee') }], ['id', run('ffff')]]) }] }, []), [], 'the order in which a build prints its fields does not change the numbering');
  const added = { kind: 'value', host: '*', step: '*', path: 'fields.evidence', baseline: '<absent>', candidate: { state: 'new', event: run('0000') }, approved: true };
  const plain = { steps: [{ step: 'status', ok: true, fields: { id: run('aaaa') } }] };
  const withEvidence = extra => ({ steps: [{ step: 'status', ok: true, fields: { evidence: { state: 'new', event: run('0000'), ...extra }, id: run('bbbb') } }] });
  assert.deepEqual(differences('codex', plain, withEvidence({}), [added]), [], 'an approved field that carries an identity of its own shifts no other number');
  assert.ok(differences('codex', plain, withEvidence({ more: true }), [added]).length > 0, 'an approved entry does not hide a field that the candidate adds inside the covered path');
  const unchanged = differences('codex', plain, plain, [added]);
  assert.deepEqual(unchanged.map(item => [item.step, item.path, item.reason]), [['status', 'fields.evidence', 'disallowed by an approved entry']], 'an approved change that the candidate does not make is reported');
  const action = { steps: [{ step: 'continuation', ok: true }] };
  const refusedAction = { kind: 'value', host: 'claude', step: 'continuation', path: '', baseline: { ok: true }, candidate: { ok: false, code: 'invalid-request' }, approved: true };
  assert.equal(differences('claude', action, action, [refusedAction]).length, 1, 'an approved entry for a whole step whose candidate kept the baseline is reported');
  const allowed = { ...refusedAction, candidateAnyOf: [{ ok: true }, { ok: false, code: 'invalid-request' }] };
  assert.deepEqual(differences('claude', action, action, [allowed]), [], 'an entry that lists the baseline among its candidate values only permits the change');
  // A kept field that names each build's own run, as the hook-integration observation does, counts as kept although the raw ids differ.
  const healthy = own => ({ steps: [{ step: 'status', ok: true, fields: { id: run(own), hookIntegration: { verified: true, status: 'healthy', runId: run(own) } } }] });
  const removed = { kind: 'value', host: '*', step: '*', path: 'fields.hookIntegration', baselineIncludesAnyOf: [{ verified: true, status: 'healthy' }], candidate: '<absent>', approved: true };
  assert.deepEqual(differences('codex', healthy('aaaa'), healthy('bbbb'), [removed]).map(item => [item.path, item.reason]), [['fields.hookIntegration', 'disallowed by an approved entry']], 'a kept field that names the candidate\'s own run is reported');
  const { hookIntegration: _gone, ...withoutIntegration } = healthy('bbbb').steps[0].fields;
  assert.deepEqual(differences('codex', healthy('aaaa'), { steps: [{ step: 'status', ok: true, fields: withoutIntegration }] }, [removed]), [], 'the removal that the entry requires is accepted');
  // An approved addition that carries an identity of its own, beside a kept field that another approved entry removes: the addition
  // shifts the candidate's numbering, and the removal entry still reports the field that the candidate kept.
  const keptWithAddition = { steps: [{ step: 'status', ok: true, fields: { evidence: { state: 'new', event: run('0000') }, hookIntegration: { verified: true, status: 'healthy', runId: run('bbbb') }, id: run('bbbb') } }] };
  assert.deepEqual(differences('codex', healthy('aaaa'), keptWithAddition, [removed, added]).map(item => [item.path, item.reason]), [['fields.hookIntegration', 'disallowed by an approved entry']], 'an approved addition does not hide a field that another approved entry removes');
  const removedWithAddition = { steps: [{ step: 'status', ok: true, fields: { evidence: { state: 'new', event: run('0000') }, id: run('bbbb') } }] };
  assert.deepEqual(differences('codex', healthy('aaaa'), removedWithAddition, [removed, added]), [], 'the addition and the removal together are accepted');
  const scopedToBriefs = { ...added, whereBaselineHas: 'fields.id' };
  const refusal = { steps: [{ step: 'advance', ok: false, code: 'held', fields: { conditions: [] } }] };
  assert.deepEqual(differences('codex', refusal, refusal, [scopedToBriefs]), [], 'an entry applies only where the baseline holds its whereBaselineHas path');
  assert.equal(differences('codex', plain, plain, [scopedToBriefs]).length, 1, 'an entry still requires its change where the baseline holds that path');
});

test('an added way is required beside every resume and allowed nowhere else', () => {
  const resume = id => ({ operation: 'dispatch', fields: { review: { kind: 'code', resume: `<id:${id}>` } } });
  const fresh = { operation: 'dispatch', fields: { review: { kind: 'code' } } };
  const check = { operation: 'check', fields: {} };
  const status = (...conditions) => ({ steps: [{ step: 'status', ok: true, fields: { conditions: conditions.map(ways => ({ code: 'held', ways })) } }] });
  const entry = { id: 'fresh-way', kind: 'added-way', host: '*', step: 'status', way: fresh, approved: true };
  const baseline = status([check, resume('aaaa')], [check]);
  const found = candidate => differences('codex', baseline, candidate, [entry]);
  assert.deepEqual(found(status([check, resume('bbbb'), fresh], [check])), [], 'the added way beside the resume is accepted');
  assert.deepEqual(found(status([check, resume('bbbb')], [check])).map(item => [item.path, item.reason]), [['fields.conditions.0.ways.2', 'disallowed by an approved entry']], 'a condition that lacks the way is reported');
  assert.ok(found(status([check, resume('bbbb'), fresh], [check, fresh])).some(item => item.path.startsWith('fields.conditions.1.ways.1')), 'the way in a condition without a resume differs');
  assert.ok(found(status([check, resume('bbbb'), fresh, fresh], [check])).some(item => item.path.startsWith('fields.conditions.0.ways.2')), 'a second copy of the way differs');
  const otherKind = { operation: 'dispatch', fields: { review: { kind: 'docs' } } };
  assert.ok(found(status([check, resume('bbbb'), otherKind], [check])).some(item => item.reason === 'disallowed by an approved entry'), 'another way in its place is reported');
});

test('an entry can state which record the candidate names', () => {
  const steps = (first, later) => ({ steps: [{ step: 'review', ok: true, fields: { request: `<id:${first}>` } }, { step: 'closure', ok: true, fields: { request: `<id:${later}>` } }] });
  const entry = { id: 'names-first', kind: 'value', host: '*', step: 'closure', path: 'fields', baselineIncludesAnyOf: [{}], candidate: { request: '<record-at:review:fields.request>' }, approved: true };
  const baseline = steps('aaaa', 'bbbb');
  assert.deepEqual(differences('codex', baseline, steps('cccc', 'cccc'), [entry]), [], 'the candidate names the record of the earlier step');
  assert.deepEqual(differences('codex', baseline, steps('cccc', 'dddd'), [entry]).filter(item => item.entry === 'names-first').map(item => item.reason), ['disallowed by an approved entry'], 'another record is reported');
});

for (const host of ['codex', 'claude']) {
  test(`the delivery sequence on ${host} differs from 3.3.58 only as the approved list says`, async t => {
    const work = workFolder(t, `differential-${host}`);
    const [baseline, candidate] = await Promise.all([runScenario(builds.baseline(), SCENARIO, work, { host }), runScenario(builds.candidate(), SCENARIO, work, { host })]);
    const reference = requireTranscript(baseline);
    assert.ok(candidate.transcript, `the candidate printed no transcript (exit ${candidate.code}): ${candidate.stderr}`);
    const found = differences(host, reference, candidate.transcript, intended.differences);
    assert.deepEqual(found, [], `Differences that no approved entry of intended-differences.json covers:\n${JSON.stringify(found, null, 2)}`);
    // Every drafted value or added-way entry for this host, approved and compared with the baseline itself, must report the baseline's value as
    // disallowed, unless it lists the baseline's value among its candidate values. The second copy of the baseline gives every identity
    // another value, as an independent run of the same build would, so the check also covers fields that name a build's own run. This
    // shows that the baseline values of each entry that requires a change match the 3.3.58 transcript at one step at least, and that a
    // candidate which keeps 3.3.58's behavior there cannot pass that entry.
    const drafted = intended.differences.filter(entry => ['value', 'added-way'].includes(entry.kind) && [host, '*'].includes(entry.host)).map(entry => ({ ...entry, approved: true }));
    const permitting = drafted.filter(entry => 'baseline' in entry && (entry.candidateAnyOf ?? [entry.candidate]).some(value => JSON.stringify(value) === JSON.stringify(entry.baseline)));
    const independent = JSON.parse(JSON.stringify(reference).replace(/<(id|short-id):([0-9a-f_]+)>/g, (_tag, kind, value) => `<${kind}:${[...value].reverse().join('')}_0>`));
    const reported = new Set(differences(host, reference, independent, drafted).filter(item => item.reason === 'disallowed by an approved entry').map(item => item.entry));
    assert.deepEqual([...reported].sort(), drafted.filter(entry => !permitting.includes(entry)).map(entry => entry.id).sort(), 'every drafted change is required where 3.3.58 shows its baseline');
  });
}
