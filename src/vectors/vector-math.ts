import type { VectorTargetType } from '../storage/memory-store.js';

export type Int8Vector = Int8Array | Buffer;

export interface VectorHit {
  readonly vecId: number;
  readonly targetType: VectorTargetType;
  readonly targetId: string;
  readonly score: number;
  readonly expired: boolean;
}

export interface VectorCandidateRow {
  readonly vecId: number;
  readonly targetType: VectorTargetType;
  readonly targetId: string;
  readonly validUntil: number | null;
  readonly vec: Buffer;
}

export interface ScoreVectorCandidatesOptions {
  readonly depth: number;
  readonly now: number;
  readonly excludeExpired: boolean;
  readonly minCosine?: number;
}

export interface RankableHit {
  readonly expired: boolean;
  readonly score: number;
  readonly id: number;
}

/** Deterministic tie-break order (`expired ASC, score DESC, id DESC`), shared by native scan and JS fallback. */
export function compareRankedHits(a: RankableHit, b: RankableHit): number {
  return Number(a.expired) - Number(b.expired) || b.score - a.score || b.id - a.id;
}

const isBuffer = (vec: Int8Vector): vec is Buffer => 'readInt8' in vec;

/**
 * Buffer is a Uint8Array subclass: `buf[i]` returns 0..255, while `readInt8` returns -128..127.
 * Int8Array indexing is already signed. Keep both paths separate so hot loops stay branch-free.
 */
export function dotInt8(a: Int8Vector, b: Int8Vector, dimensions = a.length): number {
  let product = 0;
  if (isBuffer(a) && isBuffer(b)) {
    for (let i = 0; i < dimensions; i += 1) product += a.readInt8(i) * b.readInt8(i);
  } else if (!isBuffer(a) && !isBuffer(b)) {
    for (let i = 0; i < dimensions; i += 1) product += a[i]! * b[i]!;
  } else {
    for (let i = 0; i < dimensions; i += 1) product += at(a, i) * at(b, i);
  }
  return product;
}

export function int8Norm(vec: Int8Vector, dimensions = vec.length): number {
  let square = 0;
  if (isBuffer(vec)) {
    for (let i = 0; i < dimensions; i += 1) {
      const value = vec.readInt8(i);
      square += value * value;
    }
  } else {
    for (let i = 0; i < dimensions; i += 1) {
      const value = vec[i]!;
      square += value * value;
    }
  }
  return Math.sqrt(square);
}

function at(vec: Int8Vector, index: number): number {
  return isBuffer(vec) ? vec.readInt8(index) : vec[index]!;
}

/**
 * Authoritative int8 cosine scoring, expiry/threshold filtering, and deterministic tie-break sort
 * (`expired ASC, score DESC, vecId DESC`), shared by exact-scan fallback and ANN re-scoring.
 */
export function scoreVectorCandidates(
  rows: readonly VectorCandidateRow[],
  query: Buffer,
  options: ScoreVectorCandidatesOptions,
): VectorHit[] {
  const { depth, now, excludeExpired, minCosine } = options;
  if (depth <= 0 || query.length === 0 || rows.length === 0) return [];
  const gated = minCosine !== undefined;
  const queryNorm = int8Norm(query);
  if (!(queryNorm > 0)) return [];

  const scored: VectorHit[] = [];
  for (const row of rows) {
    const expired = row.validUntil !== null && row.validUntil <= now;
    if (excludeExpired && expired) continue;
    const denom = queryNorm * int8Norm(row.vec);
    const score = denom > 0 ? dotInt8(row.vec, query) / denom : 0;
    if (!(score > 0)) continue;
    if (gated && score < minCosine) continue;
    scored.push({
      vecId: row.vecId,
      targetType: row.targetType,
      targetId: row.targetId,
      score,
      expired,
    });
  }
  scored.sort((a, b) => compareRankedHits(
    { expired: a.expired, score: a.score, id: a.vecId },
    { expired: b.expired, score: b.score, id: b.vecId },
  ));
  return scored.slice(0, depth);
}
