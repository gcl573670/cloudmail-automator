export interface BarChartProps {
  labels: string[];
  values: number[];
  color?: string;
  height?: number;
  ariaLabel?: string;
  emptyTitle?: string;
  emptyDescription?: string;
  valueFormatter?: (value: number) => string;
}

const VIEW_WIDTH = 720;
const PAD_LEFT = 40;
const PAD_RIGHT = 12;
const PAD_TOP = 22;
const PAD_BOTTOM = 34;

function niceCeiling(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 10;
  const exponent = Math.floor(Math.log10(value));
  const base = 10 ** exponent;
  const scaled = value / base;
  const nice = scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 5 ? 5 : 10;
  return nice * base;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Dependency-free SVG bar chart. Handles empty data gracefully. */
export function BarChart({
  labels,
  values,
  color = '#2563eb',
  height = 240,
  ariaLabel = 'Bar chart',
  emptyTitle = 'No data yet',
  emptyDescription = 'Numbers will appear here once there is activity.',
  valueFormatter = (value) => String(Math.round(value)),
}: BarChartProps) {
  const hasData = labels.length > 0 && values.length > 0 && values.some((value) => value > 0);

  if (!hasData) {
    return (
      <div
        className="flex flex-col items-center justify-center rounded-lg border border-dashed border-slate-200 bg-slate-50/60 px-6 text-center"
        style={{ minHeight: height * 0.7 }}
      >
        <p className="text-sm font-medium text-slate-600">{emptyTitle}</p>
        <p className="mt-1 max-w-xs text-xs text-slate-500">{emptyDescription}</p>
      </div>
    );
  }

  const innerWidth = VIEW_WIDTH - PAD_LEFT - PAD_RIGHT;
  const innerHeight = height - PAD_TOP - PAD_BOTTOM;
  const maxValue = Math.max(1, ...values.map((value) => (Number.isFinite(value) ? value : 0)));
  const yMax = niceCeiling(maxValue);
  const slot = innerWidth / labels.length;
  const barWidth = Math.min(slot * 0.6, 64);
  const gridLines = [0, 0.5, 1];

  return (
    <svg
      viewBox={`0 0 ${VIEW_WIDTH} ${height}`}
      className="h-auto w-full"
      role="img"
      aria-label={ariaLabel}
      preserveAspectRatio="xMidYMid meet"
    >
      {gridLines.map((ratio) => {
        const y = PAD_TOP + innerHeight - ratio * innerHeight;
        return (
          <g key={ratio}>
            <line
              x1={PAD_LEFT}
              x2={VIEW_WIDTH - PAD_RIGHT}
              y1={y}
              y2={y}
              stroke="#e2e8f0"
              strokeWidth="1"
              strokeDasharray={ratio === 0 ? undefined : '4 4'}
            />
            <text x={PAD_LEFT - 8} y={y + 4} textAnchor="end" fontSize="11" fill="#94a3b8">
              {valueFormatter(yMax * ratio)}
            </text>
          </g>
        );
      })}

      {labels.map((label, index) => {
        const value = values[index] ?? 0;
        const barHeight = Math.max((value / yMax) * innerHeight, value > 0 ? 3 : 0);
        const x = PAD_LEFT + index * slot + (slot - barWidth) / 2;
        const y = PAD_TOP + innerHeight - barHeight;
        return (
          <g key={`${label}-${index}`}>
            <rect x={x} y={y} width={barWidth} height={barHeight} rx="4" fill={color} opacity="0.9">
              <title>{`${label}: ${valueFormatter(value)}`}</title>
            </rect>
            {value > 0 ? (
              <text
                x={x + barWidth / 2}
                y={y - 6}
                textAnchor="middle"
                fontSize="11"
                fontWeight="600"
                fill="#334155"
              >
                {valueFormatter(value)}
              </text>
            ) : null}
            <text
              x={PAD_LEFT + index * slot + slot / 2}
              y={height - 12}
              textAnchor="middle"
              fontSize="11"
              fill="#64748b"
            >
              {truncate(label, Math.max(6, Math.floor(slot / 7)))}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
