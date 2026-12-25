import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { startWebUiServer } from '../../dist/webui/server.js';

export function tempDir(prefix = 'isla-api-v1-turns-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

export async function reqJson(baseUrl, path, init = {}) {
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

export async function waitFor(predicate, timeoutMs = 4000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

export function queryDb(dataDir, botId, sql, params = []) {
  const dbPath = join(dataDir, 'bots', botId, 'memory.db');
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

export async function setupServer(options = {}) {
  const dir = tempDir();
  const adminToken = 'admin-secret-t3-test';
  const server = await startWebUiServer({
    dataDir: dir,
    port: 0,
    adminToken,
    ...options,
  });
  const base = server.url.replace(/\/$/, '');
  const adminHeaders = {
    Authorization: `Bearer ${adminToken}`,
    'Content-Type': 'application/json',
  };

  const createBot = await reqJson(base, '/admin/api/bots', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ botId: 'isla', platform: 'qq', accountId: '10086', botName: 'Isla' }),
  });
  assert.equal(createBot.status, 201);

  const createOtherBot = await reqJson(base, '/admin/api/bots', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ botId: 'yuki', platform: 'qq', accountId: '10087', botName: 'Yuki' }),
  });
  assert.equal(createOtherBot.status, 201);

  const createToken = await reqJson(base, '/admin/api/host-tokens', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ name: 'dsh-host', botIds: ['isla'] }),
  });
  assert.equal(createToken.status, 201);
  const hostToken = createToken.json.token.token;

  const createOtherToken = await reqJson(base, '/admin/api/host-tokens', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ name: 'other-host', botIds: ['yuki'] }),
  });
  assert.equal(createOtherToken.status, 201);
  const otherHostToken = createOtherToken.json.token.token;

  return {
    dir,
    server,
    base,
    adminHeaders,
    hostHeaders: { Authorization: `Bearer ${hostToken}`, 'Content-Type': 'application/json' },
    otherHostHeaders: { Authorization: `Bearer ${otherHostToken}`, 'Content-Type': 'application/json' },
    async cleanup() {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
