import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { BotRegistry, createAnnEvaluationRegistry } from '../dist/engine/registry.js';
import { segmentForIndex } from '../dist/common/text.js';
import { modelServer, prompts } from './support/fake-model.mjs';
import { openTestEngine } from './support/robots.mjs';

function withTempDir(fn) {
  const parent = realpathSync(tmpdir());
  const dir = mkdtempSync(join(parent, 'isla-m6a-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function makeVector(seed, dimensions, peak = 4) {
  const arr = new Float32Array(dimensions);
  for (let i = 0; i < dimensions; i++) {
    const h = Math.imul(seed + 1, 2654435761) ^ Math.imul(i + 1, 2246822519);
    arr[i] = (((h >>> 24) % 9) - 4) / 127;
  }
  const slot = Math.abs(seed) % dimensions;
  arr[slot] = (peak * 25) / 127;
  arr[(slot + 1) % dimensions] = (peak * 20) / 127;
  return arr;
}

function axisVector(dimensions, axis, value = 1) {
  const arr = new Float32Array(dimensions);
  arr[axis] = value;
  return arr;
}

async function until(check, label = 'condition') {
  for (let i = 0; i < 400; i++) {
    const result = await check();
    if (result) return result;
    await wait(10);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function parseJsonlMessages(userPrompt) {
  return userPrompt.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line)).filter(row => !row.ctx);
}

function extractEpisodesJson(body) {
  const rows = parseJsonlMessages(prompts(body).userPrompt);
  return JSON.stringify({
    episodes: rows.map(row => ({
      topic: row.text.slice(0, 60),
      summary: row.text,
      outcome: 'resolved',
      salienceScore: 2,
      eventDateStart: '2026-12-08',
      eventDateEnd: '2026-12-08',
      participantIds: row.uid ? [row.uid] : [],
      sourceMessageIds: [row.id],
    })),
  });
}

function seedMemory(db, { vecId, id, scopeType = 'group', chatId = '10', content, generation = 1, vec }) {
  const now = Date.now();
  db.prepare(`INSERT INTO semantic_memories (id, scope_type, chat_id, subject_id, category, sub_category,
    content, content_segmented, status, origin, temporal_type, valid_until, created_at, last_supported_at, updated_at, deleted)
    VALUES (?, ?, ?, NULL, 'domain_fact', NULL, ?, ?, 'confirmed', 'auto', 'permanent', NULL, ?, ?, ?, 0)`)
    .run(id, scopeType, chatId, content, segmentForIndex(content), now, now, now);
  db.prepare(`INSERT INTO vector_entries (vec_id, target_type, target_id, scope_type, chat_id, subject_id, valid_until, active)
    VALUES (?, 'semantic', ?, ?, ?, NULL, NULL, 1)`)
    .run(vecId, id, scopeType, chatId);
  if (vec) {
    const buf = Buffer.alloc(vec.length);
    let maxAbs = 0;
    for (let i = 0; i < vec.length; i++) maxAbs = Math.max(maxAbs, Math.abs(vec[i]));
    let sumSq = 0;
    for (let i = 0; i < vec.length; i++) sumSq += (vec[i] / maxAbs) ** 2;
    const norm = maxAbs * Math.sqrt(sumSq);
    for (let i = 0; i < vec.length; i++) buf.writeInt8(Math.round(vec[i] / norm * 127), i);
    db.prepare('INSERT INTO memory_vectors(vec_id, generation, vec) VALUES (?, ?, ?)').run(vecId, generation, buf);
  }
}

class MockCustomProvider {
  constructor({ fingerprint, dimensions, destination = 'local', resolve }) {
    this.mode = 'custom_provider';
    this.fingerprint = fingerprint;
    this.dimensions = dimensions;
    this.destination = destination;
    this.resolve = resolve;
    this.calls = [];
    this.disposeCalls = 0;
    this.tag = `${fingerprint}:${dimensions}`;
  }

  async embedBatch(texts, signal) {
    this.calls.push([...texts]);
    return this.resolve(texts, signal, this.tag);
  }

  dispose() {
    this.disposeCalls++;
  }
}

test('custom_provider validates contract, preserves this/Float32Array/abort, and deduplicates dispose across bots', async (t) => withTempDir(async (root) => {
  const badReg = new BotRegistry();
  await assert.rejects(badReg.init(root, {
    embedding: { mode: 'custom_provider', fingerprint: '   ', dimensions: 256, destination: 'local', embedBatch: async () => [] },
  }), /fingerprint/);
  await assert.rejects(badReg.init(root, {
    embedding: { mode: 'custom_provider', fingerprint: 'ok', dimensions: 0, destination: 'local', embedBatch: async () => [] },
  }), /dimensions/);
  await assert.rejects(badReg.init(root, {
    embedding: { mode: 'custom_provider', fingerprint: 'ok', dimensions: 256, destination: 'bogus', embedBatch: async () => [] },
  }), /destination/);
  await assert.rejects(badReg.init(root, {
    embedding: { mode: 'custom_provider', fingerprint: 'ok', dimensions: 256, destination: 'local', embedBatch: 'nope' },
  }), /embedBatch/);
  await assert.rejects(badReg.init(root, {
    collection: { allowExternalCloudModels: false },
    embedding: { mode: 'custom_provider', fingerprint: 'ok', dimensions: 256, destination: 'external', embedBatch: async () => [] },
  }), /explicit permission/);
  await assert.rejects(badReg.init(root, {
    embedding: { mode: 'custom_provider', fingerprint: 'ok', dimensions: 128, destination: 'local', embedBatch: async () => [] },
    retrieval: { annIndex: 'disabled' },
  }), /256/);

  let releaseHung;
  const hungPromise = new Promise(resolve => { releaseHung = resolve; });
  t.after(() => releaseHung?.());

  const shared = new MockCustomProvider({
    fingerprint: 'shared-onnx',
    dimensions: 256,
    resolve: async (texts) => {
      if (texts.includes('hang-forever')) {
        await hungPromise;
      }
      return texts.map(text => axisVector(256, text.includes('match-me') ? 0 : 1));
    },
  });

  const models = await modelServer(t);
  const registry = new BotRegistry();
  t.after(() => registry.shutdownAll());
  await registry.init(root, {
    retrieval: { annIndex: 'disabled' },
    triggers: { pollIntervalMs: 10, recallGracePeriodMs: 0, groupMsgThreshold: 1, minGroupExtractCooldownMs: 0, extractOverlapMessages: 0 },
    extractorLlm: models.extract((body) => extractEpisodesJson(body)),
    embedding: shared,
  });

  const botA = { platform: 'onebot', accountId: 'bot-a' };
  const botB = { platform: 'onebot', accountId: 'bot-b' };
  const engineA = await openTestEngine(registry, botA);
  const engineB = await openTestEngine(registry, botB);
  const ctxA = registry.createAccessContext(botA, {
    requesterId: '100', role: 'bot_owner', capabilities: ['read_memory', 'read_raw_episode', 'write_governance'], messageType: 'group', chatId: '10',
  });

  await engineA.handleOneBotEvent({
    platform: 'onebot', self_id: 'bot-a', post_type: 'message', message_type: 'group', group_id: '10',
    user_id: '100', message_id: 'm1', time: Date.now(), message: 'match-me secret phrase',
  });

  const dbA = new Database(join(root, 'bots', 'onebot_bot-a', 'memory.db'), { readonly: true });
  try {
    await until(() => dbA.prepare('SELECT count(*) FROM memory_vectors').pluck().get() === 1, 'vector backfill');

    const hit = await engineA.searchMemory(ctxA, { keywords: ['match-me'] });
    assert.equal(hit.items.length, 1);
    assert.ok(shared.calls.some(batch => batch.includes('match-me')));

    // AbortSignal cancels even if embedBatch ignores signal.
    const abort = new AbortController();
    const aborted = engineA.searchMemory(ctxA, { keywords: ['hang-forever'], signal: abort.signal });
    await until(() => shared.calls.some(batch => batch.includes('hang-forever')), 'hung embedBatch call');
    abort.abort();
    await assert.rejects(aborted, { name: 'AbortError' });

    // Idle eviction of botA must NOT dispose the shared provider; botB and reopened botA keep working.
    await registry.disposeBot(botA);
    assert.equal(shared.disposeCalls, 0);
    const reopenedA = await openTestEngine(registry, botA);
    assert.equal((await reopenedA.searchMemory(ctxA, { keywords: ['match-me'] })).items.length, 1);
    assert.ok(engineB);

    // Replacing botA's provider via updateConfig retires replacement only after migration cutover;
    // shared provider is STILL referenced by botB and #defaults, so it stays alive until shutdownAll.
    let releaseNext;
    const gateNext = new Promise(resolve => { releaseNext = resolve; });
    t.after(() => releaseNext?.());
    const botAOnly = new MockCustomProvider({
      fingerprint: 'bota-next',
      dimensions: 256,
      resolve: async (texts) => {
        await gateNext;
        return texts.map(() => axisVector(256, 0));
      },
    });
    await reopenedA.updateConfig(ctxA, {
        embedding: botAOnly,
    });
    assert.equal(shared.disposeCalls, 0);
    releaseNext();
    await until(() => dbA.prepare("SELECT value FROM system_meta WHERE key = 'active_vector_generation'").pluck().get() === '2', 'botA cutover');

    // Replacing botAOnly with a third provider (no other bot references botAOnly) disposes botAOnly once after cutover.
    const botAThird = new MockCustomProvider({
      fingerprint: 'bota-third',
      dimensions: 256,
      resolve: async (texts) => texts.map(() => axisVector(256, 0)),
    });
    await reopenedA.updateConfig(ctxA, {
        embedding: botAThird,
    });
    await until(() => botAOnly.disposeCalls === 1, 'unreferenced provider disposed after cutover');
    assert.equal(shared.disposeCalls, 0);

    await registry.shutdownAll();
    assert.equal(shared.disposeCalls, 1);
    assert.equal(botAOnly.disposeCalls, 1);
    assert.equal(botAThird.disposeCalls, 1);
  } finally {
    dbA.close();
    await registry.shutdownAll();
  }
}));

test('512d <-> 1024d dual-generation hot swap runs with zero journal noise, zero downtime, and concurrent recall/extract', async (t) => withTempDir(async (root) => {
  const vec512Target = makeVector(9001, 512, 5);
  const vec1024Target = makeVector(9002, 1024, 5);

  let holdQuery512;
  const heldQuery512Gate = new Promise(resolve => { holdQuery512 = resolve; });
  let releaseMigrationBatch2;
  const migrationBatch2Gate = new Promise(resolve => { releaseMigrationBatch2 = resolve; });
  t.after(() => { holdQuery512?.(); releaseMigrationBatch2?.(); });

  const provider512 = new MockCustomProvider({
    fingerprint: 'model-512',
    dimensions: 512,
    resolve: async (texts) => {
      if (texts.includes('held-512')) await heldQuery512Gate;
      return texts.map(text => text.includes('query-512') ? vec512Target : makeVector(12, 512, 3));
    },
  });

  let batches1024 = 0;
  let notifyBatch2Entered;
  const batch2Entered = new Promise(resolve => { notifyBatch2Entered = resolve; });
  const provider1024 = new MockCustomProvider({
    fingerprint: 'model-1024',
    dimensions: 1024,
    resolve: async (texts) => {
      batches1024++;
      if (batches1024 === 2) {
        notifyBatch2Entered();
        await migrationBatch2Gate;
      }
      return texts.map(text => (text.includes('query-1024') || text.includes('mid-migration'))
        ? vec1024Target
        : makeVector(34, 1024, 3));
    },
  });

  const provider512Return = new MockCustomProvider({
    fingerprint: 'model-512-v2',
    dimensions: 512,
    resolve: async (texts) => texts.map(() => vec512Target),
  });

  let db;
  let ann;
  const registry = createAnnEvaluationRegistry((_bot, conn) => {
    db = conn;
    return {
      options: { autoSchedule: false, minRowsToBuild: 64, rollAfter: 200 },
      onCreated(instance) { ann = instance; },
    };
  });
  t.after(() => registry.shutdownAll());

  const models = await modelServer(t);
  await registry.init(root, {
    triggers: { pollIntervalMs: 10, recallGracePeriodMs: 0, groupMsgThreshold: 1, minGroupExtractCooldownMs: 0, extractOverlapMessages: 0 },
    extractorLlm: models.extract((body) => extractEpisodesJson(body)),
    embedding: provider512,
    retrieval: { annIndex: 'enabled' },
  });

  const bot = { platform: 'onebot', accountId: '42' };
  const engine = await openTestEngine(registry, bot);
  await ann.waitForReady();
  const ownerCtx = registry.createAccessContext(bot, {
    requesterId: '100', role: 'bot_owner', capabilities: ['read_memory', 'read_raw_episode', 'write_governance'], messageType: 'group', chatId: '10',
  });

  // Ingest one real raw episode so we can recall it mid-migration, then seed 70 total memories at 512d.
  assert.equal((await engine.handleOneBotEvent({
    platform: 'onebot', self_id: '42', post_type: 'message', message_type: 'group', group_id: '10',
    user_id: '100', message_id: 'msg-recall-1', time: Date.now(), message: 'recalled mid-flight item',
  })).persisted, true);
  await until(() => db.prepare('SELECT count(*) FROM memory_vectors WHERE generation = 1').pluck().get() === 1, 'initial extracted vector');

  db.transaction(() => {
    for (let i = 2; i <= 70; i++) {
      seedMemory(db, {
        vecId: i + 10,
        id: `m-${i}`,
        content: `background alpha ${i}`,
        generation: 1,
        vec: i === 70 ? vec512Target : makeVector(i, 512, 3),
      });
    }
  })();

  const firstBuild = await ann.maintain();
  assert.equal(firstBuild.status, 'published');
  assert.equal(ann.isReady(1), true);

  const metaValue = (key) => db.prepare('SELECT value FROM system_meta WHERE key = ?').pluck().get(key);
  const seqBeforeMigration = Number(metaValue('vector_source_seq'));
  const journalBeforeMigration = db.prepare('SELECT count(*) FROM vector_index_journal').pluck().get();

  // Start hot swap 512d -> 1024d; pause after 1st batch (16 rows in gen 2).
  await engine.updateConfig(ownerCtx, {
    embedding: provider1024,
    retrieval: { annIndex: 'enabled' },
  });
  await batch2Entered;
  await until(() => db.prepare('SELECT count(*) FROM memory_vectors WHERE generation = 2').pluck().get() === 16, 'batch 1 gen 2 rows');

  assert.equal(metaValue('active_vector_generation'), '1');
  assert.equal(metaValue('pending_vector_generation'), '2');
  // Schema v12 triggers ignore pending generation inserts -> zero source seq or journal growth!
  assert.equal(Number(metaValue('vector_source_seq')), seqBeforeMigration);
  assert.equal(db.prepare('SELECT count(*) FROM vector_index_journal').pluck().get(), journalBeforeMigration);
  assert.equal(ann.shouldDeferDerivedWrites(), false);
  assert.equal(ann.isReady(1), true);

  // Foreground 512d ANN retrieval keeps working uninterrupted during migration!
  const live512 = await engine.searchMemory(ownerCtx, { keywords: ['query-512'], limit: 5 });
  assert.equal(live512.items[0]?.id, 'm-70');

  // Hold an in-flight gen-1 query across cutover boundary.
  const heldQuery = engine.searchMemory(ownerCtx, { keywords: ['held-512'], limit: 5 });
  await until(() => provider512.calls.some(batch => batch.includes('held-512')), 'held 512 query');

  // Concurrently recall msg-recall-1 and ingest a brand new message during migration. Recall only
  // redacts the raw message now, so the learned memory and its vector stay.
  assert.equal((await engine.handleOneBotEvent({
    platform: 'onebot', self_id: '42', post_type: 'notice', notice_type: 'group_recall', group_id: '10',
    user_id: '100', message_id: 'msg-recall-1', time: Date.now(),
  })).persisted, true);
  assert.equal(db.prepare('SELECT count(*) FROM memory_vectors WHERE vec_id = 1 AND generation = 1').pluck().get(), 1);

  assert.equal((await engine.handleOneBotEvent({
    platform: 'onebot', self_id: '42', post_type: 'message', message_type: 'group', group_id: '10',
    user_id: '100', message_id: 'msg-new-mid', time: Date.now(), message: 'mid-migration fresh signal',
  })).persisted, true);
  await until(() => db.prepare("SELECT count(*) FROM episodes WHERE summary = 'mid-migration fresh signal' AND deleted = 0").pluck().get() === 1,
    'mid-migration extraction');

  // Release 1024d migration and wait for atomic cutover to generation 2.
  releaseMigrationBatch2();
  await until(() => metaValue('active_vector_generation') === '2' && metaValue('pending_vector_generation') === undefined,
    'atomic cutover to generation 2');

  // Post-cutover: ONLY generation 2 (1024d) exists; the recalled message's memory is still embedded;
  // the mid-migration memory was embedded too!
  assert.deepEqual(
    db.prepare('SELECT DISTINCT generation, length(vec) AS dimensions FROM memory_vectors').all(),
    [{ generation: 2, dimensions: 1024 }],
  );
  assert.equal(db.prepare('SELECT count(*) FROM memory_vectors WHERE vec_id = 1').pluck().get(), 1);
  assert.equal(
    db.prepare(`SELECT count(*) FROM episodes e
      JOIN vector_entries ve ON ve.target_type = 'episode' AND ve.target_id = e.id
      JOIN memory_vectors v ON v.vec_id = ve.vec_id
      WHERE e.summary = 'mid-migration fresh signal' AND v.generation = 2`).pluck().get(),
    1,
  );
  // provider512 is still referenced by registry.#defaults, so it is kept alive until shutdownAll().
  assert.equal(provider512.disposeCalls, 0);

  // Release held 512d query after cutover: cleanly falls back to FTS with no dimension error or leak.
  holdQuery512();
  assert.deepEqual((await heldQuery).items, []);

  // ANN rebuilds at 1024d and serves generation 2 hits.
  await ann.waitForReady();
  assert.equal(ann.isReady(2), false);
  const rebuild1024 = await ann.maintain();
  assert.equal(rebuild1024.status, 'published');
  assert.equal(ann.isReady(2), true);
  const live1024 = await engine.searchMemory(ownerCtx, { keywords: ['query-1024'], limit: 5, evidenceGate: { minVectorCosine: 0.5 } });
  assert.ok(live1024.items.some(hit => hit.content === 'mid-migration fresh signal'));

  // Switch back 1024d -> 512d (generation 3) and verify bidirectional cutover succeeds.
  await engine.updateConfig(ownerCtx, {
    embedding: provider512Return,
    retrieval: { annIndex: 'enabled' },
  });
  await until(() => metaValue('active_vector_generation') === '3' && metaValue('pending_vector_generation') === undefined,
    'bidirectional cutover to generation 3');
  assert.deepEqual(
    db.prepare('SELECT DISTINCT generation, length(vec) AS dimensions FROM memory_vectors').all(),
    [{ generation: 3, dimensions: 512 }],
  );
  await registry.shutdownAll();
}));

test('migration rollback, crash/restart resume, and egress revocation on config change', async (t) => withTempDir(async (root) => withTempDir(async (egressRoot) => {
  // 1. Mid-migration rollback + 2. Crash/restart resume
  const registry = new BotRegistry();
  t.after(() => registry.shutdownAll());

  const p512 = new MockCustomProvider({
    fingerprint: 'p512',
    dimensions: 512,
    resolve: async (texts) => texts.map(() => makeVector(1, 512, 3)),
  });

  let batches = 0;
  let notifyBatch2;
  const batch2Ready = new Promise(resolve => { notifyBatch2 = resolve; });
  let releaseGate;
  const gate = new Promise(resolve => { releaseGate = resolve; });
  t.after(() => releaseGate?.());

  const p1024Paused = new MockCustomProvider({
    fingerprint: 'p1024',
    dimensions: 1024,
    resolve: async (texts) => {
      batches++;
      if (batches === 2) {
        notifyBatch2();
        await gate;
      }
      return texts.map(() => makeVector(2, 1024, 3));
    },
  });

  await registry.init(root, {
    embedding: p512,
  });
  const bot = { platform: 'onebot', accountId: '42' };
  const engine = await openTestEngine(registry, bot);
  const ownerCtx = registry.createAccessContext(bot, {
    requesterId: '100', role: 'bot_owner', capabilities: ['read_memory', 'write_governance'], messageType: 'group', chatId: '10',
  });

  const dbPath = join(root, 'bots', 'onebot_42', 'memory.db');
  const ro = new Database(dbPath, { readonly: true });
  t.after(() => ro.close());

  // Seed 20 memories + vectors in gen 1 directly via a temporary writable handle before restarting/updating,
  // or insert via extractor? Let's use a second migration-free registry setup or insert memories before init:
  await registry.disposeBot(bot);
  const rw = new Database(dbPath);
  try {
    rw.transaction(() => {
      for (let i = 1; i <= 20; i++) {
        seedMemory(rw, { vecId: i, id: `r-${i}`, content: `rollback item ${i}`, generation: 1, vec: makeVector(i, 512, 3) });
      }
    })();
  } finally {
    rw.close();
  }

  const engine2 = await openTestEngine(registry, bot);
  const meta = (key) => ro.prepare('SELECT value FROM system_meta WHERE key = ?').pluck().get(key);
  const seqBefore = Number(meta('vector_source_seq'));

  // Start 512 -> 1024, pause at batch 2 (16 rows in gen 2).
  await engine2.updateConfig(ownerCtx, { embedding: p1024Paused });
  await batch2Ready;
  await until(() => ro.prepare('SELECT count(*) FROM memory_vectors WHERE generation = 2').pluck().get() === 16, '16 pending rows');

  // Roll back to p512 mid-migration!
  await engine2.updateConfig(ownerCtx, { embedding: p512 });
  assert.equal(meta('active_vector_generation'), '1');
  assert.equal(meta('pending_vector_generation'), undefined);
  assert.deepEqual(
    ro.prepare('SELECT generation, count(*) AS cnt FROM memory_vectors GROUP BY generation').all(),
    [{ generation: 1, cnt: 20 }],
  );
  assert.equal(Number(meta('vector_source_seq')), seqBefore);

  // Now test crash/restart resume: switch to a fresh paused 1024d provider, commit 16 rows, then dispose & reopen.
  let batchesB = 0;
  let notifyBatch2B;
  const batch2BReady = new Promise(resolve => { notifyBatch2B = resolve; });
  let releaseGateB;
  const gateB = new Promise(resolve => { releaseGateB = resolve; });
  t.after(() => releaseGateB?.());
  const p1024Crash = new MockCustomProvider({
    fingerprint: 'p1024-resume',
    dimensions: 1024,
    resolve: async (texts) => {
      batchesB++;
      if (batchesB === 2) {
        notifyBatch2B();
        await gateB;
      }
      return texts.map(() => makeVector(3, 1024, 3));
    },
  });
  await engine2.updateConfig(ownerCtx, { embedding: p1024Crash });
  await batch2BReady;
  await until(() => ro.prepare('SELECT count(*) FROM memory_vectors WHERE generation = 2').pluck().get() === 16, '16 rows before restart');

  await registry.shutdownAll();

  const resumedEmbedTexts = [];
  const p1024Resume = new MockCustomProvider({
    fingerprint: 'p1024-resume',
    dimensions: 1024,
    resolve: async (texts) => {
      resumedEmbedTexts.push(...texts);
      return texts.map(() => makeVector(3, 1024, 3));
    },
  });
  const resumedRegistry = new BotRegistry();
  t.after(() => resumedRegistry.shutdownAll());
  await resumedRegistry.init(root, { embedding: p1024Resume });
  await openTestEngine(resumedRegistry, bot);
  await until(() => meta('active_vector_generation') === '2' && meta('pending_vector_generation') === undefined, 'resumed cutover');
  // Resumed only the remaining 4 rows, never re-embedding the 16 already committed rows.
  assert.equal(resumedEmbedTexts.length, 4);
  assert.deepEqual(
    ro.prepare('SELECT generation, count(*) AS cnt, length(vec) AS dims FROM memory_vectors GROUP BY generation').all(),
    [{ generation: 2, cnt: 20, dims: 1024 }],
  );

  // 3. Egress revocation: switching from external provider to local provider with allowExternalCloudModels=false
  // immediately stops foreground queries to the old external provider.
  let externalQueryCount = 0;
  const externalProvider = new MockCustomProvider({
    fingerprint: 'ext-provider',
    dimensions: 256,
    destination: 'external',
    resolve: async (texts) => {
      if (texts.includes('probe-egress')) externalQueryCount++;
      return texts.map(() => axisVector(256, 0));
    },
  });
  let releaseLocal;
  const localGate = new Promise(resolve => { releaseLocal = resolve; });
  t.after(() => releaseLocal?.());
  const localProvider = new MockCustomProvider({
    fingerprint: 'local-provider',
    dimensions: 256,
    destination: 'local',
    resolve: async (texts) => {
      if (!texts.includes('probe-egress')) await localGate;
      return texts.map(() => axisVector(256, 1));
    },
  });
  const egressReg = new BotRegistry();
  t.after(() => egressReg.shutdownAll());
  await egressReg.init(egressRoot, {
    retrieval: { annIndex: 'disabled' },
    collection: { allowExternalCloudModels: true },
    embedding: externalProvider,
  });
  const egressBot = { platform: 'onebot', accountId: '99' };
  const egressEngine = await openTestEngine(egressReg, egressBot);
  const egressCtx = egressReg.createAccessContext(egressBot, {
    requesterId: '100', role: 'bot_owner', capabilities: ['read_memory', 'write_governance'], messageType: 'group', chatId: '10',
  });
  await egressReg.disposeBot(egressBot);
  const egressDb = new Database(join(egressRoot, 'bots', 'onebot_99', 'memory.db'));
  try {
    seedMemory(egressDb, { vecId: 1, id: 'e-1', content: 'probe-egress target', generation: 1, vec: axisVector(256, 0) });
  } finally {
    egressDb.close();
  }
  const liveEgress = await openTestEngine(egressReg, egressBot);
  assert.equal((await liveEgress.searchMemory(egressCtx, { keywords: ['probe-egress'] })).items.length, 1);
  assert.equal(externalQueryCount, 1);

  await liveEgress.updateConfig(egressCtx, {
    collection: { allowExternalCloudModels: false },
    embedding: localProvider,
  });
  // Old external provider must NOT be called during local backfill once allowExternalCloudModels=false.
  const duringRevoked = await liveEgress.searchMemory(egressCtx, { keywords: ['probe-egress'] });
  assert.equal(externalQueryCount, 1);
  assert.equal(duringRevoked.items.length, 1);

  releaseLocal();
  const egressRo = new Database(join(egressRoot, 'bots', 'onebot_99', 'memory.db'), { readonly: true });
  t.after(() => egressRo.close());
  await until(() => egressRo.prepare("SELECT value FROM system_meta WHERE key = 'active_vector_generation'").pluck().get() === '2',
    'local cutover after egress revocation');
  const localQueryBefore = localProvider.calls.filter(b => b.includes('probe-egress')).length;
  assert.equal((await liveEgress.searchMemory(egressCtx, { keywords: ['probe-egress'] })).items.length, 1);
  assert.equal(localProvider.calls.filter(b => b.includes('probe-egress')).length, localQueryBefore + 1);
  assert.equal(externalQueryCount, 1);
  assert.ok(egressEngine);
  egressRo.close();
  await egressReg.shutdownAll();
  ro.close();
  await resumedRegistry.shutdownAll();
})));
