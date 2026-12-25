import assert from 'node:assert/strict';
import { compileEvidenceGate } from './groupassist-evidence.mjs';
import { confirmationPlan, supplementRankings } from './groupassist-supplement.mjs';

const pairs = [
  ['entity', '南馆寄存柜的押金是多少元？', '南馆寄存柜的押金为２０元。', '北馆寄存柜的押金为30元。'],
  ['entity', '蓝色便携水箱的容量是多少升？', '蓝色便携水箱的容量是12.5升。', '蓝色便携水箱备用桶的容量是10升。'],
  ['time', '本周五值班交接几点开始？', '本周五值班交接在下午四点半开始。', '上周五值班交接在下午三点开始。'],
  ['time', '本轮拼图赛的名额是多少人？', '本轮拼图赛的名额：十六人。', '上一轮拼图赛的名额：二十人。'],
  ['attribute', '折叠台面的全宽是多少厘米？', '折叠台面的全宽是124厘米。', '折叠台面的孔距是45厘米。'],
  ['attribute', '周日摆摊几点结束？', '周日摆摊在下午6点30分结束。', '周日摆摊在上午9点开始。'],
];

// Fix retrieval inputs to test selection when one correct answer and one decoy
// are both outside the top 20 and are proposed by the same seed.
export function evidenceGateControls() {
  const { budget, rule } = confirmationPlan;
  const allowed = Array.from({ length: 22 }, (_, i) => i + 1);
  const ranked = [5, ...allowed.filter(id => ![4, 5, 6].includes(id))];
  const terms = new Map(allowed.map(id => [id, new Set()]));
  const scores = new Map([[4, 0.9], [6, 0.8]]);
  return pairs.map(([difficulty, text, answer, decoy], i) => {
    const [decoyId, answerId] = i % 2 ? [6, 4] : [4, 6];
    const messages = new Map([[decoyId, decoy], [answerId, answer]]);
    const gate = compileEvidenceGate(text);
    const rankings = supplementRankings({ allowed, ranked, terms, scores, minCosine: 0.5,
      supports: id => gate?.(messages.get(id)) ?? false });
    assert.deepEqual(rankings[budget][rule].slice(5, 7), [4, 6]);
    assert.equal(rankings[budget].baseline.length, budget);
    return { difficulty, gold: [answerId], decoys: [decoyId], rankings, gateCovered: Boolean(gate) };
  });
}
