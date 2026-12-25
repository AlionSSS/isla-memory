import {
  isValidEmbeddingDimensions,
  MAX_EMBEDDING_DIMENSIONS,
  MIN_EMBEDDING_DIMENSIONS,
  ONNX_EMBEDDING_DIMENSIONS,
} from '../../../src/config/constraints.ts';
import type { ConfigResponse, OnnxEmbeddingModelOption } from '../types.ts';

export type ConfigEditorScope = 'global' | 'bot';
export type LlmConfigKey = 'extractorLlm' | 'embedding';

export interface ConfigStorageAdapter {
  load(botId: string | null, signal?: AbortSignal): Promise<ConfigResponse>;
  saveGlobal(payload: Record<string, unknown>): Promise<void>;
  saveBot(botId: string, payload: Record<string, unknown>): Promise<void>;
}

export interface EmbeddingDimensionConstraints {
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly allowed?: readonly number[];
  readonly hint: string | null;
}

export interface BotLlmCardView {
  readonly overridden: boolean;
  readonly inheritedValue: Record<string, unknown>;
  readonly displayValue: Record<string, unknown>;
  readonly summary: string;
}

export interface ConfigEditorSnapshot {
  readonly scope: ConfigEditorScope;
  readonly botId: string | null;
  readonly loading: boolean;
  readonly loadError: string | null;
  readonly saving: boolean;
  readonly statusMessage: string | null;
  readonly errorMessage: string | null;
  readonly rawMode: boolean;
  readonly draft: Record<string, unknown>;
  readonly jsonText: string;
  readonly isDirty: boolean;
  readonly configData: ConfigResponse | null;
  readonly inheritedConfig: Record<string, unknown>;
  readonly onnxPackageAvailable: boolean;
  readonly onnxModels: readonly OnnxEmbeddingModelOption[];
}

export interface ConfigActionResult {
  readonly ok: boolean;
  readonly message?: string;
  readonly error?: string;
}

