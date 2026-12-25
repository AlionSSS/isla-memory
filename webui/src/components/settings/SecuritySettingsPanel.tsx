import { HostTokenManager } from '../HostTokenManager.tsx';
import { Button, Field } from '../ui/index.ts';

export function SecuritySettingsPanel({
  tokenSource,
  newToken,
  rotatedToken,
  rotating,
  onNewTokenChange,
  onRotateToken,
}: {
  tokenSource: 'option' | 'env' | 'file';
  newToken: string;
  rotatedToken: string | null;
  rotating: boolean;
  onNewTokenChange: (value: string) => void;
  onRotateToken: () => void;
}) {
  return (
    <div className="space-y-4">
      <div className="panel-card space-y-4 p-5 text-xs">
        <div className="text-sm font-semibold">WebUI 访问令牌管理</div>
        <div className="rounded-lg bg-[var(--bg-elevated)] p-3 text-[var(--text-secondary)]">
          当前令牌来源：
          <strong className="ml-1 text-[var(--text-primary)]">
            {tokenSource === 'env'
              ? '环境变量 ISLA_MEMORY_ADMIN_TOKEN（只读，不可在界面轮换）'
              : tokenSource === 'option'
                ? '启动参数（只读，不可在界面轮换）'
                : '本地哈希凭据文件 (.webui-auth.json)'}
          </strong>
        </div>

        {tokenSource === 'file' && (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              onRotateToken();
            }}
          >
            <Field label="指定新令牌（留空则自动生成高熵随机令牌，至少 16 位）">
              {(id) => (
                <input
                  id={id}
                  type="password"
                  autoComplete="new-password"
                  value={newToken}
                  onChange={(e) => onNewTokenChange(e.target.value)}
                  placeholder="留空随机生成..."
                  className="hairline-input w-full px-3 py-2 font-mono-num"
                />
              )}
            </Field>
            <Button type="submit" variant="primary" size="md" loading={rotating} className="text-xs">
              {rotating ? '轮换中...' : '轮换访问令牌并吊销旧会话'}
            </Button>
            {rotatedToken && (
              <div className="rounded-lg border border-[var(--accent-success)]/40 bg-[var(--accent-success-soft)] p-3 text-[var(--accent-success)]">
                <div className="font-semibold">新令牌已生效（仅展示一次，请妥善保存）：</div>
                <div className="mt-1 select-all font-mono-num text-sm">{rotatedToken}</div>
              </div>
            )}
          </form>
        )}
      </div>

      <HostTokenManager />
    </div>
  );
}
