import type { IncomingMessage, ServerResponse } from 'node:http';
import { SESSION_COOKIE_NAME } from '../auth.js';
import type { HostTokensResponse } from '../admin-contract.js';
import type { HostTokenBotScope } from '../host-tokens.js';
import { getClientIp, HttpError, isLoopbackAddress, parseCookies, readJsonBody, sendJson } from '../http-utils.js';
import type { AdminRouteContext } from './context.js';

export async function handlePublicAuthRoutes(
  ctx: AdminRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  apiPath: string,
  method: string,
): Promise<boolean> {
  if (apiPath === '/auth/session' && method === 'GET') {
    const setupRequired = ctx.auth.setupRequired;
    sendJson(res, 200, {
      authenticated: ctx.isAuthenticated(req),
      basePath: ctx.basePath,
      tokenSource: ctx.auth.tokenSource,
      setupRequired,
      setupAllowed: setupRequired && isLoopbackAddress(req.socket.remoteAddress),
    });
    return true;
  }

  if (apiPath === '/auth/setup' && method === 'POST') {
    if (!ctx.auth.setupRequired) {
      throw new HttpError(409, 'already_initialized', 'Admin token is already initialized');
    }
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      throw new HttpError(403, 'forbidden_non_loopback', 'Initial admin setup is only allowed from loopback');
    }
    const body = await readJsonBody<{ token?: unknown }>(req);
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    try {
      ctx.auth.initializeToken(token);
    } catch (error) {
      if (error instanceof RangeError) {
        throw new HttpError(400, 'invalid_token', '管理员访问令牌长度需在 16 到 512 个字符之间');
      }
      throw error;
    }
    const sessionId = ctx.auth.issueSession();
    sendJson(
      res,
      200,
      { ok: true, tokenSource: ctx.auth.tokenSource },
      { 'Set-Cookie': ctx.buildCookieHeader(sessionId, req, 86_400) },
    );
    return true;
  }

  if (apiPath === '/auth/login' && method === 'POST') {
    if (ctx.auth.setupRequired) {
      throw new HttpError(409, 'setup_required', '请先在本机完成首次管理员访问令牌初始化');
    }
    const clientIp = getClientIp(req, ctx.trustProxy);
    const rate = ctx.auth.checkRateLimit(clientIp);
    if (!rate.allowed) {
      throw new HttpError(429, 'too_many_attempts', 'Too many failed login attempts', {
        retryAfterMs: rate.retryAfterMs,
      });
    }
    const body = await readJsonBody<{ token?: unknown }>(req);
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    if (!ctx.auth.verifyToken(token)) {
      ctx.auth.recordAuthAttempt(clientIp, false);
      throw new HttpError(401, 'invalid_token', 'Invalid access token');
    }
    ctx.auth.recordAuthAttempt(clientIp, true);
    const sessionId = ctx.auth.issueSession();
    sendJson(
      res,
      200,
      { ok: true, tokenSource: ctx.auth.tokenSource },
      { 'Set-Cookie': ctx.buildCookieHeader(sessionId, req, 86_400) },
    );
    return true;
  }

  if (apiPath === '/auth/logout' && method === 'POST') {
    const cookies = parseCookies(req.headers.cookie);
    ctx.auth.revokeSession(cookies[SESSION_COOKIE_NAME]);
    sendJson(res, 200, { ok: true }, { 'Set-Cookie': ctx.buildCookieHeader('', req, 0) });
    return true;
  }

  return false;
}

export async function handleProtectedAuthAndTokenRoutes(
  ctx: AdminRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  apiPath: string,
  method: string,
): Promise<boolean> {
  if (apiPath === '/auth/rotate' && method === 'POST') {
    const body = await readJsonBody<{ token?: unknown }>(req);
    const nextToken = typeof body.token === 'string' ? body.token : undefined;
    const rotated = ctx.auth.rotateToken(nextToken);
    const nextSession = ctx.auth.issueSession();
    sendJson(
      res,
      200,
      { ok: true, token: rotated.token },
      { 'Set-Cookie': ctx.buildCookieHeader(nextSession, req, 86_400) },
    );
    return true;
  }

  if (apiPath === '/host-tokens' && method === 'GET') {
    const payload: HostTokensResponse = { tokens: ctx.hostTokens.listTokens() };
    sendJson(res, 200, payload);
    return true;
  }

  if (apiPath === '/host-tokens' && method === 'POST') {
    const body = await readJsonBody<{ name?: unknown; botIds?: unknown }>(req);
    const created = ctx.hostTokens.createToken({
      name: body.name as string,
      botIds: (body.botIds ?? '*') as HostTokenBotScope,
    });
    sendJson(res, 201, { ok: true, token: created });
    return true;
  }

  const hostTokenItemMatch = /^\/host-tokens\/([^/]+)$/.exec(apiPath);
  if (hostTokenItemMatch && method === 'DELETE') {
    const tokenId = decodeURIComponent(hostTokenItemMatch[1]!);
    const removed = ctx.hostTokens.removeToken(tokenId);
    if (!removed) throw new HttpError(404, 'not_found', `Unknown host token: ${tokenId}`);
    sendJson(res, 200, { ok: true, removed: true });
    return true;
  }

  const toggleHostTokenMatch = /^\/host-tokens\/([^/]+)\/(enable|disable)$/.exec(apiPath);
  if (toggleHostTokenMatch && method === 'POST') {
    const tokenId = decodeURIComponent(toggleHostTokenMatch[1]!);
    const enabled = toggleHostTokenMatch[2] === 'enable';
    const updated = ctx.hostTokens.setTokenEnabled(tokenId, enabled);
    if (!updated) throw new HttpError(404, 'not_found', `Unknown host token: ${tokenId}`);
    sendJson(res, 200, { ok: true, token: updated });
    return true;
  }

  return false;
}
