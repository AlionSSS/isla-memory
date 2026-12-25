import { useState } from 'react';
import { apiFetch, botApiPath, getErrorMessage } from '../api.ts';
import type {
  BotOverviewResponse,
  BotRegistration,
  DiskBotSummary,
  MemoryTab,
  NavSection,
  OnboardingStatus,
  OneBotRuntimeStatus,
} from '../types.ts';
import { BotInstanceMatrix } from './overview/BotInstanceMatrix.tsx';
import {
  type BindingDraft,
  type CreateBotDraft,
  CreateBotModal,
  CreatedBotModal,
  ManageBotModal,
} from './overview/BotManagementModals.tsx';
import { BotOverviewMetrics } from './overview/BotOverviewMetrics.tsx';
import { OnboardingSection } from './overview/OnboardingSection.tsx';
import { useToast } from './Toast.tsx';
import { Button, EmptyState } from './ui/index.ts';

export function OverviewPage({
  bots,
  robots,
  onebotStatuses,
  onboarding,
  botsLoading,
  botsError,
  selectedBot,
  overview,
  loading,
  overviewError,
  onSelectBot,
  onRefreshBots,
  onRefreshOverview,
  onRetryOverview,
  onNavigate,
  onOpenSettingsScope,
  onOpenBotSettings,
  onOpenMemories,
}: {
  bots: DiskBotSummary[];
  robots: BotRegistration[];
  onebotStatuses: OneBotRuntimeStatus[];
  onboarding?: OnboardingStatus | null;
  botsLoading?: boolean;
  botsError?: string | null;
  selectedBot: DiskBotSummary | null;
  overview: BotOverviewResponse | null;
  loading: boolean;
  overviewError?: string | null;
  onSelectBot: (bot: DiskBotSummary) => void;
  onRefreshBots: () => Promise<void> | void;
  onRefreshOverview?: () => Promise<unknown> | undefined;
  onRetryOverview?: () => void;
  onNavigate: (nav: NavSection) => void;
  onOpenSettingsScope: (scope: 'global' | 'security') => void;
  onOpenBotSettings: (botId: string) => void;
  onOpenMemories: (tab: MemoryTab, status?: string) => void;
}) {
  const toast = useToast();
  const [wakingBotKey, setWakingBotKey] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createdBotId, setCreatedBotId] = useState<string | null>(null);
  const [draft, setDraft] = useState<CreateBotDraft>({ botId: '', platform: 'qq', accountId: '', botName: '' });
  const [managing, setManaging] = useState<DiskBotSummary | null>(null);
  const [bindingDraft, setBindingDraft] = useState<BindingDraft>({ platform: '', accountId: '', botName: '' });
  const [confirmBotId, setConfirmBotId] = useState('');
  const [busy, setBusy] = useState(false);

  async function wakeAndSelect(bot: DiskBotSummary) {
    if (wakingBotKey) return;
    if (bot.state === 'idle') {
      setWakingBotKey(bot.botId);
      try {
        await apiFetch(botApiPath(bot, '/wake'), { method: 'POST', body: '{}' });
        toast.success(`已唤醒机器人 ${bot.botId}`);
        await onRefreshBots();
        onSelectBot({ ...bot, state: 'running' });
      } catch (err) {
        toast.error(`唤醒失败: ${getErrorMessage(err)}`);
      } finally {
        setWakingBotKey(null);
      }
      return;
    }
    onSelectBot(bot);
  }

  async function createRobot() {
    if (busy) return;
    setBusy(true);
    try {
      const createdId = draft.botId.trim();
      await apiFetch('/bots', {
        method: 'POST',
        body: JSON.stringify({
          botId: createdId,
          platform: draft.platform.trim(),
          accountId: draft.accountId.trim(),
          botName: draft.botName.trim(),
        }),
      });
      toast.success(`已创建机器人 ${createdId}`);
      setCreateOpen(false);
      setDraft({ botId: '', platform: draft.platform, accountId: '', botName: '' });
      await onRefreshBots();
      setCreatedBotId(createdId);
    } catch (err) {
      toast.error(`创建失败: ${getErrorMessage(err)}`);
    } finally {
      setBusy(false);
    }
  }

  async function saveBinding() {
    if (!managing || busy) return;
    setBusy(true);
    try {
      await apiFetch(botApiPath(managing, ''), {
        method: 'PATCH',
        body: JSON.stringify({
          platform: bindingDraft.platform.trim(),
          accountId: bindingDraft.accountId.trim(),
          botName: bindingDraft.botName.trim(),
        }),
      });
      toast.success(`机器人 ${managing.botId} 已更新`);
      setManaging(null);
      await onRefreshBots();
    } catch (err) {
      toast.error(`改绑失败: ${getErrorMessage(err)}`);
    } finally {
      setBusy(false);
    }
  }

  async function deleteRobot() {
    if (!managing || busy) return;
    setBusy(true);
    try {
      await apiFetch(botApiPath(managing, ''), {
        method: 'DELETE',
        body: JSON.stringify({ confirmBotId }),
      });
      toast.success(`已删除机器人 ${managing.botId} 及其记忆库`);
      setManaging(null);
      setConfirmBotId('');
      await onRefreshBots();
    } catch (err) {
      toast.error(`删除失败: ${getErrorMessage(err)}`);
    } finally {
      setBusy(false);
    }
  }

  const firstRobotId = robots[0]?.botId ?? null;
  const showOnboarding = Boolean(
    onboarding && (!onboarding.hasRobot || !onboarding.hasExtractorLlm || !onboarding.hasHostToken),
  );

  return (
    <div className="space-y-6">
      {showOnboarding && onboarding && (
        <OnboardingSection
          onboarding={onboarding}
          firstRobotId={firstRobotId}
          onOpenCreate={() => {
            setManaging(null);
            setCreateOpen(true);
          }}
          onOpenBotSettings={onOpenBotSettings}
          onOpenSettingsScope={onOpenSettingsScope}
        />
      )}

      <BotInstanceMatrix
        bots={bots}
        robots={robots}
        onebotStatuses={onebotStatuses}
        botsLoading={botsLoading}
        botsError={botsError}
        selectedBot={selectedBot}
        wakingBotKey={wakingBotKey}
        onOpenCreate={() => {
          setManaging(null);
          setCreateOpen(true);
        }}
        onRefreshBots={() => {
          void onRefreshBots();
          void onRefreshOverview?.();
        }}
        onWakeAndSelect={(bot) => void wakeAndSelect(bot)}
        onOpenBotSettings={onOpenBotSettings}
        onManageBot={(bot) => {
          setManaging(bot);
          setBindingDraft({
            platform: bot.platform ?? '',
            accountId: bot.accountId ?? '',
            botName: bot.botName ?? '',
          });
          setConfirmBotId('');
        }}
      />

      {selectedBot &&
        (loading && !overview ? (
          <EmptyState text="正在读取当前机器人指标..." />
        ) : overviewError && !overview ? (
          <EmptyState
            className="p-10"
            tone="danger"
            title={`读取机器人指标失败：${overviewError}`}
            action={
              onRetryOverview ? (
                <Button variant="secondary" size="sm" onClick={onRetryOverview}>
                  重试读取
                </Button>
              ) : undefined
            }
          />
        ) : overview ? (
          <BotOverviewMetrics overview={overview} onNavigate={onNavigate} onOpenMemories={onOpenMemories} />
        ) : null)}

      <CreateBotModal
        open={createOpen}
        busy={busy}
        draft={draft}
        existingBots={robots}
        onChange={setDraft}
        onClose={() => setCreateOpen(false)}
        onSubmit={() => void createRobot()}
      />

      <CreatedBotModal
        createdBotId={createdBotId}
        onClose={() => setCreatedBotId(null)}
        onConfigureOneBot={onOpenBotSettings}
      />

      <ManageBotModal
        bot={managing}
        busy={busy}
        bindingDraft={bindingDraft}
        confirmBotId={confirmBotId}
        onBindingChange={setBindingDraft}
        onConfirmBotIdChange={setConfirmBotId}
        onClose={() => setManaging(null)}
        onSaveBinding={() => void saveBinding()}
        onDeleteRobot={() => void deleteRobot()}
      />
    </div>
  );
}
