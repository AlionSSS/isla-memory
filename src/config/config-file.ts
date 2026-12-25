import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomic } from '../common/fs.js';
import { DEFAULT_ONEBOT_HEARTBEAT_TIMEOUT_MS } from './constraints.js';
import type { BotOneBotConfig, MemoryCoreConfig } from '../types.js';
import { assertValidCollectionInput } from './config.js';

/**
 * Core-owned configuration files:
 * - `<dataDir>/isla-memory.config.json` (global baseline)
 * - `<dataDir>/isla-memory.bots.json` (per-bot overrides)
 *
 * Also owns declarative config sanitization, secret masking/preservation, and OneBot config masking
 * so WebUI routes and runtime resolution share a single source of truth.
 */

const allowedKeys = new Set([
  'collection', 'ingestion', 'sqliteSynchronous', 'outboundSource',
  'extractorLlm', 'episodeLlm', 'semanticLlm', 'reflectionLlm',
  'embedding', 'reranker', 'triggers', 'reflection', 'timeZone', 'botName',
  'episodeRetention', 'extractionImages', 'retrieval',
]);

export function configFilePath(dataDir: string): string {
  return join(dataDir, 'isla-memory.config.json');
}

export function botOverridesFilePath(dataDir: string): string {
  return join(dataDir, 'isla-memory.bots.json');
}

function validateCoreConfigObject(raw: unknown, label: string): MemoryCoreConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError(`${label} must contain a JSON object`);
  }
  const config: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  for (const key of Object.keys(config)) {
    if (!allowedKeys.has(key)) throw new TypeError(`Unknown key "${key}" in ${label}`);
    if (config[key] === undefined) delete config[key];
  }
  assertValidCollectionInput(config.collection, label);
  if ((config.embedding as { mode?: unknown } | undefined)?.mode === 'custom_provider') {
    throw new TypeError(`${label} cannot declare a custom_provider embedding`);
  }
  return config as MemoryCoreConfig;
}

export function loadCoreConfigFile(dataDir: string): MemoryCoreConfig {
  const path = configFilePath(dataDir);
  if (!existsSync(path)) return {};
  if (!statSync(path).isFile()) throw new TypeError(`Core config path is not a file: ${path}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`Invalid Core config file ${path}: ${(error as Error).message}`);
  }
  return validateCoreConfigObject(raw, path);
}

export function saveCoreConfigFile(dataDir: string, config: MemoryCoreConfig): MemoryCoreConfig {
  const path = configFilePath(dataDir);
  const validated = validateCoreConfigObject(config, path);
  writeJsonAtomic(path, validated);
  return validated;
}

export function loadBotOverridesFile(dataDir: string): Record<string, MemoryCoreConfig> {
  const path = botOverridesFilePath(dataDir);
  if (!existsSync(path)) return {};
  if (!statSync(path).isFile()) throw new TypeError(`Bot overrides path is not a file: ${path}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`Invalid bot overrides file ${path}: ${(error as Error).message}`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError(`Bot overrides file must contain a JSON object: ${path}`);
  }
  const result: Record<string, MemoryCoreConfig> = {};
  for (const [botKey, value] of Object.entries(raw as Record<string, unknown>)) {
    result[botKey] = validateCoreConfigObject(value, `${path}[${botKey}]`);
  }
  return result;
}

export function saveBotOverridesFile(
  dataDir: string,
  overrides: Record<string, MemoryCoreConfig>,
): Record<string, MemoryCoreConfig> {
  const path = botOverridesFilePath(dataDir);
  const validated: Record<string, MemoryCoreConfig> = {};
  for (const [botKey, value] of Object.entries(overrides)) {
    const clean = validateCoreConfigObject(value, `${path}[${botKey}]`);
    if (Object.keys(clean).length > 0) validated[botKey] = clean;
  }
  writeJsonAtomic(path, validated);
  return validated;
}

/** Shallow-merges nested objects so a file-level `triggers` keeps keys the patch did not override. */
export function overlayCoreConfig(base: MemoryCoreConfig, patch: MemoryCoreConfig): MemoryCoreConfig {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const previous = result[key];
    if (
      previous !== null && typeof previous === 'object' && !Array.isArray(previous) &&
      value !== null && typeof value === 'object' && !Array.isArray(value)
    ) {
      result[key] = { ...previous, ...value };
    } else {
      result[key] = value;
    }
  }
  return result as MemoryCoreConfig;
}

export function maskSecret(val: string | undefined): { configured: boolean; hint: string | null } {
  if (!val) return { configured: false, hint: null };
  return { configured: true, hint: val.length > 4 ? `****${val.slice(-4)}` : '****' };
}

