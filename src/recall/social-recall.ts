import type Database from 'better-sqlite3';
import type { BotAccess } from '../common/access.js';
import { id } from '../common/identity.js';
import { defaultTimeZone, formatInstant } from '../common/time-format.js';
import { canonicalNodeKey } from '../storage/memory-store.js';
import { createMemberDisplay } from './member-display.js';
import type { MemberDisplay } from './member-display.js';
import type { createSocialGraph } from '../social/social-graph.js';
import type {
  AccessContext,
  InspectSocialContextOptions,
  MemoryCoreConfig,
  ReplySource,
  SemanticGraphNodeType,
  SemanticGraphRelationType,
  SocialContextResult,
  SocialInteractionView,
  SocialSemanticRelation,
} from '../types.js';

const INTERACTIONS_NOTE = 'interactions 仅为群内互动频次信号，不代表语义关系。';
const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 64;

interface NodeRow {
  readonly id: string;
  readonly nodeType: SemanticGraphNodeType;
  readonly canonicalKey: string;
  readonly name: string;
}

interface IncidentEdgeRow {
  readonly id: string;
  readonly sourceNodeId: string;
  readonly targetNodeId: string;
  readonly relationType: SemanticGraphRelationType;
  readonly label: string;
  readonly lastSupportedAt: number;
  readonly sourceNodeType: SemanticGraphNodeType;
  readonly sourceKey: string;
  readonly sourceName: string;
  readonly targetNodeType: SemanticGraphNodeType;
  readonly targetKey: string;
  readonly targetName: string;
}

