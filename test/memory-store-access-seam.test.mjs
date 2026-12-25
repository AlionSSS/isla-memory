import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AccessAuthority } from '../dist/common/access.js';
import { openMemoryDb } from '../dist/storage/db.js';
import { createMemoryStore } from '../dist/storage/memory-store.js';

const BOT = Object.freeze({ botId: 'qq_10000', platform: 'qq', accountId: '10000' });

function makeEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'isla-seam-'));
  const db = openMemoryDb(dir, 'NORMAL');
  const authority = new AccessAuthority();
  const events = { epoch: 0, revoked: [], vectors: 0, policy: 0 };
  const store = createMemoryStore(db, {
    onEpochDirty: () => { events.epoch += 1; },
    onSourceRevoked: (kind, id) => { events.revoked.push(`${kind}:${id}`); },
    onVectorsDirty: () => { events.vectors += 1; },
  });
  const access = authority.forBot({
    bot: BOT,
    db,
    onPolicyChange: () => { events.policy += 1; },
  });
  const close = () => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { db, authority, store, access, events, close };
}

test('MemoryStore.createManualSemantic enforces scope & facet guardrails and fires hooks', () => {
  const { store, events, close } = makeEnv();
  try {
    assert.throws(
      () => store.createManualSemantic({
        scopeType: 'group_member',
        chatId: 'g1',
        subjectId: 'u1',
        category: 'domain_fact',
        content: 'should reject domain_fact in group_member',
        evidenceDay: '2026-12-23',
      }),
      /Invalid semantic scope/,
    );

    assert.throws(
      () => store.createManualSemantic({
        scopeType: 'dm',
        chatId: 'u1',
        subjectId: 'u1',
        category: 'user_profile',
        subCategory: 'identity',
        facet: 'group_role',
        content: 'group_role not allowed in dm',
        evidenceDay: '2026-12-23',
      }),
      /group_role/,
    );

    const created = store.createManualSemantic({
      scopeType: 'dm',
      chatId: 'u1',
      category: 'user_profile',
      subCategory: 'identity',
      facet: 'alias',
      content: '常用昵称阿明',
      evidenceDay: '2026-12-23',
      now: 1_700_000_000_000,
    });
    assert.equal(created.subjectId, 'u1');
    assert.equal(created.facet, 'alias');
    assert.equal(created.lastSupportedAt, 1_700_000_000_000);
    assert.equal(created.editedAt, 1_700_000_000_000);
    assert.equal(events.epoch, 1);
    assert.equal(events.vectors, 1);
  } finally {
    close();
  }
});

test('MemoryStore.editSemantic and updateManualProfile update lastSupportedAt, clear transient TTL, and revoke sources', () => {
  const { store, events, close } = makeEnv();
  try {
    const t0 = 1_700_000_000_000;
    const t1 = t0 + 60_000;
    const t2 = t1 + 60_000;

    const inserted = store.insertSemantic({
      scopeType: 'dm',
      chatId: 'u1',
      subjectId: 'u1',
      category: 'user_profile',
      subCategory: 'personal_fact',
      content: '这周在出差',
      certainty: 'explicit',
      temporalType: 'transient',
      validUntil: t0 + 86_400_000,
      episodeIds: [],
      now: t0,
    });
    assert.equal(inserted.applied, true);

    const edited = store.editSemantic(inserted.id, '常驻上海', t1);
    assert.ok(edited);
    assert.equal(edited.content, '常驻上海');
    assert.equal(edited.temporalType, 'permanent');
    assert.equal(edited.validUntil, null);
    assert.equal(edited.lastSupportedAt, t1);
    assert.equal(edited.editedAt, t1);
    assert.deepEqual(events.revoked, [`semantic:${inserted.id}`]);
    assert.equal(events.vectors, 1);

    const updated = store.updateManualProfile(inserted.id, 'u1', '常驻北京', t2);
    assert.equal(updated, true);
    const afterUserEdit = store.getSemanticRecord(inserted.id);
    assert.equal(afterUserEdit?.lastSupportedAt, t2);
    assert.equal(events.vectors, 2);
    assert.deepEqual(events.revoked, [`semantic:${inserted.id}`, `semantic:${inserted.id}`]);
  } finally {
    close();
  }
});

test('MemoryStore.resolveSemantic confirms tentative and allows operator expiry on edited records with revocation', () => {
  const { store, events, close } = makeEnv();
  try {
    const t0 = 1_700_000_000_000;
    const tent = store.insertSemantic({
      scopeType: 'dm',
      chatId: 'u1',
      subjectId: 'u1',
      category: 'user_profile',
      subCategory: 'preference',
      content: '喜欢拿铁',
      certainty: 'inferred',
      temporalType: 'permanent',
      validUntil: null,
      episodeIds: [],
      now: t0,
    });
    assert.equal(tent.applied, true);
    assert.equal(tent.status, 'tentative');

    const confirmed = store.resolveSemantic(tent.id, 'confirm', t0 + 1000);
    assert.equal(confirmed?.status, 'confirmed');
    assert.equal(confirmed?.tentativeExpiresAt, null);
    assert.equal(events.vectors, 1);

    // Operator-edited record should still be expirable via operator resolveSemantic and revoke its source.
    store.editSemantic(tent.id, '非常喜欢拿铁', t0 + 2000);
    events.revoked.length = 0;
    const expired = store.resolveSemantic(tent.id, 'expire', t0 + 3000);
    assert.equal(expired?.status, 'expired');
    assert.deepEqual(events.revoked, [`semantic:${tent.id}`]);
  } finally {
    close();
  }
});

