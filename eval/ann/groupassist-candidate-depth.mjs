import assert from 'node:assert/strict';

export const wideDepth = 60;
export const messageBudget = 3;
const armNames = ['near2', 'rrf30', 'rrf60', 'rrf60Ungated'];

export function attributeCandidateDepth({ gold, arms, fused, pool, widePool, ungatedPool }) {
  const counts = { delivered: 0, fusedTop3Skipped: 0, fused4To20: 0, fused21To30: 0,
    outsideFused30: 0, onlyAt60: 0, onlyWithoutGate: 0, outside60: 0 };
  for (const id of gold) {
    const rank = fused.indexOf(id);
    if (arms.near2.includes(id)) counts.delivered++;
    else if (rank >= 0) counts[rank < 3 ? 'fusedTop3Skipped' : rank < 20 ? 'fused4To20' : 'fused21To30']++;
    else if (pool.has(id)) counts.outsideFused30++;
    else if (widePool.has(id)) counts.onlyAt60++;
    else if (ungatedPool.has(id)) counts.onlyWithoutGate++;
    else counts.outside60++;
  }
  return counts;
}

export function summarizeCandidateDepth(rows) {
  assert.ok(rows.length && rows.every(row => row.gold.length), 'Expected answerable questions');
  const attribution = attributeCandidateDepth(rows[0]);
  for (const row of rows.slice(1)) for (const [key, count] of Object.entries(attributeCandidateDepth(row))) {
    attribution[key] += count;
  }
  const total = rows.reduce((sum, row) => sum + row.gold.length, 0);
  assert.equal(Object.values(attribution).reduce((sum, count) => sum + count, 0), total);
  const multi = rows.filter(row => row.gold.length > 1 && row.gold.length <= messageBudget).length;
  return { questions: rows.length, anchors: total, feasibleMulti: multi, attribution,
    arms: Object.fromEntries(armNames.map(arm => {
      const hits = rows.map(({ gold, arms }) => gold.filter(id => arms[arm].includes(id)).length);
      return [arm, { hit: hits.filter(Boolean).length, anchorsFound: hits.reduce((sum, n) => sum + n, 0),
        macroRecall: hits.reduce((sum, n, i) => sum + n / rows[i].gold.length, 0) / rows.length,
        fullMulti: rows.filter(({ gold }, i) => gold.length > 1 && hits[i] === gold.length).length,
        messages: rows.reduce((sum, row) => sum + row.arms[arm].length, 0),
        rescuedNear2Misses: hits.filter((n, i) => n > 0 && !rows[i].gold.some(id => rows[i].arms.near2.includes(id))).length,
        lostNear2Hits: hits.filter((n, i) => !n && rows[i].gold.some(id => rows[i].arms.near2.includes(id))).length }];
    })) };
}

export function locateTop3Anchors(rows) {
  const questions = { top3: 0, poolButNotTop3: 0, outsideTop30Pools: 0 };
  const anchors = { top3: 0, fused4To20: 0, fused21To30: 0, outsideFused30: 0, onlyAt60: 0, onlyWithoutGate: 0, outside60: 0 };
  for (const row of rows) {
    assert.ok(row.gold.length, 'Expected official anchors');
    const { delivered, fusedTop3Skipped, ...misses } = attributeCandidateDepth({ ...row, arms: { near2: row.arms.rrf30 } });
    assert.equal(fusedTop3Skipped, 0, 'Trace did not deliver the fused top three');
    anchors.top3 += delivered;
    for (const [key, count] of Object.entries(misses)) anchors[key] += count;
    questions[delivered ? 'top3' : row.gold.some(turn => row.pool.has(turn)) ? 'poolButNotTop3' : 'outsideTop30Pools']++;
  }
  assert.equal(Object.values(anchors).reduce((n, count) => n + count, 0), rows.reduce((n, row) => n + row.gold.length, 0));
  return { questions, anchors };
}

export function summarizeDepthControls(rows) {
  const before = rows.filter(row => !row.gold.length), after = rows.filter(row => row.gold.length);
  return { before: before.length, after: after.length, arms: Object.fromEntries(armNames.map(arm => [arm, {
    decoyBefore: before.filter(row => row.decoys.some(id => row.arms[arm].includes(id))).length,
    newlyIntroducedDecoy: before.filter(row => !row.decoys.some(id => row.arms.near2.includes(id)) &&
      row.decoys.some(id => row.arms[arm].includes(id))).length,
    anchorAfter: after.filter(row => row.gold.some(id => row.arms[arm].includes(id))).length,
  }])) };
}
