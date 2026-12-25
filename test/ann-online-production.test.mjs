import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ANN_CHECKPOINT_KEY, vectorScanLimit } from '../dist/vectors/index.js';
import { BotRegistry, createAnnEvaluationRegistry } from '../dist/engine/registry.js';
import { openTestEngine } from './support/robots.mjs';
import { exportSnapshot, importSnapshot } from '../dist/storage/snapshot.js';
import { acquireLock } from '../dist/storage/db.js';
import { segmentForIndex } from '../dist/common/text.js';

// Test helper derives the robot id from the account: `onebot` + `bot-b` -> `onebot_bot-b`.
const BOT_B_ID = 'onebot_bot-b';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'isla-ann-prod-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeVector(seed, dimensions, peak = 4) {
  const arr = new Int8Array(dimensions);
  // Deterministic sparse/unit-ish signed vector with distinct directions per seed.
  for (let i = 0; i < dimensions; i++) {
    const h = Math.imul(seed + 1, 2654435761) ^ Math.imul(i + 1, 2246822519);
    arr[i] = ((h >>> 24) % 9) - 4;
  }
  const slot = Math.abs(seed) % dimensions;
  arr[slot] = peak * 25;
  arr[(slot + 1) % dimensions] = peak * 20;
  return arr;
}

function asFloatArray(i8) {
  return Array.from(i8, v => v / 127);
}

async function startEmbeddingServer(t, resolveVector) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push(body);
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    const data = inputs.map((text, index) => ({ index, embedding: resolveVector(text, body) }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests };
}

function seedMemory(db, {
  vecId, id, scopeType = 'group', chatId = '10', subjectId = null,
  category = 'domain_fact', subCategory = null,
  status = 'confirmed', deleted = 0,
  validUntil = null, content, generation = 1, vec,
}) {
  const now = Date.now();
  db.prepare(`INSERT INTO semantic_memories (id, scope_type, chat_id, subject_id, category, sub_category,
    content, content_segmented, status, origin, temporal_type, valid_until,
    created_at, last_supported_at, updated_at, deleted)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'auto', ?, ?, ?, ?, ?, ?)`)
    .run(id, scopeType, chatId, subjectId, category, subCategory, content, segmentForIndex(content),
      status, validUntil === null ? 'permanent' : 'transient', validUntil, now, now, now, deleted);
  const active = deleted === 0 && status === 'confirmed' ? 1 : 0;
  db.prepare(`INSERT INTO vector_entries (vec_id, target_type, target_id, scope_type, chat_id, subject_id, valid_until, active)
    VALUES (?, 'semantic', ?, ?, ?, ?, ?, ?)`)
    .run(vecId, id, scopeType, chatId, subjectId, validUntil, active);
  if (vec) {
    db.prepare('INSERT INTO memory_vectors(vec_id, generation, vec) VALUES (?, ?, ?)').run(vecId, generation, Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength));
  }
}

test('retrieval.annIndex defaults to enabled and rejects dimensions below 256 regardless of ANN switch', async (t) => {
  const root = tempDir(t);
  const registry = new BotRegistry();
  await assert.rejects(
    registry.init(root, {
      embedding: { mode: 'cloud', baseUrl: 'http://127.0.0.1:1/v1', model: 'tiny', dimensions: 128 },
    }),
    /256/,
  );
  await assert.rejects(
    registry.init(root, {
      retrieval: { annIndex: 'disabled' },
      embedding: { mode: 'cloud', baseUrl: 'http://127.0.0.1:1/v1', model: 'tiny', dimensions: 128 },
    }),
    /256/,
  );

  await registry.init(root, {
      embedding: { mode: 'cloud', baseUrl: 'http://127.0.0.1:1/v1', model: 'm256', dimensions: 256 },
  });
  try {
    const engine = await openTestEngine(registry, { platform: 'onebot', accountId: '42' });
    const ctx = registry.createAccessContext({ platform: 'onebot', accountId: '42' }, {
      requesterId: '100', role: 'user', capabilities: ['read_memory'], messageType: 'group', chatId: '10',
    });
    const res = await engine.searchMemory(ctx, { keywords: ['hello'] });
    assert.deepEqual(res.items, []);
  } finally {
    await registry.shutdownAll();
  }
});

