import type Database from 'better-sqlite3';
import { AccessDeniedError } from '../common/access.js';
import type { BotAccess } from '../common/access.js';
import { id } from '../common/identity.js';
import { requiredText, resultLimit } from '../common/text.js';
import { defaultTimeZone, formatLocalDate } from '../common/time-format.js';
import type { createInvalidation } from '../storage/invalidation.js';
import type { MemoryStore } from '../storage/memory-store.js';
import type {
  AccessCapability,
  AccessContext,
  ExtractionHealth,
  GroupDmSyncOverview,
  IMemoryAdminAPI,
  ManagedUserProfile,
  MemoryCoreConfig,
  MemorySourceInspection,
  RawEpisode,
  UserProfileSubCategory,
} from '../types.js';

const VALID_SUB_CATEGORIES = new Set<UserProfileSubCategory>(['identity', 'personal_fact', 'preference']);

interface ProfileListRow {
  readonly id: string;
  readonly scopeType: 'dm' | 'group_member';
  readonly chatId: string;
  readonly subCategory: UserProfileSubCategory;
  readonly content: string;
  readonly origin: 'auto' | 'manual';
  readonly lastSupportedAt: number;
  readonly editedAt: number | null;
}

export function createAdmin(params: {
  readonly db: Database.Database;
  readonly store: MemoryStore;
  readonly access: BotAccess;
  readonly touch: () => void;
  readonly invalidation: ReturnType<typeof createInvalidation>;
  readonly getConfig: () => MemoryCoreConfig;
  readonly sweepRaw: () => void;
}): IMemoryAdminAPI {
  const { db, store, access, touch, invalidation, getConfig, sweepRaw } = params;

  const cursorHealth = db.prepare<[string, string], { pendingRows: number; skippedCount: number; lastExtractAt: number }>(`SELECT
    (SELECT count(*) FROM raw_episodes r WHERE r.scope = c.scope AND r.chat_id = c.chat_id
      AND r.recalled = 0 AND r.rowid > c.last_extracted_rowid) AS pendingRows,
    c.skipped_count AS skippedCount, c.last_extract_at AS lastExtractAt
    FROM extraction_cursors c WHERE c.scope = ? AND c.chat_id = ?`);

  const countPendingEpisodes = db.prepare<[string, string], number>(`
    SELECT count(*) FROM episodes
    WHERE deleted = 0 AND scope_type = ? AND chat_id = ? AND semantic_processed = 0 AND salience_score >= 3
  `).pluck();

  const countTentativeSemantics = db.prepare<[string, string, string], number>(`
    SELECT count(*) FROM semantic_memories
    WHERE deleted = 0 AND status = 'tentative' AND chat_id = ?
      AND ((? = 'dm' AND scope_type = 'dm') OR (? = 'group' AND scope_type IN ('group', 'group_member')))
  `).pluck();

  function authorize(ctx: AccessContext, capability: AccessCapability, privateOnly = false): void {
    touch();
    access.authorize(ctx, capability, privateOnly ? { privateOnly: true } : undefined);
  }

  function validateConcreteGroupId(value: string, label: string): string {
    const clean = id(value, label);
    if (clean === '*' || clean === 'dm') {
      throw new TypeError(`${label} cannot be "*" or "dm"`);
    }
    return clean;
  }

  const api: IMemoryAdminAPI = {
    async listMyProfiles(ctx, options = {}) {
      authorize(ctx, 'read_memory');
      const limit = resultLimit(options.limit, 20);
      const offset = options.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError('offset must be a non-negative integer');

      const now = Date.now();
      const predicates = [
        `subject_id = ?`,
        `category = 'user_profile'`,
        `deleted = 0`,
        `status = 'confirmed'`,
        `(valid_until IS NULL OR valid_until > ?)`,
      ];
      const values: (string | number)[] = [ctx.requesterId, now];

      if (ctx.messageType === 'group') {
        // Group view only exposes the requester's own profile entries belonging to this group.
        predicates.push(`scope_type = 'group_member'`, `chat_id = ?`);
        values.push(ctx.chatId);
      } else {
        if (options.scopeType !== undefined) {
          if (options.scopeType !== 'dm' && options.scopeType !== 'group_member') {
            throw new TypeError('scopeType must be "dm" or "group_member"');
          }
          predicates.push('scope_type = ?');
          values.push(options.scopeType);
        }
        if (options.groupId !== undefined) {
          predicates.push(`scope_type = 'group_member'`, `chat_id = ?`);
          values.push(validateConcreteGroupId(options.groupId, 'groupId'));
        }
      }

      const rows = db.prepare<(string | number)[], ProfileListRow>(`
        SELECT id, scope_type AS scopeType, chat_id AS chatId, sub_category AS subCategory,
          content, origin, last_supported_at AS lastSupportedAt, edited_at AS editedAt
        FROM semantic_memories
        WHERE ${predicates.join(' AND ')}
        ORDER BY last_supported_at DESC, rowid DESC
        LIMIT ? OFFSET ?
      `).all(...values, limit + 1, offset);

      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const exMap = ctx.messageType === 'private' && page.length > 0
        ? access.listSemanticExclusions(page.map((r) => r.id))
        : new Map<string, string[]>();

      const items: ManagedUserProfile[] = page.map((row) => ({
        ...row,
        exclusions: exMap.get(row.id) ?? [],
      }));
      return { items, hasMore };
    },

    async addManualProfile(ctx, input) {
      authorize(ctx, 'write_governance', true);
      if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        throw new TypeError('Invalid manual profile input');
      }
      if (!VALID_SUB_CATEGORIES.has(input.subCategory)) {
        throw new TypeError('subCategory must be identity, personal_fact, or preference');
      }
      const content = requiredText(input.content, 500, 'content');
      const scopeType = input.groupId !== undefined ? 'group_member' : 'dm';
      const chatId = input.groupId !== undefined ? validateConcreteGroupId(input.groupId, 'groupId') : ctx.requesterId;
      const now = Date.now();
      const tz = getConfig().timeZone ?? defaultTimeZone;
      const evidenceDay = formatLocalDate(now, tz);
      const { id: newId } = store.insertManualProfile({
        scopeType,
        chatId,
        subjectId: ctx.requesterId,
        subCategory: input.subCategory,
        content,
        evidenceDay,
        now,
      });

      return {
        id: newId,
        scopeType,
        chatId,
        subCategory: input.subCategory,
        content,
        origin: 'manual',
        lastSupportedAt: now,
        editedAt: now,
        exclusions: [],
      };
    },

    async updateManualProfile(ctx, semanticId, content) {
      authorize(ctx, 'write_governance', true);
      const targetId = id(semanticId, 'semanticId');
      const trimmed = requiredText(content, 500, 'content');
      const updated = store.updateManualProfile(targetId, ctx.requesterId, trimmed, Date.now());
      return { updated };
    },

    async removeProfile(ctx, semanticId) {
      authorize(ctx, 'write_governance', true);
      const targetId = id(semanticId, 'semanticId');
      const now = Date.now();
      const removed = db.transaction(() => {
        if (!store.removeManualProfile(targetId, ctx.requesterId, now)) return false;
        access.clearSemanticExclusions(targetId);
        invalidation.revokeSource('semantic', targetId);
        return true;
      })();
      return { removed };
    },

    async setGroupDmSync(ctx, params) {
      touch();
      access.setGroupDmSync(ctx, params.groupId, params.enabled);
    },

    async listGroupDmSync(ctx): Promise<GroupDmSyncOverview> {
      touch();
      return access.listGroupDmSync(ctx);
    },

    async addScopeGrant(ctx, input) {
      touch();
      return access.addScopeGrant(ctx, input);
    },

    async removeScopeGrant(ctx, grantId) {
      touch();
      return { removed: access.removeScopeGrant(ctx, grantId) };
    },

    async listScopeGrants(ctx) {
      touch();
      return access.listScopeGrants(ctx);
    },

    async excludeSemantic(ctx, params) {
      touch();
      return { updated: access.excludeSemantic(ctx, params.semanticId, params.targetGroupId) };
    },

    async removeSemanticExclusion(ctx, params) {
      touch();
      return { removed: access.removeSemanticExclusion(ctx, params.semanticId, params.targetGroupId) };
    },

    async inspectMemorySource(ctx, targetId, options = {}): Promise<MemorySourceInspection | null> {
      authorize(ctx, 'read_memory');
      const cleanId = id(targetId, 'targetId');
      const includeRaw = options.includeRaw === true;
      if (!access.isChatReadable(ctx)) return null;

      // 1. Check if `targetId` is a visible episode.
      const epVis = access.episodesWhere(ctx, 'e');
      const episode = store.getVisibleEpisode(cleanId, epVis);

      if (episode) {
        access.authorize(ctx, 'read_raw_episode');
        sweepRaw();
        return {
          kind: 'episode',
          episode,
          rawMessages: store.listEpisodeRawMessages(episode.id),
        };
      }

      // 2. Check if `targetId` is a visible, non-expired semantic memory.
      //    In group chats, cross-group inspection is forbidden (only this group's memories
      //    and explicitly shared DM semantics are allowed).
      const semVis = access.semanticsWhere(ctx, { alias: 's', excludeExpiredAt: Date.now() });
      const semRow = store.getVisibleSemantic(cleanId, semVis);

      if (!semRow) return null;
      if (ctx.messageType === 'group' && semRow.scopeType !== 'dm' && semRow.chatId !== ctx.chatId) {
        return null;
      }

      const supportingEpisodes = store.listSemanticSupportingEpisodes(semRow.id, epVis);

      let rawMessages: RawEpisode[] | undefined;
      if (includeRaw) {
        access.authorize(ctx, 'read_raw_episode');
        sweepRaw();
        rawMessages = store.listEpisodesRawMessages(supportingEpisodes.map((e) => e.id));
      }

      return {
        kind: 'semantic',
        semantic: semRow,
        supportingEpisodes,
        ...(rawMessages === undefined ? {} : { rawMessages }),
      };
    },

    async setUserOptOut(ctx, paused) {
      touch();
      access.setUserOptOut(ctx, paused);
    },

    async forgetMemoriesByKeyword(ctx, { keyword, targetUserId }) {
      authorize(ctx, 'write_governance');
      const ownOnly = ctx.messageType === 'private' || ctx.role === 'user';
      const target = targetUserId === undefined ? (ownOnly ? ctx.requesterId : null) : id(targetUserId, 'targetUserId');
      if (ownOnly && target !== ctx.requesterId) throw new AccessDeniedError();
      return invalidation.forget(ctx.messageType, ctx.chatId, target, requiredText(keyword, 256, 'keyword'));
    },

    async setGroupPolicy(ctx, policy) {
      const { collectEnabled } = policy;
      authorize(ctx, 'write_governance');
      if (ctx.messageType !== 'group' || ctx.role === 'user') throw new AccessDeniedError();
      if (collectEnabled === undefined) return;
      access.setGroupPolicy(ctx, collectEnabled);
    },

    async getExtractionHealth(ctx): Promise<ExtractionHealth> {
      authorize(ctx, 'write_governance');
      if (ctx.messageType === 'group' && ctx.role === 'user') throw new AccessDeniedError();
      sweepRaw();
      const base = cursorHealth.get(ctx.messageType, ctx.chatId) ?? { pendingRows: 0, skippedCount: 0, lastExtractAt: 0 };
      const epScope = ctx.messageType === 'private' ? 'dm' : 'group';
      const pendingEpisodes = countPendingEpisodes.get(epScope, ctx.chatId) ?? 0;
      const tentativeSemantics = countTentativeSemantics.get(ctx.chatId, epScope, epScope) ?? 0;
      return {
        ...base,
        pendingEpisodes,
        tentativeSemantics,
      };
    },
  };
  return Object.freeze(api);
}
