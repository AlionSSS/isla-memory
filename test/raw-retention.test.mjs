import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { initialSchema } from '../dist/storage/schema.js';
import { BotRegistry } from '../dist/engine/registry.js';
import { SCHEMA_VERSION } from '../dist/storage/db.js';
import { modelServer, prompts } from './support/fake-model.mjs';
import { openTestEngine } from './support/robots.mjs';

const day = 86_400_000;
const BOT_ID = 'onebot_42';
const bot = { platform: 'onebot', accountId: '42' };
const config = {};
const grant = { requesterId: '100', role: 'bot_owner', messageType: 'group', chatId: '10',
  capabilities: ['read_memory', 'read_raw_episode', 'write_governance'] };
const event = (messageId, time, extra = {}) => ({ message_id: messageId, platform: 'onebot', self_id: '42',
  post_type: 'message', message_type: 'group', group_id: '10', user_id: '100', message: 'synthetic episode', time, ...extra });
const recall = messageId => ({ platform: 'onebot', self_id: '42', post_type: 'notice', notice_type: 'group_recall', group_id: '10', message_id: messageId });
const dbPath = root => join(root, 'bots', BOT_ID, 'memory.db');

function scratch(t) {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, 'isla-retention-'));
  t.after(() => {
    const resolved = realpathSync(root);
    assert.equal(dirname(resolved), parent);
    assert.match(relative(parent, resolved), /^isla-retention-[a-z0-9]+$/i);
    rmSync(resolved, { recursive: true });
  });
  return root;
}

async function open(root, settings, run) {
  const registry = new BotRegistry();
  await registry.init(root, settings);
  try { return await run(await openTestEngine(registry, bot), registry.createAccessContext(bot, grant), registry); }
  finally { await registry.shutdownAll(); }
}

function withDb(root, run, readonly = true) {
  const db = new Database(dbPath(root), { readonly, fileMustExist: true });
  try { return run(db); } finally { db.close(); }
}

async function until(check) {
  for (let i = 0; i < 300; i++) {
    const result = await check();
    if (result) return result;
    await wait(10);
  }
  assert.fail('Timed out waiting for extraction');
}

function draft(id, content) {
  return JSON.stringify({
    episodes: [{
      topic: 'retention test',
      summary: content,
      outcome: 'resolved',
      salienceScore: 2,
      eventDateStart: '2026-12-08',
      eventDateEnd: '2026-12-08',
      participantIds: ['100'],
      sourceMessageIds: [id],
    }],
  });
}

