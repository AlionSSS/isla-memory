import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { BotRegistry } from '../dist/engine/registry.js';
import { startWebUiServer } from '../dist/webui/server.js';
import { parseOneBotFrame } from '../dist/onebot/frame-parser.js';
import { createOneBotWsManager } from '../dist/onebot/ws-manager.js';
import { isImemCommandEvent, matchImemCommandText } from '../dist/protocol/imem-command.js';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), `isla-t2-${prefix}-`));
}

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function connectWs(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_req, res) => {
      reject(Object.assign(new Error(`Unexpected status ${res.statusCode}`), { statusCode: res.statusCode }));
    });
    ws.once('error', reject);
  });
}

test('parseOneBotFrame preserves 64-bit integer IDs without mutating string contents', () => {
  const raw = '{"post_type":"message","message_type":"group","time":1734278400,'
    + '"self_id":9007199254740993,"user_id":1234567890123456789,"group_id":9007199254740995,'
    + '"message_id":9007199254740997,'
    + '"message":[{"type":"at","data":{"qq":9007199254740993}},'
    + '{"type":"reply","data":{"id":9007199254740999}},'
    + '{"type":"text","data":{"text":"literal \\"user_id\\":9007199254740993 untouched"}}]}';

  const parsed = parseOneBotFrame(raw);
  assert.ok(parsed);
  assert.equal(parsed.self_id, '9007199254740993');
  assert.equal(parsed.user_id, '1234567890123456789');
  assert.equal(parsed.group_id, '9007199254740995');
  assert.equal(parsed.message_id, '9007199254740997');
  assert.equal(parsed.time, 1734278400);
  assert.equal(parsed.message[0].data.qq, '9007199254740993');
  assert.equal(parsed.message[1].data.id, '9007199254740999');
  assert.equal(parsed.message[2].data.text, 'literal "user_id":9007199254740993 untouched');
});

test('shared /imem recognizer enforces private direct and group @self rules', () => {
  const selfId = '10086';
  assert.equal(isImemCommandEvent({
    platform: 'qq',
    self_id: selfId,
    post_type: 'message',
    message_type: 'private',
    time: 1734278400,
    user_id: '42',
    message: [{ type: 'text', data: { text: '/imem me' } }],
  }, selfId), true);

  assert.equal(isImemCommandEvent({
    platform: 'qq',
    self_id: selfId,
    post_type: 'message',
    message_type: 'group',
    time: 1734278400,
    user_id: '42',
    group_id: '777',
    message: [{ type: 'text', data: { text: '/imem me' } }],
  }, selfId), false);

  assert.equal(isImemCommandEvent({
    platform: 'qq',
    self_id: selfId,
    post_type: 'message',
    message_type: 'group',
    time: 1734278400,
    user_id: '42',
    group_id: '777',
    message: [
      { type: 'at', data: { qq: selfId } },
      { type: 'text', data: { text: ' /imem forget tea' } },
    ],
  }, selfId), true);

  assert.deepEqual(
    matchImemCommandText({ rawText: '  /imem source ep_1 ', chatType: 'group', isMentioned: true }),
    { argsText: 'source ep_1' },
  );
  assert.equal(
    matchImemCommandText({ rawText: '/imem source ep_1', chatType: 'group', isMentioned: false }),
    undefined,
  );

  // F4: case-insensitive /imem + CQ string with extra parameters on @at
  assert.deepEqual(
    matchImemCommandText({ rawText: '/IMEM me', chatType: 'private', isMentioned: false }),
    { argsText: 'me' },
  );
  assert.deepEqual(
    matchImemCommandText({ rawText: '/Imem help', chatType: 'group', isMentioned: true }),
    { argsText: 'help' },
  );
  assert.equal(isImemCommandEvent({
    platform: 'qq',
    self_id: selfId,
    post_type: 'message',
    message_type: 'group',
    time: 1734278400,
    user_id: '42',
    group_id: '777',
    message: '[CQ:at,qq=10086,name=艾拉] /IMEM me',
  }, selfId), true);
});

