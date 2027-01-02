import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Activity, ArrowDown, ArrowUp, HardDrive } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  AreaChart,
  Area,
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Legend
} from 'recharts';
import { formatDate, formatDateTime, formatTime } from '@/lib/dateTimeFormat';
import { formatTimeAgo } from '@/lib/formatTime';
import { fetchWithAuth } from '../../stores/auth';
import { createCancellableRequest, type CancellableRequest } from '../../lib/cancellableRequest';
import { usePrinting } from './usePrinting';
import { useTabFilters } from './useTabFilters';
import ProcessDrilldownPanel from './ProcessDrilldownPanel';
import { formatNumber } from '@/lib/i18n/format';
import { DeviceZoneNote, isOtherZone, useDeviceTimezone } from './deviceTimezone';

type TimeRange = '24h' | '7d' | '30d';

type MetricPoint = {
  timestamp: string;
  cpu: number;
  ram: number;
  disk: number;
  diskActivityAvailable: boolean;
  diskReadBps: number;
  diskWriteBps: number;
  diskReadOps: number;
  diskWriteOps: number;
  bandwidthInBits: number;
  bandwidthOutBits: number;
};

// `bandwidthInBps` / `bandwidthOutBps` of the API are BYTES per second, whatever
// the name suggests (agent/internal/collectors/metrics.go: bytes / elapsed). This
// chart speaks of Kbps and Mbps, like the bandwidth monitor, so the value is
// turned into bits here, once, as it arrives. Everything below reads bits.
const bytesToBits = (bytesPerSec: unknown): number => Number(bytesPerSec ?? 0) * 8;

/** Takes bits per second. */
function formatBandwidth(bps: number): string {
  if (bps >= 1_000_000_000) return `${formatNumber(bps / 1_000_000_000, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} Gbps`;
  if (bps >= 1_000_000) return `${formatNumber(bps / 1_000_000, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} Mbps`;
  if (bps >= 1_000) return `${formatNumber(bps / 1_000, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} Kbps`;
  return `${Math.round(bps)} bps`;
}

function formatBytesPerSec(bps: number): string {
  if (bps >= 1_000_000_000) return `${formatNumber(bps / 1_000_000_000, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} GB/s`;
  if (bps >= 1_000_000) return `${formatNumber(bps / 1_000_000, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB/s`;
  if (bps >= 1_000) return `${formatNumber(bps / 1_000, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} KB/s`;
  return `${Math.round(bps)} B/s`;
}

/** What a card leaves for a chart on a sheet of A4 or Letter with the usual margins, in CSS pixels. */
const SHEET_CHART_WIDTH = 620;

type DevicePerformanceGraphsProps = {
  deviceId: string;
  compact?: boolean;
  /** Last-seen time of an OFFLINE device; the empty state says so (#9029). */
  offlineSince?: string;
};

// Resolve the drilldown timestamp from a recharts click state. Exported (and
// unit-tested) because it is the load-bearing bit of the #1722 fix: every chart
// (line + the two area charts) routes its onClick through here, so a regression
// that stops extracting `activeLabel` would silently make the charts un-drillable.
// Returns the ISO timestamp string to drill into, or null when the click landed
// off a data point (recharts passes a null state / undefined activeLabel).
export function resolveDrilldownAt(state: { activeLabel?: string | number } | null): string | null {
  if (state && state.activeLabel != null) return String(state.activeLabel);
  return null;
}

const TIME_RANGES: readonly TimeRange[] = ['24h', '7d', '30d'];

// #7214 (paper cut #25): kept as a module-level export so nearby tick values
// can be exercised directly, without rendering the full chart.
export function formatBandwidthTick(value: number): string {
  // Below 10 units, keep one decimal — otherwise nearby-but-distinct raw
  // values (e.g. 1.4M and 1.6M) round to the same integer label and the axis
  // prints a duplicate ("… 1M 2M 2M"). At 10+ units the extra precision adds
  // clutter without disambiguating anything, so it drops back to whole numbers.
  const scale = (divisor: number, suffix: string) => {
    const scaled = value / divisor;
    const digits = scaled < 10 ? 1 : 0;
    return `${formatNumber(scaled, { maximumFractionDigits: digits })}${suffix}`;
  };
  if (value >= 1_000_000_000) return scale(1_000_000_000, 'G');
  if (value >= 1_000_000) return scale(1_000_000, 'M');
  if (value >= 1_000) return scale(1_000, 'K');
  return `${value}`;
}

