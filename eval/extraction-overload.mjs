import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { BotRegistry } from '../dist/engine/registry.js';
import { SCHEMA_VERSION } from '../dist/storage/db.js';
import { modelServer, prompts } from '../test/support/fake-model.mjs';
import { openTestEngine } from '../test/support/robots.mjs';

const bot = { selfId: '42' };
const groups = ['10', '11'];
const total = 52_000;
const capacity = 50_000;
const batchSize = 40;
const groupOf = n => n % 400 === 0 ? groups[1] : groups[0];
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const parent = await realpath(tmpdir());
const root = await mkdtemp(join(parent, 'isla-overload-'));
const dbPath = join(root, 'bots', 'default', bot.selfId, 'memory.db');
const startTime = Date.now() - 120_000;
const budget = AbortSignal.timeout(120_000);

let registry, engine, contexts;
let phase = 'warmup';
const stalled = Promise.withResolvers();
const rejectedBatchMayReturn = Promise.withResolvers();
const afterStale = Promise.withResolvers();
const afterStaleMayReturn = Promise.withResolvers();
const recovered = Object.fromEntries(groups.map(group => [group, []]));
const recoveredBatches = [];
let firstStall = true;

const models = await modelServer();
const settings = {
  collection: { allowExternalCloudModels: false },
  triggers: { pollIntervalMs: 5, recallGracePeriodMs: 0, minGroupExtractCooldownMs: 0, groupIdleTimeoutMs: 0 },
  extractorLlm: models.extract(async (body) => {
    const ids = JSON.parse(prompts(body).userPrompt).episodes.filter(row => !row.readOnly).map(row => Number(row.messageId));
    if (phase === 'overload') {
      if (firstStall) {
        firstStall = false;
        stalled.resolve(ids);
        await rejectedBatchMayReturn.promise;
      } else {
        afterStale.resolve(ids);
        await afterStaleMayReturn.promise;
      }
    } else if (phase === 'recovery') {
      recovered[groupOf(ids[0])].push(...ids);
      recoveredBatches.push(ids.length);
    }
    const lastId = String(ids.at(-1));
    return JSON.stringify({ claims: [{ content: `overload fixture batch ${lastId}`, kind: 'fact', subject: [],
      relation: null, sourceMessageIds: [lastId], factValidUntil: null }] });
  }),
};

async function open() {
  registry = new BotRegistry();
  await registry.init(root, settings);
  engine = await openTestEngine(registry, bot);
  contexts = groups.map(chatId => registry.createAccessContext(bot, { requesterId: '100', messageType: 'group',
    chatId, role: 'bot_owner', capabilities: ['write_governance'] }));
}

async function health() {
  return Object.fromEntries(await Promise.all(contexts.map(async (ctx, i) =>
    [groups[i], await engine.admin.getExtractionHealth(ctx)])));
}

function snapshot() {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(db.pragma('user_version', { simple: true }), SCHEMA_VERSION);
    const cursors = Object.fromEntries(db.prepare(`SELECT chat_id AS chatId, last_extracted_rowid AS through
      FROM extraction_cursors WHERE scope = 'group'`).all().map(row => [row.chatId, row.through]));
    const count = table => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get();
    return { cursors, rawRows: count('raw_episodes'), evictionReceipts: count('raw_retention_receipts'),
      memories: count('memories') };
  } finally { db.close(); }
}

async function send(n) {
  budget.throwIfAborted();
  return engine.handleOneBotEvent({ self_id: bot.selfId, group_id: groupOf(n), user_id: '100', time: startTime + n,
    post_type: 'message', message_type: 'group', message_id: String(n), message: 'synthetic overload message' });
}

async function until(check) {
  while (!(await check())) await wait(10, undefined, { signal: budget });
}

async function readGate(promise, label) {
  const timeout = Promise.withResolvers();
  const timer = setTimeout(() => timeout.reject(new Error(`No worker batch at ${label}`)), 10_000);
  try { return await Promise.race([promise, timeout.promise]); }
  finally { clearTimeout(timer); }
}

