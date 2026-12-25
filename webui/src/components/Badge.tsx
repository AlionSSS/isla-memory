import type { ReactNode } from 'react';

export type BadgeTone = 'neutral' | 'primary' | 'signal' | 'episodic' | 'tentative' | 'success' | 'danger';

const toneStyles: Record<BadgeTone, string> = {
  neutral: 'bg-[var(--bg-muted)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
  primary: 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] border-transparent',
  signal: 'bg-[var(--accent-signal-soft)] text-[var(--accent-signal)] border-transparent',
  episodic: 'bg-[var(--accent-episodic-soft)] text-[var(--accent-episodic)] border-transparent',
  tentative: 'bg-[var(--accent-tentative-soft)] text-[var(--accent-tentative)] border-transparent',
  success: 'bg-[var(--accent-success-soft)] text-[var(--accent-success)] border-transparent',
  danger: 'bg-[var(--accent-danger-soft)] text-[var(--accent-danger)] border-transparent',
};

export function Badge({
  tone = 'neutral',
  children,
  className = '',
}: {
  tone?: BadgeTone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2 py-0.5 text-[11px] font-medium leading-tight ${toneStyles[tone]} ${className}`}
    >
      {children}
    </span>
  );
}
