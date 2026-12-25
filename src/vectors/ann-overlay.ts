import type { Index } from 'usearch';
import { assertAnnDimensions, OVERLAY_KEY_LIMIT } from './ann-roll-policy.js';
import type { ExactScanner } from './exact-scan.js';
import { dotInt8, int8Norm } from './vector-math.js';

export type { ExactScanner };

export interface AnnMatch {
  readonly key: bigint;
  readonly distance: number;
}

interface OverlayRow {
  readonly key: bigint;
  readonly vec: Int8Array;
  readonly norm: number;
  readonly expires: number | null;
  slot: number;
}

// The native I8 score is float32. Widen near the cutoff before applying exact JS tie ordering.
const SCORE_MARGIN = 1e-5;

const compareMatches = (a: AnnMatch, b: AnnMatch): number =>
  a.distance - b.distance || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

export interface AnnOverlay {
  set(key: bigint, vec: Int8Array | null, expires: number | null): 'delta-key-limit' | undefined;
  readonly size: number;
  search(
    index: Index,
    query: Int8Array,
    k: number,
    readVisible: (key: bigint) => boolean,
    now: number,
    baseFetchK?: number,
    excludeExpired?: boolean,
  ): AnnMatch[];
}

export function createAnnOverlay(dimensions: number, exact?: ExactScanner, keyLimit = OVERLAY_KEY_LIMIT): AnnOverlay {
  assertAnnDimensions(dimensions);
  if (!Number.isSafeInteger(keyLimit) || keyLimit < 1 || keyLimit > OVERLAY_KEY_LIMIT) {
    throw new RangeError(`Invalid overlay key limit: ${keyLimit}`);
  }
  const dirty = new Map<bigint, OverlayRow | undefined>();
  const rows: OverlayRow[] = [];
  const matrix = exact ? new Int8Array(keyLimit * dimensions) : undefined;

  function patchRow(key: bigint, vec: Int8Array | null, expires: number | null): void {
    const old = dirty.get(key);
    if (vec) {
      if (vec.length !== dimensions) throw new Error(`Invalid overlay vector width: ${vec.length} (expected ${dimensions})`);
      const slot = old?.slot ?? rows.length;
      const copy = vec.byteOffset ? vec.slice() : Int8Array.from(vec);
      const row: OverlayRow = { key, vec: copy, norm: int8Norm(copy, dimensions), expires, slot };
      rows[slot] = row;
      matrix?.set(copy, slot * dimensions);
      dirty.set(key, row);
      return;
    }
    if (old) {
      const last = rows.pop()!;
      if (old !== last) {
        rows[old.slot] = last;
        matrix?.copyWithin(old.slot * dimensions, last.slot * dimensions, (last.slot + 1) * dimensions);
        last.slot = old.slot;
      }
    }
    // Even an absent row must shadow the immutable base.
    dirty.set(key, undefined);
  }

  return {
    set(key, vec, expires) {
      if (!dirty.has(key) && dirty.size >= keyLimit) return 'delta-key-limit';
      patchRow(key, vec, expires);
      return undefined;
    },
    get size() {
      return dirty.size;
    },
    search(index, query, k, readVisible, now, baseFetchK, excludeExpired = true) {
      if (k <= 0) return [];
      if (query.length !== dimensions) throw new Error(`Invalid query vector width: ${query.length} (expected ${dimensions})`);
      const base: AnnMatch[] = [];
      const defaultFetch = k + Math.min(dirty.size, 3 * k);
      const n = Math.min(index.size(), Math.max(defaultFetch, baseFetchK ?? 0));
      const zeroOffsetQuery = query.byteOffset ? query.slice() : query;
      if (n > 0) {
        const { keys, distances } = index.search(zeroOffsetQuery, n, 1);
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i]!;
          if (!dirty.has(key)) base.push({ key, distance: distances[i]! });
        }
      }
      const queryNorm = int8Norm(zeroOffsetQuery, dimensions);
      const scoreRow = (row: OverlayRow, candidates: AnnMatch[]) => {
        if (excludeExpired && row.expires !== null && row.expires <= now) return;
        const product = dotInt8(zeroOffsetQuery, row.vec, dimensions);
        const scale = queryNorm * row.norm;
        candidates.push({ key: row.key, distance: scale ? 1 - Math.max(-1, Math.min(1, product / scale)) : 1 });
      };
      const visibility = new Map<bigint, boolean>();
      const pickTop = (candidates: AnnMatch[]): AnnMatch[] => {
        const matches: AnnMatch[] = [];
        for (const hit of candidates.sort(compareMatches)) {
          let visible = visibility.get(hit.key);
          if (visible === undefined) {
            visible = Boolean(readVisible(hit.key));
            visibility.set(hit.key, visible);
          }
          if (visible) matches.push(hit);
          if (matches.length === k) break;
        }
        return matches;
      };
      let limit = 4 * k;
      if (exact && matrix && queryNorm > 0 && limit < rows.length) {
        // USearch 2.26.5 reads from ArrayBuffer byteOffset 0, so subarray(0, ...) stays zero-offset.
        const data = matrix.subarray(0, rows.length * dimensions);
        while (limit < rows.length) {
          const { keys, distances } = exact(data, zeroOffsetQuery, dimensions, limit);
          const candidates = base.slice();
          for (const offset of keys) {
            const row = rows[Number(offset)];
            if (row) scoreRow(row, candidates);
          }
          const matches = pickTop(candidates);
          const lastMatch = matches[matches.length - 1];
          const lastDist = distances[distances.length - 1];
          if (matches.length === k && lastMatch !== undefined && lastDist !== undefined &&
              lastMatch.distance + SCORE_MARGIN < lastDist) {
            return matches;
          }
          limit *= 2;
        }
      }
      for (const row of rows) scoreRow(row, base);
      return pickTop(base);
    },
  };
}
