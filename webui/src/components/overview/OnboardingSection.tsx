import { ArrowRight, CheckCircle2 } from 'lucide-react';
import type { OnboardingStatus } from '../../types.ts';
import { Badge } from '../Badge.tsx';
import { Button } from '../ui/index.ts';

function OnboardingStepCard({
  step,
  done,
  title,
  description,
  actionLabel,
  onAction,
}: {
  step: number;
  done: boolean;
  title: string;
  description: string;
  actionLabel: string;
  onAction: () => void;
}) {
  return (
    <div
      className={`flex flex-col justify-between gap-3 rounded-xl border p-3 text-xs ${
        done
          ? 'border-[var(--accent-success)]/30 bg-[var(--accent-success-soft)]/40'
          : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]'
      }`}
    >
      <div className="space-y-1.5">
        <div className="flex items-center gap-2">
          {done ? (
            <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--accent-success)]" />
          ) : (
            <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-[var(--accent-primary)] font-mono-num text-[10px] font-semibold text-[var(--accent-primary)]">
              {step}
            </span>
          )}
          <span className="font-semibold text-[var(--text-primary)]">{title}</span>
        </div>
        <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">{description}</p>
      </div>
      <div className="flex justify-end">
        <Button variant={done ? 'ghost' : 'secondary'} size="sm" onClick={onAction}>
          {actionLabel}
          <ArrowRight className="h-3 w-3" />
        </Button>
      </div>
    </div>
  );
}

export function OnboardingSection({
  onboarding,
  firstRobotId,
  onOpenCreate,
  onOpenBotSettings,
  onOpenSettingsScope,
}: {
  onboarding: OnboardingStatus;
  firstRobotId: string | null;
  onOpenCreate: () => void;
  onOpenBotSettings: (botId: string) => void;
  onOpenSettingsScope: (scope: 'global' | 'security') => void;
}) {
  const completedOnboardingCount =
    Number(onboarding.hasRobot) + Number(onboarding.hasExtractorLlm) + Number(onboarding.hasHostToken);

  return (
    <section className="panel-card border-[var(--accent-primary)]/40 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">首次使用配置待办</h2>
          <p className="text-xs text-[var(--text-muted)]">
            完成以下 3 步后即可开始采集对话、提炼记忆并接入 DSH（全部完成后此卡片自动隐藏）
          </p>
        </div>
        <Badge tone="primary">已完成 {completedOnboardingCount} / 3</Badge>
      </div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <OnboardingStepCard
          step={1}
          done={onboarding.hasRobot}
          title="登记机器人记忆库"
          description={
            onboarding.hasRobot
              ? onboarding.hasOneBotConfigured
                ? '已登记机器人并配置 OneBot v11 连接'
                : '已登记机器人；如需旁路采集，请补全 OneBot v11 连接（反向 WS 须填 Access Token）'
              : '创建首个机器人 ID、平台、账号绑定与社交昵称'
          }
          actionLabel={
            onboarding.hasRobot
              ? !onboarding.hasOneBotConfigured && firstRobotId
                ? '去配 OneBot'
                : '再建一个'
              : '新建机器人'
          }
          onAction={() => {
            if (onboarding.hasRobot && !onboarding.hasOneBotConfigured && firstRobotId) {
              onOpenBotSettings(firstRobotId);
            } else {
              onOpenCreate();
            }
          }}
        />
        <OnboardingStepCard
          step={2}
          done={onboarding.hasExtractorLlm}
          title="配置提炼模型"
          description={
            onboarding.hasExtractorLlm
              ? '已启用主提炼模型（extractorLlm）'
              : '在全局配置中设置 OpenAI 兼容提炼模型（未配置前仅保存原文，不自动提炼）'
          }
          actionLabel={onboarding.hasExtractorLlm ? '查看配置' : '去配置模型'}
          onAction={() => onOpenSettingsScope('global')}
        />
        <OnboardingStepCard
          step={3}
          done={onboarding.hasHostToken}
          title="签发 Host Token"
          description={
            onboarding.hasHostToken
              ? '已存在可用宿主接入令牌（供 dsh-isla-memory 调用 /api/v1/*）'
              : '签发至少一个 Host Token 并填入 DSH 的 dsh-isla-memory 插件'
          }
          actionLabel={onboarding.hasHostToken ? '管理令牌' : '去签发令牌'}
          onAction={() => onOpenSettingsScope('security')}
        />
      </div>
    </section>
  );
}
