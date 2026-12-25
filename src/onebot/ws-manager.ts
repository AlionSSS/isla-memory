import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { RawData } from 'ws';
import { safeStringEqual } from '../common/crypto.js';
import { botIdOf } from '../common/identity.js';
import { DEFAULT_ONEBOT_HEARTBEAT_TIMEOUT_MS } from '../config/robots-file.js';
import type { OneBotFrameIngestResult, RobotLifecycleEvent } from '../engine/registry.js';
import type { BotRegistration, OneBotConnectionMode } from '../types.js';

export type OneBotConnectionStatus = 'disabled' | 'connecting' | 'connected' | 'disconnected';

export interface OneBotRuntimeStatus {
  readonly botId: string;
  readonly mode: OneBotConnectionMode;
  readonly status: OneBotConnectionStatus;
  readonly lastEventAt: number | null;
  readonly lastError: string | null;
  readonly connectedAt: number | null;
}

export interface OneBotWsBotSource {
  listRobots(): readonly BotRegistration[];
  getRobot(botId: string): BotRegistration | undefined;
  onRobotChanged(listener: (event: RobotLifecycleEvent) => void): () => void;
}

export type OneBotFrameHandler = (
  botId: string,
  rawText: string,
) => Promise<OneBotFrameIngestResult> | OneBotFrameIngestResult;

export interface OneBotWsManagerOptions {
  readonly bots: OneBotWsBotSource;
  readonly onFrame: OneBotFrameHandler;
  readonly basePath?: string;
  readonly logger?: {
    warn(message: string): void;
    error(message: string): void;
  };
  readonly initialReconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
}

export interface OneBotWsManager {
  startAll(): void;
  reloadBot(botId: string): void;
  removeBot(botId: string): void;
  getStatus(botId: string): OneBotRuntimeStatus;
  listStatuses(): OneBotRuntimeStatus[];
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  close(): Promise<void>;
}

interface BotWsSlot {
  readonly botId: string;
  mode: OneBotConnectionMode;
  status: OneBotConnectionStatus;
  lastEventAt: number | null;
  lastError: string | null;
  connectedAt: number | null;
  socket: WebSocket | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  heartbeatTimer: ReturnType<typeof setTimeout> | null;
  pingTimer: ReturnType<typeof setTimeout> | null;
  reconnectAttempt: number;
  generation: number;
  processingTail: Promise<void>;
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  if (!socket.destroyed) {
    socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  }
}

function rawDataToText(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function extractBearerOrQueryToken(req: IncomingMessage, url: URL): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const queryToken = url.searchParams.get('access_token');
  if (queryToken?.trim()) return queryToken.trim();
  return undefined;
}

/**
 * Pure WebSocket transport adapter for built-in OneBot v11 forward and reverse connections.
 * Strictly inbound-only: manages auth, reconnects, and heartbeat watchdogs, and delivers
 * raw text frames to `onFrame` without interpreting protocol or domain rules.
 */
