// What a scan of a volume covers: said before it starts, while it runs, and
// of the picture that it left. A scan of some folders replaces the picture of
// the whole volume, so none of the three may look like the other kind.
import { useTranslation } from 'react-i18next';
import { formatTimeAgo } from '@/lib/formatTime';
import '@/lib/i18n';
import type { FilesystemSnapshot } from './filesystemTabUtils';
import type { FilesystemVolume } from './useFilesystemVolumes';

/** `nextScan` of `GET /devices/:id/filesystem/volumes`; an older server does not send it. */
export interface NextScan {
  mode: 'baseline' | 'incremental';
  resumes: boolean;
  directories: number | null;
}

export const nextScanOf = (volume: FilesystemVolume | null): NextScan | null =>
  (volume as (FilesystemVolume & { nextScan?: NextScan }) | null)?.nextScan ?? null;

/** What the answer to `POST …/filesystem/scan` says about the scan that runs now. */
export interface RunningScan {
  scanMode?: string;
  scanPath?: string;
  /** The volume that was asked for; sent only with `inFlight`. */
  requestedScanPath?: string;
  /** A scan that was there already; it can be of another volume. */
  inFlight?: boolean;
}

export function NextScanLine({ id, next, volume }: { id: string; next: NextScan; volume: string }) {
  const { t } = useTranslation('devices');
  return (
    <p id={id} data-testid="filesystem-next-scan" className="mt-2 max-w-prose text-sm text-muted-foreground">
      {next.mode === 'incremental'
        ? t('deviceFilesystemTab.coverage.nextFolders', { count: next.directories ?? 0, volume })
        : t(/* i18n-dynamic */ next.resumes ? 'deviceFilesystemTab.coverage.nextResumes' : 'deviceFilesystemTab.coverage.nextWhole', { volume })}
    </p>
  );
}

export function RunningScanText({ scan, volume }: { scan: RunningScan; volume: string }) {
  const { t } = useTranslation('devices');
  if (scan.inFlight) return <>{t('deviceFilesystemTab.coverage.runningOther', { volume: scan.scanPath ?? volume })}</>;
  if (scan.scanMode === 'incremental') return <>{t('deviceFilesystemTab.coverage.runningFolders', { volume })}</>;
  if (scan.scanMode === 'baseline') return <>{t('deviceFilesystemTab.coverage.runningWhole', { volume })}</>;
  return null;
}

/**
 * Whether `partial` still says something about this picture. A full scan is made
 * in steps of some minutes, and the mark of a step that ran out of time stays
 * after the last one. `hasCheckpoint` is null when the state is not known.
 */
export function partialCounts(snapshot: FilesystemSnapshot, hasCheckpoint: boolean | null): boolean {
  if (!snapshot.partial) return false;
  if (snapshot.scanMode === 'incremental' || hasCheckpoint !== false) return true;
  // What lies too deep is never read by a later step; and a picture with steps
  // to come can be newer than the state that was read.
  return snapshot.reason === 'max depth reached' || (snapshot.reason ?? '').startsWith('checkpoint pending');
}

export function PictureLine({ snapshot, hasCheckpoint, volume, lastFullScanAt }: {
  snapshot: FilesystemSnapshot;
  hasCheckpoint: boolean | null;
  volume: string;
  lastFullScanAt: string | null;
}) {
  const { t } = useTranslation('devices');
  const values = { when: formatTimeAgo(snapshot.capturedAt), volume };
  const folders = snapshot.scanMode === 'incremental';
  // The agent sets `partial` when it stopped early, not when a folder refused it.
  const incomplete = partialCounts(snapshot, hasCheckpoint) || (snapshot.summary?.permissionDeniedCount ?? 0) > 0 || (snapshot.errors?.length ?? 0) > 0;
  return (
    <p
      data-testid="filesystem-picture"
      className={folders ? 'rounded-md border border-warning/30 bg-warning/15 px-3 py-2 text-sm text-warning-ink' : 'text-sm text-muted-foreground'}
    >
      {folders
        ? t('deviceFilesystemTab.coverage.pictureFolders', values)
        : hasCheckpoint
          ? t('deviceFilesystemTab.coverage.pictureSoFar', values)
          : incomplete
            ? t('deviceFilesystemTab.coverage.pictureIncomplete', values)
            : t(/* i18n-dynamic */ snapshot.scanMode === 'baseline' && !snapshot.partial ? 'deviceFilesystemTab.coverage.pictureWhole' : 'deviceFilesystemTab.coverage.pictureUnknown', values)}
      {folders && lastFullScanAt && <> {t('deviceFilesystemTab.coverage.lastFull', { when: formatTimeAgo(lastFullScanAt) })}</>}
    </p>
  );
}
