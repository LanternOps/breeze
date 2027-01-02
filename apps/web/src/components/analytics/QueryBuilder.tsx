import { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2, Play } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { utcDateOnly } from '@/lib/dateOnly';

// #6832: the picker previously also offered 'availability' | 'security' |
// 'usage' metric types (Uptime, SLA Compliance, Patch Compliance, Active
// Devices, ...), but none of those metric names have a
// `metricColumnMap` entry in the API's `/analytics/query` handler
// (apps/api/src/routes/analytics.ts) — they belong to other subsystems
// (SLA, tickets, patch jobs, auth, automations, remote sessions), not the
// per-device `device_metrics` time series this query builder reads.
// Selecting one silently returned a report with no data. Only 'performance'
// metrics (cpu/ram/disk/network) are backed by device_metrics columns, so
// that's all the picker offers until those other metrics get a real data
// source wired up here.
type MetricType = 'performance';

type QueryState = {
  metricType: MetricType;
  metricName: string;
  aggregation: 'avg' | 'sum' | 'max' | 'min' | 'p95';
  timeRange: '1h' | '24h' | '7d' | '30d' | 'custom';
  startDate?: string;
  endDate?: string;
};

type QueryInterval = 'minute' | 'hour' | 'day';

type QueryResult = {
  query: QueryState;
  interval: QueryInterval;
  /** For `interval: 'day'` each point's `timestamp` is a bare `YYYY-MM-DD` (#10077). */
  series: Array<Record<string, unknown>>;
};

const intervalFor = (timeRange: QueryState['timeRange']): QueryInterval =>
  timeRange === '1h' ? 'minute' : timeRange === '24h' ? 'hour' : 'day';

/**
 * Day buckets come back as UTC-midnight instants (`date_trunc('day', …)` in
 * UTC) but mean a calendar date. Hand the chart the bare date so it labels the
 * bucket's own day instead of the previous day west of UTC (#10077).
 */
const toDateOnlyBuckets = (series: Array<Record<string, unknown>>): Array<Record<string, unknown>> =>
  series.map(entry => {
    if (!Array.isArray(entry?.data)) return entry;
    return {
      ...entry,
      data: entry.data.map((point: unknown) => {
        if (!point || typeof point !== 'object') return point;
        const timestamp = (point as Record<string, unknown>).timestamp;
        return typeof timestamp === 'string' ? { ...point, timestamp: utcDateOnly(timestamp) } : point;
      })
    };
  });

type QueryBuilderProps = {
  value?: QueryState;
  onChange?: (value: QueryState) => void;
  onQueryResult?: (result: QueryResult) => void;
  deviceIds?: string[];
  className?: string;
};

const metricTypeOptions: { value: MetricType; labelKey: string }[] = [
  { value: 'performance', labelKey: 'analytics.queryBuilder.metricTypes.performance' }
];

const metricNamesByType: Record<MetricType, Array<{ value: string; labelKey: string }>> = {
  performance: [
    { value: 'CPU Utilization', labelKey: 'analytics.queryBuilder.metricNames.cpuUtilization' },
    { value: 'Memory Utilization', labelKey: 'analytics.queryBuilder.metricNames.memoryUtilization' },
    { value: 'Disk Usage', labelKey: 'analytics.queryBuilder.metricNames.diskUsage' },
    { value: 'Network Throughput', labelKey: 'analytics.queryBuilder.metricNames.networkThroughput' }
  ]
};

/** The name a person reads for a metric that was queried. */
export const metricLabelKey = (metricName: string): string =>
  Object.values(metricNamesByType).flat().find(({ value }) => value === metricName)?.labelKey ?? metricName;

const aggregationOptions = [
  { value: 'avg', labelKey: 'analytics.queryBuilder.aggregations.average' },
  { value: 'sum', labelKey: 'analytics.queryBuilder.aggregations.sum' },
  { value: 'max', labelKey: 'analytics.queryBuilder.aggregations.maximum' },
  { value: 'min', labelKey: 'analytics.queryBuilder.aggregations.minimum' },
  { value: 'p95', labelKey: 'analytics.queryBuilder.aggregations.p95' }
] as const;