export function createSocialRecall(params: {
  readonly db: Database.Database;
  readonly access: BotAccess;
  readonly getConfig: () => MemoryCoreConfig;
  readonly graph: ReturnType<typeof createSocialGraph>;
  readonly memberDisplay?: MemberDisplay;
}) {
  const { db, access, getConfig, graph } = params;
  const { formatGraphEndpoint } = params.memberDisplay ?? createMemberDisplay(db, access);

  const findUserNode = db.prepare<[string, string], NodeRow>(`
    SELECT id, node_type AS nodeType, canonical_key AS canonicalKey, name
    FROM semantic_graph_nodes
    WHERE scope_type = 'group' AND chat_id = ? AND node_type = 'User' AND canonical_key = ?
  `);

  const findEntityNodes = db.prepare<[string, string, string, string], NodeRow>(`
    SELECT id, node_type AS nodeType, canonical_key AS canonicalKey, name
    FROM semantic_graph_nodes
    WHERE scope_type = 'group' AND chat_id = ? AND node_type IN ('Entity', 'Role')
      AND (canonical_key = ? OR instr(lower(name), ?) > 0)
    ORDER BY (canonical_key = ?) DESC, updated_at DESC
    LIMIT 8
  `);

  function queryIncidentEdges(ctx: AccessContext, frontierJson: string): IncidentEdgeRow[] {
    const visibleEdges = access.semanticEdgesWhere(ctx, 'e');
    return db.prepare<(string | number)[], IncidentEdgeRow>(`
      SELECT e.id, e.source_node_id AS sourceNodeId, e.target_node_id AS targetNodeId,
        e.relation_type AS relationType, e.label, e.last_supported_at AS lastSupportedAt,
        sn.node_type AS sourceNodeType, sn.canonical_key AS sourceKey, sn.name AS sourceName,
        tn.node_type AS targetNodeType, tn.canonical_key AS targetKey, tn.name AS targetName
      FROM semantic_graph_edges e
      JOIN semantic_graph_nodes sn ON sn.id = e.source_node_id
      JOIN semantic_graph_nodes tn ON tn.id = e.target_node_id
      WHERE (${visibleEdges.sql})
        AND (
          e.source_node_id IN (SELECT value FROM json_each(?))
          OR e.target_node_id IN (SELECT value FROM json_each(?))
        )
      ORDER BY e.last_supported_at DESC, e.id DESC
    `).all(...visibleEdges.params, frontierJson, frontierJson);
  }

  function inspectSocialContext(
    ctx: AccessContext,
    options: InspectSocialContextOptions = {},
  ): SocialContextResult {
    access.authorize(ctx, 'read_memory');
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('Invalid inspectSocialContext options');
    }
    const maxHops = options.maxHops ?? 2;
    if (maxHops !== 1 && maxHops !== 2) {
      throw new RangeError('maxHops must be 1 or 2');
    }
    const limit = options.limit ?? DEFAULT_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new RangeError(`limit must be an integer between 1 and ${MAX_LIMIT}`);
    }
    if (options.entity !== undefined && (typeof options.entity !== 'string' || !options.entity.trim())) {
      throw new TypeError('entity must be a non-empty string');
    }
    const explicitUserId = options.userId === undefined ? undefined : id(options.userId, 'userId');

    if (ctx.messageType !== 'group' || !access.isChatReadable(ctx)) {
      return {
        semanticRelations: [],
        interactions: [],
        note: INTERACTIONS_NOTE,
        sources: [],
        truncated: false,
      };
    }

    const entityQuery = options.entity?.trim();
    const focusUserId = entityQuery !== undefined
      ? undefined
      : (explicitUserId ?? ctx.requesterId);

    const seedNodes: NodeRow[] = [];
    if (entityQuery !== undefined) {
      const canonical = canonicalNodeKey('Entity', entityQuery);
      const lowered = entityQuery.toLowerCase();
      const rows = findEntityNodes.all(ctx.chatId, canonical, lowered, canonical);
      seedNodes.push(...rows);
    } else if (focusUserId !== undefined) {
      const node = findUserNode.get(ctx.chatId, focusUserId);
      if (node) seedNodes.push(node);
    }

    const semanticRelations: SocialSemanticRelation[] = [];
    const sources = new Map<string, ReplySource>();
    const seenEdges = new Set<string>();
    let truncated = false;

    if (seedNodes.length > 0) {
      let frontier = new Set<string>(seedNodes.map((n) => n.id));
      const visitedNodes = new Set<string>(frontier);

      for (let hop = 1; hop <= maxHops && frontier.size > 0; hop++) {
        const frontierJson = JSON.stringify([...frontier]);
        const edges = queryIncidentEdges(ctx, frontierJson);
        const nextFrontier = new Set<string>();

        for (const edge of edges) {
          if (seenEdges.has(edge.id)) continue;
          if (semanticRelations.length >= limit) {
            truncated = true;
            break;
          }
          seenEdges.add(edge.id);
          semanticRelations.push({
            from: formatGraphEndpoint(ctx, edge.sourceNodeType, edge.sourceKey, edge.sourceName),
            relation: edge.relationType,
            label: edge.label,
            to: formatGraphEndpoint(ctx, edge.targetNodeType, edge.targetKey, edge.targetName),
          });
          sources.set(`semantic_edge:${edge.id}`, { kind: 'semantic_edge', id: edge.id });

          if (!visitedNodes.has(edge.sourceNodeId)) {
            visitedNodes.add(edge.sourceNodeId);
            nextFrontier.add(edge.sourceNodeId);
          }
          if (!visitedNodes.has(edge.targetNodeId)) {
            visitedNodes.add(edge.targetNodeId);
            nextFrontier.add(edge.targetNodeId);
          }
        }
        frontier = nextFrontier;
        if (truncated) break;
      }
    }

    // Rule-based group interaction signals (only when focusing on a user).
    const interactions: SocialInteractionView[] = [];
    if (focusUserId !== undefined) {
      const tz = getConfig().timeZone ?? defaultTimeZone;
      const interactionResult = graph.read(ctx.chatId, focusUserId, Date.now());
      if (interactionResult.truncated) truncated = true;
      for (const item of interactionResult.interactions) {
        interactions.push({
          userId: item.userId,
          displayName: item.displayName,
          score: Number(item.score.toFixed(2)),
          signals: item.signals,
          lastInteractionAt: formatInstant(item.lastInteractionAt, tz),
        });
      }
      for (const src of interactionResult.sources) {
        sources.set(`${src.kind}:${src.id}`, src);
      }
    }

    return {
      semanticRelations,
      interactions,
      note: INTERACTIONS_NOTE,
      sources: [...sources.values()],
      truncated,
    };
  }

  return { inspectSocialContext };
}
