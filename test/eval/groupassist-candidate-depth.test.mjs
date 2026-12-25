import assert from 'node:assert/strict';
import test from 'node:test';
import { attributeCandidateDepth, locateTop3Anchors, summarizeCandidateDepth, summarizeDepthControls } from '../../eval/ann/groupassist-candidate-depth.mjs';

const fused = Array.from({ length: 30 }, (_, i) => i + 1);
const candidates = {
  fused, pool: new Set([...fused, 31]), widePool: new Set([...fused, 31, 32]),
  ungatedPool: new Set([...fused, 31, 32, 33]),
};

test('depth attribution counts near2 delivery before ranking and partitions every missed anchor', () => {
  const gold = [1, 2, 4, 22, 31, 32, 33, 34, 35];
  const arms = { near2: [1, 35] };
  assert.deepEqual(attributeCandidateDepth({ ...candidates, gold, arms }), {
    delivered: 2, fusedTop3Skipped: 1, fused4To20: 1, fused21To30: 1, outsideFused30: 1,
    onlyAt60: 1, onlyWithoutGate: 1, outside60: 1,
  });
});

test('matched budgets report paired anchor wins and losses even when aggregate hits tie', () => {
  const rows = [[1, 2], [1]].map((gold, i) => ({ ...candidates, gold,
    arms: i ? { near2: [1], rrf30: [2], rrf60: [2], rrf60Ungated: [2] } :
      { near2: [3, 4], rrf30: [1, 2], rrf60: [2, 3], rrf60Ungated: [2, 3] } }));
  const result = summarizeCandidateDepth(rows);
  assert.equal(result.feasibleMulti, 1);
  assert.equal(result.arms.rrf30.hit, result.arms.near2.hit);
  assert.equal(result.arms.rrf30.fullMulti, 1);
  assert.equal(result.arms.rrf30.rescuedNear2Misses, 1);
  assert.equal(result.arms.rrf30.lostNear2Hits, 1);
  const controls = summarizeDepthControls([
    { gold: [], decoys: [2], arms: rows[0].arms },
    { gold: [1], arms: rows[1].arms },
  ]);
  assert.equal(controls.arms.rrf30.newlyIntroducedDecoy, 1);
  assert.equal(controls.arms.rrf30.anchorAfter, 0);
});

test('top-three location distinguishes candidate-pool loss from ranking loss without double-counting questions', () => {
  const rows = [[1, 22, 35], [4, 31], [32, 33, 34]].map(gold => ({ ...candidates, gold, arms: { rrf30: fused.slice(0, 3) } }));
  assert.deepEqual(locateTop3Anchors(rows), {
    questions: { top3: 1, poolButNotTop3: 1, outsideTop30Pools: 1 },
    anchors: { top3: 1, fused4To20: 1, fused21To30: 1, outsideFused30: 1, onlyAt60: 1, onlyWithoutGate: 1, outside60: 2 },
  });
});
