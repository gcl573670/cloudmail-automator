import { useId } from 'react';

export interface LineSeries {
  name: string;
  color: string;
  values: number[];
}

export interface LineChartProps {
  labels: string[];
  series: LineSeries[];
  /** Height of the drawing area (SVG scales to container width). */
  height?: number;
  ariaLabel?: string;
  emptyTitle?: string;
  emptyDescription?: string;
  valueFormatter?: (value: number) => string;
}

const PAD_LEFT = 46;
const PAD_RIGHT = 14;
const PAD_TOP = 16;
const PAD_BOTTOM = 30;
const VIEW_WIDTH = 720;

function niceCeiling(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 10;
  const exponent = Math.floor(Math.log10(value));
  const base = 10 ** exponent;
  const scaled = value / base;
  const nice = scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 5 ? 5 : 10;
  return nice * base;
}

/** Dependency-free SVG line chart (sending history). Handles empty data. */
export function LineChart({
  labels,
  series,
  height = 240,
  ariaLabel = 'Line chart',
  emptyTitle = 'No data yet',
  emptyDescription = 'Once sending starts, the last 30 days will appear here.',
  valueFormatter = (value) => String(Math.round(value)),
}: LineChartProps) {
  const gradientId = useId();
  const hasData =
    labels.length > 0 &&
    series.length > 0 &&
    series.some((item) => item.values.some((value) => value > 0));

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
  const maxValue = Math.max(
    1,
    ...series.flatMap((item) => item.values.map((value) => (Number.isFinite(value) ? value : 0))),
  );
  const yMax = niceCeiling(maxValue);
  const count = labels.length;
  const xFor = (index: number) =>
    count === 1 ? PAD_LEFT + innerWidth / 2 : PAD_LEFT + (index * innerWidth) / (count - 1);
  const yFor = (value: number) => PAD_TOP + innerHeight - (value / yMax) * innerHeight;

  const gridLines = [0, 0.25, 0.5, 0.75, 1];
  const labelEvery = Math.max(1, Math.ceil(count / 7));

  return (
    <div>
      <svg
        viewBox={`0 0 ${VIEW_WIDTH} ${height}`}
        className="h-auto w-full"
        role="img"
        aria-label={ariaLabel}
        preserveAspectRatio="xMidYMid meet"
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={series[0]?.color ?? '#2563eb'} stopOpacity="0.18" />
            <stop offset="100%" stopColor={series[0]?.color ?? '#2563eb'} stopOpacity="0.02" />
          </linearGradient>
        </defs>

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

        {series.map((item, seriesIndex) => {
          const points = item.values
            .map((value, index) => `${xFor(index)},${yFor(value)}`)
            .join(' ');
          const areaPath =
            count > 0
              ? `M ${xFor(0)} ${PAD_TOP + innerHeight} L ${points.replace(/,/g, ' ')} L ${xFor(
                  count - 1,
                )} ${PAD_TOP + innerHeight} Z`
              : '';
          return (
            <g key={item.name}>
              {seriesIndex === 0 && areaPath ? (
                <path d={areaPath} fill={`url(#${gradientId})`} stroke="none" />
              ) : null}
              <polyline
                points={points}
                fill="none"
                stroke={item.color}
                strokeWidth="2.5"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
              {count <= 40
                ? item.values.map((value, index) => (
                    <circle
                      key={index}
                      cx={xFor(index)}
                      cy={yFor(value)}
                      r="2.5"
                      fill="#ffffff"
                      stroke={item.color}
                      strokeWidth="2"
                    >
                      <title>{`${labels[index]} — ${item.name}: ${valueFormatter(value)}`}</title>
                    </circle>
                  ))
                : null}
            </g>
          );
        })}

        {labels.map((label, index) =>
          index % labelEvery === 0 || index === count - 1 ? (
            <text
              key={`${label}-${index}`}
              x={xFor(index)}
              y={height - 8}
              textAnchor="middle"
              fontSize="11"
              fill="#94a3b8"
            >
              {label}
            </text>
          ) : null,
        )}
      </svg>

      <ul className="mt-2 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs text-slate-600">
        {series.map((item) => (
          <li key={item.name} className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="h-2.5 w-2.5 rounded-full"
              style={{ backgroundColor: item.color }}
            />
            {item.name}
          </li>
        ))}
      </ul>
    </div>
  );
}
