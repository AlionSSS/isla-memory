import type { ReactNode } from 'react';

export function EmptyState({
  icon,
  title,
  text,
  description,
  action,
  tone = 'neutral',
  variant = 'card',
  className = '',
}: {
  icon?: ReactNode;
  title?: ReactNode;
  text?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  tone?: 'neutral' | 'danger';
  variant?: 'card' | 'elevated' | 'plain';
  className?: string;
}) {
  const containerClass =
    variant === 'card'
      ? 'panel-card py-12 px-6'
      : variant === 'elevated'
        ? 'panel-elevated py-8 px-5'
        : 'py-8 px-4';

  const body = description ?? text;

  return (
    <div
      className={`flex flex-col items-center justify-center gap-2.5 text-center text-xs ${containerClass} ${className}`}
    >
      {icon && <div className="text-[var(--text-muted)]">{icon}</div>}
      {title && (
        <div
          className={`font-medium ${
            tone === 'danger' ? 'text-[var(--accent-danger)]' : 'text-[var(--text-primary)]'
          }`}
        >
          {title}
        </div>
      )}
      {body && (
        <div
          className={
            tone === 'danger' && !title
              ? 'text-[var(--accent-danger)]'
              : 'max-w-md text-balance leading-relaxed text-[var(--text-muted)]'
          }
        >
          {body}
        </div>
      )}
      {action && <div className="mt-1">{action}</div>}
    </div>
  );
}
