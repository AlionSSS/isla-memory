import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';

export type ToastTone = 'success' | 'error' | 'warning' | 'info';

export interface ToastInput {
  tone: ToastTone;
  message: string;
  durationMs?: number;
}

interface ToastItem extends ToastInput {
  id: number;
  durationMs: number;
}

export interface ToastApi {
  push: (input: ToastInput) => void;
  success: (message: string, durationMs?: number) => void;
  error: (message: string, durationMs?: number) => void;
  warning: (message: string, durationMs?: number) => void;
  info: (message: string, durationMs?: number) => void;
  dismiss: (id: number) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

const MAX_TOASTS = 4;

const DEFAULT_DURATION: Record<ToastTone, number> = {
  success: 3500,
  info: 3500,
  warning: 5000,
  error: 6000,
};

const TONE_STYLE: Record<ToastTone, { border: string; iconColor: string; bgIcon: string }> = {
  success: {
    border: 'border-[var(--accent-success)]/40',
    iconColor: 'text-[var(--accent-success)]',
    bgIcon: 'bg-[var(--accent-success-soft)]',
  },
  error: {
    border: 'border-[var(--accent-danger)]/45',
    iconColor: 'text-[var(--accent-danger)]',
    bgIcon: 'bg-[var(--accent-danger-soft)]',
  },
  warning: {
    border: 'border-[var(--accent-episodic)]/45',
    iconColor: 'text-[var(--accent-episodic)]',
    bgIcon: 'bg-[var(--accent-episodic-soft)]',
  },
  info: {
    border: 'border-[var(--accent-primary)]/40',
    iconColor: 'text-[var(--accent-primary)]',
    bgIcon: 'bg-[var(--accent-primary-soft)]',
  },
};

function ToastRow({ item, onDismiss }: { item: ToastItem; onDismiss: (id: number) => void }) {
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused || item.durationMs <= 0) return;
    const timer = window.setTimeout(() => onDismiss(item.id), item.durationMs);
    return () => window.clearTimeout(timer);
  }, [paused, item.id, item.durationMs, onDismiss]);

  const style = TONE_STYLE[item.tone];
  const Icon =
    item.tone === 'success'
      ? CheckCircle2
      : item.tone === 'error'
        ? AlertCircle
        : item.tone === 'warning'
          ? AlertTriangle
          : Info;

  return (
    <div
      role={item.tone === 'error' ? 'alert' : 'status'}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      className={`pointer-events-auto flex w-80 max-w-[calc(100vw-2rem)] items-start gap-2.5 rounded-xl border bg-[var(--bg-surface)] p-3 text-xs shadow-[var(--shadow-elevated)] ${style.border}`}
    >
      <div className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg ${style.bgIcon} ${style.iconColor}`}>
        <Icon className="h-3.5 w-3.5" />
      </div>
      <div className="min-w-0 flex-1 break-words leading-relaxed text-[var(--text-primary)]">{item.message}</div>
      <button
        type="button"
        onClick={() => onDismiss(item.id)}
        aria-label="关闭通知"
        className="shrink-0 rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const nextIdRef = useRef(1);

  const dismiss = useCallback((id: number) => {
    setItems((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const push = useCallback((input: ToastInput) => {
    const text = input.message.trim();
    if (!text) return;
    const durationMs = input.durationMs ?? DEFAULT_DURATION[input.tone];
    setItems((prev) => {
      const duplicate = prev.find((item) => item.tone === input.tone && item.message === text);
      const id = nextIdRef.current++;
      const filtered = duplicate ? prev.filter((item) => item.id !== duplicate.id) : prev;
      const next = [...filtered, { id, tone: input.tone, message: text, durationMs }];
      return next.length > MAX_TOASTS ? next.slice(next.length - MAX_TOASTS) : next;
    });
  }, []);

  const api = useMemo<ToastApi>(
    () => ({
      push,
      dismiss,
      success: (message, durationMs) => push({ tone: 'success', message, durationMs }),
      error: (message, durationMs) => push({ tone: 'error', message, durationMs }),
      warning: (message, durationMs) => push({ tone: 'warning', message, durationMs }),
      info: (message, durationMs) => push({ tone: 'info', message, durationMs }),
    }),
    [push, dismiss],
  );

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div
        role="region"
        aria-label="系统通知"
        aria-live="polite"
        className="pointer-events-none fixed bottom-4 right-4 z-[60] flex flex-col gap-2"
      >
        {items.map((item) => (
          <ToastRow key={item.id} item={item} onDismiss={dismiss} />
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error('useToast must be used within ToastProvider');
  }
  return ctx;
}
