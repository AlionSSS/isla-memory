import { useId, type ReactNode } from 'react';

export function Field({
  label,
  htmlFor,
  hint,
  error,
  className = '',
  labelClassName = '',
  children,
}: {
  label: ReactNode;
  htmlFor?: string;
  hint?: ReactNode;
  error?: ReactNode;
  className?: string;
  labelClassName?: string;
  children: ReactNode | ((controlId: string) => ReactNode);
}) {
  const autoId = useId();
  const controlId = htmlFor ?? autoId;

  return (
    <div className={className}>
      <label
        htmlFor={controlId}
        className={`mb-1 block text-xs font-medium text-[var(--text-secondary)] ${labelClassName}`}
      >
        {label}
      </label>
      {typeof children === 'function' ? children(controlId) : children}
      {hint && <div className="mt-1 text-[11px] text-[var(--text-muted)]">{hint}</div>}
      {error && <div className="mt-1 text-[11px] text-[var(--accent-danger)]">{error}</div>}
    </div>
  );
}
