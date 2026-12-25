import type { Scope, SemanticRecord, UserProfileSubCategory } from '../../types.js';
import type { GroupContextOverview, UserProfileOverview } from '../../webui/admin-contract.js';
import type { EngineInternals } from '../engine.js';

export function getUserProfileOverview(internals: EngineInternals, userId: string): UserProfileOverview {
  const { db } = internals;
  const displayName =
    db
      .prepare<[string], string>(
        'SELECT display_name FROM chat_members WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1',
      )
      .pluck()
      .get(userId) ?? userId;

  const items = db
    .prepare<[string], SemanticRecord & { chatTitle: string | null }>(`
      SELECT s.id, s.scope_type AS scopeType, s.chat_id AS chatId, s.subject_id AS subjectId,
        s.category, s.sub_category AS subCategory, s.facet, s.content, s.status, s.origin,
        s.temporal_type AS temporalType, s.valid_until AS validUntil,
        s.evidence_count AS evidenceCount, s.last_evidence_day AS lastEvidenceDay,
        s.tentative_expires_at AS tentativeExpiresAt, s.predecessor_id AS predecessorId,
        s.superseded_by AS supersededBy, s.recall_count AS recallCount,
        s.created_at AS createdAt, s.last_supported_at AS lastSupportedAt,
        s.edited_at AS editedAt, s.updated_at AS updatedAt,
        ct.title AS chatTitle
      FROM semantic_memories s
      LEFT JOIN chat_titles ct ON s.scope_type = 'group_member' AND ct.group_id = s.chat_id
      WHERE s.deleted = 0 AND s.subject_id = ? AND s.category = 'user_profile'
      ORDER BY s.last_supported_at DESC
    `)
    .all(userId);

  const dmSync = db
    .prepare<[string], { groupId: string; enabled: number; updatedAt: number }>(`
      SELECT group_id AS groupId, enabled, updated_at AS updatedAt
      FROM member_dm_sync WHERE user_id = ? ORDER BY group_id ASC
    `)
    .all(userId)
    .map((r) => ({ ...r, enabled: r.enabled === 1 }));

  const scopeGrants = db
    .prepare<
      [string],
      {
        id: string;
        sourceScopeType: 'dm' | 'group_member';
        sourceGroupId: string | null;
        subCategory: '*' | UserProfileSubCategory;
        targetGroupId: string;
        createdAt: number;
      }
    >(`
      SELECT id, source_scope_type AS sourceScopeType, source_group_id AS sourceGroupId,
        sub_category AS subCategory, target_group_id AS targetGroupId, created_at AS createdAt
      FROM scope_grants WHERE owner_user_id = ? ORDER BY created_at DESC
    `)
    .all(userId);

  const exclusions = db
    .prepare<
      [string],
      {
        semanticId: string;
        targetGroupId: string;
        content: string;
        createdAt: number;
      }
    >(`
      SELECT se.semantic_id AS semanticId, se.target_group_id AS targetGroupId,
        sm.content, se.created_at AS createdAt
      FROM semantic_exclusions se
      JOIN semantic_memories sm ON sm.id = se.semantic_id
      WHERE sm.subject_id = ? AND sm.deleted = 0
      ORDER BY se.created_at DESC
    `)
    .all(userId);

  const paused =
    (db.prepare<[string], number>('SELECT paused FROM user_opt_out WHERE user_id = ?').pluck().get(userId) ?? 0) === 1;

  const groupScopesMap = new Map<
    string,
    { groupId: string; name: string | null; itemCount: number; lastSupportedAt: number }
  >();
  for (const item of items) {
    if (item.scopeType !== 'group_member' || item.status !== 'confirmed') continue;
    const prev = groupScopesMap.get(item.chatId);
    if (prev) {
      prev.itemCount += 1;
      if (item.lastSupportedAt > prev.lastSupportedAt) prev.lastSupportedAt = item.lastSupportedAt;
    } else {
      groupScopesMap.set(item.chatId, {
        groupId: item.chatId,
        name: item.chatTitle,
        itemCount: 1,
        lastSupportedAt: item.lastSupportedAt,
      });
    }
  }

  return {
    userId,
    displayName,
    paused,
    items,
    groupScopes: [...groupScopesMap.values()].sort((a, b) => b.lastSupportedAt - a.lastSupportedAt),
    dmSync,
    scopeGrants,
    exclusions,
  };
}