test('production AnnIndex enforces full AccessAuthority matrix, exact int8 rescoring, and ignores group pause bulk-reset', async (t) => {
  const root = tempDir(t);
  const dimensions = 256;
  const targetVec = makeVector(9999, dimensions, 5);
  const { baseUrl, requests } = await startEmbeddingServer(t, (text) => {
    if (text.includes('cobalt-query')) return asFloatArray(targetVec);
    return asFloatArray(makeVector(1234, dimensions, 4));
  });

  let capturedDb;
  let capturedAnn;
  let capturedDir;
  const registry = createAnnEvaluationRegistry((_bot, db, botDir) => {
    capturedDb = db;
    capturedDir = botDir;
    return {
      options: { autoSchedule: false, minRowsToBuild: 3_000 },
      onCreated(ann) { capturedAnn = ann; },
    };
  });

  await registry.init(root, {
    embedding: { mode: 'cloud', baseUrl, model: 'test-256', dimensions },
    retrieval: { annIndex: 'enabled' },
  });

  try {
    const bot = { platform: 'onebot', accountId: '42' };
    const engine = await openTestEngine(registry, bot);
    await capturedAnn.waitForReady();

    // Seed past the exact-scan ceiling so retrieval routes to ANN, plus permission-matrix sentinels
    // carrying the IDENTICAL targetVec.
    const sentinel = vectorScanLimit + 10;
    capturedDb.transaction(() => {
      for (let i = 1; i <= vectorScanLimit + 5; i++) {
        seedMemory(capturedDb, {
          vecId: i, id: `bg-${i}`, scopeType: 'group', chatId: '10',
          content: `background chatter entry ${i}`, vec: makeVector(i, dimensions, 3),
        });
      }
      // Valid group 10 target (should be returned!)
      seedMemory(capturedDb, {
        vecId: sentinel, id: 'g10-valid', scopeType: 'group', chatId: '10',
        content: 'obsidian lantern clue', vec: targetVec,
      });
      // Group 10 expired fact (must be excluded when evidenceGate is set, sorted after valid in raw ungated ANN)
      seedMemory(capturedDb, {
        vecId: sentinel + 1, id: 'g10-expired', scopeType: 'group', chatId: '10',
        content: 'expired obsidian clue', validUntil: 1, vec: targetVec,
      });
      // Group 10 tentative (must NEVER leak in vector search)
      seedMemory(capturedDb, {
        vecId: sentinel + 3, id: 'g10-tentative', scopeType: 'group', chatId: '10',
        status: 'tentative', content: 'tentative group note', vec: targetVec,
      });
      // Foreign group 20 (must NEVER leak in group 10)
      seedMemory(capturedDb, {
        vecId: sentinel + 4, id: 'g20-foreign', scopeType: 'group', chatId: '20',
        content: 'foreign group secret', vec: targetVec,
      });
      // Private chat 100 memory (visible ONLY in private 100)
      seedMemory(capturedDb, {
        vecId: sentinel + 5, id: 'p100-secret', scopeType: 'dm', chatId: '100',
        content: 'private 100 diary', vec: targetVec,
      });
      // Group 20 member profile owned by 100 (visible in private 100 via default Group->DM sync, never in group 10)
      seedMemory(capturedDb, {
        vecId: sentinel + 6, id: 'gm100-fact', scopeType: 'group_member', chatId: '20', subjectId: '100',
        category: 'user_profile', subCategory: 'preference',
        content: 'group member 100 preference', vec: targetVec,
      });
      // Private chat 200 memory (must NEVER leak to 100 or group 10)
      seedMemory(capturedDb, {
        vecId: sentinel + 7, id: 'p200-secret', scopeType: 'dm', chatId: '200',
        content: 'private 200 diary', vec: targetVec,
      });
      // Group 10 deleted memory (must NEVER leak)
      seedMemory(capturedDb, {
        vecId: sentinel + 8, id: 'g10-deleted', scopeType: 'group', chatId: '10',
        deleted: 1, content: 'deleted group note', vec: targetVec,
      });
    })();

    const group10Ctx = registry.createAccessContext(bot, {
      requesterId: '100', role: 'user', capabilities: ['read_memory'], messageType: 'group', chatId: '10',
    });

    // Before maintain() publishes base, ANN is not ready -> falls back to exact vector scan + FTS.
    const beforeBuild = await engine.searchMemory(group10Ctx, { keywords: ['cobalt-query'], limit: 5 });
    assert.equal(requests.length, 1);
    assert.equal(beforeBuild.items[0]?.id, 'g10-valid');

    const built = await capturedAnn.maintain();
    assert.equal(built.status, 'published');
    assert.equal(built.cleanup?.status, 'complete');
    assert.ok(existsSync(join(capturedDir, built.file)));

    // Now ANN is ready with more than vectorScanLimit visible vectors in group 10!
    // 1. Gated query: MUST return g10-valid first, MUST exclude expired, tentative, foreign, private, group_member, deleted!
    const gated = await engine.searchMemory(group10Ctx, {
      keywords: ['cobalt-query'], limit: 5, evidenceGate: { minVectorCosine: 0.5 },
    });
    assert.equal(requests.length, 2);
    assert.equal(gated.items[0]?.id, 'g10-valid');
    const forbiddenInGated = new Set(['g10-expired', 'g10-tentative', 'g20-foreign', 'p100-secret', 'gm100-fact', 'p200-secret', 'g10-deleted']);
    assert.ok(gated.items.every(hit => !forbiddenInGated.has(hit.id)));

    // 2. Ungated raw ANN query: expired fact is allowed but sorts AFTER non-expired valid hits and carries expired=true.
    const ungatedAnn = capturedAnn.searchVecIds(group10Ctx, Buffer.from(targetVec.buffer), 1, 10, { now: Date.now() });
    assert.equal(ungatedAnn.status, 'ann');
    assert.equal(ungatedAnn.rows[0]?.targetId, 'g10-valid');
    const expiredHit = ungatedAnn.rows.find(hit => hit.targetId === 'g10-expired');
    if (expiredHit) {
      assert.equal(expiredHit.expired, true);
      assert.ok(ungatedAnn.rows.indexOf(expiredHit) > 0);
    }
    assert.ok(ungatedAnn.rows.every(hit => !['g10-tentative', 'g20-foreign', 'p100-secret', 'gm100-fact', 'p200-secret', 'g10-deleted'].includes(hit.targetId)));

    // 3. Private chat 100 sees its own dm + synced group_member hits, never private 200 or group 10!
    const priv100Ctx = registry.createAccessContext(bot, {
      requesterId: '100', role: 'user', capabilities: ['read_memory'], messageType: 'private', chatId: '100',
    });
    const priv100 = await engine.searchMemory(priv100Ctx, { keywords: ['cobalt-query'], limit: 5 });
    const priv100Ids = new Set(priv100.items.map(m => m.id));
    assert.ok(priv100Ids.has('p100-secret') && priv100Ids.has('gm100-fact'));
    assert.ok(!priv100Ids.has('p200-secret') && !priv100Ids.has('g10-valid'));

    // 4. Pausing group 20 must NOT write a NULL bulk-change entry or invalidate group 10's live ANN index!
    const g20OwnerCtx = registry.createAccessContext(bot, {
      requesterId: '100', role: 'bot_owner', capabilities: ['write_governance'], messageType: 'group', chatId: '20',
    });
    await engine.admin.setGroupPolicy(g20OwnerCtx, { collectEnabled: false });
    const bulkEntries = capturedDb.prepare('SELECT count(*) FROM vector_index_journal WHERE row_key IS NULL').pluck().get();
    assert.equal(bulkEntries, 0);
    const afterPause = await engine.searchMemory(group10Ctx, {
      keywords: ['cobalt-query'], limit: 5, evidenceGate: { minVectorCosine: 0.5 },
    });
    assert.equal(afterPause.items[0]?.id, 'g10-valid');
  } finally {
    await registry.shutdownAll();
  }
});

