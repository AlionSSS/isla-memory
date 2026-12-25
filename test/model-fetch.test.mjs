import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fetchEmbeddingModel, fetchManifest } from '../dist/llm/model-fetch.js';

const digest = (buffer) => createHash('sha256').update(buffer).digest('hex');
const weights = Buffer.from('fixture-weights');
const tokenizer = Buffer.from('{"model":{"type":"WordPiece"}}');
const manifest = {
  id: 'fixture', label: 'fixture', repo: 'scope/fixture', revision: 'main', dimensions: 8, pooling: 'cls',
  files: [
    { path: 'onnx/model.onnx', bytes: weights.length, sha256: digest(weights) },
    { path: 'tokenizer.json', bytes: tokenizer.length, sha256: digest(tokenizer) },
  ],
};

function scratch(t) {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, 'isla-model-fetch-'));
  t.after(() => {
    const resolved = realpathSync(root);
    assert.equal(dirname(resolved), parent);
    assert.match(relative(parent, resolved), /^isla-model-fetch-[a-z0-9]+$/i);
    rmSync(resolved, { recursive: true });
  });
  return root;
}

async function serve(t, routes) {
  const server = createServer((request, response) => {
    const body = routes[request.url];
    if (body === undefined) {
      response.writeHead(404).end('not found');
      return;
    }
    response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('downloads every manifest file, verifies checksums and reuses the second time', async (t) => {
  const endpoint = await serve(t, {
    '/scope/fixture/resolve/main/onnx/model.onnx': weights,
    '/scope/fixture/resolve/main/tokenizer.json': tokenizer,
  });
  const dir = scratch(t);
  const progress = [];
  const first = await fetchManifest(manifest, { dir, endpoint, onProgress: (item) => progress.push(item) });
  assert.deepEqual(first.downloaded.sort(), ['onnx/model.onnx', 'tokenizer.json']);
  assert.deepEqual(first.reused, []);
  assert.equal(first.dimensions, 8);
  assert.deepEqual(readFileSync(join(dir, 'onnx', 'model.onnx')), weights);
  assert.deepEqual(readFileSync(join(dir, 'tokenizer.json')), tokenizer);
  assert.ok(progress.length >= 2);
  assert.ok(progress.every((item) => item.total > 0 && item.received <= item.total));

  const second = await fetchManifest(manifest, { dir, endpoint });
  assert.deepEqual(second.downloaded, []);
  assert.deepEqual(second.reused.sort(), ['onnx/model.onnx', 'tokenizer.json']);
});

test('rejects a corrupted download and removes the partial file', async (t) => {
  const endpoint = await serve(t, {
    '/scope/fixture/resolve/main/onnx/model.onnx': Buffer.from('tampered'),
    '/scope/fixture/resolve/main/tokenizer.json': tokenizer,
  });
  const dir = scratch(t);
  await assert.rejects(fetchManifest(manifest, { dir, endpoint, signal: AbortSignal.timeout(5000) }), /size mismatch|checksum mismatch/);
  assert.equal(existsSync(join(dir, 'onnx', 'model.onnx')), false);
  assert.equal(existsSync(join(dir, 'onnx', 'model.onnx.download')), false);
});

test('unknown model ids fail closed', async () => {
  await assert.rejects(fetchEmbeddingModel('made-up-model', { dir: tmpdir() }), /Unknown embedding model/);
});