const timeRangeOptions = [
  { value: '1h', labelKey: 'analytics.queryBuilder.timeRanges.last1Hour' },
  { value: '24h', labelKey: 'analytics.queryBuilder.timeRanges.last24Hours' },
  { value: '7d', labelKey: 'analytics.queryBuilder.timeRanges.last7Days' },
  { value: '30d', labelKey: 'analytics.queryBuilder.timeRanges.last30Days' },
  { value: 'custom', labelKey: 'analytics.queryBuilder.timeRanges.customRange' }
] as const;

const defaultState: QueryState = {
  metricType: 'performance',
  metricName: 'CPU Utilization',
  aggregation: 'avg',
  timeRange: '24h'
};

/** A custom range runs only with both dates, start first (`YYYY-MM-DD` compares as a string). */
const isMissingCustomDates = ({ timeRange, startDate, endDate }: QueryState): boolean =>
  timeRange === 'custom' && (!startDate || !endDate || startDate > endDate);

const getDateRange = (timeRange: QueryState['timeRange'], startDate?: string, endDate?: string) => {
  const now = new Date();
  if (timeRange === 'custom' && startDate && endDate) {
    return { startTime: startDate, endTime: endDate };
  }
  const end = now.toISOString();
  let start: Date;
  switch (timeRange) {
    case '1h':
      start = new Date(now.getTime() - 60 * 60 * 1000);
      break;
    case '24h':
      start = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      break;
    case '7d':
      start = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      break;
    case '30d':
    default:
      start = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      break;
  }
  return { startTime: start.toISOString(), endTime: end };
};

