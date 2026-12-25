import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mergeConfig } from '../dist/config/config.js';
import { embed, embeddingFingerprint, normalizeEmbeddingConfig } from '../dist/llm/embedding.js';

const modelDir = join(process.env.LOCALAPPDATA ?? homedir(), 'isla-memory', 'models', 'bge-small-zh-v1.5');
const requireFromTest = createRequire(import.meta.url);

// `onnxruntime-node` 是 embedding-onnx 的可选 peer 依赖，本地/CI 都未必安装。
// 与模型文件一样，它缺失时真实编码用例应当跳过，而不是把可选环境缺失报成失败。
const missingOnnxRuntime = (() => {
  let packageRoot;
  try {
    packageRoot = dirname(dirname(requireFromTest.resolve('@isla-memory/embedding-onnx')));
  } catch {
    packageRoot = fileURLToPath(new URL('../packages/embedding-onnx', import.meta.url));
  }
  try {
    createRequire(join(packageRoot, 'package.json')).resolve('onnxruntime-node');
    return undefined;
  } catch {
    return 'optional peer dependency onnxruntime-node is not installed';
  }
})();
const missingModel = existsSync(join(modelDir, 'tokenizer.json')) ? undefined : `model not present at ${modelDir}`;

test('declarative onnx mode resolves to a local custom provider without touching the runtime', () => {
  const provider = normalizeEmbeddingConfig({ mode: 'onnx', modelDir, dimensions: 512 }, false);
  assert.equal(provider.mode, 'custom_provider');
  assert.equal(provider.destination, 'local');
  assert.equal(provider.dimensions, 512);
  assert.match(provider.fingerprint, /^onnx:/);
  assert.notEqual(
    embeddingFingerprint(provider),
    embeddingFingerprint(normalizeEmbeddingConfig({ mode: 'onnx', modelDir: `${modelDir}-other`, dimensions: 512 }, false)),
  );
});

test('mergeConfig normalizes onnx mode and accepts a 512-d embedding with ANN enabled', () => {
  const config = mergeConfig({}, {
    embedding: { mode: 'onnx', modelDir, dimensions: 512 },
    retrieval: { annIndex: 'enabled' },
  });
  assert.equal(config.embedding.mode, 'custom_provider');
  assert.equal(config.embedding.dimensions, 512);
});

test('declarative onnx mode validates its serializable fields', () => {
  assert.throws(() => normalizeEmbeddingConfig({ mode: 'onnx', modelDir: '', dimensions: 512 }, false), /modelDir/);
  assert.throws(() => normalizeEmbeddingConfig({ mode: 'onnx', modelDir, dimensions: 768 }, false), /512 or 1024/);
  assert.throws(
    () => normalizeEmbeddingConfig({ mode: 'onnx', modelDir, dimensions: 512, pooling: 'max' }, false),
    /cls or mean/,
  );
  assert.throws(
    () => normalizeEmbeddingConfig({ mode: 'onnx', modelDir, dimensions: 512, maxSequenceLength: 0 }, false),
    /maxSequenceLength/,
  );
});

test('declarative onnx mode encodes through the optional package', {
  skip: missingModel ?? missingOnnxRuntime ?? false,
}, async () => {
  const provider = normalizeEmbeddingConfig({ mode: 'onnx', modelDir, dimensions: 512, pooling: 'cls' }, false);
  try {
    const [vector] = await embed(provider, ['记忆系统灰度测试'], AbortSignal.timeout(60_000));
    assert.equal(vector.length, 512);
    assert.ok(vector.some((byte) => byte !== 0));
  } finally {
    await provider.dispose?.();
  }
});
