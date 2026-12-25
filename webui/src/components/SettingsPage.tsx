import { CheckCircle2, Code2, KeyRound, RotateCcw, Save, Sliders } from 'lucide-react';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { apiFetch, getErrorMessage } from '../api.ts';
import type { ConfigResponse } from '../types.ts';
import {
  type ConfigStorageAdapter,
  createConfigEditor,
  type LlmConfigKey,
} from '../utils/configEditor.ts';
import type { UrlSettingsState } from '../utils/urlState.ts';
import { Badge } from './Badge.tsx';
import { BotOneBotPanel } from './BotOneBotPanel.tsx';
import { BaseRetentionCard, ExtractionBudgetCard } from './settings/GeneralSettingsCards.tsx';
import { IngestionAccessCard } from './settings/IngestionAccessCard.tsx';
import { LlmConfigCard } from './settings/LlmConfigCard.tsx';
import { SecuritySettingsPanel } from './settings/SecuritySettingsPanel.tsx';
import { useToast } from './Toast.tsx';
import { Button, EmptyState, SegmentedControl } from './ui/index.ts';

function createHttpConfigAdapter(): ConfigStorageAdapter {
  return {
    load: (botId, signal) => {
      const qs = botId ? `?botId=${encodeURIComponent(botId)}` : '';
      return apiFetch<ConfigResponse>(`/config${qs}`, { ...(signal ? { signal } : {}) });
    },
    saveGlobal: async (payload) => {
      await apiFetch('/config/global', { method: 'PUT', body: JSON.stringify(payload) });
    },
    saveBot: async (botId, payload) => {
      await apiFetch(`/config/bots/${encodeURIComponent(botId)}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
    },
  };
}

export function SettingsPage({
  bot,
  tokenSource,
  urlParams,
  onUrlParamsChange,
  onDirtyChange,
}: {
  bot: { botId: string } | null;
  tokenSource: 'option' | 'env' | 'file';
  urlParams: UrlSettingsState;
  onUrlParamsChange: (patch: Partial<UrlSettingsState>, options?: { replace?: boolean }) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const toast = useToast();
  const { scope } = urlParams;
  const botId = bot?.botId ?? null;

  const editor = useMemo(() => createConfigEditor(createHttpConfigAdapter()), []);
  const state = useSyncExternalStore(editor.subscribe, editor.getSnapshot);

  const [rotating, setRotating] = useState(false);
  const [newToken, setNewToken] = useState('');
  const [rotatedToken, setRotatedToken] = useState<string | null>(null);
  const [securityError, setSecurityError] = useState<string | null>(null);

  useEffect(() => {
    return () => editor.dispose();
  }, [editor]);

  useEffect(() => {
    setSecurityError(null);
    if (scope === 'security') return;
    void editor.load(scope, botId).then((res) => {
      if (!res.ok && res.error) {
        toast.error(`读取系统配置失败: ${res.error}`);
      }
    });
  }, [editor, scope, botId, toast]);

  const isDirty = scope !== 'security' && state.isDirty;

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
    };
  }, [onDirtyChange]);

  useEffect(() => {
    if (!isDirty) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty]);

  function changeScope(nextScope: 'global' | 'bot' | 'security') {
    if (nextScope === scope) return;
    if (isDirty && !window.confirm('当前配置有未保存的修改，切换作用域将丢失这些修改，确定继续吗？')) {
      return;
    }
    editor.clearMessages();
    setSecurityError(null);
    onUrlParamsChange({ scope: nextScope });
  }

  function handleToggleRawMode() {
    const res = editor.toggleRawMode();
    if (!res.ok && res.error) {
      toast.error(res.error);
    }
  }

  async function handleSave() {
    const res = await editor.save();
    if (res.ok && res.message) {
      toast.success(res.message);
    } else if (!res.ok && res.error) {
      toast.error(res.error);
    }
  }

  async function handleRotateToken() {
    if (rotating) return;
    setRotating(true);
    setSecurityError(null);
    try {
      const res = await apiFetch<{ token: string }>('/auth/rotate', {
        method: 'POST',
        body: JSON.stringify(newToken.trim() ? { token: newToken.trim() } : {}),
      });
      setRotatedToken(res.token);
      setNewToken('');
      toast.success('访问令牌已轮换，旧会话已吊销');
    } catch (err) {
      const msg = getErrorMessage(err, '轮换令牌失败');
      setSecurityError(msg);
      toast.error(msg);
    } finally {
      setRotating(false);
    }
  }

  function ingestionValue(field: string, fallback: unknown): unknown {
    const val = editor.getField(['ingestion', field]);
    return val !== undefined ? val : fallback;
  }

  function renderLlmCard(key: LlmConfigKey) {
    const isEmbedding = key === 'embedding';
    const view = editor.getLlmCardView(key);
    const shared = {
      title: isEmbedding ? 'Embedding 向量配置' : '主提炼模型',
      isEmbedding,
      onnxModels: state.onnxModels,
      onnxPackageAvailable: state.onnxPackageAvailable,
      onModelDownloaded: editor.markModelDownloaded,
    };
    if (scope !== 'bot' || !state.configData) {
      return (
        <LlmConfigCard
          {...shared}
          value={view.displayValue}
          onChange={(next) => editor.setField([key], next)}
        />
      );
    }
    const statusBadge = view.overridden ? (
      <Badge tone="primary">单 Bot 文件覆盖中</Badge>
    ) : (
      <Badge tone="neutral">未覆盖 · 跟随全局基线</Badge>
    );
    const actions = view.overridden ? (
      <Button
        variant="secondary"
        size="xs"
        title="移除单 Bot 覆盖，恢复跟随全局基线"
        onClick={() => editor.clearLlmOverride(key)}
      >
        <RotateCcw className="h-3 w-3" /> 恢复跟随全局基线
      </Button>
    ) : (
      <Button variant="secondary" size="xs" onClick={() => editor.startLlmOverride(key)}>
        为此 Bot 覆盖
      </Button>
    );
    const notice = view.overridden
      ? `${isEmbedding ? 'Embedding' : 'LLM'} 对象在单 Bot 覆盖中会整体替换全局基线（不做字段级合并）；API Key 不继承全局密钥，需为该 Bot 单独填写（留空仅保留该 Bot 已保存的密钥）。`
      : `当前未覆盖，实际生效继承自全局基线：${view.summary}（只读预览）。点击“为此 Bot 覆盖”可为该 Bot 单独配置。`;
    return (
      <LlmConfigCard
        {...shared}
        value={view.displayValue}
        readOnly={!view.overridden}
        statusBadge={statusBadge}
        actions={actions}
        notice={notice}
        onChange={(next) => editor.setField([key], next)}
      />
    );
  }

  const errorBanner = scope === 'security' ? securityError : state.errorMessage;
  const statusBanner = scope === 'security' ? null : state.statusMessage;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl<'global' | 'bot' | 'security'>
          ariaLabel="配置作用域切换"
          value={scope}
          onChange={changeScope}
          options={[
            {
              value: 'global',
              label: '全局基线',
              icon: <Sliders className="h-3.5 w-3.5" />,
              title: '全局基线配置 (isla-memory.config.json)',
            },
            {
              value: 'bot',
              label: bot ? `单 Bot 覆盖 (${bot.botId})` : '单 Bot 覆盖',
              disabled: !bot,
              title: '仅覆盖当前选中机器人的独立配置 (isla-memory.bots.json)',
            },
            {
              value: 'security',
              label: '访问令牌安全',
              icon: <KeyRound className="h-3.5 w-3.5" />,
            },
          ]}
        />

        {scope !== 'security' && (
          <div className="flex flex-wrap items-center gap-2">
            {isDirty && (
              <>
                <Badge tone="episodic">有未保存修改</Badge>
                <Button variant="secondary" size="sm" onClick={editor.reset}>
                  <RotateCcw className="h-3.5 w-3.5" /> 还原
                </Button>
              </>
            )}
            <SegmentedControl<'form' | 'json'>
              ariaLabel="配置编辑视图切换"
              value={state.rawMode ? 'json' : 'form'}
              onChange={(next) => {
                if ((next === 'json') !== state.rawMode) handleToggleRawMode();
              }}
              options={[
                { value: 'form', label: '表单', icon: <Sliders className="h-3.5 w-3.5" /> },
                { value: 'json', label: 'JSON', icon: <Code2 className="h-3.5 w-3.5" /> },
              ]}
            />
            <Button variant="primary" size="sm" loading={state.saving} onClick={() => void handleSave()}>
              <Save className="h-3.5 w-3.5" /> {state.saving ? '保存中...' : '持久化并热生效'}
            </Button>
          </div>
        )}
      </div>

      {statusBanner && (
        <div className="flex items-center gap-2 rounded-lg bg-[var(--accent-success-soft)] px-4 py-2 text-xs text-[var(--accent-success)]">
          <CheckCircle2 className="h-4 w-4" /> {statusBanner}
        </div>
      )}
      {errorBanner && (
        <div className="rounded-lg bg-[var(--accent-danger-soft)] px-4 py-2 text-xs text-[var(--accent-danger)]">
          {errorBanner}
        </div>
      )}

      {scope === 'security' ? (
        <SecuritySettingsPanel
          tokenSource={tokenSource}
          newToken={newToken}
          rotatedToken={rotatedToken}
          rotating={rotating}
          onNewTokenChange={setNewToken}
          onRotateToken={() => void handleRotateToken()}
        />
      ) : state.loading && !state.configData ? (
        <EmptyState text="正在加载系统配置..." />
      ) : state.loadError && !state.configData ? (
        <EmptyState
          tone="danger"
          title={`加载系统配置失败：${state.loadError}`}
          action={
            <Button variant="secondary" size="sm" onClick={() => void editor.load(scope, botId)}>
              重新加载
            </Button>
          }
        />
      ) : state.rawMode ? (
        <div className="panel-card p-4">
          <textarea
            aria-label="系统配置 JSON 源码"
            rows={22}
            value={state.jsonText}
            onChange={(e) => editor.setJsonText(e.target.value)}
            className="hairline-input w-full p-3 font-mono-num text-xs leading-relaxed"
          />
        </div>
      ) : (
        <div className="space-y-4">
          {scope === 'bot' && bot && <BotOneBotPanel botId={bot.botId} />}

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {scope === 'bot' && (
              <IngestionAccessCard
                ingestionValue={ingestionValue}
                onUpdateField={(field, value) => editor.setField(['ingestion', field], value)}
              />
            )}

            <BaseRetentionCard
              scope={scope}
              getInheritedField={editor.getInheritedField}
              getDraftValue={editor.getField}
              updateDraftPath={editor.setField}
            />

            <ExtractionBudgetCard
              scope={scope}
              getInheritedField={editor.getInheritedField}
              getDraftValue={editor.getField}
              updateDraftPath={editor.setField}
            />

            {renderLlmCard('extractorLlm')}
            {renderLlmCard('embedding')}
          </div>
        </div>
      )}
    </div>
  );
}
