import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { AccessAuthority } from '../../dist/common/access.js';
import { defaultRrfK } from '../../dist/config/config.js';
import { initialSchema } from '../../dist/storage/schema.js';
import { foldKey, ftsQuery, segmentForIndex, validateQuery } from '../../dist/common/text.js';
import { largeGroupRows, loadDataset, revision } from './groupassist-data.mjs';
import { locateTop3Anchors, messageBudget } from './groupassist-candidate-depth.mjs';
import { confirmNegatives } from './groupassist-confirm-negative.mjs';
import { supplementNegatives } from './groupassist-negative.mjs';
import { dot, encode, fuse, minCosine } from './semantic.mjs';

export const poolDepth = 30;
export const deliveryBudget = messageBudget;
export const threadBeta = 0.3;
export const threadWindow = 2;
export const mmrLambda = 0.7;
export const baselineArms = ['fts_top3', 'rrf30_base'];
export const candidateArms = ['autoplan_rrf30', 'pool_thread', 'pool_thread_mmr', 'autoplan_thread_mmr'];
export const armNames = [...baselineArms, ...candidateArms];

const PLAN_STOPWORDS = new Set([
  '的', '了', '吗', '呢', '啊', '是', '有', '在', '谁', '什么', '怎么', '哪个', '哪里', '哪儿', '何时', '请问',
  'a', 'an', 'the', 'is', 'are', 'what', 'where', 'when', 'who', 'did', 'does',
]);
const MAX_PLAN_QUERIES = 10;
const AUTOMATIC_PLAN_BUDGET = 4;

/** Historical autoPlan query expansion used only by the `autoplan_*` experiment arms here. */
function planRankedQueries({ queryText = '', autoPlan = false }) {
  validateQuery(queryText);
  if (!autoPlan) return queryText.trim() ? [{ text: queryText, weight: 1 }] : [];
  const plan = new Map();
  const add = (text, weight = 1) => {
    const key = foldKey(text);
    if (!key) return;
    const existing = plan.get(key);
    if (!existing && plan.size === MAX_PLAN_QUERIES) throw new RangeError(`Query plan exceeds ${MAX_PLAN_QUERIES} slots`);
    if (!existing || weight > existing.weight) plan.set(key, { text: text.trim(), weight });
  };
  add(queryText);
  if (!queryText.trim()) return [...plan.values()];
  const addAutomatic = (text) => { if (plan.size < AUTOMATIC_PLAN_BUDGET) add(text); };
  const clauses = queryText.split(/[。！？；，.!?;,\n]+/u).map(text => text.trim()).filter(text => segmentForIndex(text));
  if (clauses.length > 1) clauses.forEach(addAutomatic);
  const terms = [...new Set(segmentForIndex(queryText).split(' '))].filter(term => term && !PLAN_STOPWORDS.has(term.toLowerCase()));
  if (terms.length > 1) addAutomatic(terms.slice(0, Math.min(8, Math.ceil(terms.length / 2))).join(' '));
  return [...plan.values()];
}

const bot = { platform: 'default', selfId: '42' };
const authority = new AccessAuthority();

export function scoreRrf(lists, k = defaultRrfK) {
  const scores = new Map();
  const lexical = new Set();
  for (const { ids, weight = 1, isLexical = false } of lists) {
    ids.forEach((id, rank) => {
      scores.set(id, (scores.get(id) ?? 0) + weight / (k + 1 + rank));
      if (isLexical) lexical.add(id);
    });
  }
  const ranked = [...scores.keys()].sort((a, b) =>
    scores.get(b) - scores.get(a) || Number(lexical.has(b)) - Number(lexical.has(a)) || b - a);
  return { scores, ranked };
}

export function rerankPoolThread({ poolIds, rrfScores, orderById, beta = threadBeta, window = threadWindow }) {
  const scores = new Map();
  const byOrder = new Map();
  for (const id of poolIds) {
    const order = orderById.get(id);
    assert.ok(Number.isInteger(order), `Candidate ${id} is missing session order`);
    byOrder.set(order, id);
  }
  for (const id of poolIds) {
    const order = orderById.get(id);
    let maxNeighbor = 0;
    for (let delta = -window; delta <= window; delta++) {
      if (delta === 0) continue;
      const neighborId = byOrder.get(order + delta);
      if (neighborId === undefined) continue;
      const score = rrfScores.get(neighborId) ?? 0;
      if (score > maxNeighbor) maxNeighbor = score;
    }
    scores.set(id, (rrfScores.get(id) ?? 0) + beta * maxNeighbor);
  }
  const ranked = [...poolIds].sort((a, b) =>
    scores.get(b) - scores.get(a) || (rrfScores.get(b) ?? 0) - (rrfScores.get(a) ?? 0) || b - a);
  return { scores, ranked };
}

