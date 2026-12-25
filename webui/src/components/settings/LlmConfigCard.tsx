import { Download } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { apiFetch, getErrorMessage } from '../../api.ts';
import type { ModelDownloadState, OnnxEmbeddingModelOption } from '../../types.ts';
import {
  embeddingDimensionConstraints,
  findOnnxModelByDir,
  validateEmbeddingDimensionValue,
  validateOnnxModelSelection,
} from '../../utils/configEditor.ts';
import { Badge } from '../Badge.tsx';
import { useToast } from '../Toast.tsx';
import { Button, Field } from '../ui/index.ts';

const ONNX_CUSTOM_MODEL_VALUE = '__custom__';

export function LlmConfigCard({
  title,
  value,
  isEmbedding = false,
  onnxModels = [],
  onnxPackageAvailable = true,
  onModelDownloaded,
  readOnly = false,
  statusBadge,
  actions,
  notice,
  onChange,
}: {
  title: string;
  value: Record<string, unknown>;
  isEmbedding?: boolean;
  onnxModels?: readonly OnnxEmbeddingModelOption[];
  onnxPackageAvailable?: boolean;
  onModelDownloaded?: (modelId: string) => void;
  readOnly?: boolean;
  statusBadge?: ReactNode;
  actions?: ReactNode;
  notice?: ReactNode;
  onChange: (next: Record<string, unknown>) => void;
}) {
  const toast = useToast();
  const [modelDownloads, setModelDownloads] = useState<Record<string, ModelDownloadState>>({});
  const [startingDownloadId, setStartingDownloadId] = useState<string | null>(null);
  const mask = value.apiKeyMask as { configured?: boolean; hint?: string | null } | undefined;
  const inputsDisabled = readOnly;
  const mode = String(value.mode ?? 'disabled');
  const isOnnxEmbedding = isEmbedding && mode === 'onnx';
  const hasOnnxModelDir = typeof value.modelDir === 'string' && value.modelDir.trim() !== '';
  const matchedOnnxModel = isOnnxEmbedding ? findOnnxModelByDir(onnxModels, value.modelDir) : undefined;
  const selectedDownload = matchedOnnxModel ? modelDownloads[matchedOnnxModel.id] : undefined;
  const modelDownloaded = matchedOnnxModel
    ? matchedOnnxModel.downloaded !== false || selectedDownload?.status === 'done'
    : false;
  const downloadPercent =
    selectedDownload && selectedDownload.total > 0
      ? Math.min(100, Math.max(0, Math.floor((selectedDownload.received / selectedDownload.total) * 100)))
      : 0;
  const isDownloadingSelected = selectedDownload?.status === 'downloading';
  const downloadingKey = Object.values(modelDownloads)
    .filter((item) => item.status === 'downloading')
    .map((item) => item.id)
    .sort()
    .join(',');
  const selectedOnnxModelId =
    matchedOnnxModel?.id ?? (isOnnxEmbedding && hasOnnxModelDir ? ONNX_CUSTOM_MODEL_VALUE : '');
  const dimensionConstraints = isEmbedding ? embeddingDimensionConstraints(mode) : null;
  const modelSelectionError = isOnnxEmbedding && !hasOnnxModelDir ? '请选择一个 ONNX 模型' : null;
  const dimensionError = isEmbedding
    ? isOnnxEmbedding
      ? hasOnnxModelDir
        ? validateOnnxModelSelection(onnxModels, value.modelDir, value.dimensions)
        : null
      : value.dimensions !== undefined
        ? validateEmbeddingDimensionValue(mode, value.dimensions)
        : null
    : null;
  const onnxModelHint = matchedOnnxModel
    ? !modelDownloaded
      ? '未检测到模型文件，点击下方“下载模型”按钮获取'
      : `模型目录：${matchedOnnxModel.modelDir}`
    : selectedOnnxModelId === ONNX_CUSTOM_MODEL_VALUE
      ? '当前 modelDir 不在内置模型清单中，可通过高级 JSON 视图调整'
      : '选择模型后自动填充 modelDir 与 dimensions';

  useEffect(() => {
    if (!downloadingKey) return;
    const ids = downloadingKey.split(',');
    const remaining = new Set(ids);
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      for (const id of ids) {
        if (cancelled) return;
        try {
          const state = await apiFetch<ModelDownloadState>(`/models/embedding/${encodeURIComponent(id)}/download`);
          if (cancelled) return;
          setModelDownloads((prev) => ({ ...prev, [id]: state }));
          if (state.status === 'downloading') {
            remaining.add(id);
          } else {
            remaining.delete(id);
            if (state.status === 'done') {
              onModelDownloaded?.(id);
              toast.success(`模型 ${id} 下载完成`);
            } else {
              toast.error(`模型 ${id} 下载失败：${state.error ?? '未知错误'}`);
            }
          }
        } catch (err) {
          if (cancelled) return;
          const message = getErrorMessage(err);
          remaining.delete(id);
          toast.error(`查询模型 ${id} 下载进度失败：${message}`);
          setModelDownloads((prev) => {
            const current = prev[id];
            if (!current) return prev;
            return {
              ...prev,
              [id]: { ...current, status: 'error', error: message, finishedAt: Date.now() },
            };
          });
        }
      }
      if (!cancelled && remaining.size > 0) {
        timer = window.setTimeout(() => void poll(), 500);
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [downloadingKey, onModelDownloaded, toast]);

  async function startModelDownload(model: OnnxEmbeddingModelOption) {
    if (startingDownloadId) return;
    const confirmed = window.confirm(`从 Hugging Face 下载模型 ${model.id}？\n目标目录：${model.modelDir}`);
    if (!confirmed) return;
    setStartingDownloadId(model.id);
    try {
      const state = await apiFetch<ModelDownloadState>(`/models/embedding/${encodeURIComponent(model.id)}/download`, {
        method: 'POST',
      });
      setModelDownloads((prev) => ({ ...prev, [model.id]: state }));
      if (state.status === 'done') {
        onModelDownloaded?.(model.id);
        toast.success(`模型 ${model.id} 下载完成`);
      } else if (state.status === 'error') {
        toast.error(`模型 ${model.id} 下载失败：${state.error ?? '未知错误'}`);
      }
    } catch (err) {
      toast.error(`启动下载失败：${getErrorMessage(err)}`);
    } finally {
      setStartingDownloadId(null);
    }
  }

  function handleModeChange(nextMode: string) {
    if (inputsDisabled) return;
    if (!isEmbedding || nextMode !== 'onnx') {
      onChange({ ...value, mode: nextMode });
      return;
    }
    const next: Record<string, unknown> = { ...value, mode: 'onnx' };
    delete next.model;
    delete next.baseUrl;
    delete next.apiKey;
    const matched = findOnnxModelByDir(onnxModels, value.modelDir);
    if (matched) {
      next.dimensions = matched.dimensions;
    } else if (!hasOnnxModelDir) {
      const fallback = onnxModels[0];
      if (fallback) {
        next.modelDir = fallback.modelDir;
        next.dimensions = fallback.dimensions;
      }
    }
    onChange(next);
  }

  function handleOnnxModelChange(modelId: string) {
    if (inputsDisabled) return;
    if (modelId === ONNX_CUSTOM_MODEL_VALUE) return;
    const model = onnxModels.find((item) => item.id === modelId);
    if (!model) return;
    onChange({
      ...value,
      mode: 'onnx',
      modelDir: model.modelDir,
      dimensions: model.dimensions,
    });
  }

  return (
    <div className="panel-card space-y-3 p-4 text-xs">
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold">{title}</span>
            {statusBadge}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
        {notice && (
          <div className="rounded-lg bg-[var(--bg-elevated)] px-3 py-2 text-[11px] leading-relaxed text-[var(--text-secondary)]">
            {notice}
          </div>
        )}
        {isEmbedding && !onnxPackageAvailable && (
          <div className="rounded-lg bg-[var(--accent-episodic-soft)] px-3 py-2 text-[11px] leading-relaxed text-[var(--accent-episodic)]">
            当前运行环境未检测到完整的本地 ONNX 运行时（
            <span className="font-mono-num">@isla-memory/embedding-onnx</span> 与{' '}
            <span className="font-mono-num">onnxruntime-node</span>），
            <span className="font-mono-num">onnx</span> 本地离线模式已置灰禁用。
            便携版压缩包已默认内置上述运行时；若你使用的是源码或 npm SDK 部署，请按需安装后重启， 或改用{' '}
            <span className="font-mono-num">cloud</span>（OpenAI 兼容端点 / 本机 Ollama{' '}
            <span className="font-mono-num">/v1</span>）或保持 <span className="font-mono-num">disabled</span>（纯 FTS5
            全文检索）。
          </div>
        )}
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="运行模式">
          {(id) => (
            <select
              id={id}
              disabled={inputsDisabled}
              value={mode}
              onChange={(e) => handleModeChange(e.target.value)}
              className="hairline-input w-full px-2.5 py-1.5"
            >
              <option value="disabled">关闭 (disabled)</option>
              {isEmbedding ? (
                <>
                  <option value="cloud">云端接口（OpenAI 兼容）</option>
                  <option value="onnx" disabled={!onnxPackageAvailable && mode !== 'onnx'}>
                    {onnxPackageAvailable ? '本地离线（ONNX）' : '本地离线（ONNX · 未安装扩展包）'}
                  </option>
                </>
              ) : (
                <option value="openai_compatible">OpenAI 兼容接口</option>
              )}
            </select>
          )}
        </Field>
        {isOnnxEmbedding && (
          <Field label="ONNX 模型" hint={onnxModelHint} error={modelSelectionError}>
            {(id) => (
              <div className="space-y-1.5">
                <select
                  id={id}
                  disabled={inputsDisabled}
                  value={selectedOnnxModelId}
                  onChange={(e) => handleOnnxModelChange(e.target.value)}
                  className="hairline-input w-full px-2.5 py-1.5 font-mono-num"
                >
                  {!selectedOnnxModelId && <option value="">请选择模型</option>}
                  {onnxModels.map((model) => {
                    const tags = [
                      model.label.toLowerCase().includes('quantized') ? 'quantized' : null,
                      model.downloaded === false ? '未下载' : null,
                    ].filter((tag): tag is string => tag !== null);
                    return (
                      <option key={model.id} value={model.id}>
                        {model.id}
                        {tags.length > 0 ? `（${tags.join('，')}）` : ''}
                      </option>
                    );
                  })}
                  {selectedOnnxModelId === ONNX_CUSTOM_MODEL_VALUE && (
                    <option value={ONNX_CUSTOM_MODEL_VALUE}>当前自定义模型：{String(value.modelDir)}</option>
                  )}
                </select>
                {matchedOnnxModel && !modelDownloaded && (
                  <div className="space-y-1">
                    <Button
                      variant="secondary"
                      size="xs"
                      className="w-full"
                      loading={isDownloadingSelected || startingDownloadId === matchedOnnxModel.id}
                      disabled={inputsDisabled || !onnxPackageAvailable}
                      onClick={() => void startModelDownload(matchedOnnxModel)}
                    >
                      <Download className="h-3 w-3" />
                      {isDownloadingSelected
                        ? `下载中 ${downloadPercent}%`
                        : startingDownloadId === matchedOnnxModel.id
                          ? '正在启动...'
                          : '下载模型'}
                    </Button>
                    {isDownloadingSelected && (
                      <>
                        <div className="h-1 w-full overflow-hidden rounded bg-[var(--bg-elevated)]">
                          <div
                            className="h-full bg-[var(--accent-primary)] transition-all"
                            style={{ width: `${downloadPercent}%` }}
                          />
                        </div>
                        {selectedDownload?.file && (
                          <div className="break-all text-[11px] text-[var(--text-muted)]">{selectedDownload.file}</div>
                        )}
                      </>
                    )}
                    {selectedDownload?.status === 'error' && (
                      <div className="text-[11px] text-[var(--accent-danger)]">
                        下载失败：{selectedDownload.error ?? '未知错误'}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </Field>
        )}
        {!isOnnxEmbedding && (
          <>
            <Field label="模型名称">
              {(id) => (
                <input
                  id={id}
                  disabled={inputsDisabled}
                  value={String(value.model ?? '')}
                  onChange={(e) => onChange({ ...value, model: e.target.value })}
                  className="hairline-input w-full px-2.5 py-1.5 font-mono-num"
                />
              )}
            </Field>
            <Field label="接口地址">
              {(id) => (
                <input
                  id={id}
                  disabled={inputsDisabled}
                  value={String(value.baseUrl ?? '')}
                  onChange={(e) => onChange({ ...value, baseUrl: e.target.value })}
                  placeholder="https://api.openai.com/v1"
                  className="hairline-input w-full px-2.5 py-1.5 font-mono-num"
                />
              )}
            </Field>
          </>
        )}
        {isEmbedding && dimensionConstraints && (
          <Field label="向量维度" hint={dimensionConstraints.hint} error={dimensionError}>
            {(id) =>
              mode === 'onnx' ? (
                <input
                  id={id}
                  disabled
                  readOnly
                  value={String(value.dimensions ?? '')}
                  placeholder="选择模型后自动填充"
                  className="hairline-input w-full px-2.5 py-1.5 font-mono-num"
                />
              ) : (
                <input
                  id={id}
                  type="number"
                  min={dimensionConstraints.min}
                  max={dimensionConstraints.max}
                  step={dimensionConstraints.step}
                  disabled={inputsDisabled}
                  value={String(value.dimensions ?? '')}
                  onChange={(e) =>
                    onChange({ ...value, dimensions: e.target.value ? Number(e.target.value) : undefined })
                  }
                  className="hairline-input w-full px-2.5 py-1.5 font-mono-num"
                />
              )
            }
          </Field>
        )}
        {(mode === 'openai_compatible' || (isEmbedding && mode === 'cloud')) && (
          <Field label={`API 密钥 ${mask?.configured ? `(当前 ${mask.hint})` : '(未配置)'}`}>
            {(id) => (
              <input
                id={id}
                type="password"
                disabled={inputsDisabled}
                value={String(value.apiKey ?? '')}
                onChange={(e) => onChange({ ...value, apiKey: e.target.value })}
                placeholder={
                  inputsDisabled
                    ? mask?.configured
                      ? '已配置（只读预览）'
                      : '未配置 API Key'
                    : mask?.configured
                      ? '留空保持原密钥不变'
                      : '输入 API Key...'
                }
                className="hairline-input w-full px-2.5 py-1.5 font-mono-num"
              />
            )}
          </Field>
        )}
      </div>
    </div>
  );
}
