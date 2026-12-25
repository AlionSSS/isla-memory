import { randomBytes } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import type { IncomingMessage, Server } from 'node:http';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccessDeniedError } from '../common/access.js';
import { writeFileAtomic } from '../common/fs.js';
import { botIdOf } from '../common/identity.js';
import { BotRegistry } from '../engine/registry.js';
import type { OneBotRuntimeStatus } from '../onebot/ws-manager.js';
import { createOneBotWsManager } from '../onebot/ws-manager.js';
import { DataDirLockedError } from '../storage/db.js';
import type { MemoryCoreConfig, RegistryOptions } from '../types.js';
import { createAdminApiHandler } from './admin-routes/index.js';
import { createApiV1Handler } from './api-v1.js';
import { createWebUiAuth, SESSION_COOKIE_NAME } from './auth.js';
import { createHostTokenStore } from './host-tokens.js';
import {
  HttpError,
  isHttpsRequest,
  isLoopbackAddress,
  normalizeBasePath,
  parseCookies,
  readJsonBody,
  safeStringEqual,
  sendJson,
} from './http-utils.js';
import { createModelDownloadManager } from './model-downloads.js';
import { createStaticAssetHandler, defaultStaticDir } from './static-assets.js';
import { createTurnSession } from './turn-session.js';

const SHUTDOWN_TOKEN_FILE_NAME = '.shutdown-token';
const PACKAGE_VERSION = (() => {
  try {
    const pkgPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : 'unknown';
  } catch {
    return 'unknown';
  }
})();

export interface StartWebUiOptions {
  readonly registry?: BotRegistry;
  readonly dataDir?: string;
  readonly config?: MemoryCoreConfig;
  readonly registryOptions?: RegistryOptions;
  readonly host?: string;
  readonly port?: number;
  readonly basePath?: string;
  readonly adminToken?: string;
  readonly staticDir?: string;
  readonly modelsDir?: string;
  readonly trustProxy?: boolean;
  readonly allowFirstRunSetup?: boolean;
  readonly enableShutdownEndpoint?: boolean;
  readonly onShutdownRequested?: () => void;
  readonly turnTtlMs?: number;
  readonly turnCloseGraceMs?: number;
  readonly maxTurns?: number;
  readonly onBotTurnsInvalidated?: (botId: string) => void;
}

export interface WebUiServerHandle {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly basePath: string;
  readonly tokenSource: 'option' | 'env' | 'file';
  readonly generatedToken?: string;
  readonly setupRequired: boolean;
  readonly shutdownTokenPath?: string;
  readonly registry: BotRegistry;
  readonly server: Server;
  readonly onebot: {
    readonly getStatus: (botId: string) => OneBotRuntimeStatus;
    readonly listStatuses: () => OneBotRuntimeStatus[];
    readonly reloadBot: (botId: string) => void;
  };
  readonly turns: {
    readonly invalidateByBot: (botId: string, reason?: string) => number;
    readonly size: () => number;
  };
  close(): Promise<void>;
}

function writeShutdownTokenFile(path: string, token: string): void {
  writeFileAtomic(path, `${token}\n`);
}

