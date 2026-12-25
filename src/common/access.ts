import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { id, scope } from './identity.js';
import type {
  AccessCapability,
  AccessContext,
  AccessGrant,
  GroupDmSyncOverview,
  MemoryScopeType,
  ResolvedBotIdentity,
  Scope,
  SemanticCategory,
  UserProfileSubCategory,
} from '../types.js';

export class AccessDeniedError extends Error {
  constructor() {
    super('Access denied');
    this.name = 'AccessDeniedError';
  }
}

export type GrantSourceScope = 'dm' | 'group_member';
export type GrantSubCategory = '*' | UserProfileSubCategory;
export type SourceVisibilityKind = 'episode' | 'semantic' | 'semantic_edge';

export interface SqlPredicate {
  readonly sql: string;
  readonly params: readonly (string | number)[];
}

export interface ScopeGrantInput {
  readonly sourceScopeType: GrantSourceScope;
  readonly sourceGroupId?: string | null;
  readonly subCategory: GrantSubCategory;
  readonly targetGroupId: string;
  readonly createdAt?: number;
}

export interface ScopeGrantRecord {
  readonly id: string;
  readonly ownerUserId: string;
  readonly sourceScopeType: GrantSourceScope;
  readonly sourceGroupId: string | null;
  readonly subCategory: GrantSubCategory;
  readonly targetGroupId: string;
  readonly createdAt: number;
}

export interface SemanticVisibilityOptions {
  readonly alias?: string;
  /** Exclude transient semantic rows whose `valid_until <= excludeExpiredAt`. */
  readonly excludeExpiredAt?: number;
}

export interface VectorVisibilityOptions {
  readonly alias?: string;
  readonly targetTypes?: readonly ('episode' | 'semantic')[];
  readonly excludeExpiredAt?: number;
  readonly categories?: readonly SemanticCategory[];
  readonly episodeDateRange?: { readonly startDate?: string; readonly endDate?: string };
  readonly semanticTimestampRange?: { readonly minTs?: number; readonly maxTs?: number };
}

export interface BotAccessOptions {
  readonly bot: ResolvedBotIdentity;
  readonly db: Database.Database;
  /** Invoked inside policy write transactions when visibility policy state changes. */
  readonly onPolicyChange?: () => void;
}

export type SourceVisibilityChecker = (kind: SourceVisibilityKind, sourceId: string, now: number) => boolean;

export type FilteredSemanticReason =
  | 'tentative_observation'
  | 'expired_transient'
  | 'cross_scope_ungranted'
  | 'excluded'
  | 'chat_paused';

export interface FilteredSemanticExplanation {
  readonly id: string;
  readonly type: 'semantic';
  readonly category: SemanticCategory;
  readonly subCategory: UserProfileSubCategory | null;
  readonly scopeType: MemoryScopeType;
  readonly chatId: string;
  readonly status: string;
  readonly content: string;
  readonly reason: FilteredSemanticReason;
}

export interface ExplainFilteredSemanticsOptions {
  readonly keywords: readonly string[];
  readonly now: number;
  readonly categories?: readonly SemanticCategory[];
  readonly visibleIds: ReadonlySet<string>;
  readonly limit?: number;
}

export interface BotAccessOperator {
  setGroupDmSync(userId: string, groupIdOrStar: string, enabled: boolean, now?: number): void;
  addScopeGrant(userId: string, input: ScopeGrantInput): ScopeGrantRecord;
  removeScopeGrant(grantId: string): boolean;
  setSemanticExclusion(semanticId: string, targetGroupIdOrStar: string, excluded: boolean, now?: number): boolean;
  setUserOptOut(userId: string, paused: boolean, now?: number): void;
  setChatPolicy(chatScope: Scope, chatId: string, collectEnabled: boolean, now?: number): void;
}

export interface BotAccess {
  readonly bot: ResolvedBotIdentity;
  readonly operator: BotAccessOperator;
  authorize(ctx: AccessContext, capability: AccessCapability, options?: { readonly privateOnly?: boolean }): void;
  /** Fast-path check for whether `ctx` is readable (returns `false` for paused groups). */
  isChatReadable(ctx: AccessContext): boolean;
  episodesWhere(ctx: AccessContext, alias?: string): SqlPredicate;
  semanticsWhere(ctx: AccessContext, options?: SemanticVisibilityOptions): SqlPredicate;
  semanticEdgesWhere(ctx: AccessContext, alias?: string): SqlPredicate;
  vectorEntriesWhere(ctx: AccessContext, options?: VectorVisibilityOptions): SqlPredicate;
  /** Predicate matching groups whose member info may penetrate into a private `ctx`. */
  dmSyncedGroupWhere(ctx: AccessContext, groupIdExpr: string): SqlPredicate;
  /** Lazily prepared single-source visibility checker for `episode`, `semantic`, and `semantic_edge`. */
  createSourceVisibilityChecker(ctx: AccessContext): SourceVisibilityChecker;
  /** Explains why candidate semantic memories matching `keywords` were filtered out of `visibleIds`. */
  explainFilteredSemantics(ctx: AccessContext, options: ExplainFilteredSemanticsOptions): FilteredSemanticExplanation[];
  setGroupDmSync(ctx: AccessContext, groupIdOrStar: string, enabled: boolean, now?: number): void;
  listGroupDmSync(ctx: AccessContext): GroupDmSyncOverview;
  addScopeGrant(ctx: AccessContext, input: ScopeGrantInput): ScopeGrantRecord;
  removeScopeGrant(ctx: AccessContext, grantId: string): boolean;
  listScopeGrants(ctx: AccessContext): ScopeGrantRecord[];
  excludeSemantic(ctx: AccessContext, semanticId: string, targetGroupIdOrStar: string, now?: number): boolean;
  removeSemanticExclusion(ctx: AccessContext, semanticId: string, targetGroupIdOrStar: string): boolean;
  listSemanticExclusions(semanticIds: readonly string[]): Map<string, string[]>;
  clearSemanticExclusions(semanticId: string): void;
  setUserOptOut(ctx: AccessContext, paused: boolean, now?: number): void;
  setGroupPolicy(ctx: AccessContext, collectEnabled: boolean, now?: number): void;
}

