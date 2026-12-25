import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const revision = 'a96fc4fd42352efbaf90544c3cfd7a454aba089c';
const hashes = {
  'contexts.json': '0f075be152eab1dbe0123c6b76a81c003b97ec1e99e804c7cb85753b576a3638',
  'cutoffs.json': '467ee0cea8e3c486e93b1727f696cfde36307ca100ee40f8d1c5b52f4db3cb9e',
  'items.jsonl': '3bfea2e0ec259b0eaf7681ffb622b736aff17b62e3422e8c65ffd17dce0f3ad8',
  'items_full.jsonl': '6364f1b3ec16c4b31b36e222bd50e618b23051f876a08007b4603abc13602a8a',
};
const hash = input => createHash('sha256').update(input).digest('hex');

// The public dataset's four biggest conversations hold 3,175–3,944 visible rows before their last official
// cutoff. That is the large-group band the splits were built around in 2025-11, and it is deliberately
// independent of `vectorScanLimit`: ADR-0020 raised the production ceiling to 10,000, which no public group
// reaches, so deriving `largeAt` from the product constant would classify every group as short.
export const largeGroupRows = 3_000;
// Replay window for benches that must exercise prefixes just above the production ceiling. Bounded for
// memory and SQLite scan cost, not a product constant.
export const tierRows = 12_000;

// No public group crosses ADR-0020's ceiling, so a replay tier above it needs explicit synthetic rows.
// Padding goes in front of the first real turn and every real turn is shifted, keeping anchors, cutoffs and
// message order intact. The smallest case in the dataset's large band lands one row past `ceiling`.
export function padAboveCeiling({ history, cases }, { ceiling, floor = largeGroupRows, cap = tierRows,
  filler = '一张空白表格留在文件柜里，等周五一起收拾。' }) {
  const count = q => history.filter(row => row.turn < q.cutoff).length;
  const band = cases.map(count).filter(rows => rows > floor);
  assert.ok(band.length, `No case above ${floor} rows in this group`);
  const pad = ceiling + 1 - Math.min(...band);
  assert.ok(pad > 0 && Math.max(...band) + pad <= cap,
    `Cannot pad ${Math.max(...band)} rows into (${ceiling}, ${cap}]: pad=${pad}`);
  const shift = row => ({ ...row, turn: row.turn + pad });
  return {
    padding: pad,
    history: [...Array.from({ length: pad }, (_, i) => ({ turn: i + 1, content: filler, synthetic: true })),
      ...history.map(shift)],
    cases: cases.map(row => ({ ...row, cutoff: row.cutoff + pad, gold: row.gold.map(turn => turn + pad) })),
  };
}

// Packed vectors are zero past the encoder width, so alternating ±127 only there is exactly orthogonal to
// every query: the cosine is 0 and the 0.50 gate always rejects synthetic rows. Encoding real filler text
// instead would score ~0.89 against every GroupAssistBench query and enter Top 5.
export function syntheticVector(width, realWidth) {
  assert.ok(Number.isInteger(width) && Number.isInteger(realWidth) && realWidth > 0 && realWidth < width,
    `Synthetic vector needs 0 < realWidth < width, got ${realWidth}/${width}`);
  const vector = new Int8Array(width);
  for (let i = realWidth; i < width; i++) vector[i] = i % 2 ? -127 : 127;
  return vector;
}

