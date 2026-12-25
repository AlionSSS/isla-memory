import type { IncomingMessage, ServerResponse } from 'node:http';
import { botIdOf } from '../../common/identity.js';
import { assertSameOrigin, HttpError, sendJson } from '../http-utils.js';
import { handleProtectedAuthAndTokenRoutes, handlePublicAuthRoutes } from './auth-and-tokens.js';
import { handleBotGovernanceAndOpsRoutes } from './bot-governance.js';
import { handleBotMemoryRoutes } from './bot-memory.js';
import { handleBotOneBotRoute, handleGlobalAdminRoutes } from './bots-and-config.js';
import type { AdminRouteContext } from './context.js';

export type { AdminRouteContext } from './context.js';

export function createAdminApiHandler(ctx: AdminRouteContext) {
  return async function handleApi(req: IncomingMessage, res: ServerResponse, apiPath: string, url: URL): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      assertSameOrigin(req, ctx.trustProxy);
    }

    if (await handlePublicAuthRoutes(ctx, req, res, apiPath, method)) return;

    if (!ctx.isAuthenticated(req)) {
      throw new HttpError(401, 'unauthorized', 'Authentication required');
    }

    if (await handleProtectedAuthAndTokenRoutes(ctx, req, res, apiPath, method)) return;
    if (await handleGlobalAdminRoutes(ctx, req, res, apiPath, method, url)) return;

    const botMatch = /^\/bots\/([^/]+)(\/.*)$/.exec(apiPath);
    if (!botMatch) {
      throw new HttpError(404, 'not_found', `Unknown API endpoint: ${apiPath}`);
    }

    const [, botIdSeg, subPath] = botMatch;
    if (!botIdSeg || !subPath) {
      throw new HttpError(404, 'not_found', `Unknown API endpoint: ${apiPath}`);
    }

    if (subPath === '/onebot' && (method === 'GET' || method === 'PUT')) {
      await handleBotOneBotRoute(ctx, req, res, botIdSeg, method);
      return;
    }

    if (subPath === '/wake' && method === 'POST') {
      botIdOf(decodeURIComponent(botIdSeg));
      const internals = await ctx.resolveBotInternals(botIdSeg);
      sendJson(res, 200, { ok: true, bot: internals.bot });
      return;
    }

    const botId = botIdOf(decodeURIComponent(botIdSeg));
    const internals = await ctx.resolveBotInternals(botIdSeg);

    if (await handleBotMemoryRoutes(ctx, internals, botId, req, res, subPath, method, url)) return;
    if (await handleBotGovernanceAndOpsRoutes(ctx, internals, botId, req, res, subPath, method, url)) return;

    throw new HttpError(404, 'not_found', `Unknown bot API endpoint: ${subPath}`);
  };
}
