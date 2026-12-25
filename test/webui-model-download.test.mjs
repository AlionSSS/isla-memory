import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createModelDownloadManager } from '../dist/webui/model-downloads.js';

const manifest = {
  id: 'fake-model',
  label: 'Fake',
  repo: 'fixture/fake-model',
  revision: 'main',
  dimensions: 512,
  pooling: 'cls',
  files: [
    { path: 'a.bin', bytes: 100, sha256: 'a' },
    { path: 'b.bin', bytes: 50, sha256: 'b' },
  ],
};

test('embedding model downloads deduplicate, report progress, and complete', async () => {
  let reportProgress;
  let release;
  let fetches = 0;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let receivedDir;
  const manager = createModelDownloadManager({
    modelRoot: 'D:/isla-memory/data/models',
    resolveManifest: (id) => {
      if (id !== manifest.id) throw new TypeError(`Unknown embedding model: ${id}`);
      return manifest;
    },
    fetchModel: async (id, options) => {
      fetches += 1;
      receivedDir = options.dir;
      reportProgress = options.onProgress;
      await gate;
      return {
        id,
        dir: options.dir,
        dimensions: manifest.dimensions,
        pooling: manifest.pooling,
        downloaded: manifest.files.map((file) => file.path),
        reused: [],
      };
    },
  });

  assert.throws(() => manager.start('missing'), /Unknown embedding model/);
  assert.equal(manager.status(manifest.id), null);

  const started = manager.start(manifest.id);
  assert.equal(started.status, 'downloading');
  assert.equal(started.total, 150);
  assert.equal(manager.start(manifest.id).status, 'downloading');

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fetches, 1);
  assert.match(String(receivedDir), /data[\\/]+models[\\/]+fake-model$/);
  reportProgress({ file: 'a.bin', received: 100, total: 100 });
  reportProgress({ file: 'b.bin', received: 30, total: 50 });
  const mid = manager.status(manifest.id);
  assert.equal(mid?.received, 130);
  assert.equal(mid?.file, 'b.bin');

  release();
  await new Promise((resolve) => setImmediate(resolve));
  const done = manager.status(manifest.id);
  assert.equal(done?.status, 'done');
  assert.equal(done?.received, 150);
  assert.equal(done?.file, null);
});

test('embedding model downloads surface errors and allow retry', async () => {
  let shouldFail = true;
  let fetches = 0;
  const manager = createModelDownloadManager({
    resolveManifest: () => manifest,
    fetchModel: async () => {
      fetches += 1;
      if (shouldFail) throw new Error('network down');
      return {
        id: manifest.id,
        dir: '/tmp/fake-model',
        dimensions: manifest.dimensions,
        pooling: manifest.pooling,
        downloaded: manifest.files.map((file) => file.path),
        reused: [],
      };
    },
  });

  manager.start(manifest.id);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(manager.status(manifest.id)?.status, 'error');
  assert.match(manager.status(manifest.id)?.error ?? '', /network down/);

  shouldFail = false;
  manager.start(manifest.id);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fetches, 2);
  assert.equal(manager.status(manifest.id)?.status, 'done');
});