test('reverse WS enforces path/token/platform/self_id guards, filters message_sent & /imem, and fires recall hook', async () => {
  const dir = makeTempDir('reverse');
  const invalidatedBots = [];
  const adminToken = 'admin-secret-token-123456';
  const registry = new BotRegistry();
  let handle;
  try {
    await registry.init(dir);
    await registry.createRobot({
      botId: 'isla_rev',
      platform: 'qq',
      accountId: '9007199254740993',
      botName: 'Isla',
    });
    await registry.updateRobotOneBot('isla_rev', {
      mode: 'reverse',
      accessToken: 'rev-secret',
      heartbeatTimeoutMs: 60_000,
    });

    handle = await startWebUiServer({
      registry,
      host: '127.0.0.1',
      port: 0,
      adminToken,
      onBotTurnsInvalidated: (botId) => invalidatedBots.push(botId),
    });

    const wsBase = `ws://127.0.0.1:${handle.port}`;

    // Unregistered bot -> 404 (and must NOT auto-register)
    await assert.rejects(
      () => connectWs(`${wsBase}/ws/onebot/qq/unknown_bot`, { Authorization: 'Bearer rev-secret' }),
      (err) => err.statusCode === 404,
    );
    assert.equal(registry.listRobots().some((r) => r.botId === 'unknown_bot'), false);

    // Wrong platform -> 403
    await assert.rejects(
      () => connectWs(`${wsBase}/ws/onebot/wechat/isla_rev`, { Authorization: 'Bearer rev-secret' }),
      (err) => err.statusCode === 403,
    );

    // Wrong token -> 401
    await assert.rejects(
      () => connectWs(`${wsBase}/ws/onebot/qq/isla_rev`, { Authorization: 'Bearer wrong-token' }),
      (err) => err.statusCode === 401,
    );

    // Valid connection via ?access_token=
    const ws = await connectWs(`${wsBase}/ws/onebot/qq/isla_rev?access_token=rev-secret`);
    try {
      await waitFor(() => handle.onebot.getStatus('isla_rev').status === 'connected');

      const nowSec = Math.floor(Date.now() / 1000);

      // 1) Mismatched self_id -> rejected
      ws.send(`{"post_type":"message","message_type":"group","time":${nowSec},`
        + '"self_id":9999999999999999,"user_id":101,"group_id":200,"message_id":301,'
        + '"message":[{"type":"text","data":{"text":"wrong bot"}}]}');

      // 2) message_sent -> ignored
      ws.send(`{"post_type":"message_sent","message_type":"group","time":${nowSec + 1},`
        + '"self_id":9007199254740993,"user_id":9007199254740993,"group_id":9007199254740995,"message_id":302,'
        + '"message":[{"type":"text","data":{"text":"self sent"}}]}');

      // 3) Private /imem -> filtered
      ws.send(`{"post_type":"message","message_type":"private","time":${nowSec + 2},`
        + '"self_id":9007199254740993,"user_id":9007199254740994,"message_id":303,'
        + '"message":[{"type":"text","data":{"text":"/imem me"}}]}');

      // 4) Group @self /imem -> filtered
      ws.send(`{"post_type":"message","message_type":"group","time":${nowSec + 3},`
        + '"self_id":9007199254740993,"user_id":9007199254740994,"group_id":9007199254740995,"message_id":304,'
        + '"message":[{"type":"at","data":{"qq":9007199254740993}},{"type":"text","data":{"text":" /imem forget secret"}}]}');

      // 5) Valid group message with 64-bit IDs -> persisted
      ws.send(`{"post_type":"message","message_type":"group","time":${nowSec + 4},`
        + '"self_id":9007199254740993,"user_id":9007199254740994,"group_id":9007199254740995,"message_id":9007199254740997,'
        + '"sender":{"nickname":"Alice"},"message":[{"type":"text","data":{"text":"hello 64bit world"}}]}');

      const { db } = await registry.getEngineInternals({ platform: 'qq', accountId: '9007199254740993' });

      const rows = await waitFor(() => {
        const list = db.prepare('SELECT chat_id, user_id, message_id, content, recalled FROM raw_episodes').all();
        return list.length === 1 ? list : null;
      });
      assert.equal(rows[0].chat_id, '9007199254740995');
      assert.equal(rows[0].user_id, '9007199254740994');
      assert.equal(rows[0].message_id, '9007199254740997');
      assert.equal(rows[0].content, 'hello 64bit world');
      assert.equal(rows[0].recalled, 0);

      // 6) Recall event -> logical erase + invalidation hook
      ws.send(`{"post_type":"notice","notice_type":"group_recall","time":${nowSec + 5},`
        + '"self_id":9007199254740993,"user_id":9007199254740994,"group_id":9007199254740995,"message_id":9007199254740997}');

      await waitFor(() => {
        const row = db.prepare('SELECT recalled FROM raw_episodes WHERE message_id = ?').get('9007199254740997');
        return row?.recalled === 1;
      });
      assert.deepEqual(invalidatedBots, ['isla_rev']);
    } finally {
      ws.close();
    }
  } finally {
    await handle?.close();
    await registry.shutdownAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('forward WS connects with Bearer token, ingests 64-bit frames, and remains strictly inbound-only', async () => {
  const dir = makeTempDir('forward');
  const mockWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const receivedAuthHeaders = [];
  const outboundFramesFromCore = [];
  let serverSideSocket = null;
  const registry = new BotRegistry();
  let handle;

  mockWss.on('connection', (ws, req) => {
    receivedAuthHeaders.push(req.headers.authorization);
    serverSideSocket = ws;
    ws.on('message', (data) => outboundFramesFromCore.push(String(data)));
  });

  try {
    await new Promise((resolve) => mockWss.once('listening', resolve));
    const addr = mockWss.address();
    const forwardUrl = `ws://127.0.0.1:${addr.port}`;

    await registry.init(dir);
    await registry.createRobot({
      botId: 'isla_fwd',
      platform: 'qq',
      accountId: '9007199254740999',
      botName: 'IslaFwd',
    });
    await registry.updateRobotOneBot('isla_fwd', {
      mode: 'forward',
      url: forwardUrl,
      accessToken: 'fwd-token-xyz',
      heartbeatTimeoutMs: 60_000,
    });

    handle = await startWebUiServer({
      registry,
      host: '127.0.0.1',
      port: 0,
      adminToken: 'admin-secret-token-123456',
    });

    await waitFor(() => serverSideSocket !== null && handle.onebot.getStatus('isla_fwd').status === 'connected');
    assert.equal(receivedAuthHeaders[0], 'Bearer fwd-token-xyz');

    const nowSec = Math.floor(Date.now() / 1000);
    serverSideSocket.send(`{"post_type":"message","message_type":"private","time":${nowSec},`
      + '"self_id":9007199254740999,"user_id":9007199254741001,"message_id":9007199254741003,'
      + '"sender":{"nickname":"Bob"},"message":[{"type":"text","data":{"text":"forward hello"}}]}');

    const { db } = await registry.getEngineInternals({ platform: 'qq', accountId: '9007199254740999' });

    const row = await waitFor(() =>
      db.prepare('SELECT chat_id, user_id, message_id, content FROM raw_episodes WHERE message_id = ?').get('9007199254741003'),
    );
    assert.equal(row.chat_id, '9007199254741001');
    assert.equal(row.content, 'forward hello');
    assert.equal(outboundFramesFromCore.length, 0);
  } finally {
    await handle?.close();
    await registry.shutdownAll();
    for (const client of mockWss.clients) client.terminate();
    await new Promise((resolve) => mockWss.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ingestion blocklist/allowlist filters and single-bot hot reload', async () => {
  const dir = makeTempDir('gate-reload');
  const adminToken = 'admin-secret-token-123456';
  const registry = new BotRegistry();
  let handle;
  try {
    await registry.init(dir);

    await registry.createRobot({ botId: 'bot_a', platform: 'qq', accountId: '1001', botName: 'BotA' });
    await registry.updateRobotOneBot('bot_a', { mode: 'reverse', accessToken: 'tok-a' });
    await registry.saveFileBotOverride('bot_a', {
      ingestion: {
        enabled: true,
        groupMode: 'allowlist',
        groupIds: ['100', '999'],
        privateMode: 'blocklist',
        privateIds: ['500'],
      },
    });

    await registry.createRobot({ botId: 'bot_b', platform: 'qq', accountId: '1002', botName: 'BotB' });
    await registry.updateRobotOneBot('bot_b', { mode: 'reverse', accessToken: 'tok-b' });

    handle = await startWebUiServer({
      registry,
      host: '127.0.0.1',
      port: 0,
      adminToken,
    });

    const wsBase = `ws://127.0.0.1:${handle.port}`;
    const wsA = await connectWs(`${wsBase}/ws/onebot/qq/bot_a`, { Authorization: 'Bearer tok-a' });
    const wsB = await connectWs(`${wsBase}/ws/onebot/qq/bot_b`, { Authorization: 'Bearer tok-b' });

    let wsAClosed = false;
    let wsBClosed = false;
    wsA.on('close', () => { wsAClosed = true; });
    wsB.on('close', () => { wsBClosed = true; });

    try {
      await waitFor(() =>
        handle.onebot.getStatus('bot_a').status === 'connected'
        && handle.onebot.getStatus('bot_b').status === 'connected',
      );

      const nowSec = Math.floor(Date.now() / 1000);

      // Group 999: in allowlist -> persisted
      wsA.send(JSON.stringify({
        post_type: 'message', message_type: 'group', time: nowSec,
        self_id: '1001', user_id: '10', group_id: '999', message_id: 'm_group_999',
        message: [{ type: 'text', data: { text: 'group 999 allowed' } }],
      }));
      // Group 200: not in allowlist -> must be dropped
      wsA.send(JSON.stringify({
        post_type: 'message', message_type: 'group', time: nowSec + 1,
        self_id: '1001', user_id: '10', group_id: '200', message_id: 'm_not_allowed',
        message: [{ type: 'text', data: { text: 'not in allowlist' } }],
      }));
      // Private 500: in private blocklist -> must be dropped
      wsA.send(JSON.stringify({
        post_type: 'message', message_type: 'private', time: nowSec + 2,
        self_id: '1001', user_id: '500', message_id: 'm_priv_blocked',
        message: [{ type: 'text', data: { text: 'private blocked' } }],
      }));
      // Group 100: allowed -> persisted
      wsA.send(JSON.stringify({
        post_type: 'message', message_type: 'group', time: nowSec + 3,
        self_id: '1001', user_id: '10', group_id: '100', message_id: 'm_group_ok',
        message: [{ type: 'text', data: { text: 'group allowed' } }],
      }));
      // Private 501: not in blocklist -> persisted
      wsA.send(JSON.stringify({
        post_type: 'message', message_type: 'private', time: nowSec + 4,
        self_id: '1001', user_id: '501', message_id: 'm_priv_ok',
        message: [{ type: 'text', data: { text: 'private allowed' } }],
      }));

      const { db: dbA } = await registry.getEngineInternals({ platform: 'qq', accountId: '1001' });
      const idsA = await waitFor(() => {
        const rows = dbA.prepare('SELECT message_id FROM raw_episodes ORDER BY message_id').all();
        return rows.length === 3 ? rows.map((r) => r.message_id) : null;
      });
      assert.deepEqual(idsA, ['m_group_999', 'm_group_ok', 'm_priv_ok']);

      // Hot reload ONLY bot_a via Admin API -> bot_a socket closes, bot_b stays connected and keeps ingesting!
      const res = await fetch(`http://127.0.0.1:${handle.port}/admin/api/bots/bot_a/onebot`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mode: 'disabled', heartbeatTimeoutMs: 60_000 }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.status.status, 'disabled');

      await waitFor(() => wsAClosed === true);
      assert.equal(wsBClosed, false);
      assert.equal(handle.onebot.getStatus('bot_b').status, 'connected');

      // bot_b continues ingesting unaffected
      wsB.send(JSON.stringify({
        post_type: 'message', message_type: 'private', time: nowSec + 5,
        self_id: '1002', user_id: '601', message_id: 'm_bot_b_ok',
        message: [{ type: 'text', data: { text: 'bot_b still alive' } }],
      }));
      const { db: dbB } = await registry.getEngineInternals({ platform: 'qq', accountId: '1002' });
      const rowB = await waitFor(() =>
        dbB.prepare('SELECT content FROM raw_episodes WHERE message_id = ?').get('m_bot_b_ok'),
      );
      assert.equal(rowB.content, 'bot_b still alive');
    } finally {
      wsA.close();
      wsB.close();
    }
  } finally {
    await handle?.close();
    await registry.shutdownAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F5: PUT /admin/api/bots/:botId/onebot preserves omitted token, blocks clearing in reverse, and allows clearing in disabled/forward', async () => {
  const dir = makeTempDir('f5-token');
  const adminToken = 'admin-secret-token-123456';
  const registry = new BotRegistry();
  let handle;
  try {
    await registry.init(dir);
    await registry.createRobot({ botId: 'bot_tok', platform: 'qq', accountId: '1003', botName: 'BotTok' });
    await registry.updateRobotOneBot('bot_tok', {
      mode: 'reverse',
      accessToken: 'initial-secret-xyz',
      heartbeatTimeoutMs: 60_000,
    });

    handle = await startWebUiServer({
      registry,
      host: '127.0.0.1',
      port: 0,
      adminToken,
    });

    const baseUrl = `http://127.0.0.1:${handle.port}`;
    const wsBase = `ws://127.0.0.1:${handle.port}`;
    const headers = {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    };

    // 1. Omitting accessToken preserves existing token
    const keepRes = await fetch(`${baseUrl}/admin/api/bots/bot_tok/onebot`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ mode: 'reverse', heartbeatTimeoutMs: 45_000 }),
    });
    assert.equal(keepRes.status, 200);
    const keepBody = await keepRes.json();
    assert.equal(keepBody.onebot.accessToken, 'initial-secret-xyz');
    assert.equal(keepBody.onebot.accessTokenMask.configured, true);

    await assert.rejects(
      () => connectWs(`${wsBase}/ws/onebot/qq/bot_tok`),
      (err) => err.statusCode === 401,
    );

    // 2. Passing empty string in reverse mode is rejected (ADR-0030)
    const rejectClearRes = await fetch(`${baseUrl}/admin/api/bots/bot_tok/onebot`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ mode: 'reverse', accessToken: '', heartbeatTimeoutMs: 45_000 }),
    });
    assert.equal(rejectClearRes.status, 400);
    const rejectClearBody = await rejectClearRes.json();
    assert.equal(rejectClearBody.error, 'access_token_required');

    // 3. Clearing accessToken is allowed when leaving reverse mode (e.g. disabled)
    const clearRes = await fetch(`${baseUrl}/admin/api/bots/bot_tok/onebot`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ mode: 'disabled', accessToken: '', heartbeatTimeoutMs: 45_000 }),
    });
    assert.equal(clearRes.status, 200);
    const clearBody = await clearRes.json();
    assert.equal(clearBody.onebot.accessToken, '');
    assert.equal(clearBody.onebot.accessTokenMask.configured, false);

    const getRes = await fetch(`${baseUrl}/admin/api/bots/bot_tok/onebot`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.equal(getBody.onebot.accessToken, '');
    assert.equal(getBody.onebot.accessTokenMask.configured, false);
  } finally {
    await handle?.close();
    await registry.shutdownAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F3: OneBot WS watchdog actively sends ws.ping() on quiet connections and terminates unresponsive peers', async () => {
  // Part 1: Quiet forward WS peer responding to protocol ping/pong stays connected > 3x heartbeatTimeoutMs
  const quietWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  let quietPings = 0;
  let quietDisconnects = 0;
  quietWss.on('connection', (ws) => {
    ws.on('ping', () => {
      quietPings += 1;
    });
    ws.on('close', () => {
      quietDisconnects += 1;
    });
  });

  await new Promise((resolve) => quietWss.once('listening', resolve));
  const quietPort = quietWss.address().port;

  let robots = [
    {
      botId: 'bot_quiet',
      platform: 'qq',
      accountId: '2001',
      onebot: {
        mode: 'forward',
        url: `ws://127.0.0.1:${quietPort}`,
        heartbeatTimeoutMs: 200,
      },
    },
  ];
  const mockBots = {
    listRobots: () => robots,
    getRobot: (botId) => robots.find((r) => r.botId === botId),
    onRobotChanged: () => () => {},
  };
  const onFrame = () => {
    throw new Error('Unexpected onFrame call on quiet connection');
  };

  const quietManager = createOneBotWsManager({
    bots: mockBots,
    onFrame,
    logger: { warn() {}, error() {} },
    initialReconnectDelayMs: 50,
    maxReconnectDelayMs: 100,
  });

  try {
    quietManager.startAll();
    await waitFor(() => quietManager.getStatus('bot_quiet').status === 'connected');
    await new Promise((resolve) => setTimeout(resolve, 650));

    assert.equal(quietManager.getStatus('bot_quiet').status, 'connected');
    assert.equal(quietDisconnects, 0);
    assert.ok(quietPings >= 3, `Expected at least 3 active pings, got ${quietPings}`);
  } finally {
    await quietManager.close();
    for (const client of quietWss.clients) client.terminate();
    await new Promise((resolve) => quietWss.close(() => resolve()));
  }

  // Part 2: Unresponsive peer (autoPong: false) triggers Heartbeat timeout terminate and reconnect
  const deafWss = new WebSocketServer({ host: '127.0.0.1', port: 0, autoPong: false });
  let connectionCount = 0;
  let closedByTimeoutCount = 0;
  deafWss.on('connection', (ws) => {
    connectionCount += 1;
    ws.on('close', () => {
      closedByTimeoutCount += 1;
    });
  });

  await new Promise((resolve) => deafWss.once('listening', resolve));
  const deafPort = deafWss.address().port;

  robots = [
    {
      botId: 'bot_deaf',
      platform: 'qq',
      accountId: '2002',
      onebot: {
        mode: 'forward',
        url: `ws://127.0.0.1:${deafPort}`,
        heartbeatTimeoutMs: 200,
      },
    },
  ];

  const deafManager = createOneBotWsManager({
    bots: mockBots,
    onFrame,
    logger: { warn() {}, error() {} },
    initialReconnectDelayMs: 50,
    maxReconnectDelayMs: 100,
  });

  try {
    deafManager.startAll();
    await waitFor(() => connectionCount >= 1);
    await waitFor(() => closedByTimeoutCount >= 1 && /Heartbeat timeout after 200ms/.test(deafManager.getStatus('bot_deaf').lastError ?? ''));
    await waitFor(() => connectionCount >= 2, 2000);
  } finally {
    await deafManager.close();
    for (const client of deafWss.clients) client.terminate();
    await new Promise((resolve) => deafWss.close(() => resolve()));
  }
});

