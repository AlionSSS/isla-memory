import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { AccessDeniedError } from '../dist/common/access.js';
import { BotRegistry } from '../dist/engine/registry.js';
import { botIdOf } from '../dist/common/identity.js';
import { ensureRobot, openTestEngine } from './support/robots.mjs';

const bot = { platform: 'default', accountId: '42' };
const grant = (extra = {}) => ({
  requesterId: '100', role: 'user', messageType: 'group', chatId: '10',
  capabilities: ['read_memory', 'read_raw_episode'], ...extra,
});

function scratch(t) {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, 'isla-core-adv-'));
  t.after(() => {
    const resolved = realpathSync(root);
    assert.equal(dirname(resolved), parent);
    assert.match(relative(parent, resolved), /^isla-core-adv-[a-z0-9]+$/i);
    rmSync(resolved, { recursive: true });
  });
  return root;
}

test('AccessContext issue is fail-closed against forged roles, capabilities and prototype pollution', async t => {
  const registry = new BotRegistry();
  await registry.init(scratch(t));
  try {
    const engine = await openTestEngine(registry, bot);
    const ok = registry.createAccessContext(bot, grant());
    await engine.fetchRecentEpisodes(ok);
    assert.equal(ok.role, 'user');
    assert.ok(Object.isFrozen(ok));

    // A plain object that merely looks like an AccessContext must never authorize (branded WeakSet).
    await assert.rejects(engine.fetchRecentEpisodes({ ...ok }), AccessDeniedError);
    // A frozen clone of a legitimately issued context is still unissued and must be rejected.
    await assert.rejects(engine.fetchRecentEpisodes(Object.freeze({ ...ok })), AccessDeniedError);

    // Unknown, malformed or empty roles are rejected at issue time.
    for (const role of ['superuser', 'admin', '', 'group_moderator', 0, null, 'User']) {
      assert.throws(() => registry.createAccessContext(bot, grant({ role })), AccessDeniedError);
    }
    // Capabilities must be a real array of known capabilities only.
    for (const capabilities of [['read_memory', 'sudo'], ['admin'], 'read_memory', {}, null,
      ['read_memory', 1], ['read_memory', 'READ_MEMORY']]) {
      assert.throws(() => registry.createAccessContext(bot, grant({ capabilities })), AccessDeniedError);
    }

    // A private chat must be a self-chat and cannot claim group_admin.
    assert.throws(() => registry.createAccessContext(bot, grant({ messageType: 'private', chatId: '10' })), AccessDeniedError);
    assert.throws(() => registry.createAccessContext(bot, grant({ messageType: 'private', chatId: '100', role: 'group_admin' })), AccessDeniedError);
    const dm = registry.createAccessContext(bot, grant({ messageType: 'private', chatId: '100', role: 'user' }));
    assert.equal(dm.messageType, 'private');
    assert.equal(dm.chatId, '100');

    // Prototype-polluted grants are rejected (would otherwise leak capabilities/role from the prototype chain).
    const polluted = Object.create({ role: 'bot_owner', capabilities: ['read_memory', 'read_raw_episode', 'write_governance'] });
    polluted.requesterId = '100';
    polluted.chatId = '10';
    polluted.messageType = 'group';
    polluted.role = 'user';
    polluted.capabilities = ['read_memory'];
    assert.throws(() => registry.createAccessContext(bot, polluted), AccessDeniedError);
    // Even a prototype that only carries benign data is refused: the grant must be a plain object.
    const benignProto = Object.create({ note: 'not trusted' });
    benignProto.requesterId = '100';
    benignProto.chatId = '10';
    benignProto.messageType = 'group';
    benignProto.role = 'user';
    benignProto.capabilities = ['read_memory'];
    assert.throws(() => registry.createAccessContext(bot, benignProto), AccessDeniedError);
    // A frozen plain grant stays accepted.
    assert.ok(registry.createAccessContext(bot, Object.freeze(grant())));

    // A getter that throws must propagate, not silently succeed with a partial grant.
    const booby = grant();
    Object.defineProperty(booby, 'capabilities', { get() { throw new Error('booby trap'); } });
    assert.throws(() => registry.createAccessContext(bot, booby), /booby trap/);

    // Null-prototype grants are allowed and still fail closed.
    const nullProto = Object.assign(Object.create(null), grant());
    const issued = registry.createAccessContext(bot, nullProto);
    assert.equal(issued.requesterId, '100');
    await engine.fetchRecentEpisodes(issued);
  } finally { await registry.shutdownAll(); }
});

test('bot and grant identity fields reject path traversal, reserved devices and unsafe segments', async t => {
  const registry = new BotRegistry();
  await registry.init(scratch(t));
  try {
    // The robot id names the memory directory, so reserved Windows devices must not be accepted.
    for (const botId of ['CON', 'con', 'NUL', 'AUX', 'COM1', 'LPT9', 'PRN']) {
      assert.throws(() => botIdOf(botId), TypeError);
    }
    // Path traversal and unsafe robot-id segments.
    for (const botId of ['..', 'a/b', 'a\\b', 'a b', 'é', 'A', 'a'.repeat(129), '', 'a\tb', '\u0000a']) {
      assert.throws(() => botIdOf(botId), TypeError);
    }
    // Unsafe platform segments.
    for (const platform of ['..', 'a/b', '', 'é', 'default/self', 'a'.repeat(33)]) {
      assert.throws(() => registry.createAccessContext({ platform, accountId: '42' }, grant()), TypeError);
      await assert.rejects(registry.getEngine({ platform, accountId: '42' }), TypeError);
    }
    // An account is only a routing key: an unregistered account is rejected, and a hostile account id
    // can only be bound under a validated explicit robot id.
    await assert.rejects(registry.getEngine({ platform: 'onebot', accountId: '../../etc' }), /not registered/i);
    await ensureRobot(registry, { platform: 'onebot', accountId: '../../etc' }, 'onebot_etc');
    const routed = await registry.getEngine({ platform: 'onebot', accountId: '../../etc' });
    assert.equal(routed.bot.botId, 'onebot_etc');
    assert.equal(botIdOf(routed.bot.botId), routed.bot.botId);
    // Numeric safe-integer IDs remain valid; unsafe numbers are rejected.
    assert.throws(() => registry.createAccessContext({ platform: 'default', accountId: 1.5 }, grant()), TypeError);
    assert.throws(() => registry.createAccessContext({ platform: 'default', accountId: NaN }, grant()), TypeError);
    assert.throws(() => registry.createAccessContext({ platform: 'default', accountId: 2 ** 53 }, grant()), TypeError);

    // Requester/chat IDs reject whitespace, control chars and lone surrogates.
    for (const id of ['', '  ', 'a\tb', '\n', 'a'.repeat(257), '\uD800', 'a b']) {
      assert.throws(() => registry.createAccessContext(bot, grant({ requesterId: id })), TypeError);
      assert.throws(() => registry.createAccessContext(bot, grant({ chatId: id })), TypeError);
    }

    // Symbols on the grant must not influence issuance.
    await ensureRobot(registry, bot);
    const symbolic = grant();
    symbolic[Symbol('route')] = 'bot_owner';
    const issued = registry.createAccessContext(bot, symbolic);
    assert.equal(issued.role, 'user');
  } finally { await registry.shutdownAll(); }
});
