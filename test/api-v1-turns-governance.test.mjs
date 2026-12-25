import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { queryDb, reqJson, setupServer, waitFor } from './support/api-v1-turns-fixture.mjs';

test('F1: /session-context and /turns/open enforce ingestion gates, user opt-out, unpersisted skip, and recalled 409', async () => {
  const env = await setupServer();
  let ws;
  try {
    const bot = { platform: 'qq', accountId: '10086' };
    const nowMs = Date.now();

    // Seed a DM profile and a group profile for user 999 so any leak would be visible
    const addDmProfile = await reqJson(env.base, '/api/v1/commands', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat: { chatId: '999', chatType: 'private' },
        requester: { userId: '999', role: 'user' },
        rawText: '/imem profile add identity 摄影师',
      }),
    });
    assert.equal(addDmProfile.status, 200);
    assert.equal(addDmProfile.json.handled, true);

    const grantGroup = await reqJson(env.base, '/api/v1/commands', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat: { chatId: '999', chatType: 'private' },
        requester: { userId: '999', role: 'user' },
        rawText: '/imem grant add dm identity blocked_grp',
      }),
    });
    assert.equal(grantGroup.status, 200);

    // 1. Add blocked_grp to ingestion blocklist -> /session-context returns null, /turns/open skips without persisting
    const blockCfg = await reqJson(env.base, '/admin/api/config/bots/isla', {
      method: 'PUT',
      headers: env.adminHeaders,
      body: JSON.stringify({
        ingestion: {
          enabled: true,
          groupMode: 'blocklist',
          groupIds: ['blocked_grp'],
          privateMode: 'blocklist',
          privateIds: [],
        },
      }),
    });
    assert.equal(blockCfg.status, 200);

    const blockedSession = await reqJson(env.base, '/api/v1/session-context', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat: { chatId: 'blocked_grp', chatType: 'group' },
        requester: { userId: '999', role: 'member' },
      }),
    });
    assert.equal(blockedSession.status, 200);
    assert.equal(blockedSession.json.sessionContext, null);

    const blockedOpen = await reqJson(env.base, '/api/v1/turns/open', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat: { chatId: 'blocked_grp', chatType: 'group' },
        requester: { userId: '999', role: 'member' },
        recallMode: 'turn_profile',
        triggerEvent: {
          messageId: '90001',
          senderId: '999',
          senderName: 'Alice',
          content: 'Should not be collected',
          timestamp: nowMs,
        },
      }),
    });
    assert.equal(blockedOpen.status, 200);
    assert.equal(blockedOpen.json.skipped, true);
    assert.equal(blockedOpen.json.turnId, null);
    assert.equal(blockedOpen.json.context, null);
    assert.deepEqual(blockedOpen.json.tools, []);
    assert.equal(
      queryDb(env.dir, 'isla', 'SELECT message_id FROM raw_episodes WHERE chat_id = ?', ['blocked_grp']).length,
      0,
    );

    // Switch to allowlist excluding unlisted_grp -> also blocked
    const allowCfg = await reqJson(env.base, '/admin/api/config/bots/isla', {
      method: 'PUT',
      headers: env.adminHeaders,
      body: JSON.stringify({
        ingestion: {
          enabled: true,
          groupMode: 'allowlist',
          groupIds: ['allowed_grp'],
          privateMode: 'blocklist',
          privateIds: [],
        },
      }),
    });
    assert.equal(allowCfg.status, 200);

    const unlistedSession = await reqJson(env.base, '/api/v1/session-context', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat: { chatId: 'unlisted_grp', chatType: 'group' },
        requester: { userId: '999', role: 'member' },
      }),
    });
    assert.equal(unlistedSession.status, 200);
    assert.equal(unlistedSession.json.sessionContext, null);

    const unlistedOpen = await reqJson(env.base, '/api/v1/turns/open', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat: { chatId: 'unlisted_grp', chatType: 'group' },
        requester: { userId: '999', role: 'member' },
        recallMode: 'turn_profile',
        triggerEvent: {
          messageId: '90002',
          senderId: '999',
          content: 'Unlisted group message',
          timestamp: nowMs,
        },
      }),
    });
    assert.equal(unlistedOpen.status, 200);
    assert.equal(unlistedOpen.json.skipped, true);
    assert.equal(unlistedOpen.json.turnId, null);
    assert.deepEqual(unlistedOpen.json.tools, []);

    // 2. User /imem pause on -> allowed_grp turns/open skips without opening turn or injecting profile
    const pauseOn = await reqJson(env.base, '/api/v1/commands', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat: { chatId: '999', chatType: 'private' },
        requester: { userId: '999', role: 'user' },
        rawText: '/imem pause on',
      }),
    });
    assert.equal(pauseOn.status, 200);
    assert.equal(pauseOn.json.handled, true);

    const pausedOpen = await reqJson(env.base, '/api/v1/turns/open', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat: { chatId: 'allowed_grp', chatType: 'group' },
        requester: { userId: '999', role: 'member' },
        recallMode: 'turn_profile',
        triggerEvent: {
          messageId: '90003',
          senderId: '999',
          content: 'Message while paused',
          timestamp: nowMs + 100,
        },
      }),
    });
    assert.equal(pausedOpen.status, 200);
    assert.equal(pausedOpen.json.skipped, true);
    assert.equal(pausedOpen.json.turnId, null);
    assert.equal(pausedOpen.json.context, null);
    assert.deepEqual(pausedOpen.json.tools, []);
    assert.equal(
      queryDb(env.dir, 'isla', 'SELECT message_id FROM raw_episodes WHERE message_id = ?', ['90003']).length,
      0,
    );

    // Pause off -> normal open succeeds, expired timestamp (persisted === false && !duplicate) skips
    const pauseOff = await reqJson(env.base, '/api/v1/commands', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat: { chatId: '999', chatType: 'private' },
        requester: { userId: '999', role: 'user' },
        rawText: '/imem pause off',
      }),
    });
    assert.equal(pauseOff.status, 200);

    const ancientOpen = await reqJson(env.base, '/api/v1/turns/open', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat: { chatId: 'allowed_grp', chatType: 'group' },
        requester: { userId: '999', role: 'member' },
        recallMode: 'session_only',
        triggerEvent: {
          messageId: '90004',
          senderId: '999',
          content: 'Too old for retention window',
          timestamp: 1_100_000_000_000, // 2004-11-09 ms
        },
      }),
    });
    assert.equal(ancientOpen.status, 200);
    assert.equal(ancientOpen.json.skipped, true);
    assert.equal(ancientOpen.json.turnId, null);
    assert.deepEqual(ancientOpen.json.tools, []);

    // 3. Recalled trigger message -> /turns/open returns 409 turn_invalidated
    const cfgWs = await reqJson(env.base, '/admin/api/bots/isla/onebot', {
      method: 'PUT',
      headers: env.adminHeaders,
      body: JSON.stringify({ mode: 'reverse', accessToken: 'ws-f1-secret' }),
    });
    assert.equal(cfgWs.status, 200);

    const wsUrl = `${env.base.replace(/^http:/, 'ws:')}/ws/onebot/qq/isla`;
    ws = new WebSocket(wsUrl, { headers: { Authorization: 'Bearer ws-f1-secret' } });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    ws.send(
      JSON.stringify({
        post_type: 'message',
        message_type: 'group',
        self_id: 10086,
        group_id: 'allowed_grp',
        user_id: 999,
        message_id: 90005,
        time: Math.floor(nowMs / 1000),
        sender: { user_id: 999, nickname: 'Alice' },
        message: [{ type: 'text', data: { text: 'Soon recalled' } }],
      }),
    );
    await waitFor(
      () =>
        queryDb(env.dir, 'isla', 'SELECT message_id FROM raw_episodes WHERE message_id = ?', ['90005']).length === 1,
    );

    ws.send(
      JSON.stringify({
        post_type: 'notice',
        notice_type: 'group_recall',
        self_id: 10086,
        group_id: 'allowed_grp',
        user_id: 999,
        operator_id: 999,
        message_id: 90005,
        time: Math.floor(nowMs / 1000) + 1,
      }),
    );
    await waitFor(
      () =>
        queryDb(env.dir, 'isla', 'SELECT recalled FROM raw_episodes WHERE message_id = ?', ['90005'])[0]?.recalled ===
        1,
    );

    const recalledOpen = await reqJson(env.base, '/api/v1/turns/open', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat: { chatId: 'allowed_grp', chatType: 'group' },
        requester: { userId: '999', role: 'member' },
        recallMode: 'turn_profile',
        triggerEvent: {
          messageId: '90005',
          senderId: '999',
          content: 'Soon recalled',
          timestamp: nowMs,
        },
      }),
    });
    assert.equal(recalledOpen.status, 409);
    assert.equal(recalledOpen.json.error.code, 'turn_invalidated');
  } finally {
    ws?.close();
    await env.cleanup();
  }
});

