import type Database from 'better-sqlite3';
import type { BotAccess } from '../common/access.js';
import { foldMention, mentionForms, stripNameFacetPrefix } from '../common/text.js';
import { id } from '../common/identity.js';
import { defaultTimeZone, formatLocalDate } from '../common/time-format.js';
import { FACET_META } from '../common/facet-meta.js';
import { createMemberDisplay } from './member-display.js';
import type { MemberDisplay } from './member-display.js';
import type {
  AccessContext,
  GroupContextItem,
  GroupProfileScope,
  MemoryCoreConfig,
  MemoryScopeType,
  ReplySource,
  SemanticFacet,
  SemanticGraphNodeType,
  SemanticGraphRelationType,
  SessionContext,
  UserProfileItemView,
  UserProfileRelationView,
  UserProfileSubCategory,
  UserProfileView,
} from '../types.js';

const MAX_PROFILE_USER_IDS = 10;
const MAX_PARTICIPANT_PROFILES = 6;
const MAX_GROUP_CONTEXT_ITEMS = 30;
const SYMMETRIC_RELATIONS = new Set<SemanticGraphRelationType>(['RELATED_TO', 'COLLABORATES_WITH']);

const USER_PROFILE_PRIORITY_SQL = `CASE s.facet ${Object.entries(FACET_META)
  .filter(([, meta]) => meta.category === 'user_profile')
  .map(([facet, meta]) => `WHEN '${facet}' THEN ${meta.priority}`)
  .join(' ')} ELSE 3 END`;

/**
 * Which profile scopes a read covers. `visible` is whatever the access context already allows and
 * is used by turn-time participant cards; `current` keeps only this scene's own rows.
 */
type ProfileReadScope = 'visible' | 'current' | 'all' | { readonly groupId: string };

/** Narrows visibility to one profile scope. Group-targeted reads never leave the current chat. */
function scopeClause(
  ctx: AccessContext,
  scope: ProfileReadScope,
  kind: 'semantic' | 'edges',
): { readonly sql: string; readonly params: readonly string[] } {
  if (scope === 'visible') return { sql: '', params: [] };
  if (typeof scope === 'object') {
    if (ctx.messageType !== 'private') throw new TypeError('Querying one group scope is only allowed in private chats');
    const owned = kind === 'semantic' ? "s.scope_type = 'group_member'" : "e.scope_type = 'group'";
    return { sql: `AND ${owned} AND ${kind === 'semantic' ? 's' : 'e'}.chat_id = ?`, params: [id(scope.groupId, 'groupId')] };
  }
  if (scope === 'all') {
    if (ctx.messageType !== 'private') throw new TypeError('Reading every profile scope is only allowed in private chats');
    return { sql: '', params: [] };
  }
  if (kind === 'semantic') {
    return ctx.messageType === 'private'
      ? { sql: "AND s.scope_type = 'dm' AND s.chat_id = ?", params: [ctx.chatId] }
      : { sql: "AND s.scope_type IN ('group', 'group_member') AND s.chat_id = ?", params: [ctx.chatId] };
  }
  return ctx.messageType === 'private'
    ? { sql: "AND e.scope_type = 'dm' AND e.chat_id = ?", params: [ctx.chatId] }
    : { sql: "AND e.scope_type = 'group' AND e.chat_id = ?", params: [ctx.chatId] };
}

/** Formats the model-facing `source` label while preventing cross-group metadata leaks. */
export function formatSourceLabel(
  ctx: AccessContext,
  scopeType: MemoryScopeType,
  chatId: string,
): string {
  if (ctx.messageType === 'private') {
    return scopeType === 'dm' ? 'dm' : `group:${chatId}(synced)`;
  }
  if ((scopeType === 'group' || scopeType === 'group_member') && chatId === ctx.chatId) {
    return `group:${chatId}`;
  }
  return scopeType === 'dm' ? 'dm(shared)' : 'shared';
}

interface ProfileSemanticRow {
  readonly id: string;
  readonly scopeType: MemoryScopeType;
  readonly chatId: string;
  readonly subjectId: string;
  readonly subCategory: UserProfileSubCategory;
  readonly facet: SemanticFacet | null;
  readonly content: string;
  readonly lastSupportedAt: number;
}

interface OneHopEdgeRow {
  readonly id: string;
  readonly scopeType: 'dm' | 'group';
  readonly chatId: string;
  readonly relationType: SemanticGraphRelationType;
  readonly label: string;
  readonly sourceNodeType: SemanticGraphNodeType;
  readonly sourceKey: string;
  readonly sourceName: string;
  readonly targetNodeType: SemanticGraphNodeType;
  readonly targetKey: string;
  readonly targetName: string;
}