export function getGroupContextOverview(internals: EngineInternals, groupId: string): GroupContextOverview {
  const { db } = internals;
  const title =
    db.prepare<[string], string>('SELECT title FROM chat_titles WHERE group_id = ?').pluck().get(groupId) ?? null;
  const collectEnabled =
    (db
      .prepare<[string], number>("SELECT collect_enabled FROM chat_governance WHERE scope = 'group' AND chat_id = ?")
      .pluck()
      .get(groupId) ?? 1) === 1;

  const items = db
    .prepare<[string], SemanticRecord>(`
      SELECT id, scope_type AS scopeType, chat_id AS chatId, subject_id AS subjectId,
        category, sub_category AS subCategory, facet, content, status, origin,
        temporal_type AS temporalType, valid_until AS validUntil,
        evidence_count AS evidenceCount, last_evidence_day AS lastEvidenceDay,
        tentative_expires_at AS tentativeExpiresAt, predecessor_id AS predecessorId,
        superseded_by AS supersededBy, recall_count AS recallCount,
        created_at AS createdAt, last_supported_at AS lastSupportedAt,
        edited_at AS editedAt, updated_at AS updatedAt
      FROM semantic_memories
      WHERE deleted = 0 AND scope_type = 'group' AND chat_id = ?
      ORDER BY last_supported_at DESC
    `)
    .all(groupId);

  const members = db
    .prepare<[string], { userId: string; displayName: string; updatedAt: number; profileCount: number }>(`
      SELECT cm.user_id AS userId, cm.display_name AS displayName, cm.updated_at AS updatedAt,
        (SELECT count(*) FROM semantic_memories s
         WHERE s.deleted = 0 AND s.scope_type = 'group_member' AND s.chat_id = cm.chat_id
           AND s.subject_id = cm.user_id AND s.status = 'confirmed') AS profileCount
      FROM chat_members cm
      WHERE cm.scope = 'group' AND cm.chat_id = ?
      ORDER BY profileCount DESC, cm.updated_at DESC
      LIMIT 100
    `)
    .all(groupId);

  return { groupId, title, collectEnabled, items, members };
}

export function setAdminGroupDmSync(internals: EngineInternals, userId: string, groupId: string, enabled: boolean) {
  internals.access.operator.setGroupDmSync(userId, groupId, enabled);
}

export function addAdminScopeGrant(
  internals: EngineInternals,
  input: {
    readonly userId: string;
    readonly sourceScopeType: 'dm' | 'group_member';
    readonly sourceGroupId?: string | null;
    readonly subCategory: '*' | UserProfileSubCategory;
    readonly targetGroupId: string;
  },
) {
  const grant = internals.access.operator.addScopeGrant(input.userId, {
    sourceScopeType: input.sourceScopeType,
    sourceGroupId: input.sourceGroupId ?? null,
    subCategory: input.subCategory,
    targetGroupId: input.targetGroupId,
  });
  return { ...grant, userId: grant.ownerUserId };
}

export function removeAdminScopeGrant(internals: EngineInternals, grantId: string) {
  return { removed: internals.access.operator.removeScopeGrant(grantId) };
}

export function setAdminSemanticExclusion(
  internals: EngineInternals,
  semanticId: string,
  targetGroupId: string,
  excluded: boolean,
) {
  return { changed: internals.access.operator.setSemanticExclusion(semanticId, targetGroupId, excluded) };
}

export function setAdminUserOptOut(internals: EngineInternals, userId: string, paused: boolean) {
  internals.access.operator.setUserOptOut(userId, paused);
}

export function setAdminChatPolicy(internals: EngineInternals, scope: Scope, chatId: string, collectEnabled: boolean) {
  internals.access.operator.setChatPolicy(scope, chatId, collectEnabled);
}
