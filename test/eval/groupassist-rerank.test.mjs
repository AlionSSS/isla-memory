import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertStageSplitSafety,
  evaluateStage2Gates,
  rerankPoolThread,
  scoreRrf,
  selectMmr,
  summarizeAttributionMapping,
  summarizeNegativeControls,
  summarizeRerankRows,
} from '../../eval/ann/groupassist-rerank.mjs';

test('scoreRrf accumulates weighted reciprocal ranks and prefers lexical tie-break', () => {
  const { scores, ranked } = scoreRrf([
    { ids: [10, 20], weight: 1, isLexical: true },
    { ids: [30, 10], weight: 1, isLexical: false },
  ], 60);
  assert.equal(ranked[0], 10);
  assert.ok(scores.get(10) > scores.get(30));
  assert.equal(scores.get(20), 1 / 62);
  // 20 and 30 tie on 1/61 vs 1/62? No, 30 is 1/61, 20 is 1/62; check exact tie with equal rank
  const tied = scoreRrf([
    { ids: [1], weight: 1, isLexical: true },
    { ids: [2], weight: 1, isLexical: false },
  ], 60);
  assert.deepEqual(tied.ranked, [1, 2]);
});

test('rerankPoolThread uses strictly in-pool neighbors within +/-2 session order positions', () => {
  const orderById = new Map([[100, 0], [101, 1], [105, 2], [200, 10]]);
  const rrfScores = new Map([[100, 0.03], [101, 0.029], [105, 0.01], [200, 0.031]]);
  // 100 and 101 support each other (order distance 1); 105 is at order 2 (distance 1 from 101, 2 from 100);
  // 200 has slightly higher base RRF (0.031) than 100 (0.030) but no in-pool neighbor within +/-2 orders.
  const { ranked, scores } = rerankPoolThread({
    poolIds: [100, 101, 105, 200],
    rrfScores,
    orderById,
    beta: 0.3,
    window: 2,
  });
  assert.equal(ranked[0], 100);
  assert.equal(ranked[1], 101);
  assert.ok(Math.abs(scores.get(100) - (0.03 + 0.3 * 0.029)) < 1e-12);
  assert.equal(scores.get(200), 0.031);
});

test('selectMmr preserves top candidate first and penalizes near-duplicate vectors', () => {
  const vecs = new Map([
    [1, { v: Float32Array.from([1, 0]), norm: 1 }],
    [2, { v: Float32Array.from([0.99, Math.sqrt(1 - 0.99 * 0.99)]), norm: 1 }],
    [3, { v: Float32Array.from([0, 1]), norm: 1 }],
  ]);
  const scores = new Map([[1, 1.0], [2, 0.95], [3, 0.8]]);
  const picked = selectMmr({
    orderedIds: [1, 2, 3],
    scores,
    getVector: id => vecs.get(id),
    lambda: 0.7,
    limit: 2,
  });
  assert.deepEqual(picked, [1, 3]);
});

test('assertStageSplitSafety rejects overlapping holdout groups', () => {
  assert.throws(() => assertStageSplitSafety('stage2-dev', [{ group: 'g1' }, { group: 'g1' }]));
  assert.throws(() => assertStageSplitSafety('stage3', [{ group: 'g2' }], [{ group: 'g2' }]));
});

test('evaluateStage2Gates enforces all 4 Go/No-Go criteria and selects highest macroRecall winner', () => {
  const makeRow = (gold, hitsByArm, difficulty = 'D1') => ({
    difficulty,
    gold,
    arms: hitsByArm,
    rrf30Pool: new Set(gold),
    rrf30PoolRanked: [...new Set([...hitsByArm.rrf30_base, 8, 7, ...gold])],
    pools: Object.fromEntries(Object.keys(hitsByArm).map(a => [a, new Set(gold)])),
  });
  // Build 199 synthetic rows across 9 groups: baseline hits 68, candidate pool_thread hits 76 (macroRecall >= 0.31)
  const mainRows = [];
  const groupedRows = Array.from({ length: 9 }, () => []);
  for (let i = 0; i < 199; i++) {
    const diff = i < 117 ? 'D1' : i < 180 ? 'D2' : 'D3';
    const baseHit = i < 68 || (diff === 'D3' && i < 189);
    const ftsHit = i < 69 && diff !== 'D3';
    const winHit = baseHit || (i >= 68 && i < 78);
    const row = makeRow([1], {
      fts_top3: ftsHit ? [1] : [9],
      rrf30_base: baseHit ? [1] : [9],
      autoplan_rrf30: baseHit ? [1] : [9],
      pool_thread: winHit ? [1] : [9],
      pool_thread_mmr: baseHit ? [1] : [9],
      autoplan_thread_mmr: baseHit ? [1] : [9],
    }, diff);
    mainRows.push(row);
    groupedRows[i % 9].push(row);
  }
  const confirmNegRows = Array.from({ length: 12 }, (_, i) => ([
    { gold: [], decoys: [2], arms: Object.fromEntries(['fts_top3', 'rrf30_base', 'autoplan_rrf30', 'pool_thread', 'pool_thread_mmr', 'autoplan_thread_mmr'].map(a => [a, i === 0 ? [2] : [3]])) },
    { gold: [5], decoys: [], arms: Object.fromEntries(['fts_top3', 'rrf30_base', 'autoplan_rrf30', 'pool_thread', 'pool_thread_mmr', 'autoplan_thread_mmr'].map(a => [a, [5]])) },
  ])).flat();
  const attributionRows = Array.from({ length: 11 }, (_, i) => makeRow([1], {
    fts_top3: [9],
    rrf30_base: [9],
    autoplan_rrf30: [9],
    pool_thread: i < 3 ? [1] : [9],
    pool_thread_mmr: [9],
    autoplan_thread_mmr: [9],
  }));

  const summary = summarizeRerankRows(mainRows);
  assert.ok(summary.arms.pool_thread.hit >= 74);
  const neg = summarizeNegativeControls(confirmNegRows);
  assert.equal(neg.arms.pool_thread.decoyBefore, 1);
  assert.equal(neg.arms.pool_thread.anchorAfter, 12);
  const attr = summarizeAttributionMapping(attributionRows);
  assert.equal(attr.perArm.pool_thread.poolButNotTop3, 8);

  const verdict = evaluateStage2Gates({ mainRows, groupedRows, confirmNegRows, attributionRows });
  assert.equal(verdict.passed, true);
  assert.equal(verdict.winner, 'pool_thread');

  // When negative safety fails (extra decoy in pool_thread), stop-loss triggers (passed = false, winner = null)
  confirmNegRows[2].arms.pool_thread = [2];
  const stopped = evaluateStage2Gates({ mainRows, groupedRows, confirmNegRows, attributionRows });
  assert.equal(stopped.passed, false);
  assert.equal(stopped.winner, null);
  assert.equal(stopped.evaluations.pool_thread.gates.gate3_negativeSafety, false);
});
