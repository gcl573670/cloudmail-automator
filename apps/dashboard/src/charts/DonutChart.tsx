import type { ReactNode } from 'react';

export interface DonutItem {
  label: string;
  value: number;
  color?: string;
}

export interface DonutChartProps {
  items: DonutItem[];
  size?: number;
  thickness?: number;
  /** Rendered in the middle of the ring (usually the total). */
  centerLabel?: ReactNode;
  centerSubLabel?: ReactNode;
  showLegend?: boolean;
  ariaLabel?: string;
  emptyTitle?: string;
}

const PALETTE = [
  '#2563eb',
  '#10b981',
  '#f59e0b',
  '#ef4444',
  '#8b5cf6',
  '#06b6d4',
  '#64748b',
  '#ec4899',
  '#84cc16',
];

/** Dependency-free SVG donut chart (campaign status split). Handles empty data. */
export function DonutChart({
  items,
  size = 168,
  thickness = 22,
  centerLabel,
  centerSubLabel,
  showLegend = true,
  ariaLabel = 'Donut chart',
  emptyTitle = 'No data yet',
}: DonutChartProps) {
  const visible = items.filter((item) => item.value > 0);
  const total = visible.reduce((sum, item) => sum + item.value, 0);
  const radius = (size - thickness) / 2;
  const circumference = 2 * Math.PI * radius;

  if (total <= 0) {
    return (
      <div className="flex flex-col items-center gap-3">
        <svg
          width={size}
          height={size}
          viewBox={`0 0 ${size} ${size}`}
          role="img"
          aria-label={`${ariaLabel}: ${emptyTitle}`}
        >
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke="#e2e8f0"
            strokeWidth={thickness}
          />
          <text
            x="50%"
            y="50%"
            textAnchor="middle"
            dominantBaseline="middle"
            fontSize="13"
            fill="#94a3b8"
          >
            0
          </text>
        </svg>
        <p className="text-xs text-slate-500">{emptyTitle}</p>
      </div>
    );
  }

  let offset = 0;

  return (
    <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-center">
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        role="img"
        aria-label={ariaLabel}
        className="shrink-0"
      >
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="#f1f5f9"
          strokeWidth={thickness}
        />
        {visible.map((item, index) => {
          const fraction = item.value / total;
          const segment = fraction * circumference;
          const color = item.color ?? PALETTE[index % PALETTE.length] ?? '#2563eb';
          const element = (
            <circle
              key={item.label}
              cx={size / 2}
              cy={size / 2}
              r={radius}
              fill="none"
              stroke={color}
              strokeWidth={thickness}
              strokeDasharray={`${segment} ${circumference - segment}`}
              strokeDashoffset={-offset}
              transform={`rotate(-90 ${size / 2} ${size / 2})`}
              strokeLinecap="butt"
            >
              <title>{`${item.label}: ${item.value} (${Math.round(fraction * 100)}%)`}</title>
            </circle>
          );
          offset += segment;
          return element;
        })}
        <text
          x="50%"
          y="48%"
          textAnchor="middle"
          dominantBaseline="middle"
          fontSize="22"
          fontWeight="700"
          fill="#0f172a"
        >
          {centerLabel ?? total}
        </text>
        <text
          x="50%"
          y="64%"
          textAnchor="middle"
          dominantBaseline="middle"
          fontSize="11"
          fill="#64748b"
        >
          {centerSubLabel ?? 'total'}
        </text>
      </svg>

      {showLegend ? (
        <ul className="min-w-0 flex-1 space-y-1.5 text-sm">
          {visible.map((item, index) => {
            const color = item.color ?? PALETTE[index % PALETTE.length] ?? '#2563eb';
            const percent = Math.round((item.value / total) * 100);
            return (
              <li key={item.label} className="flex items-center justify-between gap-3">
                <span className="flex min-w-0 items-center gap-2 text-slate-600">
                  <span
                    aria-hidden="true"
                    className="h-2.5 w-2.5 shrink-0 rounded-full"
                    style={{ backgroundColor: color }}
                  />
                  <span className="truncate">{item.label}</span>
                </span>
                <span className="shrink-0 tabular-nums text-slate-900">
                  {item.value}
                  <span className="ml-1.5 text-xs text-slate-400">{percent}%</span>
                </span>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
