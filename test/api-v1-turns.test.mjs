import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { queryDb, reqJson, setupServer, waitFor } from './support/api-v1-turns-fixture.mjs';

test('T3 dual-WS race: turns/open idempotently persists triggerEvent before WS arrives, then WS deduplicates', async () => {
  const env = await setupServer();
  let ws;
  try {
    // Enable reverse WS for bot "isla"
    const cfgRes = await reqJson(env.base, '/admin/api/bots/isla/onebot', {
      method: 'PUT',
      headers: env.adminHeaders,
      body: JSON.stringify({ mode: 'reverse', accessToken: 'ws-secret-t3' }),
    });
    assert.equal(cfgRes.status, 200);

    const nowMs = Date.now();
    const bot = { platform: 'qq', accountId: '10086' };
    const chat = { chatId: 'group_race_1', chatType: 'group' };

    // 1. turns/open arrives BEFORE WS delivers messageId "70001"
    const openRes = await reqJson(env.base, '/api/v1/turns/open', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat,
        requester: { userId: '999', role: 'member' },
        recallMode: 'turn_profile',
        budgetMs: 2000,
        triggerEvent: {
          messageId: '70001',
          senderId: '999',
          senderName: 'Alice',
          content: 'Hello Isla before WS',
          timestamp: nowMs,
          mentions: ['10086'],
          replyToMessageId: null,
        },
      }),
    });
    assert.equal(openRes.status, 200);
    assert.ok(openRes.json.turnId.startsWith('turn_'));
    assert.deepEqual(openRes.json.tools, [
      'search_memory',
      'get_user_profile',
      'inspect_social_context',
      'fetch_recent_messages',
    ]);

    const rowsAfterOpen = queryDb(
      env.dir,
      'isla',
      "SELECT message_id, content FROM raw_episodes WHERE scope = 'group' AND chat_id = ?",
      ['group_race_1'],
    );
    assert.equal(rowsAfterOpen.length, 1);
    assert.equal(rowsAfterOpen[0].message_id, '70001');
    assert.match(rowsAfterOpen[0].content, /Hello Isla before WS/);

    // 2. Now reverse WS delivers the same messageId "70001" followed by a new message "70002"
    const wsUrl = `${env.base.replace(/^http:/, 'ws:')}/ws/onebot/qq/isla`;
    ws = new WebSocket(wsUrl, { headers: { Authorization: 'Bearer ws-secret-t3' } });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    const sec = Math.floor(nowMs / 1000);
    ws.send(
      JSON.stringify({
        post_type: 'message',
        message_type: 'group',
        self_id: 10086,
        group_id: 'group_race_1',
        user_id: 999,
        message_id: 70001,
        time: sec,
        sender: { user_id: 999, nickname: 'Alice' },
        message: [{ type: 'text', data: { text: 'Hello Isla before WS' } }],
      }),
    );
    ws.send(
      JSON.stringify({
        post_type: 'message',
        message_type: 'group',
        self_id: 10086,
        group_id: 'group_race_1',
        user_id: 888,
        message_id: 70002,
        time: sec + 1,
        sender: { user_id: 888, nickname: 'Bob' },
        message: [{ type: 'text', data: { text: 'Second message via WS' } }],
      }),
    );

    await waitFor(() => {
      const rows = queryDb(
        env.dir,
        'isla',
        "SELECT message_id FROM raw_episodes WHERE scope = 'group' AND chat_id = ? ORDER BY rowid ASC",
        ['group_race_1'],
      );
      return rows.length === 2;
    });

    const finalRows = queryDb(
      env.dir,
      'isla',
      "SELECT message_id FROM raw_episodes WHERE scope = 'group' AND chat_id = ? ORDER BY rowid ASC",
      ['group_race_1'],
    );
    assert.deepEqual(
      finalRows.map((r) => r.message_id),
      ['70001', '70002'],
    );
  } finally {
    ws?.close();
    await env.cleanup();
  }
});

