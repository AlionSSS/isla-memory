import { useId, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { Button } from './Button.tsx';
import { trapFocusInContainer, useOverlayLayer } from './overlayStack.ts';

export function Modal({
  open = true,
  title,
  subtitle,
  onClose,
  children,
  footer,
  maxWidthClass = 'max-w-lg',
  closeDisabled = false,
}: {
  open?: boolean;
  title: ReactNode;
  subtitle?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  maxWidthClass?: string;
  closeDisabled?: boolean;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useOverlayLayer(
    open,
    () => {
      if (!closeDisabled) onClose();
    },
    dialogRef,
  );

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 px-4 py-6 backdrop-blur-[2px]"
      onClick={() => {
        if (!closeDisabled) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={subtitle ? descriptionId : undefined}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => trapFocusInContainer(e, dialogRef.current)}
        className={`panel-card flex w-full ${maxWidthClass} max-h-[90vh] flex-col overflow-hidden shadow-[var(--shadow-elevated)] outline-none`}
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
          <div className="min-w-0 space-y-1">
            <h3 id={titleId} className="text-sm font-semibold leading-5 text-[var(--text-primary)]">
              {title}
            </h3>
            {subtitle && (
              <p id={descriptionId} className="text-xs leading-relaxed text-[var(--text-muted)]">
                {subtitle}
              </p>
            )}
          </div>
          <Button
            variant="ghost"
            size="icon"
            className="-mr-1 -mt-0.5"
            disabled={closeDisabled}
            aria-label="关闭对话框"
            onClick={onClose}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && (
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-subtle)] px-5 py-3.5">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}