interface GroupContextRow {
  readonly id: string;
  readonly facet: SemanticFacet | null;
  readonly content: string;
  readonly lastSupportedAt: number;
}

export interface ParticipantProfileResult {
  readonly profiles: readonly { readonly profile: UserProfileView; readonly sources: readonly ReplySource[] }[];
  readonly truncated: boolean;
}

export function createProfileRecall(params: {
  readonly db: Database.Database;
  readonly access: BotAccess;
  readonly getConfig: () => MemoryCoreConfig;
  readonly memberDisplay?: MemberDisplay;
}) {
  const { db, access, getConfig } = params;
  const { bot } = access;
  const { displayNameFor, formatGraphEndpoint } = params.memberDisplay ?? createMemberDisplay(db, access);

  const groupMembers = db.prepare<[string], { userId: string; name: string }>(`
    SELECT user_id AS userId, display_name AS name FROM chat_members WHERE scope = 'group' AND chat_id = ?
  `);

  const findGroupTitle = db.prepare<[string], string>(`
    SELECT title FROM chat_titles WHERE group_id = ?
  `).pluck();

  function readUserProfiles(
    ctx: AccessContext,
    rawUserIds: readonly string[],
    options: { readonly allowEmpty?: boolean; readonly maxIds?: number; readonly scope?: ProfileReadScope } = {},
  ): {
    readonly entries: readonly { readonly profile: UserProfileView; readonly sources: readonly ReplySource[] }[];
  } {
    access.authorize(ctx, 'read_memory');
    const maxIds = options.maxIds ?? MAX_PROFILE_USER_IDS;
    if (!Array.isArray(rawUserIds) || rawUserIds.length > maxIds) {
      throw new TypeError(`Expected at most ${maxIds} user IDs`);
    }
    const userIds = [...new Set(rawUserIds.map((value) => id(value, 'userId')))];
    if (userIds.length === 0) return { entries: [] };

    if (!access.isChatReadable(ctx)) {
      return { entries: [] };
    }

    const now = Date.now();
    const profileScope = options.scope ?? 'visible';
    // One scope means the caller already knows where these rows live; a per-item provenance label
    // would repeat the query parameter on every line.
    const singleScope = profileScope === 'current' || typeof profileScope === 'object';
    const semScope = scopeClause(ctx, profileScope, 'semantic');
    const visibleSem = access.semanticsWhere(ctx, { alias: 's', excludeExpiredAt: now });
    const idsJson = JSON.stringify(userIds);
    const semRows = db.prepare<(string | number)[], ProfileSemanticRow>(`
      SELECT s.id, s.scope_type AS scopeType, s.chat_id AS chatId, s.subject_id AS subjectId,
        s.sub_category AS subCategory, s.facet, s.content, s.last_supported_at AS lastSupportedAt
      FROM semantic_memories s
      WHERE (${visibleSem.sql}) ${semScope.sql}
        AND s.category = 'user_profile'
        AND s.subject_id IN (SELECT value FROM json_each(?))
      ORDER BY ${USER_PROFILE_PRIORITY_SQL} ASC, s.last_supported_at DESC, s.rowid DESC
    `).all(...visibleSem.params, ...semScope.params, idsJson);

    const edgeScope = scopeClause(ctx, profileScope, 'edges');
    const visibleEdges = access.semanticEdgesWhere(ctx, 'e');
    const edgeRows = db.prepare<(string | number)[], OneHopEdgeRow>(`
      SELECT e.id, e.scope_type AS scopeType, e.chat_id AS chatId,
        e.relation_type AS relationType, e.label,
        sn.node_type AS sourceNodeType, sn.canonical_key AS sourceKey, sn.name AS sourceName,
        tn.node_type AS targetNodeType, tn.canonical_key AS targetKey, tn.name AS targetName
      FROM semantic_graph_edges e
      JOIN semantic_graph_nodes sn ON sn.id = e.source_node_id
      JOIN semantic_graph_nodes tn ON tn.id = e.target_node_id
      WHERE (${visibleEdges.sql}) ${edgeScope.sql}
        AND (
          (sn.node_type = 'User' AND sn.canonical_key IN (SELECT value FROM json_each(?)))
          OR (tn.node_type = 'User' AND tn.canonical_key IN (SELECT value FROM json_each(?)))
        )
      ORDER BY e.last_supported_at DESC, e.id DESC
    `).all(...visibleEdges.params, ...edgeScope.params, idsJson, idsJson);

    const byUser = new Map<string, {
      identity: UserProfileItemView[];
      personalFacts: UserProfileItemView[];
      preferences: UserProfileItemView[];
      relations: UserProfileRelationView[];
      sources: Map<string, ReplySource>;
    }>();

    for (const userId of userIds) {
      byUser.set(userId, {
        identity: [],
        personalFacts: [],
        preferences: [],
        relations: [],
        sources: new Map(),
      });
    }

    for (const row of semRows) {
      const bucket = byUser.get(row.subjectId);
      if (!bucket) continue;
      const item: UserProfileItemView = {
        id: row.id,
        ...(singleScope ? {} : { source: formatSourceLabel(ctx, row.scopeType, row.chatId) }),
        ...(row.facet !== null ? { facet: row.facet } : {}),
        content: row.content,
        lastSupportedAt: row.lastSupportedAt,
      };
      if (row.subCategory === 'identity') bucket.identity.push(item);
      else if (row.subCategory === 'personal_fact') bucket.personalFacts.push(item);
      else bucket.preferences.push(item);
      bucket.sources.set(`semantic:${row.id}`, { kind: 'semantic', id: row.id });
    }

    const userSet = new Set(userIds);
    for (const edge of edgeRows) {
      const provenance = singleScope ? {} : { source: formatSourceLabel(ctx, edge.scopeType, edge.chatId) };
      if (edge.sourceNodeType === 'User' && userSet.has(edge.sourceKey)) {
        const bucket = byUser.get(edge.sourceKey)!;
        bucket.relations.push({
          relation: edge.relationType,
          label: edge.label,
          target: formatGraphEndpoint(ctx, edge.targetNodeType, edge.targetKey, edge.targetName),
          ...provenance,
        });
        bucket.sources.set(`semantic_edge:${edge.id}`, { kind: 'semantic_edge', id: edge.id });
      }
      if (
        edge.targetNodeType === 'User'
        && userSet.has(edge.targetKey)
        && !(edge.sourceNodeType === 'User' && edge.sourceKey === edge.targetKey)
      ) {
        const bucket = byUser.get(edge.targetKey)!;
        const label = SYMMETRIC_RELATIONS.has(edge.relationType) ? edge.label : `← ${edge.label}`;
        bucket.relations.push({
          relation: edge.relationType,
          label,
          target: formatGraphEndpoint(ctx, edge.sourceNodeType, edge.sourceKey, edge.sourceName),
          ...provenance,
        });
        bucket.sources.set(`semantic_edge:${edge.id}`, { kind: 'semantic_edge', id: edge.id });
      }
    }

    const entries: { readonly profile: UserProfileView; readonly sources: readonly ReplySource[] }[] = [];
    for (const userId of userIds) {
      const bucket = byUser.get(userId)!;
      const hasData = bucket.identity.length > 0
        || bucket.personalFacts.length > 0
        || bucket.preferences.length > 0
        || bucket.relations.length > 0;
      if (!hasData && options.allowEmpty === false) continue;
      entries.push({
        profile: {
          userId,
          name: displayNameFor(ctx, userId),
          identity: bucket.identity,
          personalFacts: bucket.personalFacts,
          preferences: bucket.preferences,
          relations: bucket.relations,
        },
        sources: [...bucket.sources.values()],
      });
    }
    return { entries };
  }

  function getUserProfile(
    ctx: AccessContext,
    options: { readonly userIds?: readonly string[]; readonly scopes?: 'current' | 'all' | { readonly groupId: string } } = {},
  ): {
    readonly profiles: readonly UserProfileView[];
    readonly sources: readonly ReplySource[];
    readonly groupScopes?: readonly GroupProfileScope[];
  } {
    access.authorize(ctx, 'read_memory');
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('Invalid getUserProfile options');
    }
    const requested = options.scopes;
    if (requested !== undefined) {
      const valid = requested === 'current' || requested === 'all'
        || (typeof requested === 'object' && requested !== null && !Array.isArray(requested)
          && typeof (requested as { groupId?: unknown }).groupId === 'string');
      if (!valid) throw new TypeError('Invalid profile scopes');
      if (ctx.messageType === 'group') {
        throw new TypeError('Profile scopes are only selectable in private chats');
      }
    }
    // Group reads keep the full visible set so scope grants stay usable; DM reads default to the
    // private scene only and reach other groups through the explicit selectors above.
    const scope: ProfileReadScope = requested ?? (ctx.messageType === 'private' ? 'current' : 'visible');
    let targetIds: readonly string[];
    if (ctx.messageType === 'private') {
      if (options.userIds !== undefined) {
        if (!Array.isArray(options.userIds) || options.userIds.length > MAX_PROFILE_USER_IDS) {
          throw new TypeError(`Expected at most ${MAX_PROFILE_USER_IDS} user IDs`);
        }
        const normalized = options.userIds.map((value) => id(value, 'userId'));
        targetIds = normalized.length === 0
          ? [ctx.requesterId]
          : normalized.filter((u) => u === ctx.requesterId || u === bot.accountId);
        if (targetIds.length === 0) return { profiles: [], sources: [] };
      } else {
        targetIds = [ctx.requesterId];
      }
    } else {
      if (!Array.isArray(options.userIds) || options.userIds.length === 0 || options.userIds.length > MAX_PROFILE_USER_IDS) {
        throw new TypeError(`Group getUserProfile requires 1..${MAX_PROFILE_USER_IDS} userIds`);
      }
      targetIds = options.userIds;
    }

    const { entries } = readUserProfiles(ctx, targetIds, { allowEmpty: true, scope });
    const sources = new Map<string, ReplySource>();
    for (const entry of entries) {
      for (const src of entry.sources) sources.set(`${src.kind}:${src.id}`, src);
    }
    return {
      profiles: entries.map((entry) => entry.profile),
      sources: [...sources.values()],
      ...(ctx.messageType === 'private' && {
        groupScopes: readGroupScopes(ctx, ctx.requesterId),
      }),
    };
  }

  /** Groups holding visible profile items for `subjectId`; DM only, ordered by item count. */
  function readGroupScopes(ctx: AccessContext, subjectId: string): GroupProfileScope[] {
    if (ctx.messageType !== 'private') return [];
    const now = Date.now();
    const visibleSem = access.semanticsWhere(ctx, { alias: 's', excludeExpiredAt: now });
    const rows = db.prepare<(string | number)[], { groupId: string; itemCount: number; lastSupportedAt: number }>(`
      SELECT s.chat_id AS groupId, count(*) AS itemCount, max(s.last_supported_at) AS lastSupportedAt
      FROM semantic_memories s
      WHERE (${visibleSem.sql})
        AND s.category = 'user_profile'
        AND s.scope_type = 'group_member'
        AND s.subject_id = ?
      GROUP BY s.chat_id
      ORDER BY itemCount DESC, lastSupportedAt DESC, s.chat_id
    `).all(...visibleSem.params, subjectId);
    return rows.map((row) => ({ ...row, name: findGroupTitle.get(row.groupId) ?? null }));
  }

  function getSessionContext(ctx: AccessContext): SessionContext {
    access.authorize(ctx, 'read_memory');
    if (ctx.messageType === 'private') {
      // The session prompt carries this DM's own profile only; everything synced from groups stays
      // pullable through `getUserProfile`, and `groupScopes` tells the host what can be pulled.
      const { entries } = readUserProfiles(ctx, [ctx.requesterId], { allowEmpty: false, scope: 'current' });
      const first = entries[0];
      return {
        scene: 'dm',
        userProfile: first ? first.profile : null,
        groupScopes: readGroupScopes(ctx, ctx.requesterId),
        sources: first ? first.sources : [],
      };
    }

    if (!access.isChatReadable(ctx)) {
      return { scene: 'group', groupContext: [], sources: [] };
    }

    const now = Date.now();
    const tz = getConfig().timeZone ?? defaultTimeZone;
    const visibleSem = access.semanticsWhere(ctx, { alias: 's', excludeExpiredAt: now });
    const rows = db.prepare<(string | number)[], GroupContextRow>(`
      SELECT s.id, s.facet, s.content, s.last_supported_at AS lastSupportedAt
      FROM semantic_memories s
      WHERE (${visibleSem.sql})
        AND s.scope_type = 'group'
        AND s.chat_id = ?
        AND s.category = 'group_context'
      ORDER BY
        CASE s.facet
          WHEN 'group_purpose' THEN 0
          WHEN 'group_rule'    THEN 1
          WHEN 'group_vibe'    THEN 2
          ELSE 3
        END ASC,
        s.last_supported_at DESC,
        s.rowid DESC
      LIMIT ?
    `).all(...visibleSem.params, ctx.chatId, MAX_GROUP_CONTEXT_ITEMS);

    const groupContext: GroupContextItem[] = rows.map((row) => ({
      id: row.id,
      ...(row.facet !== null ? { facet: row.facet } : {}),
      content: row.content,
      updated: formatLocalDate(row.lastSupportedAt, tz),
      lastSupportedAt: row.lastSupportedAt,
    }));
    const sources: ReplySource[] = rows.map((row) => ({ kind: 'semantic', id: row.id }));
    return { scene: 'group', groupContext, sources };
  }

  function resolveParticipantProfiles(
    ctx: AccessContext,
    options: { readonly userIds: readonly string[]; readonly messageText: string; readonly contextTexts?: readonly string[] },
  ): ParticipantProfileResult {
    access.authorize(ctx, 'read_memory');
    if (ctx.messageType !== 'group' || !access.isChatReadable(ctx)) {
      return { profiles: [], truncated: false };
    }
    const { userIds, messageText, contextTexts = [] } = options;
    if (
      !Array.isArray(userIds) || userIds.length > 64
      || !Array.isArray(contextTexts) || contextTexts.length > 10
      || [messageText, ...contextTexts].some((text) => typeof text !== 'string' || text.length > 2000)
    ) {
      throw new TypeError('Expected at most 64 participant IDs and 11 snippets of at most 2000 characters');
    }

    const explicitIds = new Set(userIds.map((value) => id(value, 'participant user ID')));
    const texts = [messageText, ...contextTexts].map(foldMention);
    const byName = new Map<string, Map<string, string | null>>();

    // Match group member display names.
    for (const { userId, name } of groupMembers.all(ctx.chatId)) {
      for (const key of mentionForms(name)) {
        const users = byName.get(key) ?? new Map<string, string | null>();
        users.set(userId, null);
        byName.set(key, users);
      }
    }

    // Match visible name/alias facets, with legacy fallback for untagged short identity rows.
    const now = Date.now();
    const visibleSem = access.semanticsWhere(ctx, { alias: 's', excludeExpiredAt: now });
    const identityRows = db.prepare<(string | number)[], { id: string; userId: string; content: string }>(`
      SELECT s.id, s.subject_id AS userId, s.content
      FROM semantic_memories s
      WHERE (${visibleSem.sql})
        AND s.category = 'user_profile'
        AND (
          s.facet IN ('alias', 'real_name')
          OR (s.facet IS NULL AND s.sub_category = 'identity' AND length(s.content) <= 16)
        )
    `).all(...visibleSem.params);
    for (const row of identityRows) {
      for (const key of mentionForms(stripNameFacetPrefix(row.content))) {
        const users = byName.get(key) ?? new Map<string, string | null>();
        if (!users.has(row.userId)) users.set(row.userId, row.id);
        byName.set(key, users);
      }
    }

    const longestFirst = [...byName].sort(([a], [b]) => b.length - a.length);
    const named = new Map<string, Set<string>>();
    for (const text of texts) {
      const occupied = new Set<number>();
      for (const [name, users] of longestFirst) {
        for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + name.length)) {
          if (
            (/^[a-z0-9_]/u.test(name) && /[a-z0-9_]/u.test(text[i - 1] ?? ''))
            || (/[a-z0-9_]$/u.test(name) && /[a-z0-9_]/u.test(text[i + name.length] ?? ''))
          ) {
            continue;
          }
          const positions = Array.from({ length: name.length }, (_, j) => i + j);
          if (positions.some((position) => occupied.has(position))) continue;
          positions.forEach((position) => occupied.add(position));
          for (const [userId, source] of users) {
            const set = named.get(userId) ?? new Set<string>();
            if (source !== null) set.add(source);
            named.set(userId, set);
          }
        }
      }
    }

    const orderedIds = [...new Set([...named.keys(), ...explicitIds])]
      .filter((userId) => userId !== ctx.requesterId);
    if (orderedIds.length === 0) return { profiles: [], truncated: false };

    const { entries } = readUserProfiles(ctx, orderedIds, { allowEmpty: false, maxIds: 128 });
    const results: { readonly profile: UserProfileView; readonly sources: readonly ReplySource[] }[] = [];
    for (const entry of entries) {
      if (results.length === MAX_PARTICIPANT_PROFILES) {
        return { profiles: results, truncated: true };
      }
      const extraSources = named.get(entry.profile.userId);
      if (extraSources && extraSources.size > 0) {
        const merged = new Map<string, ReplySource>();
        for (const src of entry.sources) merged.set(`${src.kind}:${src.id}`, src);
        for (const semId of extraSources) merged.set(`semantic:${semId}`, { kind: 'semantic', id: semId });
        results.push({ profile: entry.profile, sources: [...merged.values()] });
      } else {
        results.push(entry);
      }
    }
    return { profiles: results, truncated: false };
  }

  return {
    getUserProfile,
    getSessionContext,
    readUserProfiles,
    resolveParticipantProfiles,
  };
}
