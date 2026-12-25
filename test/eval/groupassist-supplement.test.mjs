import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseSupplement, compareDecoys, supplementRankings } from '../../eval/ann/groupassist-supplement.mjs';

test('Supplementation preserves seed results, rejects future IDs, and deduplicates within budget', () => {
  const allowed = Array.from({ length: 25 }, (_, i) => i + 1);
  const ranked = [6, 11, 18, 1, 2, 3, 4, 5, 21, 22];
  const terms = new Map([...allowed, 26].map(id => [id, new Set([6, 25, 26].includes(id) ? ['rare'] : ['common'])]));
  const scores = new Map([...allowed, 26].map(id => [id, id === 7 ? 0.4 : 0.8]));
  const result = supplementRankings({ allowed, ranked, scores, terms, minCosine: 0.5 })[10];
  for (const ids of Object.values(result)) {
    assert.deepEqual(ids.slice(0, 5), ranked.slice(0, 5));
    assert.equal(new Set(ids).size, 10);
    assert.ok(ids.every(id => allowed.includes(id)));
  }
  assert.equal(result.terms2[5], 25);
  assert.ok(!result.near4.includes(7));
});

test('Development selection can decline supplementation when coverage regresses', () => {
  const baseline = { hit: 10, macroRecall: 0.4, allMulti: 1 };
  const near2 = { hit: 9, macroRecall: 0.5, allMulti: 2 };
  const terms2 = { hit: 10, macroRecall: 0.5, allMulti: 2 };
  assert.equal(chooseSupplement({ baseline, near2, near4: baseline, terms2: baseline, terms4: baseline }), 'baseline');
  assert.equal(chooseSupplement({ baseline, near2, near4: baseline, terms2, terms4: terms2 }), 'terms2');
});

test('No-answer scoring distinguishes newly exposed cases from replacement decoys', () => {
  const row = (baseline, near2) => ({ decoys: [2, 3], rankings: { 20: { baseline, near2 } } });
  const counts = compareDecoys([row([1], [1, 2]), row([1, 2], [1, 3]), row([2], [1]), row([1], [1])], 20, 'near2');
  assert.deepEqual(counts, { questions: 4, baselineClean: 2, baselineWithDecoy: 2, withDecoy: 2,
    contaminatedClean: 1, cleared: 1, addedDecoyQuestions: 2, nonempty: 4 });
});
