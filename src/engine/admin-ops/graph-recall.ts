import type {
  EpisodeScopeType,
  GroupTopology,
  Scope,
  SemanticCategory,
  SemanticGraphNodeType,
  SemanticGraphRelationType,
  SemanticStatus,
} from '../../types.js';
import type { DiagnosticRecallResponse, SemanticGraphResponse } from '../../webui/admin-contract.js';
import type { EngineInternals } from '../engine.js';
import type { BotRegistry } from '../registry.js';

export type SemanticGraphResult = SemanticGraphResponse;

export function getSemanticGraph(
  internals: EngineInternals,
  options: {
    readonly scopeType?: EpisodeScopeType;
    readonly chatId?: string;
    readonly status?: SemanticStatus;
    readonly nodeTypes?: readonly SemanticGraphNodeType[];
    readonly relationTypes?: readonly SemanticGraphRelationType[];
    readonly centerNodeId?: string;
    readonly hops?: 1 | 2;
    readonly maxNodes?: number;
    readonly maxEdges?: number;
  },
): SemanticGraphResult {
  const { db } = internals;
  const maxNodes = Math.min(Math.max(options.maxNodes ?? 150, 10), 400);
  const maxEdges = Math.min(Math.max(options.maxEdges ?? 300, 10), 800);

  const edgePredicates = ['e.deleted = 0'];
  const edgeParams: Array<string | number> = [];
  if (options.scopeType) {
    edgePredicates.push('e.scope_type = ?');
    edgeParams.push(options.scopeType);
  }
  if (options.chatId) {
    edgePredicates.push('e.chat_id = ?');
    edgeParams.push(options.chatId);
  }
  if (options.status) {
    edgePredicates.push('e.status = ?');
    edgeParams.push(options.status);
  } else {
    edgePredicates.push("e.status IN ('confirmed', 'tentative')");
  }
  if (options.relationTypes && options.relationTypes.length > 0) {
    edgePredicates.push('e.relation_type IN (SELECT value FROM json_each(?))');
    edgeParams.push(JSON.stringify(options.relationTypes));
  }

  const rawEdges = db
    .prepare<
      Array<string | number>,
      {
        id: string;
        scopeType: EpisodeScopeType;
        chatId: string;
        sourceNodeId: string;
        targetNodeId: string;
        relationType: SemanticGraphRelationType;
        label: string;
        status: SemanticStatus;
        evidenceCount: number;
        lastSupportedAt: number;
      }
    >(`
      SELECT e.id, e.scope_type AS scopeType, e.chat_id AS chatId,
        e.source_node_id AS sourceNodeId, e.target_node_id AS targetNodeId,
        e.relation_type AS relationType, e.label, e.status,
        e.evidence_count AS evidenceCount, e.last_supported_at AS lastSupportedAt
      FROM semantic_graph_edges e
      WHERE ${edgePredicates.join(' AND ')}
      ORDER BY e.evidence_count DESC, e.last_supported_at DESC
    `)
    .all(...edgeParams);

  let candidateEdges = rawEdges;
  if (options.centerNodeId) {
    const hops = options.hops ?? 1;
    let frontier = new Set<string>([options.centerNodeId]);
    const visitedNodes = new Set<string>(frontier);
    const collectedEdges = new Map<string, (typeof rawEdges)[number]>();
    for (let h = 0; h < hops; h += 1) {
      const nextFrontier = new Set<string>();
      for (const edge of rawEdges) {
        if (frontier.has(edge.sourceNodeId) || frontier.has(edge.targetNodeId)) {
          collectedEdges.set(edge.id, edge);
          if (!visitedNodes.has(edge.sourceNodeId)) nextFrontier.add(edge.sourceNodeId);
          if (!visitedNodes.has(edge.targetNodeId)) nextFrontier.add(edge.targetNodeId);
        }
      }
      for (const id of nextFrontier) visitedNodes.add(id);
      frontier = nextFrontier;
    }
    candidateEdges = [...collectedEdges.values()];
  }

  const nodePredicates: string[] = [];
  const nodeParams: Array<string | number> = [];
  if (options.scopeType) {
    nodePredicates.push('n.scope_type = ?');
    nodeParams.push(options.scopeType);
  }
  if (options.chatId) {
    nodePredicates.push('n.chat_id = ?');
    nodeParams.push(options.chatId);
  }
  if (options.nodeTypes && options.nodeTypes.length > 0) {
    nodePredicates.push('n.node_type IN (SELECT value FROM json_each(?))');
    nodeParams.push(JSON.stringify(options.nodeTypes));
  }
  const nodeWhere = nodePredicates.length > 0 ? `WHERE ${nodePredicates.join(' AND ')}` : '';
  const allNodes = db
    .prepare<
      Array<string | number>,
      {
        id: string;
        scopeType: EpisodeScopeType;
        chatId: string;
        nodeType: SemanticGraphNodeType;
        canonicalKey: string;
        name: string;
      }
    >(`
      SELECT n.id, n.scope_type AS scopeType, n.chat_id AS chatId,
        n.node_type AS nodeType, n.canonical_key AS canonicalKey, n.name
      FROM semantic_graph_nodes n
      ${nodeWhere}
    `)
    .all(...nodeParams);
  const allowedNodeSet = new Set(allNodes.map((n) => n.id));
  const filteredEdges = candidateEdges.filter(
    (e) => allowedNodeSet.has(e.sourceNodeId) && allowedNodeSet.has(e.targetNodeId),
  );

  const selectedEdges = filteredEdges.slice(0, maxEdges);
  const degreeMap = new Map<string, number>();
  for (const edge of selectedEdges) {
    degreeMap.set(edge.sourceNodeId, (degreeMap.get(edge.sourceNodeId) ?? 0) + 1);
    degreeMap.set(edge.targetNodeId, (degreeMap.get(edge.targetNodeId) ?? 0) + 1);
  }

  const activeNodes = allNodes
    .filter((n) => degreeMap.has(n.id) || n.id === options.centerNodeId)
    .map((n) => ({ ...n, degree: degreeMap.get(n.id) ?? 0 }))
    .sort((a, b) => b.degree - a.degree || a.name.localeCompare(b.name));

  const selectedNodes = activeNodes.slice(0, maxNodes);
  const selectedNodeIds = new Set(selectedNodes.map((n) => n.id));
  const finalEdges = selectedEdges.filter(
    (e) => selectedNodeIds.has(e.sourceNodeId) && selectedNodeIds.has(e.targetNodeId),
  );

  const epMap = new Map<string, string[]>();
  if (finalEdges.length > 0) {
    const srcRows = db
      .prepare<[string], { edgeId: string; episodeId: string }>(`
        SELECT edge_id AS edgeId, episode_id AS episodeId
        FROM semantic_graph_edge_sources
        WHERE edge_id IN (SELECT value FROM json_each(?))
      `)
      .all(JSON.stringify(finalEdges.map((e) => e.id)));
    for (const row of srcRows) {
      const arr = epMap.get(row.edgeId);
      if (arr) arr.push(row.episodeId);
      else epMap.set(row.edgeId, [row.episodeId]);
    }
  }

  return {
    nodes: selectedNodes,
    edges: finalEdges.map((e) => ({ ...e, sourceEpisodeIds: epMap.get(e.id) ?? [] })),
    totalNodes: activeNodes.length,
    totalEdges: filteredEdges.length,
    truncated: activeNodes.length > selectedNodes.length || filteredEdges.length > finalEdges.length,
  };
}

