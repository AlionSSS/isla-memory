import { AlertTriangle, Plus, RefreshCw } from 'lucide-react';
import type {
  BotRegistration,
  DiskBotSummary,
  OneBotConnectionMode,
  OneBotConnectionStatus,
  OneBotRuntimeStatus,
} from '../../types.ts';
import { formatBytes, formatRelative } from '../../utils/format.ts';
import { Badge } from '../Badge.tsx';
import { Button, EmptyState } from '../ui/index.ts';

function resolveOneBotNotice(
  bot: DiskBotSummary,
  robot: BotRegistration | undefined,
  runtime: OneBotRuntimeStatus | undefined,
): { tone: 'warning' | 'danger'; text: string } | null {
  if (!bot.registered || !robot) {
    return { tone: 'warning', text: 'OneBot v11 连接未配置' };
  }
  const config = robot.onebot;
  if (!config) {
    return { tone: 'warning', text: 'OneBot v11 连接未配置' };
  }
  if (config.mode === 'disabled') {
    return { tone: 'warning', text: 'OneBot v11 连接已停用' };
  }
  const mode: OneBotConnectionMode = runtime?.mode ?? config.mode;
  const status: OneBotConnectionStatus = runtime?.status ?? 'disconnected';
  if (status === 'connected' || status === 'connecting') return null;
  if (runtime?.lastError) {
    return { tone: 'danger', text: `OneBot v11 连接异常：${runtime.lastError}` };
  }
  if (status === 'disabled') {
    return { tone: 'danger', text: 'OneBot v11 连接异常：连接未启用' };
  }
  return {
    tone: 'danger',
    text:
      mode === 'reverse'
        ? 'OneBot v11 尚未接入（等待 OneBot 客户端连接反向 WS）'
        : 'OneBot v11 未连接（正在重连 OneBot 服务）',
  };
}