export function selectMmr({ orderedIds, scores, getVector, lambda = mmrLambda, limit = deliveryBudget }) {
  if (!orderedIds.length || limit <= 0) return [];
  const maxScore = Math.max(...orderedIds.map(id => scores.get(id) ?? 0), 1e-9);
  const remaining = [...orderedIds];
  const picked = [];
  while (picked.length < limit && remaining.length) {
    let bestIndex = 0;
    let bestValue = -Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const id = remaining[i];
      const relevance = (scores.get(id) ?? 0) / maxScore;
      let maxSim = 0;
      if (picked.length) {
        const vec = getVector(id);
        for (const chosen of picked) {
          const other = getVector(chosen);
          const sim = dot(vec.v, other.v) / (vec.norm * other.norm || 1);
          if (sim > maxSim) maxSim = sim;
        }
      }
      const value = lambda * relevance - (1 - lambda) * maxSim;
      if (value > bestValue + 1e-12) {
        bestValue = value;
        bestIndex = i;
      }
    }
    picked.push(remaining.splice(bestIndex, 1)[0]);
  }
  return picked;
}

export function assertStageSplitSafety(stage, selectedGroups, forbiddenGroups = []) {
  const selectedNames = selectedGroups.map(group => group.group).filter(Boolean);
  const forbiddenNames = new Set(forbiddenGroups.map(group => group.group).filter(Boolean));
  assert.equal(new Set(selectedNames).size, selectedNames.length, `Duplicate groups in ${stage}`);
  for (const name of selectedNames) {
    assert.ok(!forbiddenNames.has(name), `Anti-leakage violation: ${name} is forbidden in ${stage}`);
  }
}

export function summarizeRerankRows(rows, arms = armNames, budget = deliveryBudget) {
  assert.ok(rows.length > 0 && rows.every(row => row.gold.length > 0), 'Expected answerable rows');
  const totalAnchors = rows.reduce((sum, row) => sum + row.gold.length, 0);
  const feasibleMulti = rows.filter(row => row.gold.length > 1 && row.gold.length <= budget).length;
  return {
    questions: rows.length,
    anchors: totalAnchors,
    feasibleMulti,
    arms: Object.fromEntries(arms.map(arm => {
      let hit = 0, anchorsFound = 0, macroSum = 0, fullMulti = 0;
      for (const row of rows) {
        const delivered = row.arms[arm];
        assert.ok(delivered.length <= budget, `Arm ${arm} exceeded budget ${budget}`);
        const hits = row.gold.filter(id => delivered.includes(id)).length;
        if (hits > 0) hit++;
        anchorsFound += hits;
        macroSum += hits / row.gold.length;
        if (row.gold.length > 1 && row.gold.length <= budget && hits === row.gold.length) fullMulti++;
      }
      return [arm, {
        hit,
        anchorsFound,
        macroRecall: +(macroSum / rows.length).toFixed(4),
        fullMulti,
      }];
    })),
  };
}

export function summarizeByDifficulty(rows, arms = armNames, budget = deliveryBudget) {
  return Object.fromEntries([...Map.groupBy(rows, row => row.difficulty)].sort()
    .map(([difficulty, subset]) => [difficulty, summarizeRerankRows(subset, arms, budget)]));
}

export function summarizeGroupDirections(groupedRows, candidates = candidateArms, references = baselineArms, budget = deliveryBudget) {
  const perGroup = groupedRows.map(rows => summarizeRerankRows(rows, [...references, ...candidates], budget).arms);
  return Object.fromEntries(candidates.map(arm => [arm, Object.fromEntries(references.map(ref => {
    const compare = metric => {
      const deltas = perGroup.map(summary => summary[arm][metric] - summary[ref][metric]);
      return {
        improved: deltas.filter(d => d > 0).length,
        tied: deltas.filter(d => d === 0).length,
        regressed: deltas.filter(d => d < 0).length,
      };
    };
    return [ref, { hit: compare('hit'), macroRecall: compare('macroRecall') }];
  }))]));
}