test('90-day boundary skips pending rows atomically and rejects expired ingress after restart', async t => {
  const root = scratch(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const consumed = event('consumed', now - 90 * day + 1);
  const firstSurvivor = event('first-survivor', now - day);
  const unprocessed = event('unprocessed', now - 90 * day + 1);
  const recalled = event('recalled', now - 90 * day + 1);
  await open(root, config, async (engine) => {
    for (const item of [consumed, firstSurvivor, unprocessed, recalled]) {
      assert.deepEqual(await engine.handleOneBotEvent(item), { persisted: true });
    }
    await engine.handleOneBotEvent(recall('recalled'));
  });
  withDb(root, db => db.exec('UPDATE extraction_cursors SET last_extracted_rowid = 1'), false);
  now += 1;
  const expiredAt = now;
  await open(root, config, async (engine, ctx) => {
    assert.deepEqual(await engine.admin.getExtractionHealth(ctx), {
      pendingRows: 1, skippedCount: 1, lastExtractAt: 0, pendingEpisodes: 0, tentativeSemantics: 0,
    });
    assert.deepEqual((await engine.fetchRecentEpisodes(ctx)).map(row => row.messageId), ['first-survivor']);
    assert.deepEqual(await engine.handleOneBotEvent(unprocessed), { persisted: false });
    assert.deepEqual(await engine.recordBotReply({ messageType: 'group', chatId: '10', messageId: 'late-out',
      content: 'old response', timestamp: expiredAt - 90 * day }), { persisted: false });
    assert.deepEqual(await engine.handleOneBotEvent(recalled), { persisted: false, duplicate: true });
  });
  now -= day; // Backward wall-clock adjustment must not resurrect a row expired by the database.
  await open(root, config, async (engine, ctx) => {
    assert.deepEqual(await engine.handleOneBotEvent(unprocessed), { persisted: false });
    assert.equal((await engine.admin.getExtractionHealth(ctx)).skippedCount, 1);
  });
  withDb(root, db => assert.deepEqual(db.prepare('SELECT rowid, message_id FROM raw_episodes').all(),
    [{ rowid: 2, message_id: 'first-survivor' }]));
});

test('startup caps all chats per bot and capacity eviction dedup survives restart', async t => {
  const root = scratch(t);
  const now = Date.now();
  mkdirSync(dirname(dbPath(root)), { recursive: true });
  const seed = new Database(dbPath(root));
  try {
    seed.exec(`${initialSchema} PRAGMA user_version = ${SCHEMA_VERSION};`);
    seed.exec(`UPDATE system_meta SET value = '9' WHERE key = 'active_vector_generation';
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 50001)
      INSERT INTO raw_episodes(scope,chat_id,message_id,user_id,display_name,content,timestamp)
      SELECT 'group', CASE WHEN n % 2 = 1 THEN '10' ELSE '11' END, 'seed-' || n,
        '100', 'tester', 'episode', ${now - 10} FROM seq;`);
  } finally { seed.close(); }
  const inserted = event('newest', now);
  await open(root, config, async (engine, ctx, registry) => {
    assert.equal((await engine.admin.getExtractionHealth(ctx)).skippedCount, 1);
    assert.deepEqual(await engine.handleOneBotEvent(event('seed-1', now - 10)), { persisted: false, duplicate: true });
    assert.deepEqual(await engine.handleOneBotEvent(inserted), { persisted: true });
    assert.deepEqual(await engine.handleOneBotEvent(event('out-of-order', now - 20)), { persisted: false });
    assert.equal((await engine.admin.getExtractionHealth(ctx)).skippedCount, 2);
    const otherChat = registry.createAccessContext(bot, { ...grant, chatId: '11' });
    assert.equal((await engine.admin.getExtractionHealth(otherChat)).skippedCount, 1);
    const otherBot = await openTestEngine(registry, { platform: 'onebot', accountId: '43' });
    assert.deepEqual(await otherBot.handleOneBotEvent(event('seed-1', now, { self_id: '43' })), { persisted: true });
  });
  await open(root, config, async (engine) => {
    for (const id of ['seed-1', 'seed-2', 'out-of-order', 'newest']) {
      const group_id = id === 'seed-2' ? '11' : '10';
      assert.deepEqual(await engine.handleOneBotEvent(event(id, now, { group_id })), { persisted: false, duplicate: true }, id);
    }
  });
  withDb(root, db => {
    assert.equal(db.pragma('user_version', { simple: true }), SCHEMA_VERSION);
    assert.equal(db.prepare("SELECT value FROM system_meta WHERE key = 'active_vector_generation'").pluck().get(), '9');
    assert.equal(db.prepare('SELECT count(*) FROM raw_episodes').pluck().get(), 50_000);
    assert.equal(db.prepare('SELECT row_count FROM raw_retention_state').pluck().get(), 50_000);
    assert.deepEqual(db.prepare('SELECT message_id FROM raw_retention_receipts ORDER BY message_id').pluck().all(),
      ['out-of-order', 'seed-1', 'seed-2']);
  });
});

test('expiry drops original citations but preserves recall dependencies and rejects in-flight output', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { promise: pending, resolve: finish } = Promise.withResolvers();
  let invoked = false;
  const models = await modelServer(t);
  const extractor = models.extract(async (body) => {
    const idMatch = /"id":"([^"]+)"/.exec(prompts(body).userPrompt);
    const messageId = idMatch?.[1] ?? '';
    if (messageId === 'pending') { invoked = true; return pending; }
    return draft(messageId, messageId === 'source' ? 'remembered meadow' : 'remaining orchard');
  });
  const settings = { ...config,
    triggers: { pollIntervalMs: 5, recallGracePeriodMs: 0, groupMsgThreshold: 1, minGroupExtractCooldownMs: 0,
      groupMaxBatchMessages: 1, extractOverlapMessages: 0 },
    extractorLlm: extractor,
  };
  const root = scratch(t);
  await open(root, settings, async (engine, ctx) => {
    const search = async queryText => (await engine.searchMemory(ctx, { keywords: [queryText] })).items;
    await engine.handleOneBotEvent(event('source', now - 90 * day + 1));
    const derived = await until(async () => (await search('meadow'))[0]);
    const inspected = await engine.admin.inspectMemorySource(ctx, derived.id, { includeRaw: true });
    assert.deepEqual(inspected?.kind === 'episode' ? inspected.rawMessages.map(row => row.messageId) : [], ['source']);
    await engine.handleOneBotEvent(event('pending', now - 90 * day + 1));
    await until(() => invoked);
    await engine.handleOneBotEvent(event('survivor', now));
    now += 1;
    finish(draft('pending', 'stale tulip'));
    // Waiting for the next batch also proves the expired in-flight completion has finished.
    await until(async () => (await search('orchard')).length === 1);
    assert.deepEqual(await search('tulip'), []);
    const afterExpiry = await engine.admin.inspectMemorySource(ctx, derived.id, { includeRaw: true });
    assert.deepEqual(afterExpiry?.kind === 'episode' ? afterExpiry.rawMessages : null, []);
    assert.equal((await engine.admin.getExtractionHealth(ctx)).skippedCount, 1);
    assert.equal((await search('meadow')).length, 1);
    await engine.updateConfig(ctx, { ingestion: { enabled: false } });
    assert.deepEqual(await engine.handleOneBotEvent(recall('source')), { persisted: true });
    // The recalled message is redacted, but the memory learned from it outlives the citation.
    assert.deepEqual((await search('meadow')).map(hit => hit.content), ['remembered meadow']);
  });
});

