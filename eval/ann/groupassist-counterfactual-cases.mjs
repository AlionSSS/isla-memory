import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const counterfactualRevision = 'synthetic-candidate-support-v1';
export const batchSize = 4;
const topics = [
  { id: 'drawing', entity: '银岸展板', other: '铜湾展板', attr: '正面的配图文件', adjacent: '背面的配图文件',
    now: '第二版', before: '第一版', value: '《蓝印潮线.png》', old: '《灰印潮线.png》' },
  { id: 'hall', entity: '纸帆排练厅', other: '苔路排练厅', attr: '预演开始时间', adjacent: '预演入场时间',
    now: '本周五', before: '上周五', value: '上午九点半', old: '上午十点' },
  { id: 'crate', entity: '紫藤样品箱', other: '雪松样品箱', attr: '满载重量', adjacent: '空箱重量',
    now: '本次抽检', before: '上次抽检', value: '十九公斤', old: '十七公斤' },
  { id: 'stall', entity: '风车手作摊', other: '纸鸢手作摊', attr: '报名费', adjacent: '清洁费',
    now: '今年秋集', before: '去年秋集', value: '三十七元', old: '三十二元' },
];
export const supports = label => label === 'direct' || label === 'contextual';

export function counterfactualCases() {
  const groups = topics.map(({ id, entity, other, attr, adjacent, now, before, value, old }, i) => {
    const n = 113 + i * 83;
    const turns = [n, n + 1, n + 2, n + 3];
    const question = [
      `给${entity}核对一下，${now}${attr}用的是哪个？`,
      `想确认一下，${entity}${now}的${attr}是几点？`,
      `${entity}在${now}报的${attr}是多少？`,
      `这次填表，${entity}${now}的${attr}是多少？`,
    ][i];
    const fact = `${now}，${entity}的${attr}是${value}。`;
    const focus = `${entity}${now}的${attr}核实了吗？`;
    const chatter = '先把这条信息留在原来的记录卡上。';
    const blank = '我先去忙另一张表。';
    const pair = (kind, positive, negative) => ({ id: `${id}-${kind}`, variants: [positive, negative].map(([messages, target, label, citations], side) => ({
      kind, pairId: `${id}-${kind}`, task: { id: `${id}-${kind}-${side}`, question, candidateTurn: turns[target],
        context: messages.map((content, j) => ({ turn: turns[j], speaker: ['值班甲', '记录乙', '复核丙', '统筹丁'][j], content })) },
      label, evidenceTurns: citations.map(j => turns[j]),
    })) });
    const direct = [[focus, fact, blank], 1, 'direct', [1]];
    const adjacentAnswer = [focus, fact, chatter, blank];
    const corrected = [`${now}，${entity}的${attr}是${old}。`, `更正前一条：刚才那条作废。最终记录：${fact}`, blank];
    const continuation = [focus, `核实了，就填${value}。`, blank];
    return [
      pair('nearbyAnswer', [adjacentAnswer, 1, 'direct', [1]], [adjacentAnswer, 2, 'unsupported', []]),
      pair('wrongEntity', direct, [[focus, `${now}，${other}的${attr}是${value}。${entity}这里还没填。`, blank], 1, 'unsupported', []]),
      pair('wrongOccurrence', direct, [[focus, `${entity}${before}的${attr}是${value}。${now}的记录还没填。`, blank], 1, 'unsupported', []]),
      pair('wrongAttribute', direct, [[focus, `${now}，${entity}的${adjacent}是${value}。${attr}还没填。`, blank], 1, 'unsupported', []]),
      pair('correctedValue', [corrected, 1, 'direct', [1]], [corrected, 0, 'contradiction', [0, 1]]),
      pair('contextContribution', [continuation, 1, 'contextual', [0, 1]],
        [[focus, '核实后我再单独填这格。', fact], 1, 'unsupported', []]),
      pair('missingReference', [continuation, 1, 'contextual', [0, 1]],
        [[`两条记录里各有一个空格，一个是${entity}${now}的${attr}，另一个是${other}的${adjacent}。`,
          `核实了，其中一个空格填${value}，我没记是哪一个。`, blank], 1, 'unclear', []]),
    ];
  });
  const hash = id => createHash('sha256').update(`${counterfactualRevision}:${id}`).digest('hex');
  const ordered = groups.map(pairs => pairs.map(pair => [hash(pair.id), pair])
    .sort(([a], [b]) => a.localeCompare(b)).map(([, pair]) => pair));
  assert.equal(ordered.length, batchSize);
  const order = ordered[0].flatMap((_, i) => ordered.map(group => group[i]));
  // Each request has one example per topic, with matched siblings in separate passes.
  return [0, 1].flatMap(pass => order.map((pair, i) => pair.variants[(pass + i) % 2]));
}

export function scoreCounterfactual(cases, decisions) {
  assert.equal(decisions.length, cases.length);
  const armed = decisions.map(row => row === true || supports(row?.label));
  const pairRows = new Map();
  const byKind = new Map();
  const counts = () => ({ positives: 0, kept: 0, negatives: 0, falseAccepts: 0, pairs: 0, pairsPassed: 0 });
  const overall = counts();
  let labelsCorrect = 0, labelsAndCitationsCorrect = 0;
  const mistakes = [];
  for (const [i, sample] of cases.entries()) {
    const gold = supports(sample.label), accept = armed[i], guess = decisions[i];
    if (guess?.task) assert.equal(guess.task.id, sample.task.id);
    if (guess?.label === sample.label) {
      labelsCorrect++;
      labelsAndCitationsCorrect += Number(guess.evidenceTurns.length === sample.evidenceTurns.length &&
        sample.evidenceTurns.every(turn => guess.evidenceTurns.includes(turn)));
    }
    if (gold !== accept) mistakes.push({ row: i + 1, case: sample.task.id, gold: sample.label, decision: guess?.label ?? accept });
    if (!pairRows.has(sample.pairId)) pairRows.set(sample.pairId, { kind: sample.kind, rows: [] });
    pairRows.get(sample.pairId).rows.push({ gold, accept });
    if (!byKind.has(sample.kind)) byKind.set(sample.kind, counts());
    for (const table of [overall, byKind.get(sample.kind)]) {
      table.positives += Number(gold);
      table.negatives += Number(!gold);
      table.kept += Number(gold && accept);
      table.falseAccepts += Number(!gold && accept);
    }
  }
  for (const { kind, rows } of pairRows.values()) {
    assert.ok(rows.length === 2 && rows[0].gold !== rows[1].gold, 'Invalid counterfactual pair');
    for (const table of [overall, byKind.get(kind)]) {
      table.pairs++;
      table.pairsPassed += Number(rows.every(({ gold, accept }) => gold === accept));
    }
  }
  return { ...overall, byKind: Object.fromEntries(byKind), mistakes,
    ...(decisions.every(value => typeof value !== 'boolean') && { labelsCorrect, labelsAndCitationsCorrect }) };
}
