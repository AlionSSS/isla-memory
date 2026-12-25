import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AnnEvaluationHandle, AnnIndexInternalOptions } from '../vectors/index.js';
import { createAnnBuildAdmission } from '../vectors/index.js';
import { AccessAuthority } from '../common/access.js';
import { accountIdentity, accountKey, botIdOf } from '../common/identity.js';
import { isCollectible, mergeConfig } from '../config/config.js';
import {
  loadBotOverridesFile,
  loadCoreConfigFile,
  overlayCoreConfig,
  sanitizeConfigForClient,
  saveBotOverridesFile,
  saveCoreConfigFile,
} from '../config/config-file.js';
import { loadRobotsFile, normalizeBotOneBotConfig, saveRobotsFile } from '../config/robots-file.js';
import type { EmbeddingProvider } from '../llm/embedding.js';
import { embeddingProviderIdentity } from '../llm/embedding.js';
import { isRerankerEnabled, rerankerIdentity } from '../recall/reranker.js';
import { parseOneBotFrame } from '../onebot/frame-parser.js';
import { isImemCommandEvent } from '../protocol/imem-command.js';
import { normalizeEvent } from '../protocol/onebot.js';
import { acquireLock, childDirectory, openMemoryDb } from '../storage/db.js';
import type {
  AccessContext,
  AccessGrant,
  BotIdentity,
  BotOneBotConfig,
  BotRegistration,
  IMemoryCoreEngine,
  IReranker,
  MemoryCoreConfig,
  OneBotV11Event,
  PersistResult,
  RegistryOptions,
  ResolvedBotIdentity,
} from '../types.js';
import { createEngine, EngineClosedError, type EngineInternals } from './engine.js';

export interface DiskBotSummary {
  readonly botId: string;
  /** Null for a memory directory left on disk by a robot that is no longer registered. */
  readonly platform: string | null;
  readonly accountId: string | null;
  readonly registered: boolean;
  /** Social nickname (`botName`) the robot renders itself with; null when never set. */
  readonly botName: string | null;
  readonly state: 'running' | 'idle';
  readonly lastActiveAt: number | null;
  readonly dbBytes: number;
  readonly dbUpdatedAt: number;
  readonly lockedExternally: boolean;
}

export interface CreateRobotInput {
  readonly botId: string;
  readonly platform: string;
  readonly accountId: string;
  /** Social nickname (`botName`), stored on the robot record. */
  readonly botName?: string;
}

export interface RobotBindingInput {
  readonly platform: string;
  readonly accountId: string;
}

export type RobotLifecycleEvent =
  | { readonly type: 'created'; readonly botId: string; readonly robot: BotRegistration }
  | { readonly type: 'rebound'; readonly botId: string; readonly robot: BotRegistration }
  | { readonly type: 'onebot_updated'; readonly botId: string; readonly robot: BotRegistration }
  | { readonly type: 'deleted'; readonly botId: string };

export type OneBotFrameIngestResult =
  | { readonly kind: 'invalid' }
  | {
      readonly kind: 'ignored';
      readonly reason:
        | 'meta_event'
        | 'non_event'
        | 'unknown_robot'
        | 'message_sent'
        | 'imem_command'
        | 'malformed'
        | 'unsupported'
        | 'not_collectible';
      readonly detail?: string;
    }
  | { readonly kind: 'rejected'; readonly reason: string }
  | { readonly kind: 'accepted'; readonly result: PersistResult };

export interface BotConfigSnapshot {
  readonly botId: string;
  readonly fileOverride: Record<string, unknown>;
  readonly inherited: Record<string, unknown>;
  readonly effective: Record<string, unknown>;
}

export interface ConfigSnapshot {
  readonly fileBaseline: Record<string, unknown>;
  readonly effectiveGlobal: Record<string, unknown>;
  readonly bot?: BotConfigSnapshot;
}

interface Lease {
  readonly engine: IMemoryCoreEngine;
  readonly internals: EngineInternals;
  readonly close: () => Promise<void>;
  readonly touch: () => void;
  lastActiveAt: number;
}

type SetupAnn = (bot: ResolvedBotIdentity, db: ReturnType<typeof openMemoryDb>, botDir: string) => {
  readonly options?: AnnIndexInternalOptions;
  readonly onCreated?: (ann: AnnEvaluationHandle) => void;
} | undefined;
const evaluationAnns = new WeakMap<BotRegistry, SetupAnn>();

