import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { BotRegistry } from '../dist/engine/registry.js';
import { EngineClosedError } from '../dist/common/errors.js';
import { segmentForIndex } from '../dist/common/text.js';
import { openTestEngine } from './support/robots.mjs';

function withTempDir(fn) {
  const parent = realpathSync(tmpdir());
  const dir = mkdtempSync(join(parent, 'isla-m6c-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function seedSemantic(db, {
  id,
  scopeType = 'group',
  chatId = '10',
  subjectId = null,
  category = 'domain_fact',
  subCategory = null,
  content,
  status = 'confirmed',
  validUntil = null,
  timestamp,
}) {
  const now = timestamp ?? Date.now();
  db.prepare(`INSERT INTO semantic_memories
    (id, scope_type, chat_id, subject_id, category, sub_category,
     content, content_segmented, status, origin, temporal_type, valid_until,
     created_at, last_supported_at, updated_at, deleted)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'auto', ?, ?, ?, ?, ?, 0)`).run(
    id, scopeType, chatId, subjectId, category, subCategory,
    content, segmentForIndex(content), status,
    validUntil === null ? 'permanent' : 'transient', validUntil,
    now, now, now,
  );
  db.prepare(`INSERT INTO vector_entries (target_type, target_id, scope_type, chat_id, subject_id, valid_until, active)
    VALUES ('semantic', ?, ?, ?, ?, ?, ?)`).run(
    id, scopeType, chatId, subjectId, validUntil, status === 'confirmed' ? 1 : 0,
  );
}

function seedEpisode(db, {
  id,
  scopeType = 'group',
  chatId = '10',
  topic = '露营讨论',
  summary,
  timestamp,
  participants = ['100'],
}) {
  const now = timestamp ?? Date.now();
  db.prepare(`INSERT INTO episodes
    (id, scope_type, chat_id, event_date_start, event_date_end, start_ts, end_ts,
     topic, summary, summary_segmented, outcome, salience_score, semantic_processed, created_at, deleted)
    VALUES (?, ?, ?, '2026-12-08', '2026-12-08', ?, ?, ?, ?, ?, 'resolved', 4, 1, ?, 0)`).run(
    id, scopeType, chatId, now, now, topic, summary, segmentForIndex(`${topic} ${summary}`), now,
  );
  for (const uid of participants) {
    db.prepare('INSERT OR IGNORE INTO episode_participants(episode_id, user_id) VALUES (?, ?)').run(id, uid);
  }
  db.prepare(`INSERT INTO vector_entries (target_type, target_id, scope_type, chat_id, subject_id, valid_until, active)
    VALUES ('episode', ?, ?, ?, NULL, NULL, 1)`).run(id, scopeType, chatId);
}

class MockReranker {
  constructor({ destination = 'local', candidateLimit, requestTimeoutMs, onRerank }) {
    this.destination = destination;
    if (candidateLimit !== undefined) this.candidateLimit = candidateLimit;
    if (requestTimeoutMs !== undefined) this.requestTimeoutMs = requestTimeoutMs;
    this.onRerank = onRerank;
    this.calls = [];
    this.disposeCalls = 0;
    this.selfMarker = 'ok';
  }

  async rerank(params) {
    assert.equal(this.selfMarker, 'ok');
    this.calls.push(params);
    return this.onRerank(params);
  }

  dispose() {
    assert.equal(this.selfMarker, 'ok');
    this.disposeCalls++;
  }
}

test('IReranker validates contract, egress gating, class this, and multi-bot dispose lifecycle', async () => withTempDir(async (root) => {
  const badReg = new BotRegistry();
  await assert.rejects(badReg.init(root, { reranker: { destination: 'bogus', rerank: async () => [] } }), /destination/);
  await assert.rejects(badReg.init(root, { reranker: { destination: 'local', rerank: 'nope' } }), /rerank function/);
  await assert.rejects(badReg.init(root, { reranker: { destination: 'local', candidateLimit: 0, rerank: async () => [] } }), /candidateLimit/);
  await assert.rejects(badReg.init(root, { reranker: { destination: 'local', candidateLimit: 101, rerank: async () => [] } }), /candidateLimit/);
  await assert.rejects(badReg.init(root, { reranker: { destination: 'local', requestTimeoutMs: 0, rerank: async () => [] } }), /requestTimeoutMs/);
  await assert.rejects(badReg.init(root, { reranker: { destination: 'local', dispose: 'nope', rerank: async () => [] } }), /dispose/);
  await assert.rejects(badReg.init(root, {
    collection: { allowExternalCloudModels: false },
    reranker: { destination: 'external', rerank: async () => [] },
  }), /explicit permission/);

  const extReranker = new MockReranker({ destination: 'external', onRerank: async () => [] });
  const localReranker = new MockReranker({ destination: 'local', onRerank: async () => [] });
  const sharedDefault = new MockReranker({ destination: 'local', onRerank: async () => [] });

  const registry = new BotRegistry();
  try {
    await registry.init(root, {
      collection: { allowExternalCloudModels: true },
      reranker: sharedDefault,
    }, {
      botConfigOverrides: { 'default_bot-ext': { reranker: extReranker } },
    });

    const botExt = { platform: 'default', accountId: 'bot-ext' };
    const botShared = { platform: 'default', accountId: 'bot-shared' };
    const engineExt = await openTestEngine(registry, botExt);
    await openTestEngine(registry, botShared);

    const ownerExt = registry.createAccessContext(botExt, {
      requesterId: 'owner', role: 'bot_owner', capabilities: ['read_memory', 'write_governance'], messageType: 'group', chatId: '10',
    });

    // Cannot revoke allowExternalCloudModels while still referencing an external reranker.
    await assert.rejects(
      engineExt.updateConfig(ownerExt, { collection: { allowExternalCloudModels: false } }),
      /explicit permission/,
    );

    // Replacing external reranker with local in the same update succeeds and disposes unreferenced extReranker once.
    await engineExt.updateConfig(ownerExt, {
      collection: { allowExternalCloudModels: false },
      reranker: localReranker,
    });
    assert.equal(extReranker.disposeCalls, 1);
    assert.equal(sharedDefault.disposeCalls, 0);

    // Idle eviction (disposeBot) must NOT dispose shared or config-held rerankers.
    await registry.disposeBot(botExt);
    await registry.disposeBot(botShared);
    assert.equal(localReranker.disposeCalls, 0);
    assert.equal(sharedDefault.disposeCalls, 0);
  } finally {
    await registry.shutdownAll();
  }
  assert.equal(localReranker.disposeCalls, 1);
  assert.equal(sharedDefault.disposeCalls, 1);
}));

test('IReranker reorders authorized candidates, excludes expired/tentative/cross-group, updates recall_count and works in auto_recall', async () => withTempDir(async (root) => {
  const seenRequests = [];
  const reranker = new MockReranker({
    destination: 'local',
    candidateLimit: 4,
    onRerank: async ({ queries, candidates, topK, signal }) => {
      seenRequests.push({ queries: [...queries], ids: candidates.map(c => c.id), topK, aborted: signal.aborted });
      const out = [];
      for (const c of candidates) {
        if (c.id === 'semantic:mem-active-beta') out.push({ id: c.id, score: 0.90 });
        else if (c.id === 'episode:ep-camp-site') out.push({ id: c.id, score: 0.80 });
        else if (c.id === 'semantic:mem-active-alpha') out.push({ id: c.id, score: 0.40 });
      }
      return out;
    },
  });

  const registry = new BotRegistry();
  try {
    await registry.init(root, {
      collection: { allowExternalCloudModels: false },
      reranker,
    });
    const bot = { platform: 'default', accountId: '42' };
    const engine = await openTestEngine(registry, bot);
    await engine.shutdown();

    const db = new Database(join(root, 'bots', 'default_42', 'memory.db'));
    try {
      const now = Date.now();
      seedSemantic(db, {
        id: 'mem-active-alpha', timestamp: now - 50_000,
        content: '周末露营计划需要准备手电筒',
      });
      seedSemantic(db, {
        id: 'mem-active-beta', timestamp: now - 40_000,
        content: '周末露营计划一定要带防水帐篷',
      });
      seedEpisode(db, {
        id: 'ep-camp-site', timestamp: now - 30_000,
        topic: '白石湖露营地',
        summary: '周末露营营地定在白石湖东侧',
      });
      seedSemantic(db, {
        id: 'mem-skipped-1', timestamp: now - 25_000,
        content: '周末露营营地附近有一家便利店',
      });
      seedSemantic(db, {
        id: 'mem-skipped-2', timestamp: now - 20_000,
        content: '周末露营还可以带折叠椅和野餐垫',
      });
      // Tentative and expired semantic memories must NEVER reach reranker!
      seedSemantic(db, {
        id: 'mem-tentative', status: 'tentative', timestamp: now - 15_000,
        content: '周末露营可能要带防晒霜',
      });
      seedSemantic(db, {
        id: 'mem-expired', validUntil: now - 1_000, timestamp: now - 10_000,
        content: '去年国庆周末露营集合点在南门',
      });
      // Unauthorized memory in another group (must never reach reranker!)
      seedSemantic(db, {
        id: 'mem-other-group', chatId: '999', timestamp: now - 5_000,
        content: '999群的周末露营秘密暗号',
      });
    } finally {
      db.close();
    }

    const reopened = await openTestEngine(registry, bot);
    const ctx = registry.createAccessContext(bot, {
      requesterId: '100', role: 'user', capabilities: ['read_memory', 'read_raw_episode'], messageType: 'group', chatId: '10',
    });

    const result = await reopened.searchMemory(ctx, {
      keywords: ['周末露营 准备', '周末露营'],
      limit: 3,
    });

    assert.equal(seenRequests.length, 1);
    assert.equal(seenRequests[0].ids.length, 4, 'candidateLimit must bound Stage-1 pool below 5 visible matches');
    assert.equal(seenRequests[0].ids.includes('semantic:mem-other-group'), false, 'unauthorized group memory must never leak to reranker');
    assert.equal(seenRequests[0].ids.includes('semantic:mem-expired'), false, 'expired semantic memory must never reach reranker');
    assert.equal(seenRequests[0].ids.includes('semantic:mem-tentative'), false, 'tentative semantic memory must never reach reranker');

    assert.deepEqual(result.items.map(m => m.id), [
      'mem-active-beta',
      'ep-camp-site',
      'mem-active-alpha',
    ]);
    assert.equal(result.items[0].score, 0.90);

    // Check recall_count side effect: only returned semantic items were incremented, not skipped ones.
    await reopened.shutdown();
    const checkDb = new Database(join(root, 'bots', 'default_42', 'memory.db'), { readonly: true });
    try {
      const betaCount = checkDb.prepare(`SELECT recall_count FROM semantic_memories WHERE id = 'mem-active-beta'`).pluck().get();
      const skippedCount = checkDb.prepare(`SELECT recall_count FROM semantic_memories WHERE id = 'mem-skipped-1'`).pluck().get();
      assert.equal(betaCount, 1);
      assert.equal(skippedCount, 0);
    } finally {
      checkDb.close();
    }

    // Check prepareTurnContext(mode: 'auto_recall') triggers reranker safely and keeps expired/tentative/other-group out.
    const liveEngine = await openTestEngine(registry, bot);
    await liveEngine.handleOneBotEvent({
      platform: 'default', self_id: '42', post_type: 'message', message_type: 'group', group_id: '10', user_id: '100',
      message_id: 'turn-1', time: Date.now(), message: '周末露营到底需要准备什么装备',
    });
    const turnCtx = await liveEngine.prepareTurnContext(ctx, {
      mode: 'auto_recall',
      turn: { messageId: 'turn-1', message: '周末露营到底需要准备什么装备' },
    });
    assert.ok(seenRequests.length >= 2);
    assert.ok(turnCtx.memoryCandidates.length > 0);
    assert.ok(turnCtx.memoryCandidates.every(m => !['mem-expired', 'mem-tentative', 'mem-other-group'].includes(m.id)));
  } finally {
    await registry.shutdownAll();
  }
}));

test('IReranker fails closed on bad/malicious outputs and re-verifies concurrent governance, abort and shutdown', async () => withTempDir(async (root) => {
  let behavior = async () => { throw new Error('boom'); };
  let capturedUnhandled = 0;
  const onUnhandled = () => { capturedUnhandled++; };
  process.on('unhandledRejection', onUnhandled);

  const reranker = new MockReranker({
    destination: 'local',
    requestTimeoutMs: 60,
    onRerank: async (params) => behavior(params),
  });

  const registry = new BotRegistry();
  try {
    await registry.init(root, {
      collection: { allowExternalCloudModels: false },
      reranker,
    });
    const bot = { platform: 'default', accountId: '42' };
    let engine = await openTestEngine(registry, bot);
    await engine.shutdown();

    const db = new Database(join(root, 'bots', 'default_42', 'memory.db'));
    try {
      const now = Date.now();
      seedSemantic(db, {
        id: 'mem-1', timestamp: now - 30_000,
        content: '火锅底料只选微辣番茄锅底',
      });
      seedSemantic(db, {
        id: 'mem-2', scopeType: 'group_member', subjectId: '100',
        category: 'user_profile', subCategory: 'preference', timestamp: now - 20_000,
        content: '火锅配菜一定要点毛肚和鸭肠',
      });
      seedSemantic(db, {
        id: 'mem-3', timestamp: now - 10_000,
        content: '火锅调料多放香菜和蒜泥',
      });
      seedSemantic(db, {
        id: 'mem-secret-group', chatId: '99', timestamp: now - 5_000,
        content: '99群的火锅私房秘方',
      });
    } finally {
      db.close();
    }

    engine = await openTestEngine(registry, bot);
    const ctx = registry.createAccessContext(bot, {
      requesterId: '100', role: 'user', capabilities: ['read_memory', 'write_governance'], messageType: 'group', chatId: '10',
    });

    // Baseline Stage-1 order without rerank interference
    const baseline = await engine.searchMemory(ctx, { keywords: ['火锅'] });
    const expectedBaselineIds = baseline.items.map(m => m.id);
    assert.deepEqual(expectedBaselineIds.slice().sort(), ['mem-1', 'mem-2', 'mem-3']);

    // Fail-closed fallback cases: throw, timeout, empty, non-array, NaN, duplicate, fabricated ID, unauthorized cross-group ID
    let lateRejectResolve;
    const failCases = [
      async () => { throw new Error('provider 503'); },
      async () => {
        await new Promise((_, reject) => {
          lateRejectResolve = () => reject(new Error('late failure after timeout'));
        });
      },
      async () => 'not-an-array',
      async () => [],
      async () => [{ id: 'semantic:mem-1', score: Number.NaN }],
      async () => [{ id: 'semantic:mem-1', score: 0.9 }, { id: 'semantic:mem-1', score: 0.8 }],
      async () => [{ id: 'semantic:mem-fabricated', score: 99 }],
      async () => [{ id: 'semantic:mem-secret-group', score: 99 }],
    ];
    for (const bad of failCases) {
      behavior = bad;
      const res = await engine.searchMemory(ctx, { keywords: ['火锅'] });
      assert.deepEqual(res.items.map(m => m.id), expectedBaselineIds);
    }
    lateRejectResolve?.();
    await wait(20);
    assert.equal(capturedUnhandled, 0);

    // Concurrent governance invalidation while async rerank() is in flight:
    // mem-2 is forgotten by keyword mid-flight; reranker returns mem-2 with highest score.
    let signalInFlight;
    const started = new Promise(resolve => { signalInFlight = resolve; });
    let releaseRerank;
    behavior = async () => {
      signalInFlight();
      await new Promise(resolve => { releaseRerank = resolve; });
      return [
        { id: 'semantic:mem-2', score: 0.99 },
        { id: 'semantic:mem-3', score: 0.70 },
        { id: 'semantic:mem-1', score: 0.50 },
      ];
    };
    const pendingQuery = engine.searchMemory(ctx, { keywords: ['火锅'], limit: 2 });
    await started;
    await engine.admin.forgetMemoriesByKeyword(ctx, { keyword: '毛肚' });
    releaseRerank();
    const postRecall = await pendingQuery;
    assert.deepEqual(postRecall.items.map(m => m.id), ['mem-3', 'mem-1']);

    // Caller AbortSignal rejects promptly with AbortError
    behavior = async ({ signal }) => {
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      return [];
    };
    const ac = new AbortController();
    const abortedQuery = engine.searchMemory(ctx, { keywords: ['火锅'], signal: ac.signal });
    ac.abort(new DOMException('user cancelled', 'AbortError'));
    await assert.rejects(() => abortedQuery, /user cancelled/);

    // Engine shutdown during in-flight rerank rejects with EngineClosedError
    let notifyShutdownStarted;
    const shutdownStarted = new Promise(resolve => { notifyShutdownStarted = resolve; });
    behavior = async ({ signal }) => {
      notifyShutdownStarted();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      return [{ id: 'semantic:mem-1', score: 0.5 }];
    };
    const inflightAcrossClose = engine.searchMemory(ctx, { keywords: ['火锅'] });
    await shutdownStarted;
    await engine.shutdown();
    await assert.rejects(() => inflightAcrossClose, EngineClosedError);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await registry.shutdownAll();
  }
}));