export function summarizeNegativeControls(rows, arms = armNames, baseline = 'rrf30_base') {
  const before = rows.filter(row => !row.gold.length);
  const after = rows.filter(row => row.gold.length > 0);
  return {
    beforeQuestions: before.length,
    afterQuestions: after.length,
    arms: Object.fromEntries(arms.map(arm => [arm, {
      decoyBefore: before.filter(row => row.decoys.some(id => row.arms[arm].includes(id))).length,
      newlyIntroducedDecoy: before.filter(row =>
        !row.decoys.some(id => row.arms[baseline].includes(id)) &&
        row.decoys.some(id => row.arms[arm].includes(id))).length,
      nonemptyBefore: before.filter(row => row.arms[arm].length > 0).length,
      anchorAfter: after.filter(row => row.gold.every(id => row.arms[arm].includes(id))).length,
    }])),
  };
}

export function summarizeAttributionMapping(rows, arms = armNames) {
  if (!rows.length) return null;
  const baseDepth = locateTop3Anchors(rows.map(row => ({
    gold: row.gold,
    fused: row.rrf30PoolRanked,
    pool: row.rrf30Pool,
    widePool: row.rrf30Pool,
    ungatedPool: row.rrf30Pool,
    arms: { rrf30: row.arms.rrf30_base },
  })));
  const perArm = Object.fromEntries(arms.map(arm => {
    let top3Hit = 0, poolButNotTop3 = 0, outsideBasePool = 0, displacedBasePoolAnchors = 0;
    for (const row of rows) {
      const delivered = row.arms[arm];
      const armPool = row.pools[arm] ?? row.rrf30Pool;
      const hasHit = row.gold.some(id => delivered.includes(id));
      if (hasHit) top3Hit++;
      else if (row.gold.some(id => armPool.has(id))) poolButNotTop3++;
      else outsideBasePool++;
      for (const id of row.gold) {
        if (row.rrf30Pool.has(id) && !armPool.has(id)) displacedBasePoolAnchors++;
      }
    }
    return [arm, { top3Hit, poolButNotTop3, outsideBasePool, displacedBasePoolAnchors }];
  }));
  return { questions: rows.length, rrf30BaselineCheck: baseDepth.questions, perArm };
}

export function evaluateStage2Gates({ mainRows, groupedRows, confirmNegRows, attributionRows }) {
  const overall = summarizeRerankRows(mainRows);
  const byDiff = summarizeByDifficulty(mainRows);
  const directions = summarizeGroupDirections(groupedRows);
  const confirmNeg = summarizeNegativeControls(confirmNegRows);
  const attribution = summarizeAttributionMapping(attributionRows);

  const baseRrf = overall.arms.rrf30_base;
  const baseFts = overall.arms.fts_top3;
  const baseD3 = byDiff.D3.arms.rrf30_base.hit;
  const baseDecoy = confirmNeg.arms.rrf30_base.decoyBefore;
  const basePoolTrapped = attribution ? attribution.perArm.rrf30_base.poolButNotTop3 : 11;

  const evaluations = Object.fromEntries(candidateArms.map(arm => {
    const stat = overall.arms[arm];
    const d3Hit = byDiff.D3.arms[arm].hit;
    const dirRrf = directions[arm].rrf30_base.hit;
    const dirFts = directions[arm].fts_top3.hit;
    const neg = confirmNeg.arms[arm];
    const attr = attribution?.perArm[arm];

    const gates = {
      gate1_beatBaselines: stat.hit >= 74 && stat.hit >= baseRrf.hit + 5 && stat.hit >= baseFts.hit + 5 &&
        stat.macroRecall >= 0.300 && stat.macroRecall >= +(baseRrf.macroRecall + 0.025).toFixed(4) &&
        stat.macroRecall >= +(baseFts.macroRecall + 0.025).toFixed(4),
      gate2_groupAndD3Stability: dirRrf.improved > dirRrf.regressed && dirFts.improved > dirFts.regressed &&
        d3Hit >= baseD3,
      gate3_negativeSafety: neg.decoyBefore <= baseDecoy && neg.decoyBefore <= 1 && neg.anchorAfter >= 10,
      gate4_attributionConsistency: attr ? (attr.poolButNotTop3 < basePoolTrapped && attr.displacedBasePoolAnchors === 0) : false,
    };
    const passedAll = Object.values(gates).every(Boolean);
    return [arm, { passedAll, gates, macroRecall: stat.macroRecall, hit: stat.hit }];
  }));

  const winners = candidateArms.filter(arm => evaluations[arm].passedAll)
    .sort((a, b) => evaluations[b].macroRecall - evaluations[a].macroRecall || evaluations[b].hit - evaluations[a].hit);
  return {
    passed: winners.length > 0,
    winner: winners[0] ?? null,
    evaluations,
  };
}