const capabilities = new Set<AccessCapability>(['read_memory', 'read_raw_episode', 'write_governance']);
const VALID_SUB_CATEGORIES = new Set<UserProfileSubCategory>(['identity', 'personal_fact', 'preference']);

function validateConcreteGroupId(value: string, label: string): string {
  const clean = id(value, label);
  if (clean === '*' || clean === 'dm') {
    throw new TypeError(`${label} cannot be "*" or "dm"`);
  }
  return clean;
}

function validateGroupIdOrStar(value: string, label: string): string {
  if (value === '*') return '*';
  return validateConcreteGroupId(value, label);
}

function validateExclusionTarget(value: string): string {
  if (value === '*' || value === 'dm') return value;
  return validateConcreteGroupId(value, 'targetGroupId');
}

function dmSyncEnabledSql(groupIdExpr: string): string {
  return `COALESCE(
    (SELECT mds.enabled FROM member_dm_sync mds WHERE mds.user_id = ? AND mds.group_id = ${groupIdExpr}),
    (SELECT mds.enabled FROM member_dm_sync mds WHERE mds.user_id = ? AND mds.group_id = '*'),
    1
  ) = 1`;
}

function groupNotPausedSql(groupIdExpr: string): string {
  return `COALESCE(
    (SELECT cg.collect_enabled FROM chat_governance cg WHERE cg.scope = 'group' AND cg.chat_id = ${groupIdExpr}),
    1
  ) = 1`;
}

function visibleEpisodesWhere(ctx: AccessContext, alias = 'e'): SqlPredicate {
  if (ctx.messageType === 'group') {
    return {
      sql: `${alias}.deleted = 0 AND ${alias}.scope_type = 'group' AND ${alias}.chat_id = ? AND ${groupNotPausedSql('?')}`,
      params: [ctx.chatId, ctx.chatId],
    };
  }
  return {
    sql: `${alias}.deleted = 0 AND (
      (${alias}.scope_type = 'dm' AND ${alias}.chat_id = ?)
      OR (
        ${alias}.scope_type = 'group'
        AND EXISTS (
          SELECT 1 FROM episode_participants ep
          WHERE ep.episode_id = ${alias}.id AND ep.user_id = ?
        )
        AND ${dmSyncEnabledSql(`${alias}.chat_id`)}
        AND ${groupNotPausedSql(`${alias}.chat_id`)}
      )
    )`,
    params: [ctx.chatId, ctx.requesterId, ctx.requesterId, ctx.requesterId],
  };
}

function visibleSemanticsWhere(ctx: AccessContext, options: SemanticVisibilityOptions = {}): SqlPredicate {
  const alias = options.alias ?? 's';
  const params: (string | number)[] = [];
  let base = `${alias}.deleted = 0 AND ${alias}.status = 'confirmed'`;
  if (options.excludeExpiredAt !== undefined) {
    base += ` AND (${alias}.valid_until IS NULL OR ${alias}.valid_until > ?)`;
    params.push(options.excludeExpiredAt);
  }

  if (ctx.messageType === 'private') {
    params.push(ctx.chatId, ctx.requesterId, ctx.requesterId, ctx.requesterId);
    return {
      sql: `${base} AND (
        (${alias}.scope_type = 'dm' AND ${alias}.chat_id = ?)
        OR (
          ${alias}.scope_type = 'group_member'
          AND ${alias}.subject_id = ?
          AND ${dmSyncEnabledSql(`${alias}.chat_id`)}
          AND ${groupNotPausedSql(`${alias}.chat_id`)}
          AND NOT EXISTS (
            SELECT 1 FROM semantic_exclusions ex
            WHERE ex.semantic_id = ${alias}.id AND (ex.target_group_id = '*' OR ex.target_group_id = 'dm')
          )
        )
      )`,
      params,
    };
  }

  params.push(ctx.chatId, ctx.chatId, ctx.chatId, ctx.chatId, ctx.chatId);
  return {
    sql: `${base} AND ${groupNotPausedSql('?')} AND (
      (${alias}.scope_type IN ('group', 'group_member') AND ${alias}.chat_id = ?)
      OR (
        ${alias}.category = 'user_profile'
        AND ${alias}.scope_type IN ('dm', 'group_member')
        AND NOT (${alias}.scope_type = 'group_member' AND ${alias}.chat_id = ?)
        AND (${alias}.scope_type = 'dm' OR ${groupNotPausedSql(`${alias}.chat_id`)})
        AND EXISTS (
          SELECT 1 FROM scope_grants sg
          WHERE sg.owner_user_id = ${alias}.subject_id
            AND sg.source_scope_type = ${alias}.scope_type
            AND (sg.source_scope_type = 'dm' OR sg.source_group_id = ${alias}.chat_id)
            AND (sg.sub_category = '*' OR sg.sub_category = ${alias}.sub_category)
            AND (sg.target_group_id = '*' OR sg.target_group_id = ?)
        )
        AND NOT EXISTS (
          SELECT 1 FROM semantic_exclusions ex
          WHERE ex.semantic_id = ${alias}.id
            AND (ex.target_group_id = '*' OR ex.target_group_id = ?)
        )
      )
    )`,
    params,
  };
}

