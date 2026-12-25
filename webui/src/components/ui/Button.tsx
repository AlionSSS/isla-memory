import type { ButtonHTMLAttributes, ReactNode } from 'react';

export type ButtonVariant = 'primary' | 'secondary' | 'success' | 'danger' | 'danger-solid' | 'ghost';
export type ButtonSize = 'xs' | 'sm' | 'md' | 'icon';

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary: 'btn-primary font-semibold',
  secondary: 'btn-secondary font-medium',
  success: 'btn-success font-medium',
  danger: 'btn-danger font-medium',
  'danger-solid': 'btn-danger-solid font-semibold',
  ghost: 'btn-ghost font-medium',
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: 'rounded-md px-2.5 py-1 text-xs',
  sm: 'rounded-lg px-3 py-1.5 text-xs',
  md: 'rounded-lg px-4 py-2 text-sm',
  icon: 'rounded-lg p-1.5 text-xs',
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  children?: ReactNode;
}

export function Button({
  variant = 'secondary',
  size = 'sm',
  loading = false,
  disabled,
  type = 'button',
  className = '',
  children,
  ...rest
}: ButtonProps) {
  const isDisabled = Boolean(disabled || loading);
  return (
    <button
      type={type}
      disabled={isDisabled}
      aria-busy={loading || undefined}
      className={`inline-flex shrink-0 items-center justify-center gap-1.5 transition duration-150 active:scale-[0.98] disabled:pointer-events-none ${variant === 'primary' ? '' : 'disabled:opacity-50'} ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[size]} ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
}