export function BotInstanceMatrix({
  bots,
  robots,
  onebotStatuses,
  botsLoading,
  botsError,
  selectedBot,
  wakingBotKey,
  onOpenCreate,
  onRefreshBots,
  onWakeAndSelect,
  onOpenBotSettings,
  onManageBot,
}: {
  bots: DiskBotSummary[];
  robots: BotRegistration[];
  onebotStatuses: OneBotRuntimeStatus[];
  botsLoading?: boolean;
  botsError?: string | null;
  selectedBot: DiskBotSummary | null;
  wakingBotKey: string | null;
  onOpenCreate: () => void;
  onRefreshBots: () => void;
  onWakeAndSelect: (bot: DiskBotSummary) => void;
  onOpenBotSettings: (botId: string) => void;
  onManageBot: (bot: DiskBotSummary) => void;
}) {
  const robotById = new Map(robots.map((robot) => [robot.botId, robot]));
  const onebotStatusByBotId = new Map(onebotStatuses.map((status) => [status.botId, status]));

  return (
    <section>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">记忆库实例矩阵</h2>
          <p className="text-xs text-[var(--text-muted)]">
            记忆库归属于机器人 ID；社交账号只是路由，改绑不会动记忆内容
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" size="sm" onClick={onOpenCreate}>
            <Plus className="h-3.5 w-3.5" />
            新建机器人记忆库
          </Button>
          <Button variant="secondary" size="sm" loading={botsLoading} onClick={onRefreshBots}>
            <RefreshCw className={`h-3.5 w-3.5 ${botsLoading ? 'animate-spin' : ''}`} />
            {botsLoading ? '扫描中...' : '刷新'}
          </Button>
        </div>
      </div>

      {botsError && bots.length === 0 ? (
        <EmptyState
          className="p-8"
          tone="danger"
          title={`读取机器人列表失败：${botsError}`}
          action={
            <Button variant="secondary" size="sm" onClick={onRefreshBots}>
              重试扫描
            </Button>
          }
        />
      ) : bots.length === 0 ? (
        <EmptyState
          className="p-8"
          text={
            botsLoading
              ? '正在扫描机器人库目录...'
              : '当前 dataDir 下暂无机器人库目录。请点击右上角「新建机器人记忆库」手动登记，再配置 OneBot v11 连接。'
          }
        />
      ) : (
        <div
          className={`grid gap-3 ${
            bots.length === 1
              ? 'grid-cols-1 md:max-w-xl'
              : bots.length === 2
                ? 'grid-cols-1 md:grid-cols-2'
                : 'grid-cols-1 md:grid-cols-2 xl:grid-cols-3'
          }`}
        >
          {bots.map((bot) => {
            const active = selectedBot?.botId === bot.botId;
            const waking = wakingBotKey === bot.botId;
            const onebotNotice = resolveOneBotNotice(bot, robotById.get(bot.botId), onebotStatusByBotId.get(bot.botId));
            const noticeClass =
              onebotNotice?.tone === 'danger'
                ? 'bg-[var(--accent-danger-soft)] text-[var(--accent-danger)]'
                : 'bg-[var(--accent-episodic-soft)] text-[var(--accent-episodic)]';
            const noticeContent = onebotNotice && (
              <>
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span className="min-w-0 flex-1 break-words">{onebotNotice.text}</span>
                {bot.registered && <span className="shrink-0 font-medium">去配置</span>}
              </>
            );
            return (
              <div
                key={bot.botId}
                className={`panel-card p-4 transition ${
                  active
                    ? 'border-[var(--accent-primary)]/70 bg-[color-mix(in_srgb,var(--accent-primary-soft)_26%,var(--bg-surface))] shadow-[0_0_0_1px_var(--accent-primary-soft)]'
                    : 'hover:border-[var(--border-strong)]'
                }`}
              >
                <button
                  type="button"
                  disabled={Boolean(wakingBotKey)}
                  onClick={() => onWakeAndSelect(bot)}
                  className="w-full text-left disabled:opacity-70"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-semibold text-[var(--text-primary)]">
                        {bot.botName ?? bot.botId}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-[var(--text-muted)]">
                        <span className="font-mono-num">{bot.botId}</span>
                        {bot.platform && bot.accountId ? (
                          <span className="inline-flex items-center gap-1 whitespace-nowrap font-mono-num">
                            <span aria-hidden="true" className="opacity-60">·</span>
                            <span>
                              {bot.platform} / {bot.accountId}
                            </span>
                          </span>
                        ) : (
                          <Badge tone="danger">未登记绑定</Badge>
                        )}
                      </div>
                    </div>
                    <Badge tone={bot.state === 'running' ? 'success' : waking ? 'episodic' : 'neutral'}>
                      {waking ? '唤醒中...' : bot.state === 'running' ? '运行中 · 持有租约' : '休眠中 · 点击唤醒'}
                    </Badge>
                  </div>
                  <div className="mt-2 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                    <span className="font-mono-num">库体积 {formatBytes(bot.dbBytes)}</span>
                    <span>
                      {bot.lastActiveAt
                        ? `活跃 ${formatRelative(bot.lastActiveAt)}`
                        : `更新 ${formatRelative(bot.dbUpdatedAt)}`}
                    </span>
                  </div>
                </button>
                {onebotNotice &&
                  (bot.registered ? (
                    <button
                      type="button"
                      onClick={() => onOpenBotSettings(bot.botId)}
                      title="前往配置中心 → 单 Bot 覆盖，配置 OneBot v11 连接"
                      className={`mt-3 flex w-full items-start gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-[11px] leading-snug transition hover:brightness-110 ${noticeClass}`}
                    >
                      {noticeContent}
                    </button>
                  ) : (
                    <div
                      className={`mt-3 flex items-start gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] leading-snug ${noticeClass}`}
                    >
                      {noticeContent}
                    </div>
                  ))}
                {bot.registered && (
                  <div className="mt-3 flex justify-end gap-2 border-t border-[var(--border-subtle)] pt-2.5">
                    <Button variant="ghost" size="sm" onClick={() => onManageBot(bot)}>
                      配置 / 删除
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