test('F4 & F6: CQ string fallback ingestion matches WS semantics, and second-level timestamps normalize to ms', async () => {
  const env = await setupServer();
  try {
    const bot = { platform: 'qq', accountId: '10086' };
    const chat = { chatId: 'group_cq_ts', chatType: 'group' };
    const baseSec = Math.floor(Date.now() / 1000);

    // Seed target message 91000 (Bob) and member 777 (Charlie) for reply + @mention social graph edges
    const seedRes = await reqJson(env.base, '/api/v1/turns/open', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat,
        requester: { userId: '888', role: 'member' },
        recallMode: 'session_only',
        triggerEvent: {
          messageId: '91000',
          senderId: '888',
          senderName: 'Bob',
          content: 'Anchor message',
          timestamp: baseSec,
        },
      }),
    });
    assert.equal(seedRes.status, 200);

    const seedCharlie = await reqJson(env.base, '/api/v1/turns/open', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat,
        requester: { userId: '777', role: 'member' },
        recallMode: 'session_only',
        triggerEvent: {
          messageId: '91000b',
          senderId: '777',
          senderName: 'Charlie',
          content: 'Hi everyone',
          timestamp: baseSec,
        },
      }),
    });
    assert.equal(seedCharlie.status, 200);

    // F4: CQ string without segments -> parsed via parseCq for reply_to_id, rendered @mention, and graph interaction
    const cqOpen = await reqJson(env.base, '/api/v1/turns/open', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat,
        requester: { userId: '999', role: 'member' },
        recallMode: 'turn_profile',
        triggerEvent: {
          messageId: '91001',
          senderId: '999',
          senderName: 'Alice',
          content: '[CQ:reply,id=91000][CQ:at,qq=10086][CQ:at,qq=777,name=Charlie] 你好',
          timestamp: baseSec + 1,
        },
      }),
    });
    assert.equal(cqOpen.status, 200);
    const cqRows = queryDb(
      env.dir,
      'isla',
      'SELECT content, reply_to_id, timestamp FROM raw_episodes WHERE message_id = ?',
      ['91001'],
    );
    assert.equal(cqRows.length, 1);
    assert.equal(cqRows[0].reply_to_id, '91000');
    assert.equal(cqRows[0].timestamp, (baseSec + 1) * 1000);
    assert.equal(cqRows[0].content, '[reply:91000 @Bob]@Isla(10086)@Charlie(777) 你好');

    const edges = queryDb(env.dir, 'isla', "SELECT relation FROM graph_edges WHERE scope = 'group' AND chat_id = ?", [
      'group_cq_ts',
    ]);
    assert.ok(edges.some((e) => e.relation === 'reply'));
    assert.ok(edges.some((e) => e.relation === 'at'));

    const signals = queryDb(
      env.dir,
      'isla',
      'SELECT gts.targets FROM graph_turn_signals gts JOIN raw_episodes r ON r.rowid = gts.raw_rowid WHERE r.message_id = ?',
      ['91001'],
    );
    assert.equal(signals.length, 1);
    assert.deepEqual(JSON.parse(signals[0].targets), ['888', '10086', '777']);

    // F6: Second-level timestamp on /turns/:turnId/confirm and /api/v1/replies normalizes to ms
    const confirmSec = baseSec + 5;
    const confirmRes = await reqJson(env.base, `/api/v1/turns/${cqOpen.json.turnId}/confirm`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        messageId: '92001',
        content: 'Reply with second timestamp',
        timestamp: confirmSec,
      }),
    });
    assert.equal(confirmRes.status, 200);
    assert.equal(confirmRes.json.persisted, true);

    const confirmRows = queryDb(env.dir, 'isla', 'SELECT timestamp FROM raw_episodes WHERE message_id = ?', ['92001']);
    assert.equal(confirmRows.length, 1);
    assert.equal(confirmRows[0].timestamp, confirmSec * 1000);

    const replySec = baseSec + 10;
    const replyRes = await reqJson(env.base, '/api/v1/replies', {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({
        bot,
        chat,
        messageId: '92002',
        content: 'Standalone reply with second timestamp',
        timestamp: replySec,
      }),
    });
    assert.equal(replyRes.status, 200);
    assert.equal(replyRes.json.persisted, true);

    const replyRows = queryDb(env.dir, 'isla', 'SELECT timestamp FROM raw_episodes WHERE message_id = ?', ['92002']);
    assert.equal(replyRows.length, 1);
    assert.equal(replyRows[0].timestamp, replySec * 1000);
  } finally {
    await env.cleanup();
  }
});