/**
 * Builds a client-safe declarative config view.
 * When runtime resolution compiled declarative `onnx` into `custom_provider`, `declarativeSources`
 * (highest precedence first) supplies the original declarative `onnx` block for display.
 */
export function sanitizeConfigForClient(
  config: MemoryCoreConfig,
  ...declarativeSources: Array<MemoryCoreConfig | undefined>
): Record<string, unknown> {
  const maskLlm = (llm: MemoryCoreConfig['extractorLlm']) => {
    if (!llm || llm.mode === 'disabled') return llm;
    const { apiKey, ...rest } = llm;
    return { ...rest, apiKeyMask: maskSecret(typeof apiKey === 'string' ? apiKey : undefined), apiKey: '' };
  };
  const resolveDeclarativeEmbedding = (emb: MemoryCoreConfig['embedding']): MemoryCoreConfig['embedding'] => {
    if (emb?.mode !== 'custom_provider') return emb;
    for (const src of declarativeSources) {
      if (src?.embedding?.mode === 'onnx') return src.embedding;
      if (src?.embedding?.mode === 'custom_provider') return emb;
    }
    return emb;
  };
  const maskEmbedding = (rawEmb: MemoryCoreConfig['embedding']) => {
    const emb = resolveDeclarativeEmbedding(rawEmb);
    if (!emb || emb.mode === 'disabled') return emb;
    if (emb.mode === 'custom_provider') {
      return { mode: 'custom_provider', dimensions: emb.dimensions };
    }
    if (emb.mode === 'onnx') return emb;
    const { apiKey, ...rest } = emb;
    return { ...rest, apiKeyMask: maskSecret(typeof apiKey === 'string' ? apiKey : undefined), apiKey: '' };
  };
  const maskReranker = (reranker: MemoryCoreConfig['reranker']) => {
    if (!reranker) return reranker;
    if (!('mode' in reranker)) {
      return { mode: 'custom' };
    }
    if (!('apiKey' in reranker)) return reranker;
    const { apiKey, ...rest } = reranker;
    return { ...rest, apiKeyMask: maskSecret(typeof apiKey === 'string' ? apiKey : undefined), apiKey: '' };
  };

  return {
    ...config,
    ...(config.extractorLlm ? { extractorLlm: maskLlm(config.extractorLlm) } : {}),
    ...(config.episodeLlm ? { episodeLlm: maskLlm(config.episodeLlm) } : {}),
    ...(config.semanticLlm ? { semanticLlm: maskLlm(config.semanticLlm) } : {}),
    ...(config.reflectionLlm ? { reflectionLlm: maskLlm(config.reflectionLlm) } : {}),
    ...(config.embedding ? { embedding: maskEmbedding(config.embedding) } : {}),
    ...(config.reranker ? { reranker: maskReranker(config.reranker) } : {}),
  };
}

export function mergePreservingMaskedSecrets(
  previous: MemoryCoreConfig,
  incoming: Record<string, unknown>,
): MemoryCoreConfig {
  const next: Record<string, unknown> = { ...incoming };
  const restoreApiKey = (
    key: 'extractorLlm' | 'episodeLlm' | 'semanticLlm' | 'reflectionLlm' | 'embedding' | 'reranker',
  ) => {
    const val = next[key];
    if (!val || typeof val !== 'object' || Array.isArray(val)) return;
    const copy = { ...(val as Record<string, unknown>) };
    delete copy.apiKeyMask;
    delete copy.hostInjected;
    if (copy.mode === 'custom_provider' || copy.mode === 'custom') {
      delete next[key];
      return;
    }
    if (copy.apiKey === '' || copy.apiKey === undefined) {
      const prevObj = previous[key] as { apiKey?: string } | undefined;
      if (prevObj?.apiKey) copy.apiKey = prevObj.apiKey;
      else delete copy.apiKey;
    }
    next[key] = copy;
  };
  restoreApiKey('extractorLlm');
  restoreApiKey('episodeLlm');
  restoreApiKey('semanticLlm');
  restoreApiKey('reflectionLlm');
  restoreApiKey('embedding');
  restoreApiKey('reranker');
  return next as MemoryCoreConfig;
}

export function sanitizeOneBotConfig(cfg: BotOneBotConfig | undefined) {
  const mode = cfg?.mode ?? 'disabled';
  const token = cfg?.accessToken;
  return {
    mode,
    url: cfg?.url ?? '',
    accessToken: token ?? '',
    accessTokenMask: maskSecret(token),
    heartbeatTimeoutMs: cfg?.heartbeatTimeoutMs ?? DEFAULT_ONEBOT_HEARTBEAT_TIMEOUT_MS,
  };
}
