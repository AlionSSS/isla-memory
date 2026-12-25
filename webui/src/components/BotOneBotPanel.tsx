import { useCallback, useEffect, useState } from 'react';
import { Copy, Eye, EyeOff, KeyRound, RefreshCw, Save, Wifi, WifiOff } from 'lucide-react';
import {
  DEFAULT_ONEBOT_HEARTBEAT_TIMEOUT_MS,
  isValidOneBotHeartbeatTimeoutMs,
  ONEBOT_HEARTBEAT_LIMITS,
} from '../../../src/config/constraints.ts';
import { apiFetch, getErrorMessage } from '../api.ts';
import type { BotOneBotResponse, OneBotConnectionMode, OneBotConnectionStatus } from '../types.ts';
import { formatRelative } from '../utils/format.ts';
import { generateAccessToken } from '../utils/token.ts';
import { Badge } from './Badge.tsx';
import { useToast } from './Toast.tsx';
import { Button, Field } from './ui/index.ts';

function statusBadge(status: OneBotConnectionStatus) {
  switch (status) {
    case 'connected':
      return <Badge tone="success">已连接</Badge>;
    case 'connecting':
      return <Badge tone="episodic">连接中</Badge>;
    case 'disconnected':
      return <Badge tone="danger">未连接</Badge>;
    case 'disabled':
      return <Badge tone="neutral">已停用</Badge>;
  }
}

