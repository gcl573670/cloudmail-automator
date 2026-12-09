import type { ReactNode } from 'react';

export interface CardProps {
  title?: ReactNode;
  description?: ReactNode;
  /** Buttons / controls rendered on the right of the header. */
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  padding?: 'default' | 'none' | 'compact';
  /** Renders as `<section aria-label>` when a title is present. */
  as?: 'section' | 'div';
}

export function Card({
  title,
  description,
  actions,
  children,
  className = '',
  padding = 'default',
  as = 'section',
}: CardProps) {
  const Tag = as;
  const bodyClass = padding === 'none' ? '' : padding === 'compact' ? 'p-4' : 'p-5';
  return (
    <Tag
      aria-label={typeof title === 'string' ? title : undefined}
      className={`overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm ${className}`}
    >
      {title ? (
        <header className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 px-5 py-4">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-slate-900">{title}</h2>
            {description ? (
              <p className="mt-1 text-xs leading-relaxed text-slate-500">{description}</p>
            ) : null}
          </div>
          {actions ? (
            <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>
          ) : null}
        </header>
      ) : null}
      <div className={bodyClass}>{children}</div>
    </Tag>
  );
}