test('T3 session-context, tool privilege isolation, provenance tracking, segmented confirm, close, and /replies fallback', async () => {
  const env = await setupServer();
  try {
    const nowMs = Date.now();
    const bot = { platform: 'qq', accountId: '10086' };
    const groupChat = { chatId: 'group_tools_1', chatType: 'group' };

    // 1. session-context (group) + botId rejection
    const badBotId = await reqJson(env.base, '/api/v1/session-context', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        botId: 'isla',
        bot,
        chat: groupChat,
        requester: { userId: '999', role: 'member' },
      }),
    });
    assert.equal(badBotId.status, 400);
    assert.equal(badBotId.json.error.code, 'invalid_parameters');

    const sessionRes = await reqJson(env.base, '/api/v1/session-context', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat: groupChat,
        requester: { userId: '999', role: 'member' },
      }),
    });
    assert.equal(sessionRes.status, 200);
    assert.equal(sessionRes.json.sessionContext.scene, 'group');

    // Seed an earlier raw message in the group via turns/open + close
    const seedOpen = await reqJson(env.base, '/api/v1/turns/open', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat: groupChat,
        requester: { userId: '888', role: 'member' },
        recallMode: 'session_only',
        triggerEvent: {
          messageId: '71000',
          senderId: '888',
          senderName: 'Bob',
          content: 'Earlier context message',
          timestamp: nowMs - 2000,
        },
      }),
    });
    assert.equal(seedOpen.status, 200);
    assert.equal(seedOpen.json.context, null);
    await reqJson(env.base, `/api/v1/turns/${seedOpen.json.turnId}/close`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({ reason: 'completed' }),
    });

    // 2. Open active group turn
    const openGroup = await reqJson(env.base, '/api/v1/turns/open', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat: groupChat,
        requester: { userId: '999', role: 'member' },
        recallMode: 'turn_profile',
        triggerEvent: {
          messageId: '71001',
          senderId: '999',
          senderName: 'Alice',
          content: 'What did Bob just say?',
          timestamp: nowMs,
        },
      }),
    });
    assert.equal(openGroup.status, 200);
    const turnId = openGroup.json.turnId;

    // Cross-bot host token cannot access this turn
    const forbiddenTool = await reqJson(env.base, `/api/v1/turns/${turnId}/tools/fetch_recent_messages`, {
      method: 'POST',
      headers: env.otherHostHeaders,
      body: JSON.stringify({ args: { limit: 5 } }),
    });
    assert.equal(forbiddenTool.status, 403);
    assert.equal(forbiddenTool.json.error.code, 'bot_forbidden');

    // Spoofing chatId or requesterId in tool args is rejected
    const spoofed = await reqJson(env.base, `/api/v1/turns/${turnId}/tools/fetch_recent_messages`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({ args: { limit: 5, chatId: 'other_group', requesterId: '1' } }),
    });
    assert.equal(spoofed.status, 400);
    assert.equal(spoofed.json.error.code, 'invalid_parameters');

    // Call fetch_recent_messages -> returns both 71001 and 71000 and tracks them as sources
    const recentRes = await reqJson(env.base, `/api/v1/turns/${turnId}/tools/fetch_recent_messages`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({ args: { limit: 5 } }),
    });
    assert.equal(recentRes.status, 200);
    const returnedIds = recentRes.json.result.map((m) => m.messageId);
    assert.ok(returnedIds.includes('71000'));
    assert.ok(returnedIds.includes('71001'));

    // Call remaining 3 group tools
    const profileRes = await reqJson(env.base, `/api/v1/turns/${turnId}/tools/get_user_profile`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({ args: { user_ids: ['999'] } }),
    });
    assert.equal(profileRes.status, 200);
    assert.ok(Array.isArray(profileRes.json.result.profiles));

    const searchRes = await reqJson(env.base, `/api/v1/turns/${turnId}/tools/search_memory`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({ args: { keywords: ['Bob'] } }),
    });
    assert.equal(searchRes.status, 200);
    assert.ok(Array.isArray(searchRes.json.result.items));

    const socialRes = await reqJson(env.base, `/api/v1/turns/${turnId}/tools/inspect_social_context`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({ args: { user_id: '999' } }),
    });
    assert.equal(socialRes.status, 200);
    assert.ok(Array.isArray(socialRes.json.result.interactions));

    // 3. Segmented confirm (2 segments on the same turnId)
    const confirm1 = await reqJson(env.base, `/api/v1/turns/${turnId}/confirm`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({ messageId: '80001', content: 'Segment 1 reply', timestamp: nowMs + 500 }),
    });
    assert.equal(confirm1.status, 200);
    assert.equal(confirm1.json.persisted, true);

    const confirm2 = await reqJson(env.base, `/api/v1/turns/${turnId}/confirm`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({ messageId: '80002', content: 'Segment 2 reply', timestamp: nowMs + 800 }),
    });
    assert.equal(confirm2.status, 200);
    assert.equal(confirm2.json.persisted, true);

    // Verify provenance (reply_sources) captured 71000 (from fetch_recent_messages) and 71001 (trigger)
    const trackedSources = queryDb(
      env.dir,
      'isla',
      "SELECT kind, id FROM reply_sources WHERE reply_scope = 'group' AND reply_chat_id = ? AND reply_message_id = ? ORDER BY id ASC",
      ['group_tools_1', '80001'],
    );
    const rawSourceIds = trackedSources.filter((s) => s.kind === 'raw').map((s) => s.id);
    assert.ok(rawSourceIds.includes('71000'));
    assert.ok(rawSourceIds.includes('71001'));

    // 4. Close turn -> tools immediately reject with 404, while /confirm remains allowed within closeGraceMs
    const closeRes = await reqJson(env.base, `/api/v1/turns/${turnId}/close`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({ reason: 'completed' }),
    });
    assert.equal(closeRes.status, 200);
    assert.equal(closeRes.json.closed, true);

    const toolAfterClose = await reqJson(env.base, `/api/v1/turns/${turnId}/tools/fetch_recent_messages`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({ args: { limit: 5 } }),
    });
    assert.equal(toolAfterClose.status, 404);
    assert.equal(toolAfterClose.json.error.code, 'turn_not_found');

    const confirmWithinGrace = await reqJson(env.base, `/api/v1/turns/${turnId}/confirm`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({ messageId: '80003', content: 'In-flight confirm within grace', timestamp: nowMs + 1000 }),
    });
    assert.equal(confirmWithinGrace.status, 200);
    assert.equal(confirmWithinGrace.json.persisted, true);

    // 5. Private chat excludes inspect_social_context
    const openDm = await reqJson(env.base, '/api/v1/turns/open', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat: { chatId: '999', chatType: 'private' },
        requester: { userId: '999', role: 'user' },
        recallMode: 'session_only',
        triggerEvent: {
          messageId: '72001',
          senderId: '999',
          senderName: 'Alice',
          content: 'Private hello',
          timestamp: nowMs,
        },
      }),
    });
    assert.equal(openDm.status, 200);
    assert.deepEqual(openDm.json.tools, ['search_memory', 'get_user_profile', 'fetch_recent_messages']);

    const dmSocial = await reqJson(env.base, `/api/v1/turns/${openDm.json.turnId}/tools/inspect_social_context`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({ args: { user_id: '999' } }),
    });
    assert.equal(dmSocial.status, 400);
    assert.equal(dmSocial.json.error.code, 'invalid_parameters');

    // 6. Fallback POST /api/v1/replies without turnId
    const fallbackReply = await reqJson(env.base, '/api/v1/replies', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat: groupChat,
        messageId: '80099',
        content: 'Standalone reply without turnId',
        timestamp: nowMs + 1500,
      }),
    });
    assert.equal(fallbackReply.status, 200);
    assert.equal(fallbackReply.json.persisted, true);

    const standaloneRows = queryDb(
      env.dir,
      'isla',
      "SELECT content, is_self FROM raw_episodes WHERE scope = 'group' AND chat_id = ? AND message_id = ?",
      ['group_tools_1', '80099'],
    );
    assert.equal(standaloneRows.length, 1);
    assert.equal(standaloneRows[0].is_self, 1);
    assert.equal(standaloneRows[0].content, 'Standalone reply without turnId');
  } finally {
    await env.cleanup();
  }
});

