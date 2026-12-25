import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { AccessAuthority } from '../dist/common/access.js';
import { mergeConfig } from '../dist/config/config.js';
import { createEngine } from '../dist/engine/engine.js';
import { cachedUsearch, loadUsearch } from '../dist/vectors/exact-scan.js';
import { acquireLock, openMemoryDb } from '../dist/storage/db.js';

const dimensions = 1024;
const positive = Array(dimensions).fill(127);
const mixed = positive.map((value, index) => (index % 3 === 0 ? -value : value));
const negative = positive.map(value => -value);
const patterns = { alpha: positive, beta: mixed };

/** Mirrors `quantize()` in `embedding.ts` so seeded rows match the loopback query vectors. */
function quantize(input) {
  const norm = Math.sqrt(input.reduce((sum, value) => sum + value * value, 0));
  const output = Buffer.alloc(input.length);
  for (let i = 0; i < input.length; i++) output.writeInt8(Math.round(input[i] / norm * 127), i);
  return output;
}

test('two-phase exact scan returns exactly what the JS full scan returns', { timeout: 20_000 }, async t => {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, 'isla-exact-parity-'));
  const dir = join(root, '42');
  mkdirSync(dir);
  const unlock = acquireLock(dir);
  const db = openMemoryDb(dir, 'FULL');
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const part of request) chunks.push(part);
    const { input } = JSON.parse(Buffer.concat(chunks));
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ data: input.map((text, index) => ({ index, embedding: patterns[text] ?? positive })) }));
  });
  let handle;
  t.after(async () => {
    await handle?.stopWorker();
    try { db.close(); } finally { unlock(); }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    const resolved = realpathSync(root);
    assert.equal(dirname(resolved), parent);
    assert.match(basename(resolved), /^isla-exact-parity-[a-z0-9]{6}$/i);
    rmSync(resolved, { recursive: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const bot = { platform: 'onebot', accountId: '42' };
  const authority = new AccessAuthority();
  const ctx = authority.issue(bot, { role: 'user', requesterId: '100', messageType: 'group', chatId: '10',
    capabilities: ['read_memory'] });
  const config = mergeConfig({}, { triggers: { pollIntervalMs: 60_000 },
    embedding: { mode: 'cloud', dimensions, model: 'loopback', baseUrl: `http://127.0.0.1:${server.address().port}/v1` } });
  handle = createEngine({ bot, db, authority, getConfig: () => config, saveConfig() {}, touch() {}, shutdown() {} });
  const { engine } = handle;

  const now = 1_760_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const rows = [
    { id: 'a1', content: 'alpha claim one', vector: positive },
    { id: 'a2', content: 'alpha claim two', vector: mixed },
    { id: 'a3', content: 'alpha claim three', vector: negative },
    { id: 'b1', content: 'beta claim', vector: mixed },
    { id: 'e1', content: 'alpha expired note', vector: positive, temporal: 'transient', expires: now - 1_000 },
    { id: 'd1', content: 'alpha tentative note', status: 'tentative' },
    { id: 'o1', content: 'alpha other chat', vector: positive, chat: '11' },
    { id: 'n1', content: 'alpha plain note', vector: positive },
  ];
  db.transaction(() => {
    const insert = db.prepare(`INSERT INTO semantic_memories (
      id, scope_type, chat_id, subject_id, category, sub_category, content, content_segmented,
      status, origin, temporal_type, valid_until, evidence_count, last_evidence_day,
      created_at, last_supported_at, updated_at, deleted
    ) VALUES (?, 'group', ?, NULL, 'domain_fact', NULL, ?, ?, ?, 'auto', ?, ?, 1, '2026-12-08', ?, ?, ?, 0)`);
    const insertVecEntry = db.prepare(`INSERT INTO vector_entries (target_type, target_id, scope_type, chat_id, subject_id, active)
      VALUES ('semantic', ?, 'group', ?, NULL, ?)`);
    const putVector = db.prepare('INSERT INTO memory_vectors (vec_id, generation, vec) VALUES (?, 1, ?)');
    for (const row of rows) {
      const chat = row.chat ?? '10';
      const status = row.status ?? 'confirmed';
      insert.run(row.id, chat, row.content, row.content, status, row.temporal ?? 'permanent', row.expires ?? null, now, now, now);
      const vecId = insertVecEntry.run(row.id, chat, status === 'confirmed' ? 1 : 0).lastInsertRowid;
      if (row.vector) putVector.run(vecId, quantize(row.vector));
    }
  })();

  const options = { keywords: ['alpha', 'beta'], limit: 8 };
  assert.equal(cachedUsearch(), undefined, 'the fixture starts before the native module is loaded');
  const js = await engine.searchMemory(ctx, options);
  assert.ok(js.items.length > 0);
  assert.ok(js.items.some(hit => hit.id === 'a1'));
  assert.ok(js.items.some(hit => hit.id === 'n1'));
  assert.ok(!js.items.some(hit => hit.id === 'd1' || hit.id === 'e1' || hit.id === 'o1'));

  await loadUsearch();
  assert.ok(cachedUsearch(), 'the native module is now available');
  const native = await engine.searchMemory(ctx, options);
  assert.deepEqual(native, js, 'native exact scan must match the JS fallback bit for bit');

  const gated = await engine.searchMemory(ctx, { keywords: ['alpha'], limit: 10, evidenceGate: { minVectorCosine: 0.2 } });
  const keyed = new Map(gated.items.map(hit => [hit.id, hit]));
  assert.equal(keyed.has('e1'), false, 'gated vector and FTS both drop expired facts');
  assert.equal(keyed.has('d1'), false, 'tentative rows are never visible');
  assert.ok(keyed.has('a1'));
  assert.ok(keyed.has('a2'));
});
