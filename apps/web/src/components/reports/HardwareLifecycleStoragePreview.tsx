import { useTranslation } from 'react-i18next';
import {
  formatStorageDay,
  storageFullDateLabel,
  type HardwareLifecycleStorageRow,
  type HardwareLifecycleStorageSection,
} from '@breeze/shared';
import { cn } from '@/lib/utils';
import { formatStorage, formatStoragePace } from '@/components/devices/storage/storageSize';

type Props = {
  storage: HardwareLifecycleStorageSection;
  /** The run's own generated day (UTC, YYYY-MM-DD); every relative label counts from it, never the clock. */
  today: string;
};

function StorageRow({ row, today }: { row: HardwareLifecycleStorageRow; today: string }) {
  const { t } = useTranslation('reports');
  return (
    <li data-testid="lifecycle-storage-row">
      <a
        href={`/devices/${row.deviceId}#performance/storage`}
        className="block min-w-0 rounded-md px-3 py-2 hover:bg-muted"
      >
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="min-w-0 break-words font-medium">{row.deviceName}</span>
          {row.site && <span className="min-w-0 break-words text-xs text-muted-foreground">{row.site}</span>}
          <span className="ml-auto whitespace-nowrap text-sm font-medium text-destructive">
            {t('reports.reportPreview.lifecycle.storage.full', { when: storageFullDateLabel(row.projectedFullOn, today) })}
          </span>
        </div>
        <p className="mt-1 truncate text-xs text-muted-foreground" title={row.mountPoint}>
          {t('reports.reportPreview.lifecycle.storage.drive', { drive: row.mountPoint })}
        </p>
        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span>
            {t('reports.reportPreview.lifecycle.storage.inUse', {
              used: formatStorage(row.inUseBytes),
              total: formatStorage(row.totalBytes),
            })}
          </span>
          <span>{t('reports.reportPreview.lifecycle.storage.growth', { pace: formatStoragePace(row.paceBytesPerDay) })}</span>
          {row.estimated && (
            <span
              data-testid="lifecycle-storage-estimated"
              className="rounded border px-1.5 text-foreground"
              title={t('reports.reportPreview.lifecycle.storage.estimatedNote')}
            >
              {t('reports.reportPreview.lifecycle.storage.estimated')}
            </span>
          )}
        </div>
      </a>
    </li>
  );
}

/**
 * The Storage block of the Hardware Lifecycle preview (disk space over time,
 * #13090): counts for the three lists and the drives due within 90 days, from the run's
 * own `summary.storage`. The caller mounts it only when the run carries that
 * block, so a run stored before the section existed draws nothing.
 */
export default function HardwareLifecycleStoragePreview({ storage, today }: Props) {
  const { t } = useTranslation('reports');
  const title = <h4 className="text-sm font-semibold">{t('reports.reportPreview.lifecycle.storage.title')}</h4>;

  if (storage.forecastsComputedFor === null) {
    return (
      <section className="space-y-2 rounded-lg border bg-card p-4" data-testid="lifecycle-storage">
        {title}
        <p className="text-sm text-muted-foreground">{t('reports.reportPreview.lifecycle.storage.notAvailable')}</p>
      </section>
    );
  }

  const tiles = [
    { key: 'within90', label: t('reports.reportPreview.lifecycle.storage.within90'), value: storage.totals.within90, tone: storage.totals.within90 > 0 ? 'text-destructive' : '' },
    { key: 'within180', label: t('reports.reportPreview.lifecycle.storage.within180'), value: storage.totals.within180, tone: storage.totals.within180 > 0 ? 'text-warning' : '' },
    { key: 'gathering', label: t('reports.reportPreview.lifecycle.storage.gathering'), value: storage.gatheringCount, tone: 'text-muted-foreground' },
  ];
  // Same rule as the PDF: said whenever nothing is due within 180 days, even
  // when some drives are still growing slowly.
  const nothingProjected = storage.totals.within90 === 0 && storage.totals.within180 === 0;
  const more = storage.totals.within90 - storage.within90.length;

  return (
    <section className="min-w-0 space-y-3" data-testid="lifecycle-storage">
      <div>
        {title}
        <p className="text-sm text-muted-foreground">
          {t('reports.reportPreview.lifecycle.storage.asOf', { date: formatStorageDay(storage.forecastsComputedFor) })}
        </p>
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        {tiles.map((tile) => (
          <div key={tile.key} className="rounded-lg border bg-card p-4" data-testid={`lifecycle-storage-tile-${tile.key}`}>
            <p className="text-sm text-muted-foreground">{tile.label}</p>
            <p className={cn('text-2xl font-bold tabular-nums mt-1', tile.tone)}>{tile.value}</p>
          </div>
        ))}
      </div>
      {nothingProjected && (
        <p className="rounded-lg border bg-card p-4 text-sm text-muted-foreground">
          {t('reports.reportPreview.lifecycle.storage.nothingProjected')}
        </p>
      )}
      {storage.within90.length > 0 && (
        <div className="min-w-0 rounded-lg border bg-card p-4">
          <h5 className="text-sm font-medium mb-2">{t('reports.reportPreview.lifecycle.storage.within90')}</h5>
          <ul className="min-w-0 divide-y">
            {storage.within90.map((row) => (
              <StorageRow key={row.volumeId} row={row} today={today} />
            ))}
          </ul>
          {more > 0 && (
            <p className="mt-2 text-sm text-muted-foreground">{t('reports.reportPreview.lifecycle.storage.more', { count: more })}</p>
          )}
        </div>
      )}
    </section>
  );
}
