import type { IncomingMessage } from 'node:http';
import type { EngineInternals } from '../../engine/engine.js';
import type { BotRegistry } from '../../engine/registry.js';
import type { OneBotWsManager } from '../../onebot/ws-manager.js';
import type { createWebUiAuth } from '../auth.js';
import type { HostTokenStore } from '../host-tokens.js';
import type { ModelDownloadManager } from '../model-downloads.js';

export interface AdminRouteContext {
  readonly auth: ReturnType<typeof createWebUiAuth>;
  readonly hostTokens: HostTokenStore;
  readonly registry: BotRegistry;
  readonly onebotManager: OneBotWsManager;
  readonly modelDownloads: ModelDownloadManager;
  readonly dataDir: string;
  readonly basePath: string;
  readonly modelsDir: string;
  readonly trustProxy: boolean;
  isAuthenticated(req: IncomingMessage): boolean;
  buildCookieHeader(value: string, req: IncomingMessage, maxAge: number): string;
  resolveBotInternals(botIdRaw: string): Promise<EngineInternals>;
}
