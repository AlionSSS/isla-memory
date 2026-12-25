import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AccessAuthority, AccessDeniedError } from '../dist/common/access.js';
import { openMemoryDb } from '../dist/storage/db.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'isla-v23-auth-'));
}

const bot = { platform: 'onebot', accountId: '9999' };

function seedFixtures(db, now) {
  // Episodes:
  // - ep_dm_u1: DM of u1
  // - ep_g1_u1: Group g1 where u1 participated
  // - ep_g1_other: Group g1 where only u2 participated
  // - ep_g2_u1: Group g2 where u1 participated
  const insEp = db.prepare(`
    INSERT INTO episodes(id, scope_type, chat_id, event_date_start, event_date_end, start_ts, end_ts,
      topic, summary, summary_segmented, outcome, salience_score, created_at)
    VALUES (?, ?, ?, '2026-12-08', '2026-12-08', ?, ?, ?, ?, ?, 'resolved', 4, ?)
  `);
  insEp.run('ep_dm_u1', 'dm', 'u1', now, now, 'DM', 'u1 私聊事件', 'u1 私聊 事件', now);
  insEp.run('ep_g1_u1', 'group', 'g1', now, now, 'G1-U1', 'u1 在 g1 排障', 'u1 g1 排障', now);
  insEp.run('ep_g1_other', 'group', 'g1', now, now, 'G1-Other', 'u2 在 g1 聊天', 'u2 g1 聊天', now);
  insEp.run('ep_g2_u1', 'group', 'g2', now, now, 'G2-U1', 'u1 在 g2 讨论', 'u1 g2 讨论', now);

  const insPart = db.prepare('INSERT INTO episode_participants(episode_id, user_id) VALUES (?, ?)');
  insPart.run('ep_g1_u1', 'u1');
  insPart.run('ep_g1_other', 'u2');
  insPart.run('ep_g2_u1', 'u1');

  // Semantic memories:
  const insSem = db.prepare(`
    INSERT INTO semantic_memories(id, scope_type, chat_id, subject_id, category, sub_category,
      content, content_segmented, status, created_at, last_supported_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  // u1 DM profile (identity, personal_fact, preference) + DM domain_fact + tentative
  insSem.run('sm_dm_id', 'dm', 'u1', 'u1', 'user_profile', 'identity', '后端架构师', '后端 架构师', 'confirmed', now, now, now);
  insSem.run('sm_dm_fact', 'dm', 'u1', 'u1', 'user_profile', 'personal_fact', '住址在杭州', '住址 杭州', 'confirmed', now, now, now);
  insSem.run('sm_dm_pref', 'dm', 'u1', 'u1', 'user_profile', 'preference', '偏爱 Rust', '偏爱 rust', 'confirmed', now, now, now);
  insSem.run('sm_dm_domain', 'dm', 'u1', null, 'domain_fact', null, '私聊项目密码规范', '私聊 项目 规范', 'confirmed', now, now, now);
  insSem.run('sm_dm_tent', 'dm', 'u1', 'u1', 'user_profile', 'preference', '疑似讨厌加班', '疑似 讨厌 加班', 'tentative', now, now, now);

  // g1 memories: u1 group_member, u2 group_member, g1 group_context
  insSem.run('sm_g1_u1', 'group_member', 'g1', 'u1', 'user_profile', 'identity', 'g1 运维负责人', 'g1 运维 负责人', 'confirmed', now, now, now);
  insSem.run('sm_g1_u2', 'group_member', 'g1', 'u2', 'user_profile', 'identity', 'g1 测试同学', 'g1 测试 同学', 'confirmed', now, now, now);
  insSem.run('sm_g1_ctx', 'group', 'g1', null, 'group_context', null, 'g1 是研发群', 'g1 研发群', 'confirmed', now, now, now);

  // g2 memories: u1 group_member
  insSem.run('sm_g2_u1', 'group_member', 'g2', 'u1', 'user_profile', 'preference', 'g2 喜欢打羽毛球', 'g2 羽毛球', 'confirmed', now, now, now);
}

test('three-tier scope isolation, Group->DM sync toggles, cross-scene grants and single-item exclusions', () => {
  const dir = tempDir();
  const db = openMemoryDb(dir, 'NORMAL');
  try {
    const now = Date.now();
    seedFixtures(db, now);

    const authority = new AccessAuthority();
    let policyChanges = 0;
    const access = authority.forBot({
      bot,
      db,
      onPolicyChange: () => { policyChanges++; },
    });
    const dmU1 = authority.issue(bot, {
      requesterId: 'u1', role: 'user', capabilities: ['read_memory', 'write_governance'], messageType: 'private', chatId: 'u1',
    });
    const dmU1ReadOnly = authority.issue(bot, {
      requesterId: 'u1', role: 'user', capabilities: ['read_memory'], messageType: 'private', chatId: 'u1',
    });
    const grpG1 = authority.issue(bot, {
      requesterId: 'u2', role: 'user', capabilities: ['read_memory', 'write_governance'], messageType: 'group', chatId: 'g1',
    });
    const grpG2 = authority.issue(bot, {
      requesterId: 'u2', role: 'user', capabilities: ['read_memory'], messageType: 'group', chatId: 'g2',
    });

    const queryEps = (ctx) => {
      const pred = access.episodesWhere(ctx, 'e');
      return db.prepare(`SELECT e.id FROM episodes e WHERE ${pred.sql} ORDER BY e.id`).pluck().all(...pred.params);
    };
    const querySems = (ctx) => {
      const pred = access.semanticsWhere(ctx, { alias: 's' });
      return db.prepare(`SELECT s.id FROM semantic_memories s WHERE ${pred.sql} ORDER BY s.id`).pluck().all(...pred.params);
    };

    // 1. Default Group -> DM sync is ON: u1 DM sees own DM + participated group episodes (NOT ep_g1_other)
    assert.deepEqual(access.listGroupDmSync(dmU1), { defaultEnabled: true, overrides: [] });
    assert.deepEqual(queryEps(dmU1), ['ep_dm_u1', 'ep_g1_u1', 'ep_g2_u1']);
    // u1 DM sees own DM confirmed + own group_member in g1 & g2; NEVER tentative, NEVER u2's profile, NEVER g1 group_context
    assert.deepEqual(querySems(dmU1), ['sm_dm_domain', 'sm_dm_fact', 'sm_dm_id', 'sm_dm_pref', 'sm_g1_u1', 'sm_g2_u1']);

    // 2. Disable sync for g2 specifically -> g2 disappears from u1 DM, g1 stays, policy epoch bumps
    access.setGroupDmSync(dmU1, 'g2', false, now);
    assert.equal(policyChanges, 1);
    assert.deepEqual(queryEps(dmU1), ['ep_dm_u1', 'ep_g1_u1']);
    assert.deepEqual(querySems(dmU1), ['sm_dm_domain', 'sm_dm_fact', 'sm_dm_id', 'sm_dm_pref', 'sm_g1_u1']);

    // 3. Disable global '*' sync, override g2 to ON -> only g2 syncs, g1 stops
    access.setGroupDmSync(dmU1, '*', false, now);
    access.setGroupDmSync(dmU1, 'g2', true, now);
    assert.equal(policyChanges, 3);
    assert.deepEqual(queryEps(dmU1), ['ep_dm_u1', 'ep_g2_u1']);
    assert.deepEqual(querySems(dmU1), ['sm_dm_domain', 'sm_dm_fact', 'sm_dm_id', 'sm_dm_pref', 'sm_g2_u1']);

    // 4. Group isolation by default: g1 sees only g1 episodes and g1 semantics
    assert.deepEqual(queryEps(grpG1), ['ep_g1_other', 'ep_g1_u1']);
    assert.deepEqual(querySems(grpG1), ['sm_g1_ctx', 'sm_g1_u1', 'sm_g1_u2']);
    assert.deepEqual(querySems(grpG2), ['sm_g2_u1']);

    // 5. Cross-scene grant: u1 grants DM identity + preference to ALL groups ('*')
    const gId = access.addScopeGrant(dmU1, {
      sourceScopeType: 'dm', subCategory: 'identity', targetGroupId: '*', createdAt: now,
    });
    access.addScopeGrant(dmU1, {
      sourceScopeType: 'dm', subCategory: 'preference', targetGroupId: '*', createdAt: now,
    });
    assert.equal(policyChanges, 5);
    // Idempotent duplicate grant does not bump policyChanges
    access.addScopeGrant(dmU1, {
      sourceScopeType: 'dm', subCategory: 'preference', targetGroupId: '*', createdAt: now,
    });
    assert.equal(policyChanges, 5);
    // Both g1 and g2 now see sm_dm_id & sm_dm_pref, but NEVER sm_dm_fact (personal_fact) or sm_dm_domain or sm_dm_tent
    assert.deepEqual(querySems(grpG1), ['sm_dm_id', 'sm_dm_pref', 'sm_g1_ctx', 'sm_g1_u1', 'sm_g1_u2']);
    assert.deepEqual(querySems(grpG2), ['sm_dm_id', 'sm_dm_pref', 'sm_g2_u1']);

    // 6. Single-item exclusion overrides grant for g1 specifically
    assert.equal(access.excludeSemantic(dmU1, 'sm_dm_pref', 'g1', now), true);
    assert.equal(policyChanges, 6);
    assert.deepEqual(querySems(grpG1), ['sm_dm_id', 'sm_g1_ctx', 'sm_g1_u1', 'sm_g1_u2']);
    assert.deepEqual(querySems(grpG2), ['sm_dm_id', 'sm_dm_pref', 'sm_g2_u1']);

    // 7. Revoking grant immediately removes access
    assert.equal(access.removeScopeGrant(dmU1, gId.id), true);
    assert.equal(policyChanges, 7);
    assert.deepEqual(querySems(grpG1), ['sm_g1_ctx', 'sm_g1_u1', 'sm_g1_u2']);
    assert.deepEqual(querySems(grpG2), ['sm_dm_pref', 'sm_g2_u1']);

    // 8. Policy writes reject group contexts and read-only DM contexts
    assert.throws(() => access.setGroupDmSync(grpG1, 'g2', false, now), AccessDeniedError);
    assert.throws(() => access.setGroupDmSync(dmU1ReadOnly, 'g2', false, now), AccessDeniedError);

    // 9. Current-group pause blocks SQL predicates, isChatReadable, and source visibility checker
    const checkG1Source = access.createSourceVisibilityChecker(grpG1);
    assert.equal(access.isChatReadable(grpG1), true);
    assert.equal(checkG1Source('episode', 'ep_g1_u1', now), true);
    assert.equal(checkG1Source('semantic', 'sm_g1_ctx', now), true);

    db.prepare(`
      INSERT INTO chat_governance(scope, chat_id, collect_enabled, updated_at)
      VALUES ('group', 'g1', 0, ?)
    `).run(now);
    assert.equal(access.isChatReadable(grpG1), false);
    assert.deepEqual(queryEps(grpG1), []);
    assert.deepEqual(querySems(grpG1), []);
    assert.equal(checkG1Source('episode', 'ep_g1_u1', now), false);
    assert.equal(checkG1Source('semantic', 'sm_g1_ctx', now), false);

    // 10. Forged AccessContext is rejected
    const forged = { ...dmU1 };
    assert.throws(() => access.semanticsWhere(forged), AccessDeniedError);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
