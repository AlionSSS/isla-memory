import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  addAdminScopeGrant,
  getGroupContextOverview,
  getUserProfileOverview,
  removeAdminScopeGrant,
  setAdminChatPolicy,
  setAdminGroupDmSync,
  setAdminSemanticExclusion,
  setAdminUserOptOut,
} from '../../engine/admin-ops/governance.js';
import { getGroupInteractionTopology, getSemanticGraph, runDiagnosticRecall } from '../../engine/admin-ops/graph-recall.js';
import { getPipelineStatus, triggerPipelineWorker } from '../../engine/admin-ops/pipeline-config.js';
import type { EngineInternals } from '../../engine/engine.js';
import type {
  EpisodeScopeType,
  Scope,
  SemanticCategory,
  SemanticGraphNodeType,
  SemanticGraphRelationType,
  SemanticStatus,
  UserProfileSubCategory,
} from '../../types.js';
import { queryInt, readJsonBody, sendJson } from '../http-utils.js';
import type { AdminRouteContext } from './context.js';

export async function handleBotGovernanceAndOpsRoutes(
  ctx: AdminRouteContext,
  internals: EngineInternals,
  _botId: string,
  req: IncomingMessage,
  res: ServerResponse,
  subPath: string,
  method: string,
  url: URL,
): Promise<boolean> {
  const userProfileMatch = /^\/profiles\/users\/([^/]+)$/.exec(subPath);
  if (userProfileMatch && method === 'GET') {
    sendJson(res, 200, getUserProfileOverview(internals, decodeURIComponent(userProfileMatch[1]!)));
    return true;
  }

  const groupProfileMatch = /^\/profiles\/groups\/([^/]+)$/.exec(subPath);
  if (groupProfileMatch && method === 'GET') {
    sendJson(res, 200, getGroupContextOverview(internals, decodeURIComponent(groupProfileMatch[1]!)));
    return true;
  }

  if (subPath === '/policies/dm-sync' && method === 'PUT') {
    const body = await readJsonBody<{ userId?: string; groupId?: string; enabled?: boolean }>(req);
    if (!body.userId || !body.groupId || typeof body.enabled !== 'boolean') {
      throw new TypeError('userId, groupId and enabled are required');
    }
    setAdminGroupDmSync(internals, body.userId, body.groupId, body.enabled);
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (subPath === '/policies/scope-grants' && method === 'POST') {
    const body = await readJsonBody<{
      userId?: string;
      sourceScopeType?: 'dm' | 'group_member';
      sourceGroupId?: string | null;
      subCategory?: '*' | UserProfileSubCategory;
      targetGroupId?: string;
    }>(req);
    if (!body.userId || !body.sourceScopeType || !body.subCategory || !body.targetGroupId) {
      throw new TypeError('userId, sourceScopeType, subCategory, targetGroupId are required');
    }
    const grant = addAdminScopeGrant(internals, {
      userId: body.userId,
      sourceScopeType: body.sourceScopeType,
      sourceGroupId: body.sourceGroupId ?? null,
      subCategory: body.subCategory,
      targetGroupId: body.targetGroupId,
    });
    sendJson(res, 201, { grant });
    return true;
  }

  const grantDeleteMatch = /^\/policies\/scope-grants\/([^/]+)$/.exec(subPath);
  if (grantDeleteMatch && method === 'DELETE') {
    const result = removeAdminScopeGrant(internals, decodeURIComponent(grantDeleteMatch[1]!));
    sendJson(res, 200, result);
    return true;
  }

  if (subPath === '/policies/exclusions' && method === 'PUT') {
    const body = await readJsonBody<{ semanticId?: string; targetGroupId?: string; excluded?: boolean }>(req);
    if (!body.semanticId || !body.targetGroupId || typeof body.excluded !== 'boolean') {
      throw new TypeError('semanticId, targetGroupId and excluded are required');
    }
    const result = setAdminSemanticExclusion(internals, body.semanticId, body.targetGroupId, body.excluded);
    sendJson(res, 200, result);
    return true;
  }

  if (subPath === '/policies/user-opt-out' && method === 'PUT') {
    const body = await readJsonBody<{ userId?: string; paused?: boolean }>(req);
    if (!body.userId || typeof body.paused !== 'boolean') throw new TypeError('userId and paused are required');
    setAdminUserOptOut(internals, body.userId, body.paused);
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (subPath === '/policies/chat' && method === 'PUT') {
    const body = await readJsonBody<{ scope?: Scope; chatId?: string; collectEnabled?: boolean }>(req);
    if (
      (body.scope !== 'private' && body.scope !== 'group') ||
      !body.chatId ||
      typeof body.collectEnabled !== 'boolean'
    ) {
      throw new TypeError('scope, chatId and collectEnabled are required');
    }
    setAdminChatPolicy(internals, body.scope, body.chatId, body.collectEnabled);
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (subPath === '/graphs/semantic' && method === 'GET') {
    const scopeType = url.searchParams.get('scopeType') as EpisodeScopeType | null;
    const chatId = url.searchParams.get('chatId');
    const status = url.searchParams.get('status') as SemanticStatus | null;
    const nodeTypesRaw = url.searchParams.get('nodeTypes');
    const relationTypesRaw = url.searchParams.get('relationTypes');
    const centerNodeId = url.searchParams.get('centerNodeId');
    const hops = queryInt(url, 'hops');
    const maxNodes = queryInt(url, 'maxNodes');
    const maxEdges = queryInt(url, 'maxEdges');
    sendJson(
      res,
      200,
      getSemanticGraph(internals, {
        ...(scopeType ? { scopeType } : {}),
        ...(chatId ? { chatId } : {}),
        ...(status ? { status } : {}),
        ...(nodeTypesRaw ? { nodeTypes: nodeTypesRaw.split(',').filter(Boolean) as SemanticGraphNodeType[] } : {}),
        ...(relationTypesRaw
          ? { relationTypes: relationTypesRaw.split(',').filter(Boolean) as SemanticGraphRelationType[] }
          : {}),
        ...(centerNodeId ? { centerNodeId } : {}),
        ...(hops === 1 || hops === 2 ? { hops } : {}),
        ...(maxNodes !== undefined ? { maxNodes } : {}),
        ...(maxEdges !== undefined ? { maxEdges } : {}),
      }),
    );
    return true;
  }

  const interactionGraphMatch = /^\/graphs\/interactions\/([^/]+)$/.exec(subPath);
  if (interactionGraphMatch && method === 'GET') {
    const maxMembers = queryInt(url, 'maxMembers');
    const maxEvidence = queryInt(url, 'maxEvidence');
    sendJson(
      res,
      200,
      getGroupInteractionTopology(internals, ctx.registry, decodeURIComponent(interactionGraphMatch[1]!), {
        ...(maxMembers !== undefined ? { maxMembers } : {}),
        ...(maxEvidence !== undefined ? { maxEvidence } : {}),
      }),
    );
    return true;
  }

  if (subPath === '/recall/diagnostic' && method === 'POST') {
    const body = await readJsonBody<{
      messageType?: Scope;
      chatId?: string;
      requesterId?: string;
      query?: string;
      memoryTypes?: Array<'episodic' | 'semantic'>;
      categories?: SemanticCategory[];
      retrievalMode?: 'hybrid' | 'fts';
      limit?: number;
      inspectFiltered?: boolean;
    }>(req);
    if (body.messageType !== 'private' && body.messageType !== 'group') {
      throw new TypeError('messageType must be "private" or "group"');
    }
    const result = await runDiagnosticRecall(internals, ctx.registry, {
      messageType: body.messageType,
      chatId: body.chatId ?? '',
      requesterId: body.requesterId ?? '',
      query: body.query ?? '',
      ...(body.memoryTypes ? { memoryTypes: body.memoryTypes } : {}),
      ...(body.categories ? { categories: body.categories } : {}),
      ...(body.retrievalMode ? { retrievalMode: body.retrievalMode } : {}),
      ...(body.limit !== undefined ? { limit: body.limit } : {}),
      ...(body.inspectFiltered !== undefined ? { inspectFiltered: body.inspectFiltered } : {}),
    });
    sendJson(res, 200, result);
    return true;
  }

  if (subPath === '/pipeline' && method === 'GET') {
    sendJson(res, 200, getPipelineStatus(internals));
    return true;
  }

  if (subPath === '/pipeline/trigger' && method === 'POST') {
    const body = await readJsonBody<{
      target?: 'episode' | 'semantic' | 'reflection' | 'ann';
      bypassBudget?: boolean;
      forceDue?: boolean;
    }>(req);
    if (
      body.target !== 'episode' &&
      body.target !== 'semantic' &&
      body.target !== 'reflection' &&
      body.target !== 'ann'
    ) {
      throw new TypeError('Invalid trigger target');
    }
    const outcome = await triggerPipelineWorker(internals, body.target, {
      ...(body.bypassBudget !== undefined ? { bypassBudget: body.bypassBudget } : {}),
      ...(body.forceDue !== undefined ? { forceDue: body.forceDue } : {}),
    });
    sendJson(res, 200, outcome);
    return true;
  }

  return false;
}
