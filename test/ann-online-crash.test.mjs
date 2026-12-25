import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ANN_CHECKPOINT_KEY } from '../dist/vectors/index.js';
import { createAnnEvaluationRegistry } from '../dist/engine/registry.js';
import { acquireLock } from '../dist/storage/db.js';
import { segmentForIndex } from '../dist/common/text.js';
import { openTestEngine } from './support/robots.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const DIMS = 256;
const BOT = { platform: 'onebot', accountId: 'crashbot' };

function makeVector(seed, peak = 4) {
  const arr = new Int8Array(DIMS);
  for (let i = 0; i < DIMS; i++) {
    const h = Math.imul(seed + 1, 2654435761) ^ Math.imul(i + 1, 2246822519);
    arr[i] = ((h >>> 24) % 9) - 4;
  }
  const slot = Math.abs(seed) % DIMS;
  arr[slot] = peak * 25;
  arr[(slot + 1) % DIMS] = peak * 20;
  return arr;
}

function seedRow(db, key, content, seed = key) {
  const now = Date.now();
  const vec = makeVector(seed);
  db.prepare(`INSERT INTO episodes (id, scope_type, chat_id, event_date_start, event_date_end,
    start_ts, end_ts, topic, summary, summary_segmented, outcome, salience_score, semantic_processed, created_at, deleted)
    VALUES (?, 'group', '10', '2026-12-08', '2026-12-08', ?, ?, ?, ?, ?, 'resolved', 3, 1, ?, 0)`)
    .run(`k-${key}`, now, now, `topic ${key}`, content, segmentForIndex(content), now);
  db.prepare(`INSERT INTO vector_entries (vec_id, target_type, target_id, scope_type, chat_id, subject_id, valid_until, active)
    VALUES (?, 'episode', ?, 'group', '10', NULL, NULL, 1)`)
    .run(key, `k-${key}`);
  db.prepare('INSERT INTO memory_vectors(vec_id, generation, vec) VALUES (?, 1, ?)')
    .run(key, Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength));
}

async function openProductionAnn(root, extraOptions = {}) {
  let db;
  let ann;
  let botDir;
  const registry = createAnnEvaluationRegistry((_bot, conn, dir) => {
    db = conn;
    botDir = dir;
    return {
      options: { autoSchedule: false, minRowsToBuild: 16, rollAfter: 2, ...extraOptions },
      onCreated(instance) { ann = instance; },
    };
  });
  await registry.init(root, {
    sqliteSynchronous: 'FULL',
    embedding: { mode: 'cloud', baseUrl: 'http://127.0.0.1:1/v1', model: 'crash-256', dimensions: DIMS },
    retrieval: { annIndex: 'enabled' },
  });
  const engine = await openTestEngine(registry, BOT);
  await ann.waitForReady();
  const ctx = registry.createAccessContext(BOT, {
    requesterId: '100', role: 'user', capabilities: ['read_memory'], messageType: 'group', chatId: '10',
  });
  return { registry, engine, db, ann, botDir, ctx };
}

function readCheckpoint(db) {
  const raw = db.prepare('SELECT value FROM system_meta WHERE key = ?').pluck().get(ANN_CHECKPOINT_KEY);
  return raw ? JSON.parse(raw) : undefined;
}

async function runCrashWorker(root, stage) {
  const { registry, engine, db, ann, ctx } = await openProductionAnn(root);
  const old = readCheckpoint(db);
  assert.ok(old, 'Expected initialized base checkpoint');
  const envelope = { platform: BOT.platform, self_id: BOT.accountId, group_id: '10', user_id: '100', message_id: 'm-1', time: Date.now() };
  assert.equal((await engine.handleOneBotEvent({
    ...envelope, post_type: 'message', message_type: 'group', message: 'recalled message',
  })).persisted, true);
  db.prepare("INSERT INTO episode_sources VALUES ('k-1', 'group', '10', 'm-1')").run();

  // Advance journal past rollAfter so maintain() triggers a rebuild.
  for (let i = 0; i < 4; i++) {
    const vec = makeVector(500 + i);
    db.prepare('UPDATE memory_vectors SET vec = ? WHERE vec_id = 4')
      .run(Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength));
  }

  const holdForKill = (notice) => new Promise((_resolve, reject) => {
    const keepAlive = setInterval(() => {}, 1_000);
    process.send(notice, (err) => {
      if (err) {
        clearInterval(keepAlive);
        reject(err);
      }
    });
  });

  await ann.maintain({
    async onSnapshot() {
      // Recall row 1, delete vector row 2, replace row 3, insert row 40!
      assert.equal((await engine.handleOneBotEvent({
        ...envelope, post_type: 'notice', notice_type: 'group_recall',
      })).persisted, true);
      db.transaction(() => {
        db.prepare('DELETE FROM memory_vectors WHERE vec_id = 2').run();
        const rep = makeVector(903);
        db.prepare('UPDATE memory_vectors SET vec = ? WHERE vec_id = 3')
          .run(Buffer.from(rep.buffer, rep.byteOffset, rep.byteLength));
        seedRow(db, 40, 'inserted during build', 940);
      })();
      assert.equal(ann.syncActive().status, 'ready');
    },
    async onPublication(notice) {
      if (notice.stage !== stage) return;
      assert.equal(ann.searchVecIds(ctx, Buffer.from(makeVector(940).buffer), 1, 5, { minVectorCosine: 0.5, now: Date.now() }).rows[0]?.targetId, 'k-40');
      await holdForKill({ stage, file: notice.file, oldFile: old.file });
    },
    async onReclaim(notice) {
      if (notice.stage !== stage) return;
      const current = readCheckpoint(db);
      await holdForKill({ stage, file: current.file, oldFile: old.file, trimmed: notice.trimmed });
    },
  });
  await registry.shutdownAll();
  throw new Error(`Worker was not killed at ${stage}`);
}

