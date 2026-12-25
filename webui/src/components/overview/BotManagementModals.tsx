import { useId } from 'react';
import { ArrowRight, CheckCircle2, Trash2 } from 'lucide-react';
import type { BotRegistration, DiskBotSummary } from '../../types.ts';
import { Button, Field, Modal } from '../ui/index.ts';

export interface CreateBotDraft {
  botId: string;
  platform: string;
  accountId: string;
  botName: string;
}

export interface BindingDraft {
  platform: string;
  accountId: string;
  botName: string;
}

const BOT_ID_PATTERN = /^[a-z0-9_-]{1,64}$/;
const WINDOWS_RESERVED_BOT_ID = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/;
const PLATFORM_PATTERN = /^[A-Za-z0-9_]{1,32}$/;
const ACCOUNT_ID_PATTERN = /^[^\s\x00-\x1f\x7f\uD800-\uDFFF]+$/u;

function validateCreateBotDraft(draft: CreateBotDraft, existingBots: BotRegistration[]) {
  const botId = draft.botId.trim();
  const platform = draft.platform.trim();
  const accountId = draft.accountId.trim();
  const botName = draft.botName.trim();

  let botIdError: string | undefined;
  if (botId) {
    if (!BOT_ID_PATTERN.test(botId)) {
      botIdError = '仅支持 1-64 位小写字母、数字、短横线 (-) 或下划线 (_)';
    } else if (WINDOWS_RESERVED_BOT_ID.test(botId)) {
      botIdError = '不能使用 Windows 系统保留名称（如 con、nul、aux 等）';
    } else if (existingBots.some((bot) => bot.botId === botId)) {
      botIdError = `机器人 ID「${botId}」已存在`;
    }
  }

  let platformError: string | undefined;
  if (platform && !PLATFORM_PATTERN.test(platform)) {
    platformError = '仅支持 1-32 位字母、数字或下划线';
  }

  let accountIdError: string | undefined;
  if (accountId) {
    if (accountId.length > 256 || !ACCOUNT_ID_PATTERN.test(accountId)) {
      accountIdError = '不能包含空白或控制字符，且长度不超过 256 位';
    } else if (platform && !platformError) {
      const normalizedPlatform = platform.toLowerCase();
      const conflict = existingBots.find(
        (bot) => bot.platform.toLowerCase() === normalizedPlatform && bot.accountId === accountId,
      );
      if (conflict) {
        accountIdError = `该账号已绑定到机器人「${conflict.botId}」`;
      }
    }
  }

  const complete = Boolean(botId && platform && accountId && botName);
  const valid = complete && !botIdError && !platformError && !accountIdError;

  return { botIdError, platformError, accountIdError, valid };
}

export function CreateBotModal({
  open,
  busy,
  draft,
  existingBots = [],
  onChange,
  onClose,
  onSubmit,
}: {
  open: boolean;
  busy: boolean;
  draft: CreateBotDraft;
  existingBots?: BotRegistration[];
  onChange: (next: CreateBotDraft) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const formId = useId();
  if (!open) return null;

  const { botIdError, platformError, accountIdError, valid } = validateCreateBotDraft(draft, existingBots);

  return (
    <Modal
      title="新建机器人记忆库"
      subtitle="机器人 ID 创建后不可更改，社交账号仅用于路由消息"
      maxWidthClass="max-w-md"
      closeDisabled={busy}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            size="sm"
            loading={busy}
            disabled={!valid}
          >
            创建并建库
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="space-y-4 text-xs"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && valid) onSubmit();
        }}
      >
        <Field
          label="机器人 ID"
          hint={botIdError ? undefined : '小写字母、数字、- 或 _'}
          error={botIdError}
        >
          {(id) => (
            <input
              id={id}
              autoFocus
              required
              autoComplete="off"
              spellCheck={false}
              aria-invalid={Boolean(botIdError) || undefined}
              className="hairline-input w-full px-3 py-2 text-xs font-mono-num"
              value={draft.botId}
              onChange={(e) => onChange({ ...draft, botId: e.target.value })}
              placeholder="isla"
            />
          )}
        </Field>

        <div className="grid grid-cols-2 gap-3">
          <Field label="社交平台" error={platformError}>
            {(id) => (
              <input
                id={id}
                required
                autoComplete="off"
                spellCheck={false}
                aria-invalid={Boolean(platformError) || undefined}
                className="hairline-input w-full px-3 py-2 text-xs font-mono-num"
                value={draft.platform}
                onChange={(e) => onChange({ ...draft, platform: e.target.value })}
                placeholder="qq"
              />
            )}
          </Field>

          <Field label="社交账号 ID" error={accountIdError}>
            {(id) => (
              <input
                id={id}
                required
                autoComplete="off"
                spellCheck={false}
                aria-invalid={Boolean(accountIdError) || undefined}
                className="hairline-input w-full px-3 py-2 text-xs font-mono-num"
                value={draft.accountId}
                onChange={(e) => onChange({ ...draft, accountId: e.target.value })}
                placeholder="10086"
              />
            )}
          </Field>
        </div>

        <Field label="社交昵称">
          {(id) => (
            <input
              id={id}
              required
              autoComplete="off"
              className="hairline-input w-full px-3 py-2 text-xs"
              value={draft.botName}
              onChange={(e) => onChange({ ...draft, botName: e.target.value })}
              placeholder="艾拉"
            />
          )}
        </Field>
      </form>
    </Modal>
  );
}

