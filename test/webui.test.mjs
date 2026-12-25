import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotRegistry } from '../dist/engine/registry.js';
import { startWebUiServer } from '../dist/webui/server.js';
import { openTestEngine } from './support/robots.mjs';

function tempDir(prefix = 'isla-webui-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function api(baseUrl, path, init = {}) {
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

test('WebUI auth: auto-generated token, rate limiting, cookie session, cross-origin rejection, and rotation', async () => {
  const dir = tempDir();
  const server = await startWebUiServer({ dataDir: dir, port: 0 });
  try {
    assert.equal(server.tokenSource, 'file');
    assert.ok(server.generatedToken && server.generatedToken.length >= 16);
    assert.ok(existsSync(join(dir, '.webui-auth.json')));

    const base = server.url.replace(/\/$/, '');

    // Static SPA served with basePath injection
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /window\.__ISLA_BASE_PATH__=""/);

    // Unauthenticated API blocked
    const unauth = await api(base, '/admin/api/bots');
    assert.equal(unauth.status, 401);

    // Rate limit after 5 failed attempts
    for (let i = 0; i < 5; i += 1) {
      const bad = await api(base, '/admin/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'wrong-token' }),
      });
      assert.equal(bad.status, 401);
    }
    const limited = await api(base, '/admin/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: server.generatedToken }),
    });
    assert.equal(limited.status, 429);

    // Login using another simulated client IP via trustProxy or reset via direct Bearer
    const bearerRes = await api(base, '/admin/api/bots', {
      headers: { Authorization: `Bearer ${server.generatedToken}` },
    });
    assert.equal(bearerRes.status, 200);
    assert.deepEqual(bearerRes.json.bots, []);
    assert.deepEqual(bearerRes.json.onboarding, {
      hasRobot: false,
      hasOneBotConfigured: false,
      hasExtractorLlm: false,
      hasHostToken: false,
    });

    const cfgRes = await api(base, '/admin/api/config', {
      headers: { Authorization: `Bearer ${server.generatedToken}` },
    });
    assert.equal(cfgRes.status, 200);
    assert.equal(typeof cfgRes.json.onnxPackageAvailable, 'boolean');
    assert.ok(Array.isArray(cfgRes.json.onnxModels) && cfgRes.json.onnxModels.length > 0);
    assert.equal(cfgRes.json.onnxModels[0].modelDir, join(dir, 'models', cfgRes.json.onnxModels[0].id));

    // Cross-origin mutation rejected
    const crossOrigin = await api(base, '/admin/api/auth/logout', {
      method: 'POST',
      headers: {
        Origin: 'http://evil.example',
        Authorization: `Bearer ${server.generatedToken}`,
      },
    });
    assert.equal(crossOrigin.status, 403);

    // Token rotation invalidates old token
    const rotated = await api(base, '/admin/api/auth/rotate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${server.generatedToken}`,
      },
      body: JSON.stringify({ token: 'rotated-secret-token-1234' }),
    });
    assert.equal(rotated.status, 200);
    assert.equal(rotated.json.token, 'rotated-secret-token-1234');

    const oldRejected = await api(base, '/admin/api/bots', {
      headers: { Authorization: `Bearer ${server.generatedToken}` },
    });
    assert.equal(oldRejected.status, 401);

    const newAccepted = await api(base, '/admin/api/bots', {
      headers: { Authorization: 'Bearer rotated-secret-token-1234' },
    });
    assert.equal(newAccepted.status, 200);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WebUI host-shared BotRegistry, episodes edit, diagnostic recall without recall_count mutation, forget preview, and config persistence', async () => {
  const dir = tempDir('isla-webui-full-');
  const registry = new BotRegistry();
  await registry.init(dir, {
    botName: 'Isla',
    collection: { allowExternalCloudModels: true },
    extractorLlm: {
      mode: 'openai_compatible',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-super-secret-9876',
      model: 'gpt-4o-mini',
    },
  });

  const bot = { platform: 'onebot', accountId: '10086' };
  const engine = await openTestEngine(registry, bot);
  const now = Date.now();
  await engine.handleOneBotEvent({
    platform: 'onebot',
    post_type: 'message',
    message_type: 'group',
    group_id: 'g1',
    user_id: 'u2',
    self_id: '10086',
    message_id: 'm0',
    time: Math.floor((now - 20_000) / 1000),
    sender: { user_id: 'u2', nickname: 'Bob', card: 'Bob' },
    message: [{ type: 'text', data: { text: '周末大家打算去哪里活动？' } }],
  });
  await engine.handleOneBotEvent({
    platform: 'onebot',
    post_type: 'message',
    message_type: 'group',
    group_id: 'g1',
    user_id: 'u1',
    self_id: '10086',
    message_id: 'm1',
    time: Math.floor((now - 10_000) / 1000),
    sender: { user_id: 'u1', nickname: 'Alice', card: 'Alice' },
    message: [{ type: 'text', data: { text: '我每周五晚上都会去打羽毛球' } }],
  });

  const internals = await registry.getEngineInternals({ platform: 'onebot', accountId: '10086' });
  const { db } = internals;
  db.transaction(() => {
    db.prepare(`
      INSERT INTO episodes(
        id, scope_type, chat_id, event_date_start, event_date_end, start_ts, end_ts,
        topic, summary, summary_segmented, outcome, salience_score, semantic_processed, created_at
      ) VALUES (
        'ep_test_1', 'group', 'g1', '2026-12-14', '2026-12-14', ?, ?,
        '运动习惯', 'Alice 提到喜欢运动', '运动 习惯 Alice 提到 喜欢 运动', 'resolved', 4, 1, ?
      )
    `).run(now - 10_000, now - 5_000, now);
    db.prepare(`INSERT INTO episode_sources(episode_id, scope, chat_id, message_id) VALUES ('ep_test_1', 'group', 'g1', 'm1')`).run();
    db.prepare(`INSERT INTO episode_participants(episode_id, user_id) VALUES ('ep_test_1', 'u1')`).run();

    db.prepare(`
      INSERT INTO semantic_memories(
        id, scope_type, chat_id, subject_id, category, sub_category, content, content_segmented,
        status, origin, temporal_type, evidence_count, last_evidence_day,
        created_at, last_supported_at, updated_at
      ) VALUES (
        'sm_conf_1', 'group_member', 'g1', 'u1', 'user_profile', 'preference',
        'Alice 每周五打羽毛球', 'Alice 每周五 打 羽毛球',
        'confirmed', 'auto', 'permanent', 2, '2026-12-14', ?, ?, ?
      )
    `).run(now, now, now);
    db.prepare(`INSERT INTO semantic_sources(semantic_id, episode_id, evidence_day) VALUES ('sm_conf_1', 'ep_test_1', '2026-12-14')`).run();

    db.prepare(`
      INSERT INTO semantic_memories(
        id, scope_type, chat_id, subject_id, category, sub_category, content, content_segmented,
        status, origin, temporal_type, evidence_count, last_evidence_day, tentative_expires_at,
        created_at, last_supported_at, updated_at
      ) VALUES (
        'sm_tent_1', 'group_member', 'g1', 'u1', 'user_profile', 'preference',
        'Alice 可能也喜欢羽毛球双打', 'Alice 可能 喜欢 羽毛球 双打',
        'tentative', 'auto', 'permanent', 1, '2026-12-14', ?, ?, ?, ?
      )
    `).run(now + 86_400_000 * 30, now, now, now);
  })();

  const server = await startWebUiServer({
    registry,
    port: 0,
    basePath: '/core-ui',
    adminToken: 'shared-admin-token-01',
  });

  // Also verify a separate process/registry sees the disk bot and returns 503 database_busy on wake
  const separateServer = await startWebUiServer({
    dataDir: dir,
    port: 0,
    adminToken: 'separate-token-01',
  });

  try {
    const base = server.url.replace(/\/$/, '');
    const authHeaders = {
      Authorization: 'Bearer shared-admin-token-01',
      'Content-Type': 'application/json',
    };

    // Login cookie flow
    const login = await api(base, '/admin/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'shared-admin-token-01' }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie');
    assert.ok(cookie?.includes('HttpOnly'));
    assert.ok(cookie?.includes('Path=/core-ui'));

    // Disk discovery lists bot on separateServer too, and waking locked bot returns 503
    const sepBase = separateServer.url.replace(/\/$/, '');
    const sepBots = await api(sepBase, '/admin/api/bots', {
      headers: { Authorization: 'Bearer separate-token-01' },
    });
    assert.equal(sepBots.status, 200);
    assert.equal(sepBots.json.bots.length, 1);
    assert.deepEqual(sepBots.json.bots.map(({ botId, platform, accountId, registered }) => [botId, platform, accountId, registered]),
      [['onebot_10086', 'onebot', '10086', true]]);
    assert.deepEqual(sepBots.json.robots.map(({ botId, platform, accountId }) => [botId, platform, accountId]),
      [['onebot_10086', 'onebot', '10086']]);
    const busyWake = await api(sepBase, '/admin/api/bots/onebot_10086/wake', {
      method: 'POST',
      headers: { Authorization: 'Bearer separate-token-01', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(busyWake.status, 503);
    assert.equal(busyWake.json.error, 'database_busy');

    // Overview + evidence inspection
    const ov = await api(base, '/admin/api/bots/onebot_10086/overview', { headers: authHeaders });
    assert.equal(ov.status, 200, JSON.stringify(ov.json));
    assert.equal(ov.json.counts.episodes.total, 1);
    assert.equal(ov.json.counts.semantics.confirmed, 1);
    assert.equal(ov.json.counts.semantics.tentative, 1);
    assert.ok(
      ov.json.vectors.usearch.loadMs === null || typeof ov.json.vectors.usearch.loadMs === 'number',
      'vectors.usearch.loadMs must be null or number',
    );
    assert.ok(
      ov.json.vectors.usearch.firstScanMs === null || typeof ov.json.vectors.usearch.firstScanMs === 'number',
      'vectors.usearch.firstScanMs must be null or number',
    );

    const ev = await api(base, '/admin/api/bots/onebot_10086/evidence/sm_conf_1', { headers: authHeaders });
    assert.equal(ev.status, 200);
    assert.equal(ev.json.kind, 'semantic');
    assert.equal(ev.json.supportingEpisodes.length, 1);
    assert.equal(ev.json.rawMessages.length, 1);

    const epEv = await api(base, '/admin/api/bots/onebot_10086/evidence/ep_test_1', { headers: authHeaders });
    assert.equal(epEv.status, 200);
    assert.equal(epEv.json.kind, 'episode');
    assert.equal(epEv.json.rawMessages.length, 1);
    assert.equal(epEv.json.rawMessages[0].messageId, 'm1');
    assert.equal(epEv.json.contextMessages.length, 1);
    assert.equal(epEv.json.contextMessages[0].messageId, 'm0');

    // Edit episode (topic + summary + reextractSemantic)
    const epPatch = await api(base, '/admin/api/bots/onebot_10086/episodes/ep_test_1', {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({
        topic: '周五羽毛球习惯',
        summary: 'Alice 每周五晚上都会去打羽毛球',
        salienceScore: 5,
        reextractSemantic: true,
      }),
    });
    assert.equal(epPatch.status, 200);
    assert.ok(epPatch.json.episode.editedAt > 0);
    assert.equal(epPatch.json.episode.semanticProcessed, false);
    assert.equal(epPatch.json.episode.salienceScore, 5);

    // Zero-side-effect diagnostic recall + tentative filter explanation
    const diag = await api(base, '/admin/api/bots/onebot_10086/recall/diagnostic', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        messageType: 'group',
        chatId: 'g1',
        requesterId: 'u1',
        query: '羽毛球',
        retrievalMode: 'fts',
        inspectFiltered: true,
      }),
    });
    assert.equal(diag.status, 200);
    assert.ok(diag.json.items.some((i) => i.id === 'sm_conf_1'));
    assert.ok(diag.json.items.some((i) => i.id === 'ep_test_1'));
    assert.ok(diag.json.diagnostics.filteredCandidates.some((c) => c.id === 'sm_tent_1' && c.reason === 'tentative_observation'));
    // recall_count must remain 0
    const recallCountAfter = db.prepare("SELECT recall_count FROM semantic_memories WHERE id = 'sm_conf_1'").pluck().get();
    assert.equal(recallCountAfter, 0);

    // Confirm tentative semantic
    const resolved = await api(base, '/admin/api/bots/onebot_10086/semantics/sm_tent_1/resolve', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ decision: 'confirm' }),
    });
    assert.equal(resolved.status, 200);
    assert.equal(resolved.json.semantic.status, 'confirmed');

    // Forget preview must NOT mutate database, then execute forget
    const preview = await api(base, '/admin/api/bots/onebot_10086/forget/preview', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ scope: 'group', chatId: 'g1', keyword: '羽毛球' }),
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.json.deletedEpisodesCount, 1);
    assert.equal(preview.json.deletedSemanticCount, 2);
    assert.equal(db.prepare("SELECT count(*) FROM episodes WHERE deleted = 0").pluck().get(), 1);

    const forgot = await api(base, '/admin/api/bots/onebot_10086/forget', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ scope: 'group', chatId: 'g1', keyword: '羽毛球' }),
    });
    assert.equal(forgot.status, 200);
    assert.equal(db.prepare("SELECT count(*) FROM episodes WHERE deleted = 0").pluck().get(), 0);

    // Config read masking & persistence
    const cfgRes = await api(base, '/admin/api/config?botId=onebot_10086', { headers: authHeaders });
    assert.equal(cfgRes.status, 200);
    assert.equal('hostConfig' in cfgRes.json, false);
    assert.equal('hostBotOverride' in cfgRes.json, false);
    assert.equal(cfgRes.json.effectiveConfig.extractorLlm.apiKeyMask.hint, '****9876');
    assert.equal(cfgRes.json.effectiveConfig.extractorLlm.apiKey, '');
    assert.ok(Array.isArray(cfgRes.json.onnxModels));
    const onnxModel = cfgRes.json.onnxModels.find((model) => model.id === 'bge-small-zh-v1.5');
    assert.ok(onnxModel);
    assert.equal(onnxModel.dimensions, 512);
    assert.equal(onnxModel.pooling, 'cls');
    assert.equal(typeof onnxModel.modelDir, 'string');
    assert.equal(typeof onnxModel.downloaded, 'boolean');

    const saveGlobal = await api(base, '/admin/api/config/global', {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        botName: 'IslaCore',
        triggers: { dailyMaxLlmCalls: 50 },
      }),
    });
    assert.equal(saveGlobal.status, 200);
    const savedFile = JSON.parse(readFileSync(join(dir, 'isla-memory.config.json'), 'utf8'));
    assert.equal(savedFile.botName, 'IslaCore');
    assert.equal(savedFile.triggers.dailyMaxLlmCalls, 50);

    const saveBot = await api(base, '/admin/api/config/bots/onebot_10086', {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ triggers: { dailyMaxLlmCalls: 12 } }),
    });
    assert.equal(saveBot.status, 200);
    assert.equal(internals.getConfig().triggers?.dailyMaxLlmCalls, 12);
    assert.ok(existsSync(join(dir, 'isla-memory.bots.json')));
    assert.equal(saveBot.json.inheritedConfig.triggers.dailyMaxLlmCalls, 50);
    const botCfgRes = await api(base, '/admin/api/config?botId=onebot_10086', { headers: authHeaders });
    assert.equal(botCfgRes.status, 200);
    assert.equal(botCfgRes.json.effectiveConfig.triggers.dailyMaxLlmCalls, 12);
    assert.equal(botCfgRes.json.inheritedConfig.triggers.dailyMaxLlmCalls, 50);
    assert.equal(botCfgRes.json.inheritedConfig.extractorLlm.mode, 'openai_compatible');
    assert.equal(botCfgRes.json.botFileOverride.extractorLlm, undefined);

    const unknownModelDownload = await api(base, '/admin/api/models/embedding/not-a-model/download', {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(unknownModelDownload.status, 400);
    const missingDownloadTask = await api(base, '/admin/api/models/embedding/bge-small-zh-v1.5/download', {
      headers: authHeaders,
    });
    assert.equal(missingDownloadTask.status, 404);

    // Exercise chats, subjects, raw, manual semantic, profiles, policies, graphs, and pipeline endpoints
    const manualSem = await api(base, '/admin/api/bots/onebot_10086/semantics', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        scopeType: 'group_member',
        chatId: 'g1',
        subjectId: 'u1',
        category: 'user_profile',
        subCategory: 'identity',
        content: 'Alice 是后端工程师',
      }),
    });
    assert.equal(manualSem.status, 201, JSON.stringify(manualSem.json));
    const semId = manualSem.json.semantic.id;

    const semEdit = await api(base, `/admin/api/bots/onebot_10086/semantics/${semId}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ content: 'Alice 是资深后端工程师' }),
    });
    assert.equal(semEdit.status, 200);
    assert.ok(semEdit.json.semantic.editedAt > 0);

    // Ensure scope filter disambiguates group vs private with identical chatId
    const dmSameIdSem = await api(base, '/admin/api/bots/onebot_10086/semantics', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        scopeType: 'dm',
        chatId: 'g1',
        subjectId: 'g1',
        category: 'user_profile',
        subCategory: 'personal_fact',
        content: '私聊用户 g1 喜欢猫',
      }),
    });
    assert.equal(dmSameIdSem.status, 201, JSON.stringify(dmSameIdSem.json));

    const groupOnlySems = await api(base, '/admin/api/bots/onebot_10086/semantics?scope=group&chatId=g1', { headers: authHeaders });
    assert.equal(groupOnlySems.status, 200);
    assert.ok(groupOnlySems.json.items.some((s) => s.id === semId));
    assert.ok(!groupOnlySems.json.items.some((s) => s.id === dmSameIdSem.json.semantic.id));

    const privateOnlySems = await api(base, '/admin/api/bots/onebot_10086/semantics?scope=private&chatId=g1', { headers: authHeaders });
    assert.equal(privateOnlySems.status, 200);
    assert.equal(privateOnlySems.json.items.length, 1);
    assert.equal(privateOnlySems.json.items[0].id, dmSameIdSem.json.semantic.id);

    const chatsRes = await api(base, '/admin/api/bots/onebot_10086/chats', { headers: authHeaders });
    assert.equal(chatsRes.status, 200, JSON.stringify(chatsRes.json));
    assert.ok(chatsRes.json.items.some((c) => c.chatId === 'g1'));

    const subjectsRes = await api(base, '/admin/api/bots/onebot_10086/subjects', { headers: authHeaders });
    assert.equal(subjectsRes.status, 200, JSON.stringify(subjectsRes.json));
    assert.ok(subjectsRes.json.items.some((s) => s.userId === 'u1'));

    const rawRes = await api(base, '/admin/api/bots/onebot_10086/raw?chatId=g1', { headers: authHeaders });
    assert.equal(rawRes.status, 200, JSON.stringify(rawRes.json));

    const userProf = await api(base, '/admin/api/bots/onebot_10086/profiles/users/u1', { headers: authHeaders });
    assert.equal(userProf.status, 200, JSON.stringify(userProf.json));
    assert.equal(userProf.json.items.length, 1);

    const groupProf = await api(base, '/admin/api/bots/onebot_10086/profiles/groups/g1', { headers: authHeaders });
    assert.equal(groupProf.status, 200, JSON.stringify(groupProf.json));

    const grantAdd = await api(base, '/admin/api/bots/onebot_10086/policies/scope-grants', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        userId: 'u1',
        sourceScopeType: 'group_member',
        sourceGroupId: 'g1',
        subCategory: 'identity',
        targetGroupId: 'g2',
      }),
    });
    assert.equal(grantAdd.status, 201, JSON.stringify(grantAdd.json));
    const grantDel = await api(
      base,
      `/admin/api/bots/onebot_10086/policies/scope-grants/${grantAdd.json.grant.id}`,
      { method: 'DELETE', headers: authHeaders },
    );
    assert.equal(grantDel.status, 200);

    const semGraph = await api(base, '/admin/api/bots/onebot_10086/graphs/semantic', { headers: authHeaders });
    assert.equal(semGraph.status, 200, JSON.stringify(semGraph.json));

    const intGraph = await api(base, '/admin/api/bots/onebot_10086/graphs/interactions/g1', { headers: authHeaders });
    assert.equal(intGraph.status, 200, JSON.stringify(intGraph.json));

    const pipeline = await api(base, '/admin/api/bots/onebot_10086/pipeline', { headers: authHeaders });
    assert.equal(pipeline.status, 200, JSON.stringify(pipeline.json));

    const annTrigger = await api(base, '/admin/api/bots/onebot_10086/pipeline/trigger', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ target: 'ann' }),
    });
    assert.equal(annTrigger.status, 200, JSON.stringify(annTrigger.json));
    assert.equal(annTrigger.json.ran, false);
    assert.equal(typeof annTrigger.json.reason, 'string');
    assert.ok(annTrigger.json.reason.length > 0);
  } finally {
    await separateServer.close();
    await server.close();
    await registry.shutdownAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