export default function QueryBuilder({ value, onChange, onQueryResult, deviceIds, className }: QueryBuilderProps) {
  const { t } = useTranslation('reports');
  const [state, setState] = useState<QueryState>(value ?? defaultState);
  const [executing, setExecuting] = useState(false);
  const [error, setError] = useState<string>();

  const missingDates = isMissingCustomDates(state);
  const metricOptions = useMemo(() => metricNamesByType[state.metricType], [state.metricType]);

  useEffect(() => {
    onChange?.(state);
  }, [onChange, state]);

  useEffect(() => {
    if (!metricOptions.some(option => option.value === state.metricName)) {
      setState(prev => ({ ...prev, metricName: metricOptions[0].value }));
    }
  }, [metricOptions, state.metricName]);

  const executeQuery = useCallback(async () => {
    if (!deviceIds || deviceIds.length === 0) {
      setError(t('analytics.queryBuilder.errors.noDevicesSelected'));
      return;
    }

    if (isMissingCustomDates(state)) return;

    setExecuting(true);
    setError(undefined);

    const { startTime, endTime } = getDateRange(state.timeRange, state.startDate, state.endDate);
    const interval = intervalFor(state.timeRange);

    try {
      const response = await fetchWithAuth('/api/analytics/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceIds,
          metricTypes: [state.metricName],
          startTime,
          endTime,
          aggregation: state.aggregation,
          interval
        })
      });

      if (!response.ok) {
        const detail = (await response.json().catch(() => null)) as { error?: unknown } | null;
        setError(typeof detail?.error === 'string' ? detail.error : t('analytics.queryBuilder.errors.failedToExecuteQuery'));
        return;
      }

      const result = await response.json();
      const series: Array<Record<string, unknown>> = Array.isArray(result.series) ? result.series : [];
      onQueryResult?.({ query: state, interval, series: interval === 'day' ? toDateOnlyBuckets(series) : series });
    } catch (err) {
      // The browser's own words ("Failed to fetch") are for the console.
      console.error('[QueryBuilder] the query failed', err);
      setError(t('analytics.queryBuilder.errors.failedToExecuteQuery'));
    } finally {
      setExecuting(false);
    }
  }, [deviceIds, state, onQueryResult, t]);

  return (
    <div className={cn('rounded-lg border bg-card p-4 shadow-xs', className)}>
      <div className="mb-4">
        <h3 className="text-sm font-semibold">{t('analytics.queryBuilder.title')}</h3>
        <p className="text-xs text-muted-foreground">{t('analytics.queryBuilder.description')}</p>
      </div>
      <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-4">
        <label className="space-y-1 text-xs font-medium text-muted-foreground">
          {t('analytics.queryBuilder.labels.metricType')}
          <select
            value={state.metricType}
            onChange={event => setState(prev => ({ ...prev, metricType: event.target.value as MetricType }))}
            className="h-9 w-full rounded-md border bg-background px-2 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
          >
            {metricTypeOptions.map(option => (
              <option key={option.value} value={option.value}>
                {t(/* i18n-dynamic */ option.labelKey)}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1 text-xs font-medium text-muted-foreground">
          {t('analytics.queryBuilder.labels.metricName')}
          <select
            value={state.metricName}
            onChange={event => setState(prev => ({ ...prev, metricName: event.target.value }))}
            className="h-9 w-full rounded-md border bg-background px-2 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
          >
            {metricOptions.map(option => (
              <option key={option.value} value={option.value}>
                {t(/* i18n-dynamic */ option.labelKey)}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1 text-xs font-medium text-muted-foreground">
          {t('analytics.queryBuilder.labels.aggregation')}
          <select
            value={state.aggregation}
            onChange={event => setState(prev => ({ ...prev, aggregation: event.target.value as QueryState['aggregation'] }))}
            className="h-9 w-full rounded-md border bg-background px-2 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
          >
            {aggregationOptions.map(option => (
              <option key={option.value} value={option.value}>
                {t(/* i18n-dynamic */ option.labelKey)}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1 text-xs font-medium text-muted-foreground">
          {t('analytics.queryBuilder.labels.timeRange')}
          <select
            data-testid="query-builder-time-range"
            value={state.timeRange}
            onChange={event => setState(prev => ({ ...prev, timeRange: event.target.value as QueryState['timeRange'] }))}
            className="h-9 w-full rounded-md border bg-background px-2 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
          >
            {timeRangeOptions.map(option => (
              <option key={option.value} value={option.value}>
                {t(/* i18n-dynamic */ option.labelKey)}
              </option>
            ))}
          </select>
        </label>
      </div>
      {state.timeRange === 'custom' && (
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          <label className="space-y-1 text-xs font-medium text-muted-foreground">
            {t('analytics.queryBuilder.labels.startDate')}
            <input
              type="date"
              data-testid="query-builder-start-date"
              value={state.startDate ?? ''}
              onChange={event => setState(prev => ({ ...prev, startDate: event.target.value }))}
              className="h-9 w-full rounded-md border bg-background px-2 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </label>
          <label className="space-y-1 text-xs font-medium text-muted-foreground">
            {t('analytics.queryBuilder.labels.endDate')}
            <input
              type="date"
              data-testid="query-builder-end-date"
              value={state.endDate ?? ''}
              onChange={event => setState(prev => ({ ...prev, endDate: event.target.value }))}
              className="h-9 w-full rounded-md border bg-background px-2 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </label>
        </div>
      )}
      {missingDates && (
        <p className="mt-2 text-xs text-muted-foreground" role="status" data-testid="query-builder-dates-missing">
          {t('analytics.queryBuilder.customRangeIncomplete')}
        </p>
      )}
      {error && (
        <div className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}
      {onQueryResult && (
        <div className="mt-4 flex justify-end">
          <button
            type="button"
            onClick={executeQuery}
            data-testid="query-builder-run"
            disabled={executing || missingDates}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {executing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
            {executing ? t('analytics.queryBuilder.running') : t('analytics.queryBuilder.runQuery')}
          </button>
        </div>
      )}
    </div>
  );
}

export type { QueryBuilderProps, QueryState, MetricType, QueryResult, QueryInterval };