export function CreatedBotModal({
  createdBotId,
  onClose,
  onConfigureOneBot,
}: {
  createdBotId: string | null;
  onClose: () => void;
  onConfigureOneBot: (botId: string) => void;
}) {
  if (!createdBotId) return null;
  return (
    <Modal
      title="机器人记忆库已创建"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>
            稍后配置
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              const target = createdBotId;
              onClose();
              onConfigureOneBot(target);
            }}
          >
            <ArrowRight className="h-3.5 w-3.5" /> 去配置 OneBot v11 连接
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-xs">
        <div className="flex items-center gap-2 rounded-lg bg-[var(--accent-success-soft)] px-3 py-2 text-[var(--accent-success)]">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          已创建机器人 <span className="font-mono-num font-semibold">{createdBotId}</span> 及其记忆库。
        </div>
        <p className="leading-relaxed text-[var(--text-secondary)]">
          下一步请配置 <strong className="text-[var(--text-primary)]">OneBot v11 连接</strong>
          （连接模式、反向 WS 接入端点等），否则机器人不会收到消息，也无法开始提炼记忆。
        </p>
        <p className="text-[11px] text-[var(--text-muted)]">
          点击下方按钮将打开「配置中心 → 单 Bot 覆盖」，并自动选中该机器人。
        </p>
      </div>
    </Modal>
  );
}

export function ManageBotModal({
  bot,
  busy,
  bindingDraft,
  confirmBotId,
  onBindingChange,
  onConfirmBotIdChange,
  onClose,
  onSaveBinding,
  onDeleteRobot,
}: {
  bot: DiskBotSummary | null;
  busy: boolean;
  bindingDraft: BindingDraft;
  confirmBotId: string;
  onBindingChange: (next: BindingDraft) => void;
  onConfirmBotIdChange: (value: string) => void;
  onClose: () => void;
  onSaveBinding: () => void;
  onDeleteRobot: () => void;
}) {
  if (!bot) return null;
  return (
    <Modal
      title={`配置机器人记忆库 ${bot.botId}`}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>
            关闭
          </Button>
          <Button
            variant="primary"
            size="sm"
            loading={busy}
            disabled={!bindingDraft.platform.trim() || !bindingDraft.accountId.trim() || !bindingDraft.botName.trim()}
            onClick={onSaveBinding}
          >
            保存
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-xs">
        <p className="text-[var(--text-muted)]">
          昵称决定机器人怎么称呼自己（
          <code className="rounded bg-[var(--bg-elevated)] px-1 py-0.5 font-mono-num text-[11px] text-[var(--text-primary)]">
            @自己
          </code>{' '}
          渲染与提炼时的“我是谁”）。改绑只改变记忆路由，记忆库内容一字不改；保存后该机器人会按新账号重新打开。
        </p>
        <label className="block space-y-1">
          <span className="text-[var(--text-secondary)]">社交昵称（机器人在社交平台上的名字）</span>
          <input
            className="hairline-input w-full px-2.5 py-1.5"
            value={bindingDraft.botName}
            onChange={(e) => onBindingChange({ ...bindingDraft, botName: e.target.value })}
            placeholder="艾拉"
          />
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="block space-y-1">
            <span className="text-[var(--text-secondary)]">社交平台</span>
            <input
              className="hairline-input w-full px-2.5 py-1.5 font-mono-num"
              value={bindingDraft.platform}
              onChange={(e) => onBindingChange({ ...bindingDraft, platform: e.target.value })}
            />
          </label>
          <label className="block space-y-1">
            <span className="text-[var(--text-secondary)]">社交账号 ID</span>
            <input
              className="hairline-input w-full px-2.5 py-1.5 font-mono-num"
              value={bindingDraft.accountId}
              onChange={(e) => onBindingChange({ ...bindingDraft, accountId: e.target.value })}
            />
          </label>
        </div>
        <div className="rounded-lg border border-[var(--border-subtle)] p-3">
          <div className="flex items-center gap-1.5 text-[var(--text-primary)]">
            <Trash2 className="h-3.5 w-3.5" />
            删除机器人记忆库（不可恢复）
          </div>
          <p className="mt-1 text-[var(--text-muted)]">
            删除会移除记忆库目录，并断开该机器人的采集与路由。输入机器人 ID
            确认：
          </p>
          <input
            className="hairline-input mt-2 w-full px-2.5 py-1.5 font-mono-num"
            value={confirmBotId}
            onChange={(e) => onConfirmBotIdChange(e.target.value)}
            placeholder={bot.botId}
          />
          <Button
            variant="danger"
            size="sm"
            className="mt-2"
            loading={busy}
            disabled={confirmBotId !== bot.botId}
            onClick={onDeleteRobot}
          >
            永久删除
          </Button>
        </div>
      </div>
    </Modal>
  );
}