export function loadDataset(dir, largeAt, { annotate = false, answerGold = false, answerHoldout = false, top3Holdout = false,
  largeReplay = false } = {}) {
  assert.ok(!answerHoldout || answerGold, 'Answer holdout requires answer gold');
  assert.ok(!top3Holdout || answerHoldout, 'Top-three holdout requires the existing answer split');
  const read = name => {
    const bytes = readFileSync(join(dir, name));
    assert.equal(hash(bytes), hashes[name], `Unexpected SHA-256 for ${name}`);
    const text = bytes.toString('utf8');
    return name.endsWith('.jsonl') ? text.trimEnd().split('\n').map(line => JSON.parse(line)) : JSON.parse(text);
  };
  const rawContexts = Object.entries(read('contexts.json'));
  const contexts = new Map(rawContexts.map(([group, messages]) => {
    const rows = messages.map(([turn, speaker, text]) => {
      assert.ok(Number.isSafeInteger(turn) && turn >= 0 && typeof text === 'string' && text.trim());
      return { turn, content: text, ...(annotate && { speaker }) };
    }).sort((a, b) => a.turn - b.turn);
    const unique = rows.filter(({ turn }, i) => turn > 0 && rows[i - 1]?.turn !== turn && rows[i + 1]?.turn !== turn);
    return [group, { raw: new Set(rows.map(row => row.turn)), unique }];
  }));
  const cutoffs = read('cutoffs.json');
  const items = read('items.jsonl');
  const full = new Map(read('items_full.jsonl').map(item => [item.iid, item]));
  assert.equal(full.size, items.length);
  const turnsByGroup = new Map([...contexts].map(([group, { unique }]) => [group, new Set(unique.map(row => row.turn))]));
  const questions = new Map([...contexts.keys()].map(group => [group, []]));
  let sourceL1 = 0, missingAnchors = 0, nonMessageOrAmbiguousAnchors = 0;
  for (const item of items) {
    if (item.kind !== 'L1') continue;
    sourceL1++;
    const { iid, group, query: text, cut_idx: cutoff, difficulty } = item;
    const construction = full.get(iid);
    assert.ok(construction?.gid === group && construction.layer === 'L1' && construction.difficulty === difficulty);
    assert.ok(Number.isSafeInteger(cutoff) && cutoff === cutoffs[iid], 'Official cutoff mismatch');
    const gold = [...new Set(construction.anchors.map(anchor => anchor.turn))].sort((a, b) => a - b);
    assert.ok(gold.length && gold.every(turn => Number.isSafeInteger(turn) && turn >= 0 && turn < cutoff),
      'Invalid anchor or anchor at/after the official cutoff');
    if (gold.some(turn => turn === 0 || (contexts.get(group).raw.has(turn) && !turnsByGroup.get(group).has(turn)))) {
      nonMessageOrAmbiguousAnchors++;
      continue;
    }
    if (gold.some(turn => !turnsByGroup.get(group).has(turn))) {
      missingAnchors++;
      continue;
    }
    assert.ok(typeof text === 'string' && text.trim() && text.length <= 2_000);
    let reference;
    if (answerGold) {
      const { gt_atoms: correct, distractor_atoms: distractors } = item;
      assert.ok(Array.isArray(correct) && correct.length && Array.isArray(distractors) &&
        [...correct, ...distractors].every(atom => typeof atom === 'string' && atom.trim()), 'Invalid L1 answer atoms');
      assert.deepEqual([correct, distractors], [construction.gt_atoms, construction.distractor_atoms]);
      reference = { correct, distractors };
    }
    questions.get(group).push({ text, cutoff, gold, difficulty, ...((annotate || answerGold) && { iid }),
      ...(largeReplay && { iid }), ...(answerGold && { reference }) });
  }

  const short = [], long = [];
  const order = [...contexts.keys()].map(group => [hash(`groupassist-v1:${group}`), group]);
  for (const [, group] of order.sort()) {
    const cases = questions.get(group);
    if (!cases.length) continue;
    const cutoff = Math.max(...cases.map(q => q.cutoff));
    const history = contexts.get(group).unique.filter(row => row.turn < cutoff);
    (history.length >= largeAt ? long : short).push({ history, cases, ...((annotate || answerGold) && { group }) });
  }
  assert.ok(short.length >= 17 && long.length >= 4,
    `Insufficient groups for fixed splits (largeAt=${largeAt}: ${long.length} long, ${short.length} short)`);
  if (annotate) assert.ok(short.length >= 22 && long.length >= 5, 'Insufficient untouched groups for annotation');
  if (answerHoldout) assert.ok(short.length >= 31, 'Insufficient untouched groups for answer holdout');
  if (top3Holdout) assert.ok(short.length >= 40, 'Insufficient untouched groups for top-three holdout');
  return {
    sourceGroups: contexts.size, sourceTurns: rawContexts.reduce((n, [, rows]) => n + rows.length, 0),
    sourceL1, missingAnchors, nonMessageOrAmbiguousAnchors,
    dev: [...short.slice(0, 2), long[0]],
    holdout: [...short.slice(2, 7), long[1]],
    fresh: [...short.slice(7, 12), long[2]],
    confirmation: [...short.slice(12, 17), long[3]],
    ...(largeReplay && { largeReplay: long.slice(1) }),
    ...(annotate && { annotationHoldout: [...short.slice(17, 22), long[4]] }),
    ...(answerHoldout && { answerHoldout: short.slice(22, 31) }),
    ...(top3Holdout && { top3Holdout: short.slice(31, 40) }),
  };
}