export interface ConfigEditor {
  getSnapshot(): ConfigEditorSnapshot;
  subscribe(listener: () => void): () => void;
  load(scope: ConfigEditorScope, botId: string | null): Promise<ConfigActionResult>;
  setField(path: readonly string[], value: unknown): void;
  getField(path: readonly string[]): unknown;
  getInheritedField(path: readonly string[]): unknown;
  getLlmCardView(key: LlmConfigKey): BotLlmCardView;
  startLlmOverride(key: LlmConfigKey): void;
  clearLlmOverride(key: LlmConfigKey): void;
  toggleRawMode(): ConfigActionResult;
  setJsonText(text: string): void;
  markModelDownloaded(modelId: string): void;
  reset(): void;
  clearMessages(): void;
  save(): Promise<ConfigActionResult>;
  dispose(): void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readPath(source: Record<string, unknown>, path: readonly string[]): unknown {
  let cursor: unknown = source;
  for (const key of path) {
    if (!cursor || typeof cursor !== 'object') return undefined;
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return cursor;
}

function writePath(
  prev: Record<string, unknown>,
  path: readonly string[],
  value: unknown,
): Record<string, unknown> {
  if (path.length === 0) return prev;
  const next: Record<string, unknown> = structuredClone(prev);
  let cursor: Record<string, unknown> = next;
  for (let i = 0; i < path.length - 1; i += 1) {
    const key = path[i]!;
    if (!isPlainObject(cursor[key])) {
      cursor[key] = {};
    }
    cursor = cursor[key] as Record<string, unknown>;
  }
  const leaf = path[path.length - 1]!;
  if (value === undefined || value === '') delete cursor[leaf];
  else cursor[leaf] = value;
  return next;
}

function normalizeDir(value: string): string {
  return value.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function findOnnxModelByDir(
  models: readonly OnnxEmbeddingModelOption[],
  modelDir: unknown,
): OnnxEmbeddingModelOption | undefined {
  if (typeof modelDir !== 'string' || !modelDir.trim()) return undefined;
  const target = normalizeDir(modelDir);
  const exact = models.find((model) => normalizeDir(model.modelDir) === target);
  if (exact) return exact;
  const basename = target.slice(target.lastIndexOf('/') + 1);
  return models.find((model) => model.id.toLowerCase() === basename);
}

export function embeddingDimensionConstraints(mode: string): EmbeddingDimensionConstraints {
  if (mode === 'disabled') return { hint: null };
  if (mode === 'onnx') {
    return {
      min: ONNX_EMBEDDING_DIMENSIONS[0],
      max: ONNX_EMBEDDING_DIMENSIONS[ONNX_EMBEDDING_DIMENSIONS.length - 1],
      step: 512,
      allowed: ONNX_EMBEDDING_DIMENSIONS,
      hint: '维度由所选 ONNX 模型自动决定，不可手动修改',
    };
  }
  return {
    min: MIN_EMBEDDING_DIMENSIONS,
    max: MAX_EMBEDDING_DIMENSIONS,
    step: 1,
    hint: `嵌入维度需为 ${MIN_EMBEDDING_DIMENSIONS}–${MAX_EMBEDDING_DIMENSIONS} 的整数`,
  };
}

export function validateEmbeddingDimensionValue(mode: string, dimensions: unknown): string | null {
  if (isValidEmbeddingDimensions(mode, dimensions)) return null;
  if (mode === 'onnx') {
    return `本地 ONNX 嵌入维度仅支持 ${ONNX_EMBEDDING_DIMENSIONS.join(' 或 ')}`;
  }
  return `嵌入维度需为 ${MIN_EMBEDDING_DIMENSIONS}–${MAX_EMBEDDING_DIMENSIONS} 的整数`;
}

export function validateOnnxModelSelection(
  models: readonly OnnxEmbeddingModelOption[],
  modelDir: unknown,
  dimensions: unknown,
): string | null {
  if (typeof modelDir !== 'string' || !modelDir.trim()) {
    return '请选择一个 ONNX 模型';
  }
  const matched = findOnnxModelByDir(models, modelDir);
  if (matched) {
    if (dimensions !== matched.dimensions) {
      return `模型 ${matched.id} 的嵌入维度应为 ${matched.dimensions}，请重新选择模型`;
    }
    return null;
  }
  return validateEmbeddingDimensionValue('onnx', dimensions);
}

function validateDraftEmbedding(
  draft: Record<string, unknown>,
  onnxModels: readonly OnnxEmbeddingModelOption[],
): string | null {
  const embedding = draft.embedding;
  if (!isPlainObject(embedding)) return null;
  const mode = typeof embedding.mode === 'string' ? embedding.mode : '';
  if (!mode || mode === 'disabled') return null;
  if (mode === 'onnx') {
    const onnxError = validateOnnxModelSelection(onnxModels, embedding.modelDir, embedding.dimensions);
    return onnxError ? `embedding 配置无效：${onnxError}` : null;
  }
  const error = validateEmbeddingDimensionValue(mode, embedding.dimensions);
  return error ? `embedding 配置无效：${error}` : null;
}

function seedOverrideValue(key: LlmConfigKey, effectiveValue: unknown): Record<string, unknown> {
  if (!isPlainObject(effectiveValue)) return {};
  if (key === 'embedding' && (effectiveValue.mode === 'custom_provider' || effectiveValue.mode === 'custom')) {
    return { mode: 'disabled' };
  }
  const clone = structuredClone(effectiveValue);
  delete clone.apiKeyMask;
  if (clone.apiKey === '') delete clone.apiKey;
  return clone;
}

function summarizeLlmConfig(key: LlmConfigKey, value: Record<string, unknown>): string {
  const mode = typeof value.mode === 'string' && value.mode ? value.mode : 'disabled';
  if (mode === 'disabled') return 'disabled';
  if (mode === 'onnx') {
    const dims = value.dimensions !== undefined ? ` · ${String(value.dimensions)} 维` : '';
    return `onnx · ${String(value.modelDir ?? '未选择模型目录')}${dims}`;
  }
  if (key === 'embedding') {
    const dims = value.dimensions !== undefined ? ` · ${String(value.dimensions)} 维` : '';
    return `${mode} · ${String(value.model ?? '未设置 model')}${dims}`;
  }
  return `${mode} · ${String(value.model ?? '未设置 model')}`;
}

function formatError(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return fallback;
}

function computeDirty(rawMode: boolean, draft: Record<string, unknown>, jsonText: string, baselineJson: string): boolean {
  return rawMode ? jsonText.trim() !== baselineJson.trim() : JSON.stringify(draft, null, 2) !== baselineJson;
}

function deriveOnnxModels(
  configData: ConfigResponse | null,
  downloadedModelIds: ReadonlySet<string>,
): readonly OnnxEmbeddingModelOption[] {
  return (configData?.onnxModels ?? []).map((model) =>
    downloadedModelIds.has(model.id) ? { ...model, downloaded: true } : model,
  );
}

export function createConfigEditor(adapter: ConfigStorageAdapter): ConfigEditor {
  const listeners = new Set<() => void>();
  let downloadedModelIds = new Set<string>();
  let baselineJson = '{}';
  let loadSeq = 0;
  let activeLoadController: AbortController | null = null;

  let snapshot: ConfigEditorSnapshot = {
    scope: 'global',
    botId: null,
    loading: false,
    loadError: null,
    saving: false,
    statusMessage: null,
    errorMessage: null,
    rawMode: false,
    draft: {},
    jsonText: '{}',
    isDirty: false,
    configData: null,
    inheritedConfig: {},
    onnxPackageAvailable: true,
    onnxModels: [],
  };

  function commit(patch: Partial<ConfigEditorSnapshot>) {
    const nextDraft = patch.draft ?? snapshot.draft;
    const nextJsonText = patch.jsonText ?? snapshot.jsonText;
    const nextRawMode = patch.rawMode ?? snapshot.rawMode;
    const nextConfigData = patch.configData !== undefined ? patch.configData : snapshot.configData;
    snapshot = {
      ...snapshot,
      ...patch,
      isDirty: computeDirty(nextRawMode, nextDraft, nextJsonText, baselineJson),
      inheritedConfig: nextConfigData?.inheritedConfig ?? nextConfigData?.effectiveConfig ?? {},
      onnxPackageAvailable: nextConfigData?.onnxPackageAvailable ?? true,
      onnxModels: deriveOnnxModels(nextConfigData, downloadedModelIds),
    };
    for (const listener of listeners) {
      listener();
    }
  }

  function applyLoadedConfig(scope: ConfigEditorScope, botId: string | null, data: ConfigResponse) {
    const target = scope === 'bot' ? (data.botFileOverride ?? {}) : data.globalFile;
    const formatted = JSON.stringify(target, null, 2);
    baselineJson = formatted;
    commit({
      scope,
      botId,
      loading: false,
      loadError: null,
      configData: data,
      draft: structuredClone(target),
      jsonText: formatted,
    });
  }

  async function load(scope: ConfigEditorScope, botId: string | null): Promise<ConfigActionResult> {
    activeLoadController?.abort();
    const controller = new AbortController();
    activeLoadController = controller;
    const seq = ++loadSeq;

    baselineJson = '{}';
    commit({
      scope,
      botId,
      loading: true,
      loadError: null,
      statusMessage: null,
      errorMessage: null,
      configData: null,
      draft: {},
      jsonText: '{}',
    });

    try {
      const data = await adapter.load(botId, controller.signal);
      if (seq !== loadSeq || controller.signal.aborted) {
        return { ok: true };
      }
      applyLoadedConfig(scope, botId, data);
      return { ok: true };
    } catch (err) {
      if (seq !== loadSeq || controller.signal.aborted) {
        return { ok: true };
      }
      const message = formatError(err, '读取系统配置失败');
      commit({ loading: false, loadError: message });
      return { ok: false, error: message };
    }
  }

  function setField(path: readonly string[], value: unknown) {
    commit({ draft: writePath(snapshot.draft, path, value) });
  }

  function getField(path: readonly string[]): unknown {
    return readPath(snapshot.draft, path);
  }

  function getInheritedField(path: readonly string[]): unknown {
    return readPath(snapshot.inheritedConfig, path);
  }

  function getLlmCardView(key: LlmConfigKey): BotLlmCardView {
    const overridden = Object.hasOwn(snapshot.draft, key) && snapshot.draft[key] !== undefined;
    const inheritedRaw = readPath(snapshot.inheritedConfig, [key]);
    const inheritedValue = isPlainObject(inheritedRaw) ? inheritedRaw : {};
    const draftRaw = readPath(snapshot.draft, [key]);
    const displayValue =
      snapshot.scope === 'bot'
        ? overridden
          ? isPlainObject(draftRaw)
            ? draftRaw
            : {}
          : inheritedValue
        : isPlainObject(draftRaw)
          ? draftRaw
          : {};
    return {
      overridden,
      inheritedValue,
      displayValue,
      summary: summarizeLlmConfig(key, inheritedValue),
    };
  }

  function startLlmOverride(key: LlmConfigKey) {
    const view = getLlmCardView(key);
    commit({
      draft: writePath(snapshot.draft, [key], seedOverrideValue(key, view.inheritedValue)),
      statusMessage: null,
      errorMessage: null,
    });
  }

  function clearLlmOverride(key: LlmConfigKey) {
    if (!Object.hasOwn(snapshot.draft, key)) return;
    const next = structuredClone(snapshot.draft);
    delete next[key];
    commit({
      draft: next,
      statusMessage: null,
      errorMessage: null,
    });
  }

  function toggleRawMode(): ConfigActionResult {
    if (!snapshot.rawMode) {
      commit({
        rawMode: true,
        jsonText: JSON.stringify(snapshot.draft, null, 2),
        errorMessage: null,
      });
      return { ok: true };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(snapshot.jsonText);
    } catch {
      const error = 'JSON 语法无效，请修正后再切换回表单视图。';
      commit({ errorMessage: error });
      return { ok: false, error };
    }
    if (!isPlainObject(parsed)) {
      const error = '顶层配置必须是 JSON 对象（{}），请修正后再切换回表单视图。';
      commit({ errorMessage: error });
      return { ok: false, error };
    }
    commit({
      rawMode: false,
      draft: parsed,
      jsonText: JSON.stringify(parsed, null, 2),
      errorMessage: null,
    });
    return { ok: true };
  }

  function setJsonText(text: string) {
    commit({ jsonText: text });
  }

  function markModelDownloaded(modelId: string) {
    if (downloadedModelIds.has(modelId)) return;
    downloadedModelIds = new Set(downloadedModelIds);
    downloadedModelIds.add(modelId);
    commit({});
  }

  function reset() {
    try {
      const restored = JSON.parse(baselineJson) as Record<string, unknown>;
      commit({
        draft: restored,
        jsonText: baselineJson,
        statusMessage: null,
        errorMessage: null,
      });
    } catch {
      // Ignore malformed baseline
    }
  }

  function clearMessages() {
    if (snapshot.statusMessage === null && snapshot.errorMessage === null) return;
    commit({ statusMessage: null, errorMessage: null });
  }

  async function save(): Promise<ConfigActionResult> {
    if (snapshot.saving) return { ok: false };
    commit({ statusMessage: null, errorMessage: null });

    let payload: Record<string, unknown>;
    if (snapshot.rawMode) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(snapshot.jsonText);
      } catch {
        const error = 'JSON 语法无效，无法保存。';
        commit({ errorMessage: error });
        return { ok: false, error };
      }
      if (!isPlainObject(parsed)) {
        const error = '顶层配置必须是 JSON 对象（{}），无法保存。';
        commit({ errorMessage: error });
        return { ok: false, error };
      }
      payload = parsed;
    } else {
      payload = snapshot.draft;
    }

    const dimensionError = validateDraftEmbedding(payload, snapshot.onnxModels);
    if (dimensionError) {
      commit({ errorMessage: dimensionError });
      return { ok: false, error: dimensionError };
    }

    const targetScope = snapshot.scope;
    const targetBotId = snapshot.botId;
    commit({ saving: true });
    try {
      let message: string;
      if (targetScope === 'global') {
        await adapter.saveGlobal(payload);
        message = '全局基线已持久化至 isla-memory.config.json，并热生效到所有活跃机器人。';
      } else if (targetBotId) {
        await adapter.saveBot(targetBotId, payload);
        message = `机器人 ${targetBotId} 覆盖配置已持久化至 isla-memory.bots.json 并热生效。`;
      } else {
        commit({ saving: false });
        return { ok: false, error: '未选择机器人，无法保存单 Bot 覆盖配置。' };
      }

      const fresh = await adapter.load(targetBotId);
      const target = targetScope === 'bot' ? (fresh.botFileOverride ?? {}) : fresh.globalFile;
      const formatted = JSON.stringify(target, null, 2);
      baselineJson = formatted;
      commit({
        saving: false,
        configData: fresh,
        draft: structuredClone(target),
        jsonText: formatted,
        statusMessage: message,
        errorMessage: null,
      });
      return { ok: true, message };
    } catch (err) {
      const error = formatError(err, '保存配置失败');
      commit({ saving: false, errorMessage: error });
      return { ok: false, error };
    }
  }

  function dispose() {
    activeLoadController?.abort();
    activeLoadController = null;
    listeners.clear();
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    load,
    setField,
    getField,
    getInheritedField,
    getLlmCardView,
    startLlmOverride,
    clearLlmOverride,
    toggleRawMode,
    setJsonText,
    markModelDownloaded,
    reset,
    clearMessages,
    save,
    dispose,
  };
}
