import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotRegistry } from '../dist/engine/registry.js';
import {
  createTurnSession,
  DEFAULT_MAX_TURNS,
  DEFAULT_TURN_CLOSE_GRACE_MS,
  TurnSessionError,
} from '../dist/webui/turn-session.js';

async function setupRegistry(robots = [{ botId: 'isla', platform: 'qq', accountId: '10086', botName: 'Isla' }]) {
  const dir = mkdtempSync(join(tmpdir(), 'isla-turn-session-'));
  const registry = new BotRegistry();
  await registry.init(dir);
  for (const robot of robots) {
    await registry.createRobot(robot);
  }
  return {
    dir,
    registry,
    internals: registry,
    async cleanup() {
      await registry.shutdownAll();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeOpenRequest(index, overrides = {}) {
  const botId = overrides.botId ?? 'isla';
  const accountId = overrides.accountId ?? '10086';
  const nowMs = overrides.timestamp ?? Date.now();
  return {
    botId,
    bot: { platform: 'qq', accountId },
    chat: overrides.chat ?? { chatId: `group_${index}`, chatType: 'group' },
    requester: overrides.requester ?? { userId: `user_${index}`, role: 'user' },
    recallMode: overrides.recallMode ?? 'session_only',
    ...(overrides.recallLimit !== undefined ? { recallLimit: overrides.recallLimit } : {}),
    trigger: {
      messageId: overrides.messageId ?? `msg_${index}`,
      senderId: overrides.senderId ?? `user_${index}`,
      senderName: overrides.senderName ?? `User${index}`,
      timestamp: nowMs,
      messagePayload: overrides.messagePayload ?? [{ type: 'text', data: { text: `hello ${index}` } }],
    },
  };
}

test('TurnSession owns trigger ingest, tool dispatch, auth check, and close-grace confirmation without HTTP', async () => {
  assert.equal(DEFAULT_MAX_TURNS, 1024);
  assert.equal(DEFAULT_TURN_CLOSE_GRACE_MS, 5_000);

  const env = await setupRegistry();
  let clock = Date.now();
  const session = createTurnSession({
    registry: env.registry,
    getEffectiveConfig: (botId) => env.internals.getEffectiveConfig(botId),
    ttlMs: 60_000,
    sweepIntervalMs: 0,
    closeGraceMs: 5_000,
    now: () => clock,
  });

  try {
    // 1. Open turn persists trigger event and returns group tool list
    const opened = await session.openTurn(makeOpenRequest(1, { timestamp: clock }));
    assert.equal(opened.skipped, false);
    assert.ok(opened.turnId.startsWith('turn_'));
    assert.deepEqual(opened.tools, [
      'search_memory',
      'get_user_profile',
      'inspect_social_context',
      'fetch_recent_messages',
    ]);

    // 2. Duplicate live trigger event opens idempotently
    const dupOpened = await session.openTurn(makeOpenRequest(1, { timestamp: clock }));
    assert.equal(dupOpened.skipped, false);
    assert.notEqual(dupOpened.turnId, opened.turnId);
    assert.equal(session.closeTurn(dupOpened.turnId, 'cleanup'), true);

    // 3. Tool execution reads persisted trigger and enforces assertBotAllowed
    const recent = await session.runTool(opened.turnId, 'fetch_recent_messages', { limit: 5 });
    assert.equal(recent.length, 1);
    assert.equal(recent[0].messageId, 'msg_1');

    const forbidden = new Error('forbidden_bot');
    await assert.rejects(
      () =>
        session.runTool(
          opened.turnId,
          'fetch_recent_messages',
          { limit: 5 },
          {
            assertBotAllowed: () => {
              throw forbidden;
            },
          },
        ),
      (err) => err === forbidden,
    );

    await assert.rejects(
      () => session.runTool(opened.turnId, 'no_such_tool', {}),
      (err) => err instanceof TurnSessionError && err.code === 'unknown_tool',
    );

    // 4. Close enters grace window: tools reject with turn_not_found, confirm succeeds within grace
    assert.equal(session.closeTurn(opened.turnId, 'turn_closed'), true);
    await assert.rejects(
      () => session.runTool(opened.turnId, 'fetch_recent_messages', { limit: 5 }),
      (err) => err instanceof TurnSessionError && err.code === 'turn_not_found',
    );

    const confirmed = await session.confirmReply(opened.turnId, {
      messageId: 'reply_1',
      content: 'reply inside grace',
      timestamp: clock + 500,
    });
    assert.equal(confirmed.persisted, true);

    // After grace expires, confirm rejects with turn_not_found
    clock += 6_000;
    await assert.rejects(
      () =>
        session.confirmReply(opened.turnId, {
          messageId: 'reply_2',
          content: 'too late',
          timestamp: clock,
        }),
      (err) => err instanceof TurnSessionError && err.code === 'turn_not_found',
    );

    // 5. Recalled trigger message rejects openTurn with turn_invalidated
    const engine = await env.registry.getEngine({ platform: 'qq', accountId: '10086' });
    await engine.handleOneBotEvent({
      platform: 'qq',
      self_id: '10086',
      post_type: 'notice',
      notice_type: 'group_recall',
      group_id: 'group_1',
      user_id: 'user_1',
      operator_id: 'user_1',
      message_id: 'msg_1',
      time: Math.floor(clock / 1000),
    });

    await assert.rejects(
      () => session.openTurn(makeOpenRequest(1, { timestamp: clock })),
      (err) => err instanceof TurnSessionError && err.code === 'turn_invalidated',
    );

    // 6. Opted-out requester skips turn cleanly
    const ctx = env.registry.createAccessContext(
      { platform: 'qq', accountId: '10086' },
      {
        requesterId: 'user_2',
        role: 'user',
        capabilities: ['write_governance'],
        messageType: 'private',
        chatId: 'user_2',
      },
    );
    await engine.admin.setUserOptOut(ctx, true);
    const skipped = await session.openTurn(
      makeOpenRequest(2, {
        chat: { chatId: 'group_2', chatType: 'group' },
        requester: { userId: 'user_2', role: 'user' },
        senderId: 'user_99',
        timestamp: clock,
      }),
    );
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.turnId, null);
  } finally {
    session.dispose();
    await env.cleanup();
  }
});

test('TurnSession automatically invalidates active turns and revokes close grace on recall, governance, config, and rebind', async () => {
  const env = await setupRegistry([
    { botId: 'bot_a', platform: 'qq', accountId: '10001', botName: 'BotA' },
    { botId: 'bot_b', platform: 'qq', accountId: '10002', botName: 'BotB' },
  ]);
  const invalidatedEvents = [];
  const clock = Date.now();
  const session = createTurnSession({
    registry: env.registry,
    sweepIntervalMs: 0,
    closeGraceMs: 5_000,
    now: () => clock,
    onBotInvalidated: (botId, reason) => invalidatedEvents.push({ botId, reason }),
  });

  try {
    const tA1 = await session.openTurn(makeOpenRequest(1, { botId: 'bot_a', accountId: '10001', timestamp: clock }));
    const tB1 = await session.openTurn(makeOpenRequest(2, { botId: 'bot_b', accountId: '10002', timestamp: clock }));
    assert.equal(tA1.skipped, false);
    assert.equal(tB1.skipped, false);

    // Put tA1 into close-grace window, then trigger a platform recall on bot_a -> auto-invalidates without manual call
    assert.equal(session.closeTurn(tA1.turnId, 'turn_closed'), true);
    const engineA = await env.registry.getEngine({ platform: 'qq', accountId: '10001' });
    await engineA.handleOneBotEvent({
      platform: 'qq',
      self_id: '10001',
      post_type: 'notice',
      notice_type: 'group_recall',
      group_id: 'group_1',
      user_id: 'user_1',
      operator_id: 'user_1',
      message_id: 'msg_1',
      time: Math.floor(clock / 1000),
    });

    await assert.rejects(
      () => session.confirmReply(tA1.turnId, { messageId: 'r_a1', content: 'blocked', timestamp: clock + 100 }),
      (err) => err instanceof TurnSessionError && err.code === 'turn_invalidated',
    );
    // bot_b turn remains unaffected
    const bRecent = await session.runTool(tB1.turnId, 'fetch_recent_messages', { limit: 5 });
    assert.equal(bRecent.length, 1);

    // Config hot-reload on bot_b automatically invalidates bot_b's active turn
    await env.internals.saveFileBotOverride('bot_b', { botName: 'BotB-Updated' });
    await assert.rejects(
      () => session.runTool(tB1.turnId, 'fetch_recent_messages', { limit: 5 }),
      (err) => err instanceof TurnSessionError && err.code === 'turn_invalidated',
    );

    // Robot rebind automatically invalidates active turns
    const tA2 = await session.openTurn(
      makeOpenRequest(3, { botId: 'bot_a', accountId: '10001', messageId: 'msg_3', timestamp: clock }),
    );
    assert.equal(tA2.skipped, false);
    await env.internals.updateRobotBinding('bot_a', { platform: 'qq', accountId: '10099' });
    await assert.rejects(
      () => session.runTool(tA2.turnId, 'fetch_recent_messages', { limit: 5 }),
      (err) => err instanceof TurnSessionError && err.code === 'turn_invalidated',
    );

    assert.ok(invalidatedEvents.some((e) => e.botId === 'bot_a' && e.reason === 'recall'));
    assert.ok(invalidatedEvents.some((e) => e.botId === 'bot_b' && e.reason === 'config_updated'));
    assert.ok(invalidatedEvents.some((e) => e.botId === 'bot_a' && e.reason === 'robot_rebound'));
  } finally {
    session.dispose();
    await env.cleanup();
  }
});

test('TurnSession enforces maxTurns capacity by sweeping expired, invalidated, and closed turns before oldest active', async () => {
  const env = await setupRegistry([
    { botId: 'bot_a', platform: 'qq', accountId: '10001', botName: 'BotA' },
    { botId: 'bot_b', platform: 'qq', accountId: '10002', botName: 'BotB' },
  ]);
  let clock = Date.now();
  const session = createTurnSession({
    registry: env.registry,
    ttlMs: 10_000,
    sweepIntervalMs: 0,
    closeGraceMs: 5_000,
    maxTurns: 4,
    now: () => clock,
  });

  try {
    const t1 = await session.openTurn(makeOpenRequest(1, { botId: 'bot_a', accountId: '10001', timestamp: clock }));
    clock += 10;
    const t2 = await session.openTurn(makeOpenRequest(2, { botId: 'bot_b', accountId: '10002', timestamp: clock }));
    clock += 10;
    const t3 = await session.openTurn(makeOpenRequest(3, { botId: 'bot_b', accountId: '10002', timestamp: clock }));
    clock += 10;
    const t4 = await session.openTurn(makeOpenRequest(4, { botId: 'bot_b', accountId: '10002', timestamp: clock }));
    assert.equal(session.size(), 4);

    // 5th active turn evicts oldest active (t1)
    clock += 10;
    const t5 = await session.openTurn(makeOpenRequest(5, { botId: 'bot_b', accountId: '10002', timestamp: clock }));
    assert.equal(session.size(), 4);
    await assert.rejects(
      () => session.runTool(t1.turnId, 'fetch_recent_messages', { limit: 1 }),
      (err) => err instanceof TurnSessionError && err.code === 'turn_not_found',
    );
    assert.ok(await session.runTool(t2.turnId, 'fetch_recent_messages', { limit: 1 }));

    // Invalidated turn is evicted before active turns
    const t6 = await session.openTurn(makeOpenRequest(6, { botId: 'bot_a', accountId: '10001', timestamp: clock }));
    assert.equal(session.size(), 4);
    assert.equal(session.invalidateByBot('bot_a', 'recall'), 1);

    const t7 = await session.openTurn(makeOpenRequest(7, { botId: 'bot_b', accountId: '10002', timestamp: clock }));
    assert.equal(session.size(), 4);
    await assert.rejects(
      () => session.runTool(t6.turnId, 'fetch_recent_messages', { limit: 1 }),
      (err) => err instanceof TurnSessionError && err.code === 'turn_not_found',
    );
    assert.ok(await session.runTool(t3.turnId, 'fetch_recent_messages', { limit: 1 }));
    assert.ok(await session.runTool(t4.turnId, 'fetch_recent_messages', { limit: 1 }));
    assert.ok(await session.runTool(t7.turnId, 'fetch_recent_messages', { limit: 1 }));

    // Closed turn in grace window is evicted before active turns
    assert.equal(session.closeTurn(t5.turnId, 'turn_closed'), true);
    const t8 = await session.openTurn(makeOpenRequest(8, { botId: 'bot_b', accountId: '10002', timestamp: clock }));
    assert.equal(session.size(), 4);
    await assert.rejects(
      () => session.confirmReply(t5.turnId, { messageId: 'r5', content: 'evicted', timestamp: clock }),
      (err) => err instanceof TurnSessionError && err.code === 'turn_not_found',
    );
    assert.ok(await session.runTool(t8.turnId, 'fetch_recent_messages', { limit: 1 }));

    // Expired turns sweep first
    clock += 20_000;
    const t9 = await session.openTurn(makeOpenRequest(9, { botId: 'bot_b', accountId: '10002', timestamp: clock }));
    assert.equal(session.size(), 1);
    assert.ok(await session.runTool(t9.turnId, 'fetch_recent_messages', { limit: 1 }));
  } finally {
    session.dispose();
    await env.cleanup();
  }
});

test('TurnSession forwards recallLimit and rounds score to 4 decimals in openTurn and search_memory', async () => {
  const seenPrepareOptions = [];
  const seenSearchOptions = [];
  const fakeItem = {
    id: 'sem_1',
    type: 'semantic',
    category: 'domain_fact',
    updated: '2026-12-01',
    source: 'group:g1',
    content: 'server runs on port 17422',
    score: 0.0328499,
  };
  const fakeEngine = {
    async ingestTriggerEvent() {
      return { status: 'persisted' };
    },
    beginTrackedReply() {
      return {
        addSources() {},
        recordSources() {},
        recordDeliveredReply() {
          return { persisted: true };
        },
        invalidate() {},
      };
    },
    async prepareTurnContext(_ctx, options) {
      seenPrepareOptions.push(options);
      return { profiles: [], memoryCandidates: [fakeItem], sources: [] };
    },
    async searchMemory(_ctx, options) {
      seenSearchOptions.push(options);
      return { items: [fakeItem], sources: [] };
    },
  };
  const registry = {
    async getEngine() {
      return fakeEngine;
    },
    createAccessContext(_bot, init) {
      return { ...init };
    },
    onBotInvalidated() {
      return () => {};
    },
  };
  const session = createTurnSession({ registry, ttlMs: 60_000, sweepIntervalMs: 0 });
  try {
    const opened = await session.openTurn(makeOpenRequest(1, { recallMode: 'auto_recall', recallLimit: 10 }));
    assert.equal(seenPrepareOptions[0].recallLimit, 10);
    assert.equal(opened.context.memoryCandidates[0].score, 0.0328);

    const searchDefault = await session.runTool(opened.turnId, 'search_memory', { keywords: ['port'] });
    assert.equal(seenSearchOptions[0].limit, 5);
    assert.equal(searchDefault.items[0].score, 0.0328);

    const searchCustom = await session.runTool(opened.turnId, 'search_memory', { keywords: ['port'], limit: 12 });
    assert.equal(seenSearchOptions[1].limit, 12);
    assert.equal(searchCustom.items[0].score, 0.0328);

    await assert.rejects(
      () => session.openTurn(makeOpenRequest(2, { recallMode: 'auto_recall', recallLimit: 16 })),
      (err) => err instanceof TurnSessionError && err.code === 'invalid_parameters',
    );
  } finally {
    session.dispose();
  }
});
