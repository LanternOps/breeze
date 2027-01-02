import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { AlertCircle, FolderOpen, HardDrive, Loader2, RefreshCw, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { osRootScanPath } from '@breeze/shared';
import { showToast } from '@/components/shared/Toast';
import { ActionError, runAction } from '@/lib/runAction';
import { fetchWithAuth } from '@/stores/auth';
import { CHIP_TONE } from '../shared/chipTones';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { usePermissions } from '../../lib/permissions';
import '../../lib/i18n';
import type { OSType } from './deviceTypes';
import VolumePicker from './filesystem/VolumePicker';
import { useFilesystemVolumes } from './filesystem/useFilesystemVolumes';
import { useFilesystemSnapshot } from './filesystem/useFilesystemSnapshot';
import { CommandPollAbortedError, useCommandPoll } from './filesystem/useCommandPoll';
import { nextScanOf, NextScanLine, partialCounts, PictureLine, RunningScanText, type RunningScan } from './filesystem/ScanCoverage';
import { PermissionsRegion } from '../shared/states/PermissionsRegion';
import SnapshotPanels from './filesystem/SnapshotPanels';
import CleanupPanel from './filesystem/CleanupPanel';
import SystemCleanupPanel from './filesystem/SystemCleanupPanel';
import CleanupRunHistory from './filesystem/CleanupRunHistory';
import type { FilesystemCleanupPreview } from './filesystem/filesystemTabUtils';

/**
 * Disk Cleanup tab (spec §8).
 *
 * This file used to be 958 lines and stopped at a preview: the Execute that
 * finished the job lived in File Manager, re-derived its own candidates, and
 * posted no `cleanupRunId`. It is now a composer over `./filesystem/` —
 * volume picker (W02) → scan controls → snapshot panels → cleanup panel →
 * system cleanup panel → run history — and every piece is independently tested.
 */

type DeviceFilesystemTabProps = {
  deviceId: string;
  osType: OSType;
  deviceStatus?: 'online' | 'offline' | 'maintenance' | 'decommissioned' | 'quarantined' | 'updating' | 'pending';
  onOpenFiles?: () => void;
};

const SCAN_TIMEOUT_SECONDS = 300;

export default function DeviceFilesystemTab({
  deviceId,
  osType,
  deviceStatus,
  onOpenFiles,
}: DeviceFilesystemTabProps) {
  const { t } = useTranslation('devices');
  // Analyze now, the file cleanup with its preview, the native cleaners and the
  // file manager need devices.execute on the API; the recorded snapshot here
  // needs only read.
  const { can, permissions } = usePermissions();
  const canReachDevice = can('devices', 'execute');
  const isOffline = deviceStatus != null && deviceStatus !== 'online';
  const offlineTitle = isOffline ? t('deviceFilesystemTab.deviceIsOfflineScansRequireAConnectedAgent') : undefined;
  const volumes = useFilesystemVolumes(deviceId);
  // W02's hook is stateless about selection, so the composer owns it — the
  // same shape W02's own mount used before the split.
  const [selectedScanPath, setSelectedScanPath] = useState<string>(() => osRootScanPath(osType));
  useEffect(() => {
    if (volumes.volumes.length === 0) return;
    if (volumes.volumes.some((volume) => volume.scanPath === selectedScanPath)) return;
    const osVolume = volumes.volumes.find((volume) => volume.isOsRoot) ?? volumes.volumes[0]!;
    setSelectedScanPath(osVolume.scanPath);
  }, [volumes.volumes, selectedScanPath]);
  const selectedVolume = volumes.volumes.find((volume) => volume.scanPath === selectedScanPath) ?? null;
  const scanPath = selectedScanPath;
  const volumeName = selectedVolume?.mountPoint ?? scanPath;
  const nextScan = nextScanOf(selectedVolume);
  const hasCheckpoint = selectedVolume?.scanState?.hasCheckpoint ?? null;
  const nextScanId = useId();
  const selectedScanPathRef = useRef(scanPath);
  selectedScanPathRef.current = scanPath;
  const snapshotState = useFilesystemSnapshot(deviceId, scanPath);
  const scanPoll = useCommandPoll(deviceId);

  const [busy, setBusy] = useState<'scan' | 'preview' | 'refresh' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [preview, setPreview] = useState<FilesystemCleanupPreview | null>(null);
  const [historyToken, setHistoryToken] = useState(0);
  const [runningScan, setRunningScan] = useState<RunningScan | null>(null);
  // A unique scope also rejects C: → D: → C: continuations from the first scan.
  const scopeRef = useRef<object | null>(null);
  useEffect(() => {
    scopeRef.current = {};
    setPreview(null);
    setBusy(null);
    setActionError(null);
    scanPoll.reset();
    return () => { scopeRef.current = null; scanPoll.reset(); };
  }, [deviceId, scanPath, scanPoll.reset]);

  const runAnalyze = useCallback(async (whole: boolean) => {
    if (!scanPath) return;
    const scope = scopeRef.current;
    const isCurrent = () => scope !== null && scopeRef.current === scope;
    setBusy('scan');
    setActionError(null);
    setRunningScan(null);
    scanPoll.reset();
    try {
      const started = await runAction<RunningScan & { commandId: string }>({
        request: () => fetchWithAuth(`/devices/${deviceId}/filesystem/scan`, {
          method: 'POST',
          body: JSON.stringify({
            path: scanPath,
            // Left out, the API decides; it can then read only some folders.
            ...(whole ? { strategy: 'baseline' } : {}),
            maxDepth: 32,
            topFiles: 50,
            topDirs: 30,
            maxEntries: 10_000_000,
            workers: 6,
            timeoutSeconds: SCAN_TIMEOUT_SECONDS,
          }),
        }),
        errorFallback: t('deviceFilesystemTab.filesystemScanFailed'),
        parseSuccess: (body) => {
          const data = (body as { data?: RunningScan & { commandId?: unknown } })?.data;
          const commandId = data?.commandId;
          if (typeof commandId !== 'string' || !commandId) throw new Error('missing commandId');
          return { ...data, commandId };
        },
      });

      if (!isCurrent()) return;
      setRunningScan(started);
      await scanPoll.poll(started.commandId, Math.max(120_000, (SCAN_TIMEOUT_SECONDS + 90) * 1000));
      if (!isCurrent()) return;
      // Issue #6376: Analyze Now toasted on failure only, so a completed scan
      // was indistinguishable from one that silently did nothing. The toast
      // fires here, the moment the poll confirms the scan finished, and NOT
      // after the two reloads below: both hooks swallow their own fetch
      // errors and resolve regardless, so a toast placed after them would
      // claim success while the refresh banner reported a failure. This
      // placement keeps the claim to what was actually established.
      // One scan at a time for each device: the one that ran can be of another disk.
      const scanned = started.inFlight && started.scanPath && started.scanPath !== (started.requestedScanPath ?? scanPath) ? started.scanPath : null;
      showToast(scanned
        ? { type: 'warning', message: t('deviceFilesystemTab.coverage.otherFinished', { volume: scanned, chosen: volumeName }) }
        : { type: 'success', message: t('deviceFilesystemTab.filesystemScanFinished') });
      setPreview(null);
      await snapshotState.reload({ silent: true });
      if (!isCurrent()) return;
      await volumes.reload();
      if (!isCurrent()) return;
      scanPoll.reset();
    } catch (err) {
      if (!isCurrent() || err instanceof CommandPollAbortedError) return;
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        const message = err instanceof Error ? err.message : t('deviceFilesystemTab.filesystemScanFailed');
        setActionError(message);
        showToast({ type: 'error', message });
      } else {
        setActionError(err.message);
      }
      scanPoll.reset();
    } finally {
      if (isCurrent()) setBusy(null);
    }
  }, [deviceId, scanPath, scanPoll, snapshotState, t, volumeName, volumes]);

  const runCleanupPreview = useCallback(async () => {
    if (!scanPath) return;
    const scope = scopeRef.current;
    const isCurrent = () => scope !== null && scopeRef.current === scope;
    setBusy('preview');
    setActionError(null);
    try {
      const data = await runAction<FilesystemCleanupPreview>({
        request: () => fetchWithAuth(`/devices/${deviceId}/filesystem/cleanup-preview`, {
          method: 'POST',
          body: JSON.stringify({ path: scanPath }),
        }),
        errorFallback: t('deviceFilesystemTab.cleanupPreviewFailed'),
        parseSuccess: (body) => (body as { data: FilesystemCleanupPreview }).data,
      });
      if (!isCurrent()) return;
      setPreview(data);
      setHistoryToken((value) => value + 1);
    } catch (err) {
      if (!isCurrent()) return;
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('deviceFilesystemTab.cleanupPreviewFailed') });
      }
      setActionError(
        err instanceof Error ? err.message : t('deviceFilesystemTab.cleanupPreviewFailed'),
      );
    } finally {
      if (isCurrent()) setBusy(null);
    }
  }, [deviceId, scanPath, t]);

  const refresh = useCallback(async () => {
    setBusy('refresh');
    setActionError(null);
    try {
      await Promise.all([snapshotState.reload({ silent: true }), volumes.reload()]);
      setHistoryToken((value) => value + 1);
    } finally {
      setBusy(null);
    }
  }, [snapshotState, volumes]);

  const onExecuted = useCallback((executedScanPath: string) => {
    if (executedScanPath !== selectedScanPathRef.current) return;
    // Keep the pinned preview mounted so CleanupPanel can display its result.
    setHistoryToken((value) => value + 1);
    void snapshotState.reload({ silent: true });
    void volumes.reload();
  }, [snapshotState, volumes]);

  const bannerError = actionError;

  /** In words what the state of the command says (`device_commands.status`). */
  const scanStateText = (status: string): string => {
    switch (status) {
      case 'pending': return t('deviceFilesystemTab.scanState.waiting');
      case 'completed': return t('deviceFilesystemTab.scanState.completed');
      case 'failed': return t('deviceFilesystemTab.scanState.failed');
      case 'cancelled': return t('deviceFilesystemTab.scanState.cancelled');
      case 'timeout': return t('deviceFilesystemTab.scanState.timeout');
      // `sent`: the device has it.
      default: return t('deviceFilesystemTab.scanState.running');
    }
  };

  return (
    <div className="space-y-6" data-testid="device-filesystem-tab">
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 data-testid="filesystem-heading" className="text-lg font-semibold">{t('deviceFilesystemTab.title')}</h3>
          <div className="flex flex-wrap items-center gap-2">
            {canReachDevice && (
              <button
                type="button"
                data-testid="filesystem-analyze-button"
                // What was said below the title holds, also if the disk changed since.
                onClick={() => { void runAnalyze(nextScan?.mode === 'baseline'); }}
                disabled={busy !== null || !scanPath || isOffline}
                title={offlineTitle}
                aria-describedby={nextScan ? nextScanId : undefined}
                className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
              >
                {busy === 'scan' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                {t('deviceFilesystemTab.analyzeNow')}
              </button>
            )}
            {canReachDevice && nextScan?.mode !== 'baseline' && (
              <button
                type="button"
                data-testid="filesystem-full-scan-button"
                onClick={() => { void runAnalyze(true); }}
                disabled={busy !== null || !scanPath || isOffline}
                title={offlineTitle}
                className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
              >
                <HardDrive className="h-3.5 w-3.5" aria-hidden="true" />
                {t('deviceFilesystemTab.coverage.fullScan')}
              </button>
            )}
            {canReachDevice && <button
              type="button"
              data-testid="filesystem-preview-button"
              onClick={() => { void runCleanupPreview(); }}
              disabled={busy !== null || !snapshotState.snapshot || isOffline}
              title={offlineTitle}
              className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
            >
              {busy === 'preview' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              {t('deviceFilesystemTab.cleanupPreview')}
            </button>}
            <button
              type="button"
              data-testid="filesystem-refresh"
              onClick={() => { void refresh(); }}
              disabled={busy !== null}
              className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${busy === 'refresh' ? 'animate-spin' : ''}`} />
              {t('deviceFilesystemTab.refresh')}
            </button>
            {onOpenFiles && canReachDevice && (
              <button
                type="button"
                data-testid="filesystem-open-files"
                onClick={() => onOpenFiles()}
                className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                {t('deviceFilesystemTab.openFileManager')}
              </button>
            )}
          </div>
        </div>

        <PermissionsRegion label={t('deviceFilesystemTab.title')} rows={1} size="sm" className={permissions ? undefined : 'mt-2'} testId="filesystem-permissions">
          {canReachDevice ? nextScan && <NextScanLine id={nextScanId} next={nextScan} volume={volumeName} /> : (
            <p data-testid="filesystem-needs-permission" className="mt-2 text-sm text-muted-foreground">
              {t('deviceFilesystemTab.needsPermission')}
            </p>
          )}
        </PermissionsRegion>

        <div className="mt-4">
          <VolumePicker
            volumes={volumes.volumes}
            selectedScanPath={selectedScanPath}
            onSelect={setSelectedScanPath}
            loading={volumes.loading && volumes.volumes.length === 0}
            error={volumes.error}
            onRetry={() => { void volumes.reload(); }}
          />
        </div>

        {bannerError && (
          <div
            data-testid="filesystem-error-banner"
            role="alert"
            className={`mt-4 rounded-md border px-3 py-2 text-sm ${CHIP_TONE.danger}`}
          >
            <div className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4" />
              <span>{bannerError}</span>
            </div>
          </div>
        )}

        {scanPoll.status && (
          <div
            data-testid="filesystem-scan-banner"
            role="status"
            className={`mt-4 rounded-md border px-3 py-2 text-sm ${CHIP_TONE.info}`}
          >
            <div className="flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>
                {scanStateText(scanPoll.status)}{' '}
                {runningScan && scanPoll.status !== 'completed' && <RunningScanText scan={runningScan} volume={volumeName} />}
              </span>
            </div>
          </div>
        )}

        {snapshotState.loading ? (
          <div className="mt-4 flex items-center justify-center py-8" data-testid="filesystem-loading">
            <div className="text-center">
              <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
              <p className="mt-3 text-sm text-muted-foreground">
                {t('deviceFilesystemTab.loadingDiskIntelligence')}
              </p>
            </div>
          </div>
        ) : snapshotState.snapshot ? (
          <div className="mt-4 space-y-4">
            <PictureLine
              snapshot={snapshotState.snapshot}
              hasCheckpoint={hasCheckpoint}
              volume={volumeName}
              lastFullScanAt={selectedVolume?.scanState?.lastBaselineCompletedAt ?? null}
            />
            <SnapshotPanels
              snapshot={{ ...snapshotState.snapshot, partial: partialCounts(snapshotState.snapshot, hasCheckpoint) }}
              thresholdEvents={snapshotState.thresholdEvents}
            />
          </div>
        ) : snapshotState.error ? (
          <div className="mt-4">
            <LoadErrorState
              error={snapshotState.error}
              onRetry={() => { void snapshotState.reload(); }}
              title={t('deviceFilesystemTab.failedToFetchFilesystemStatus')}
              size="sm"
              testId="filesystem-snapshot-error"
            />
          </div>
        ) : (
          <div
            data-testid="filesystem-empty-state"
            className="mt-4 rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground"
          >
            {canReachDevice ? t('deviceFilesystemTab.noFilesystemSnapshotYetRunAnalyze') : t('deviceFilesystemTab.noSnapshotYet')}
          </div>
        )}
      </div>

      {canReachDevice && (
        <CleanupPanel
          deviceId={deviceId}
          volumeLabel={selectedVolume?.mountPoint ?? scanPath}
          preview={preview}
          onExecuted={onExecuted}
        />
      )}

      {/* OS-native cleaners (Disk Cleanup v2 §8). A SECOND engine on the same
          surface: it is not path-scoped, so it deliberately sits below the
          volume-scoped panels and does not react to the volume chips. */}
      {canReachDevice && <SystemCleanupPanel key={deviceId} deviceId={deviceId} />}

      <CleanupRunHistory deviceId={deviceId} refreshToken={historyToken} />
    </div>
  );
}