test('T3 invalidation: WS group_recall immediately invalidates active turn and rejects /tools and /confirm with 409', async () => {
  const env = await setupServer();
  let ws;
  try {
    const cfgRes = await reqJson(env.base, '/admin/api/bots/isla/onebot', {
      method: 'PUT',
      headers: env.adminHeaders,
      body: JSON.stringify({ mode: 'reverse', accessToken: 'ws-recall-secret' }),
    });
    assert.equal(cfgRes.status, 200);

    const wsUrl = `${env.base.replace(/^http:/, 'ws:')}/ws/onebot/qq/isla`;
    ws = new WebSocket(wsUrl, { headers: { Authorization: 'Bearer ws-recall-secret' } });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    const nowMs = Date.now();
    const bot = { platform: 'qq', accountId: '10086' };
    const chat = { chatId: 'group_recall_t3', chatType: 'group' };

    const openRes = await reqJson(env.base, '/api/v1/turns/open', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat,
        requester: { userId: '999', role: 'member' },
        recallMode: 'session_only',
        triggerEvent: {
          messageId: '73001',
          senderId: '999',
          senderName: 'Alice',
          content: 'Message that will be recalled',
          timestamp: nowMs,
        },
      }),
    });
    assert.equal(openRes.status, 200);
    const turnId = openRes.json.turnId;

    // Trigger group_recall via reverse WS -> engine invalidation bubbles up -> TurnSession invalidates 'isla'
    ws.send(
      JSON.stringify({
        post_type: 'notice',
        notice_type: 'group_recall',
        self_id: 10086,
        group_id: 'group_recall_t3',
        user_id: 999,
        operator_id: 999,
        message_id: 73001,
        time: Math.floor(nowMs / 1000) + 1,
      }),
    );

    // Wait until recall is processed and turn returns 409
    await waitFor(async () => {
      const res = await reqJson(env.base, `/api/v1/turns/${turnId}/tools/fetch_recent_messages`, {
        method: 'POST',
        headers: env.hostHeaders,
        body: JSON.stringify({ args: { limit: 5 } }),
      });
      return res.status === 409 && res.json?.error?.code === 'turn_invalidated';
    });

    // Confirm on invalidated turn must also return 409 turn_invalidated and NOT persist
    const confirmRes = await reqJson(env.base, `/api/v1/turns/${turnId}/confirm`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        messageId: '83001',
        content: 'Should not be persisted',
        timestamp: nowMs + 2000,
      }),
    });
    assert.equal(confirmRes.status, 409);
    assert.equal(confirmRes.json.error.code, 'turn_invalidated');

    const persistedReply = queryDb(
      env.dir,
      'isla',
      "SELECT message_id FROM raw_episodes WHERE scope = 'group' AND chat_id = ? AND message_id = ?",
      ['group_recall_t3', '83001'],
    );
    assert.equal(persistedReply.length, 0);
  } finally {
    ws?.close();
    await env.cleanup();
  }
});