function visibleSemanticEdgesWhere(ctx: AccessContext, alias = 'e'): SqlPredicate {
  if (ctx.messageType === 'group') {
    return {
      sql: `${alias}.deleted = 0 AND ${alias}.status = 'confirmed' AND ${alias}.scope_type = 'group' AND ${alias}.chat_id = ? AND ${groupNotPausedSql('?')}`,
      params: [ctx.chatId, ctx.chatId],
    };
  }
  return {
    sql: `${alias}.deleted = 0 AND ${alias}.status = 'confirmed' AND (
      (${alias}.scope_type = 'dm' AND ${alias}.chat_id = ?)
      OR (
        ${alias}.scope_type = 'group'
        AND (
          EXISTS (SELECT 1 FROM semantic_graph_nodes n WHERE n.id = ${alias}.source_node_id AND n.node_type = 'User' AND n.canonical_key = ?)
          OR EXISTS (SELECT 1 FROM semantic_graph_nodes n WHERE n.id = ${alias}.target_node_id AND n.node_type = 'User' AND n.canonical_key = ?)
        )
        AND ${dmSyncEnabledSql(`${alias}.chat_id`)}
        AND ${groupNotPausedSql(`${alias}.chat_id`)}
      )
    )`,
    params: [ctx.chatId, ctx.requesterId, ctx.requesterId, ctx.requesterId, ctx.requesterId],
  };
}

function visibleVectorEntriesWhere(ctx: AccessContext, options: VectorVisibilityOptions = {}): SqlPredicate {
  const alias = options.alias ?? 've';
  const targetTypes = options.targetTypes ?? ['episode', 'semantic'];
  const includeEpisode = targetTypes.includes('episode');
  const includeSemantic = targetTypes.includes('semantic');

  if (!includeEpisode && !includeSemantic) {
    return { sql: '0 = 1', params: [] };
  }

  const branches: string[] = [];
  const params: (string | number)[] = [];

  if (includeEpisode) {
    const ep = visibleEpisodesWhere(ctx, 'ep_vis');
    const epExtra: string[] = [];
    const epParams: (string | number)[] = [...ep.params];
    if (options.episodeDateRange?.startDate !== undefined) {
      epExtra.push('ep_vis.event_date_end >= ?');
      epParams.push(options.episodeDateRange.startDate);
    }
    if (options.episodeDateRange?.endDate !== undefined) {
      epExtra.push('ep_vis.event_date_start <= ?');
      epParams.push(options.episodeDateRange.endDate);
    }
    const epCond = epExtra.length > 0 ? `(${ep.sql}) AND ${epExtra.join(' AND ')}` : `(${ep.sql})`;
    branches.push(
      `(${alias}.target_type = 'episode' AND EXISTS (SELECT 1 FROM episodes ep_vis WHERE ep_vis.id = ${alias}.target_id AND ${epCond}))`,
    );
    params.push(...epParams);
  }

  if (includeSemantic) {
    const sem = visibleSemanticsWhere(ctx, {
      alias: 'sm_vis',
      ...(options.excludeExpiredAt === undefined ? {} : { excludeExpiredAt: options.excludeExpiredAt }),
    });
    const semExtra: string[] = [];
    const semParams: (string | number)[] = [...sem.params];
    if (options.categories && options.categories.length > 0) {
      semExtra.push('sm_vis.category IN (SELECT value FROM json_each(?))');
      semParams.push(JSON.stringify(options.categories));
    }
    if (options.semanticTimestampRange?.minTs !== undefined) {
      semExtra.push('sm_vis.last_supported_at >= ?');
      semParams.push(options.semanticTimestampRange.minTs);
    }
    if (options.semanticTimestampRange?.maxTs !== undefined) {
      semExtra.push('sm_vis.last_supported_at <= ?');
      semParams.push(options.semanticTimestampRange.maxTs);
    }
    const semCond = semExtra.length > 0 ? `(${sem.sql}) AND ${semExtra.join(' AND ')}` : `(${sem.sql})`;
    branches.push(
      `(${alias}.target_type = 'semantic' AND EXISTS (SELECT 1 FROM semantic_memories sm_vis WHERE sm_vis.id = ${alias}.target_id AND ${semCond}))`,
    );
    params.push(...semParams);
  }

  let sql = `${alias}.active = 1`;
  if (options.excludeExpiredAt !== undefined) {
    sql += ` AND (${alias}.valid_until IS NULL OR ${alias}.valid_until > ?)`;
    params.unshift(options.excludeExpiredAt);
  }
  sql += ` AND (${branches.join(' OR ')})`;
  return { sql, params };
}

export class AccessAuthority {
  readonly #issued = new WeakSet<AccessContext>();