test('BotAccess.operator enforces governance_epoch bump, scope_grant dedup, and validation', () => {
  const { db, access, events, close } = makeEnv();
  try {
    access.operator.setChatPolicy('group', 'g1', false, 1000);
    const epoch1 = db.prepare("SELECT governance_epoch FROM chat_governance WHERE scope = 'group' AND chat_id = 'g1'").pluck().get();
    access.operator.setChatPolicy('group', 'g1', true, 2000);
    const epoch2 = db.prepare("SELECT governance_epoch FROM chat_governance WHERE scope = 'group' AND chat_id = 'g1'").pluck().get();
    assert.equal(epoch2, epoch1 + 1);
    assert.equal(events.policy, 2);

    assert.throws(
      () => access.operator.addScopeGrant('u1', {
        sourceScopeType: 'group_member',
        sourceGroupId: null,
        subCategory: 'identity',
        targetGroupId: 'g2',
      }),
      /sourceGroupId/,
    );

    const gA = access.operator.addScopeGrant('u1', {
      sourceScopeType: 'dm',
      subCategory: 'identity',
      targetGroupId: 'g2',
    });
    const gB = access.operator.addScopeGrant('u1', {
      sourceScopeType: 'dm',
      subCategory: 'identity',
      targetGroupId: 'g2',
    });
    assert.equal(gA.id, gB.id);

    assert.equal(access.operator.setSemanticExclusion('sm_missing', 'g2', true), false);
  } finally {
    close();
  }
});

test('BotAccess.explainFilteredSemantics matches visibleSemanticsWhere without user_opt_out false positives', () => {
  const { authority, store, access, close } = makeEnv();
  try {
    const now = 1_700_000_000_000;
    const groupCtx = authority.issue(BOT, {
      requesterId: 'u1',
      role: 'user',
      capabilities: ['read_memory'],
      messageType: 'group',
      chatId: 'g1',
    });
    const dmCtx = authority.issue(BOT, {
      requesterId: 'u1',
      role: 'user',
      capabilities: ['read_memory'],
      messageType: 'private',
      chatId: 'u1',
    });

    // 1. Confirmed local group memory where user opted out of future collection: NOT filtered out by visibility.
    const optedOutVisible = store.createManualSemantic({
      scopeType: 'group_member',
      chatId: 'g1',
      subjectId: 'u1',
      category: 'user_profile',
      subCategory: 'preference',
      content: '喜欢抹茶咖啡',
      evidenceDay: '2026-12-23',
      now,
    });
    access.operator.setUserOptOut('u1', true, now);

    // 2. Ungranted DM memory should surface as cross_scope_ungranted in group g1.
    const ungrantedDm = store.createManualSemantic({
      scopeType: 'dm',
      chatId: 'u1',
      subjectId: 'u1',
      category: 'user_profile',
      subCategory: 'preference',
      content: '私聊里的咖啡偏好',
      evidenceDay: '2026-12-23',
      now,
    });

    // 3. Paused source group g2 memory should surface as chat_paused in DM.
    const pausedGroupMem = store.createManualSemantic({
      scopeType: 'group_member',
      chatId: 'g2',
      subjectId: 'u1',
      category: 'user_profile',
      subCategory: 'preference',
      content: '群2里的咖啡讨论',
      evidenceDay: '2026-12-23',
      now,
    });
    access.operator.setChatPolicy('group', 'g2', false, now);

    // 4. DM-sync disabled group g3 memory should surface as cross_scope_ungranted in DM.
    const syncOffGroupMem = store.createManualSemantic({
      scopeType: 'group_member',
      chatId: 'g3',
      subjectId: 'u1',
      category: 'user_profile',
      subCategory: 'preference',
      content: '群3里的咖啡讨论',
      evidenceDay: '2026-12-23',
      now,
    });
    access.operator.setGroupDmSync('u1', 'g3', false, now);

    const groupExplained = access.explainFilteredSemantics(groupCtx, {
      keywords: ['咖啡'],
      now,
      visibleIds: new Set([optedOutVisible.id]),
    });
    assert.equal(groupExplained.some((r) => r.id === optedOutVisible.id), false);
    assert.equal(groupExplained.find((r) => r.id === ungrantedDm.id)?.reason, 'cross_scope_ungranted');

    const dmExplained = access.explainFilteredSemantics(dmCtx, {
      keywords: ['咖啡'],
      now,
      visibleIds: new Set([ungrantedDm.id, optedOutVisible.id]),
    });
    assert.equal(dmExplained.find((r) => r.id === pausedGroupMem.id)?.reason, 'chat_paused');
    assert.equal(dmExplained.find((r) => r.id === syncOffGroupMem.id)?.reason, 'cross_scope_ungranted');
  } finally {
    close();
  }
});
