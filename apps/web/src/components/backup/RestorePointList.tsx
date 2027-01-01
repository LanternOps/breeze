import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { cn } from '@/lib/utils';
import { ObjectList, type ListColumn } from '../shared/list';
import { MissingValue } from '../shared/states/MissingValue';
import { formatBytes } from './backupDashboardHelpers';
import BackupPageLink from './BackupPageLink';
import { ProtectedRestorePoint } from './ProtectedRestorePoint';
import SnapshotIntegrityBadge, { snapshotIntegrityTone } from './SnapshotIntegrityBadge';
import { buildRestoreHash } from './restoreHash';
import { buildSnapshotHash } from './snapshotAddress';
import { isIncomplete } from './snapshotCoverage';
import '../../lib/i18n';

export type RestorePoint = {
  id: string;
  label: string | null;
  backupType?: string | null;
  createdAt: string;
  coverageKind?: string | null;
  integrityStatus?: string | null;
  sizeBytes?: number | null;
  seedProtectedSince?: string | null;
  expiresAt?: string | null;
  legalHold: boolean;
  isImmutable: boolean;
  immutabilityEnforcement?: 'application' | 'provider' | null;
};

const COLUMN_IDS = ['label', 'created', 'expires', 'size', 'integrity', 'protection'];

/** What the person may open for a restore point, by the permissions its routes ask for. */
type Opens = { mayBrowse: boolean; mayRestore: boolean };

/** The Restore tab restores files: a database or an application has its own way back. */
const restoresFiles = (point: RestorePoint): boolean => point.backupType !== 'database' && point.backupType !== 'application';

function protectionWords(t: TFunction, point: RestorePoint): string[] {
  const words: string[] = [];
  if (point.legalHold) words.push(t('deviceBackupTab.hold'));
  if (point.isImmutable) {
    words.push(point.immutabilityEnforcement === 'provider' ? t('deviceBackupTab.protectionWords.providerLock') : t('deviceBackupTab.protectionWords.appLock'));
  }
  return words.length > 0 ? words : [t('deviceBackupTab.standard')];
}

function columnsOf(
  t: TFunction,
  chosenId: string | null,
  onChoose: (id: string) => void,
  timezone: string | null | undefined,
  { mayBrowse, mayRestore }: Opens,
): ListColumn<RestorePoint>[] {
  const time = (iso: string) => formatDateTime(iso, {
    month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit',
    ...(timezone ? { timeZone: timezone, timeZoneName: 'short' as const } : {}),
  });
  const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) || null : null);
  // Several restore points of a device can carry one label.
  const named = (point: RestorePoint) => `${point.label ?? point.id}, ${time(point.createdAt)}`;
  const integrity = (point: RestorePoint) => {
    const tone = snapshotIntegrityTone(point.integrityStatus);
    return tone ? t(/* i18n-dynamic */ `snapshotIntegrityBadge.${tone}`) : null;
  };
  return [
    {
      id: 'label', label: t('deviceBackupTab.label'), sortKey: 'label', locked: true, card: 'title', exportValue: (point) => point.label ?? point.id,
      cell: (point) => (
        <>
          <button
            type="button"
            aria-pressed={point.id === chosenId}
            onClick={() => onChoose(point.id)}
            className={cn('break-all text-left text-primary hover:underline', point.id === chosenId ? 'font-semibold' : 'font-medium')}
          >
            {point.label ?? point.id}
          </button>
          {isIncomplete(point) && (
            <div data-testid="restore-point-incomplete" className="text-xs text-warning-ink">{t('seedRestore.partial')}</div>
          )}
          {/* In the name cell, which no width and no column choice takes away. */}
          {mayBrowse && (
            <div data-testid={`restore-point-links-${point.id}`} className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs">
              <BackupPageLink hash={buildSnapshotHash(point.id)} label={t('deviceBackupTab.browseFilesOf', { point: named(point) })}>
                {t('deviceBackupTab.browseFiles')}
              </BackupPageLink>
              {mayRestore && restoresFiles(point) && (
                <BackupPageLink hash={buildRestoreHash(point.id, [])} label={t('deviceBackupTab.restoreOf', { point: named(point) })}>
                  {t('deviceBackupTab.restore')}
                </BackupPageLink>
              )}
            </div>
          )}
        </>
      ),
    },
    { id: 'created', label: t('deviceBackupTab.created2'), sortKey: 'created', exportValue: (point) => ms(point.createdAt), cell: (point) => time(point.createdAt) },
    {
      id: 'expires', label: t('deviceBackupTab.expires2'), sortKey: 'expires', exportValue: (point) => (point.seedProtectedSince ? null : ms(point.expiresAt)),
      cell: (point) => (point.seedProtectedSince
        ? <ProtectedRestorePoint since={point.seedProtectedSince} timezone={timezone ?? undefined} />
        : point.expiresAt ? time(point.expiresAt) : <MissingValue reason="none" />),
    },
    {
      id: 'size', label: t('deviceBackupTab.size'), sortKey: 'size', align: 'right', exportValue: (point) => point.sizeBytes ?? null,
      cell: (point) => (point.sizeBytes == null ? <MissingValue reason="notReported" /> : formatBytes(point.sizeBytes, '-')),
    },
    { id: 'integrity', label: t('deviceBackupTab.integrity'), sortKey: 'integrity', exportValue: integrity, cell: (point) => <SnapshotIntegrityBadge status={point.integrityStatus} /> },
    {
      id: 'protection', label: t('deviceBackupTab.protection2'), sortKey: 'protection', exportValue: (point) => protectionWords(t, point).join(', '),
      cell: (point) => (
        <div className="flex flex-wrap items-center gap-1.5">
          {point.legalHold && (
            <span className="inline-flex items-center rounded-full bg-warning/15 px-2 py-0.5 text-xs font-medium text-warning-ink">{t('deviceBackupTab.hold')}</span>
          )}
          {point.isImmutable && (
            <span className="inline-flex items-center rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary-ink">
              {point.immutabilityEnforcement === 'provider' ? t('deviceBackupTab.protectionWords.providerLock') : t('deviceBackupTab.protectionWords.appLock')}
            </span>
          )}
          {!point.legalHold && !point.isImmutable && <span className="text-muted-foreground">{t('deviceBackupTab.standard')}</span>}
        </div>
      ),
    },
  ];
}

/** The restore points of one device; the page shows the chosen one above. */
export default function RestorePointList({ snapshots, chosenId, onChoose, timezone, mayBrowse, mayRestore }: {
  snapshots: RestorePoint[];
  chosenId: string | null;
  onChoose: (id: string) => void;
  timezone?: string | null;
} & Opens) {
  const { t } = useTranslation('backup');
  const columns = useMemo(() => columnsOf(t, chosenId, onChoose, timezone, { mayBrowse, mayRestore }), [t, chosenId, onChoose, timezone, mayBrowse, mayRestore]);
  return (
    <ObjectList<RestorePoint>
      listId="backup-device-restore-points"
      hashPrefix="points"
      label={t('deviceBackupTab.restorePoints')}
      object={t('deviceBackupTab.restorePointsObject')}
      columns={columns}
      defaultColumns={COLUMN_IDS}
      source={{ kind: 'static', rows: snapshots, whole: true }}
      getRowId={(point) => point.id}
      getRowLabel={(point) => point.label ?? point.id}
      rowSelection={false}
      testId="restore-points"
    />
  );
}
