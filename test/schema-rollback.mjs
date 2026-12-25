import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { BotRegistry } from '../dist/engine/registry.js';
import { SCHEMA_VERSION } from '../dist/storage/db.js';
import { modelServer, prompts } from './support/fake-model.mjs';
import { openTestEngine } from './support/robots.mjs';

const temp = realpathSync(tmpdir());
const bot = { platform: 'onebot', accountId: '42' };
const BOT_ID = 'onebot_42';
const dbPath = root => join(root, 'bots', BOT_ID, 'memory.db');
const time = Date.now();
const settings = {};
const grant = { requesterId: '100', role: 'bot_owner', chatId: '10', messageType: 'group',
  capabilities: ['read_memory', 'read_raw_episode', 'write_governance'] };
const event = (message_id, message, patch) => ({ post_type: 'message', message_type: 'group', platform: bot.platform, self_id: bot.accountId,
  group_id: '10', user_id: '100', time, message_id, message, ...patch });
const recall = message_id => ({ post_type: 'notice', notice_type: 'group_recall', platform: bot.platform, self_id: bot.accountId,
  group_id: '10', message_id });
const remembered = event('fact', 'synthetic aquascape fact');
const recalled = event('recalled', 'synthetic recalled text');
const forgotten = event('forgotten', 'synthetic forgotten text');
const paused = event('paused', 'synthetic opt-out text', { user_id: '101' });
const newEvent = event('post-backup', 'synthetic post-backup text');
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');

function scratch(parent, prefix) {
  const path = mkdtempSync(join(parent, prefix));
  return { path, cleanup() {
    const resolved = realpathSync(path);
    assert.equal(resolved, path);
    assert.equal(dirname(resolved), parent);
    assert.ok(basename(resolved).startsWith(prefix));
    rmSync(resolved, { recursive: true });
  } };
}

function verifyDb(path, version) {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    assert.deepEqual(db.pragma('integrity_check'), [{ integrity_check: 'ok' }]);
    assert.deepEqual(db.pragma('foreign_key_check'), []);
    assert.equal(db.pragma('user_version', { simple: true }), version);
  } finally { db.close(); }
}

function snapshot(command, dataDir, path) {
  const cli = fileURLToPath(new URL('../dist/snapshot-cli.js', import.meta.url));
  return JSON.parse(execFileSync(process.execPath, [cli, command, '--data-dir', dataDir, '--bot-id', BOT_ID,
    '--snapshot', path], { encoding: 'utf8', timeout: 10_000 }));
}

async function open(root, run, config = settings) {
  const registry = new BotRegistry();
  await registry.init(root, config);
  try { return await run(await openTestEngine(registry, bot), extra => registry.createAccessContext(bot, { ...grant, ...extra })); }
  finally { await registry.shutdownAll(); }
}

async function assertState(engine, context, rawIds) {
  const group = context();
  assert.deepEqual((await engine.fetchRecentEpisodes(group)).map(row => row.messageId).sort(), rawIds);
  assert.deepEqual(await engine.handleOneBotEvent(recalled), { persisted: false, duplicate: true });
  assert.deepEqual(await engine.handleOneBotEvent(forgotten), { persisted: false, duplicate: true });
  assert.deepEqual(await engine.handleOneBotEvent(paused), { persisted: false });
  const profile = await engine.getUserProfile(group, { userIds: ['100'] });
  assert.deepEqual(profile.profiles.flatMap(view => [...view.identity, ...view.personalFacts, ...view.preferences])
    .map(item => item.content), ['synthetic hobby']);
  const { items } = await engine.searchMemory(group, { keywords: ['aquascape'], memoryTypes: ['semantic'] });
  assert.deepEqual(items.map(hit => hit.content), [remembered.message]);
  const source = await engine.admin.inspectMemorySource(group, items[0].id, { includeRaw: true });
  assert.deepEqual(source?.rawMessages?.map(row => row.messageId), ['fact']);
}