  issue(bot: ResolvedBotIdentity, grant: AccessGrant): AccessContext {
    // Only accept a plain grant object. A custom prototype could leak capabilities or role
    // from the prototype chain (prototype pollution) and silently elevate a caller.
    const proto = Object.getPrototypeOf(grant);
    if (proto !== Object.prototype && proto !== null) throw new AccessDeniedError();
    const requesterId = id(grant.requesterId, 'requesterId');
    const chatId = id(grant.chatId, 'chatId');
    const messageType = scope(grant.messageType);
    const { role } = grant;
    if ((role !== 'user' && role !== 'group_admin' && role !== 'bot_owner') ||
        (messageType === 'private' && (requesterId !== chatId || role === 'group_admin')) ||
        !Array.isArray(grant.capabilities) || [...grant.capabilities].some((item) => !capabilities.has(item))) {
      throw new AccessDeniedError();
    }
    const ctx = Object.freeze({
      bot, requesterId, role, chatId, messageType,
      capabilities: Object.freeze([...grant.capabilities]),
    }) as AccessContext;
    this.#issued.add(ctx);
    return ctx;
  }

  authorize(bot: ResolvedBotIdentity, ctx: AccessContext, capability: AccessCapability): void {
    if (!this.#issued.has(ctx) || bot.botId !== ctx.bot.botId || !ctx.capabilities.includes(capability)) {
      throw new AccessDeniedError();
    }
  }