export function BotOneBotPanel({ botId }: { botId: string }) {
  const toast = useToast();
  const [data, setData] = useState<BotOneBotResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const [mode, setMode] = useState<OneBotConnectionMode>('disabled');
  const [url, setUrl] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [showAccessToken, setShowAccessToken] = useState(false);
  const [heartbeatTimeoutMs, setHeartbeatTimeoutMs] = useState(String(DEFAULT_ONEBOT_HEARTBEAT_TIMEOUT_MS));

  const fetchStatus = useCallback(async (syncForm: boolean) => {
    try {
      const res = await apiFetch<BotOneBotResponse>(`/bots/${encodeURIComponent(botId)}/onebot`);
      setData(res);
      if (syncForm) {
        setMode(res.onebot.mode);
        setUrl(res.onebot.url);
        setAccessToken(res.onebot.accessToken);
        setShowAccessToken(false);
        setHeartbeatTimeoutMs(String(res.onebot.heartbeatTimeoutMs));
      }
    } catch (err) {
      if (syncForm) toast.error(`读取 OneBot 连接配置失败: ${getErrorMessage(err)}`);
    } finally {
      setLoading(false);
    }
  }, [botId, toast]);

  useEffect(() => {
    setLoading(true);
    void fetchStatus(true);
    const timer = window.setInterval(() => {
      void fetchStatus(false);
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [fetchStatus]);

  async function save() {
    if (saving) return;
    const timeoutVal = Number(heartbeatTimeoutMs);
    if (!isValidOneBotHeartbeatTimeoutMs(timeoutVal)) {
      toast.error(`心跳超时必须在 ${ONEBOT_HEARTBEAT_LIMITS.min} ~ ${ONEBOT_HEARTBEAT_LIMITS.max} 毫秒之间`);
      return;
    }
    if (mode === 'forward' && !url.trim()) {
      toast.error('正向 WS 模式必须填写 ws:// 或 wss:// 地址');
      return;
    }
    if (mode === 'reverse' && !accessToken.trim()) {
      toast.error('反向 WS 模式必须配置 Access Token（即便仅限本机回环也必须鉴权）');
      return;
    }
    setSaving(true);
    try {
      const res = await apiFetch<BotOneBotResponse & { ok: boolean }>(
        `/bots/${encodeURIComponent(botId)}/onebot`,
        {
          method: 'PUT',
          body: JSON.stringify({
            mode,
            url: url.trim(),
            accessToken: accessToken.trim(),
            heartbeatTimeoutMs: timeoutVal,
          }),
        },
      );
      setData(res);
      setAccessToken(res.onebot.accessToken);
      setShowAccessToken(false);
      toast.success(`已保存并热重载 ${botId} 的 OneBot WS 连接`);
    } catch (err) {
      toast.error(`保存 OneBot 连接失败: ${getErrorMessage(err)}`);
    } finally {
      setSaving(false);
    }
  }

  async function copyReverseUrl() {
    if (!data) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const full = `${proto}//${window.location.host}${data.reversePath}`;
    try {
      await navigator.clipboard.writeText(full);
      toast.success('已复制反向 WS 接入地址');
    } catch {
      toast.error('复制失败，请手动复制');
    }
  }

  function generateToken() {
    const next = generateAccessToken();
    setAccessToken(next);
    setShowAccessToken(true);
  }

  async function copyAccessToken() {
    if (!accessToken) return;
    try {
      await navigator.clipboard.writeText(accessToken);
      toast.success('已复制 Access Token');
    } catch {
      toast.error('复制失败，请手动复制');
    }
  }

  const runtime = data?.status;
  const mask = data?.onebot.accessTokenMask;
  const savedToken = data?.onebot.accessToken ?? '';

  return (
    <div className="panel-card space-y-3 p-4 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {runtime?.status === 'connected' ? (
            <Wifi className="h-4 w-4 text-[var(--accent-success)]" />
          ) : (
            <WifiOff className="h-4 w-4 text-[var(--text-muted)]" />
          )}
          <span className="text-sm font-semibold">OneBot v11 连接配置</span>
          {runtime && statusBadge(runtime.status)}
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" onClick={() => void fetchStatus(false)}>
            <RefreshCw className="h-3.5 w-3.5" /> 刷新状态
          </Button>
          <Button variant="primary" size="sm" loading={saving} onClick={() => void save()}>
            <Save className="h-3.5 w-3.5" /> {saving ? '重载中...' : '保存并热重载连接'}
          </Button>
        </div>
      </div>

      {loading && !data ? (
        <div className="text-[var(--text-muted)]">正在加载 OneBot 连接状态...</div>
      ) : (
        <>
          {runtime && (
            <div className="grid grid-cols-1 gap-2 rounded-lg bg-[var(--bg-elevated)] p-3 text-[11px] sm:grid-cols-3">
              <div>
                <span className="text-[var(--text-muted)]">最近事件时间：</span>
                <span className="font-mono-num text-[var(--text-primary)]">
                  {runtime.lastEventAt ? formatRelative(runtime.lastEventAt) : '暂无'}
                </span>
              </div>
              <div>
                <span className="text-[var(--text-muted)]">最近建连时间：</span>
                <span className="font-mono-num text-[var(--text-primary)]">
                  {runtime.connectedAt ? formatRelative(runtime.connectedAt) : '暂无'}
                </span>
              </div>
              <div>
                <span className="text-[var(--text-muted)]">校验账号 (self_id)：</span>
                <span className="font-mono-num text-[var(--text-primary)]">
                  {data?.platform}:{data?.accountId}
                </span>
              </div>
              {runtime.lastError && (
                <div className="sm:col-span-3 text-[var(--accent-danger)]">
                  最近错误：{runtime.lastError}
                </div>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <Field label="连接模式">
              {(id) => (
                <select
                  id={id}
                  value={mode}
                  onChange={(e) => {
                    const nextMode = e.target.value as OneBotConnectionMode;
                    setMode(nextMode);
                    if (nextMode === 'reverse' && !accessToken.trim()) {
                      setAccessToken(generateAccessToken());
                      setShowAccessToken(true);
                    }
                  }}
                  className="hairline-input w-full px-2.5 py-1.5"
                >
                  <option value="disabled">停用</option>
                  <option value="reverse">反向 WS：等待 OneBot 接入</option>
                  <option value="forward">正向 WS：主动连接 OneBot</option>
                </select>
              )}
            </Field>

            <Field label="心跳超时看门狗 (毫秒)">
              {(id) => (
                <input
                  id={id}
                  type="number"
                  min={1000}
                  max={3600000}
                  value={heartbeatTimeoutMs}
                  onChange={(e) => setHeartbeatTimeoutMs(e.target.value)}
                  className="hairline-input w-full px-2.5 py-1.5 font-mono-num"
                />
              )}
            </Field>

            {mode === 'forward' && (
              <Field label="OneBot 正向 WS 地址 (url)">
                {(id) => (
                  <input
                    id={id}
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder="ws://127.0.0.1:3001"
                    className="hairline-input w-full px-2.5 py-1.5 font-mono-num"
                  />
                )}
              </Field>
            )}

            {mode === 'reverse' && data && (
              <Field label="反向 WS 接入端点（供 OneBot 配置）">
                {() => (
                  <div className="flex items-center gap-2">
                    <code className="hairline-input flex-1 truncate px-2.5 py-1.5 font-mono-num text-[11px]">
                      {data.reversePath}
                    </code>
                    <Button variant="secondary" size="sm" onClick={() => void copyReverseUrl()}>
                      <Copy className="h-3.5 w-3.5" /> 复制
                    </Button>
                  </div>
                )}
              </Field>
            )}

            <Field
              label={
                mode === 'reverse'
                  ? '反向连接令牌 Access Token（必填，Bearer / ?access_token=）'
                  : 'Access Token（可选，Bearer / ?access_token=）'
              }
            >
              {(id) => (
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2">
                    <input
                      id={id}
                      type={showAccessToken ? 'text' : 'password'}
                      value={accessToken}
                      onChange={(e) => setAccessToken(e.target.value)}
                      placeholder={
                        mode === 'reverse'
                          ? '必填，可点击右侧「自动生成」'
                          : mask?.configured
                            ? '留空保持当前 Token'
                            : '可选（正向 WS 服务端要求时填写）'
                      }
                      className="hairline-input min-w-0 flex-1 px-2.5 py-1.5 font-mono-num"
                    />
                    {mode === 'reverse' && (
                      <Button
                        variant="secondary"
                        size="sm"
                        title="生成高熵随机 Access Token 填入输入框（仅反向 WS 使用）"
                        onClick={generateToken}
                      >
                        <KeyRound className="h-3.5 w-3.5" /> 自动生成
                      </Button>
                    )}
                    <Button
                      variant="secondary"
                      size="sm"
                      title={showAccessToken ? '隐藏 Token' : '显示 Token'}
                      onClick={() => setShowAccessToken((prev) => !prev)}
                    >
                      {showAccessToken ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    </Button>
                    {accessToken && (
                      <Button
                        variant="secondary"
                        size="sm"
                        title="复制 Access Token"
                        onClick={() => void copyAccessToken()}
                      >
                        <Copy className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                  {accessToken && accessToken !== savedToken && (
                    <div className="text-[11px] text-[var(--text-muted)]">
                      新 Token 已填入但尚未保存；请保存并热重载，并将同一 Token 配置到 OneBot 客户端（<code className="font-mono-num">Authorization: Bearer &lt;token&gt;</code> 或 <code className="font-mono-num">?access_token=&lt;token&gt;</code>）。
                    </div>
                  )}
                </div>
              )}
            </Field>
          </div>
        </>
      )}
    </div>
  );
}
