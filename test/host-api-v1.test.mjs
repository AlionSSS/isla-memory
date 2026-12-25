import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startWebUiServer } from '../dist/webui/server.js';

function tempDir(prefix = 'isla-host-api-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function reqJson(baseUrl, path, init = {}) {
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

test('T1 standalone server: host token lifecycle, /api/v1 auth, account routing, and single BotRegistry sharing', async () => {
  const dir = tempDir();
  const adminToken = 'admin-secret-token-123456';
  const server = await startWebUiServer({ dataDir: dir, port: 0, adminToken });
  const base = server.url.replace(/\/$/, '');
  const adminHeaders = {
    Authorization: `Bearer ${adminToken}`,
    'Content-Type': 'application/json',
  };

  let wildcardToken;
  let scopedToken;
  let scopedTokenId;

  try {
    // Register two robots through WebUI admin API (shared BotRegistry)
    const createA = await reqJson(base, '/admin/api/bots', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ botId: 'isla', platform: 'qq', accountId: '10086', botName: 'Isla' }),
    });
    assert.equal(createA.status, 201);

    const createB = await reqJson(base, '/admin/api/bots', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ botId: 'yuki', platform: 'qq', accountId: '10087', botName: 'Yuki' }),
    });
    assert.equal(createB.status, 201);

    // Create wildcard host token
    const createdWildcard = await reqJson(base, '/admin/api/host-tokens', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: 'dsh-gray', botIds: '*' }),
    });
    assert.equal(createdWildcard.status, 201);
    wildcardToken = createdWildcard.json.token.token;
    assert.ok(wildcardToken.startsWith('isla_host_'));
    assert.equal(createdWildcard.json.token.botIds, '*');
    assert.equal(createdWildcard.json.token.disabledAt, null);

    // Create scoped host token restricted to "isla"
    const createdScoped = await reqJson(base, '/admin/api/host-tokens', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: 'astrbot-isla', botIds: ['isla'] }),
    });
    assert.equal(createdScoped.status, 201);
    scopedToken = createdScoped.json.token.token;
    scopedTokenId = createdScoped.json.token.id;
    assert.deepEqual(createdScoped.json.token.botIds, ['isla']);

    // Persisted in .host-tokens.json and repeatedly readable in plaintext via admin API
    const tokenFile = join(dir, '.host-tokens.json');
    assert.ok(existsSync(tokenFile));
    const disk = JSON.parse(readFileSync(tokenFile, 'utf8'));
    assert.equal(disk.tokens.length, 2);

    const listed1 = await reqJson(base, '/admin/api/host-tokens', { headers: adminHeaders });
    const listed2 = await reqJson(base, '/admin/api/host-tokens', { headers: adminHeaders });
    assert.equal(listed1.status, 200);
    assert.equal(listed2.status, 200);
    assert.equal(listed1.json.tokens[0].token, wildcardToken);
    assert.equal(listed2.json.tokens[0].token, wildcardToken);
    assert.equal(listed2.json.tokens[1].token, scopedToken);

    // /api/v1 rejects missing / invalid / admin tokens with unified error shape
    const missingAuth = await reqJson(base, '/api/v1/health');
    assert.equal(missingAuth.status, 401);
    assert.equal(missingAuth.json.error.code, 'unauthorized');
    assert.equal(missingAuth.headers.get('www-authenticate'), 'Bearer');

    const adminAsHost = await reqJson(base, '/api/v1/health', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(adminAsHost.status, 401);
    assert.equal(adminAsHost.json.error.code, 'unauthorized');

    // Valid host token succeeds
    const okHealth = await reqJson(base, '/api/v1/health', {
      headers: { Authorization: `Bearer ${wildcardToken}` },
    });
    assert.equal(okHealth.status, 200);
    assert.equal(okHealth.json.ok, true);
    assert.equal(okHealth.json.token.name, 'dsh-gray');

    // Unified bot routing by (platform, accountId)
    const routedIsla = await reqJson(base, '/api/v1/health', {
      method: 'POST',
      headers: { Authorization: `Bearer ${scopedToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bot: { platform: 'qq', accountId: '10086' } }),
    });
    assert.equal(routedIsla.status, 200);
    assert.equal(routedIsla.json.bot.botId, 'isla');

    // Scoped token forbidden for unauthorized bot -> 403 bot_forbidden
    const forbiddenYuki = await reqJson(base, '/api/v1/health', {
      method: 'POST',
      headers: { Authorization: `Bearer ${scopedToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bot: { platform: 'qq', accountId: '10087' } }),
    });
    assert.equal(forbiddenYuki.status, 403);
    assert.equal(forbiddenYuki.json.error.code, 'bot_forbidden');

    // Wildcard token allowed for both bots
    const wildcardYuki = await reqJson(base, '/api/v1/health', {
      method: 'POST',
      headers: { Authorization: `Bearer ${wildcardToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bot: { platform: 'qq', accountId: '10087' } }),
    });
    assert.equal(wildcardYuki.status, 200);
    assert.equal(wildcardYuki.json.bot.botId, 'yuki');

    // Unregistered account -> 404 bot_not_found (and does NOT auto-register)
    const unknownBot = await reqJson(base, '/api/v1/health', {
      method: 'POST',
      headers: { Authorization: `Bearer ${wildcardToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bot: { platform: 'qq', accountId: '999999' } }),
    });
    assert.equal(unknownBot.status, 404);
    assert.equal(unknownBot.json.error.code, 'bot_not_found');

    const robotsAfter = await reqJson(base, '/admin/api/bots', { headers: adminHeaders });
    assert.equal(robotsAfter.json.robots.length, 2);

    // Passing botId directly is rejected -> 400 invalid_parameters
    const directBotId = await reqJson(base, '/api/v1/health', {
      method: 'POST',
      headers: { Authorization: `Bearer ${wildcardToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ botId: 'isla', bot: { platform: 'qq', accountId: '10086' } }),
    });
    assert.equal(directBotId.status, 400);
    assert.equal(directBotId.json.error.code, 'invalid_parameters');

    // Disabling a token immediately invalidates it, re-enabling restores access
    const disableRes = await reqJson(base, `/admin/api/host-tokens/${encodeURIComponent(scopedTokenId)}/disable`, {
      method: 'POST',
      headers: adminHeaders,
    });
    assert.equal(disableRes.status, 200);
    assert.ok(typeof disableRes.json.token.disabledAt === 'string');

    const afterDisable = await reqJson(base, '/api/v1/health', {
      headers: { Authorization: `Bearer ${scopedToken}` },
    });
    assert.equal(afterDisable.status, 401);
    assert.equal(afterDisable.json.error.code, 'unauthorized');

    const enableRes = await reqJson(base, `/admin/api/host-tokens/${encodeURIComponent(scopedTokenId)}/enable`, {
      method: 'POST',
      headers: adminHeaders,
    });
    assert.equal(enableRes.status, 200);
    assert.equal(enableRes.json.token.disabledAt, null);

    const afterEnable = await reqJson(base, '/api/v1/health', {
      headers: { Authorization: `Bearer ${scopedToken}` },
    });
    assert.equal(afterEnable.status, 200);

    // Revoking a token deletes it immediately and removes it from the admin list
    const revokeRes = await reqJson(base, `/admin/api/host-tokens/${encodeURIComponent(scopedTokenId)}`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.json.removed, true);

    const listedAfterRevoke = await reqJson(base, '/admin/api/host-tokens', { headers: adminHeaders });
    assert.equal(listedAfterRevoke.json.tokens.length, 1);
    assert.equal(listedAfterRevoke.json.tokens[0].id, createdWildcard.json.token.id);

    const afterRevoke = await reqJson(base, '/api/v1/health', {
      headers: { Authorization: `Bearer ${scopedToken}` },
    });
    assert.equal(afterRevoke.status, 401);
    assert.equal(afterRevoke.json.error.code, 'unauthorized');
  } finally {
    await server.close();
  }

  // Restart on the same dataDir: persisted host tokens survive restart, removed tokens stay gone
  const restarted = await startWebUiServer({ dataDir: dir, port: 0, adminToken });
  try {
    const base2 = restarted.url.replace(/\/$/, '');
    const stillValid = await reqJson(base2, '/api/v1/health', {
      headers: { Authorization: `Bearer ${wildcardToken}` },
    });
    assert.equal(stillValid.status, 200);

    const stillRevoked = await reqJson(base2, '/api/v1/health', {
      headers: { Authorization: `Bearer ${scopedToken}` },
    });
    assert.equal(stillRevoked.status, 401);
  } finally {
    await restarted.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