function evaluateGroup(group, { arms = armNames, budget = deliveryBudget } = {}) {
  const { history, cases } = group;
  const embeddings = new Map();
  const distinct = [...new Set(history.map(row => row.content))].map(content => ({ content }));
  const needAutoPlan = arms.some(arm => arm.startsWith('autoplan_'));
  const baseQueryTexts = new Set(cases.map(q => q.text));
  const extraQueries = [];
  if (needAutoPlan) {
    const seenExtra = new Set();
    for (const q of cases) {
      for (const slot of planRankedQueries({ queryText: q.text, autoPlan: true })) {
        if (!baseQueryTexts.has(slot.text) && !seenExtra.has(slot.text)) {
          seenExtra.add(slot.text);
          extraQueries.push({ text: slot.text });
        }
      }
    }
  }
  for (let i = 0; i < distinct.length; i += 768) {
    for (const [key, vec] of encode(distinct.slice(i, i + 768), i === 0 ? cases : [], 'f32')) {
      embeddings.set(key, vec);
    }
  }
  if (extraQueries.length) {
    for (const [key, vec] of encode([], extraQueries, 'f32')) {
      embeddings.set(key, vec);
    }
  }
  const vectors = new Map(history.map(({ turn, content }) => {
    const v = embeddings.get(`passage: ${content}`);
    return [turn, { v, norm: Math.sqrt(dot(v, v)) }];
  }));
  const getVector = id => vectors.get(id);

  const db = new Database(':memory:');
  try {
    db.exec(initialSchema);
    const ctx = authority.issue(bot, {
      messageType: 'group', chatId: '1', requesterId: '100', role: 'user', capabilities: ['read_memory'],
    });
    const { sql, params } = authority.semanticWhere(bot, ctx, { alias: 's' });
    const insert = db.prepare(`INSERT INTO semantic_memories (
      rowid, id, scope_type, chat_id, subject_id, category, sub_category, content, content_segmented,
      status, origin, temporal_type, valid_until, evidence_count, last_evidence_day,
      created_at, last_supported_at, updated_at, deleted
    ) VALUES (?, ?, 'group', ?, NULL, 'domain_fact', NULL, ?, ?, 'confirmed', 'auto', 'permanent', NULL, 1, '2026-12-08', ?, ?, ?, 0)`);
    const visibleQuery = db.prepare(`SELECT rowid FROM semantic_memories s WHERE (${sql}) AND s.status = 'confirmed' AND s.created_at < ? ORDER BY s.created_at, s.rowid`).pluck();
    const ftsStmt = db.prepare(`SELECT s.rowid FROM semantic_fts f JOIN semantic_memories s ON s.rowid = f.rowid
      WHERE semantic_fts MATCH ? AND (${sql}) AND s.status = 'confirmed' ORDER BY bm25(semantic_fts) LIMIT ?`).pluck();
    const lexSearch = (text, limit) => {
      const qExpr = ftsQuery(text);
      return qExpr ? ftsStmt.all(qExpr, ...params, limit) : [];
    };
    const append = db.transaction(batch => {
      for (const { turn, content } of batch) {
        insert.run(turn, String(turn), ctx.chatId, content, segmentForIndex(content), turn, turn, turn);
      }
    });

    let end = 0;
    const rows = [];
    for (const q of cases.toSorted((a, b) => a.cutoff - b.cutoff)) {
      const start = end;
      while (end < history.length && history[end].turn < q.cutoff) end++;
      if (end > start) append(history.slice(start, end));
      const allowed = visibleQuery.all(...params, q.cutoff);
      assert.deepEqual(allowed, history.slice(0, end).map(row => row.turn));
      const allowedSet = new Set(allowed);
      const orderById = new Map(allowed.map((id, idx) => [id, idx]));
      assert.ok(q.gold.every(turn => allowedSet.has(turn)), 'Gold anchor outside visible prefix');

      const denseForText = queryText => {
        const qVec = embeddings.get(`query: ${queryText}`);
        const qNorm = Math.sqrt(dot(qVec, qVec));
        return allowed.map(id => {
          const { v, norm } = vectors.get(id);
          return { id, score: dot(v, qVec) / (norm * qNorm) };
        }).filter(row => row.score >= minCosine).sort((a, b) => b.score - a.score || b.id - a.id)
          .slice(0, poolDepth).map(row => row.id);
      };

      const lexIds = lexSearch(q.text, poolDepth);
      const denseIds = denseForText(q.text);
      const { scores: rrfScores, ranked: rrfRanked } = scoreRrf([
        { ids: lexIds, weight: 1, isLexical: true },
        { ids: denseIds, weight: 1, isLexical: false },
      ]);
      const basePoolIds = [...new Set([...lexIds, ...denseIds])];
      const rrf30Base = fuse(lexIds, denseIds, budget);

      const armResults = {};
      const pools = {};
      if (arms.includes('fts_top3')) {
        armResults.fts_top3 = lexIds.slice(0, budget);
        pools.fts_top3 = new Set(lexIds);
      }
      if (arms.includes('rrf30_base')) {
        armResults.rrf30_base = rrf30Base;
        pools.rrf30_base = new Set(basePoolIds);
      }

      if (arms.includes('pool_thread') || arms.includes('pool_thread_mmr')) {
        const { scores: threadScores, ranked: threadRanked } = rerankPoolThread({
          poolIds: basePoolIds, rrfScores, orderById,
        });
        if (arms.includes('pool_thread')) {
          armResults.pool_thread = threadRanked.slice(0, budget);
          pools.pool_thread = new Set(basePoolIds);
        }
        if (arms.includes('pool_thread_mmr')) {
          armResults.pool_thread_mmr = selectMmr({
            orderedIds: threadRanked, scores: threadScores, getVector, limit: budget,
          });
          pools.pool_thread_mmr = new Set(basePoolIds);
        }
      }

      if (needAutoPlan) {
        const slots = planRankedQueries({ queryText: q.text, autoPlan: true });
        assert.ok(slots.length >= 1 && slots.length <= 4, 'Unexpected autoPlan slot count');
        const lists = [];
        for (const slot of slots) {
          const sLex = reader.retrieve(ctx, [slot], poolDepth, undefined, undefined, minCosine).map(hit => Number(hit.id));
          const sDense = denseForText(slot.text);
          lists.push({ ids: sLex, weight: slot.weight, isLexical: true });
          lists.push({ ids: sDense, weight: slot.weight, isLexical: false });
        }
        const { scores: slotScores, ranked: slotRanked } = scoreRrf(lists);
        const autoPoolIds = [...slotScores.keys()];
        if (arms.includes('autoplan_rrf30')) {
          armResults.autoplan_rrf30 = slotRanked.slice(0, budget);
          pools.autoplan_rrf30 = new Set(autoPoolIds);
        }
        if (arms.includes('autoplan_thread_mmr')) {
          const { scores: autoThreadScores, ranked: autoThreadRanked } = rerankPoolThread({
            poolIds: autoPoolIds, rrfScores: slotScores, orderById,
          });
          armResults.autoplan_thread_mmr = selectMmr({
            orderedIds: autoThreadRanked, scores: autoThreadScores, getVector, limit: budget,
          });
          pools.autoplan_thread_mmr = new Set(autoPoolIds);
        }
      }

      for (const [arm, ids] of Object.entries(armResults)) {
        assert.ok(ids.length <= budget && new Set(ids).size === ids.length &&
          ids.every(id => allowedSet.has(id) && id < q.cutoff), `Scope/budget violation in ${arm}`);
      }

      rows.push({
        iid: q.iid,
        group: group.group,
        difficulty: q.difficulty,
        gold: q.gold,
        decoys: q.decoys ?? [],
        arms: armResults,
        pools,
        rrf30Pool: new Set(basePoolIds),
        rrf30PoolRanked: rrfRanked,
      });
    }
    return rows;
  } finally {
    db.close();
  }
}

