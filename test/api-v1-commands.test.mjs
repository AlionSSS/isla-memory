import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startWebUiServer } from '../dist/webui/server.js';

function tempDir(prefix = 'isla-api-v1-commands-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function reqJson(baseUrl, path, init = {}) {
  const res = await fetch(`${baseUrl}${path}`, init);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, headers: res.headers, json };
}

async function setupServer() {
  const dir = tempDir();
  const adminToken = 'admin-secret-t4-test';
  const server = await startWebUiServer({
    dataDir: dir,
    port: 0,
    adminToken,
  });
  const base = server.url.replace(/\/$/, '');
  const adminHeaders = {
    Authorization: `Bearer ${adminToken}`,
    'Content-Type': 'application/json',
  };

  assert.equal(
    (
      await reqJson(base, '/admin/api/bots', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ botId: 'isla', platform: 'qq', accountId: '10086', botName: 'Isla' }),
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await reqJson(base, '/admin/api/bots', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ botId: 'yuki', platform: 'qq', accountId: '10087', botName: 'Yuki' }),
      })
    ).status,
    201,
  );

  const tokenRes = await reqJson(base, '/admin/api/host-tokens', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ name: 'dsh-host', botIds: ['isla', 'yuki'] }),
  });
  assert.equal(tokenRes.status, 201);
  const hostHeaders = {
    Authorization: `Bearer ${tokenRes.json.token.token}`,
    'Content-Type': 'application/json',
  };

  return {
    base,
    hostHeaders,
    async openTurn(accountId, chatId, msgId) {
      const res = await reqJson(base, '/api/v1/turns/open', {
        method: 'POST',
        headers: hostHeaders,
        body: JSON.stringify({
          bot: { platform: 'qq', accountId },
          chat: { chatId, chatType: 'group' },
          requester: { userId: '999', role: 'member' },
          recallMode: 'session_only',
          triggerEvent: {
            messageId: msgId,
            senderId: '999',
            senderName: 'Alice',
            content: 'hello',
            timestamp: Date.now(),
          },
        }),
      });
      assert.equal(res.status, 200);
      assert.ok(res.json.turnId, 'Expected openTurn to return a valid turnId');
      return res.json.turnId;
    },
    async close() {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('T4: POST /api/v1/commands enforces group @mention, private no-@, self-ignore, and DM-only checks', async () => {
  const env = await setupServer();
  try {
    const postCmd = (body) =>
      reqJson(env.base, '/api/v1/commands', {
        method: 'POST',
        headers: env.hostHeaders,
        body: JSON.stringify(body),
      });

    // Non-/imem message -> unhandled
    const nonCmd = await postCmd({
      bot: { platform: 'qq', accountId: '10086' },
      chat: { chatId: '123456', chatType: 'group' },
      requester: { userId: '999', role: 'member' },
      rawText: 'hello world',
      isMentioned: true,
    });
    assert.equal(nonCmd.status, 200);
    assert.deepEqual(nonCmd.json, { handled: false, invalidatesTurns: false });

    // Group chat without isMentioned -> unhandled
    const groupNoMention = await postCmd({
      bot: { platform: 'qq', accountId: '10086' },
      chat: { chatId: '123456', chatType: 'group' },
      requester: { userId: '999', role: 'member' },
      rawText: '/imem me',
      isMentioned: false,
    });
    assert.equal(groupNoMention.status, 200);
    assert.deepEqual(groupNoMention.json, { handled: false, invalidatesTurns: false });

    // Group chat with isMentioned: true -> handled (empty profile -> text)
    const groupMentioned = await postCmd({
      bot: { platform: 'qq', accountId: '10086' },
      chat: { chatId: '123456', chatType: 'group' },
      requester: { userId: '999', role: 'member' },
      rawText: '/imem me',
      isMentioned: true,
    });
    assert.equal(groupMentioned.status, 200);
    assert.equal(groupMentioned.json.handled, true);
    assert.equal(groupMentioned.json.invalidatesTurns, false);
    assert.equal(groupMentioned.json.reply.type, 'text');
    assert.match(groupMentioned.json.reply.text, /暂无画像记忆/);

    // Private chat without isMentioned -> handled
    const privateCmd = await postCmd({
      bot: { platform: 'qq', accountId: '10086' },
      chat: { chatId: '999', chatType: 'private' },
      requester: { userId: '999', role: 'user' },
      rawText: '/imem',
    });
    assert.equal(privateCmd.status, 200);
    assert.equal(privateCmd.json.handled, true);
    assert.equal(privateCmd.json.reply.type, 'text');
    assert.match(privateCmd.json.reply.text, /\/imem me \[groupId\]/);

    // Bot itself as requester -> ignored
    const selfCmd = await postCmd({
      bot: { platform: 'qq', accountId: '10086' },
      chat: { chatId: '10086', chatType: 'private' },
      requester: { userId: '10086', role: 'user' },
      rawText: '/imem me',
    });
    assert.equal(selfCmd.status, 200);
    assert.deepEqual(selfCmd.json, { handled: false, invalidatesTurns: false });

    // DM-only command in group chat -> friendly Chinese permission error reply
    const dmOnlyInGroup = await postCmd({
      bot: { platform: 'qq', accountId: '10086' },
      chat: { chatId: '123456', chatType: 'group' },
      requester: { userId: '999', role: 'member' },
      rawText: '/imem profile add identity 测试',
      isMentioned: true,
    });
    assert.equal(dmOnlyInGroup.status, 200);
    assert.equal(dmOnlyInGroup.json.handled, true);
    assert.equal(dmOnlyInGroup.json.invalidatesTurns, false);
    assert.equal(dmOnlyInGroup.json.reply.type, 'text');
    assert.equal(dmOnlyInGroup.json.reply.text, '无法执行此记忆命令。请检查权限或参数。');
  } finally {
    await env.close();
  }
});

test('T4: POST /api/v1/commands supports profile, forward_nodes me, source, sync, grant, exclude, pause, forget', async () => {
  const env = await setupServer();
  try {
    const dmCmd = (rawText) =>
      reqJson(env.base, '/api/v1/commands', {
        method: 'POST',
        headers: env.hostHeaders,
        body: JSON.stringify({
          bot: { platform: 'qq', accountId: '10086' },
          chat: { chatId: '999', chatType: 'private' },
          requester: { userId: '999', role: 'user' },
          rawText,
        }),
      });

    // 1. profile add
    const added = await dmCmd('/imem profile add identity 全栈工程师');
    assert.equal(added.status, 200);
    assert.equal(added.json.handled, true);
    assert.equal(added.json.invalidatesTurns, false);
    const addedPayload = JSON.parse(added.json.reply.text);
    const semanticId = addedPayload.id;
    assert.ok(typeof semanticId === 'string' && semanticId.length > 0);

    // 2. profile list
    const listed = await dmCmd('/imem profile list');
    assert.equal(listed.status, 200);
    const listPayload = JSON.parse(listed.json.reply.text);
    assert.equal(listPayload.page, 1);
    assert.equal(listPayload.items.length, 1);
    assert.equal(listPayload.items[0].id, semanticId);
    assert.equal(listPayload.items[0].content, '全栈工程师');

    // 3. me -> forward_nodes with title/content and plain text fallback
    const me = await dmCmd('/imem me');
    assert.equal(me.status, 200);
    assert.equal(me.json.handled, true);
    assert.equal(me.json.reply.type, 'forward_nodes');
    assert.ok(Array.isArray(me.json.reply.nodes) && me.json.reply.nodes.length >= 2);
    assert.equal(me.json.reply.nodes[0].title, '记忆画像卡');
    assert.match(me.json.reply.nodes[1].content, /全栈工程师/);
    assert.match(me.json.reply.text, /全栈工程师/);

    // 4. source
    const source = await dmCmd(`/imem source ${semanticId}`);
    assert.equal(source.status, 200);
    assert.equal(source.json.handled, true);
    assert.equal(source.json.reply.type, 'text');
    const sourcePayload = JSON.parse(source.json.reply.text);
    assert.equal(sourcePayload.kind, 'semantic');
    assert.equal(sourcePayload.semantic.id, semanticId);

    // 5. sync on / list / off
    const syncOn = await dmCmd('/imem sync * on');
    assert.equal(syncOn.json.invalidatesTurns, false);
    assert.deepEqual(JSON.parse(syncOn.json.reply.text), { groupId: '*', enabled: true });

    const syncList = await dmCmd('/imem sync list');
    assert.equal(syncList.status, 200);
    const syncOverview = JSON.parse(syncList.json.reply.text);
    assert.equal(typeof syncOverview, 'object');
    assert.ok(syncOverview !== null && !Array.isArray(syncOverview));

    const syncOff = await dmCmd('/imem sync * off');
    assert.equal(syncOff.json.invalidatesTurns, true);

    // 6. grant add / list / remove
    const grantAdd = await dmCmd('/imem grant add dm identity 20001');
    assert.equal(grantAdd.json.invalidatesTurns, false);
    const grantId = JSON.parse(grantAdd.json.reply.text).id;
    assert.ok(grantId);

    const grantList = await dmCmd('/imem grant list');
    assert.equal(JSON.parse(grantList.json.reply.text).length, 1);

    // 7. exclude / unexclude
    const excluded = await dmCmd(`/imem exclude ${semanticId} 20001`);
    assert.equal(excluded.json.invalidatesTurns, true);
    assert.equal(JSON.parse(excluded.json.reply.text).updated, true);

    const unexcluded = await dmCmd(`/imem unexclude ${semanticId} 20001`);
    assert.equal(unexcluded.json.invalidatesTurns, false);
    assert.equal(JSON.parse(unexcluded.json.reply.text).removed, true);

    // 8. grant remove
    const grantRemoved = await dmCmd(`/imem grant remove ${grantId}`);
    assert.equal(grantRemoved.json.invalidatesTurns, true);
    assert.equal(JSON.parse(grantRemoved.json.reply.text).removed, true);

    // 9. pause on / off
    const pauseOn = await dmCmd('/imem pause on');
    assert.equal(pauseOn.json.invalidatesTurns, true);
    assert.deepEqual(JSON.parse(pauseOn.json.reply.text), { paused: true });

    const pauseOff = await dmCmd('/imem pause off');
    assert.equal(pauseOff.json.invalidatesTurns, false);
    assert.deepEqual(JSON.parse(pauseOff.json.reply.text), { paused: false });

    // 10. forget
    const forgot = await dmCmd('/imem forget 全栈工程师');
    assert.equal(forgot.json.invalidatesTurns, true);
    assert.equal(forgot.json.handled, true);
  } finally {
    await env.close();
  }
});

test('T4: mutating commands (forget, pause, grant remove, exclude) immediately invalidate active turns for target bot only', async () => {
  const env = await setupServer();
  try {
    const dmCmd = (rawText) =>
      reqJson(env.base, '/api/v1/commands', {
        method: 'POST',
        headers: env.hostHeaders,
        body: JSON.stringify({
          bot: { platform: 'qq', accountId: '10086' },
          chat: { chatId: '999', chatType: 'private' },
          requester: { userId: '999', role: 'user' },
          rawText,
        }),
      });

    const addProfile = await dmCmd('/imem profile add preference 喜欢喝拿铁');
    const semanticId = JSON.parse(addProfile.json.reply.text).id;
    const addGrant = await dmCmd('/imem grant add dm preference 30001');
    const grantId = JSON.parse(addGrant.json.reply.text).id;

    // Open an active turn on bot yuki (10087) to verify isolation
    const yukiTurnId = await env.openTurn('10087', '55555', 'yuki-msg-1');

    const mutatingCommands = [
      `/imem exclude ${semanticId} 30001`,
      `/imem grant remove ${grantId}`,
      '/imem forget 喜欢喝拿铁',
      '/imem pause on',
    ];

    for (let i = 0; i < mutatingCommands.length; i += 1) {
      const islaTurnId = await env.openTurn('10086', '123456', `isla-msg-${i + 1}`);
      const cmdRes = await dmCmd(mutatingCommands[i]);
      assert.equal(cmdRes.status, 200);
      assert.equal(cmdRes.json.handled, true);
      assert.equal(cmdRes.json.invalidatesTurns, true);

      // Tool call on invalidated turn -> 409 turn_invalidated
      const toolRes = await reqJson(env.base, `/api/v1/turns/${islaTurnId}/tools/fetch_recent_messages`, {
        method: 'POST',
        headers: env.hostHeaders,
        body: JSON.stringify({ args: { limit: 5 } }),
      });
      assert.equal(toolRes.status, 409);
      assert.equal(toolRes.json.error.code, 'turn_invalidated');

      // Confirm on invalidated turn -> 409 turn_invalidated
      const confirmRes = await reqJson(env.base, `/api/v1/turns/${islaTurnId}/confirm`, {
        method: 'POST',
        headers: env.hostHeaders,
        body: JSON.stringify({
          messageId: `bot-reply-${i + 1}`,
          content: 'stale reply',
          timestamp: Date.now(),
        }),
      });
      assert.equal(confirmRes.status, 409);
      assert.equal(confirmRes.json.error.code, 'turn_invalidated');
    }

    // Yuki's turn must still be active and unaffected
    const yukiToolRes = await reqJson(env.base, `/api/v1/turns/${yukiTurnId}/tools/fetch_recent_messages`, {
      method: 'POST',
      headers: env.hostHeaders,
      body: JSON.stringify({ args: { limit: 5 } }),
    });
    assert.equal(yukiToolRes.status, 200);
  } finally {
    await env.close();
  }
});

test('F4: POST /api/v1/commands matches /imem case-insensitively (/IMEM me, /Imem help)', async () => {
  const env = await setupServer();
  try {
    const postCmd = (body) =>
      reqJson(env.base, '/api/v1/commands', {
        method: 'POST',
        headers: env.hostHeaders,
        body: JSON.stringify(body),
      });

    const upperMe = await postCmd({
      bot: { platform: 'qq', accountId: '10086' },
      chat: { chatId: '999', chatType: 'private' },
      requester: { userId: '999', role: 'user' },
      rawText: '/IMEM me',
    });
    assert.equal(upperMe.status, 200);
    assert.equal(upperMe.json.handled, true);
    assert.equal(upperMe.json.reply.type, 'text');
    assert.match(upperMe.json.reply.text, /暂无画像记忆/);

    const mixedHelp = await postCmd({
      bot: { platform: 'qq', accountId: '10086' },
      chat: { chatId: '123456', chatType: 'group' },
      requester: { userId: '999', role: 'member' },
      rawText: '/Imem help',
      isMentioned: true,
    });
    assert.equal(mixedHelp.status, 200);
    assert.equal(mixedHelp.json.handled, true);
    assert.equal(mixedHelp.json.reply.type, 'text');
    assert.match(mixedHelp.json.reply.text, /\/imem me \[groupId\]/);
  } finally {
    await env.close();
  }
});
