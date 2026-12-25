import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultRrfK } from '../../dist/config/config.js';

export const topK = 5;
export const minCosine = 0.5;
export const dimensions = 384;

/**
 * 语义评测的共享编码与融合辅助。
 *
 * 原 `npm run eval:ann:semantic` 入口依赖已移除的 `memories` 表与 `retrieveContext`，
 * 已随失效评测面一起删除；这里只保留 `groupassist-rerank.mjs` 仍在使用的纯函数。
 */
export function encode(rows, queries = [], quantization = 'i8') {
  assert.ok(quantization === 'i8' || quantization === 'f32');
  const { ISLA_SEMANTIC_PYTHON: python, ISLA_SEMANTIC_MODEL_DIR: modelDir } = process.env;
  assert.ok(python && modelDir, 'Set ISLA_SEMANTIC_PYTHON and ISLA_SEMANTIC_MODEL_DIR (see eval/README.md)');
  const inputs = [...new Set([...rows.map(row => `passage: ${row.content}`), ...queries.map(q => `query: ${q.text}`)])];
  const vectors = JSON.parse(execFileSync(python, ['-X', 'utf8', fileURLToPath(new URL('./semantic-embed.py', import.meta.url)), modelDir], {
    input: JSON.stringify(inputs), encoding: 'utf8', timeout: 120_000, maxBuffer: 2 ** 24,
  }));
  assert.equal(vectors.length, inputs.length);
  return new Map(inputs.map((input, i) => {
    const vector = vectors[i];
    const norm = Math.hypot(...vector);
    assert.ok(vector.length === dimensions && Number.isFinite(norm) && norm > 0);
    return [input, quantization === 'f32' ? Float32Array.from(vector, value => value / norm) :
      Int8Array.from(vector, value => Math.round(value / norm * 127))];
  }));
}

export function dot(a, b) {
  let value = 0;
  for (let i = 0; i < a.length; i++) value += a[i] * b[i];
  return value;
}

export function fuse(lexical, semantic, limit = topK) {
  const results = new Map();
  for (const list of [lexical, semantic]) list.forEach((id, rank) => {
    results.set(id, (results.get(id) ?? 0) + 1 / (defaultRrfK + 1 + rank));
  });
  return [...results.keys()].sort((a, b) => results.get(b) - results.get(a) ||
    Number(lexical.includes(b)) - Number(lexical.includes(a)) || b - a).slice(0, limit);
}
