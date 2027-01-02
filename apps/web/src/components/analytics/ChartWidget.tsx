import { useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ResponsiveContainer,
  LineChart,
  Line,
  BarChart,
  Bar,
  AreaChart,
  Area,
  PieChart,
  Pie,
  Cell,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip
} from 'recharts';
import { useChartWidth, usePrinting } from '@/hooks/usePrinting';
import { cn, formatNumber, minHeightPxClass } from '@/lib/utils';
import { formatPercent } from '@/lib/i18n/format';
import { formatDate } from '@/lib/dateTimeFormat';
import { parseDateOnly } from '@/lib/dateOnly';
import { navigateTo } from '@/lib/navigation';
import { defaultColors, LINES_AT_FIRST, useManyLines, type LineLook } from './manyLines';
import { LineSwitches } from './LineSwitches';
import { METRIC_LINK_CLASS } from '../dashboard/metricLinkClass';

type ChartType = 'line' | 'bar' | 'area' | 'pie';

type ChartSeries = {
  key: string;
  label: string;
  color?: string;
};

type ChartEntry = Record<string, number | string | null>;

type ChartWidgetProps = {
  title: string;
  /** When set, the card title links through to the backing page. */
  titleHref?: string;
  subtitle?: string;
  type: ChartType;
  /** `null` = no value at this point: the line has a gap there, never a 0. */
  data: ChartEntry[];
  xKey?: string;
  series?: ChartSeries[];
  nameKey?: string;
  valueKey?: string;
  height?: number;
  /** Pie only: the list of what an entry counts, or null for one that has none. */
  hrefOf?: (entry: ChartEntry) => string | null;
  linkTestId?: string;
  /** The data could not be read: drawn in place of the chart, which must not say "No data available" then. */
  failure?: ReactNode;
};

const axisTick = { fontSize: 10, fill: 'hsl(var(--muted-foreground))' };

/**
 * ISO timestamps render as short localized dates; anything else passes through.
 * A bare `YYYY-MM-DD` (a day bucket, #10077) is a calendar date, not a UTC
 * instant, so it is parsed as a local date and never shifts a day west of UTC.
 */
