import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { embeddingModel } from '../dist/llm/model-fetch.js';
import { mergeConfig } from '../dist/config/config.js';
import { DEFAULT_LOCAL_ONNX_MODEL_ID, seedDefaultOnnxEmbedding } from '../dist/webui/model-discovery.js';

function createTempDir() {
  return mkdtempSync(join(tmpdir(), 'isla-seed-onnx-'));
}

function writeFakeModelFiles(dataDir, modelId) {
  const manifest = embeddingModel(modelId);
  const modelDir = join(dataDir, 'models', modelId);
  for (const file of manifest.files) {
    const target = join(modelDir, ...file.path.split('/'));
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, Buffer.alloc(file.bytes));
  }
  return modelDir;
}

test('seedDefaultOnnxEmbedding enables bundled bge-small-zh-v1.5 with dataDir-relative path', () => {
  const dataDir = createTempDir();
  try {
    writeFileSync(join(dataDir, 'isla-memory.config.json'), JSON.stringify({ botName: 'IslaTest' }));
    writeFakeModelFiles(dataDir, DEFAULT_LOCAL_ONNX_MODEL_ID);

    const seeded = seedDefaultOnnxEmbedding(dataDir, { isPackageAvailable: () => true });
    assert.deepEqual(seeded, {
      modelId: 'bge-small-zh-v1.5',
      modelDir: 'models/bge-small-zh-v1.5',
      dimensions: 512,
    });

    const saved = JSON.parse(readFileSync(join(dataDir, 'isla-memory.config.json'), 'utf8'));
    assert.equal(saved.botName, 'IslaTest');
    assert.deepEqual(saved.embedding, {
      mode: 'onnx',
      modelDir: 'models/bge-small-zh-v1.5',
      dimensions: 512,
      pooling: 'cls',
    });

    // Fingerprint remains stable across moved/copied dataDir roots.
    const cfgA = mergeConfig({}, saved, { dataDir: join('D:', 'old-root', 'data') });
    const cfgB = mergeConfig({}, saved, { dataDir: join('E:', 'new-root', 'data') });
    assert.equal(cfgA.embedding.mode, 'custom_provider');
    assert.equal(cfgB.embedding.mode, 'custom_provider');
    assert.equal(cfgA.embedding.fingerprint, cfgB.embedding.fingerprint);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('seedDefaultOnnxEmbedding does not overwrite explicit config or write when unavailable/missing', () => {
  const explicitDir = createTempDir();
  const missingModelDir = createTempDir();
  const missingPkgDir = createTempDir();
  try {
    writeFakeModelFiles(explicitDir, DEFAULT_LOCAL_ONNX_MODEL_ID);
    writeFileSync(
      join(explicitDir, 'isla-memory.config.json'),
      JSON.stringify({ embedding: { mode: 'disabled' } }),
    );
    assert.equal(seedDefaultOnnxEmbedding(explicitDir, { isPackageAvailable: () => true }), null);
    assert.deepEqual(
      JSON.parse(readFileSync(join(explicitDir, 'isla-memory.config.json'), 'utf8')).embedding,
      { mode: 'disabled' },
    );

    assert.equal(seedDefaultOnnxEmbedding(missingModelDir, { isPackageAvailable: () => true }), null);

    writeFakeModelFiles(missingPkgDir, DEFAULT_LOCAL_ONNX_MODEL_ID);
    assert.equal(seedDefaultOnnxEmbedding(missingPkgDir, { isPackageAvailable: () => false }), null);
  } finally {
    rmSync(explicitDir, { recursive: true, force: true });
    rmSync(missingModelDir, { recursive: true, force: true });
    rmSync(missingPkgDir, { recursive: true, force: true });
  }
});
