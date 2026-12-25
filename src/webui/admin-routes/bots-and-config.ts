import type { IncomingMessage, ServerResponse } from 'node:http';
import { accountIdentity, botIdOf } from '../../common/identity.js';
import {
  mergePreservingMaskedSecrets,
  sanitizeConfigForClient,
  sanitizeOneBotConfig,
} from '../../config/config-file.js';
import type { BotOneBotConfig, OneBotConnectionMode } from '../../types.js';
import type {
  BotOneBotResponse,
  BotsOverviewListResponse,
  ConfigResponse,
} from '../admin-contract.js';
import { HttpError, readJsonBody, sendJson } from '../http-utils.js';
import { isExtractorConfigured, isOnnxEmbeddingPackageAvailable, listOnnxEmbeddingModels } from '../model-discovery.js';
import type { AdminRouteContext } from './context.js';

export async function handleGlobalAdminRoutes(
  ctx: AdminRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  apiPath: string,
  method: string,
  url: URL,
): Promise<boolean> {
  const { registry } = ctx;

  if (apiPath === '/bots' && method === 'GET') {
    const robots = registry.listRobots();
    const onebotStatuses = ctx.onebotManager.listStatuses();
    const hasRobot = robots.length > 0;
    const hasOneBotConfigured = robots.some((robot) => robot.onebot !== undefined && robot.onebot.mode !== 'disabled');
    const hasExtractorLlm =
      isExtractorConfigured(registry.getFileBaseline()) ||
      robots.some((robot) => isExtractorConfigured(registry.getEffectiveConfig(robot.botId)));
    const hasHostToken = ctx.hostTokens.listTokens().some((token) => token.disabledAt === null);
    const payload: BotsOverviewListResponse = {
      dataDir: ctx.dataDir,
      bots: registry.listBots(),
      robots: robots.map(({ onebot, ...rest }) => ({
        ...rest,
        ...(onebot ? { onebot: sanitizeOneBotConfig(onebot) } : {}),
      })),
      onebotStatuses,
      onboarding: {
        hasRobot,
        hasOneBotConfigured,
        hasExtractorLlm,
        hasHostToken,
      },
    };
    sendJson(res, 200, payload);
    return true;
  }

  if (apiPath === '/bots' && method === 'POST') {
    const body = await readJsonBody<Record<string, unknown>>(req);
    const { botId, platform, accountId, botName } = body as {
      botId?: unknown;
      platform?: unknown;
      accountId?: unknown;
      botName?: unknown;
    };
    if (typeof botId !== 'string' || typeof platform !== 'string' || typeof accountId !== 'string') {
      throw new HttpError(400, 'invalid_parameters', 'botId, platform and accountId are required');
    }
    if (botName === undefined || typeof botName !== 'string' || !botName.trim()) {
      throw new HttpError(400, 'invalid_parameters', 'botName is required');
    }
    try {
      const robot = await registry.createRobot({ botId, platform, accountId, botName });
      sendJson(res, 201, { ok: true, robot });
    } catch (error) {
      if (error instanceof TypeError) throw new HttpError(400, 'invalid_parameters', error.message);
      throw error;
    }
    return true;
  }

  if (apiPath === '/config' && method === 'GET') {
    const botIdRaw = url.searchParams.get('botId');
    const botId = botIdRaw ? botIdOf(botIdRaw) : undefined;
    const robot = botId === undefined ? undefined : registry.getRobot(botId);
    const snapshot = registry.getConfigSnapshot(robot?.botId);
    const payload: ConfigResponse = {
      globalFile: snapshot.fileBaseline,
      onnxPackageAvailable: isOnnxEmbeddingPackageAvailable(),
      onnxModels: listOnnxEmbeddingModels(ctx.modelsDir),
      ...(robot && snapshot.bot
        ? {
            bot: { botId: robot.botId, platform: robot.platform, accountId: robot.accountId },
            botFileOverride: snapshot.bot.fileOverride,
            effectiveConfig: snapshot.bot.effective,
            inheritedConfig: snapshot.bot.inherited,
          }
        : {}),
    };
    sendJson(res, 200, payload);
    return true;
  }

  if (apiPath === '/config/global' && method === 'PUT') {
    const body = await readJsonBody<Record<string, unknown>>(req);
    const next = mergePreservingMaskedSecrets(registry.getFileBaseline(), body);
    await registry.saveFileBaseline(next);
    sendJson(res, 200, {
      ok: true,
      globalFile: sanitizeConfigForClient(registry.getFileBaseline()),
    });
    return true;
  }

  const modelDownloadMatch = /^\/models\/embedding\/([^/]+)\/download$/.exec(apiPath);
  if (modelDownloadMatch) {
    const modelId = decodeURIComponent(modelDownloadMatch[1]!);
    if (method === 'GET') {
      const state = ctx.modelDownloads.status(modelId);
      if (!state) throw new HttpError(404, 'not_found', `No download task for embedding model: ${modelId}`);
      sendJson(res, 200, state);
      return true;
    }
    if (method === 'POST') {
      const state = ctx.modelDownloads.start(modelId);
      sendJson(res, state.status === 'downloading' ? 202 : 200, state);
      return true;
    }
  }

  const botConfigMatch = /^\/config\/bots\/([^/]+)$/.exec(apiPath);
  if (botConfigMatch && method === 'PUT') {
    const botId = botIdOf(decodeURIComponent(botConfigMatch[1]!));
    const body = await readJsonBody<Record<string, unknown>>(req);
    const next = mergePreservingMaskedSecrets(registry.getFileBotOverride(botId), body);
    await registry.saveFileBotOverride(botId, next);
    const snapshot = registry.getConfigSnapshot(botId);
    sendJson(res, 200, {
      ok: true,
      botFileOverride: snapshot.bot!.fileOverride,
      effectiveConfig: snapshot.bot!.effective,
      inheritedConfig: snapshot.bot!.inherited,
    });
    return true;
  }

  const robotMatch = /^\/bots\/([^/]+)$/.exec(apiPath);
  if (robotMatch && (method === 'PATCH' || method === 'DELETE')) {
    const botId = botIdOf(decodeURIComponent(robotMatch[1]!));
    if (method === 'DELETE') {
      const body = await readJsonBody<{ confirmBotId?: unknown }>(req);
      // Deleting removes the memory directory outright; require the operator to retype the id.
      if (body.confirmBotId !== botId) {
        throw new HttpError(400, 'confirm_mismatch', `confirmBotId must repeat ${botId}`);
      }
      try {
        await registry.deleteRobot(botId);
      } catch (error) {
        if (error instanceof TypeError) throw new HttpError(404, 'not_found', error.message);
        if ((error as NodeJS.ErrnoException).code === 'EBUSY' || (error as NodeJS.ErrnoException).code === 'EPERM') {
          throw new HttpError(409, 'store_locked', 'Stop the host process that holds this memory store first');
        }
        throw error;
      }
      sendJson(res, 200, { ok: true, botId });
      return true;
    }
    const body = await readJsonBody<Record<string, unknown>>(req);
    const { platform, accountId, botName } = body as {
      platform?: unknown;
      accountId?: unknown;
      botName?: unknown;
    };
    // Rebinding is atomic: both halves are required so a robot is never routed by half a binding.
    if (typeof platform !== 'string' || typeof accountId !== 'string') {
      throw new HttpError(400, 'invalid_parameters', 'platform and accountId are both required');
    }
    if (botName !== undefined && typeof botName !== 'string') {
      throw new HttpError(400, 'invalid_parameters', 'botName must be a string');
    }
    const current = registry.getRobot(botId);
    if (!current) throw new HttpError(404, 'not_found', `Unknown robot: ${botId}`);
    let wanted: ReturnType<typeof accountIdentity>;
    try {
      wanted = accountIdentity({ platform, accountId });
    } catch (error) {
      if (error instanceof TypeError) throw new HttpError(400, 'invalid_parameters', error.message);
      throw error;
    }
    const nickname = botName?.trim();
    try {
      // Only touch routing when it actually changed, so a nickname edit does not reopen the store.
      const bindingChanged = wanted.platform !== current.platform || wanted.accountId !== current.accountId;
      if (bindingChanged) {
        await registry.updateRobotBinding(botId, wanted);
      }
      if (botName !== undefined) await registry.updateRobotNickname(botId, nickname ?? '');
    } catch (error) {
      if (error instanceof TypeError) throw new HttpError(409, 'binding_conflict', error.message);
      throw error;
    }
    const updated = registry.getRobot(botId);
    sendJson(res, 200, { ok: true, robot: updated, botName: nickname ?? null });
    return true;
  }

  return false;
}

