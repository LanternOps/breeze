import { useMemo } from 'react';
import { HardDrive } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useChartWidth } from '@/hooks/usePrinting';
import type { YAxisTickContentProps } from 'recharts';
import type { DeviceVolumeHistory } from '@breeze/shared';
import { formatStorage } from './storageSize';
import { formatNumber } from '@/lib/i18n/format';
import {
  buildChartRows,
  forecastSentence,
  formatDay,
  formatTimeTick,
  timeAxisTicks,
  volumeNow,
  yAxisWidth,
  type ForecastSentence,
} from './storageCardModel';

// Colours follow DevicePerformanceGraphs: the disk series there is purple.
// Recorded usage is solid, estimated (pre-recording) usage faint and dotted,
// the projection dashed, and capacity a grey step line so a resize shows.
const USED_COLOR = '#a855f7';
const CAPACITY_COLOR = '#64748b';

type Props = {
  volume: DeviceVolumeHistory;
  all: readonly DeviceVolumeHistory[];
  today: string;
};

function useForecastText(sentence: ForecastSentence): string {
  const { t } = useTranslation('devices');
  const v = sentence.values;
  // One literal key per kind: keyUsage.test.ts rejects computed keys.
  switch (sentence.kind) {
    case 'growing':
      return t('deviceStorageCard.growing', v);
    case 'growingRange':
      return t('deviceStorageCard.growingRange', v);
    case 'growingEarliest':
      return t('deviceStorageCard.growingEarliest', v);
    case 'fullNow':
      return t('deviceStorageCard.fullNow', v);
    case 'variable':
      return t('deviceStorageCard.variable');
    case 'variableEarliest':
      return t('deviceStorageCard.variableEarliest', v);
    case 'stable':
      return t('deviceStorageCard.stable', v);
    case 'stableNoChange':
      return t('deviceStorageCard.stableNoChange');
    case 'stale':
      return t('deviceStorageCard.stale', v);
    case 'insufficientDays':
      return t('deviceStorageCard.insufficientDays', { since: v.since, count: Number(v.count) });
    case 'insufficientWeeks':
      return t('deviceStorageCard.insufficientWeeks', { since: v.since, count: Number(v.count) });
    case 'sharesCapacity':
      return t('deviceStorageCard.sharesCapacity', v);
    case 'sharesCapacityUnknown':
      return t('deviceStorageCard.sharesCapacityUnknown');
  }
}

function formatGb(value: unknown): string {
  return `${formatNumber(Number(value), { maximumFractionDigits: 1 })} GB`;
}

