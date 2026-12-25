import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { WebSocket } from 'ws';
import { startWebUiServer } from '../dist/webui/server.js';
import { openMemoryDb, SCHEMA_VERSION } from '../dist/storage/db.js';

function tempDir(prefix = 'isla-dist-auth-') {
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

test('GET /healthz returns minimal unauthenticated liveness payload (with optional basePath)', async () => {
  const dir = tempDir();
  const server = await startWebUiServer({ dataDir: dir, port: 0, basePath: '/mem', adminToken: 'admin-token-123456' });
  try {
    const base = server.url.replace(/\/$/, '');
    const res = await api(base, '/healthz');
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.json).sort(), ['ok', 'service', 'version']);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.service, 'isla-memory');
    assert.equal(typeof res.json.version, 'string');
    assert.ok(res.json.version.length > 0);

    const headRes = await fetch(`${base}/healthz`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /__internal/shutdown requires one-time loopback token and cleans up token file', async () => {
  const dir = tempDir();
  let shutdownCalled = false;
  const server = await startWebUiServer({
    dataDir: dir,
    port: 0,
    adminToken: 'admin-token-123456',
    enableShutdownEndpoint: true,
    onShutdownRequested: () => {
      shutdownCalled = true;
    },
  });
  try {
    const base = server.url.replace(/\/$/, '');
    assert.ok(server.shutdownTokenPath && existsSync(server.shutdownTokenPath));
    const token = readFileSync(server.shutdownTokenPath, 'utf8').trim();
    assert.ok(token.length >= 32);

    const missing = await api(base, '/__internal/shutdown', { method: 'POST' });
    assert.equal(missing.status, 401);

    const wrong = await api(base, '/__internal/shutdown', {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(wrong.status, 401);

    const ok = await api(base, '/__internal/shutdown', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.ok, true);
    assert.equal(ok.json.shuttingDown, true);

    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(shutdownCalled, true);
  } finally {
    const tokenPath = server.shutdownTokenPath;
    await server.close();
    if (tokenPath) assert.equal(existsSync(tokenPath), false);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('first-run setup flow initializes admin token once and closes setup permanently', async () => {
  const dir = tempDir();
  const server = await startWebUiServer({
    dataDir: dir,
    port: 0,
    allowFirstRunSetup: true,
  });
  try {
    const base = server.url.replace(/\/$/, '');
    assert.equal(server.setupRequired, true);
    assert.equal(server.generatedToken, undefined);
    assert.equal(existsSync(join(dir, '.webui-auth.json')), false);

    const sessionBefore = await api(base, '/admin/api/auth/session');
    assert.equal(sessionBefore.status, 200);
    assert.equal(sessionBefore.json.setupRequired, true);
    assert.equal(sessionBefore.json.setupAllowed, true);
    assert.equal(sessionBefore.json.authenticated, false);

    const loginBefore = await api(base, '/admin/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'some-token-12345678' }),
    });
    assert.equal(loginBefore.status, 409);
    assert.equal(loginBefore.json.error, 'setup_required');

    const tooShort = await api(base, '/admin/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'short' }),
    });
    assert.equal(tooShort.status, 400);

    const setup = await api(base, '/admin/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'first-run-admin-token-2026' }),
    });
    assert.equal(setup.status, 200);
    assert.equal(setup.json.ok, true);
    assert.ok(setup.headers.get('set-cookie')?.includes('HttpOnly'));
    assert.equal(server.setupRequired, false);
    assert.equal(existsSync(join(dir, '.webui-auth.json')), true);

    const sessionAfter = await api(base, '/admin/api/auth/session');
    assert.equal(sessionAfter.status, 200);
    assert.equal(sessionAfter.json.setupRequired, false);
    assert.equal(sessionAfter.json.setupAllowed, false);

    const repeat = await api(base, '/admin/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'another-admin-token-2026' }),
    });
    assert.equal(repeat.status, 409);
    assert.equal(repeat.json.error, 'already_initialized');

    const loginAfter = await api(base, '/admin/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'first-run-admin-token-2026' }),
    });
    assert.equal(loginAfter.status, 200);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reverse WS rejects empty accessToken on loopback and API forbids saving reverse without token', async () => {
  const dir = tempDir();
  writeFileSync(
    join(dir, 'isla-memory.robots.json'),
    JSON.stringify({
      bots: {
        legacy: {
          platform: 'qq',
          accountId: '10001',
          botName: 'Legacy',
          createdAt: Date.now(),
          onebot: { mode: 'reverse' },
        },
      },
    }),
    'utf8',
  );

  const adminToken = 'admin-token-123456';
  const server = await startWebUiServer({ dataDir: dir, port: 0, adminToken });
  try {
    const base = server.url.replace(/\/$/, '');
    const authHeaders = {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    };

    // Legacy reverse bot without accessToken must be rejected on 127.0.0.1
    const wsStatus = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/onebot/qq/legacy`);
      ws.once('unexpected-response', (_req, res) => {
        ws.terminate();
        resolve(res.statusCode);
      });
      ws.once('open', () => {
        ws.terminate();
        reject(new Error('Expected reverse WS without accessToken to be rejected'));
      });
      ws.once('error', () => {
        // unexpected-response already handles HTTP rejection
      });
    });
    assert.equal(wsStatus, 401);

    // PUT /onebot rejects mode: reverse without accessToken
    const badSave = await api(base, '/admin/api/bots/legacy/onebot', {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'reverse', accessToken: '' }),
    });
    assert.equal(badSave.status, 400);
    assert.equal(badSave.json.error, 'access_token_required');

    // Saving with non-empty accessToken succeeds and accepts matching WS upgrade
    const goodSave = await api(base, '/admin/api/bots/legacy/onebot', {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'reverse', accessToken: 'reverse-secret-token-xyz' }),
    });
    assert.equal(goodSave.status, 200);

    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/onebot/qq/legacy`, {
        headers: { Authorization: 'Bearer reverse-secret-token-xyz' },
      });
      ws.once('open', () => {
        ws.close();
        resolve();
      });
      ws.once('error', reject);
    });
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('openMemoryDb rejects mismatched schema version with Chinese backup guidance', () => {
  const dir = tempDir();
  try {
    const dbPath = join(dir, 'memory.db');
    const db = new Database(dbPath);
    db.pragma('user_version = 25');
    db.close();

    assert.throws(
      () => openMemoryDb(dir, 'NORMAL'),
      (error) => {
        assert.match(error.message, /v25/);
        assert.match(error.message, new RegExp(`v${SCHEMA_VERSION}`));
        assert.match(error.message, /备份/);
        assert.match(error.message, /未执行任何写入/);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
