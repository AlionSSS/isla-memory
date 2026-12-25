import assert from 'node:assert/strict';
import { test } from 'node:test';
import { batchSize, counterfactualCases, scoreCounterfactual, supports } from '../../eval/ann/groupassist-counterfactual-cases.mjs';

test('Counterfactual pairs are balanced, separated into different batches, and frozen deterministically', () => {
  const cases = counterfactualCases();
  assert.deepEqual(cases, counterfactualCases());
  assert.equal(cases.length, 56);
  assert.equal(new Set(cases.map(({ task }) => task.id)).size, cases.length);
  const pairs = Map.groupBy(cases, row => row.pairId);
  assert.equal(pairs.size, 28);
  for (let start = 0; start < cases.length; start += batchSize) {
    const batch = cases.slice(start, start + batchSize);
    assert.equal(new Set(batch.map(row => row.pairId)).size, batchSize);
    assert.equal(batch.filter(row => supports(row.label)).length, batchSize / 2);
  }
  for (const members of pairs.values()) {
    const [a, b] = members;
    assert.equal(members.length, 2);
    assert.equal(a.task.question, b.task.question);
    assert.notEqual(supports(a.label), supports(b.label));
    if (a.kind === 'nearbyAnswer') {
      assert.deepEqual(a.task.context, b.task.context);
      assert.notEqual(a.task.candidateTurn, b.task.candidateTurn);
    }
  }
});

test('Pair scoring rejects always-accept and always-reject, and distinguishes a support vote from correct citations', () => {
  const cases = counterfactualCases();
  const allow = scoreCounterfactual(cases, cases.map(() => true));
  assert.deepEqual([allow.kept, allow.falseAccepts, allow.pairsPassed], [28, 28, 0]);
  const block = scoreCounterfactual(cases, cases.map(() => false));
  assert.deepEqual([block.kept, block.falseAccepts, block.pairsPassed], [0, 0, 0]);
  const perfect = scoreCounterfactual(cases, cases);
  assert.deepEqual([perfect.kept, perfect.falseAccepts, perfect.pairsPassed, perfect.labelsAndCitationsCorrect], [28, 0, 28, 56]);
  const withoutContext = cases.map(row => row.label === 'contextual' ? { ...row, evidenceTurns: [row.task.candidateTurn] } : row);
  const broken = scoreCounterfactual(cases, withoutContext);
  assert.deepEqual([broken.pairsPassed, broken.labelsCorrect, broken.labelsAndCitationsCorrect], [28, 56, 48]);
});
