import { useState } from 'react';
import { Copy, Eye, EyeOff, Pause, Play, Plus, ShieldOff } from 'lucide-react';
import { apiFetch, getErrorMessage } from '../api.ts';
import { useApiQuery } from '../hooks/useApiQuery.ts';
import type { BotRegistration, HostTokenRecord, HostTokensResponse } from '../types.ts';
import { Badge } from './Badge.tsx';
import { useToast } from './Toast.tsx';
import { Button, Field } from './ui/index.ts';

interface BotsListResponse {
  robots: BotRegistration[];
}

export function HostTokenManager() {
  const toast = useToast();
  const [name, setName] = useState('');
  const [scopeMode, setScopeMode] = useState<'all' | 'selected'>('all');
  const [selectedBotIds, setSelectedBotIds] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [revealedIds, setRevealedIds] = useState<ReadonlySet<string>>(() => new Set());

  const tokensQuery = useApiQuery<HostTokensResponse>(
    'host-tokens',
    (signal) => apiFetch<HostTokensResponse>('/host-tokens', { signal }),
    {
      onError: (err) => {
        toast.error(`读取宿主令牌失败: ${getErrorMessage(err)}`);
      },
    },
  );

  const robotsQuery = useApiQuery<BotsListResponse>(
    'host-tokens-robots',
    (signal) => apiFetch<BotsListResponse>('/bots', { signal }),
  );

  const tokens = tokensQuery.data?.tokens ?? [];
  const robots = robotsQuery.data?.robots ?? [];

  function toggleBotSelection(botId: string) {
    setSelectedBotIds((prev) =>
      prev.includes(botId) ? prev.filter((id) => id !== botId) : [...prev, botId],
    );
  }

  function toggleReveal(id: string) {
    setRevealedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function copyToken(record: HostTokenRecord) {
    try {
      await navigator.clipboard.writeText(record.token);
      toast.success(`已复制令牌「${record.name}」`);
    } catch {
      toast.error('复制失败，请展开后手动选中复制');
    }
  }

  async function handleCreate() {
    if (creating) return;
    const trimmed = name.trim();
    if (!trimmed) {
      toast.error('请填写宿主令牌名称');
      return;
    }
    if (scopeMode === 'selected' && selectedBotIds.length === 0) {
      toast.error('请至少选择一个授权机器人，或选择全部机器人 (*)');
      return;
    }
    setCreating(true);
    try {
      const res = await apiFetch<{ ok: true; token: HostTokenRecord }>('/host-tokens', {
        method: 'POST',
        body: JSON.stringify({
          name: trimmed,
          botIds: scopeMode === 'all' ? '*' : selectedBotIds,
        }),
      });
      setName('');
      setSelectedBotIds([]);
      setScopeMode('all');
      setRevealedIds((prev) => new Set(prev).add(res.token.id));
      toast.success(`已创建宿主令牌「${res.token.name}」`);
      await tokensQuery.reload();
    } catch (err) {
      toast.error(`创建宿主令牌失败: ${getErrorMessage(err)}`);
    } finally {
      setCreating(false);
    }
  }

  async function handleToggleEnabled(record: HostTokenRecord) {
    if (togglingId) return;
    const enable = record.disabledAt !== null;
    setTogglingId(record.id);
    try {
      await apiFetch(`/host-tokens/${encodeURIComponent(record.id)}/${enable ? 'enable' : 'disable'}`, {
        method: 'POST',
      });
      toast.success(`${enable ? '已启用' : '已停用'}宿主令牌「${record.name}」`);
      await tokensQuery.reload();
    } catch (err) {
      toast.error(`${enable ? '启用' : '停用'}宿主令牌失败: ${getErrorMessage(err)}`);
    } finally {
      setTogglingId(null);
    }
  }

  async function handleRemove(record: HostTokenRecord) {
    if (removingId) return;
    if (!window.confirm(`确定撤销宿主令牌「${record.name}」？撤销后将直接删除该令牌且不可恢复，对应宿主将立即无法访问 /api/v1/*。`)) {
      return;
    }
    setRemovingId(record.id);
    try {
      await apiFetch(`/host-tokens/${encodeURIComponent(record.id)}`, {
        method: 'DELETE',
      });
      setRevealedIds((prev) => {
        const next = new Set(prev);
        next.delete(record.id);
        return next;
      });
      toast.success(`已撤销并删除宿主令牌「${record.name}」`);
      await tokensQuery.reload();
    } catch (err) {
      toast.error(`撤销宿主令牌失败: ${getErrorMessage(err)}`);
    } finally {
      setRemovingId(null);
    }
  }

  return (
    <div className="panel-card space-y-4 p-5 text-xs">
      <div className="space-y-1">
        <div className="text-sm font-semibold">宿主接入 Token（/api/v1/*）</div>
        <div className="text-[var(--text-secondary)]">
          供 DSH、AstrBot 等外部宿主以 <code className="font-mono-num">Authorization: Bearer &lt;token&gt;</code>{' '}
          调用业务 API。凭据保存在数据目录 <code className="font-mono-num">.host-tokens.json</code>（不进入快照与日志），管理员可随时查看并复制明文，也可停用/启用或撤销（删除）令牌。
        </div>
      </div>

      <div className="space-y-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3.5">
        <div className="font-semibold text-[var(--text-primary)]">创建新宿主令牌</div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="令牌名称">
            {(id) => (
              <input
                id={id}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如 dsh-gray"
                className="hairline-input w-full px-3 py-2"
              />
            )}
          </Field>
          <Field label="授权范围">
            {() => (
              <div className="flex items-center gap-3 py-2">
                <label className="flex cursor-pointer items-center gap-1.5">
                  <input
                    type="radio"
                    name="host-token-scope"
                    checked={scopeMode === 'all'}
                    onChange={() => setScopeMode('all')}
                  />
                  <span>全部机器人 (*)</span>
                </label>
                <label className="flex cursor-pointer items-center gap-1.5">
                  <input
                    type="radio"
                    name="host-token-scope"
                    checked={scopeMode === 'selected'}
                    onChange={() => setScopeMode('selected')}
                  />
                  <span>指定机器人</span>
                </label>
              </div>
            )}
          </Field>
        </div>

        {scopeMode === 'selected' && (
          <div className="space-y-1.5">
            <div className="text-[var(--text-secondary)]">选择允许访问的机器人：</div>
            {robots.length === 0 ? (
              <div className="text-[var(--text-muted)]">当前暂无已登记机器人</div>
            ) : (
              <div className="flex flex-wrap gap-2">
                {robots.map((robot) => {
                  const checked = selectedBotIds.includes(robot.botId);
                  return (
                    <label
                      key={robot.botId}
                      className="flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleBotSelection(robot.botId)}
                      />
                      <span className="font-mono-num font-medium">{robot.botId}</span>
                      <span className="text-[var(--text-muted)]">
                        ({robot.platform}:{robot.accountId})
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        )}

        <div>
          <Button variant="primary" size="sm" loading={creating} onClick={() => void handleCreate()}>
            <Plus className="h-3.5 w-3.5" /> {creating ? '创建中...' : '生成宿主令牌'}
          </Button>
        </div>
      </div>

      <div className="space-y-2">
        <div className="font-semibold text-[var(--text-primary)]">已签发令牌 ({tokens.length})</div>
        {tokensQuery.isInitialLoading ? (
          <div className="text-[var(--text-muted)]">正在加载宿主令牌...</div>
        ) : tokens.length === 0 ? (
          <div className="rounded-lg bg-[var(--bg-elevated)] p-3 text-[var(--text-muted)]">
            尚未创建任何宿主接入令牌。
          </div>
        ) : (
          <div className="space-y-2">
            {tokens.map((record) => {
              const disabled = record.disabledAt !== null;
              const revealed = revealedIds.has(record.id);
              const masked = `${record.token.slice(0, 14)}${'•'.repeat(16)}`;
              return (
                <div
                  key={record.id}
                  className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-[var(--text-primary)]">{record.name}</span>
                      <Badge tone={disabled ? 'neutral' : 'success'}>
                        {disabled ? '已停用' : '已启用'}
                      </Badge>
                      <span className="font-mono-num text-[var(--text-muted)]">{record.id}</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button variant="secondary" size="sm" onClick={() => toggleReveal(record.id)}>
                        {revealed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                        {revealed ? '隐藏' : '查看明文'}
                      </Button>
                      <Button variant="secondary" size="sm" onClick={() => void copyToken(record)}>
                        <Copy className="h-3.5 w-3.5" /> 复制
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={togglingId === record.id}
                        onClick={() => void handleToggleEnabled(record)}
                      >
                        {disabled ? (
                          <Play className="h-3.5 w-3.5" />
                        ) : (
                          <Pause className="h-3.5 w-3.5" />
                        )}
                        {disabled ? '启用' : '停用'}
                      </Button>
                      <Button
                        variant="danger"
                        size="sm"
                        loading={removingId === record.id}
                        onClick={() => void handleRemove(record)}
                      >
                        <ShieldOff className="h-3.5 w-3.5" /> 撤销
                      </Button>
                    </div>
                  </div>

                  <div className="select-all break-all rounded bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono-num text-[11px] text-[var(--text-primary)]">
                    {revealed ? record.token : masked}
                  </div>

                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-[var(--text-secondary)]">
                    <span>
                      授权范围：
                      <strong className="ml-1 font-mono-num text-[var(--text-primary)]">
                        {record.botIds === '*' ? '全部机器人 (*)' : record.botIds.join(', ')}
                      </strong>
                    </span>
                    <span>创建时间：{record.createdAt}</span>
                    {record.disabledAt && <span>停用时间：{record.disabledAt}</span>}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