const data = scratch(temp, 'isla-rollback-');
const models = await modelServer();
const extractor = models.extract((body) => {
  const { userPrompt } = prompts(body);
  if (!userPrompt.trimStart().startsWith('{')) {
    const rows = userPrompt.split('\n').filter(line => line.startsWith('{'))
      .map(line => JSON.parse(line)).filter(row => !row.ctx);
    return JSON.stringify({
      episodes: rows.map(row => ({
        topic: row.text.slice(0, 60),
        summary: row.text,
        outcome: 'resolved',
        salienceScore: 3,
        eventDateStart: '2026-12-08',
        eventDateEnd: '2026-12-08',
        participantIds: row.uid ? [row.uid] : [],
        sourceMessageIds: [row.id],
      })),
    });
  }
  const payload = JSON.parse(userPrompt);
  if (payload.semanticCandidates) {
    return JSON.stringify({
      semanticDecisions: payload.semanticCandidates.map(({ index }) => ({
        index, action: 'ADD', targetId: null, content: null,
      })),
      graphDecisions: [],
    });
  }
  return JSON.stringify({
    semantics: [{
      category: 'domain_fact',
      subCategory: null,
      subjectId: null,
      statement: payload.targetEpisode.summary,
      certainty: 'explicit',
      temporalType: 'permanent',
      validUntil: null,
    }],
    graphEdges: [],
  });
});
try {
  const deployment = join(data.path, 'deployment');
  const artifact = join(data.path, 'backup');
  const backup = join(artifact, 'memory.db');
  const restored = join(data.path, 'restored');
  await open(deployment, async (engine, context) => {
    assert.deepEqual(await engine.handleOneBotEvent(remembered), { persisted: true });
    const until = Date.now() + 15_000;
    for (;;) {
      const health = await engine.admin.getExtractionHealth(context());
      if (health.pendingRows === 0 && health.pendingEpisodes === 0 && health.tentativeSemantics === 0) break;
      assert.ok(Date.now() < until, 'Timed out extracting the fixture');
      await wait(10);
    }
  }, { ...settings, triggers: { pollIntervalMs: 10, groupMsgThreshold: 1, recallGracePeriodMs: 0 },
    extractorLlm: extractor });

  await open(deployment, async (engine, context) => {
    for (const row of [recalled, forgotten]) assert.deepEqual(await engine.handleOneBotEvent(row), { persisted: true });
    assert.deepEqual(await engine.handleOneBotEvent(recall('recalled')), { persisted: true });
    assert.equal((await engine.admin.forgetMemoriesByKeyword(context(), { keyword: 'forgotten' })).redactedEpisodesCount, 1);
    await engine.admin.setUserOptOut(context({ requesterId: '101', role: 'user' }), true);
    const owner = context({ chatId: '100', messageType: 'private' });
    await engine.admin.addManualProfile(owner, { subCategory: 'preference', content: 'synthetic hobby', groupId: '10' });
    await assertState(engine, context, ['fact']);
  });

  const manifest = snapshot('export', deployment, artifact);
  assert.equal(manifest.schemaVersion, SCHEMA_VERSION);
  verifyDb(backup, SCHEMA_VERSION);
  for (const suffix of ['-wal', '-shm', '-journal']) assert.ok(!existsSync(backup + suffix));
  const backupHash = hash(backup);
  assert.equal(manifest.sha256, backupHash);
  await open(deployment, async engine => {
    assert.deepEqual(await engine.handleOneBotEvent(newEvent), { persisted: true });
    assert.deepEqual(await engine.handleOneBotEvent(recall('fact')), { persisted: true });
  });

  assert.deepEqual(snapshot('import', restored, artifact), manifest);
  assert.equal(hash(dbPath(restored)), backupHash);
  await open(restored, async (engine, context) => {
    await assertState(engine, context, ['fact']);
    assert.deepEqual(await engine.handleOneBotEvent(recall('fact')), { persisted: true });
    // ADR-0019: recall redacts the raw message only; the learned memory stays recallable.
    const { items } = await engine.searchMemory(context(), { keywords: ['aquascape'], memoryTypes: ['semantic'] });
    assert.deepEqual(items.map(hit => hit.content), [remembered.message]);
    assert.deepEqual(await engine.fetchRecentEpisodes(context()), []);
    assert.deepEqual((await engine.admin.inspectMemorySource(context(), items[0].id, { includeRaw: true }))?.rawMessages, []);
  });
  verifyDb(dbPath(restored), SCHEMA_VERSION);
  assert.equal(hash(backup), backupHash);
  console.log('PASS: current schema cold backup, isolated restore, and recall reconciliation');
} finally { await models.close(); data.cleanup(); }
