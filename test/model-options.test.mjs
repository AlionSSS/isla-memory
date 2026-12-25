import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import { BotRegistry } from '../dist/engine/registry.js';
import { openTestEngine } from './support/robots.mjs';

const bot = { platform: 'onebot', accountId: '42' };
const grant = { requesterId: '100', role: 'bot_owner', messageType: 'group', chatId: '10',
  capabilities: ['read_memory', 'read_raw_episode', 'write_governance'] };
const config = {
  triggers: { pollIntervalMs: 5, recallGracePeriodMs: 0, groupMsgThreshold: 1,
    minGroupExtractCooldownMs: 0, extractOverlapMessages: 0, groupMaxBatchMessages: 1 },
};
const draft = (messageId, content) => JSON.stringify({
  episodes: [{
    topic: 'strict test',
    summary: content,
    outcome: 'resolved',
    salienceScore: 2,
    eventDateStart: '2026-12-08',
    eventDateEnd: '2026-12-08',
    participantIds: ['100'],
    sourceMessageIds: [messageId],
  }],
});

function scratch(t) {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, 'isla-model-options-'));
  t.after(() => {
    const resolved = realpathSync(root);
    assert.equal(dirname(resolved), parent);
    assert.match(relative(parent, resolved), /^isla-model-options-[a-z0-9]+$/i);
    rmSync(resolved, { recursive: true });
  });
  return root;
}

async function until(check) {
  for (let i = 0; i < 400; i++) {
    const result = await check();
    if (result) return result;
    await wait(10);
  }
  assert.fail('Timed out waiting for condition');
}

test('openai_compatible honours reasoningEffort, strict json_schema and the serviceTier fallback', async t => {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    if (body.service_tier !== undefined) {
      res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"unsupported service_tier"}');
      return;
    }
    const idMatch = /"id":"([^"]+)"/.exec(body.messages[1].content);
    res.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ choices: [{ message: { content: draft(idMatch[1], 'strict recall') } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const registry = new BotRegistry();
  // Registered before scratch() so the database is closed before the temp tree is removed.
  t.after(() => registry.shutdownAll());
  const root = scratch(t);
  await registry.init(root, { ...config, extractorLlm: {
    mode: 'openai_compatible', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'extractor',
    temperature: 0.2, reasoningEffort: 'high', serviceTier: 'flex', useStrictJsonSchema: true,
  } });
  const engine = await openTestEngine(registry, bot);
  const ctx = registry.createAccessContext(bot, grant);
  await engine.handleOneBotEvent({ platform: 'onebot', self_id: '42', post_type: 'message', message_type: 'group', group_id: '10',
    user_id: '100', message_id: 'http', message: 'episode http', time: Date.now() });
  await until(async () => (await engine.searchMemory(ctx, { keywords: ['strict'] })).items.length === 1);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].service_tier, 'flex');
  assert.equal(requests[1].service_tier, undefined);
  for (const body of requests) {
    assert.equal(body.reasoning_effort, 'high');
    assert.equal(body.temperature, undefined);
    assert.equal(body.response_format.type, 'json_schema');
    assert.equal(body.response_format.json_schema.strict, true);
    assert.deepEqual(body.response_format.json_schema.schema.required, ['episodes']);
  }
});

test('rejects out-of-range temperature and unknown tier or reasoning values', async t => {
  const root = scratch(t);
  const model = { mode: 'openai_compatible', baseUrl: 'http://127.0.0.1:9/v1', model: 'extractor' };
  await assert.rejects(new BotRegistry().init(root, { extractorLlm: { ...model, temperature: 3 } }), /temperature/);
  await assert.rejects(new BotRegistry().init(root, { extractorLlm: { ...model, reasoningEffort: 'max' } }), /reasoningEffort/);
  await assert.rejects(new BotRegistry().init(root, { extractorLlm: { ...model, serviceTier: 'turbo' } }), /serviceTier/);
  await assert.rejects(new BotRegistry().init(root, { extractorLlm: { ...model, useStrictJsonSchema: 'yes' } }), /useStrictJsonSchema/);
});