export function getGroupInteractionTopology(
  internals: EngineInternals,
  registry: BotRegistry,
  groupId: string,
  options?: { readonly maxMembers?: number; readonly maxEvidence?: number },
): GroupTopology {
  const ctx = registry.createAccessContext(internals.bot, {
    requesterId: 'admin',
    role: 'bot_owner',
    capabilities: ['read_memory'],
    messageType: 'group',
    chatId: groupId,
  });
  return internals.recall.getGroupTopology(ctx, options);
}

export async function runDiagnosticRecall(
  internals: EngineInternals,
  registry: BotRegistry,
  params: {
    readonly messageType: Scope;
    readonly chatId: string;
    readonly requesterId: string;
    readonly query: string;
    readonly memoryTypes?: readonly ('episodic' | 'semantic')[];
    readonly categories?: readonly SemanticCategory[];
    readonly retrievalMode?: 'hybrid' | 'fts';
    readonly limit?: number;
    readonly inspectFiltered?: boolean;
  },
): Promise<DiagnosticRecallResponse> {
  const ctx = registry.createAccessContext(internals.bot, {
    requesterId: params.requesterId.trim() || params.chatId,
    role: 'user',
    capabilities: ['read_memory'],
    messageType: params.messageType,
    chatId: params.chatId.trim(),
  });
  return internals.recall.diagnosticSearch(ctx, {
    keywords: [params.query],
    ...(params.memoryTypes ? { memoryTypes: params.memoryTypes } : {}),
    ...(params.categories ? { categories: params.categories } : {}),
    retrievalMode: params.retrievalMode ?? 'hybrid',
    limit: params.limit ?? 10,
    inspectFiltered: params.inspectFiltered ?? true,
  });
}