export async function handleBotOneBotRoute(
  ctx: AdminRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  botIdSeg: string,
  method: string,
): Promise<void> {
  const botId = botIdOf(decodeURIComponent(botIdSeg));
  const robot = ctx.registry.getRobot(botId);
  if (!robot) throw new HttpError(404, 'not_found', `Unknown robot: ${botId}`);
  const reversePath = `${ctx.basePath}/ws/onebot/${encodeURIComponent(robot.platform)}/${encodeURIComponent(robot.botId)}`;
  if (method === 'GET') {
    const payload: BotOneBotResponse = {
      botId: robot.botId,
      platform: robot.platform,
      accountId: robot.accountId,
      onebot: sanitizeOneBotConfig(robot.onebot),
      status: ctx.onebotManager.getStatus(robot.botId),
      reversePath,
    };
    sendJson(res, 200, payload);
    return;
  }
  const body = await readJsonBody<{
    mode?: unknown;
    url?: unknown;
    accessToken?: unknown;
    heartbeatTimeoutMs?: unknown;
  }>(req);
  const prevToken = robot.onebot?.accessToken;
  const rawResolved = body.accessToken === undefined ? prevToken : body.accessToken;
  const normalizedToken = typeof rawResolved === 'string' ? rawResolved.trim() : undefined;
  if (body.mode === 'reverse' && !normalizedToken) {
    throw new HttpError(
      400,
      'access_token_required',
      '反向 WebSocket 模式必须配置 Access Token（即便仅限本机回环也必须鉴权）',
    );
  }
  const nextOneBot: BotOneBotConfig = {
    mode: body.mode as OneBotConnectionMode,
    ...(typeof body.url === 'string' && body.url.trim() !== '' ? { url: body.url.trim() } : {}),
    ...(normalizedToken ? { accessToken: normalizedToken } : {}),
    ...(body.heartbeatTimeoutMs !== undefined ? { heartbeatTimeoutMs: body.heartbeatTimeoutMs as number } : {}),
  };
  const updated = await ctx.registry.updateRobotOneBot(botId, nextOneBot);
  sendJson(res, 200, {
    ok: true,
    botId: updated.botId,
    onebot: sanitizeOneBotConfig(updated.onebot),
    status: ctx.onebotManager.getStatus(updated.botId),
    reversePath,
  });
}
