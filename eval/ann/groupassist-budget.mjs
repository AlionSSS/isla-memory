export const windowSize = 10;
export const stride = 5;
export const budgets = [5, 10, 20];

export function windowsFor(history, end) {
  const windows = [];
  for (let start = 0; start < end; start += stride) {
    const stop = Math.min(end, start + windowSize);
    const rows = history.slice(start, stop);
    windows.push({ key: `${start}:${stop}`, turns: rows.map(row => row.turn),
      content: rows.map(row => row.content).join('\n') });
    if (stop === end) break;
  }
  return windows;
}

export function expandRanked(units, budget) {
  const turns = new Set();
  for (const unit of units) for (const turn of unit) {
    turns.add(turn);
    if (turns.size === budget) return [...turns];
  }
  return [...turns];
}

export function attributeMisses(gold, wide, shallow, final) {
  const counts = { total: gold.length, found: 0, fusionDrop: 0, inputDepthDrop: 0, outsideWidePool: 0 };
  for (const turn of gold) {
    if (final.includes(turn)) counts.found++;
    else if (shallow.has(turn)) counts.fusionDrop++;
    else if (wide.has(turn)) counts.inputDepthDrop++;
    else counts.outsideWidePool++;
  }
  return counts;
}
