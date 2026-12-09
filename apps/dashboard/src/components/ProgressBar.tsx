export type ProgressTone = 'blue' | 'green' | 'amber' | 'red' | 'slate';

const BAR_CLASSES: Record<ProgressTone, string> = {
  blue: 'bg-blue-600',
  green: 'bg-emerald-500',
  amber: 'bg-amber-500',
  red: 'bg-red-500',
  slate: 'bg-slate-500',
};

export interface ProgressBarProps {
  value: number;
  max?: number;
  /** Accessible name; also used as the visible caption when `label` shows. */
  label?: string;
  tone?: ProgressTone;
  /** Show `42%` next to the bar. */
  showValue?: boolean;
  size?: 'sm' | 'md';
  className?: string;
}

export function ProgressBar({
  value,
  max = 100,
  label,
  tone = 'blue',
  showValue = false,
  size = 'md',
  className = '',
}: ProgressBarProps) {
  const safeMax = max > 0 ? max : 100;
  const clamped = Math.min(Math.max(value, 0), safeMax);
  const percent = Math.round((clamped / safeMax) * 100);

  return (
    <div className={className}>
      {(label || showValue) && (
        <div className="mb-1.5 flex items-baseline justify-between gap-2 text-xs">
          {label ? <span className="font-medium text-slate-600">{label}</span> : <span />}
          {showValue ? (
            <span className="font-semibold tabular-nums text-slate-700">{percent}%</span>
          ) : null}
        </div>
      )}
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={safeMax}
        aria-valuenow={clamped}
        aria-valuetext={`${percent}%${label ? ` — ${label}` : ''}`}
        aria-label={label ?? 'Progress'}
        className={`w-full overflow-hidden rounded-full bg-slate-200 ${size === 'sm' ? 'h-1.5' : 'h-2.5'}`}
      >
        <div
          className={`h-full rounded-full transition-[width] duration-500 ${BAR_CLASSES[tone]}`}
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}
