import { ProtectedRestorePoint } from './ProtectedRestorePoint';
import { useEffect, useId, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';
import { formatNumber } from '@/lib/i18n/format';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatSeedFiles } from './backupDashboardHelpers';
import SnapshotIntegrityBadge, { isUnverifiedSnapshotStatus } from './SnapshotIntegrityBadge';
import { ShowMoreSnapshots, snapshotTitle, useShownSnapshots } from './snapshotCards';
import '../../lib/i18n';

type SeriesPoint = {
  id: string;
  baseSnapshotDbId: string | null;
  outstandingFiles: number | null;
  filesCoveredOnly?: number | null;
  filesCovered?: number | null;
  filesInventoried?: number | null;
  inventoryComplete?: boolean;
};

type SnapshotRef = Pick<RestoreSnapshot, 'id' | 'deviceId'>;

async function currentPoint(snapshot: SnapshotRef, signal: AbortSignal) {
  if (!snapshot.deviceId) return;
  const response = await fetchWithAuth(`/backup/seed-series?deviceId=${encodeURIComponent(snapshot.deviceId)}`, { signal });
  if (!response.ok) throw new Error('Series unavailable');
  const { data }: { data: SeriesPoint[] } = await response.json();
  return data.find(point => point.baseSnapshotDbId === snapshot.id);
}

type FolderResult = { pendingRoots: string[]; pendingRootsTruncated: boolean };

