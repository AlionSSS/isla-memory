import {
  AlertTriangle,
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Lock,
  Moon,
  ShieldCheck,
  Sparkles,
  Sun,
} from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { ApiError, apiFetch } from '../api.ts';
import { generateAccessToken } from '../utils/token.ts';
import { LoginBackground } from './LoginBackground.tsx';
import { BrandMark, Button } from './ui/index.ts';

export function LoginScreen({
  tokenSource,
  setupRequired = false,
  setupAllowed = false,
  theme,
  notice,
  onToggleTheme,
  onAuthenticated,
}: {
  tokenSource: 'option' | 'env' | 'file';
  setupRequired?: boolean;
  setupAllowed?: boolean;
  theme: 'dark' | 'light';
  notice?: string | null;
  onToggleTheme: () => void;
  onAuthenticated: () => void;
}) {
  const tokenId = useId();
  const confirmId = useId();
  const [token, setToken] = useState('');
  const [confirmToken, setConfirmToken] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [copied, setCopied] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shakeKey, setShakeKey] = useState(0);

  function showError(message: string) {
    setError(message);
    setShakeKey((k) => k + 1);
  }

  function handleGenerate() {
    const next = generateAccessToken();
    setToken(next);
    setConfirmToken(next);
    setShowToken(true);
    setCopied(false);
    setError(null);
  }

  async function handleCopy() {
    if (!token.trim()) return;
    try {
      await navigator.clipboard.writeText(token.trim());
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      showError('复制失败，请手动选中令牌复制');
    }
  }

  async function handleSetupSubmit(e: FormEvent) {
    e.preventDefault();
    const cleaned = token.trim();
    if (cleaned.length < 16) {
      showError('管理员访问令牌长度至少需要 16 个字符');
      return;
    }
    if (cleaned !== confirmToken.trim()) {
      showError('两次输入的访问令牌不一致');
      return;
    }
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await apiFetch('/auth/setup', {
        method: 'POST',
        body: JSON.stringify({ token: cleaned }),
      });
      onAuthenticated();
    } catch (err) {
      showError((err as Error).message || '初始化失败');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!token.trim() || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await apiFetch('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ token: token.trim() }),
      });
      onAuthenticated();
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        const secs = Math.max(1, Math.ceil((err.retryAfterMs ?? 2000) / 1000));
        showError(`失败次数过多，请在 ${secs} 秒后重试`);
      } else if (err instanceof ApiError && err.status === 409 && err.code === 'setup_required') {
        showError('请先在本机完成首次管理员访问令牌初始化');
      } else if (err instanceof ApiError && err.status === 401) {
        showError('访问令牌无效，请检查控制台启动输出或环境变量配置');
      } else {
        showError((err as Error).message || '登录失败');
      }
    } finally {
      setSubmitting(false);
    }
  }

  const sourceLabel = tokenSource === 'env' ? '环境变量' : tokenSource === 'option' ? '启动参数' : '本地凭据文件';
  const sourceTitle =
    tokenSource === 'file'
      ? '位于数据目录 .webui-auth.json（仅保存哈希；如遗忘可通过启动参数或环境变量覆盖）'
      : tokenSource === 'env'
        ? '由环境变量 ISLA_MEMORY_ADMIN_TOKEN 提供'
        : '由命令行启动参数 --token 提供';

  return (
    <div className="login-shell">
      <LoginBackground />

      <button
        type="button"
        onClick={onToggleTheme}
        aria-label={theme === 'dark' ? '切换浅色模式' : '切换深色模式'}
        className="login-theme-toggle fixed right-5 top-5 z-20 inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium transition duration-150 active:scale-[0.97]"
      >
        {theme === 'dark' ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
        <span>{theme === 'dark' ? '浅色模式' : '深色模式'}</span>
      </button>

      <div className="login-card-wrap">
        <div className="login-card">
          <div className="login-card-topline" aria-hidden="true" />

          {/* 居中品牌门面 */}
          <div className="mb-7 flex flex-col items-center text-center">
            <div className="relative mb-4">
              <div className="login-brand-halo" aria-hidden="true" />
              <BrandMark className="login-brand-mark relative h-[52px] w-[52px]" />
            </div>
            <h1 className="text-[1.35rem] font-semibold tracking-tight text-[var(--text-primary)]">Isla Memory</h1>
            <p className="mt-1 text-xs tracking-wide text-[var(--text-secondary)]">多机器人记忆与社交认知引擎</p>
          </div>

          {setupRequired && !setupAllowed ? (
            <div className="space-y-4">
              <div className="flex items-start gap-2.5 rounded-xl border border-[color-mix(in_srgb,var(--accent-tentative)_28%,transparent)] bg-[var(--accent-tentative-soft)] p-3.5 text-xs leading-relaxed text-[var(--accent-tentative)]">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  尚未完成首次管理员令牌初始化。出于安全考虑，首次设置仅允许从运行本服务的本机回环地址（如{' '}
                  <code className="font-mono-num">http://127.0.0.1:17422</code>）打开，或通过启动参数{' '}
                  <code className="font-mono-num">--token</code> / 环境变量{' '}
                  <code className="font-mono-num">ISLA_MEMORY_ADMIN_TOKEN</code> 指定。
                </span>
              </div>
            </div>
          ) : setupRequired ? (
            <form onSubmit={handleSetupSubmit} className="space-y-4">
              <div className="flex items-start gap-2 rounded-xl border border-[color-mix(in_srgb,var(--accent-primary)_22%,transparent)] bg-[var(--accent-primary-soft)] px-3.5 py-2.5 text-xs leading-relaxed text-[var(--accent-primary)]">
                <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  欢迎首次启动 Isla Memory。请设置管理员访问令牌以解锁控制台（仅保存不可逆哈希至{' '}
                  <code className="font-mono-num">.webui-auth.json</code>，设置完成后初始化入口立即关闭）。
                </span>
              </div>

              <div>
                <label
                  htmlFor={tokenId}
                  className="mb-2 flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]"
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  <span>新管理员访问令牌（至少 16 位）</span>
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    id={tokenId}
                    type={showToken ? 'text' : 'password'}
                    autoFocus
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                    placeholder="输入至少 16 位字符，或点击自动生成"
                    className="login-input min-w-0 flex-1 px-3.5 py-2.5 font-mono-num text-sm placeholder:font-sans"
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={handleGenerate}
                    title="生成高熵随机管理员令牌"
                    className="h-[42px] rounded-xl px-2.5"
                  >
                    自动生成
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="icon"
                    onClick={() => setShowToken((v) => !v)}
                    aria-label={showToken ? '隐藏令牌' : '显示令牌'}
                    title={showToken ? '隐藏令牌' : '显示令牌'}
                    className="h-[42px] w-[38px] rounded-xl"
                  >
                    {showToken ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </Button>
                  {token.trim() && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="icon"
                      onClick={() => void handleCopy()}
                      aria-label={copied ? '已复制令牌' : '复制令牌'}
                      title={copied ? '已复制' : '复制令牌'}
                      className="h-[42px] w-[38px] rounded-xl"
                    >
                      {copied ? (
                        <Check className="h-3.5 w-3.5 text-[var(--accent-success)]" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                    </Button>
                  )}
                </div>
                {copied && (
                  <div className="mt-1.5 text-[11px] text-[var(--accent-success)]">已复制到剪贴板，请妥善保存。</div>
                )}
              </div>

              <div>
                <label htmlFor={confirmId} className="mb-2 block text-xs font-medium text-[var(--text-secondary)]">
                  确认管理员访问令牌
                </label>
                <input
                  id={confirmId}
                  type={showToken ? 'text' : 'password'}
                  value={confirmToken}
                  onChange={(e) => setConfirmToken(e.target.value)}
                  placeholder="再次输入相同的访问令牌"
                  className="login-input w-full px-3.5 py-2.5 font-mono-num text-sm placeholder:font-sans"
                />
              </div>

              {error && (
                <div
                  key={shakeKey}
                  role="alert"
                  className="login-error-shake login-error-banner flex items-start gap-2 rounded-xl border border-[color-mix(in_srgb,var(--accent-danger)_28%,transparent)] bg-[var(--accent-danger-soft)] px-3 py-2.5 text-xs leading-relaxed"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              <Button
                type="submit"
                variant="primary"
                size="md"
                loading={submitting}
                disabled={!token.trim() || !confirmToken.trim()}
                className="login-submit-btn w-full py-2.5"
              >
                {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Lock className="h-4 w-4" />}
                <span>{submitting ? '初始化中...' : '保存并进入控制台'}</span>
              </Button>
            </form>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-5">
              {notice && (
                <div className="rounded-xl border border-[color-mix(in_srgb,var(--accent-tentative)_28%,transparent)] bg-[var(--accent-tentative-soft)] px-3.5 py-2.5 text-xs leading-relaxed text-[var(--accent-tentative)]">
                  {notice}
                </div>
              )}

              <div>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <label
                    htmlFor={tokenId}
                    className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]"
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                    <span>管理员访问令牌</span>
                  </label>
                  <span className="login-source-pill" title={sourceTitle}>
                    <span className="login-source-dot" aria-hidden="true" />
                    <span className="font-mono-num">{sourceLabel}</span>
                  </span>
                </div>

                <div className="relative">
                  <input
                    id={tokenId}
                    type={showToken ? 'text' : 'password'}
                    autoComplete="current-password"
                    autoFocus
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                    placeholder="输入访问令牌以签发安全会话…"
                    aria-invalid={error ? 'true' : undefined}
                    className="login-input w-full py-2.5 pl-3.5 pr-11 font-mono-num text-sm placeholder:font-sans"
                  />
                  <button
                    type="button"
                    onClick={() => setShowToken((v) => !v)}
                    aria-label={showToken ? '隐藏令牌' : '显示令牌'}
                    title={showToken ? '隐藏令牌' : '显示令牌'}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded-lg p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--accent-primary-soft)] hover:text-[var(--accent-primary)]"
                  >
                    {showToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              {error && (
                <div
                  key={shakeKey}
                  role="alert"
                  className="login-error-shake login-error-banner flex items-start gap-2 rounded-xl border border-[color-mix(in_srgb,var(--accent-danger)_28%,transparent)] bg-[var(--accent-danger-soft)] px-3 py-2.5 text-xs leading-relaxed"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              <Button
                type="submit"
                variant="primary"
                size="md"
                loading={submitting}
                disabled={!token.trim()}
                className="login-submit-btn w-full py-2.5"
              >
                {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Lock className="h-4 w-4" />}
                <span>{submitting ? '验证令牌中...' : '解锁记忆工作台'}</span>
              </Button>
            </form>
          )}
        </div>

        {/* 卡片外轻盈安全页脚 */}
        <footer className="login-footer">
          <ShieldCheck
            className="mr-1 inline-block h-3.5 w-3.5 align-[-2.5px] text-[var(--accent-success)]"
            aria-hidden="true"
          />
          <span>
            管理会话采用 <code className="font-mono-num">HttpOnly</code> Cookie 与防暴力枚举限流，且与机器人协议端口{' '}
            <code className="font-mono-num">/api/v1/*</code> 彻底隔离。
          </span>
        </footer>
      </div>
    </div>
  );
}