test('F7: WebUI admin governance endpoints invalidate active turns', async () => {
  const env = await setupServer();
  const bot = { platform: 'qq', accountId: '10086' };
  const chat = { chatId: 'group_gov_1', chatType: 'group' };

  try {
    const createGrant = await reqJson(env.base, '/admin/api/bots/isla/policies/scope-grants', {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({
        userId: '999',
        sourceScopeType: 'dm',
        subCategory: 'identity',
        targetGroupId: 'group_gov_1',
      }),
    });
    assert.equal(createGrant.status, 201);
    const grantId = createGrant.json.grant.id;

    const createSemantic = await reqJson(env.base, '/admin/api/bots/isla/semantics', {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({
        scopeType: 'dm',
        chatId: '999',
        subjectId: '999',
        category: 'user_profile',
        subCategory: 'identity',
        content: 'Alice likes tea',
      }),
    });
    assert.equal(createSemantic.status, 201);
    const semanticId = createSemantic.json.semantic.id;

    const governanceOps = [
      {
        name: 'forget',
        path: '/admin/api/bots/isla/forget',
        method: 'POST',
        body: { scope: 'group', chatId: 'group_gov_1', keyword: 'nonexistent' },
      },
      {
        name: 'user-opt-out',
        path: '/admin/api/bots/isla/policies/user-opt-out',
        method: 'PUT',
        body: { userId: '999', paused: false },
      },
      {
        name: 'scope-grant-delete',
        path: `/admin/api/bots/isla/policies/scope-grants/${encodeURIComponent(grantId)}`,
        method: 'DELETE',
      },
      {
        name: 'exclusions',
        path: '/admin/api/bots/isla/policies/exclusions',
        method: 'PUT',
        body: { semanticId, targetGroupId: 'group_gov_1', excluded: true },
      },
      {
        name: 'dm-sync',
        path: '/admin/api/bots/isla/policies/dm-sync',
        method: 'PUT',
        body: { userId: '999', groupId: 'group_gov_1', enabled: true },
      },
      {
        name: 'chat-policy',
        path: '/admin/api/bots/isla/policies/chat',
        method: 'PUT',
        body: { scope: 'group', chatId: 'group_gov_1', collectEnabled: true },
      },
    ];

    for (let i = 0; i < governanceOps.length; i += 1) {
      const op = governanceOps[i];
      const openRes = await reqJson(env.base, '/api/v1/turns/open', {
        method: 'POST',
        headers: env.hostHeaders,
        body: JSON.stringify({
          bot,
          chat,
          requester: { userId: '999', role: 'member' },
          recallMode: 'session_only',
          triggerEvent: {
            messageId: `9500${i}`,
            senderId: '999',
            senderName: 'Alice',
            content: `Governance check ${op.name}`,
            timestamp: Date.now() + i,
          },
        }),
      });
      assert.equal(openRes.status, 200, `${op.name}: open failed`);
      const turnId = openRes.json.turnId;

      const govRes = await reqJson(env.base, op.path, {
        method: op.method,
        headers: env.adminHeaders,
        ...(op.body ? { body: JSON.stringify(op.body) } : {}),
      });
      assert.equal(govRes.status, 200, `${op.name}: admin call failed`);

      const toolRes = await reqJson(env.base, `/api/v1/turns/${turnId}/tools/search_memory`, {
        method: 'POST',
        headers: env.hostHeaders,
        body: JSON.stringify({ args: { keywords: ['test'] } }),
      });
      assert.equal(toolRes.status, 409, `${op.name}: expected 409 turn_invalidated`);
      assert.equal(toolRes.json.error.code, 'turn_invalidated');
    }
  } finally {
    await env.cleanup();
  }
});