// Internal evaluation entry point for production ANN index fault/lifecycle tests under real Registry leases.
export function createAnnEvaluationRegistry(setup: SetupAnn): BotRegistry {
  const registry = new BotRegistry();
  evaluationAnns.set(registry, setup);
  return registry;
}

type CustomEmbeddingProvider = Extract<EmbeddingProvider, { mode: 'custom_provider' }>;

/** Tracks shared provider/reranker instances across configs so idle bot eviction preserves them until unreferenced or shutdown. */
class DisposableTracker<T extends { readonly dispose?: () => Promise<void> | void }> {
  readonly #items = new Set<T>();
  #disposed = new WeakSet<object>();

  constructor(private readonly getIdentity: (item: T) => object | undefined) {}

  track(item: T | undefined): void {
    if (item) this.#items.add(item);
  }

  isReferenced(item: T, activeItems: Iterable<T | undefined>): boolean {
    const rawId = this.getIdentity(item) ?? item;
    for (const active of activeItems) {
      if (active && (this.getIdentity(active) ?? active) === rawId) return true;
    }
    return false;
  }

  dispose(item: T): Promise<void> | undefined {
    this.#items.delete(item);
    if (!item.dispose) return undefined;
    const rawId = this.getIdentity(item) ?? item;
    if (this.#disposed.has(rawId)) return undefined;
    this.#disposed.add(rawId);
    return Promise.resolve().then(() => item.dispose!());
  }

  disposeAll(): Promise<void>[] {
    const tasks: Promise<void>[] = [];
    for (const item of [...this.#items]) {
      const pending = this.dispose(item);
      if (pending) tasks.push(pending);
    }
    return tasks;
  }

  clear(): void {
    this.#items.clear();
    this.#disposed = new WeakSet<object>();
  }
}

export class BotRegistry {
  #dataDir: string | undefined;
  #botsDir: string | undefined;
  #authority = new AccessAuthority();
  /** Internal runtime overrides (used by tests to inject fake providers without touching disk). */
  #runtimeOverrides: MemoryCoreConfig = {};
  #runtimeBotOverrides: Record<string, MemoryCoreConfig> = {};
  #fileBaseline: MemoryCoreConfig = {};
  #fileBotOverrides: Record<string, MemoryCoreConfig> = {};
  #defaults: MemoryCoreConfig = {};
  readonly #robots = new Map<string, BotRegistration>();
  readonly #accounts = new Map<string, string>();
  readonly #configs = new Map<string, MemoryCoreConfig>();
  readonly #leases = new Map<string, Lease>();
  readonly #closing = new Map<string, Promise<void>>();
  readonly #customProviders = new DisposableTracker<CustomEmbeddingProvider>(embeddingProviderIdentity);
  readonly #rerankers = new DisposableTracker<IReranker>(rerankerIdentity);
  readonly #tryAcquireBuildSlot = createAnnBuildAdmission();
  readonly #invalidationListeners = new Set<(botId: string, reason: string) => void>();
  readonly #robotListeners = new Set<(event: RobotLifecycleEvent) => void>();
  #idleMs = 30 * 60 * 1000;

  onBotInvalidated(listener: (botId: string, reason: string) => void): () => void {
    this.#invalidationListeners.add(listener);
    return () => {
      this.#invalidationListeners.delete(listener);
    };
  }

  onRobotChanged(listener: (event: RobotLifecycleEvent) => void): () => void {
    this.#robotListeners.add(listener);
    return () => {
      this.#robotListeners.delete(listener);
    };
  }

  #emitBotInvalidated(botId: string, reason: string): void {
    for (const listener of [...this.#invalidationListeners]) {
      try {
        listener(botId, reason);
      } catch (error) {
        process.emitWarning(`Bot invalidation listener failed for ${botId}: ${String(error)}`);
      }
    }
  }

  #emitRobotChanged(event: RobotLifecycleEvent): void {
    for (const listener of [...this.#robotListeners]) {
      try {
        listener(event);
      } catch (error) {
        process.emitWarning(`Robot lifecycle listener failed for ${event.botId}: ${String(error)}`);
      }
    }
  }

  #mergeOpts(): { readonly dataDir?: string } | undefined {
    return this.#dataDir === undefined ? undefined : { dataDir: this.#dataDir };
  }

  #resolveBotConfig(key: string, options: { readonly includeFileOverride?: boolean } = {}): MemoryCoreConfig {
    const fileOverride = this.#fileBotOverrides[key];
    const runtimeOverride = this.#runtimeBotOverrides[key];
    const mergeOpts = this.#mergeOpts();
    let resolved = this.#defaults;
    if (fileOverride && options.includeFileOverride !== false) resolved = mergeConfig(resolved, fileOverride, mergeOpts);
    if (runtimeOverride) resolved = mergeConfig(resolved, runtimeOverride, mergeOpts);
    // The social nickname is part of the robot record, so it always wins over capability overrides.
    const nickname = this.#robots.get(key)?.botName;
    if (nickname) resolved = mergeConfig(resolved, { botName: nickname }, mergeOpts);
    return resolved;
  }

