export interface SpinnerProps {
  /** Pixel size of the spinner. */
  size?: number;
  /** Accessible label announced while spinning. */
  label?: string;
  className?: string;
}

export function Spinner({ size = 16, label = 'Loading', className = '' }: SpinnerProps) {
  return (
    <span
      role="status"
      className={`inline-flex items-center gap-2 text-slate-500 ${className}`}
      style={{ width: size, height: size }}
    >
      <svg
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="none"
        aria-hidden="true"
        className="animate-spin"
      >
        <circle
          cx="12"
          cy="12"
          r="9.5"
          stroke="currentColor"
          strokeOpacity="0.25"
          strokeWidth="3"
        />
        <path
          d="M21.5 12A9.5 9.5 0 0 0 12 2.5"
          stroke="currentColor"
          strokeWidth="3"
          strokeLinecap="round"
        />
      </svg>
      <span className="sr-only">{label}</span>
    </span>
  );
}

/** Centered spinner block for card/panel loading states. */
export function LoadingBlock({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-3 py-10 text-sm text-slate-500">
      <Spinner size={20} label={label} />
      <span>{label}</span>
    </div>
  );
}

export interface SkeletonProps {
  className?: string;
  /** Number of shimmering lines (when rendering text placeholders). */
  lines?: number;
}

export function Skeleton({ className = '', lines = 1 }: SkeletonProps) {
  if (lines > 1) {
    return (
      <div className="flex flex-col gap-2" aria-hidden="true">
        {Array.from({ length: lines }, (_, index) => (
          <div
            key={index}
            className={`h-4 animate-pulse rounded bg-slate-200 ${className}`}
            style={{ width: index === lines - 1 ? '60%' : '100%' }}
          />
        ))}
      </div>
    );
  }
  return (
    <div aria-hidden="true" className={`h-4 animate-pulse rounded bg-slate-200 ${className}`} />
  );
}
