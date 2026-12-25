import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMatrix, cachedUsearch, loadUsearch, rank } from '../dist/vectors/exact-scan.js';

function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13; state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5; state >>>= 0;
    return state;
  };
}

function randomVector(next, dimensions) {
  const vector = new Int8Array(dimensions);
  for (let i = 0; i < dimensions; i++) vector[i] = (next() & 0xff) - 128;
  return vector;
}

function sourceRows(vectors, expires = []) {
  return vectors.map((vec, index) => ({
    rowid: index + 1,
    vec: Buffer.from(vec),
    expires: expires[index] ?? null,
  }));
}

function rowDot(matrix, query, slot) {
  let sum = 0;
  const offset = slot * matrix.dimensions;
  for (let i = 0; i < matrix.dimensions; i++) sum += matrix.data[offset + i] * query[i];
  return sum;
}

function rowSquare(matrix, slot) {
  let sum = 0;
  const offset = slot * matrix.dimensions;
  for (let i = 0; i < matrix.dimensions; i++) sum += matrix.data[offset + i] * matrix.data[offset + i];
  return sum;
}

/** Independent JS full scan mirroring the former memory-read/post-ANN ranking. */
function reference(matrix, query, depth, { minCosine, now = Date.now(), excludeExpired, positiveOnly = true } = {}) {
  const gated = minCosine !== undefined;
  let querySquare = 0;
  for (const value of query) querySquare += value * value;
  const queryNorm = gated ? Math.sqrt(querySquare) : 1;
  const rows = [];
  for (let slot = 0; slot < matrix.count; slot++) {
    const expires = matrix.expires[slot];
    const isExpired = expires !== null && expires <= now;
    if ((excludeExpired ?? gated) && isExpired) continue;
    const norm = gated ? Math.sqrt(rowSquare(matrix, slot)) : 1;
    const score = gated ? rowDot(matrix, query, slot) / (norm * queryNorm || 1) : rowDot(matrix, query, slot);
    if (positiveOnly && !(score > 0)) continue;
    if (gated && !(score >= minCosine)) continue;
    rows.push({ rowid: matrix.rowids[slot], score, expired: isExpired });
  }
  rows.sort((a, b) => Number(a.expired) - Number(b.expired) || b.score - a.score || b.rowid - a.rowid);
  return rows.slice(0, depth);
}

function lib() {
  const loaded = cachedUsearch();
  assert.ok(loaded, 'usearch must be loaded before ranking');
  return loaded;
}

test('shared loader resolves usearch lazily for every caller', async () => {
  assert.equal(cachedUsearch(), undefined);
  const loaded = await loadUsearch();
  assert.equal(await loadUsearch(), loaded);
  assert.equal(cachedUsearch(), loaded);
});

test('native exact ranking matches the JS integer full scan bit for bit', async () => {
  for (const dimensions of [32, 512, 1024]) {
    for (const seed of [7, 91]) {
      const next = rng(seed);
      const vectors = Array.from({ length: 300 }, () => randomVector(next, dimensions));
      const query = randomVector(next, dimensions);
      const now = 1_000_000;
      const expires = vectors.map((_, index) => (index % 7 === 0 ? now - 5 : index % 11 === 0 ? now + 5 : null));
      const matrix = buildMatrix(sourceRows(vectors, expires), dimensions);
      for (const depth of [1, 10, 50]) {
        const expected = reference(matrix, query, depth, { now });
        const outcome = rank(matrix, query, depth, { lib: lib(), now });
        const label = `dims=${dimensions} seed=${seed} depth=${depth}`;
        assert.equal(outcome.status, 'ranked', label);
        assert.deepEqual(outcome.rows, expected, label);
      }
    }
  }
});

test('expired rows are demoted rather than dropped without a cosine gate', async () => {
  const now = 10_000;
  const dimensions = 4;
  const high = Int8Array.from([100, 0, 0, 0]);
  const mid = Int8Array.from([50, 0, 0, 0]);
  const low = Int8Array.from([5, 0, 0, 0]);
  const query = Int8Array.from([1, 0, 0, 0]);
  const matrix = buildMatrix(sourceRows([high, mid, low], [now - 1, null, null]), dimensions);
  const outcome = rank(matrix, query, 2, { lib: lib(), now });
  assert.deepEqual(outcome.rows.map(row => row.rowid), [2, 3]);
  assert.deepEqual(outcome.rows.map(row => row.expired), [false, false]);

  const allExpired = buildMatrix(sourceRows([high, mid, low], [now - 1, now - 2, now - 3]), dimensions);
  const demoted = rank(allExpired, query, 2, { lib: lib(), now });
  assert.deepEqual(demoted.rows.map(row => row.rowid), [1, 2]);
  assert.deepEqual(demoted.rows.map(row => row.expired), [true, true]);
});

test('score ties break by descending rowid and force expansion up to the row count', async () => {
  const dimensions = 8;
  const vector = new Int8Array(dimensions).fill(3);
  const query = new Int8Array(dimensions).fill(1);
  const vectors = Array.from({ length: 200 }, () => vector);
  const matrix = buildMatrix(sourceRows(vectors), dimensions);
  const outcome = rank(matrix, query, 2, { lib: lib() });
  assert.equal(outcome.status, 'ranked');
  assert.deepEqual(outcome.rows.map(row => row.rowid), [200, 199]);
  assert.equal(outcome.scanned, 200);
});

