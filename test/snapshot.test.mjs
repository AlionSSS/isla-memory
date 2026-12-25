import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { BotRegistry } from '../dist/engine/registry.js';
import { SCHEMA_VERSION } from '../dist/storage/db.js';
import { openTestEngine } from './support/robots.mjs';

const cli = fileURLToPath(new URL('../dist/snapshot-cli.js', import.meta.url));
const lockChild = fileURLToPath(new URL('./lock-child.mjs', import.meta.url));
const BOT_ID = 'onebot_42';
const bot = { platform: 'onebot', accountId: '42' };
const temp = realpathSync(tmpdir());
const memoryDb = root => join(root, 'bots', BOT_ID, 'memory.db');
const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex');

function workspace(t) {
  const path = mkdtempSync(join(temp, 'isla-snapshot-'));
  t.after(() => {
    const resolved = realpathSync(path);
    assert.equal(resolved, path);
    assert.equal(dirname(resolved), temp);
    assert.ok(basename(resolved).startsWith('isla-snapshot-'));
    rmSync(resolved, { recursive: true });
  });
  return path;
}

function run(command, dataDir, snapshot, botId = BOT_ID) {
  const result = spawnSync(process.execPath, [cli, command, '--data-dir', dataDir, '--bot-id', botId,
    '--snapshot', snapshot], { encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  return result;
}

function expectFailure(result, pattern) {
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, pattern);
}

test('offline export shares the writer lock and includes committed WAL rows after a hard stop', async t => {
  const root = workspace(t);
  const source = join(root, 'source');
  const artifact = join(root, 'artifact');
  const restored = join(root, 'restored');
  const child = fork(lockChild, [source, 'write', String(Date.now())]);
  const exited = once(child, 'exit');
  try {
    const [message] = await once(child, 'message');
    assert.equal(message.status, 'open');
    assert.ok(existsSync(`${memoryDb(source)}-wal`));
    expectFailure(run('export', source, artifact), /locked/i);
    assert.equal(existsSync(artifact), false);
  } finally {
    child.kill('SIGKILL');
    await exited;
  }

  assert.ok(existsSync(`${memoryDb(source)}-wal`));
  const exported = run('export', source, artifact);
  assert.equal(exported.status, 0, exported.stderr);
  const manifest = JSON.parse(exported.stdout);
  assert.equal(manifest.formatVersion, 1);
  assert.equal(manifest.schemaVersion, SCHEMA_VERSION);
  assert.equal(manifest.botId, BOT_ID);
  assert.equal('bot' in manifest, false);
  assert.equal(manifest.sha256, sha256(join(artifact, 'memory.db')));
  expectFailure(run('export', source, artifact), /EEXIST/i);

  const imported = run('import', restored, artifact);
  assert.equal(imported.status, 0, imported.stderr);
  assert.deepEqual(JSON.parse(imported.stdout), manifest);
  expectFailure(run('import', restored, artifact), /already exists/i);
  assert.equal(sha256(memoryDb(restored)), manifest.sha256);

  const registry = new BotRegistry();
  await registry.init(restored, {});
  try {
    const engine = await openTestEngine(registry, bot);
    const ctx = registry.createAccessContext(bot, { requesterId: '100', role: 'user', messageType: 'group',
      chatId: '10', capabilities: ['read_raw_episode'] });
    assert.deepEqual((await engine.fetchRecentEpisodes(ctx)).map(row => [row.messageId, row.content]),
      [['9223372036854775807', 'first']]);
    expectFailure(run('import', restored, artifact), /locked/i);
  } finally { await registry.shutdownAll(); }
});

test('offline import rejects invalid artifacts before publishing any bot database', async t => {
  const root = workspace(t);
  const source = join(root, 'source');
  const artifact = join(root, 'artifact');
  const restored = join(root, 'restored');
  const registry = new BotRegistry();
  await registry.init(source);
  try { await openTestEngine(registry, bot); }
  finally { await registry.shutdownAll(); }
  const exported = run('export', source, artifact);
  assert.equal(exported.status, 0, exported.stderr);
  const manifest = JSON.parse(exported.stdout);
  const manifestPath = join(artifact, 'manifest.json');
  const payload = join(artifact, 'memory.db');
  const updateManifest = patch => writeFileSync(manifestPath, JSON.stringify({ ...manifest, ...patch }));
  const reject = (pattern, botId) => {
    expectFailure(run('import', restored, artifact, botId), pattern);
    assert.equal(existsSync(memoryDb(restored)), false);
  };

  reject(/different robot/i, 'onebot_43');
  assert.equal(existsSync(restored), false);
  updateManifest({ formatVersion: 2 });
  reject(/unsupported snapshot format/i);
  updateManifest({ schemaVersion: SCHEMA_VERSION + 1 });
  reject(/不支持的快照 schema 版本/);
  updateManifest({});
  writeFileSync(`${payload}-wal`, 'sidecar');
  reject(/already exists/i);
  rmSync(`${payload}-wal`);

  const db = new Database(payload, { fileMustExist: true });
  try {
    db.exec('DROP TRIGGER trg_ep_ad');
  } finally { db.close(); }
  reject(/SHA-256 mismatch/i);
  updateManifest({ sha256: sha256(payload) });
  reject(/invalid snapshot schema/i);
  appendFileSync(payload, 'tampered');
  reject(/SHA-256 mismatch/i);
});
