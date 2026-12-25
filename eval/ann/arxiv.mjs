import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { exactSearch, Index, MetricKind, ScalarKind } from 'usearch';

const revision = 'f8cba90dd718329d1efdf5c7a2c351ea36f6968a';
const dimensions = 768, fullRows = 2_288_300, count = 10_000, queryCount = 128, k = 10;
const metric = MetricKind.Cos;
const directory = process.env.ISLA_ARXIV_DIR;
assert.ok(directory, 'Set ISLA_ARXIV_DIR (see eval/README.md)');

function load(name, rows, sha256) {
  const bytes = readFileSync(join(directory, name));
  assert.equal(bytes.length, 8 + rows * dimensions * 4);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256);
  assert.equal(bytes.readUInt32LE(0), fullRows);
  assert.equal(bytes.readUInt32LE(4), dimensions);
  const data = new Float32Array(rows * dimensions);
  for (let i = 0; i < data.length; i++) {
    data[i] = bytes.readFloatLE(8 + i * 4);
    assert.ok(Number.isFinite(data[i]));
  }
  return data;
}

const data = load('abstract.e5-base-v2.fbin', count, 'ef7406fd07fbce06f0aad408f5f7b8a6f871ff449f658c8e17d1ec37a82ff30f');
const batch = load('query.fbin', queryCount, '2c895727ef5398b1923760ab0a03f2fb5b0da0ba5a6fb02eb8a24a5c7dbc7c0d');
// Allocate zero-offset typed arrays for the native exactSearch binding.
const queries = Array.from({ length: queryCount }, (_, i) => batch.slice(i * dimensions, (i + 1) * dimensions));
const p95 = values => +values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1].toFixed(3);
const measure = search => {
  for (const query of queries.slice(0, 8)) search(query);
  const times = [], keys = [];
  for (const query of queries) {
    const start = performance.now();
    const found = Array.from(search(query).keys, Number);
    times.push(performance.now() - start);
    assert.equal(new Set(found).size, k);
    assert.ok(found.every(id => Number.isInteger(id) && id >= 0 && id < count));
    keys.push(found);
  }
  return { p95Ms: p95(times), keys };
};

const exact = measure(query => exactSearch(data, query, dimensions, k, metric, 1));
for (const i of [0, queryCount - 1]) {
  const query = queries[i], scores = [];
  for (let row = 0; row < count; row++) {
    let product = 0, norm = 0;
    for (let d = 0; d < dimensions; d++) {
      const x = data[row * dimensions + d];
      product += x * query[d];
      norm += x * x;
    }
    assert.ok(norm > 0);
    scores.push(product / Math.sqrt(norm));
  }
  const threshold = scores.toSorted((a, b) => b - a)[k - 1];
  assert.ok(exact.keys[i].every(id => scores[id] >= threshold - 1e-6));
}

const keys = BigUint64Array.from({ length: count }, (_, i) => BigInt(i));
const arms = [[ScalarKind.F32, 128], [ScalarKind.I8, 128], [ScalarKind.I8, 512]].map(([quantization, expansion_search]) => {
  const index = new Index({ dimensions, metric, quantization, connectivity: 16, expansion_add: 128, expansion_search });
  const start = performance.now();
  index.add(keys, data, 1);
  const buildMs = Math.round(performance.now() - start);
  assert.equal(index.size(), count);
  const ann = measure(query => index.search(query, k, 1));
  const hits = ann.keys.reduce((sum, ids, i) => sum + ids.filter(id => exact.keys[i].includes(id)).length, 0);
  return { quantization, expansion_search, buildMs, p95Ms: ann.p95Ms, recallAt10: +(hits / (queryCount * k)).toFixed(4) };
});
console.log(JSON.stringify({ dataset: 'unum-cloud/ann-arxiv-2m', revision, count, queryCount, dimensions, metric, k,
  exactP95Ms: exact.p95Ms, arms }, null, 2));