test('hitting the overfetch cap signals the JS full-scan fallback', async () => {
  const dimensions = 16;
  const query = new Int8Array(dimensions).fill(1);
  const vector = new Int8Array(dimensions).fill(2);
  const vectors = Array.from({ length: 1_000 }, () => vector);
  const matrix = buildMatrix(sourceRows(vectors), dimensions);
  const outcome = rank(matrix, query, 10, { lib: lib() });
  assert.equal(outcome.status, 'scan-limit');
  assert.equal(outcome.scanned, 4 * (10 + 64));
});

test('a window whose ceiling cannot pass the filters ends the scan early', async () => {
  const dimensions = 16;
  const query = new Int8Array(dimensions).fill(1);
  const negative = new Int8Array(dimensions);
  negative[0] = -1;
  const allNegative = buildMatrix(sourceRows(Array.from({ length: 1_000 }, () => negative)), dimensions);
  const none = rank(allNegative, query, 10, { lib: lib() });
  assert.deepEqual(none, { status: 'ranked', rows: [], scanned: 10 + 64 });

  const aligned = new Int8Array(dimensions).fill(2);
  const orthogonal = new Int8Array(dimensions);
  orthogonal[0] = 1;
  const gated = buildMatrix(sourceRows([aligned, ...Array.from({ length: 1_000 }, () => orthogonal)]), dimensions);
  const few = rank(gated, query, 10, { lib: lib(), minCosine: 0.5 });
  assert.equal(few.status, 'ranked');
  assert.deepEqual(few.rows.map(row => row.rowid), [1]);
  assert.equal(few.scanned, 10 + 64);
});

test('an expired backlog that hides live rows also signals the fallback', async () => {
  const dimensions = 8;
  const query = new Int8Array(dimensions).fill(1);
  const vector = new Int8Array(dimensions).fill(2);
  const now = 5_000;
  const vectors = Array.from({ length: 1_000 }, () => vector);
  const matrix = buildMatrix(sourceRows(vectors, vectors.map(() => now - 1)), dimensions);
  const outcome = rank(matrix, query, 10, { lib: lib(), now });
  assert.equal(outcome.status, 'scan-limit');
});

test('empty matrices, oversized depth and width mismatches are handled explicitly', async () => {
  const empty = buildMatrix([], 512);
  assert.equal(empty.count, 0);
  assert.deepEqual(rank(empty, new Int8Array(512), 10, { lib: lib() }), { status: 'ranked', rows: [], scanned: 0 });

  const query = Int8Array.from([1, 0, 0, 0]);
  const matrix = buildMatrix(sourceRows([
    Int8Array.from([3, 0, 0, 0]),
    Int8Array.from([2, 0, 0, 0]),
    Int8Array.from([1, 0, 0, 0]),
  ]), 4);
  const wide = rank(matrix, query, 10, { lib: lib() });
  assert.deepEqual(wide.rows.map(row => row.rowid), [1, 2, 3]);
  assert.equal(wide.scanned, 3);

  assert.throws(() => rank(matrix, new Int8Array(3), 2, { lib: lib() }), /expected 4/);
  assert.throws(() => buildMatrix([{ rowid: 1, vec: Buffer.alloc(3), expires: null }], 4), /expected 4/);
});

test('the cosine gate applies its threshold and excludes expired rows', async () => {
  const now = 9_000;
  const dimensions = 4;
  const query = Int8Array.from([1, 0, 0, 0]);
  const aligned = Int8Array.from([10, 0, 0, 0]);
  const diagonal = Int8Array.from([10, 10, 0, 0]);
  const orthogonal = Int8Array.from([0, 10, 0, 0]);
  const matrix = buildMatrix(sourceRows([aligned, diagonal, orthogonal, aligned], [null, null, null, now - 1]), dimensions);
  const outcome = rank(matrix, query, 5, { lib: lib(), minCosine: 0.5, now });
  assert.equal(outcome.status, 'ranked');
  assert.deepEqual(outcome.rows.map(row => row.rowid), [1, 2]);
  assert.equal(outcome.rows[0].score, 1);
  assert.ok(Math.abs(outcome.rows[1].score - Math.SQRT1_2) < 1e-15);
  const strict = rank(matrix, query, 5, { lib: lib(), minCosine: 0.9, now });
  assert.deepEqual(strict.rows.map(row => row.rowid), [1]);
});

test('1536-dim products that collapse in float32 still return the exact JS order', async () => {
  const exactOrder = async (dimensions) => {
    const query = new Int8Array(dimensions).fill(127);
    query[dimensions - 1] = 1;
    const best = new Int8Array(dimensions).fill(127);
    const worse = new Int8Array(dimensions).fill(127);
    worse[dimensions - 1] = 126;
    let bestDot = 0;
    let worseDot = 0;
    for (let i = 0; i < dimensions; i++) {
      bestDot += best[i] * query[i];
      worseDot += worse[i] * query[i];
    }
    assert.equal(bestDot - worseDot, 1);
    const vectors = [...Array.from({ length: dimensions - 2 }, () => new Int8Array(dimensions)), best, worse];
    const matrix = buildMatrix(sourceRows(vectors), dimensions);
    const outcome = rank(matrix, query, 2, { lib: lib() });
    assert.equal(outcome.status, 'ranked');
    assert.deepEqual(outcome.rows.map(row => row.rowid), [dimensions - 1, dimensions]);
    return { bestDot, worseDot };
  };

  const narrow = await exactOrder(1024);
  assert.notEqual(Math.fround(1 - narrow.bestDot), Math.fround(1 - narrow.worseDot));
  const wide = await exactOrder(1536);
  assert.equal(Math.fround(1 - wide.bestDot), Math.fround(1 - wide.worseDot));
});