  forBot(options: BotAccessOptions): BotAccess {
    const { bot, db, onPolicyChange } = options;

    const groupDisabled = db.prepare<[string]>(`
      SELECT 1 FROM chat_governance
      WHERE scope = 'group' AND chat_id = ? AND collect_enabled = 0
    `);

    const upsertDmSync = db.prepare<[string, string, number, number]>(`
      INSERT INTO member_dm_sync(user_id, group_id, enabled, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id, group_id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at
    `);

    const listDmSyncStmt = db.prepare<[string], { groupId: string; enabled: number; updatedAt: number }>(`
      SELECT group_id AS groupId, enabled, updated_at AS updatedAt
      FROM member_dm_sync WHERE user_id = ?
      ORDER BY group_id
    `);

    const findScopeGrant = db.prepare<[string, string, string, string, string], ScopeGrantRecord>(`
      SELECT id, owner_user_id AS ownerUserId, source_scope_type AS sourceScopeType,
        source_group_id AS sourceGroupId, sub_category AS subCategory,
        target_group_id AS targetGroupId, created_at AS createdAt
      FROM scope_grants
      WHERE owner_user_id = ? AND source_scope_type = ? AND coalesce(source_group_id, '') = ?
        AND sub_category = ? AND target_group_id = ?
    `);

    const insertScopeGrant = db.prepare<[string, string, string, string | null, string, string, number]>(`
      INSERT INTO scope_grants(id, owner_user_id, source_scope_type, source_group_id, sub_category, target_group_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    const deleteScopeGrant = db.prepare<[string, string]>(
      'DELETE FROM scope_grants WHERE id = ? AND owner_user_id = ?',
    );

    const deleteScopeGrantById = db.prepare<[string]>(
      'DELETE FROM scope_grants WHERE id = ?',
    );

    const upsertUserOptOut = db.prepare<[string, number, number]>(`
      INSERT INTO user_opt_out(user_id, paused, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET paused = excluded.paused, updated_at = excluded.updated_at
    `);

    const upsertChatPolicy = db.prepare<[Scope, string, number, number]>(`
      INSERT INTO chat_governance(scope, chat_id, collect_enabled, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(scope, chat_id) DO UPDATE SET
        collect_enabled = excluded.collect_enabled,
        governance_epoch = governance_epoch + 1,
        updated_at = excluded.updated_at
    `);

    const findAnyLiveSemantic = db.prepare<[string], { id: string }>(`
      SELECT id FROM semantic_memories WHERE id = ? AND deleted = 0
    `);

    const listScopeGrantsStmt = db.prepare<[string], ScopeGrantRecord>(`
      SELECT id, owner_user_id AS ownerUserId, source_scope_type AS sourceScopeType,
        source_group_id AS sourceGroupId, sub_category AS subCategory,
        target_group_id AS targetGroupId, created_at AS createdAt
      FROM scope_grants
      WHERE owner_user_id = ?
      ORDER BY created_at DESC, id
    `);

    const findOwnedSemantic = db.prepare<[string, string], { id: string }>(`
      SELECT id FROM semantic_memories
      WHERE id = ? AND subject_id = ? AND deleted = 0
    `);

    const findOwnedConfirmedSemantic = db.prepare<[string, string, number], { id: string }>(`
      SELECT id FROM semantic_memories
      WHERE id = ? AND subject_id = ? AND deleted = 0 AND status = 'confirmed'
        AND (valid_until IS NULL OR valid_until > ?)
    `);

    const insertExclusion = db.prepare<[string, string, number]>(`
      INSERT OR IGNORE INTO semantic_exclusions(semantic_id, target_group_id, created_at)
      VALUES (?, ?, ?)
    `);

    const deleteExclusion = db.prepare<[string, string]>(
      'DELETE FROM semantic_exclusions WHERE semantic_id = ? AND target_group_id = ?',
    );

    const exclusionsForIdsStmt = db.prepare<[string], { semanticId: string; targetGroupId: string }>(`
      SELECT semantic_id AS semanticId, target_group_id AS targetGroupId
      FROM semantic_exclusions
      WHERE semantic_id IN (SELECT value FROM json_each(?))
      ORDER BY target_group_id
    `);

    const clearExclusionsStmt = db.prepare<[string]>(
      'DELETE FROM semantic_exclusions WHERE semantic_id = ?',
    );

    const authorizeBot = (
      ctx: AccessContext,
      capability: AccessCapability,
      authOptions?: { readonly privateOnly?: boolean },
    ): void => {
      this.authorize(bot, ctx, capability);
      if (authOptions?.privateOnly && ctx.messageType !== 'private') {
        throw new AccessDeniedError();
      }
    };

    const setGroupDmSyncTx = db.transaction((userId: string, groupIdOrStar: string, enabled: boolean, now: number) => {
      if (typeof enabled !== 'boolean') throw new TypeError('enabled must be boolean');
      const cleanUserId = id(userId, 'userId');
      const cleanGroupId = validateGroupIdOrStar(groupIdOrStar, 'groupId');
      upsertDmSync.run(cleanUserId, cleanGroupId, enabled ? 1 : 0, now);
      onPolicyChange?.();
    });

    const addScopeGrantTx = db.transaction((ownerUserId: string, input: ScopeGrantInput): ScopeGrantRecord => {
      const cleanOwnerId = id(ownerUserId, 'userId');
      if (input.sourceScopeType !== 'dm' && input.sourceScopeType !== 'group_member') {
        throw new TypeError('sourceScopeType must be "dm" or "group_member"');
      }
      if (input.subCategory !== '*' && !VALID_SUB_CATEGORIES.has(input.subCategory)) {
        throw new TypeError('Invalid subCategory');
      }
      const targetGroupId = validateGroupIdOrStar(input.targetGroupId, 'targetGroupId');
      const sourceGroupId = input.sourceScopeType === 'dm'
        ? null
        : validateConcreteGroupId(input.sourceGroupId ?? '', 'sourceGroupId');
      const existing = findScopeGrant.get(
        cleanOwnerId,
        input.sourceScopeType,
        sourceGroupId ?? '',
        input.subCategory,
        targetGroupId,
      );
      if (existing) return existing;

      const grantId = `sg_${randomUUID()}`;
      const createdAt = input.createdAt ?? Date.now();
      insertScopeGrant.run(
        grantId,
        cleanOwnerId,
        input.sourceScopeType,
        sourceGroupId,
        input.subCategory,
        targetGroupId,
        createdAt,
      );
      onPolicyChange?.();
      return {
        id: grantId,
        ownerUserId: cleanOwnerId,
        sourceScopeType: input.sourceScopeType,
        sourceGroupId,
        subCategory: input.subCategory,
        targetGroupId,
        createdAt,
      };
    });

    const removeScopeGrantTx = db.transaction((grantId: string, ownerUserId: string): boolean => {
      const cleanGrantId = id(grantId, 'grantId');
      const result = deleteScopeGrant.run(cleanGrantId, ownerUserId);
      if (result.changes > 0) {
        onPolicyChange?.();
        return true;
      }
      return false;
    });

    const removeScopeGrantOperatorTx = db.transaction((grantId: string): boolean => {
      const cleanGrantId = id(grantId, 'grantId');
      const result = deleteScopeGrantById.run(cleanGrantId);
      if (result.changes > 0) {
        onPolicyChange?.();
        return true;
      }
      return false;
    });

    const excludeSemanticTx = db.transaction((
      ownerUserId: string,
      semanticId: string,
      targetGroupIdOrStar: string,
      now: number,
    ): boolean => {
      const cleanSemanticId = id(semanticId, 'semanticId');
      const cleanTarget = validateExclusionTarget(targetGroupIdOrStar);
      if (!findOwnedConfirmedSemantic.get(cleanSemanticId, ownerUserId, now)) return false;
      const result = insertExclusion.run(cleanSemanticId, cleanTarget, now);
      if (result.changes > 0) onPolicyChange?.();
      return true;
    });

    const removeSemanticExclusionTx = db.transaction((
      ownerUserId: string,
      semanticId: string,
      targetGroupIdOrStar: string,
    ): boolean => {
      const cleanSemanticId = id(semanticId, 'semanticId');
      const cleanTarget = validateExclusionTarget(targetGroupIdOrStar);
      if (!findOwnedSemantic.get(cleanSemanticId, ownerUserId)) return false;
      const result = deleteExclusion.run(cleanSemanticId, cleanTarget);
      if (result.changes > 0) {
        onPolicyChange?.();
        return true;
      }
      return false;
    });

    const setSemanticExclusionOperatorTx = db.transaction((
      semanticId: string,
      targetGroupIdOrStar: string,
      excluded: boolean,
      now: number,
    ): boolean => {
      const cleanSemanticId = id(semanticId, 'semanticId');
      const cleanTarget = validateExclusionTarget(targetGroupIdOrStar);
      if (excluded) {
        if (!findAnyLiveSemantic.get(cleanSemanticId)) return false;
        const result = insertExclusion.run(cleanSemanticId, cleanTarget, now);
        if (result.changes > 0) {
          onPolicyChange?.();
          return true;
        }
        return false;
      }
      const result = deleteExclusion.run(cleanSemanticId, cleanTarget);
      if (result.changes > 0) {
        onPolicyChange?.();
        return true;
      }
      return false;
    });

    const setUserOptOutTx = db.transaction((
      userId: string,
      paused: boolean,
      now: number,
      alwaysAdvanceEpoch: boolean,
    ): void => {
      if (typeof paused !== 'boolean') throw new TypeError('paused must be boolean');
      const cleanUserId = id(userId, 'userId');
      upsertUserOptOut.run(cleanUserId, Number(paused), now);
      if (alwaysAdvanceEpoch || paused) onPolicyChange?.();
    });

    const setChatPolicyTx = db.transaction((
      chatScope: Scope,
      chatId: string,
      collectEnabled: boolean,
      now: number,
    ): void => {
      if (typeof collectEnabled !== 'boolean') throw new TypeError('collectEnabled must be boolean');
      const cleanScope = scope(chatScope);
      const cleanChatId = id(chatId, 'chatId');
      upsertChatPolicy.run(cleanScope, cleanChatId, Number(collectEnabled), now);
      onPolicyChange?.();
    });

    const operator: BotAccessOperator = {
      setGroupDmSync(userId: string, groupIdOrStar: string, enabled: boolean, now = Date.now()): void {
        setGroupDmSyncTx(userId, groupIdOrStar, enabled, now);
      },
      addScopeGrant(userId: string, input: ScopeGrantInput): ScopeGrantRecord {
        return addScopeGrantTx(userId, input);
      },
      removeScopeGrant(grantId: string): boolean {
        return removeScopeGrantOperatorTx(grantId);
      },
      setSemanticExclusion(semanticId: string, targetGroupIdOrStar: string, excluded: boolean, now = Date.now()): boolean {
        return setSemanticExclusionOperatorTx(semanticId, targetGroupIdOrStar, excluded, now);
      },
      setUserOptOut(userId: string, paused: boolean, now = Date.now()): void {
        setUserOptOutTx(userId, paused, now, true);
      },
      setChatPolicy(chatScope: Scope, chatId: string, collectEnabled: boolean, now = Date.now()): void {
        setChatPolicyTx(chatScope, chatId, collectEnabled, now);
      },
    };

    return {
      bot,
      operator,

      authorize: authorizeBot,

      isChatReadable(ctx: AccessContext): boolean {
        authorizeBot(ctx, 'read_memory');
        if (ctx.messageType !== 'group') return true;
        return groupDisabled.get(ctx.chatId) === undefined;
      },

      episodesWhere(ctx: AccessContext, alias?: string): SqlPredicate {
        authorizeBot(ctx, 'read_memory');
        return visibleEpisodesWhere(ctx, alias);
      },

      semanticsWhere(ctx: AccessContext, visOptions?: SemanticVisibilityOptions): SqlPredicate {
        authorizeBot(ctx, 'read_memory');
        return visibleSemanticsWhere(ctx, visOptions);
      },

      semanticEdgesWhere(ctx: AccessContext, alias?: string): SqlPredicate {
        authorizeBot(ctx, 'read_memory');
        return visibleSemanticEdgesWhere(ctx, alias);
      },

      vectorEntriesWhere(ctx: AccessContext, visOptions?: VectorVisibilityOptions): SqlPredicate {
        authorizeBot(ctx, 'read_memory');
        return visibleVectorEntriesWhere(ctx, visOptions);
      },

      dmSyncedGroupWhere(ctx: AccessContext, groupIdExpr: string): SqlPredicate {
        authorizeBot(ctx, 'read_memory');
        if (ctx.messageType !== 'private') return { sql: '0 = 1', params: [] };
        return {
          sql: `${groupNotPausedSql(groupIdExpr)} AND ${dmSyncEnabledSql(groupIdExpr)}`,
          params: [ctx.requesterId, ctx.requesterId],
        };
      },

      createSourceVisibilityChecker(ctx: AccessContext): SourceVisibilityChecker {
        authorizeBot(ctx, 'read_memory');
        type PreparedCheck = { readonly stmt: Database.Statement<(string | number)[]>; readonly params: readonly (string | number)[] };
        let episodeCheck: PreparedCheck | undefined;
        let semanticCheck: PreparedCheck | undefined;
        let edgeCheck: PreparedCheck | undefined;

        const getEpisodeCheck = () => {
          if (!episodeCheck) {
            const epVis = visibleEpisodesWhere(ctx, 'e');
            episodeCheck = {
              params: epVis.params,
              stmt: db.prepare<(string | number)[]>(`SELECT 1 FROM episodes e WHERE e.id = ? AND (${epVis.sql})`),
            };
          }
          return episodeCheck;
        };

        const getSemanticCheck = () => {
          if (!semanticCheck) {
            const semVis = visibleSemanticsWhere(ctx, { alias: 's' });
            semanticCheck = {
              params: semVis.params,
              stmt: db.prepare<(string | number)[]>(`SELECT 1 FROM semantic_memories s
                WHERE s.id = ? AND (${semVis.sql}) AND (s.valid_until IS NULL OR s.valid_until > ?)`),
            };
          }
          return semanticCheck;
        };

        const getEdgeCheck = () => {
          if (!edgeCheck) {
            const edgeVis = visibleSemanticEdgesWhere(ctx, 'e');
            edgeCheck = {
              params: edgeVis.params,
              stmt: db.prepare<(string | number)[]>(`SELECT 1 FROM semantic_graph_edges e
                WHERE e.id = ? AND (${edgeVis.sql})`),
            };
          }
          return edgeCheck;
        };

        return (kind: SourceVisibilityKind, sourceId: string, now: number): boolean => {
          switch (kind) {
            case 'episode': {
              const check = getEpisodeCheck();
              return Boolean(check.stmt.get(sourceId, ...check.params));
            }
            case 'semantic': {
              const check = getSemanticCheck();
              return Boolean(check.stmt.get(sourceId, ...check.params, now));
            }
            case 'semantic_edge': {
              const check = getEdgeCheck();
              return Boolean(check.stmt.get(sourceId, ...check.params));
            }
          }
        };
      },

      explainFilteredSemantics(
        ctx: AccessContext,
        explainOptions: ExplainFilteredSemanticsOptions,
      ): FilteredSemanticExplanation[] {
        authorizeBot(ctx, 'read_memory');
        const { keywords, now, categories, visibleIds } = explainOptions;
        const limit = explainOptions.limit ?? 25;
        if (keywords.length === 0 || limit <= 0) return [];
        const lowered = keywords.map((k) => k.toLowerCase());
        const out: FilteredSemanticExplanation[] = [];
        const seen = new Set<string>();

        if (ctx.messageType === 'private') {
          const rows = db.prepare<(string | number)[], {
            id: string;
            scopeType: MemoryScopeType;
            chatId: string;
            category: SemanticCategory;
            subCategory: UserProfileSubCategory | null;
            content: string;
            status: string;
            validUntil: number | null;
            groupNotPaused: number;
            dmSyncEnabled: number;
            excluded: number;
          }>(`
            SELECT s.id, s.scope_type AS scopeType, s.chat_id AS chatId,
              s.category, s.sub_category AS subCategory, s.content, s.status, s.valid_until AS validUntil,
              CASE WHEN s.scope_type = 'group_member' THEN (${groupNotPausedSql('s.chat_id')}) ELSE 1 END AS groupNotPaused,
              CASE WHEN s.scope_type = 'group_member' THEN (${dmSyncEnabledSql('s.chat_id')}) ELSE 1 END AS dmSyncEnabled,
              CASE WHEN s.scope_type = 'group_member' THEN EXISTS (
                SELECT 1 FROM semantic_exclusions ex
                WHERE ex.semantic_id = s.id AND (ex.target_group_id = '*' OR ex.target_group_id = 'dm')
              ) ELSE 0 END AS excluded
            FROM semantic_memories s
            WHERE s.deleted = 0
              AND s.status IN ('confirmed', 'tentative')
              AND (
                (s.scope_type = 'dm' AND s.chat_id = ?)
                OR (s.scope_type = 'group_member' AND s.subject_id = ?)
              )
            ORDER BY s.last_supported_at DESC
            LIMIT 200
          `).all(ctx.requesterId, ctx.requesterId, ctx.chatId, ctx.requesterId);

          for (const row of rows) {
            if (visibleIds.has(row.id) || seen.has(row.id)) continue;
            if (categories && categories.length > 0 && !categories.includes(row.category)) continue;
            const text = row.content.toLowerCase();
            if (!lowered.some((kw) => text.includes(kw))) continue;

            let reason: FilteredSemanticReason | undefined;
            if (row.status === 'tentative') reason = 'tentative_observation';
            else if (row.validUntil !== null && row.validUntil <= now) reason = 'expired_transient';
            else if (row.scopeType === 'group_member' && row.groupNotPaused === 0) reason = 'chat_paused';
            else if (row.scopeType === 'group_member' && row.dmSyncEnabled === 0) reason = 'cross_scope_ungranted';
            else if (row.scopeType === 'group_member' && row.excluded === 1) reason = 'excluded';

            if (!reason) continue;
            seen.add(row.id);
            out.push({
              id: row.id,
              type: 'semantic',
              category: row.category,
              subCategory: row.subCategory,
              scopeType: row.scopeType,
              chatId: row.chatId,
              status: row.status,
              content: row.content,
              reason,
            });
            if (out.length >= limit) break;
          }
          return out;
        }

        const rows = db.prepare<(string | number)[], {
          id: string;
          scopeType: MemoryScopeType;
          chatId: string;
          category: SemanticCategory;
          subCategory: UserProfileSubCategory | null;
          content: string;
          status: string;
          validUntil: number | null;
          isLocal: number;
          currentGroupNotPaused: number;
          sourceGroupNotPaused: number;
          granted: number;
          excluded: number;
        }>(`
          SELECT s.id, s.scope_type AS scopeType, s.chat_id AS chatId,
            s.category, s.sub_category AS subCategory, s.content, s.status, s.valid_until AS validUntil,
            CASE WHEN s.scope_type IN ('group', 'group_member') AND s.chat_id = ? THEN 1 ELSE 0 END AS isLocal,
            (${groupNotPausedSql('?')}) AS currentGroupNotPaused,
            CASE WHEN s.scope_type = 'dm' THEN 1 ELSE (${groupNotPausedSql('s.chat_id')}) END AS sourceGroupNotPaused,
            EXISTS (
              SELECT 1 FROM scope_grants sg
              WHERE sg.owner_user_id = s.subject_id
                AND sg.source_scope_type = s.scope_type
                AND (sg.source_scope_type = 'dm' OR sg.source_group_id = s.chat_id)
                AND (sg.sub_category = '*' OR sg.sub_category = s.sub_category)
                AND (sg.target_group_id = '*' OR sg.target_group_id = ?)
            ) AS granted,
            EXISTS (
              SELECT 1 FROM semantic_exclusions ex
              WHERE ex.semantic_id = s.id AND (ex.target_group_id = '*' OR ex.target_group_id = ?)
            ) AS excluded
          FROM semantic_memories s
          WHERE s.deleted = 0
            AND s.status IN ('confirmed', 'tentative')
            AND (
              (s.scope_type IN ('group', 'group_member') AND s.chat_id = ?)
              OR (s.category = 'user_profile' AND s.scope_type IN ('dm', 'group_member'))
            )
          ORDER BY isLocal DESC, s.last_supported_at DESC
          LIMIT 200
        `).all(ctx.chatId, ctx.chatId, ctx.chatId, ctx.chatId, ctx.chatId);

        for (const row of rows) {
          if (visibleIds.has(row.id) || seen.has(row.id)) continue;
          if (categories && categories.length > 0 && !categories.includes(row.category)) continue;
          const text = row.content.toLowerCase();
          if (!lowered.some((kw) => text.includes(kw))) continue;

          let reason: FilteredSemanticReason | undefined;
          if (row.status === 'tentative') reason = 'tentative_observation';
          else if (row.validUntil !== null && row.validUntil <= now) reason = 'expired_transient';
          else if (row.currentGroupNotPaused === 0 || row.sourceGroupNotPaused === 0) reason = 'chat_paused';
          else if (row.isLocal === 0) {
            if (row.excluded === 1) reason = 'excluded';
            else if (row.granted === 0) reason = 'cross_scope_ungranted';
          }

          if (!reason) continue;
          seen.add(row.id);
          out.push({
            id: row.id,
            type: 'semantic',
            category: row.category,
            subCategory: row.subCategory,
            scopeType: row.scopeType,
            chatId: row.chatId,
            status: row.status,
            content: row.content,
            reason,
          });
          if (out.length >= limit) break;
        }
        return out;
      },

      setGroupDmSync(ctx: AccessContext, groupIdOrStar: string, enabled: boolean, now = Date.now()): void {
        authorizeBot(ctx, 'write_governance', { privateOnly: true });
        setGroupDmSyncTx(ctx.requesterId, groupIdOrStar, enabled, now);
      },

      listGroupDmSync(ctx: AccessContext): GroupDmSyncOverview {
        authorizeBot(ctx, 'read_memory', { privateOnly: true });
        const rows = listDmSyncStmt.all(ctx.requesterId);
        let defaultEnabled = true;
        const overrides: Array<{ groupId: string; enabled: boolean; updatedAt: number }> = [];
        for (const row of rows) {
          if (row.groupId === '*') {
            defaultEnabled = row.enabled === 1;
          } else {
            overrides.push({ groupId: row.groupId, enabled: row.enabled === 1, updatedAt: row.updatedAt });
          }
        }
        return { defaultEnabled, overrides };
      },

      addScopeGrant(ctx: AccessContext, input: ScopeGrantInput): ScopeGrantRecord {
        authorizeBot(ctx, 'write_governance', { privateOnly: true });
        return addScopeGrantTx(ctx.requesterId, input);
      },

      removeScopeGrant(ctx: AccessContext, grantId: string): boolean {
        authorizeBot(ctx, 'write_governance', { privateOnly: true });
        return removeScopeGrantTx(grantId, ctx.requesterId);
      },

      listScopeGrants(ctx: AccessContext): ScopeGrantRecord[] {
        authorizeBot(ctx, 'read_memory', { privateOnly: true });
        return listScopeGrantsStmt.all(ctx.requesterId);
      },

      excludeSemantic(ctx: AccessContext, semanticId: string, targetGroupIdOrStar: string, now = Date.now()): boolean {
        authorizeBot(ctx, 'write_governance', { privateOnly: true });
        return excludeSemanticTx(ctx.requesterId, semanticId, targetGroupIdOrStar, now);
      },

      removeSemanticExclusion(ctx: AccessContext, semanticId: string, targetGroupIdOrStar: string): boolean {
        authorizeBot(ctx, 'write_governance', { privateOnly: true });
        return removeSemanticExclusionTx(ctx.requesterId, semanticId, targetGroupIdOrStar);
      },

      listSemanticExclusions(semanticIds: readonly string[]): Map<string, string[]> {
        const result = new Map<string, string[]>();
        if (semanticIds.length === 0) return result;
        for (const row of exclusionsForIdsStmt.all(JSON.stringify(semanticIds))) {
          const list = result.get(row.semanticId);
          if (list) list.push(row.targetGroupId);
          else result.set(row.semanticId, [row.targetGroupId]);
        }
        return result;
      },

      clearSemanticExclusions(semanticId: string): void {
        clearExclusionsStmt.run(semanticId);
      },

      setUserOptOut(ctx: AccessContext, paused: boolean, now = Date.now()): void {
        authorizeBot(ctx, 'write_governance');
        setUserOptOutTx(ctx.requesterId, paused, now, false);
      },

      setGroupPolicy(ctx: AccessContext, collectEnabled: boolean, now = Date.now()): void {
        authorizeBot(ctx, 'write_governance');
        if (ctx.messageType !== 'group' || ctx.role === 'user') throw new AccessDeniedError();
        setChatPolicyTx('group', ctx.chatId, collectEnabled, now);
      },
    };
  }
}