test('a late recall does not retract a tracked reply, even after source expiry and restart', async t => {
  const root = scratch(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const source = event('old-trigger', now - 90 * day + 1);
  const reply = { messageType: 'group', chatId: '10', messageId: 'tracked-reply', content: 'synthetic paraphrase', timestamp: now };
  await open(root, config, async (engine, ctx) => {
    assert.deepEqual(await engine.handleOneBotEvent(source), { persisted: true });
    assert.deepEqual(await engine.beginTrackedReply(ctx, source.message_id).confirm(reply), { persisted: true });
  });
  now += 1;
  await open(root, config, async (engine, ctx) => {
    assert.deepEqual((await engine.fetchRecentEpisodes(ctx)).map(row => row.messageId), ['tracked-reply']);
    // Only the persisted reply dependency now identifies the aged-out source. Recall redacts the
    // source, but the reply that was already sent stays: the bot did say it.
    await engine.updateConfig(ctx, { ingestion: { enabled: false } });
    assert.deepEqual(await engine.handleOneBotEvent(recall(source.message_id)), { persisted: true });
    assert.deepEqual((await engine.fetchRecentEpisodes(ctx)).map(row => row.messageId), ['tracked-reply']);
  });
  await open(root, config, async (engine, ctx) => {
    assert.deepEqual(await engine.recordBotReply(reply), { persisted: false, duplicate: true });
    assert.deepEqual((await engine.fetchRecentEpisodes(ctx)).map(row => row.messageId), ['tracked-reply']);
  });
});