function loadAttributionIds() {
  const root = process.env.LOCALAPPDATA;
  if (!root) return null;
  const file = join(root, 'isla-memory', 'groupassist-answer-attribution-v1', 'decisions.json');
  if (!existsSync(file)) return null;
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.split, 'top3-attribution-development');
  return new Set(saved.decisions.map(([iid]) => iid));
}

function runStage2Dev(dir) {
  const { dev, confirmation } = loadDataset(dir, largeGroupRows, { annotate: true });
  assert.equal(dev.length, 3);
  assert.equal(confirmation.length, 6);
  const devGroups = [...dev, ...confirmation];
  assertStageSplitSafety('stage2-dev', devGroups);

  const groupedRows = devGroups.map((group, index) => {
    const rows = evaluateGroup(group);
    console.error(`Stage 2 dev group ${index + 1}/${devGroups.length} (${group.group}): ${rows.length} questions`);
    return rows;
  });
  const mainRows = groupedRows.flat();
  const confirmNegRows = confirmNegatives.flatMap(group => evaluateGroup(group));
  const supplementNegRows = supplementNegatives.flatMap(group => evaluateGroup(group));

  const attrIds = loadAttributionIds();
  const confIds = new Set(confirmation.flatMap(g => g.cases.map(c => c.iid)));
  const attributionRows = attrIds ? mainRows.filter(row => {
    if (!attrIds.has(row.iid)) return false;
    assert.ok(confIds.has(row.iid), 'Attribution question must belong to confirmation split');
    return true;
  }) : [];

  const overall = summarizeRerankRows(mainRows);
  const byDifficulty = summarizeByDifficulty(mainRows);
  const groupDirections = summarizeGroupDirections(groupedRows);
  const confirmNegSummary = summarizeNegativeControls(confirmNegRows);
  const supplementNegSummary = summarizeNegativeControls(supplementNegRows);
  const attribution = summarizeAttributionMapping(attributionRows);
  const verdict = evaluateStage2Gates({ mainRows, groupedRows, confirmNegRows, attributionRows });

  return {
    stage: 'stage2-dev',
    dataset: `tencent/GroupAssistBench@${revision}`,
    config: { poolDepth, deliveryBudget, minCosine, rrfK: defaultRrfK, threadBeta, threadWindow, mmrLambda },
    groups: devGroups.length,
    overall,
    byDifficulty,
    groupDirections,
    negativeControls: {
      confirmNegatives: confirmNegSummary,
      supplementNegatives: supplementNegSummary,
    },
    attributionMapping: attribution,
    gateVerdict: verdict,
  };
}