const rangeIntervals: Record<TimeRange, string> = {
  '24h': '5m',
  '7d': '1h',
  '30d': '1d'
};

function formatTimestamp(value: string, range: TimeRange, timeZone: string | undefined) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  if (range === '24h') {
    return formatTime(date, { timeZone, hour: '2-digit', minute: '2-digit' });
  }
  if (range === '7d') {
    return formatDateTime(date, { timeZone, weekday: 'short', hour: '2-digit' });
  }
  return formatDate(date, { timeZone, month: 'short', day: 'numeric' });
}

export default function DevicePerformanceGraphs({ deviceId, compact = false, offlineSince }: DevicePerformanceGraphsProps) {
  const { t } = useTranslation('devices');
  const timezone = useDeviceTimezone();
  const chartWidth = usePrinting() ? SHEET_CHART_WIDTH : '100%';
  // The Performance tab keeps its range in the address; the small chart of the
  // Overview is no part of that tab.
  const [filters, setFilters] = useTabFilters('performance', { perfRange: '24h', storageRange: '90d' });
  const [compactRange, setCompactRange] = useState<TimeRange>('24h');
  const timeRange = compact ? compactRange : TIME_RANGES.find((r) => r === filters.perfRange) ?? '24h';
  const [data, setData] = useState<MetricPoint[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [drilldownAt, setDrilldownAt] = useState<string | null>(null);
  const momentId = useId();
  const [chosenMoment, setChosenMoment] = useState<string | null>(null);

  // The one in-flight metrics request. A new load (range change, device
  // change, retry) cancels the previous one, and unmount cancels whatever is
  // left, so a soft navigation / org switch away from the device page does
  // not leave this fetch holding a connection for a response nobody renders
  // — nor let a late response overwrite the newer view (#4513).
  const requestRef = useRef<CancellableRequest | null>(null);

  const fetchMetrics = useCallback(async () => {
    requestRef.current?.cancel();
    const request = createCancellableRequest();
    requestRef.current = request;
    setLoading(true);
    setError(false);
    try {
      const endDate = new Date();
      const startDate = new Date(endDate.getTime() - (
        timeRange === '24h' ? 24 * 60 * 60 * 1000 :
        timeRange === '7d' ? 7 * 24 * 60 * 60 * 1000 :
        30 * 24 * 60 * 60 * 1000
      ));

      const params = new URLSearchParams({
        startDate: startDate.toISOString(),
        endDate: endDate.toISOString(),
        interval: rangeIntervals[timeRange]
      });

      const response = await fetchWithAuth(`/devices/${deviceId}/metrics?${params}`, { signal: request.signal });
      if (!response.ok) throw new Error(`GET /devices/:id/metrics answered ${response.status}`);
      const json = await response.json();
      const payload = json?.data ?? json;
      const normalized = Array.isArray(payload)
        ? payload.map((point: Record<string, unknown>) => ({
            timestamp: String(point.timestamp ?? point.time ?? point.ts ?? ''),
            cpu: Number(point.cpu ?? point.cpuPercent ?? 0),
            ram: Number(point.ram ?? point.ramPercent ?? 0),
            disk: Number(point.disk ?? point.diskPercent ?? 0),
            diskActivityAvailable: Boolean(point.diskActivityAvailable ?? false),
            diskReadBps: Number(point.diskReadBps ?? 0),
            diskWriteBps: Number(point.diskWriteBps ?? 0),
            diskReadOps: Number(point.diskReadOps ?? 0),
            diskWriteOps: Number(point.diskWriteOps ?? 0),
            bandwidthInBits: bytesToBits(point.bandwidthInBps),
            bandwidthOutBits: bytesToBits(point.bandwidthOutBps)
          }))
        : [];
      if (request.cancelled) return;
      setData(normalized);
    } catch (err) {
      if (request.cancelled) return;
      console.error('[DevicePerformanceGraphs] metrics could not be read', err);
      setError(true);
    } finally {
      request.settle();
      if (!request.cancelled) setLoading(false);
    }
  }, [deviceId, timeRange]);

  useEffect(() => {
    void fetchMetrics();
    return () => requestRef.current?.cancel();
  }, [fetchMetrics]);

  // Process drilldown is time-keyed, not metric-specific: clicking any chart
  // opens the "top processes at that timestamp" panel. Shared so the CPU/RAM/Disk
  // line chart and the Network Bandwidth / Disk Activity area charts behave
  // consistently (issue #1722 — previously only the line chart was clickable).
  const handleChartClick = useCallback((state: { activeLabel?: string | number } | null) => {
    const at = resolveDrilldownAt(state);
    if (at != null) setDrilldownAt(at);
  }, []);

  // The same answer without a click on the chart. The newest moment first; it
  // stands in for a chosen one that the range on screen does not have.
  const moments = useMemo(() => [...new Set(data.map((d) => d.timestamp))].filter((at) => at !== '').reverse(), [data]);
  const moment = chosenMoment !== null && moments.includes(chosenMoment) ? chosenMoment : moments[0];

  const latest = useMemo(() => data[data.length - 1], [data]);
  const hasBandwidth = useMemo(() => data.some(d => d.bandwidthInBits > 0 || d.bandwidthOutBits > 0), [data]);
  const hasDiskActivity = useMemo(
    () => data.some(d => d.diskActivityAvailable || d.diskReadBps > 0 || d.diskWriteBps > 0 || d.diskReadOps > 0 || d.diskWriteOps > 0),
    [data]
  );

  const bandwidthDomain = useMemo(() => {
    if (!hasBandwidth) return [0, 1000];
    const maxVal = Math.max(
      ...data.map(d => Math.max(d.bandwidthInBits, d.bandwidthOutBits))
    );
    return [0, Math.ceil(maxVal * 1.1)];
  }, [data, hasBandwidth]);

  const diskActivityDomain = useMemo(() => {
    if (!hasDiskActivity) return [0, 1000];
    const maxVal = Math.max(
      ...data.map(d => Math.max(d.diskReadBps, d.diskWriteBps))
    );
    return [0, Math.ceil(maxVal * 1.1)];
  }, [data, hasDiskActivity]);

  if (error) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{t('devicePerformanceGraphs.loadError')}</p>
        <button
          type="button"
          onClick={() => void fetchMetrics()}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('common:actions.retry')}
        </button>
      </div>
    );
  }

  return (
    <div className={`rounded-lg border bg-card shadow-xs ${compact ? 'p-4' : 'p-6'}`}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2">
          <Activity className="h-4 w-4 text-muted-foreground" />
          <div>
            <h2 className="text-lg font-semibold">{t('devicePerformanceGraphs.title')}</h2>
            {!compact && (
              <p className="text-sm text-muted-foreground">{t('devicePerformanceGraphs.description')}</p>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {TIME_RANGES.map(range => (
            <button
              key={range}
              type="button"
              aria-pressed={timeRange === range}
              onClick={() => (compact ? setCompactRange(range) : setFilters({ perfRange: range }))}
              className={`rounded-md border px-3 py-1.5 text-sm font-medium transition ${
                timeRange === range
                  ? 'border-primary bg-primary/10 text-primary'
                  : 'border-muted text-muted-foreground hover:border-muted-foreground hover:text-foreground'
              }`}
            >
              {t(/* i18n-dynamic */ `devicePerformanceGraphs.range.${range}`)}
            </button>
          ))}
        </div>
      </div>

      {/* #7214 (paper cut #25): the range buttons above stay mounted and
          clickable during a load — only the chart/stat area below swaps to a
          spinner, so switching ranges mid-load is always possible. */}
      {loading ? (
        <div className="flex items-center justify-center py-12">
          <div className="text-center">
            <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
            <p className="mt-3 text-sm text-muted-foreground">{t('devicePerformanceGraphs.loading')}</p>
          </div>
        </div>
      ) : data.length === 0 ? (
        // #9029: say there is nothing to plot instead of drawing blank axes and
        // a legend. The full tab keeps the chart height so the layout does not
        // jump; the compact Overview card reserves less — an offline device's
        // overview is otherwise mostly a dashed rectangle.
        <div
          data-testid="device-performance-empty"
          className={`flex flex-col items-center justify-center gap-1 rounded-md border border-dashed text-center text-sm text-muted-foreground ${
            compact ? 'mt-4 h-36' : 'mt-6 h-80'
          }`}
        >
          <p className="font-medium text-foreground">
            {t(/* i18n-dynamic */ `devicePerformanceGraphs.noSamples.${timeRange}`)}
          </p>
          {offlineSince && !Number.isNaN(new Date(offlineSince).getTime()) && (
            <p>{t('devicePerformanceGraphs.offlineSince', { ago: formatTimeAgo(offlineSince) })}</p>
          )}
        </div>
      ) : (
        <>
      {!compact && moment && (
        <div className="mt-6 flex flex-wrap items-center gap-2 text-sm">
          <label htmlFor={momentId} className="font-medium">{t('devicePerformanceGraphs.processesAt')}</label>
          <select
            id={momentId}
            aria-describedby={isOtherZone(timezone) ? `${momentId}-zone` : undefined}
            value={moment}
            onChange={(event) => setChosenMoment(event.target.value)}
            className="h-9 min-w-0 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring max-sm:min-h-11"
          >
            {moments.map((at) => <option key={at} value={at}>{formatDateTime(at, { timeZone: timezone })}</option>)}
          </select>
          <button
            type="button"
            onClick={() => setDrilldownAt(moment)}
            className="h-9 rounded-md border px-3 text-sm font-medium hover:bg-muted max-sm:min-h-11"
          >
            {t('devicePerformanceGraphs.showProcesses')}
          </button>
          <DeviceZoneNote zone={timezone} id={`${momentId}-zone`} className="basis-full" />
        </div>
      )}
      <div className={compact ? 'mt-4 h-56' : 'mt-4 h-80'}>
        <ResponsiveContainer width={chartWidth} height="100%">
          <LineChart data={data} onClick={handleChartClick}>
            <CartesianGrid strokeDasharray="3 3" className="stroke-muted" />
            <XAxis
              dataKey="timestamp"
              tickFormatter={(value) => formatTimestamp(value, timeRange, timezone)}
              tick={{ fontSize: 12 }}
              className="text-muted-foreground"
              interval="preserveStartEnd"
            />
            <YAxis
              domain={[0, 100]}
              tick={{ fontSize: 12 }}
              tickFormatter={(value) => `${value}%`}
              className="text-muted-foreground"
              width={45}
            />
            <Tooltip
              wrapperClassName="chart-tooltip"
              labelFormatter={(value) => formatDateTime(String(value), { timeZone: timezone })}
              formatter={(value, name) => [`${value}%`, name]}
            />
            {!compact && <Legend />}
            <Line type="monotone" isAnimationActive={false} dataKey="cpu" stroke="#3b82f6" strokeWidth={2} dot={false} name={t('devicePerformanceGraphs.metrics.cpu')} />
            <Line type="monotone" isAnimationActive={false} dataKey="ram" stroke="#22c55e" strokeWidth={2} dot={false} name={t('devicePerformanceGraphs.metrics.ram')} />
            <Line type="monotone" isAnimationActive={false} dataKey="disk" stroke="#a855f7" strokeWidth={2} dot={false} name={t('devicePerformanceGraphs.metrics.disk')} />
          </LineChart>
        </ResponsiveContainer>
      </div>

      {!compact && latest && (
        <div className="mt-6 grid gap-4 sm:grid-cols-3">
          <div className="rounded-md border p-4">
            <div className="text-xs text-muted-foreground">{t('devicePerformanceGraphs.latest.cpu')}</div>
            <div className="mt-1 text-2xl font-bold">{Math.round(latest.cpu)}%</div>
          </div>
          <div className="rounded-md border p-4">
            <div className="text-xs text-muted-foreground">{t('devicePerformanceGraphs.latest.ram')}</div>
            <div className="mt-1 text-2xl font-bold">{Math.round(latest.ram)}%</div>
          </div>
          <div className="rounded-md border p-4">
            <div className="text-xs text-muted-foreground">{t('devicePerformanceGraphs.latest.disk')}</div>
            <div className="mt-1 text-2xl font-bold">{Math.round(latest.disk)}%</div>
          </div>
        </div>
      )}

      {/* Network Bandwidth Chart */}
      {hasBandwidth && (
        <>
          <div className={compact ? 'mt-4' : 'mt-8'}>
            <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">{t('devicePerformanceGraphs.networkBandwidth')}</h3>
          </div>
          <div className={compact ? 'mt-2 h-40' : 'mt-3 h-64'}>
            <ResponsiveContainer width={chartWidth} height="100%">
              <AreaChart data={data} onClick={handleChartClick}>
                <defs>
                  <linearGradient id="bandwidthInGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#06b6d4" stopOpacity={0.3} />
                    <stop offset="95%" stopColor="#06b6d4" stopOpacity={0} />
                  </linearGradient>
                  <linearGradient id="bandwidthOutGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#f97316" stopOpacity={0.3} />
                    <stop offset="95%" stopColor="#f97316" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" className="stroke-muted" />
                <XAxis
                  dataKey="timestamp"
                  tickFormatter={(value) => formatTimestamp(value, timeRange, timezone)}
                  tick={{ fontSize: 12 }}
                  className="text-muted-foreground"
                  interval="preserveStartEnd"
                />
                <YAxis
                  domain={bandwidthDomain}
                  tick={{ fontSize: 12 }}
                  tickFormatter={formatBandwidthTick}
                  className="text-muted-foreground"
                  width={50}
                />
                <Tooltip
                  wrapperClassName="chart-tooltip"
                  labelFormatter={(value) => formatDateTime(String(value), { timeZone: timezone })}
                  formatter={(value, name) => [formatBandwidth(typeof value === "number" ? value : Number(value)), name]}
                />
                {!compact && <Legend />}
                <Area
                  type="monotone"
                  isAnimationActive={false}
                  dataKey="bandwidthInBits"
                  stroke="#06b6d4"
                  strokeWidth={2}
                  fill="url(#bandwidthInGrad)"
                  name={t('devicePerformanceGraphs.metrics.download')}
                />
                <Area
                  type="monotone"
                  isAnimationActive={false}
                  dataKey="bandwidthOutBits"
                  stroke="#f97316"
                  strokeWidth={2}
                  fill="url(#bandwidthOutGrad)"
                  name={t('devicePerformanceGraphs.metrics.upload')}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>

          {!compact && latest && (
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <div className="rounded-md border p-4">
                <div className="flex items-center gap-2">
                  <ArrowDown className="h-3.5 w-3.5 text-cyan-500" />
                  <span className="text-sm font-medium">{t('devicePerformanceGraphs.latest.download')}</span>
                </div>
                <div className="mt-1 text-2xl font-bold">{formatBandwidth(latest.bandwidthInBits)}</div>
              </div>
              <div className="rounded-md border p-4">
                <div className="flex items-center gap-2">
                  <ArrowUp className="h-3.5 w-3.5 text-orange-500" />
                  <span className="text-sm font-medium">{t('devicePerformanceGraphs.latest.upload')}</span>
                </div>
                <div className="mt-1 text-2xl font-bold">{formatBandwidth(latest.bandwidthOutBits)}</div>
              </div>
            </div>
          )}
        </>
      )}

      {/* Disk Activity Chart */}
      {hasDiskActivity && (
        <>
          <div className={compact ? 'mt-4' : 'mt-8'}>
            <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">{t('devicePerformanceGraphs.diskActivity')}</h3>
          </div>
          <div className={compact ? 'mt-2 h-40' : 'mt-3 h-64'}>
            <ResponsiveContainer width={chartWidth} height="100%">
              <AreaChart data={data} onClick={handleChartClick}>
                <defs>
                  <linearGradient id="diskReadGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#16a34a" stopOpacity={0.3} />
                    <stop offset="95%" stopColor="#16a34a" stopOpacity={0} />
                  </linearGradient>
                  <linearGradient id="diskWriteGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#0ea5e9" stopOpacity={0.3} />
                    <stop offset="95%" stopColor="#0ea5e9" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" className="stroke-muted" />
                <XAxis
                  dataKey="timestamp"
                  tickFormatter={(value) => formatTimestamp(value, timeRange, timezone)}
                  tick={{ fontSize: 12 }}
                  className="text-muted-foreground"
                  interval="preserveStartEnd"
                />
                <YAxis
                  domain={diskActivityDomain}
                  tick={{ fontSize: 12 }}
                  tickFormatter={formatBandwidthTick}
                  className="text-muted-foreground"
                  width={50}
                />
                <Tooltip
                  wrapperClassName="chart-tooltip"
                  labelFormatter={(value) => formatDateTime(String(value), { timeZone: timezone })}
                  formatter={(value, name) => [formatBytesPerSec(typeof value === "number" ? value : Number(value)), name]}
                />
                {!compact && <Legend />}
                <Area
                  type="monotone"
                  isAnimationActive={false}
                  dataKey="diskReadBps"
                  stroke="#16a34a"
                  strokeWidth={2}
                  fill="url(#diskReadGrad)"
                  name={t('devicePerformanceGraphs.metrics.readThroughput')}
                />
                <Area
                  type="monotone"
                  isAnimationActive={false}
                  dataKey="diskWriteBps"
                  stroke="#0ea5e9"
                  strokeWidth={2}
                  fill="url(#diskWriteGrad)"
                  name={t('devicePerformanceGraphs.metrics.writeThroughput')}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>

          {!compact && latest && (
            <div className="mt-4 grid gap-4 sm:grid-cols-4">
              <div className="rounded-md border p-4">
                <div className="flex items-center gap-2">
                  <HardDrive className="h-3.5 w-3.5 text-emerald-600" />
                  <span className="text-sm font-medium">{t('devicePerformanceGraphs.metrics.readThroughput')}</span>
                </div>
                <div className="mt-1 text-2xl font-bold">{formatBytesPerSec(latest.diskReadBps)}</div>
              </div>
              <div className="rounded-md border p-4">
                <div className="flex items-center gap-2">
                  <HardDrive className="h-3.5 w-3.5 text-sky-600" />
                  <span className="text-sm font-medium">{t('devicePerformanceGraphs.metrics.writeThroughput')}</span>
                </div>
                <div className="mt-1 text-2xl font-bold">{formatBytesPerSec(latest.diskWriteBps)}</div>
              </div>
              <div className="rounded-md border p-4">
                <div className="text-xs text-muted-foreground">{t('devicePerformanceGraphs.latest.readOps')}</div>
                <div className="mt-1 text-2xl font-bold">{Math.round(latest.diskReadOps)}</div>
              </div>
              <div className="rounded-md border p-4">
                <div className="text-xs text-muted-foreground">{t('devicePerformanceGraphs.latest.writeOps')}</div>
                <div className="mt-1 text-2xl font-bold">{Math.round(latest.diskWriteOps)}</div>
              </div>
            </div>
          )}
        </>
      )}
        </>
      )}

      {drilldownAt && (
        <ProcessDrilldownPanel deviceId={deviceId} at={drilldownAt} onClose={() => setDrilldownAt(null)} />
      )}
    </div>
  );
}
