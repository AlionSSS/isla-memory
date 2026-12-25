import { useId } from 'react';

/** 应用图标：与浏览器 favicon（webui/public/favicon.svg）保持同一形态。 */
export function BrandMark({ className = '' }: { className?: string }) {
  const gradientId = `isla-brand-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return (
    <svg viewBox="0 0 32 32" className={className} role="img" aria-label="Isla Memory Core">
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="32" y2="32" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#8b93ff" />
          <stop offset="0.55" stopColor="#6366f1" />
          <stop offset="1" stopColor="#4338ca" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="7.5" fill={`url(#${gradientId})`} />
      <g fill="#ffffff">
        <path d="M14 4.6Q14 14.4 4.2 14.4 14 14.4 14 24.2 14 14.4 23.8 14.4 14 14.4 14 4.6Z" />
        <path
          d="M23.4 18.6Q23.4 23.4 18.6 23.4 23.4 23.4 23.4 28.2 23.4 23.4 28.2 23.4 23.4 23.4 23.4 18.6Z"
          opacity="0.78"
        />
      </g>
    </svg>
  );
}