export async function startWebUiServer(options: StartWebUiOptions): Promise<WebUiServerHandle> {
  const ownsRegistry = options.registry === undefined;
  let registry: BotRegistry;
  if (options.registry) {
    registry = options.registry;
  } else {
    if (!options.dataDir) throw new TypeError('Either registry or dataDir is required');
    registry = new BotRegistry();
    await registry.init(options.dataDir, options.config, options.registryOptions);
  }

  const dataDir = registry.getDataDir();
  const auth = createWebUiAuth({
    dataDir,
    ...(options.adminToken !== undefined ? { adminToken: options.adminToken } : {}),
    ...(options.allowFirstRunSetup !== undefined ? { allowFirstRunSetup: options.allowFirstRunSetup } : {}),
  });
  const shutdownToken = options.enableShutdownEndpoint === true ? randomBytes(32).toString('base64url') : undefined;
  const shutdownTokenPath = shutdownToken ? join(dataDir, SHUTDOWN_TOKEN_FILE_NAME) : undefined;
  if (shutdownToken && shutdownTokenPath) {
    writeShutdownTokenFile(shutdownTokenPath, shutdownToken);
  }
  function cleanupShutdownToken(): void {
    if (!shutdownToken || !shutdownTokenPath) return;
    try {
      const current = readFileSync(shutdownTokenPath, 'utf8').trim();
      if (current === shutdownToken) unlinkSync(shutdownTokenPath);
    } catch {
      // Ignore missing or already-cleaned shutdown token files.
    }
  }
  const hostTokens = createHostTokenStore(dataDir);
  const turnSession = createTurnSession({
    registry,
    getEffectiveConfig: (botId) => registry.getEffectiveConfig(botId),
    ...(options.turnTtlMs !== undefined ? { ttlMs: options.turnTtlMs } : {}),
    ...(options.turnCloseGraceMs !== undefined ? { closeGraceMs: options.turnCloseGraceMs } : {}),
    ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
    ...(options.onBotTurnsInvalidated
      ? { onBotInvalidated: (botId) => options.onBotTurnsInvalidated?.(botId) }
      : {}),
  });
  const handleApiV1 = createApiV1Handler({
    registry,
    hostTokens,
    turnSession,
    readJsonBody,
    sendJson,
  });

  const basePath = normalizeBasePath(options.basePath);
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 17422;
  const trustProxy = options.trustProxy === true;
  const staticDir = resolve(options.staticDir ?? defaultStaticDir());
  const modelsDir = resolve(options.modelsDir ?? join(dataDir, 'models'));
  const modelDownloads = createModelDownloadManager({ modelRoot: modelsDir });
  const onebotManager = createOneBotWsManager({
    bots: registry,
    onFrame: (botId, rawText) => registry.ingestOneBotFrame(botId, rawText),
    basePath,
  });
  const serveStatic = createStaticAssetHandler(staticDir, basePath);

  function isAuthenticated(req: IncomingMessage): boolean {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      return auth.verifyToken(authHeader.slice(7).trim());
    }
    const cookies = parseCookies(req.headers.cookie);
    return auth.validateSession(cookies[SESSION_COOKIE_NAME]);
  }

  function buildCookieHeader(value: string, req: IncomingMessage, maxAge: number): string {
    const parts = [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
      'HttpOnly',
      'SameSite=Lax',
      `Path=${basePath || '/'}`,
      `Max-Age=${maxAge}`,
    ];
    if (isHttpsRequest(req, trustProxy)) parts.push('Secure');
    return parts.join('; ');
  }

  async function resolveBotInternals(botIdRaw: string) {
    const botId = botIdOf(decodeURIComponent(botIdRaw));
    const robot = registry.getRobot(botId);
    if (!robot) throw new HttpError(404, 'not_found', `Unknown robot: ${decodeURIComponent(botIdRaw)}`);
    return registry.getEngineInternalsById(robot.botId);
  }

  const handleApi = createAdminApiHandler({
    auth,
    hostTokens,
    registry,
    onebotManager,
    modelDownloads,
    dataDir,
    basePath,
    modelsDir,
    trustProxy,
    isAuthenticated,
    buildCookieHeader,
    resolveBotInternals,
  });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      let pathname = url.pathname;
      if (basePath) {
        if (pathname === basePath) {
          res.writeHead(302, { Location: `${basePath}/` });
          res.end();
          return;
        }
        if (!pathname.startsWith(`${basePath}/`)) {
          sendJson(res, 404, { error: 'not_found' });
          return;
        }
        pathname = pathname.slice(basePath.length);
      }

      if (pathname === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
        if (req.method === 'HEAD') {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end();
          return;
        }
        sendJson(res, 200, { ok: true, service: 'isla-memory', version: PACKAGE_VERSION });
        return;
      }

      if (pathname === '/__internal/shutdown' && req.method === 'POST') {
        if (!shutdownToken) {
          sendJson(res, 404, { error: 'not_found' });
          return;
        }
        if (!isLoopbackAddress(req.socket.remoteAddress)) {
          throw new HttpError(403, 'forbidden_non_loopback', 'Shutdown endpoint is only accessible from loopback');
        }
        const authHeader = req.headers.authorization;
        const candidate =
          typeof authHeader === 'string' && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        if (!candidate || !safeStringEqual(shutdownToken, candidate)) {
          throw new HttpError(401, 'unauthorized', 'Invalid shutdown token');
        }
        sendJson(res, 200, { ok: true, shuttingDown: true });
        setImmediate(() => {
          if (shutdownScheduled) return;
          shutdownScheduled = true;
          if (options.onShutdownRequested) {
            options.onShutdownRequested();
          } else {
            void closeHandle();
          }
        });
        return;
      }

      if (pathname === '/api/v1' || pathname.startsWith('/api/v1/')) {
        await handleApiV1(req, res, pathname.slice('/api/v1'.length) || '/');
        return;
      }

      if (pathname.startsWith('/admin/api/')) {
        await handleApi(req, res, pathname.slice('/admin/api'.length), url);
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'method_not_allowed' });
        return;
      }

      serveStatic(res, pathname);
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.code, message: error.message, ...(error.details ?? {}) });
        return;
      }
      if (error instanceof DataDirLockedError) {
        sendJson(res, 503, { error: 'database_busy', message: error.message });
        return;
      }
      if (error instanceof AccessDeniedError) {
        sendJson(res, 403, { error: 'forbidden', message: error.message });
        return;
      }
      if (error instanceof TypeError || error instanceof RangeError) {
        sendJson(res, 400, { error: 'bad_request', message: error.message });
        return;
      }
      sendJson(res, 500, { error: 'internal_error', message: (error as Error).message });
    }
  });

  server.on('upgrade', (req, socket, head) => {
    if (!onebotManager.handleUpgrade(req, socket, head)) {
      if (!socket.destroyed) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        socket.destroy();
      }
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  onebotManager.startAll();

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  const url = `http://${displayHost}:${actualPort}${basePath}/`;

  let shutdownScheduled = false;
  let closePromise: Promise<void> | null = null;
  const closeHandle = (): Promise<void> => {
    if (!closePromise) {
      closePromise = (async () => {
        try {
          turnSession.dispose();
          await onebotManager.close();
          await new Promise<void>((resolveClose, rejectClose) => {
            server.close((err) => (err ? rejectClose(err) : resolveClose()));
            server.closeAllConnections?.();
          });
          if (ownsRegistry) {
            await registry.shutdownAll();
          }
        } finally {
          cleanupShutdownToken();
        }
      })();
    }
    return closePromise;
  };

  return {
    url,
    host,
    port: actualPort,
    basePath,
    tokenSource: auth.tokenSource,
    ...(auth.generatedToken ? { generatedToken: auth.generatedToken } : {}),
    get setupRequired() {
      return auth.setupRequired;
    },
    ...(shutdownTokenPath ? { shutdownTokenPath } : {}),
    registry,
    server,
    onebot: {
      getStatus: (botId) => onebotManager.getStatus(botId),
      listStatuses: () => onebotManager.listStatuses(),
      reloadBot: (botId) => onebotManager.reloadBot(botId),
    },
    turns: {
      invalidateByBot: (botId, reason) => turnSession.invalidateByBot(botId, reason),
      size: () => turnSession.size(),
    },
    close: closeHandle,
  };
}