export function createOneBotWsManager(options: OneBotWsManagerOptions): OneBotWsManager {
  const {
    bots,
    onFrame,
    basePath = '',
    logger = console,
    initialReconnectDelayMs = 1_000,
    maxReconnectDelayMs = 30_000,
  } = options;

  const wss = new WebSocketServer({ noServer: true });
  const slots = new Map<string, BotWsSlot>();
  let closed = false;

  function findRobot(botId: string): BotRegistration | undefined {
    return bots.getRobot(botId);
  }

  function getOrCreateSlot(botId: string, mode: OneBotConnectionMode): BotWsSlot {
    let slot = slots.get(botId);
    if (!slot) {
      slot = {
        botId,
        mode,
        status: mode === 'disabled' ? 'disabled' : 'disconnected',
        lastEventAt: null,
        lastError: null,
        connectedAt: null,
        socket: null,
        reconnectTimer: null,
        heartbeatTimer: null,
        pingTimer: null,
        reconnectAttempt: 0,
        generation: 0,
        processingTail: Promise.resolve(),
      };
      slots.set(botId, slot);
    }
    return slot;
  }

  function clearHeartbeatTimers(slot: BotWsSlot): void {
    if (slot.pingTimer) {
      clearTimeout(slot.pingTimer);
      slot.pingTimer = null;
    }
    if (slot.heartbeatTimer) {
      clearTimeout(slot.heartbeatTimer);
      slot.heartbeatTimer = null;
    }
  }

  function clearTimers(slot: BotWsSlot): void {
    if (slot.reconnectTimer) {
      clearTimeout(slot.reconnectTimer);
      slot.reconnectTimer = null;
    }
    clearHeartbeatTimers(slot);
  }

  function closeSlotSocket(slot: BotWsSlot): void {
    clearTimers(slot);
    const ws = slot.socket;
    slot.socket = null;
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.terminate();
        }
      } catch {
        // Ignore close errors
      }
    }
  }

  function resetHeartbeatWatchdog(slot: BotWsSlot, generation: number, timeoutMs: number): void {
    clearHeartbeatTimers(slot);
    if (closed || slot.generation !== generation) return;
    const pingDelayMs = Math.max(1, Math.floor(timeoutMs / 2));
    slot.pingTimer = setTimeout(() => {
      slot.pingTimer = null;
      if (closed || slot.generation !== generation) return;
      const ws = slot.socket;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.ping();
        } catch {
          // Ignore ping errors; heartbeatTimer will terminate dead sockets.
        }
      }
    }, pingDelayMs);
    slot.pingTimer.unref();
    slot.heartbeatTimer = setTimeout(() => {
      slot.heartbeatTimer = null;
      if (closed || slot.generation !== generation) return;
      slot.lastError = `Heartbeat timeout after ${timeoutMs}ms`;
      logger.warn(`[onebot:${slot.botId}] ${slot.lastError}`);
      try {
        slot.socket?.terminate();
      } catch {
        // Ignore terminate errors
      }
    }, timeoutMs);
    slot.heartbeatTimer.unref();
  }

  async function processFrame(slot: BotWsSlot, rawText: string): Promise<void> {
    if (closed) return;
    const outcome = await onFrame(slot.botId, rawText);
    if (outcome.kind === 'invalid') return;

    slot.lastEventAt = Date.now();
    if (outcome.kind === 'rejected') {
      slot.lastError = outcome.reason;
      logger.warn(`[onebot:${slot.botId}] ${outcome.reason}`);
    } else if (outcome.kind === 'ignored' && outcome.reason === 'malformed' && outcome.detail) {
      logger.warn(`[onebot:${slot.botId}] Ignored malformed event: ${outcome.detail}`);
    }
  }

  function enqueueFrame(slot: BotWsSlot, generation: number, rawText: string): void {
    slot.processingTail = slot.processingTail
      .then(async () => {
        if (closed || slot.generation !== generation) return;
        await processFrame(slot, rawText);
      })
      .catch((error) => {
        if (slot.generation === generation) {
          slot.lastError = (error as Error).message;
        }
        logger.error(`[onebot:${slot.botId}] Failed to process frame: ${(error as Error).message}`);
      });
  }

  function attachSocket(
    slot: BotWsSlot,
    ws: WebSocket,
    generation: number,
    timeoutMs: number,
    onClosed?: () => void,
  ): void {
    ws.on('ping', () => {
      if (slot.generation === generation && slot.socket === ws) {
        resetHeartbeatWatchdog(slot, generation, timeoutMs);
      }
    });

    ws.on('pong', () => {
      if (slot.generation === generation && slot.socket === ws) {
        resetHeartbeatWatchdog(slot, generation, timeoutMs);
      }
    });

    ws.on('message', (data) => {
      if (closed || slot.generation !== generation || slot.socket !== ws) return;
      resetHeartbeatWatchdog(slot, generation, timeoutMs);
      enqueueFrame(slot, generation, rawDataToText(data));
    });

    ws.on('error', (error) => {
      if (slot.generation !== generation) return;
      slot.lastError = error.message;
    });

    ws.on('close', () => {
      if (slot.generation !== generation || slot.socket !== ws) return;
      clearTimers(slot);
      slot.socket = null;
      slot.status = 'disconnected';
      onClosed?.();
    });
  }

  function scheduleForwardReconnect(slot: BotWsSlot, generation: number): void {
    if (closed || slot.generation !== generation) return;
    const delay = Math.min(
      maxReconnectDelayMs,
      initialReconnectDelayMs * 2 ** slot.reconnectAttempt,
    );
    slot.reconnectAttempt = Math.min(slot.reconnectAttempt + 1, 10);
    slot.reconnectTimer = setTimeout(() => {
      slot.reconnectTimer = null;
      if (closed || slot.generation !== generation) return;
      const robot = findRobot(slot.botId);
      if (robot?.onebot?.mode !== 'forward' || !robot.onebot.url) return;
      connectForward(slot, robot, generation);
    }, delay);
    slot.reconnectTimer.unref();
  }

  function connectForward(slot: BotWsSlot, robot: BotRegistration, generation: number): void {
    if (closed || slot.generation !== generation) return;
    const cfg = robot.onebot;
    if (cfg?.mode !== 'forward' || !cfg.url) return;

    closeSlotSocket(slot);
    slot.status = 'connecting';
    const timeoutMs = cfg.heartbeatTimeoutMs ?? DEFAULT_ONEBOT_HEARTBEAT_TIMEOUT_MS;
    const headers: Record<string, string> = {};
    if (cfg.accessToken) headers.Authorization = `Bearer ${cfg.accessToken}`;

    let ws: WebSocket;
    try {
      ws = new WebSocket(cfg.url, { headers });
    } catch (error) {
      slot.status = 'disconnected';
      slot.lastError = (error as Error).message;
      scheduleForwardReconnect(slot, generation);
      return;
    }

    slot.socket = ws;

    ws.on('open', () => {
      if (closed || slot.generation !== generation || slot.socket !== ws) {
        ws.terminate();
        return;
      }
      slot.reconnectAttempt = 0;
      slot.status = 'connected';
      slot.connectedAt = Date.now();
      slot.lastError = null;
      resetHeartbeatWatchdog(slot, generation, timeoutMs);
    });

    attachSocket(slot, ws, generation, timeoutMs, () => {
      scheduleForwardReconnect(slot, generation);
    });
  }

  function reloadBot(botIdInput: string): void {
    if (closed) return;
    const botId = botIdOf(botIdInput);
    const robot = findRobot(botId);
    const existing = slots.get(botId);

    if (!robot) {
      if (existing) {
        existing.generation += 1;
        closeSlotSocket(existing);
        slots.delete(botId);
      }
      return;
    }

    const mode: OneBotConnectionMode = robot.onebot?.mode ?? 'disabled';
    const slot = getOrCreateSlot(botId, mode);
    slot.generation += 1;
    const generation = slot.generation;
    closeSlotSocket(slot);
    slot.mode = mode;
    slot.reconnectAttempt = 0;
    slot.lastError = null;
    slot.connectedAt = null;

    if (mode === 'disabled') {
      slot.status = 'disabled';
      return;
    }
    if (mode === 'reverse') {
      slot.status = 'disconnected';
      if (!robot.onebot?.accessToken?.trim()) {
        const msg = `Bot "${botId}" reverse WS is missing accessToken; inbound upgrades will be rejected (including loopback).`;
        slot.lastError = '反向 WS 未配置 Access Token，已拒绝入站连接（回环地址同样要求鉴权）';
        logger.error(`[isla-memory:onebot] ${msg}`);
      }
      return;
    }
    connectForward(slot, robot, generation);
  }

  function removeBot(botIdInput: string): void {
    const botId = botIdOf(botIdInput);
    const existing = slots.get(botId);
    if (!existing) return;
    existing.generation += 1;
    closeSlotSocket(existing);
    slots.delete(botId);
  }

  function startAll(): void {
    if (closed) return;
    for (const robot of bots.listRobots()) {
      reloadBot(robot.botId);
    }
  }

  function getStatus(botIdInput: string): OneBotRuntimeStatus {
    const botId = botIdOf(botIdInput);
    const slot = slots.get(botId);
    if (slot) {
      return {
        botId: slot.botId,
        mode: slot.mode,
        status: slot.status,
        lastEventAt: slot.lastEventAt,
        lastError: slot.lastError,
        connectedAt: slot.connectedAt,
      };
    }
    const robot = findRobot(botId);
    const mode: OneBotConnectionMode = robot?.onebot?.mode ?? 'disabled';
    return {
      botId,
      mode,
      status: mode === 'disabled' ? 'disabled' : 'disconnected',
      lastEventAt: null,
      lastError: null,
      connectedAt: null,
    };
  }

  function listStatuses(): OneBotRuntimeStatus[] {
    return bots.listRobots().map((robot) => getStatus(robot.botId));
  }

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if (closed) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return true;
    }

    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    let pathname = url.pathname;
    if (basePath) {
      if (!pathname.startsWith(`${basePath}/`)) return false;
      pathname = pathname.slice(basePath.length);
    }

    const match = /^\/ws\/onebot\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (!match) return false;

    let platform: string;
    let botId: string;
    try {
      platform = decodeURIComponent(match[1]!);
      botId = botIdOf(decodeURIComponent(match[2]!));
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return true;
    }

    const robot = findRobot(botId);
    if (!robot) {
      rejectUpgrade(socket, 404, 'Not Found');
      return true;
    }

    const cfg = robot.onebot;
    if (cfg?.mode !== 'reverse') {
      rejectUpgrade(socket, 403, 'Forbidden');
      return true;
    }

    if (robot.platform !== platform) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return true;
    }

    const expectedToken = cfg.accessToken?.trim();
    if (!expectedToken) {
      const slot = getOrCreateSlot(botId, 'reverse');
      slot.lastError = '反向 WS 未配置 Access Token，已拒绝入站连接（回环地址同样要求鉴权）';
      logger.error(`[isla-memory:onebot] Rejected reverse WS upgrade for "${botId}": accessToken is required even on loopback.`);
      rejectUpgrade(socket, 401, 'Unauthorized');
      return true;
    }
    const candidate = extractBearerOrQueryToken(req, url);
    if (!candidate || !safeStringEqual(expectedToken, candidate)) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return true;
    }

    const timeoutMs = cfg.heartbeatTimeoutMs ?? DEFAULT_ONEBOT_HEARTBEAT_TIMEOUT_MS;
    const slot = getOrCreateSlot(botId, 'reverse');

    wss.handleUpgrade(req, socket, head, (ws) => {
      if (closed) {
        ws.terminate();
        return;
      }
      // Replace any previous reverse socket for this bot cleanly.
      slot.generation += 1;
      const generation = slot.generation;
      closeSlotSocket(slot);

      slot.mode = 'reverse';
      slot.socket = ws;
      slot.status = 'connected';
      slot.connectedAt = Date.now();
      slot.lastError = null;
      resetHeartbeatWatchdog(slot, generation, timeoutMs);

      attachSocket(slot, ws, generation, timeoutMs);
    });

    return true;
  }

  const unsubscribeRobotChanges = bots.onRobotChanged((event) => {
    if (closed) return;
    if (event.type === 'deleted') {
      removeBot(event.botId);
    } else if (event.type === 'rebound' || event.type === 'onebot_updated') {
      reloadBot(event.botId);
    }
  });

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    unsubscribeRobotChanges();
    const pending: Promise<void>[] = [];
    for (const slot of slots.values()) {
      slot.generation += 1;
      closeSlotSocket(slot);
      pending.push(slot.processingTail.catch(() => {}));
    }
    slots.clear();
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // Ignore terminate errors
      }
    }
    await Promise.allSettled(pending);
    await new Promise<void>((resolveClose) => wss.close(() => resolveClose()));
  }

  return {
    startAll,
    reloadBot,
    removeBot,
    getStatus,
    listStatuses,
    handleUpgrade,
    close,
  };
}