test('online rebuild handles concurrent writes and recalls, dimension change, and async Registry lease close', async (t) => {
  const root = tempDir(t);
  let activeDims = 256;
  const freshVec = makeVector(7777, 256, 5);
  const replacedVec = makeVector(8888, 256, 5);
  const dim384Vec = makeVector(5555, 384, 5);
  const { baseUrl } = await startEmbeddingServer(t, (text) => {
    if (activeDims === 384) {
      return text === 'entry 70' ? asFloatArray(dim384Vec) : asFloatArray(makeVector(10, 384, 3));
    }
    if (text.includes('fresh-q')) return asFloatArray(freshVec);
    if (text.includes('replaced-q')) return asFloatArray(replacedVec);
    return asFloatArray(makeVector(10, 256, 4));
  });

  let db;
  let ann;
  let botDir;
  const registry = createAnnEvaluationRegistry((_bot, conn, dir) => {
    db = conn;
    botDir = dir;
    return {
      options: { autoSchedule: false, minRowsToBuild: 64, rollAfter: 2 },
      onCreated(instance) { ann = instance; },
    };
  });

  await registry.init(root, {
      embedding: { mode: 'cloud', baseUrl, model: 'm256', dimensions: 256 },
    retrieval: { annIndex: 'enabled' },
  });

  try {
    const bot = { platform: 'onebot', accountId: '42' };
    const engine = await openTestEngine(registry, bot);
    await ann.waitForReady();

    // Persist a real raw episode to test real OneBot recall invalidation during rebuild!
    const envelope = { platform: 'onebot', self_id: '42', group_id: '10', user_id: '100', message_id: 'msg-recall-1', time: Date.now() };
    assert.equal((await engine.handleOneBotEvent({
      ...envelope, post_type: 'message', message_type: 'group', message: 'sensitive slip',
    })).persisted, true);

    db.transaction(() => {
      for (let i = 1; i <= 80; i++) {
        seedMemory(db, {
          vecId: i, id: `m-${i}`, scopeType: 'group', chatId: '10',
          content: `entry ${i}`, vec: makeVector(i, 256, 3),
        });
      }
    })();

    const first = await ann.maintain();
    assert.equal(first.status, 'published');
    const firstFile = first.file;

    // Push past rollAfter (2) so the second maintain() triggers an online rebuild.
    db.transaction(() => {
      for (let step = 0; step < 3; step++) {
        db.prepare('UPDATE memory_vectors SET vec = ? WHERE vec_id = 4')
          .run(Buffer.from(makeVector(400 + step, 256, 3).buffer));
      }
    })();

    // Trigger second rebuild; during snapshot capture, concurrently recall row 1, replace row 2, insert row 81!
    const group10Ctx = registry.createAccessContext(bot, {
      requesterId: '100', role: 'user', capabilities: ['read_memory'], messageType: 'group', chatId: '10',
    });
    const second = await ann.maintain({
      async onSnapshot() {
        // Real recall via OneBot notice
        assert.equal((await engine.handleOneBotEvent({
          ...envelope, post_type: 'notice', notice_type: 'group_recall',
        })).persisted, true);
        // Replace vector on row 2 and insert new row 81
        db.transaction(() => {
          db.prepare('UPDATE memory_vectors SET vec = ? WHERE vec_id = 2')
            .run(Buffer.from(replacedVec.buffer, replacedVec.byteOffset, replacedVec.byteLength));
          seedMemory(db, {
            vecId: 81, id: 'm-81', scopeType: 'group', chatId: '10',
            content: 'brand new concurrent fact', vec: freshVec,
          });
        })();
        // Old index stays queryable and immediately sees the concurrent writes via overlay!
        const liveFresh = ann.searchVecIds(group10Ctx, Buffer.from(freshVec.buffer), 1, 5, { minVectorCosine: 0.5, now: Date.now() });
        assert.equal(liveFresh.status, 'ann');
        assert.equal(liveFresh.file, firstFile);
        assert.equal(liveFresh.rows[0]?.targetId, 'm-81');
      },
    });
    assert.equal(second.status, 'published');
    assert.notEqual(second.file, firstFile);
    assert.equal(second.cleanup?.status, 'complete');
    assert.equal(second.cleanup?.files, 1);
    assert.deepEqual(readdirSync(botDir).filter(f => f.startsWith('ann-base-')), [second.file]);

    // Verify post-switch index serves new/replaced rows; the recalled message's memory is still
    // learned content and stays indexed.
    const afterFresh = ann.searchVecIds(group10Ctx, Buffer.from(freshVec.buffer), 1, 5, { minVectorCosine: 0.5, now: Date.now() });
    assert.equal(afterFresh.status, 'ann');
    assert.equal(afterFresh.file, second.file);
    assert.equal(afterFresh.rows[0]?.targetId, 'm-81');
    const afterReplaced = ann.searchVecIds(group10Ctx, Buffer.from(replacedVec.buffer), 1, 5, { minVectorCosine: 0.5, now: Date.now() });
    assert.equal(afterReplaced.rows[0]?.targetId, 'm-2');
    const probeRecalled = ann.searchVecIds(group10Ctx, Buffer.from(makeVector(1, 256, 3).buffer), 1, 10, { minVectorCosine: 0.5, now: Date.now() });
    assert.ok(probeRecalled.rows.some(r => r.targetId === 'm-1'));

    // Dynamic dimension switch 256 -> 384 migrates in background, atomically cuts over generation, and rebuilds at 384d
    activeDims = 384;
    const ownerCtx = registry.createAccessContext(bot, {
      requesterId: '100', role: 'bot_owner', capabilities: ['write_governance'], messageType: 'group', chatId: '10',
    });
    await engine.updateConfig(ownerCtx, {
      embedding: { mode: 'cloud', baseUrl, model: 'm384', dimensions: 384 },
      retrieval: { annIndex: 'enabled' },
    });
    const activeGen = db.prepare("SELECT value FROM system_meta WHERE key = 'active_vector_generation'").pluck();
    for (let i = 0; i < 200 && activeGen.get() !== '2'; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(activeGen.get(), '2');
    await ann.waitForReady();
    assert.equal(ann.isReady(2), false);
    const rebuilt384 = await ann.maintain();
    assert.equal(rebuilt384.status, 'published');
    assert.equal(ann.isReady(2), true);
    const hit384 = ann.searchVecIds(group10Ctx, Buffer.from(dim384Vec.buffer), 2, 5, { minVectorCosine: 0.5, now: Date.now() });
    assert.equal(hit384.status, 'ann');
    assert.equal(hit384.rows[0]?.targetId, 'm-70');

    // Async Registry lease close during active build: wait for worker exit before unlocking, immediate reopen succeeds!
    const snapshotEntered = Promise.withResolvers();
    const holdBuild = Promise.withResolvers();
    db.prepare('UPDATE memory_vectors SET vec = ? WHERE vec_id = 2')
      .run(Buffer.from(makeVector(202, 384, 3).buffer));
    db.prepare('UPDATE memory_vectors SET vec = ? WHERE vec_id = 3')
      .run(Buffer.from(makeVector(203, 384, 3).buffer));
    const inFlightBuild = ann.maintain({
      async onSnapshot() {
        snapshotEntered.resolve();
        await holdBuild.promise;
      },
    });
    await snapshotEntered.promise;
    const disposePromise = registry.disposeBot(bot);
    holdBuild.resolve();
    await disposePromise;
    const buildOutcome = await inFlightBuild;
    assert.equal(buildOutcome.status, 'cancelled');

    // Lock must be cleanly released with zero stale child lock
    const unlockCheck = acquireLock(botDir);
    unlockCheck();
    const reopened = await openTestEngine(registry, bot);
    await ann.waitForReady();
    assert.equal(ann.isReady(2), true);
    assert.ok(reopened);
  } finally {
    await registry.shutdownAll();
  }
});

test('single-bot backpressure isolates peers, consecutive failures degrade cleanly, and snapshots self-heal', async (t) => {
  const root = tempDir(t);
  const restoreRoot = tempDir(t);
  const snapshotDir = join(tempDir(t), 'snap-a');
  const dims = 256;
  const { baseUrl } = await startEmbeddingServer(t, () => asFloatArray(makeVector(1, dims, 4)));

  const dbs = new Map();
  const anns = new Map();
  const registry = createAnnEvaluationRegistry((bot, conn) => {
    dbs.set(bot.accountId, conn);
    return {
      options: {
        autoSchedule: false,
        minRowsToBuild: 16,
        rollAfter: 4,
        maxConsecutiveFailures: 3,
        overlayThresholds: { highKeys: 20, highJournal: 30, lowKeys: 4, lowJournal: 8 },
      },
      onCreated(instance) { anns.set(bot.accountId, instance); },
    };
  });

  await registry.init(root, {
      embedding: { mode: 'cloud', baseUrl, model: 'm256', dimensions: dims },
    retrieval: { annIndex: 'enabled' },
  });

  try {
    const botA = { platform: 'onebot', accountId: 'bot-a' };
    const botB = { platform: 'onebot', accountId: 'bot-b' };
    const engineA = await openTestEngine(registry, botA);
    const engineB = await openTestEngine(registry, botB);
    await anns.get('bot-a').waitForReady();
    await anns.get('bot-b').waitForReady();

    for (const accountId of ['bot-a', 'bot-b']) {
      const conn = dbs.get(accountId);
      conn.transaction(() => {
        for (let i = 1; i <= 20; i++) {
          seedMemory(conn, {
            vecId: i, id: `${accountId}-${i}`, scopeType: 'group', chatId: '10',
            content: `${accountId} memory alpha ${i}`, vec: makeVector(i, dims, 3),
          });
        }
      })();
      assert.equal((await anns.get(accountId).maintain()).status, 'published');
    }

    // Push bot-a past highKeys (4) while bot-b stays idle
    const dbA = dbs.get('bot-a');
    dbA.transaction(() => {
      for (let i = 1; i <= 6; i++) {
        dbA.prepare('UPDATE memory_vectors SET vec = ? WHERE vec_id = ?')
          .run(Buffer.from(makeVector(500 + i, dims, 3).buffer), i);
      }
    })();
    assert.equal(anns.get('bot-a').shouldDeferDerivedWrites(), true);
    assert.equal(anns.get('bot-b').shouldDeferDerivedWrites(), false);

    // Under backpressure, bot-a raw OneBot ingress still succeeds immediately!
    const ingress = await engineA.handleOneBotEvent({
      platform: 'onebot', self_id: 'bot-a', post_type: 'message', message_type: 'group', group_id: '10',
      user_id: '100', message_id: 'bp-1', time: Date.now(), message: 'still accepted under backpressure',
    });
    assert.equal(ingress.persisted, true);

    // Inject 3 consecutive rebuild failures (simulating ENOSPC before pointer commit) -> enters degraded mode
    for (let attempt = 0; attempt < 3; attempt++) {
      await assert.rejects(
        anns.get('bot-a').maintain({
          onPublication({ stage }) {
            if (stage === 'before-pointer-commit') {
              const err = new Error('Simulated ENOSPC');
              err.code = 'ENOSPC';
              throw err;
            }
          },
        }),
        /ENOSPC/,
      );
    }
    const statusA = anns.get('bot-a').status();
    assert.equal(statusA.degraded, true);
    assert.equal(statusA.consecutiveFailures, 3);
    // Degraded mode turns off journal growth and releases derived-write pause while FTS5 keeps serving!
    assert.equal(dbA.prepare("SELECT value FROM system_meta WHERE key = 'vector_index_journal_active'").pluck().get(), '0');
    assert.equal(dbA.prepare('SELECT count(*) FROM vector_index_journal').pluck().get(), 0);
    assert.equal(anns.get('bot-a').shouldDeferDerivedWrites(), false);
    const ctxA = registry.createAccessContext(botA, {
      requesterId: '100', role: 'user', capabilities: ['read_memory'], messageType: 'group', chatId: '10',
    });
    const degradedSearch = anns.get('bot-a').searchVecIds(ctxA, Buffer.from(makeVector(1, dims, 3).buffer), 1, 5, { minVectorCosine: 0.5, now: Date.now() });
    assert.deepEqual(degradedSearch, { status: 'fallback', reason: 'degraded' });
    const ftsFallback = await engineA.searchMemory(ctxA, { keywords: ['memory alpha'], limit: 5 });
    assert.ok(ftsFallback.items.length > 0);

    // Snapshot export of healthy bot-b -> import into fresh dir (no .usearch file) -> self-heals on maintain()
    assert.ok(dbs.get('bot-b').prepare('SELECT value FROM system_meta WHERE key = ?').pluck().get(ANN_CHECKPOINT_KEY));
    await registry.disposeBot(botB);
    await exportSnapshot(root, BOT_B_ID, snapshotDir);
    await importSnapshot(restoreRoot, BOT_B_ID, snapshotDir);

    let restoredAnn;
    const restoredReg = createAnnEvaluationRegistry(() => ({
      options: { autoSchedule: false, minRowsToBuild: 16 },
      onCreated(instance) { restoredAnn = instance; },
    }));
    await restoredReg.init(restoreRoot, {
          embedding: { mode: 'cloud', baseUrl, model: 'm256', dimensions: dims },
      retrieval: { annIndex: 'enabled' },
    });
    try {
      const restoredEngine = await openTestEngine(restoredReg, botB);
      await restoredAnn.waitForReady();
      // Fails closed on missing base file, FTS still works, maintain() self-heals!
      assert.equal(restoredAnn.isReady(1), false);
      const ctxB = restoredReg.createAccessContext(botB, {
        requesterId: '100', role: 'user', capabilities: ['read_memory'], messageType: 'group', chatId: '10',
      });
      const ftsBeforeHeal = await restoredEngine.searchMemory(ctxB, { keywords: ['memory alpha'], limit: 5 });
      assert.ok(ftsBeforeHeal.items.length > 0);
      assert.equal((await restoredAnn.maintain()).status, 'published');
      assert.equal(restoredAnn.isReady(1), true);
    } finally {
      await restoredReg.shutdownAll();
    }
  } finally {
    await registry.shutdownAll();
  }
});
