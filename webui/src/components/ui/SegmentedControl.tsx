import { useRef, type KeyboardEvent, type ReactNode } from 'react';

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  icon?: ReactNode;
  title?: string;
  disabled?: boolean;
  tone?: 'primary' | 'episodic';
}

export function SegmentedControl<T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
  className = '',
}: {
  value: T;
  onChange: (value: T) => void;
  options: ReadonlyArray<SegmentedOption<T>>;
  ariaLabel?: string;
  className?: string;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);

  function handleKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const enabled = options.filter((o) => !o.disabled);
    if (enabled.length <= 1) return;
    const currentIdx = enabled.findIndex((o) => o.value === value);
    if (currentIdx === -1) return;
    e.preventDefault();
    const delta = e.key === 'ArrowRight' ? 1 : -1;
    const nextOpt = enabled[(currentIdx + delta + enabled.length) % enabled.length]!;
    onChange(nextOpt.value);
    const tabs = listRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)');
    const nextButton = Array.from(tabs ?? []).find((btn) => btn.dataset.value === nextOpt.value);
    nextButton?.focus();
  }

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={handleKeyDown}
      className={`inline-flex flex-wrap items-center gap-0.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 ${className}`}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        const activeClass =
          opt.tone === 'episodic'
            ? 'bg-[var(--accent-episodic-soft)] font-semibold text-[var(--accent-episodic)]'
            : 'bg-[var(--accent-primary-soft)] font-semibold text-[var(--accent-primary)]';
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            data-value={opt.value}
            aria-selected={active}
            disabled={opt.disabled}
            title={opt.title}
            onClick={() => onChange(opt.value)}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition duration-150 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
              active
                ? activeClass
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
            }`}
          >
            {opt.icon}
            <span>{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}