function PendingFolders({ snapshot, seriesId }: { snapshot: SnapshotRef; seriesId: string }) {
  const { t } = useTranslation('backup');
  const panel = useId();
  const { id, deviceId } = snapshot;
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<FolderResult | 'error' | 'limited' | 'conflict' | 'segmented'>();
  useEffect(() => {
    if (!open || result) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      const response = await fetchWithAuth(`/backup/seed-series/${seriesId}/outstanding`, { signal });
      if (response.status === 409) return 'conflict' as const;
      if (response.status === 422) return 'segmented' as const;
      if (response.status === 429) return 'limited' as const;
      if (!response.ok) throw new Error('Folders unavailable');
      const body: FolderResult = await response.json();
      // The series may have advanced since selection. Never show another snapshot's folders.
      if (!Array.isArray(body.pendingRoots) || (await currentPoint({ id, deviceId }, signal))?.id !== seriesId) {
        throw new Error('Folders unavailable');
      }
      return body;
    }
    void load().then(value => {
      if (!signal.aborted) setResult(value);
    }).catch(() => {
      if (!signal.aborted) setResult('error');
    });
    return () => controller.abort();
  }, [open, result, seriesId, id, deviceId]);

  function status() {
    if (!result) return <p data-testid="seed-folders-loading">{t('seedRestore.loading')}</p>;
    if (result === 'conflict' || result === 'segmented') {
      return <p data-testid="seed-folders-refused">{result === 'conflict' ? t('seedSeries.conflict') : t('seedSeries.segmented')}</p>;
    }
    if (result === 'limited') return <p data-testid="seed-folders-limited">{t('seedSeries.limited')}</p>;
    if (result === 'error') return <p data-testid="seed-folders-error">{t('seedRestore.error')}</p>;
    if (result.pendingRootsTruncated) return <p data-testid="seed-folders-truncated">{t('seedSeries.incomplete')}</p>;
    if (!result.pendingRoots.length) return <p data-testid="seed-folders-empty">{t('seedRestore.empty')}</p>;
    return null;
  }

  const folders = typeof result === 'object' ? result.pendingRoots : [];
  return (
    <div className="mt-2 min-w-0">
      <button type="button" data-testid="seed-folders-toggle" aria-expanded={open} aria-controls={panel}
        className="rounded-md border px-3 py-2 text-sm font-medium hover:bg-accent"
        onClick={() => {
          if (result === 'limited' || result === 'error') setResult(undefined);
          setOpen(!open);
        }}>
        {t('seedRestore.folders')}
      </button>
      <div id={panel} hidden={!open}>
        <div role="status">{open && status()}</div>
        {(result === 'limited' || result === 'error') && (
          <button type="button" data-testid="seed-folders-retry"
            className="rounded-md border px-3 py-2 text-sm font-medium hover:bg-accent"
            onClick={() => setResult(undefined)}>
            {t('snapshotBrowser.tryAgain')}
          </button>
        )}
        {open && folders.length > 0 && (
          <ul data-testid="seed-folders-list" aria-label={t('seedRestore.folders')} tabIndex={0}
            className="max-h-48 overflow-auto">
            {folders.map((path, index) => (
              <li key={index} data-testid="seed-folder" className="break-all whitespace-pre-wrap">{path}</li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export function SeedRestoreNotice({ snapshot, refreshing = false }: { snapshot: SnapshotRef; refreshing?: boolean }) {
  const { id, deviceId } = snapshot;
  const { t } = useTranslation('backup');
  const [current, setPoint] = useState<SeriesPoint>();
  const point = current?.baseSnapshotDbId === id ? current : undefined;
  useEffect(() => {
    if (refreshing) return;
    const controller = new AbortController();
    const { signal } = controller;
    void currentPoint({ id, deviceId }, signal).then(value => {
      if (!signal.aborted) setPoint(value);
    }).catch(() => {
      // Optional details never determine whether a backup is complete.
      if (!signal.aborted) setPoint(undefined);
    });
    return () => controller.abort();
  }, [id, deviceId, refreshing]);

  return (
    <div data-testid="seed-restore-notice" className="rounded-md border border-warning/30 bg-warning/15 p-3 text-sm text-warning-ink">
      <div role="status">
        <strong>{t('seedRestore.partial')}</strong>
        <p>{t('seedRestore.selective')}</p>
      </div>
      {(point?.filesCoveredOnly != null || point?.filesCovered != null) && (
        <p data-testid="seed-restore-files">
          {t('seedSeries.files', { files: formatSeedFiles(point) })}
        </p>
      )}
      {point?.outstandingFiles != null && (
        <p data-testid="seed-restore-outstanding">
          {t('seedSeries.outstanding')} ({formatNumber(point.outstandingFiles)})
        </p>
      )}
      {point && <PendingFolders snapshot={snapshot} seriesId={point.id} />}
    </div>
  );
}

export type RestoreSnapshot = {
  seedProtectedSince?: string | null;
  coverageKind?: string | null;
  id: string;
  /** The backup job that made it. */
  jobId?: string | null;
  label: string | null;
  deviceId?: string | null;
  deviceName?: string | null;
  /** Absent on an older API. */
  deviceOsType?: string | null;
  size?: string;
  sizeBytes?: number | null;
  // /backup/snapshots carries no status (a snapshot row only exists once its
  // backup completed), so the card shows when it was captured instead (#6496).
  createdAt?: string | null;
  /** Integrity status from GET /backup/snapshots (absent on an older API). */
  integrityStatus?: string | null;
};

export type SnapshotDeviceGroup = {
  key: string;
  deviceName: string | null;
  snapshots: RestoreSnapshot[];
};

// A snapshot with no deviceId (an older API) still needs a group, and the
// <select> placeholder already owns the empty value.
const UNKNOWN_DEVICE_KEY = '__unknown_device__';

export function snapshotDeviceKey(snapshot: RestoreSnapshot): string {
  return snapshot.deviceId || UNKNOWN_DEVICE_KEY;
}

/**
 * Groups the org-wide snapshot list by source device, keeping the API's
 * newest-first order inside each group, so `group.snapshots[0]` is that
 * device's newest recovery point (#9627).
 */
export function groupSnapshotsByDevice(snapshots: RestoreSnapshot[]): SnapshotDeviceGroup[] {
  const groups = new Map<string, SnapshotDeviceGroup>();
  for (const snapshot of snapshots) {
    const key = snapshotDeviceKey(snapshot);
    let group = groups.get(key);
    if (!group) {
      group = { key, deviceName: snapshot.deviceName ?? null, snapshots: [] };
      groups.set(key, group);
    }
    group.deviceName ??= snapshot.deviceName ?? null;
    group.snapshots.push(snapshot);
  }
  return [...groups.values()].sort((a, b) =>
    (a.deviceName ?? '').localeCompare(b.deviceName ?? '') || a.key.localeCompare(b.key)
  );
}

type RestoreSnapshotStepProps = {
  groups: SnapshotDeviceGroup[];
  deviceKey: string | null;
  onDeviceChange: (key: string) => void;
  snapshotId: string;
  onSnapshotChange: (id: string) => void;
  formatBytes: (bytes?: number | null) => string;
  /** The snapshot the wizard was opened with is no longer in the list. */
  carriedSnapshotMissing?: boolean;
  /** The user has no second factor enrolled: flag unverified snapshots that will need one (#9629). */
  secondFactorMissing?: boolean;
};

/**
 * Step 1 of the restore wizard: pick the device first, then one of ITS
 * snapshots. The wizard never lists or preselects snapshots across devices —
 * a restore that silently lands on whichever server backed up last is the
 * failure this step exists to prevent (#9627).
 */
export default function RestoreSnapshotStep({
  groups,
  deviceKey,
  onDeviceChange,
  snapshotId,
  onSnapshotChange,
  formatBytes,
  carriedSnapshotMissing = false,
  secondFactorMissing = false,
}: RestoreSnapshotStepProps) {
  const { t } = useTranslation('backup');
  const deviceLabel = (group: SnapshotDeviceGroup) => group.deviceName || t('restoreWizard.unknownDevice');
  const activeGroup = deviceKey === null ? undefined : groups.find((group) => group.key === deviceKey);
  const { shown, total, showMore } = useShownSnapshots(activeGroup?.snapshots ?? [], snapshotId, activeGroup?.key ?? '');

  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-base font-semibold text-foreground">{t('restoreWizard.selectASnapshot')}</h3>
        <p className="text-sm text-muted-foreground">
          {t('restoreWizard.chooseTheRecoveryPointYouWantToRestore')} </p>
      </div>
      {carriedSnapshotMissing ? (
        <div
          data-testid="restore-carried-snapshot-missing"
          role="status"
          className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-ink"
        >
          {t('restoreWizard.carriedSnapshotUnavailable')}
        </div>
      ) : null}
      {groups.length === 0 ? (
        <div className="rounded-md border border-dashed bg-muted/30 p-4 text-sm text-muted-foreground">
          {t('restoreWizard.noSnapshotsAvailable')} </div>
      ) : (
        <>
          <div className="space-y-2">
            <label htmlFor="restore-device-select" className="block text-xs font-medium text-muted-foreground">
              {t('restoreWizard.device')}
            </label>
            <select
              id="restore-device-select"
              data-testid="restore-device-select"
              value={activeGroup?.key ?? ''}
              onChange={(event) => {
                if (event.target.value) onDeviceChange(event.target.value);
              }}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm md:max-w-md"
            >
              <option value="" disabled>
                {t('restoreWizard.selectADevice')}
              </option>
              {groups.map((group) => (
                <option key={group.key} value={group.key}>
                  {t('restoreWizard.deviceOption', { device: deviceLabel(group), count: group.snapshots.length })}
                </option>
              ))}
            </select>
          </div>
          {!activeGroup ? (
            <div
              data-testid="restore-device-required"
              className="rounded-md border border-dashed bg-muted/30 p-4 text-sm text-muted-foreground"
            >
              {t('restoreWizard.chooseTheDeviceToRestore')}
            </div>
          ) : (
            <>
            <div className="grid gap-4 md:grid-cols-3">
              {shown.map((snapshot) => (
                <button
                  type="button"
                  key={snapshot.id}
                  data-testid="restore-snapshot"
                  aria-pressed={snapshotId === snapshot.id}
                  onClick={() => onSnapshotChange(snapshot.id)}
                  className={cn(
                    'rounded-lg border p-4 text-left',
                    snapshotId === snapshot.id
                      ? 'border-primary bg-primary/5'
                      : 'border-muted bg-muted/20'
                  )}
                >
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>
                      {typeof snapshot.sizeBytes === 'number'
                        ? formatBytes(snapshot.sizeBytes)
                        : snapshot.size ?? '--'}
                    </span>
                    {snapshot.label && snapshot.createdAt ? (
                      <span>
                        {formatDateTime(snapshot.createdAt, { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' })}
                      </span>
                    ) : null}
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-sm font-semibold text-foreground">
                    {snapshotTitle(snapshot)}
                    {snapshot.coverageKind === 'seed_checkpoint' && (
                      <span data-testid="seed-restore-label" className="text-xs text-warning-ink">{t('seedRestore.partial')}</span>
                    )}
                    <SnapshotIntegrityBadge status={snapshot.integrityStatus} />
                    {secondFactorMissing && isUnverifiedSnapshotStatus(snapshot.integrityStatus) ? (
                      <span data-testid="snapshot-second-factor-hint" className="text-xs font-medium text-warning-ink">
                        {t('restoreWizard.snapshotNeedsSecondFactor')}
                      </span>
                    ) : null}
                  </div>
                  {snapshot.seedProtectedSince && <ProtectedRestorePoint since={snapshot.seedProtectedSince} />}
                  {snapshot.deviceName ? (
                    <div className="mt-1 text-xs text-muted-foreground">{snapshot.deviceName}</div>
                  ) : null}
                </button>
              ))}
            </div>
            <ShowMoreSnapshots shown={shown.length} total={total} onMore={showMore} />
            </>
          )}
        </>
      )}
    </div>
  );
}
