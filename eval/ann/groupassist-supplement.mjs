import assert from 'node:assert/strict';

export const supplementBudgets = [10, 20];
export const rules = ['baseline', 'near2', 'near4', 'terms2', 'terms4'];
export const confirmationPlan = Object.freeze({ budget: 20, rule: 'near2' });
const protect = 5;
const seedCount = 3;

export function supplementRankings({ allowed, ranked, scores, terms, minCosine, supports }) {
  const positions = new Map(allowed.map((id, i) => [id, i]));
  assert.ok(ranked.every(id => positions.has(id)), 'Seed is outside the visible history');
  const seeds = ranked.slice(0, seedCount);
  const eligible = id => scores.get(id) >= minCosine;
  const near = new Set();
  for (const d of [1, 2]) for (const id of seeds) {
    const pos = positions.get(id);
    const next = [allowed[pos - d], allowed[pos + d]].filter(eligible);
    next.sort((a, b) => scores.get(b) - scores.get(a) || b - a).forEach(id => near.add(id));
  }
  const seedTerms = new Map(seeds.flatMap(id => [...terms.get(id)].map(term => [term, 0])));
  for (const id of allowed) for (const term of terms.get(id)) {
    if (seedTerms.has(term)) seedTerms.set(term, seedTerms.get(term) + 1);
  }
  const maxFreq = Math.max(3, Math.floor(allowed.length * 0.05));
  const weights = new Map([...seedTerms].filter(([, df]) => df > 1 && df <= maxFreq)
    .map(([term, df]) => [term, Math.log((allowed.length + 1) / df)]));
  const linked = allowed.filter(eligible).map(id => ({ id,
    weight: [...terms.get(id)].reduce((sum, term) => sum + (weights.get(term) ?? 0), 0) }))
    .filter(row => row.weight > 0).sort((a, b) => b.weight - a.weight || scores.get(b.id) - scores.get(a.id) || b.id - a.id)
    .map(row => row.id);

  return Object.fromEntries(supplementBudgets.map(budget => {
    const baseline = ranked.slice(0, budget);
    const known = new Set(baseline);
    const withExtra = (ordered, quota) => {
      const extra = [...ordered].filter(id => !known.has(id)).slice(0, quota);
      return [...baseline.slice(0, protect), ...extra, ...baseline.slice(protect)].slice(0, budget);
    };
    const near2 = withExtra(near, 2);
    const arms = { baseline, near2, near4: withExtra(near, 4), terms2: withExtra(linked, 2), terms4: withExtra(linked, 4) };
    if (supports && budget === confirmationPlan.budget) {
      // Screen only the additions selected by near2. Never promote a third neighbor.
      const accepted = near2.filter(id => !known.has(id) && supports(id));
      arms.gatedNear2 = withExtra(accepted, 2);
    }
    return [budget, arms];
  }));
}

export function summarizeSupplement(rows, budget, rule) {
  let hit = 0, macro = 0, allMulti = 0, feasible = 0, delivered = 0, added = 0, gained = 0, displaced = 0;
  for (const { gold, rankings } of rows) {
    const base = new Set(rankings[budget].baseline);
    const result = new Set(rankings[budget][rule]);
    const hits = gold.filter(id => result.has(id)).length;
    hit += Number(hits > 0);
    macro += hits / gold.length;
    if (gold.length > 1 && gold.length <= budget) {
      feasible++;
      allMulti += Number(hits === gold.length);
    }
    delivered += result.size;
    added += [...result].filter(id => !base.has(id)).length;
    gained += gold.filter(id => result.has(id) && !base.has(id)).length;
    displaced += gold.filter(id => base.has(id) && !result.has(id)).length;
  }
  return { hit, macroRecall: macro / rows.length, allMulti, feasible, delivered, added, gained, displaced };
}

export function chooseSupplement(table) {
  const { baseline } = table;
  // Require a multi-evidence gain without sacrificing aggregate hit or recall.
  return rules.slice(1).filter(rule => table[rule].hit >= baseline.hit &&
    table[rule].macroRecall >= baseline.macroRecall && table[rule].allMulti > baseline.allMulti)
    .sort((a, b) => table[b].allMulti - table[a].allMulti || table[b].macroRecall - table[a].macroRecall ||
      table[b].hit - table[a].hit || Number(a.at(-1)) - Number(b.at(-1)))[0] ?? 'baseline';
}

export function compareDecoys(rows, budget, rule) {
  const counts = { questions: rows.length, baselineClean: 0, baselineWithDecoy: 0, withDecoy: 0,
    contaminatedClean: 0, cleared: 0, addedDecoyQuestions: 0, nonempty: 0 };
  for (const { rankings, decoys } of rows) {
    const baseline = new Set(rankings[budget].baseline);
    const result = new Set(rankings[budget][rule]);
    const before = decoys.some(id => baseline.has(id));
    const after = decoys.some(id => result.has(id));
    counts.baselineClean += Number(!before);
    counts.baselineWithDecoy += Number(before);
    counts.withDecoy += Number(after);
    counts.contaminatedClean += Number(!before && after);
    counts.cleared += Number(before && !after);
    counts.addedDecoyQuestions += Number(decoys.some(id => result.has(id) && !baseline.has(id)));
    counts.nonempty += Number(result.size > 0);
  }
  return counts;
}