test('BotRegistry.ingestOneBotFrame pre-filters without waking idle bots and ingests valid/recall frames in one pass', async () => {
  const dir = makeTempDir('inprocess-ingest');
  const registry = new BotRegistry();
  try {
    await registry.init(dir, {
      ingestion: {
        enabled: true,
        groupMode: 'allowlist',
        groupIds: ['1001'],
      },
    });
    await registry.createRobot({
      botId: 'isla_inproc',
      platform: 'qq',
      accountId: '9007199254740993',
      botName: 'Isla',
    });

    // Invalid JSON -> invalid, bot remains idle
    assert.deepEqual(await registry.ingestOneBotFrame('isla_inproc', 'not-json'), { kind: 'invalid' });

    // Meta event -> ignored, bot remains idle
    assert.deepEqual(
      await registry.ingestOneBotFrame('isla_inproc', JSON.stringify({ post_type: 'meta_event', time: 1734278400 })),
      { kind: 'ignored', reason: 'meta_event' },
    );

    // Mismatched self_id -> rejected with reason, bot remains idle
    const mismatch = await registry.ingestOneBotFrame(
      'isla_inproc',
      '{"post_type":"message","message_type":"group","time":1734278400,"self_id":12345,"user_id":42,"group_id":1001,"message_id":1,"message":"hi"}',
    );
    assert.equal(mismatch.kind, 'rejected');
    assert.match(mismatch.reason, /self_id=12345/);

    // message_sent -> ignored, bot remains idle
    assert.deepEqual(
      await registry.ingestOneBotFrame(
        'isla_inproc',
        '{"post_type":"message_sent","message_type":"group","time":1734278400,"self_id":9007199254740993,"user_id":9007199254740993,"group_id":1001,"message_id":2,"message":"echo"}',
      ),
      { kind: 'ignored', reason: 'message_sent' },
    );

    // /imem command -> ignored, bot remains idle
    assert.deepEqual(
      await registry.ingestOneBotFrame(
        'isla_inproc',
        '{"post_type":"message","message_type":"private","time":1734278400,"self_id":9007199254740993,"user_id":42,"message_id":3,"message":"/imem me"}',
      ),
      { kind: 'ignored', reason: 'imem_command' },
    );

    // Non-collectible group -> ignored, bot remains idle (must NOT acquire lease)
    assert.deepEqual(
      await registry.ingestOneBotFrame(
        'isla_inproc',
        '{"post_type":"message","message_type":"group","time":1734278400,"self_id":9007199254740993,"user_id":42,"group_id":9999,"message_id":4,"message":"blocked group"}',
      ),
      { kind: 'ignored', reason: 'not_collectible' },
    );
    assert.equal(registry.listActiveBots().length, 0);

    // Allowed group message with 64-bit IDs -> wakes bot and persists in one pass
    const nowSec = Math.floor(Date.now() / 1000);
    const accepted = await registry.ingestOneBotFrame(
      'isla_inproc',
      `{"post_type":"message","message_type":"group","time":${nowSec},"self_id":9007199254740993,"user_id":1234567890123456789,"group_id":1001,"message_id":9007199254740997,"message":"hello 64bit"}`,
    );
    assert.equal(accepted.kind, 'accepted');
    assert.equal(accepted.result.persisted, true);
    assert.equal(registry.listActiveBots().length, 1);

    // Recall frame -> tombstones message and notifies bot invalidation
    const invalidated = [];
    const unsub = registry.onBotInvalidated((botId, reason) => invalidated.push({ botId, reason }));
    try {
      const recalled = await registry.ingestOneBotFrame(
        'isla_inproc',
        `{"post_type":"notice","notice_type":"group_recall","time":${nowSec + 1},"self_id":9007199254740993,"user_id":1234567890123456789,"operator_id":1234567890123456789,"group_id":1001,"message_id":9007199254740997}`,
      );
      assert.equal(recalled.kind, 'accepted');
      assert.ok(invalidated.some((ev) => ev.botId === 'isla_inproc'));
    } finally {
      unsub();
    }
  } finally {
    await registry.shutdownAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
