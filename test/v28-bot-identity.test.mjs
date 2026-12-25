import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotRegistry } from '../dist/engine/registry.js';

const NOW = Date.UTC(2026, 11, 12, 10, 0);

function groupEvent(selfId, messageId, text) {
  return {
    platform: 'qq', self_id: selfId, post_type: 'message', message_type: 'group', sub_type: 'normal',
    group_id: '10', user_id: '100', message_id: messageId, time: NOW, message: text,
  };
}

function robotsFile(dataDir) {
  return JSON.parse(readFileSync(join(dataDir, 'isla-memory.robots.json'), 'utf8'));
}

async function withRegistry(fn) {
  const dataDir = mkdtempSync(join(tmpdir(), 'isla-v28-bot-identity-'));
  const registry = new BotRegistry();
  await registry.init(dataDir, {});
  try {
    await fn({ dataDir, registry, internals: registry });
  } finally {
    await registry.shutdownAll();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

test('an unseen account is rejected until explicitly registered', async () => {
  await withRegistry(async ({ dataDir, registry, internals }) => {
    await assert.rejects(registry.getEngine({ platform: 'QQ', accountId: '42' }), /not registered/i);
    assert.equal(existsSync(join(dataDir, 'bots', 'qq_42', 'memory.db')), false);
    await internals.createRobot({ botId: 'qq_42', platform: 'QQ', accountId: '42' });
    const engine = await registry.getEngine({ platform: 'QQ', accountId: '42' });
    assert.deepEqual({ ...engine.bot }, { botId: 'qq_42', platform: 'qq', accountId: '42' });
    assert.ok(existsSync(join(dataDir, 'bots', 'qq_42', 'memory.db')));
    const registered = robotsFile(dataDir).bots.qq_42;
    assert.equal(registered.platform, 'qq');
    assert.equal(registered.accountId, '42');
    assert.equal('autoRegistered' in registered, false);
  });
});

test('rebinding an account keeps the memory store and only changes routing', async () => {
  await withRegistry(async ({ dataDir, registry, internals }) => {
    await internals.createRobot({ botId: 'qq_42', platform: 'qq', accountId: '42' });
    const before = await registry.getEngine({ platform: 'qq', accountId: '42' });
    assert.deepEqual({ ...(await before.handleOneBotEvent(groupEvent('42', 'm1', 'hello before rebind'))) }, { persisted: true });
    const bytes = statSync(join(dataDir, 'bots', 'qq_42', 'memory.db')).size;

    await internals.updateRobotBinding('qq_42', { platform: 'qq', accountId: '99' });

    const after = await registry.getEngine({ platform: 'qq', accountId: '99' });
    assert.deepEqual({ ...after.bot }, { botId: 'qq_42', platform: 'qq', accountId: '99' });
    assert.deepEqual({ ...(await after.handleOneBotEvent(groupEvent('99', 'm2', 'hello after rebind'))) }, { persisted: true });
    assert.ok(statSync(join(dataDir, 'bots', 'qq_42', 'memory.db')).size >= bytes);
    assert.equal(robotsFile(dataDir).bots.qq_42.accountId, '99');
    assert.equal('autoRegistered' in robotsFile(dataDir).bots.qq_42, false);

    const ctx = registry.createAccessContext({ platform: 'qq', accountId: '99' }, {
      requesterId: '100', role: 'user', messageType: 'group', chatId: '10', capabilities: ['read_raw_episode'],
    });
    const episodes = await after.fetchRecentEpisodes(ctx, { limit: 10 });
    assert.ok(episodes.length >= 2);
    // The old account is no longer routed to this robot.
    await assert.rejects(after.handleOneBotEvent(groupEvent('42', 'm3', 'stale account')));
  });
});

test('creating a robot materialises an empty store, keeps the nickname and rejects a taken binding', async () => {
  await withRegistry(async ({ dataDir, internals }) => {
    const robot = await internals.createRobot({
      botId: 'isla', platform: 'qq', accountId: '10086', botName: '  大肥鱼  ',
    });
    assert.equal(robot.botId, 'isla');
    assert.ok(existsSync(join(dataDir, 'bots', 'isla', 'memory.db')));
    assert.equal(robotsFile(dataDir).bots.isla.accountId, '10086');
    // The social nickname is part of the robot record, not a capability override.
    assert.equal(robotsFile(dataDir).bots.isla.botName, '大肥鱼');
    assert.equal(internals.getFileBotOverride('isla').botName, undefined);
    assert.equal(internals.getEffectiveConfig('isla').botName, '大肥鱼');
    await assert.rejects(internals.createRobot({ botId: 'other', platform: 'qq', accountId: '10086' }),
      /already bound to another robot/);
    await assert.rejects(internals.createRobot({ botId: 'isla', platform: 'qq', accountId: '2' }),
      /Robot already exists/);

    // Renaming keeps the store and the binding, and follows through to the effective config.
    const renamed = await internals.updateRobotNickname('isla', '  艾拉 ');
    assert.equal(renamed.botName, '艾拉');
    assert.equal(robotsFile(dataDir).bots.isla.botName, '艾拉');
    assert.equal(internals.getEffectiveConfig('isla').botName, '艾拉');
    // Rebinding must not drop the nickname.
    const rebound = await internals.updateRobotBinding('isla', { platform: 'qq', accountId: '10087' });
    assert.equal(rebound.botName, '艾拉');
  });
});

test('deleting a robot removes its store and registration', async () => {
  await withRegistry(async ({ dataDir, registry, internals }) => {
    await internals.createRobot({ botId: 'isla', platform: 'qq', accountId: '10086' });
    const engine = await registry.getEngine({ platform: 'qq', accountId: '10086' });
    await engine.handleOneBotEvent(groupEvent('10086', 'm1', 'will be deleted'));
    await internals.deleteRobot('isla');
    assert.equal(existsSync(join(dataDir, 'bots', 'isla')), false);
    assert.equal(robotsFile(dataDir).bots.isla, undefined);

    // The account is no longer registered; callers must explicitly create a new robot.
    await assert.rejects(registry.getEngine({ platform: 'qq', accountId: '10086' }), /not registered/i);
    await internals.createRobot({ botId: 'isla_reborn', platform: 'qq', accountId: '10086' });
    const fresh = await registry.getEngine({ platform: 'qq', accountId: '10086' });
    assert.deepEqual({ ...fresh.bot }, { botId: 'isla_reborn', platform: 'qq', accountId: '10086' });
    assert.equal('autoRegistered' in robotsFile(dataDir).bots.isla_reborn, false);
  });
});