test('T3 TurnSession TTL expiration evicts stale turns and returns 404 turn_not_found', async () => {
  const env = await setupServer({ turnTtlMs: 80 });
  try {
    const openRes = await reqJson(env.base, '/api/v1/turns/open', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot: { platform: 'qq', accountId: '10086' },
        chat: { chatId: 'group_ttl_1', chatType: 'group' },
        requester: { userId: '999', role: 'member' },
        recallMode: 'session_only',
        triggerEvent: {
          messageId: '74001',
          senderId: '999',
          content: 'Short lived turn',
          timestamp: Date.now(),
        },
      }),
    });
    assert.equal(openRes.status, 200);
    const turnId = openRes.json.turnId;

    await new Promise((resolve) => setTimeout(resolve, 120));

    const expiredTool = await reqJson(env.base, `/api/v1/turns/${turnId}/tools/fetch_recent_messages`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({ args: { limit: 5 } }),
    });
    assert.equal(expiredTool.status, 404);
    assert.equal(expiredTool.json.error.code, 'turn_not_found');
  } finally {
    await env.cleanup();
  }
});

test('F2 TurnSession close grace period allows /confirm briefly after normal close, expires afterwards, and rejects invalidated turns with 409', async () => {
  const env = await setupServer({ turnCloseGraceMs: 80 });
  try {
    const nowMs = Date.now();
    const openNormal = await reqJson(env.base, '/api/v1/turns/open', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot: { platform: 'qq', accountId: '10086' },
        chat: { chatId: 'group_grace_1', chatType: 'group' },
        requester: { userId: '999', role: 'member' },
        recallMode: 'session_only',
        triggerEvent: {
          messageId: '75001',
          senderId: '999',
          content: 'Normal turn',
          timestamp: nowMs,
        },
      }),
    });
    assert.equal(openNormal.status, 200);
    const normalTurnId = openNormal.json.turnId;

    const closeNormal = await reqJson(env.base, `/api/v1/turns/${normalTurnId}/close`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({ reason: 'turn_closed' }),
    });
    assert.equal(closeNormal.status, 200);
    assert.equal(closeNormal.json.closed, true);

    const confirmInGrace = await reqJson(env.base, `/api/v1/turns/${normalTurnId}/confirm`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({ messageId: '85001', content: 'Grace reply', timestamp: nowMs + 200 }),
    });
    assert.equal(confirmInGrace.status, 200);
    assert.equal(confirmInGrace.json.persisted, true);

    await new Promise((resolve) => setTimeout(resolve, 120));

    const confirmAfterGrace = await reqJson(env.base, `/api/v1/turns/${normalTurnId}/confirm`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({ messageId: '85002', content: 'After grace', timestamp: nowMs + 400 }),
    });
    assert.equal(confirmAfterGrace.status, 404);
    assert.equal(confirmAfterGrace.json.error.code, 'turn_not_found');

    const openInvalidated = await reqJson(env.base, '/api/v1/turns/open', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot: { platform: 'qq', accountId: '10086' },
        chat: { chatId: 'group_grace_1', chatType: 'group' },
        requester: { userId: '999', role: 'member' },
        recallMode: 'session_only',
        triggerEvent: {
          messageId: '75002',
          senderId: '999',
          content: 'Invalidated turn',
          timestamp: nowMs + 500,
        },
      }),
    });
    assert.equal(openInvalidated.status, 200);
    const invalidatedTurnId = openInvalidated.json.turnId;

    const closeInvalidated = await reqJson(env.base, `/api/v1/turns/${invalidatedTurnId}/close`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({ reason: 'invalidated' }),
    });
    assert.equal(closeInvalidated.status, 200);
    assert.equal(closeInvalidated.json.closed, true);

    const confirmInvalidated = await reqJson(env.base, `/api/v1/turns/${invalidatedTurnId}/confirm`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({ messageId: '85003', content: 'Should conflict', timestamp: nowMs + 600 }),
    });
    assert.equal(confirmInvalidated.status, 409);
    assert.equal(confirmInvalidated.json.error.code, 'turn_invalidated');
  } finally {
    await env.cleanup();
  }
});