  #rebuildAllConfigs(): void {
    this.#defaults = mergeConfig({}, overlayCoreConfig(this.#fileBaseline, this.#runtimeOverrides), this.#mergeOpts());
    this.#trackConfigResources(this.#defaults);
    const allKeys = new Set([
      ...Object.keys(this.#fileBotOverrides),
      ...Object.keys(this.#runtimeBotOverrides),
      ...this.#robots.keys(),
      ...this.#configs.keys(),
    ]);
    for (const key of allKeys) {
      const hasOverride = this.#fileBotOverrides[key] !== undefined || this.#runtimeBotOverrides[key] !== undefined;
      // A robot with only a nickname still needs its own resolved config, otherwise it falls back to
      // the defaults and renders itself without a name.
      if (!hasOverride && this.#robots.get(key)?.botName === undefined) {
        this.#configs.delete(key);
        continue;
      }
      const next = this.#resolveBotConfig(key);
      this.#configs.set(key, next);
      this.#trackConfigResources(next);
    }
  }

  #requireDataDir(): string {
    if (this.#dataDir === undefined) throw new Error('Registry is not initialized');
    return this.#dataDir;
  }

  #requireBotsDir(): string {
    if (this.#botsDir === undefined) throw new Error('Registry is not initialized');
    return this.#botsDir;
  }

  #botDir(botId: string): string {
    return childDirectory(this.#requireBotsDir(), botId);
  }

  #remember(robot: BotRegistration): void {
    this.#robots.set(robot.botId, robot);
    this.#accounts.set(accountKey(robot), robot.botId);
  }

  #persistRobots(): void {
    saveRobotsFile(this.#requireDataDir(), [...this.#robots.values()]);
  }