function runStage3Holdout(dir, winnerArm) {
  assert.ok(candidateArms.includes(winnerArm), `Winner arm must be one of: ${candidateArms.join(', ')}`);
  const { dev, confirmation, annotationHoldout } = loadDataset(dir, largeGroupRows, { annotate: true });
  const r2Groups = annotationHoldout.slice(0, 5);
  assert.equal(r2Groups.length, 5);
  assert.ok(r2Groups.every(g => g.history.length < largeGroupRows), 'R2 must contain only the 5 short groups');
  assertStageSplitSafety('stage3-holdout-R2', r2Groups, [...dev, ...confirmation]);

  const arms = ['fts_top3', 'rrf30_base', winnerArm];
  const groupedRows = r2Groups.map((group, index) => {
    const rows = evaluateGroup(group, { arms });
    console.error(`Stage 3 R2 group ${index + 1}/${r2Groups.length}: ${rows.length} questions`);
    return rows;
  });
  const mainRows = groupedRows.flat();
  const overall = summarizeRerankRows(mainRows, arms);
  const byDifficulty = summarizeByDifficulty(mainRows, arms);
  const groupDirections = summarizeGroupDirections(groupedRows, [winnerArm], ['fts_top3', 'rrf30_base']);

  const win = overall.arms[winnerArm];
  const fts = overall.arms.fts_top3;
  const rrf = overall.arms.rrf30_base;
  const dirFts = groupDirections[winnerArm].fts_top3.macroRecall;
  const dirRrf = groupDirections[winnerArm].rrf30_base.macroRecall;
  const passed = win.hit > fts.hit && win.hit > rrf.hit &&
    win.macroRecall > fts.macroRecall && win.macroRecall > rrf.macroRecall &&
    dirFts.improved >= 3 && dirFts.regressed <= 1 &&
    dirRrf.improved >= 3 && dirRrf.regressed <= 1;

  return {
    stage: 'stage3-holdout-R2',
    dataset: `tencent/GroupAssistBench@${revision}`,
    winnerArm,
    groups: r2Groups.length,
    overall,
    byDifficulty,
    groupDirections,
    stage3Passed: passed,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.env.ISLA_GROUPASSIST_DIR;
  assert.ok(dir, 'Set ISLA_GROUPASSIST_DIR (see eval/README.md)');
  const args = process.argv.slice(2);
  if (!args.length || (args.length === 1 && args[0] === '--stage2-dev')) {
    console.log(JSON.stringify(runStage2Dev(dir), null, 2));
  } else if (args.length === 3 && args[0] === '--stage3-holdout' && args[1] === '--winner') {
    console.log(JSON.stringify(runStage3Holdout(dir, args[2]), null, 2));
  } else {
    throw new Error('Usage: node eval/ann/groupassist-rerank.mjs [--stage2-dev | --stage3-holdout --winner <arm>]');
  }
}