test('POST /api/v1/turns/open validates optional recallLimit (1..15 integer) and accepts valid values', async () => {
  const env = await setupServer();
  try {
    const nowMs = Date.now();
    for (const [idx, badLimit] of [[1, 0], [2, 16], [3, 1.5], [4, '10']]) {
      const res = await reqJson(env.base, '/api/v1/turns/open', {
        method: 'POST',
        headers: env.hostHeaders,
        body: JSON.stringify({
          bot: { platform: 'qq', accountId: '10086' },
          chat: { chatId: 'group_limit_1', chatType: 'group' },
          requester: { userId: '999', role: 'member' },
          recallMode: 'auto_recall',
          recallLimit: badLimit,
          triggerEvent: {
            messageId: `7900${idx}`,
            senderId: '999',
            content: 'test limit',
            timestamp: nowMs + idx,
          },
        }),
      });
      assert.equal(res.status, 400, `expected 400 for recallLimit=${JSON.stringify(badLimit)}`);
      assert.equal(res.json.error.code, 'invalid_parameters');
    }

    const okRes = await reqJson(env.base, '/api/v1/turns/open', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot: { platform: 'qq', accountId: '10086' },
        chat: { chatId: 'group_limit_1', chatType: 'group' },
        requester: { userId: '999', role: 'member' },
        recallMode: 'auto_recall',
        recallLimit: 10,
        triggerEvent: {
          messageId: '79010',
          senderId: '999',
          content: 'test valid limit',
          timestamp: nowMs + 100,
        },
      }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.skipped, undefined);
    assert.ok(okRes.json.turnId);
  } finally {
    await env.cleanup();
  }
});