export const formatAxisLabel = (value: unknown): string => {
  const raw = String(value ?? '');
  if (!/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw;
  const parsed = parseDateOnly(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return formatDate(parsed, { month: 'short', day: 'numeric' });
};

/**
 * The indexes whose value has none beside it. A line draws nothing between a
 * lone point and its gaps, so these are drawn as a dot.
 */
export const lonePoints = (data: ChartWidgetProps['data'], key: string): ReadonlySet<number> => {
  const has = (index: number) => typeof data[index]?.[key] === 'number';
  return new Set(data.map((_, index) => index).filter(index => has(index) && !has(index - 1) && !has(index + 1)));
};

export default function ChartWidget({
  title,
  titleHref,
  subtitle,
  type,
  data,
  xKey = 'timestamp',
  series,
  nameKey = 'name',
  valueKey = 'value',
  height = 280,
  hrefOf,
  linkTestId,
  failure
}: ChartWidgetProps) {
  const { t } = useTranslation('reports');
  const sheetWidth = useChartWidth();
  const printing = usePrinting();
  // A round chart stands in a narrow card beside others: on paper it takes its own height and no more.
  const chartWidth = printing && type === 'pie' ? height : sheetWidth;
  const derivedSeries = useMemo(() => {
    if (series && series.length > 0) return series;
    const first = data[0];
    if (!first || type === 'pie') return [];
    return Object.keys(first)
      .filter(key => key !== xKey && typeof first[key] === 'number')
      .map((key, index) => ({ key, label: key, color: defaultColors[index % defaultColors.length] }));
  }, [data, series, type, xKey]);

  // With more lines than colours the person picks which are drawn, and each has a look of its own.
  const many = type !== 'pie' && derivedSeries.length > LINES_AT_FIRST;
  const lines = useManyLines(derivedSeries, data, many);
  const drawn: Array<LineLook & { key: string; label: string }> = many
    ? lines.drawn
    : derivedSeries.map((item, index) => ({ key: item.key, label: item.label, color: item.color || defaultColors[index % defaultColors.length]! }));

  const pieTotal = useMemo(
    () => (type === 'pie' ? data.reduce((sum, entry) => sum + Number(entry[valueKey] ?? 0), 0) : 0),
    [data, type, valueKey]
  );

  return (
    <div className="flex h-full flex-col rounded-lg border bg-card p-5 shadow-xs">
      <div className="mb-4 flex flex-col gap-0.5">
        <h3 className="text-sm font-semibold">
          {titleHref ? (
            <a href={titleHref} className="transition-colors hover:text-primary">{title}</a>
          ) : (
            title
          )}
        </h3>
        {subtitle && <p className="text-xs text-muted-foreground">{subtitle}</p>}
      </div>
      <div className={`flex flex-1 print:justify-center ${minHeightPxClass(height)}`}>
        {failure ? (
          <div className="w-full">{failure}</div>
        ) : data.length === 0 ? (
          <div className="flex w-full items-center justify-center rounded-md border border-dashed text-xs text-muted-foreground">
            {t('analytics.chartWidget.noData')}
          </div>
        ) : (
          <ResponsiveContainer width={chartWidth} height="100%" minHeight={height}>
            {type === 'line' ? (
              <LineChart data={data}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-muted" vertical={false} />
                <XAxis dataKey={xKey} tick={axisTick} tickFormatter={formatAxisLabel} tickLine={false} axisLine={false} />
                <YAxis tick={axisTick} tickLine={false} axisLine={false} width={32} />
                <Tooltip wrapperClassName="chart-tooltip" labelFormatter={formatAxisLabel} />
                {drawn.map((item) => {
                  const color = item.color;
                  const lone = lonePoints(data, item.key);
                  return (
                  <Line
                    key={item.key}
                    type="monotone"
                    isAnimationActive={false}
                    dataKey={item.key}
                    name={item.label}
                    stroke={color}
                    strokeWidth={2}
                    strokeDasharray={item.dash}
                    connectNulls={false}
                    dot={lone.size === 0 ? false : ({ cx, cy, index: at }: { cx?: number; cy?: number; index?: number }) =>
                      at !== undefined && lone.has(at) && cx !== undefined && cy !== undefined
                        ? <circle key={at} cx={cx} cy={cy} r={2.5} fill={color} />
                        : <g key={at} />}
                  />
                  );
                })}
              </LineChart>
            ) : type === 'bar' ? (
              <BarChart data={data}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-muted" vertical={false} />
                <XAxis dataKey={xKey} tick={axisTick} tickFormatter={formatAxisLabel} tickLine={false} axisLine={false} />
                <YAxis tick={axisTick} tickLine={false} axisLine={false} width={32} />
                <Tooltip wrapperClassName="chart-tooltip" labelFormatter={formatAxisLabel} cursor={{ fill: 'hsl(var(--muted) / 0.4)' }} />
                {drawn.map((item) => (
                  <Bar
                    key={item.key}
                    isAnimationActive={false}
                    dataKey={item.key}
                    name={item.label}
                    fill={item.color}
                    // A bar has no line to dash: its edge is dashed, over a paler fill.
                    {...(item.dash ? { fillOpacity: 0.25, stroke: item.color, strokeDasharray: item.dash } : {})}
                    radius={[4, 4, 0, 0]}
                  />
                ))}
              </BarChart>
            ) : type === 'area' ? (
              <AreaChart data={data}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-muted" vertical={false} />
                <XAxis dataKey={xKey} tick={axisTick} tickFormatter={formatAxisLabel} tickLine={false} axisLine={false} />
                <YAxis tick={axisTick} tickLine={false} axisLine={false} width={32} />
                <Tooltip wrapperClassName="chart-tooltip" labelFormatter={formatAxisLabel} />
                {drawn.map((item) => (
                  <Area
                    key={item.key}
                    type="monotone"
                    isAnimationActive={false}
                    dataKey={item.key}
                    name={item.label}
                    stroke={item.color}
                    strokeDasharray={item.dash}
                    fill={item.color}
                    fillOpacity={0.2}
                  />
                ))}
              </AreaChart>
            ) : (
              <PieChart>
                <Tooltip wrapperClassName="chart-tooltip" />
                <Pie
                  isAnimationActive={false}
                  data={data}
                  dataKey={valueKey}
                  nameKey={nameKey}
                  cx="50%"
                  cy="50%"
                  innerRadius="55%"
                  outerRadius="90%"
                  paddingAngle={3}
                  strokeWidth={0}
                  // For the mouse only: the rows below are the links.
                  onClick={(_slice, index) => {
                    const href = data[index] && hrefOf?.(data[index]);
                    if (href) void navigateTo(href);
                  }}
                >
                  {data.map((entry, index) => (
                    <Cell
                      key={`${entry[nameKey]}-${index}`}
                      fill={defaultColors[index % defaultColors.length]}
                      cursor={hrefOf?.(entry) ? 'pointer' : undefined}
                    />
                  ))}
                </Pie>
              </PieChart>
            )}
          </ResponsiveContainer>
        )}
      </div>
      {many && !failure && data.length > 0 && (
        <LineSwitches title={title} lines={lines.ranked} drawn={drawn} onToggle={lines.toggle} />
      )}
      {(type === 'line' || type === 'area' || type === 'bar') && !many && derivedSeries.length > 1 && data.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {drawn.map((item) => (
            <span key={item.key} className="inline-flex items-center gap-1.5">
              <span
                className="h-2 w-2 rounded-full"
                style={{ backgroundColor: item.color }}
                aria-hidden="true"
              />
              {item.label}
            </span>
          ))}
        </div>
      )}
      {type === 'pie' && data.length > 0 && (
        <ul className="mt-3 space-y-1.5 text-xs">
          {data.map((entry, index) => {
            const value = Number(entry[valueKey] ?? 0);
            const href = hrefOf?.(entry);
            const figure = (
              <>
                <span className="min-w-0 flex-1 truncate">{String(entry[nameKey])}</span>{' '}
                <span className="font-medium tabular-nums">{formatNumber(value)}</span>
              </>
            );
            return (
              <li key={`${entry[nameKey]}-${index}`} className="flex items-center gap-2">
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: defaultColors[index % defaultColors.length] }}
                  aria-hidden="true"
                />
                {href ? (
                  <a href={href} data-testid={linkTestId} className={cn(METRIC_LINK_CLASS, 'flex min-w-0 flex-1 items-center gap-2')}>
                    {figure}
                  </a>
                ) : figure}
                <span className="w-10 text-right text-muted-foreground tabular-nums">
                  {pieTotal > 0 ? formatPercent(value / pieTotal, { maximumFractionDigits: 0 }) : '–'}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export type { ChartWidgetProps, ChartType, ChartSeries };
