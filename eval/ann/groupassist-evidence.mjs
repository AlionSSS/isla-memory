const hanInteger = '[零〇一二两三四五六七八九十百千万]+';
const integer = `(?:[0-9]+|${hanInteger})`;
const number = `(?:[0-9]+(?:\\.[0-9]+)?|${hanInteger}(?:点[零〇一二三四五六七八九]+)?)`;
const units = '厘米|毫米|米|公里|升|毫升|元|块|小时|分钟|天|包|份|人|个|件';
const clean = text => text.normalize('NFKC').trim().replace(/\s+/gu, '');
const literal = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Only recognize explicit numeric statements, without inheriting facts from a seed.
export function compileEvidenceGate(question) {
  const query = clean(question).replace(/\?$/, '');
  if (/[?。.!！,，、;；:：\/]/u.test(query)) return null;
  const quantity = query.match(new RegExp(`^(.+的.+?)(?:是)?多少(${units})?$`, 'u'));
  let pattern;
  if (quantity) {
    const [, key, unit] = quantity;
    pattern = `${literal(key)}(?:是|为|:)${number}${unit ?? `(?:${units})?`}`;
  } else {
    const time = query.match(/^(.+)几点(开始|结束)$/u);
    if (!time) return null;
    const [, occurrence, action] = time;
    pattern = `${literal(occurrence)}(?:在|于)?(?:凌晨|早上|上午|中午|下午|晚上)?${integer}点` +
      `(?:半|${integer}分)?${action}`;
  }
  const statement = new RegExp(`^${pattern}[。.]?$`, 'u');
  return candidate => statement.test(clean(candidate));
}

export function countEvidenceGate(rows, budget, neighborArm) {
  const counts = { coveredQuestions: 0, proposed: 0, accepted: 0, availableAnchors: 0, retainedAnchors: 0 };
  for (const { rankings, gold, gateCovered } of rows) {
    const { baseline, [neighborArm]: neighbors, gatedNear2 } = rankings[budget];
    const base = new Set(baseline);
    const gated = new Set(gatedNear2);
    counts.coveredQuestions += Number(gateCovered);
    for (const id of neighbors) {
      if (base.has(id)) continue;
      const anchor = gold.includes(id), accepted = gated.has(id);
      counts.proposed++;
      counts.accepted += Number(accepted);
      counts.availableAnchors += Number(anchor);
      counts.retainedAnchors += Number(anchor && accepted);
    }
  }
  return { ...counts, anchorRetention: counts.availableAnchors ? counts.retainedAnchors / counts.availableAnchors : null };
}