export default function StorageVolumeBlock({ volume, all, today }: Props) {
  const { t } = useTranslation('devices');
  const chartWidth = useChartWidth();
  const now = volumeNow(volume);
  const forecast = volume.forecast;
  const forecastText = useForecastText(forecastSentence(volume, all, today));
  const rows = useMemo(() => buildChartRows(volume, today), [volume, today]);

  const hasEstimated = volume.series.some((p) => p.estimated);
  const hasProjection = rows.some((r) => r.projectionGb !== undefined);
  const recordedCount = rows.filter((r) => r.usedGb !== undefined).length;
  // Estimated points with no known capacity have nothing to draw; say so rather than show empty axes.
  const plottable = rows.some((r) => r.usedGb !== undefined || r.estimatedGb !== undefined);
  const usedPercent = now && now.capacityBytes > 0 ? Math.min(100, (now.inUseBytes / now.capacityBytes) * 100) : null;

  const xs = rows.map((r) => r.x);
  const timeAxis = rows.length > 0 ? timeAxisTicks(Math.min(...xs), Math.max(...xs)) : { unit: 'day' as const, ticks: [] };
  const maxGb = Math.max(
    0,
    ...rows.flatMap((r) => [r.usedGb, r.capacityGb, r.estimatedGb, r.projectionGb].filter((v): v is number => v !== undefined)),
  );

  return (
    <div
      data-testid="device-storage-volume"
      data-volume-key={volume.volumeKey}
      className="space-y-2 border-t pt-4 first:border-t-0 first:pt-0"
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-2 text-sm">
          <HardDrive className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="truncate font-medium">{volume.mountPoint}</span>
          <span className="text-muted-foreground">
            {[volume.fsType, now ? formatStorage(now.capacityBytes) : null].filter(Boolean).join(' · ')}
          </span>
        </div>
        {now && usedPercent !== null && (
          <div className="flex items-center gap-3 text-sm">
            <div className="h-2 w-32 overflow-hidden rounded-full bg-muted" aria-hidden="true">
              {/* Figures from a past recorded day, not a current report: neutral, not the accent. */}
              <div
                data-testid="device-storage-usage-bar"
                data-muted={now.asOf !== null}
                className={`h-full rounded-full ${now.asOf !== null ? 'bg-muted-foreground/50' : ''}`}
                style={{ width: `${usedPercent}%`, backgroundColor: now.asOf !== null ? undefined : USED_COLOR }}
              />
            </div>
            <span data-testid="device-storage-usage" className="whitespace-nowrap text-muted-foreground">
              {now.asOf !== null
                ? t('deviceStorageCard.usedFreeAsOf', {
                  used: formatStorage(now.inUseBytes),
                  free: formatStorage(Math.max(0, now.capacityBytes - now.inUseBytes)),
                  date: formatDay(now.asOf),
                })
                : t('deviceStorageCard.usedFree', {
                  used: formatStorage(now.inUseBytes),
                  free: formatStorage(Math.max(0, now.capacityBytes - now.inUseBytes)),
                })}
            </span>
          </div>
        )}
      </div>

      <p data-testid="device-storage-forecast" className="text-sm">
        <span>{forecastText}</span>
        {forecast?.usesEstimatedHistory && (
          <>
            <span aria-hidden="true"> · </span>
            <span className="text-muted-foreground">{t('deviceStorageCard.estimatedForecast')}</span>
          </>
        )}
      </p>

      {forecast && typeof forecast.needBytes1y === 'number' && typeof forecast.needBytes3y === 'number' && (
        <p data-testid="device-storage-need" className="text-sm text-muted-foreground">
          {t('deviceStorageCard.need', {
            need1y: formatStorage(forecast.needBytes1y),
            need3y: formatStorage(forecast.needBytes3y),
          })}
        </p>
      )}

      {!plottable ? (
        <p className="rounded-md border border-dashed px-3 py-6 text-center text-sm text-muted-foreground">
          {t('deviceStorageCard.noDataInRange')}
        </p>
      ) : (
        <div data-testid="device-storage-chart" className="h-56">
          <ResponsiveContainer width={chartWidth} height="100%">
            <LineChart data={rows}>
              <CartesianGrid strokeDasharray="3 3" className="stroke-muted" />
              <XAxis
                dataKey="x"
                type="number"
                scale="time"
                domain={['dataMin', 'dataMax']}
                ticks={timeAxis.ticks}
                tickFormatter={(value) => formatTimeTick(Number(value), timeAxis.unit)}
                tick={{ fontSize: 12 }}
                className="text-muted-foreground"
              />
              <YAxis
                domain={[0, 'auto']}
                tickFormatter={formatGb}
                // A plain <text>: recharts' default tick wraps "1,000 GB" onto two lines and clips it at the top.
                tick={({ x, y, payload }: YAxisTickContentProps) => (
                  <text x={x} y={y} dy={4} textAnchor="end" fontSize={12} className="fill-muted-foreground">
                    {formatGb(payload.value)}
                  </text>
                )}
                className="text-muted-foreground"
                width={yAxisWidth(maxGb)}
              />
              <Tooltip
                wrapperClassName="chart-tooltip"
                labelFormatter={(value) => formatDay(new Date(Number(value)).toISOString().slice(0, 10))}
                formatter={(value, name) => [formatGb(value), name]}
              />
              <Legend />
              <Line
                isAnimationActive={false}
                type="stepAfter"
                dataKey="capacityGb"
                name={t('deviceStorageCard.legendCapacity')}
                stroke={CAPACITY_COLOR}
                strokeWidth={1.5}
                dot={false}
                connectNulls={false}
              />
              <Line
                isAnimationActive={false}
                type="monotone"
                dataKey="usedGb"
                name={t('deviceStorageCard.legendUsed')}
                stroke={USED_COLOR}
                strokeWidth={2}
                dot={recordedCount === 1}
                connectNulls={false}
              />
              {hasEstimated && (
                <Line
                  isAnimationActive={false}
                  type="monotone"
                  dataKey="estimatedGb"
                  name={t('deviceStorageCard.legendEstimated')}
                  stroke={USED_COLOR}
                  strokeOpacity={0.5}
                  strokeWidth={2}
                  strokeDasharray="2 3"
                  dot={false}
                  connectNulls={false}
                />
              )}
              {hasProjection && (
                <Line
                  isAnimationActive={false}
                  type="linear"
                  dataKey="projectionGb"
                  name={t('deviceStorageCard.legendProjection')}
                  stroke={USED_COLOR}
                  strokeWidth={2}
                  strokeDasharray="6 4"
                  dot={false}
                  connectNulls={false}
                />
              )}
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}

      {hasEstimated && (
        <p data-testid="device-storage-estimated-note" className="text-xs text-muted-foreground">
          {t('deviceStorageCard.estimatedNote', { date: formatDay(volume.firstRecordedOn) })}
        </p>
      )}
    </div>
  );
}