const totals = {};
try {
  await open();
  for (const n of range(1, batchSize)) assert.deepEqual(await send(n), { persisted: true });
  await until(async () => (await health())['10'].lastExtractAt > 0);
  const warmup = snapshot();
  assert.deepEqual(warmup, { cursors: { 10: batchSize }, rawRows: batchSize, evictionReceipts: 0, memories: 1 });

  phase = 'overload';
  for (const n of range(batchSize + 1, 2 * batchSize)) assert.deepEqual(await send(n), { persisted: true });
  assert.deepEqual(await readGate(stalled.promise, 'overload start'), range(batchSize + 1, 2 * batchSize));

  const ingressStart = performance.now();
  const checkpoints = {};
  for (let n = 2 * batchSize + 1; n <= total; n++) {
    assert.deepEqual(await send(n), { persisted: true });
    if (n % 500 === 0) await wait(20, undefined, { signal: budget });
    if (n === capacity || n === total) checkpoints[n] = await health();
  }
  const ingressMs = performance.now() - ingressStart;

  for (const group of groups) {
    const sent = range(1, total).filter(n => groupOf(n) === group);
    const consumed = group === '10' ? batchSize : 0;
    const skipped = sent.filter(n => n > batchSize && n <= total - capacity).length;
    const pending = sent.filter(n => n > total - capacity).length;
    assert.equal(sent.length, consumed + skipped + pending);
    assert.equal(checkpoints[capacity][group].pendingRows, sent.filter(n => n <= capacity).length - consumed);
    assert.equal(checkpoints[capacity][group].skippedCount, 0);
    assert.equal(checkpoints[total][group].pendingRows, pending);
    assert.equal(checkpoints[total][group].skippedCount, skipped);
    totals[group] = { sent: sent.length, consumedBeforeOverload: consumed, skipped, pending };
  }

  const overloaded = { cursors: { 10: batchSize, 11: 0 }, rawRows: capacity, evictionReceipts: total - capacity, memories: 1 };
  assert.deepEqual(snapshot(), overloaded);
  rejectedBatchMayReturn.resolve();
  const next = await readGate(afterStale.promise, 'stale commit recheck');
  assert.ok(next.length > 0 && next.every(n => n > total - capacity));
  assert.deepEqual(snapshot(), overloaded, 'An evicted in-flight input must not produce memory or move the cursor');

  await registry.shutdownAll();
  afterStaleMayReturn.resolve();
  phase = 'recovery';
  const recoveryStart = performance.now();
  await open();
  assert.deepEqual(await send(41), { persisted: false, duplicate: true });
  assert.deepEqual(await send(400), { persisted: false, duplicate: true });
  await until(async () => {
    const current = await health();
    return groups.every(group => current[group].pendingRows === 0);
  });
  const recoveryMs = performance.now() - recoveryStart;
  const drained = await health();
  const final = snapshot();
  for (const group of groups) {
    const retained = range(total - capacity + 1, total).filter(n => groupOf(n) === group);
    assert.deepEqual(recovered[group], retained, `Group ${group} must consume retained rows once, in rowid order`);
    assert.equal(final.cursors[group], retained.at(-1));
    assert.equal(drained[group].skippedCount, totals[group].skipped);
    assert.ok(drained[group].lastExtractAt >= checkpoints[total][group].lastExtractAt && drained[group].lastExtractAt > 0);
  }
  for (const size of recoveredBatches) assert.ok(size > 0 && size <= batchSize);
  assert.equal(final.memories, warmup.memories + recoveredBatches.length);
  assert.equal(final.rawRows, capacity);
  assert.equal(final.evictionReceipts, total - capacity);
  console.log(JSON.stringify({ schema: SCHEMA_VERSION, total, groups: totals, cursors: {
    beforeOverflow: warmup.cursors, stalled: overloaded.cursors, drained: final.cursors,
  }, checkpoints, drained, ingressMs: Math.round(ingressMs), ingressRowsPerSecond: Math.round((total - 2 * batchSize) * 1000 / ingressMs),
  recoveryMs: Math.round(recoveryMs), recoveredBatches: recoveredBatches.length, finalRawRows: final.rawRows,
  evictionReceipts: final.evictionReceipts }, null, 2));
} finally {
  try { await registry?.shutdownAll(); }
  finally {
    rejectedBatchMayReturn.resolve();
    afterStaleMayReturn.resolve();
    await models.close();
    const resolved = await realpath(root);
    assert.equal(dirname(resolved), parent);
    assert.match(basename(resolved), /^isla-overload-[a-z0-9]{6}$/i);
    await rm(resolved, { recursive: true });
  }
}