if (process.argv[2] === '--crash-worker') {
  runCrashWorker(process.argv[3], process.argv[4]).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exit(1);
  });
} else {
  for (const stage of ['before-pointer-commit', 'after-pointer-commit', 'after-journal-batch', 'after-base-unlink']) {
    test(`production AnnIndex recovers cleanly after SIGKILL at ${stage}`, { timeout: 30_000 }, async (t) => {
      const root = mkdtempSync(join(tmpdir(), `isla-ann-crash-${stage}-`));
      t.after(() => rmSync(root, { recursive: true, force: true }));

      let oldFile;
      let botDir;
      {
        const env = await openProductionAnn(root);
        try {
          botDir = env.botDir;
          env.db.transaction(() => {
            for (let key = 1; key <= 30; key++) seedRow(env.db, key, `seed ${key}`);
          })();
          const init = await env.ann.maintain();
          assert.equal(init.status, 'published');
          oldFile = init.file;
        } finally {
          await env.registry.shutdownAll();
        }
      }

      const child = fork(SCRIPT, ['--crash-worker', root, stage], { execArgv: [] });
      const exited = once(child, 'exit');
      let notice;
      try {
        const msg = once(child, 'message', { signal: AbortSignal.timeout(20_000) });
        [notice] = await Promise.race([
          msg,
          exited.then(([code, signal]) => { throw new Error(`Worker exited early (${code ?? signal})`); }),
        ]);
        assert.equal(notice.stage, stage);
        assert.throws(() => acquireLock(botDir)(), { name: 'DataDirLockedError' });
        assert.equal(child.kill('SIGKILL'), true);
        assert.deepEqual(await exited, [null, 'SIGKILL']);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exited;
      }

      // Reopen under real BotRegistry: verify expected pointer, no resurrected recalls, and idempotent cleanup!
      const reopened = await openProductionAnn(root, { rollAfter: 100 });
      try {
        const recovered = readCheckpoint(reopened.db);
        assert.ok(recovered);
        const expectedFile = stage === 'before-pointer-commit' ? oldFile : notice.file;
        assert.equal(recovered.file, expectedFile);
        assert.equal(reopened.ann.isReady(1), true);

        const hit40 = reopened.ann.searchVecIds(reopened.ctx, Buffer.from(makeVector(940).buffer), 1, 5, { minVectorCosine: 0.5, now: Date.now() });
        assert.equal(hit40.status, 'ann');
        assert.equal(hit40.file, expectedFile);
        assert.equal(hit40.rows[0]?.targetId, 'k-40');

        const hit3 = reopened.ann.searchVecIds(reopened.ctx, Buffer.from(makeVector(903).buffer), 1, 5, { minVectorCosine: 0.5, now: Date.now() });
        assert.equal(hit3.rows[0]?.targetId, 'k-3');

        // The recalled message no longer deletes its memory, so k-1 survives; k-2's vector was
        // deleted directly and must not resurrect.
        const survivedRecall = reopened.ann.searchVecIds(reopened.ctx, Buffer.from(makeVector(1).buffer), 1, 10, { minVectorCosine: 0.5, now: Date.now() });
        assert.ok(survivedRecall.rows.some(r => r.targetId === 'k-1'));
        const removedVector = reopened.ann.searchVecIds(reopened.ctx, Buffer.from(makeVector(2).buffer), 1, 10, { minVectorCosine: 0.5, now: Date.now() });
        assert.ok(removedVector.rows.every(r => r.targetId !== 'k-2'));

        // Idempotent cleanup removes orphan base/job files without rebuilding!
        const cleaned = await reopened.ann.maintain();
        assert.equal(cleaned.status, 'current');
        assert.equal(cleaned.cleanup?.status, 'complete');
        assert.deepEqual(readdirSync(botDir).filter(f => f.startsWith('ann-base-')), [expectedFile]);
        assert.ok(readdirSync(botDir).every(f => !f.startsWith('ann-job-')));
        assert.ok(existsSync(join(botDir, expectedFile)));
      } finally {
        await reopened.registry.shutdownAll();
      }
    });
  }
}