  #forget(botId: string): void {
    const robot = this.#robots.get(botId);
    if (!robot) return;
    this.#robots.delete(botId);
    this.#accounts.delete(accountKey(robot));
  }

  /** Resolves an explicitly registered account to its robot; never auto-creates a store. */
  #requireRobot(input: BotIdentity): BotRegistration {
    const account = accountIdentity(input);
    const key = accountKey(account);
    const known = this.#accounts.get(key);
    const robot = known === undefined ? undefined : this.#robots.get(known);
    if (!robot) throw new TypeError(`Robot is not registered for account ${key}`);
    return robot;
  }

  #listBotsFromDisk(): DiskBotSummary[] {
    const botsDir = this.#botsDir;
    if (botsDir === undefined) return [];
    const results = new Map<string, DiskBotSummary>();
    const describe = (botId: string, state: 'running' | 'idle', lastActiveAt: number | null): void => {
      const robot = this.#robots.get(botId);
      const dbPath = join(botsDir, botId, 'memory.db');
      let dbBytes = 0;
      let dbUpdatedAt = lastActiveAt ?? 0;
      try {
        const st = statSync(dbPath);
        dbBytes = st.size;
        dbUpdatedAt = st.mtimeMs;
      } catch {
        // A registered robot may not have been opened yet.
      }
      results.set(botId, {
        botId,
        platform: robot?.platform ?? null,
        accountId: robot?.accountId ?? null,
        registered: robot !== undefined,
        botName: robot?.botName ?? null,
        state,
        lastActiveAt,
        dbBytes,
        dbUpdatedAt,
        lockedExternally: false,
      });
    };
    for (const [botId, lease] of this.#leases.entries()) describe(botId, 'running', lease.lastActiveAt);
    for (const robot of this.#robots.values()) {
      if (!results.has(robot.botId)) describe(robot.botId, 'idle', null);
    }
    try {
      for (const entry of readdirSync(botsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || results.has(entry.name)) continue;
        if (!existsSync(join(botsDir, entry.name, 'memory.db'))) continue;
        describe(entry.name, 'idle', null);
      }
    } catch {
      // ignore read errors on botsDir
    }
    return [...results.values()].sort((a, b) => (
      (a.state === b.state ? 0 : a.state === 'running' ? -1 : 1)
      || (b.lastActiveAt ?? b.dbUpdatedAt) - (a.lastActiveAt ?? a.dbUpdatedAt)
      || a.botId.localeCompare(b.botId)
    ));
  }

  #trackConfigResources(config: MemoryCoreConfig): void {
    if (config.embedding?.mode === 'custom_provider') this.#customProviders.track(config.embedding);
    if (isRerankerEnabled(config.reranker)) this.#rerankers.track(config.reranker);
  }

  *#allActiveProviders(): Iterable<CustomEmbeddingProvider | undefined> {
    if (this.#defaults.embedding?.mode === 'custom_provider') yield this.#defaults.embedding;
    for (const config of this.#configs.values()) {
      if (config.embedding?.mode === 'custom_provider') yield config.embedding;
    }
  }

  *#allActiveRerankers(): Iterable<IReranker | undefined> {
    if (isRerankerEnabled(this.#defaults.reranker)) yield this.#defaults.reranker;
    for (const config of this.#configs.values()) {
      if (isRerankerEnabled(config.reranker)) yield config.reranker;
    }
  }

  async init(dataDir: string, runtimeOverrides: MemoryCoreConfig = {}, options: RegistryOptions = {}): Promise<void> {
    if (this.#botsDir !== undefined) throw new Error('Registry is already initialized');
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major === undefined || !(major >= 24 || (major === 22 && (minor ?? 0) >= 19))) {
      throw new Error('Node.js ^22.19.0 || >=24.0.0 is required');
    }
    if (!dataDir.trim()) throw new TypeError('dataDir is required');
    const idleMs = options.idleBotEvictMs ?? this.#idleMs;
    if (!Number.isInteger(idleMs) || idleMs < 1 || idleMs > 2_147_483_647) {
      throw new RangeError('idleBotEvictMs must be a positive timer duration');
    }
    const fileBaseline = loadCoreConfigFile(dataDir);
    const fileBotOverrides = loadBotOverridesFile(dataDir);
    const robots = loadRobotsFile(dataDir);
    const runtimeBotOverrides: Record<string, MemoryCoreConfig> = {};
    for (const [key, value] of Object.entries(options.botConfigOverrides ?? {})) {
      if (botIdOf(key) !== key) throw new TypeError(`Invalid bot override key: ${key}`);
      runtimeBotOverrides[key] = value;
    }
    for (const key of Object.keys(fileBotOverrides)) {
      if (botIdOf(key) !== key) throw new TypeError(`Invalid bot override key in isla-memory.bots.json: ${key}`);
    }
    // Validate and merge configs before committing directory state so failed init() stays retryable.
    const mergeOpts = { dataDir: resolve(dataDir) };
    const nextDefaults = mergeConfig({}, overlayCoreConfig(fileBaseline, runtimeOverrides), mergeOpts);
    const resolvedOverrides = new Map<string, MemoryCoreConfig>();
    for (const key of new Set([...Object.keys(fileBotOverrides), ...Object.keys(runtimeBotOverrides)])) {
      let resolved = nextDefaults;
      if (fileBotOverrides[key]) resolved = mergeConfig(resolved, fileBotOverrides[key], mergeOpts);
      if (runtimeBotOverrides[key]) resolved = mergeConfig(resolved, runtimeBotOverrides[key], mergeOpts);
      resolvedOverrides.set(key, resolved);
    }

    const root = resolve(dataDir);
    mkdirSync(root, { recursive: true });
    const realRoot = realpathSync(root);
    this.#dataDir = realRoot;
    this.#botsDir = childDirectory(realRoot, 'bots');
    this.#idleMs = idleMs;
    this.#runtimeOverrides = runtimeOverrides;
    this.#runtimeBotOverrides = runtimeBotOverrides;
    this.#fileBaseline = fileBaseline;
    this.#fileBotOverrides = fileBotOverrides;
    this.#defaults = nextDefaults;
    for (const robot of robots) this.#remember(robot);
    this.#trackConfigResources(nextDefaults);
    for (const [key, resolved] of resolvedOverrides.entries()) {
      this.#configs.set(key, resolved);
      this.#trackConfigResources(resolved);
    }
  }

  getDataDir(): string {
    return this.#requireDataDir();
  }

  getBotsDir(): string {
    return this.#requireBotsDir();
  }

  getFileBaseline(): MemoryCoreConfig {
    return this.#fileBaseline;
  }

  async saveFileBaseline(nextConfig: MemoryCoreConfig): Promise<void> {
    const saved = saveCoreConfigFile(this.#requireDataDir(), nextConfig);
    this.#fileBaseline = saved;
    this.#rebuildAllConfigs();
    for (const [key, lease] of this.#leases.entries()) {
      const resolved = this.#configs.get(key) ?? this.#defaults;
      lease.internals.applyResolvedConfig(resolved);
    }
  }

  getFileBotOverride(botId: string): MemoryCoreConfig {
    return this.#fileBotOverrides[botIdOf(botId)] ?? {};
  }

  async saveFileBotOverride(botId: string, nextOverride: MemoryCoreConfig): Promise<void> {
    const key = botIdOf(botId);
    const nextMap = { ...this.#fileBotOverrides };
    if (Object.keys(nextOverride).length === 0) delete nextMap[key];
    else nextMap[key] = nextOverride;
    const savedMap = saveBotOverridesFile(this.#requireDataDir(), nextMap);
    this.#fileBotOverrides = savedMap;
    this.#rebuildAllConfigs();
    const lease = this.#leases.get(key);
    if (!lease) return;
    const resolved = this.#configs.get(key) ?? this.#defaults;
    lease.internals.applyResolvedConfig(resolved);
  }

  getEffectiveConfig(botId: string): MemoryCoreConfig {
    const key = botIdOf(botId);
    return this.#configs.get(key) ?? this.#defaults;
  }

  getInheritedConfig(botId: string): MemoryCoreConfig {
    return this.#resolveBotConfig(botIdOf(botId), { includeFileOverride: false });
  }

  getConfigSnapshot(botId?: string): ConfigSnapshot {
    const fileBaseline = sanitizeConfigForClient(this.#fileBaseline);
    const effectiveGlobal = sanitizeConfigForClient(this.#defaults, this.#fileBaseline);
    if (botId === undefined) {
      return { fileBaseline, effectiveGlobal };
    }
    const key = botIdOf(botId);
    const rawBotOverride = this.#fileBotOverrides[key] ?? {};
    const bot: BotConfigSnapshot = {
      botId: key,
      fileOverride: sanitizeConfigForClient(rawBotOverride),
      inherited: sanitizeConfigForClient(this.getInheritedConfig(key), this.#fileBaseline),
      effective: sanitizeConfigForClient(this.getEffectiveConfig(key), rawBotOverride, this.#fileBaseline),
    };
    return { fileBaseline, effectiveGlobal, bot };
  }

  listBots(): DiskBotSummary[] {
    return this.#listBotsFromDisk();
  }

  listRobots(): BotRegistration[] {
    return [...this.#robots.values()];
  }

  getRobot(botId: string): BotRegistration | undefined {
    return this.#robots.get(botIdOf(botId));
  }

  findRobotByAccount(input: BotIdentity): BotRegistration | undefined {
    const botId = this.#accounts.get(accountKey(accountIdentity(input)));
    return botId === undefined ? undefined : this.#robots.get(botId);
  }

  /** Creates a robot up front: the id is fixed now and the empty memory store exists immediately. */
  async createRobot(input: CreateRobotInput): Promise<BotRegistration> {
    const botId = botIdOf(input.botId);
    if (this.#robots.has(botId)) throw new TypeError(`Robot already exists: ${botId}`);
    const account = accountIdentity({ platform: input.platform, accountId: input.accountId });
    if (this.#accounts.has(accountKey(account))) {
      throw new TypeError(`Account ${accountKey(account)} is already bound to another robot`);
    }
    const nickname = input.botName?.trim();
    const robot: BotRegistration = Object.freeze({
      botId,
      platform: account.platform,
      accountId: account.accountId,
      ...(nickname ? { botName: nickname } : {}),
      createdAt: Date.now(),
    });
    const botDir = this.#botDir(botId);
    mkdirSync(botDir, { recursive: true });
    const unlock = acquireLock(botDir);
    try {
      openMemoryDb(botDir, this.#configs.get(botId)?.sqliteSynchronous ?? 'NORMAL').close();
    } catch (error) {
      unlock();
      throw error;
    }
    unlock();
    this.#remember(robot);
    this.#persistRobots();
    this.#rebuildAllConfigs();
    this.#emitRobotChanged({ type: 'created', botId, robot });
    return robot;
  }

  /** Renames the robot. Content and routing stay untouched, and an open engine picks it up in place. */
  async updateRobotNickname(botIdInput: string, nicknameInput: unknown): Promise<BotRegistration> {
    const botId = botIdOf(botIdInput);
    const current = this.#robots.get(botId);
    if (!current) throw new TypeError(`Unknown robot: ${botId}`);
    const nickname = typeof nicknameInput === 'string' ? nicknameInput.trim() : '';
    const { botName: _dropped, ...rest } = current;
    const next: BotRegistration = Object.freeze(nickname ? { ...rest, botName: nickname } : rest);
    this.#remember(next);
    this.#persistRobots();
    this.#rebuildAllConfigs();
    const lease = this.#leases.get(botId);
    if (lease) {
      const resolved = this.#configs.get(botId) ?? this.#defaults;
      lease.internals.applyResolvedConfig(resolved);
    }
    return next;
  }

  /** Rebinds a robot to another account. Memory content is untouched; only routing changes. */
  async updateRobotBinding(botIdInput: string, input: RobotBindingInput): Promise<BotRegistration> {
    const botId = botIdOf(botIdInput);
    const current = this.#robots.get(botId);
    if (!current) throw new TypeError(`Unknown robot: ${botId}`);
    const account = accountIdentity({ platform: input.platform, accountId: input.accountId });
    const key = accountKey(account);
    const owner = this.#accounts.get(key);
    if (owner !== undefined && owner !== botId) throw new TypeError(`Account ${key} is already bound to ${owner}`);
    const next: BotRegistration = Object.freeze({
      botId,
      platform: account.platform,
      accountId: account.accountId,
      ...(current.botName ? { botName: current.botName } : {}),
      createdAt: current.createdAt,
      ...(current.onebot ? { onebot: current.onebot } : {}),
    });
    this.#forget(botId);
    this.#remember(next);
    this.#persistRobots();
    // The open engine still carries the previous account; close it so the next call reopens with `next`.
    await this.#disposeById(botId);
    this.#emitBotInvalidated(botId, 'robot_rebound');
    this.#emitRobotChanged({ type: 'rebound', botId, robot: next });
    return next;
  }

  /** Updates a robot's built-in OneBot v11 WS configuration in `isla-memory.robots.json`. */
  async updateRobotOneBot(botIdInput: string, onebotInput: BotOneBotConfig | undefined): Promise<BotRegistration> {
    const botId = botIdOf(botIdInput);
    const current = this.#robots.get(botId);
    if (!current) throw new TypeError(`Unknown robot: ${botId}`);
    const normalized = onebotInput === undefined
      ? undefined
      : normalizeBotOneBotConfig(onebotInput, `robots[${botId}].onebot`);
    const { onebot: _dropped, ...rest } = current;
    const next: BotRegistration = Object.freeze({
      ...rest,
      ...(normalized !== undefined ? { onebot: normalized } : {}),
    });
    this.#remember(next);
    this.#persistRobots();
    this.#emitRobotChanged({ type: 'onebot_updated', botId, robot: next });
    return next;
  }

  deleteRobot(botId: string): Promise<void> {
    return this.deleteBot(botId);
  }

  /**
   * Parses, guards, filters, and ingests a raw inbound OneBot v11 WS frame in a single pass.
   * Pre-filters meta events, outbound echoes, `/imem` commands, account mismatches, and
   * non-collectible chats before waking an idle bot engine.
   */
  async ingestOneBotFrame(botIdInput: string, rawText: string): Promise<OneBotFrameIngestResult> {
    const frame = parseOneBotFrame(rawText);
    if (!frame) return { kind: 'invalid' };
    if (frame.post_type === 'meta_event') return { kind: 'ignored', reason: 'meta_event' };
    if (typeof frame.post_type !== 'string') return { kind: 'ignored', reason: 'non_event' };

    const botId = botIdOf(botIdInput);
    const robot = this.#robots.get(botId);
    if (!robot) return { kind: 'ignored', reason: 'unknown_robot' };

    // Anti-cross-db guard: every frame's self_id must match the registered accountId.
    const frameSelfId = frame.self_id === undefined || frame.self_id === null ? '' : String(frame.self_id);
    if (frameSelfId !== robot.accountId) {
      return {
        kind: 'rejected',
        reason: `Rejected OneBot frame: self_id=${frameSelfId || '<missing>'} does not match accountId=${robot.accountId}`,
      };
    }

    // Strictly ignore message_sent; bot replies are reported authoritatively via HTTP API.
    if (frame.post_type === 'message_sent') return { kind: 'ignored', reason: 'message_sent' };

    const event: OneBotV11Event = {
      ...(frame as unknown as OneBotV11Event),
      platform: robot.platform,
    };

    // Filter /imem governance commands before writing to raw_episodes.
    if (isImemCommandEvent(event, robot.accountId)) return { kind: 'ignored', reason: 'imem_command' };

    let normalized: ReturnType<typeof normalizeEvent>;
    try {
      normalized = normalizeEvent(event, robot.accountId, false);
    } catch (error) {
      return { kind: 'ignored', reason: 'malformed', detail: (error as Error).message };
    }
    if (!normalized) return { kind: 'ignored', reason: 'unsupported' };

    const collectibleChecked = normalized.kind !== 'recall';
    if (collectibleChecked) {
      const effectiveConfig = this.getEffectiveConfig(robot.botId);
      if (!isCollectible(effectiveConfig, normalized.scope, normalized.chatId)) {
        return { kind: 'ignored', reason: 'not_collectible' };
      }
    }

    const lease = await this.#acquireLease(robot);
    const groupName = typeof event.group_name === 'string' ? event.group_name : undefined;
    const result = await lease.internals.ingestNormalizedEvent(normalized, {
      ...(groupName === undefined ? {} : { groupName }),
      collectibleChecked,
    });
    return { kind: 'accepted', result };
  }

  async #acquireLease(robot: BotRegistration): Promise<Lease> {
    if (this.#botsDir === undefined) throw new Error('Registry is not initialized');
    const key = robot.botId;
    while (this.#closing.has(key)) {
      await this.#closing.get(key)?.catch(() => {});
    }
    if (this.#botsDir === undefined) throw new Error('Registry is not initialized');
    const current = this.#leases.get(key);
    if (current !== undefined) {
      current.touch();
      return current;
    }
    const bot: ResolvedBotIdentity = Object.freeze({
      botId: robot.botId, platform: robot.platform, accountId: robot.accountId,
    });
    const botDir = this.#botDir(key);
    const unlock = acquireLock(botDir);
    const getConfig = () => this.#configs.get(key) ?? this.#defaults;
    let db: ReturnType<typeof openMemoryDb> | undefined;
    try {
      db = openMemoryDb(botDir, getConfig().sqliteSynchronous ?? 'NORMAL');
      const memoryDb = db;
      let closed = false;
      let closing: Promise<void> | undefined;
      const close = (): Promise<void> => {
        if (closing) return closing;
        closed = true;
        clearTimeout(timer);
        this.#leases.delete(key);
        let waitExit: Promise<void> | undefined;
        try {
          waitExit = stopWorker();
        } finally {
          memoryDb.close();
        }
        if (!waitExit) {
          unlock();
          closing = Promise.resolve();
          return closing;
        }
        closing = waitExit.finally(() => {
          unlock();
          if (this.#closing.get(key) === closing) this.#closing.delete(key);
        });
        this.#closing.set(key, closing);
        return closing;
      };
      const touch = () => {
        if (closed) throw new EngineClosedError();
        lease.lastActiveAt = Date.now();
        timer.refresh();
      };
      const annHook = evaluationAnns.get(this)?.(bot, db, botDir);
      const { engine, internals, stopWorker } = createEngine({
        bot, db, botDir, authority: this.#authority, touch, getConfig, shutdown: close,
        tryAcquireBuildSlot: this.#tryAcquireBuildSlot,
        onInvalidated: (reason) => this.#emitBotInvalidated(key, reason),
        ...(annHook?.options && { annOptions: annHook.options }),
        ...(annHook?.onCreated && { onAnnCreated: annHook.onCreated }),
        saveConfig: (config) => {
          this.#configs.set(key, config);
          this.#trackConfigResources(config);
        },
        onProviderRetired: (provider) => {
          if (provider.mode !== 'custom_provider') return;
          if (this.#customProviders.isReferenced(provider, this.#allActiveProviders())) return;
          void this.#customProviders.dispose(provider)?.catch(error => {
            process.emitWarning(`Could not dispose retired embedding provider: ${String(error)}`);
          });
        },
        onRerankerRetired: (reranker) => {
          if (this.#rerankers.isReferenced(reranker, this.#allActiveRerankers())) return;
          void this.#rerankers.dispose(reranker)?.catch(error => {
            process.emitWarning(`Could not dispose retired reranker: ${String(error)}`);
          });
        },
      });
      const lease: Lease = { engine, internals, close, touch, lastActiveAt: Date.now() };
      const timer = setTimeout(() => {
        void close().catch(error => {
          process.emitWarning(`Could not evict robot ${key}: ${String(error)}`);
        });
      }, this.#idleMs).unref();
      this.#leases.set(key, lease);
      return lease;
    } catch (error) {
      db?.close();
      unlock();
      throw error;
    }
  }

  async getEngine(input: BotIdentity): Promise<IMemoryCoreEngine> {
    if (this.#botsDir === undefined) throw new Error('Registry is not initialized');
    const lease = await this.#acquireLease(this.#requireRobot(input));
    return lease.engine;
  }

  async getEngineInternals(input: BotIdentity): Promise<EngineInternals> {
    if (this.#botsDir === undefined) throw new Error('Registry is not initialized');
    const lease = await this.#acquireLease(this.#requireRobot(input));
    return lease.internals;
  }

  async getEngineInternalsById(botIdInput: string): Promise<EngineInternals> {
    if (this.#botsDir === undefined) throw new Error('Registry is not initialized');
    const botId = botIdOf(botIdInput);
    const robot = this.#robots.get(botId);
    if (!robot) throw new TypeError(`Unknown robot: ${botId}`);
    const lease = await this.#acquireLease(robot);
    return lease.internals;
  }

  createAccessContext(bot: BotIdentity, grant: AccessGrant): AccessContext {
    if (this.#botsDir === undefined) throw new Error('Registry is not initialized');
    return this.#authority.issue(this.#requireRobot(bot), grant);
  }

  async disposeBot(bot: BotIdentity): Promise<void> {
    const robot = this.findRobotByAccount(bot);
    if (!robot) return;
    await this.#disposeById(robot.botId);
  }

  async #disposeById(botId: string): Promise<void> {
    const active = this.#leases.get(botId);
    if (active) await active.close();
    else if (this.#closing.has(botId)) await this.#closing.get(botId);
  }

  /** Deletes a robot and its memory directory. Rebuilds nothing: the account starts over if it speaks again. */
  async deleteBot(botIdInput: string): Promise<void> {
    const botId = botIdOf(botIdInput);
    if (!this.#robots.has(botId)) throw new TypeError(`Unknown robot: ${botId}`);
    await this.#disposeById(botId);
    if (this.#closing.has(botId)) await this.#closing.get(botId);
    rmSync(this.#botDir(botId), { recursive: true, force: true });
    this.#forget(botId);
    this.#persistRobots();
    // Capability overrides are keyed by botId, so they would linger as an orphan after the robot is gone.
    if (this.#fileBotOverrides[botId] !== undefined) await this.saveFileBotOverride(botId, {});
    this.#rebuildAllConfigs();
    this.#emitBotInvalidated(botId, 'robot_deleted');
    this.#emitRobotChanged({ type: 'deleted', botId });
  }

  listActiveBots() {
    return [...this.#leases.values()].map(({ engine, lastActiveAt }) => ({ ...engine.bot, lastActiveAt }));
  }

  async shutdownAll(): Promise<void> {
    const failures: unknown[] = [];
    const tasks: Promise<void>[] = [];
    for (const { close } of [...this.#leases.values()]) tasks.push(close());
    for (const pending of [...this.#closing.values()]) tasks.push(pending);
    for (const settled of await Promise.allSettled(tasks)) {
      if (settled.status === 'rejected') failures.push(settled.reason);
    }
    const disposeTasks: Promise<void>[] = [
      ...this.#customProviders.disposeAll(),
      ...this.#rerankers.disposeAll(),
    ];
    for (const settled of await Promise.allSettled(disposeTasks)) {
      if (settled.status === 'rejected') failures.push(settled.reason);
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Could not shut down all robot engines');
    this.#dataDir = undefined;
    this.#botsDir = undefined;
    this.#authority = new AccessAuthority();
    this.#runtimeOverrides = {};
    this.#runtimeBotOverrides = {};
    this.#fileBaseline = {};
    this.#fileBotOverrides = {};
    this.#defaults = {};
    this.#robots.clear();
    this.#accounts.clear();
    this.#configs.clear();
    this.#customProviders.clear();
    this.#rerankers.clear();
    this.#invalidationListeners.clear();
    this.#robotListeners.clear();
    this.#idleMs = 30 * 60 * 1000;
  }
}
