import type { ReactNode } from 'react';
import { Icon, type IconName } from './Icon';
import { Skeleton } from './Spinner';

export type StatTone = 'default' | 'success' | 'danger' | 'warning' | 'info';

const TONE_TEXT: Record<StatTone, string> = {
  default: 'text-slate-900',
  success: 'text-emerald-600',
  danger: 'text-red-600',
  warning: 'text-amber-600',
  info: 'text-blue-600',
};

const ICON_BG: Record<StatTone, string> = {
  default: 'bg-slate-100 text-slate-500',
  success: 'bg-emerald-50 text-emerald-600',
  danger: 'bg-red-50 text-red-600',
  warning: 'bg-amber-50 text-amber-600',
  info: 'bg-blue-50 text-blue-600',
};

export interface StatCardProps {
  label: ReactNode;
  value: ReactNode;
  /** Secondary line under the value (context, comparison, hint). */
  hint?: ReactNode;
  icon?: IconName;
  tone?: StatTone;
  loading?: boolean;
  className?: string;
}

export function StatCard({
  label,
  value,
  hint,
  icon,
  tone = 'default',
  loading = false,
  className = '',
}: StatCardProps) {
  return (
    <div
      className={`rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5 ${className}`}
    >
      <div className="flex items-start justify-between gap-3">
        <p className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</p>
        {icon ? (
          <span
            aria-hidden="true"
            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${ICON_BG[tone]}`}
          >
            <Icon name={icon} className="h-4 w-4" />
          </span>
        ) : null}
      </div>
      {loading ? (
        <div className="mt-3">
          <Skeleton className="h-7 w-24" />
        </div>
      ) : (
        <p className={`mt-2 text-2xl font-semibold tabular-nums ${TONE_TEXT[tone]}`}>{value}</p>
      )}
      {hint ? <p className="mt-1.5 text-xs leading-relaxed text-slate-500">{hint}</p> : null}
    </div>
  );
}
