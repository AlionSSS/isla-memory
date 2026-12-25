import type { IncomingMessage, ServerResponse } from 'node:http';
import { editEpisode, listEpisodes, reextractEpisode } from '../../engine/admin-ops/episodes.js';
import { executeForget, inspectMemoryEvidence, listRawMessages, previewForget } from '../../engine/admin-ops/evidence.js';
import { getBotOverview, listChats, listSubjects } from '../../engine/admin-ops/overview.js';
import {
  createManualSemantic,
  editSemantic,
  listSemantics,
  resolveTentativeSemantic,
} from '../../engine/admin-ops/semantics.js';
import type { EngineInternals } from '../../engine/engine.js';
import type {
  EpisodeOutcome,
  EpisodeScopeType,
  MemoryScopeType,
  Scope,
  SemanticCategory,
  SemanticFacet,
  SemanticStatus,
  UserProfileSubCategory,
} from '../../types.js';
import { HttpError, queryBool, queryInt, readJsonBody, sendJson } from '../http-utils.js';
import type { AdminRouteContext } from './context.js';

export async function handleBotMemoryRoutes(
  _ctx: AdminRouteContext,
  internals: EngineInternals,
  _botId: string,
  req: IncomingMessage,
  res: ServerResponse,
  subPath: string,
  method: string,
  url: URL,
): Promise<boolean> {
  if (subPath === '/overview' && method === 'GET') {
    sendJson(res, 200, getBotOverview(internals));
    return true;
  }
  if (subPath === '/chats' && method === 'GET') {
    sendJson(res, 200, { items: listChats(internals) });
    return true;
  }
  if (subPath === '/subjects' && method === 'GET') {
    sendJson(res, 200, { items: listSubjects(internals) });
    return true;
  }
  if (subPath === '/episodes' && method === 'GET') {
    const scopeType = url.searchParams.get('scopeType') as EpisodeScopeType | null;
    const outcome = url.searchParams.get('outcome') as EpisodeOutcome | null;
    const sortBy = url.searchParams.get('sortBy') as 'end_ts' | 'created_at' | null;
    const chatId = url.searchParams.get('chatId');
    const q = url.searchParams.get('q');
    const salienceMin = queryInt(url, 'salienceMin');
    const salienceMax = queryInt(url, 'salienceMax');
    const semanticProcessed = queryBool(url, 'semanticProcessed');
    const editedOnly = queryBool(url, 'editedOnly');
    const offset = queryInt(url, 'offset');
    const limit = queryInt(url, 'limit');
    sendJson(
      res,
      200,
      listEpisodes(internals, {
        ...(scopeType ? { scopeType } : {}),
        ...(chatId ? { chatId } : {}),
        ...(outcome ? { outcome } : {}),
        ...(salienceMin !== undefined ? { salienceMin } : {}),
        ...(salienceMax !== undefined ? { salienceMax } : {}),
        ...(semanticProcessed !== undefined ? { semanticProcessed } : {}),
        ...(editedOnly !== undefined ? { editedOnly } : {}),
        ...(q ? { q } : {}),
        ...(sortBy ? { sortBy } : {}),
        ...(offset !== undefined ? { offset } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }),
    );
    return true;
  }

  const episodeEditMatch = /^\/episodes\/([^/]+)$/.exec(subPath);
  if (episodeEditMatch && method === 'PATCH') {
    const body = await readJsonBody<{
      topic?: string;
      summary?: string;
      outcome?: EpisodeOutcome;
      salienceScore?: number;
      reextractSemantic?: boolean;
    }>(req);
    const updated = editEpisode(internals, decodeURIComponent(episodeEditMatch[1]!), body);
    if (!updated) throw new HttpError(404, 'not_found', 'Episode not found');
    sendJson(res, 200, { episode: updated });
    return true;
  }

  const episodeReextractMatch = /^\/episodes\/([^/]+)\/reextract$/.exec(subPath);
  if (episodeReextractMatch && method === 'POST') {
    const result = reextractEpisode(internals, decodeURIComponent(episodeReextractMatch[1]!));
    if (!result.queued) throw new HttpError(404, 'not_found', 'Episode not found');
    sendJson(res, 200, result);
    return true;
  }

  if (subPath === '/semantics' && method === 'GET') {
    const scope = url.searchParams.get('scope') as Scope | null;
    if (scope && scope !== 'private' && scope !== 'group') {
      throw new TypeError('scope must be "private" or "group"');
    }
    const scopeType = url.searchParams.get('scopeType') as MemoryScopeType | null;
    const chatId = url.searchParams.get('chatId');
    const subjectId = url.searchParams.get('subjectId');
    const category = url.searchParams.get('category') as SemanticCategory | null;
    const subCategory = url.searchParams.get('subCategory') as UserProfileSubCategory | null;
    const status = url.searchParams.get('status') as SemanticStatus | null;
    const origin = url.searchParams.get('origin') as 'auto' | 'manual' | null;
    const editedOnly = queryBool(url, 'editedOnly');
    const q = url.searchParams.get('q');
    const sortBy = url.searchParams.get('sortBy') as 'last_supported_at' | 'created_at' | null;
    const offset = queryInt(url, 'offset');
    const limit = queryInt(url, 'limit');
    sendJson(
      res,
      200,
      listSemantics(internals, {
        ...(scope ? { scope } : {}),
        ...(scopeType ? { scopeType } : {}),
        ...(chatId ? { chatId } : {}),
        ...(subjectId ? { subjectId } : {}),
        ...(category ? { category } : {}),
        ...(subCategory ? { subCategory } : {}),
        ...(status ? { status } : {}),
        ...(origin ? { origin } : {}),
        ...(editedOnly !== undefined ? { editedOnly } : {}),
        ...(q ? { q } : {}),
        ...(sortBy ? { sortBy } : {}),
        ...(offset !== undefined ? { offset } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }),
    );
    return true;
  }

  if (subPath === '/semantics' && method === 'POST') {
    const body = await readJsonBody<{
      scopeType?: MemoryScopeType;
      chatId?: string;
      subjectId?: string | null;
      category?: SemanticCategory;
      subCategory?: UserProfileSubCategory | null;
      facet?: SemanticFacet | null;
      content?: string;
    }>(req);
    const created = createManualSemantic(internals, {
      scopeType: body.scopeType ?? 'dm',
      chatId: body.chatId ?? '',
      subjectId: body.subjectId ?? null,
      category: body.category ?? 'user_profile',
      subCategory: body.subCategory ?? null,
      ...(body.facet !== undefined ? { facet: body.facet } : {}),
      content: body.content ?? '',
    });
    sendJson(res, 201, { semantic: created });
    return true;
  }

  const semEditMatch = /^\/semantics\/([^/]+)$/.exec(subPath);
  if (semEditMatch && method === 'PATCH') {
    const body = await readJsonBody<{ content?: string }>(req);
    const updated = editSemantic(internals, decodeURIComponent(semEditMatch[1]!), body.content ?? '');
    if (!updated) throw new HttpError(404, 'not_found', 'Semantic memory not found');
    sendJson(res, 200, { semantic: updated });
    return true;
  }

  const semResolveMatch = /^\/semantics\/([^/]+)\/resolve$/.exec(subPath);
  if (semResolveMatch && method === 'POST') {
    const body = await readJsonBody<{ decision?: 'confirm' | 'expire' }>(req);
    if (body.decision !== 'confirm' && body.decision !== 'expire') {
      throw new TypeError('decision must be "confirm" or "expire"');
    }
    const updated = resolveTentativeSemantic(internals, decodeURIComponent(semResolveMatch[1]!), body.decision);
    if (!updated) throw new HttpError(404, 'not_found', 'Semantic memory not found or invalid state');
    sendJson(res, 200, { semantic: updated });
    return true;
  }

  if (subPath === '/raw' && method === 'GET') {
    const scope = url.searchParams.get('scope') as Scope | null;
    const chatId = url.searchParams.get('chatId');
    const includeRecalled = queryBool(url, 'includeRecalled');
    const q = url.searchParams.get('q');
    const offset = queryInt(url, 'offset');
    const limit = queryInt(url, 'limit');
    sendJson(
      res,
      200,
      listRawMessages(internals, {
        ...(scope ? { scope } : {}),
        ...(chatId ? { chatId } : {}),
        ...(includeRecalled !== undefined ? { includeRecalled } : {}),
        ...(q ? { q } : {}),
        ...(offset !== undefined ? { offset } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }),
    );
    return true;
  }

  const evidenceMatch = /^\/evidence\/([^/]+)$/.exec(subPath);
  if (evidenceMatch && method === 'GET') {
    const evidence = inspectMemoryEvidence(internals, decodeURIComponent(evidenceMatch[1]!));
    if (!evidence) throw new HttpError(404, 'not_found', 'Memory not found');
    sendJson(res, 200, evidence);
    return true;
  }

  if (subPath === '/forget/preview' && method === 'POST') {
    const body = await readJsonBody<{
      scope?: Scope;
      chatId?: string;
      targetUserId?: string | null;
      keyword?: string;
    }>(req);
    if (body.scope !== 'private' && body.scope !== 'group') throw new TypeError('scope must be private or group');
    if (!body.chatId) throw new TypeError('chatId is required');
    sendJson(
      res,
      200,
      previewForget(internals, {
        scope: body.scope,
        chatId: body.chatId,
        targetUserId: body.targetUserId ?? null,
        keyword: body.keyword ?? '',
      }),
    );
    return true;
  }

  if (subPath === '/forget' && method === 'POST') {
    const body = await readJsonBody<{
      scope?: Scope;
      chatId?: string;
      targetUserId?: string | null;
      keyword?: string;
    }>(req);
    if (body.scope !== 'private' && body.scope !== 'group') throw new TypeError('scope must be private or group');
    if (!body.chatId) throw new TypeError('chatId is required');
    const result = executeForget(internals, {
      scope: body.scope,
      chatId: body.chatId,
      targetUserId: body.targetUserId ?? null,
      keyword: body.keyword ?? '',
    });
    sendJson(res, 200, result);
    return true;
  }

  return false;
}
