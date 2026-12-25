import { dimensions } from '../vector-fixture.mjs';

export const overlayJournalLimit = 32_768;
export const overlayKeyLimit = 8_192;

function norm(vec) {
  let square = 0;
  for (let i = 0; i < dimensions; i++) square += vec[i] * vec[i];
  return Math.sqrt(square);
}

const compare = (a, b) => a.distance - b.distance || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
// The native I8 score is float32. Widen near the cutoff before applying exact JS tie ordering.
const scoreMargin = 1e-5;

export function createDeltaOverlay(exact) {
  const dirty = new Map();
  const rows = [];
  const matrix = exact && new Int8Array(overlayKeyLimit * dimensions);

  function patchRow(key, vec, expires) {
    const old = dirty.get(key);
    if (vec) {
      const slot = old?.slot ?? rows.length;
      const row = { key, vec, norm: norm(vec), expires, slot };
      rows[slot] = row;
      matrix?.set(vec, slot * dimensions);
      dirty.set(key, row);
    } else {
      if (old) {
        const last = rows.pop();
        if (old !== last) {
          rows[old.slot] = last;
          matrix?.copyWithin(old.slot * dimensions, last.slot * dimensions, (last.slot + 1) * dimensions);
          last.slot = old.slot;
        }
      }
      dirty.set(key, undefined);
    }
  }

  return {
    set(key, vec, expires) {
      // Even an absent row must shadow the immutable base.
      if (!dirty.has(key) && dirty.size >= overlayKeyLimit) return 'delta-key-limit';
      patchRow(key, vec, expires);
    },
    get size() { return dirty.size; },
    search(index, query, k, readVisible, now) {
      if (k === 0) return [];
      const base = [];
      const n = Math.min(index.size(), k + Math.min(dirty.size, 3 * k));
      if (n) {
        const { keys, distances } = index.search(query, n, 1);
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          if (!dirty.has(key)) base.push({ key, distance: distances[i] });
        }
      }
      const queryNorm = norm(query);
      const score = (row, candidates) => {
        if (row.expires !== null && row.expires <= now) return;
        let dot = 0;
        for (let i = 0; i < dimensions; i++) dot += query[i] * row.vec[i];
        const scale = queryNorm * row.norm;
        candidates.push({ key: row.key, distance: scale ? 1 - Math.max(-1, Math.min(1, dot / scale)) : 1 });
      };
      const visibility = new Map();
      const top = candidates => {
        const matches = [];
        for (const hit of candidates.sort(compare)) {
          if (!visibility.has(hit.key)) visibility.set(hit.key, Boolean(readVisible(hit.key)));
          if (visibility.get(hit.key)) matches.push(hit);
          if (matches.length === k) break;
        }
        return matches;
      };
      let limit = 4 * k;
      if (exact && queryNorm && limit < rows.length) {
        // USearch 2.26.5 reads from ArrayBuffer start, not the view's byte offset.
        const data = matrix.subarray(0, rows.length * dimensions);
        const q = query.byteOffset ? query.slice() : query;
        while (limit < rows.length) {
          const { keys, distances } = exact(data, q, limit);
          const candidates = base.slice();
          for (const offset of keys) score(rows[Number(offset)], candidates);
          const matches = top(candidates);
          if (matches.length === k && matches.at(-1).distance + scoreMargin < distances.at(-1)) return matches;
          limit *= 2;
        }
      }
      // Small, tied or heavily filtered deltas use the full reference path.
      for (const row of rows) score(row, base);
      return top(base);
    },
  };
}
