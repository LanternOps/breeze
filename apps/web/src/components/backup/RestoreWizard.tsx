import { isPrivateRefusal } from './snapshotCoverage';
import { BackupErrorDetail } from './BackupErrorDetail';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Clock3,
  ClipboardList,
  FolderOpen,
  Loader2,
  MapPin,
  RefreshCw,
  RotateCcw,
  Server,
  XCircle
} from 'lucide-react';
import { isVolumeRootRestoreTarget, RESTORE_TARGET_PATH_MAX_LENGTH } from '@breeze/shared';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { formatBytes } from './backupDashboardHelpers';
import { ErrorState } from '../shared/states/ErrorState';
import { EntityLink } from '../shared/EntityLink';
import { useStableT } from '@/lib/i18n/useStableT';
import { jobStatusLabels, type JobStatus } from './backupJobFilterCatalog';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import AlphaBadge from '../shared/AlphaBadge';
import RestoreResultNotices from './RestoreResultNotices';
import { showToast } from '../shared/Toast';
import { useTranslation } from 'react-i18next';
import { asList } from '@/lib/asList';
import { usePermissions } from '@/lib/permissions';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { isUnknownOutcome, requireApiAnswer } from '@/lib/unknownOutcome';
import SnapshotIndexNotice from './SnapshotIndexNotice';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { DeviceOptionPicker } from '../filters/DeviceOptionPicker';
import { indexNoticeKind, parseSnapshotIndexView, useSnapshotIndexState } from './snapshotIndexState';
import { RestoreStartUnknown, useUnansweredRestore } from './useUnansweredRestore';
import {
  isUnattestedRestoreStepUp,
  suppressUnattestedRestoreStepUpToast,
  useUnattestedRestoreStepUp,
  type UnattestedRestoreExtras,
} from './useUnattestedRestoreStepUp';
import SnapshotIntegrityBadge, { isUnverifiedSnapshotStatus } from './SnapshotIntegrityBadge';
import {
  LARGE_FOLDER_SELECTION_THRESHOLD,
  folderCheckState,
  selectedFolderFileTotal,
} from './folderSelection';
import { snapshotTitle } from './snapshotCards';
import RestoreSnapshotStep, {
  SeedRestoreNotice,
  groupSnapshotsByDevice,
  snapshotDeviceKey,
  type RestoreSnapshot,
} from './RestoreSnapshotStep';
import '../../lib/i18n';

type RestoreType = 'full' | 'selective';

type DestinationType = 'original' | 'alternate';

type Snapshot = RestoreSnapshot;

type RestoreResultDetails = {
  status?: string;
  commandType?: string;
  error?: string;
  stderr?: string;
  warnings?: string[];
  durationMs?: number;
  [key: string]: unknown;
};

type RestoreJob = {
  id: string;
  snapshotId: string;
  deviceId: string;
  restoreType: RestoreType | string;
  deviceName?: string | null;
  // 'vm' / 'instant_boot' / 'rebuild' restores persist restoreType 'full' (#7213).
  restoreMode?: 'vm' | 'instant_boot' | 'rebuild' | null;
  selectedPaths?: string[];
  status: string;
  targetPath?: string | null;
  // The folder the device wrote the files under (#12736); null from a
  // helper that predates it, or before the device reports.
  restoredTo?: string | null;
  createdAt: string;
  startedAt?: string | null;
  completedAt?: string | null;
  updatedAt: string;
  restoredSize?: number | null;
  restoredFiles?: number | null;
  commandId?: string | null;
  errorSummary?: string | null;
  resultDetails?: RestoreResultDetails | null;
};

type SnapshotTreeItem = {
  name: string;
  path: string;
  type: 'file' | 'directory';
  sizeBytes?: number;
  modifiedAt?: string;
  /** Directories: indexed files beneath it (#9628). */
  fileCount?: number;
};

const ROOT_DIR = '/';

// #8230: browse returns one directory level per request, paged by cursor.
function browseUrl(snapshotId: string, dir: string, cursor?: string | null): string {
  const params: string[] = [];
  if (dir !== ROOT_DIR) params.push(`dir=${encodeURIComponent(dir)}`);
  if (cursor) params.push(`cursor=${encodeURIComponent(cursor)}`);
  return `/backup/snapshots/${snapshotId}/browse${params.length ? `?${params.join('&')}` : ''}`;
}

type DirPage = { items: SnapshotTreeItem[]; nextCursor: string | null };


function isActiveRestoreStatus(status: string | null | undefined): boolean {
  return ['pending', 'running'].includes(`${status ?? ''}`.toLowerCase());
}

// Only file restores (full / selective, the jobs this wizard starts) can be
// cancelled here. VM, instant-boot and rebuild jobs have their own lifecycle:
// the restore cancel route does not close a rebuild's bare-metal recovery,
// which would then block the next rebuild of that device.
function isCancellableFileRestore(job: RestoreJob): boolean {
  return !job.restoreMode && isActiveRestoreStatus(job.status);
}

type RestoreTone = 'success' | 'warning' | 'destructive' | 'neutral' | 'running';

// Only a completed restore is a success. A status this build does not know is
// no success either.
function restoreTone(status: string): RestoreTone {
  switch (status.toLowerCase()) {
    case 'completed':
      return 'success';
    case 'pending':
    case 'running':
      return 'running';
    case 'failed':
      return 'destructive';
    case 'cancelled':
      return 'neutral';
    default:
      return 'warning';
  }
}

const RESTORE_TONES: Record<RestoreTone, { className: string; Icon: typeof CheckCircle2 }> = {
  success: { className: 'bg-success/10 text-success-ink', Icon: CheckCircle2 },
  running: { className: 'bg-primary/10 text-primary-ink', Icon: Clock3 },
  destructive: { className: 'bg-destructive/10 text-destructive-ink', Icon: XCircle },
  neutral: { className: 'bg-muted text-muted-foreground', Icon: XCircle },
  warning: { className: 'bg-warning/10 text-warning-ink', Icon: AlertTriangle },
};

function formatTimestamp(value?: string | null): string {
  return formatDateTime(value, { fallback: '--' });
}

async function readApiError(response: Response, fallback: string): Promise<string> {
  try {
    const payload = await response.json();
    const message = payload?.error;
    return typeof message === 'string' && message.trim().length > 0 ? message : fallback;
  } catch {
    return fallback;
  }
}

/** Snapshot, type, files, destination, review. */
const LAST_STEP = 4;

/** A link names a snapshot by its id, or by the backup job that made it. */
const isSnapshotNamed = (id: string | undefined) => (snap: Snapshot): boolean =>
  Boolean(id) && (snap.id === id || snap.jobId === id);

function RestoreDeviceName({ job, name }: { job: RestoreJob; name: string }) {
  return job.deviceId ? <EntityLink kind="device" id={job.deviceId} name={name} /> : <>{name}</>;
}

type RestoreWizardProps = {
  orgId: string;
  /**
   * Carried from `SnapshotBrowser` via the `#restore?snapshot=…&paths=…` hash
   * (#6456) — pre-populates the snapshot + selection instead of making the
   * operator re-pick the same files they already checked off there.
   */
  initialSnapshotId?: string;
  initialSelectedPaths?: string[];
};

export default function RestoreWizard({ orgId, initialSnapshotId, initialSelectedPaths }: RestoreWizardProps) {
  const { t } = useTranslation(['backup', 'common']);
  const stableT = useStableT(t);
  const [step, setStep] = useState(0);
  const [snapshots, setSnapshots] = useState<Snapshot[]>([]);
  // The operator's pick. The EFFECTIVE selection (`snapshotId` below) is
  // derived: only a snapshot of the chosen device counts (#9627).
  const [pickedSnapshotId, setPickedSnapshotId] = useState(initialSnapshotId ?? '');
  const [privatePoint, setPrivatePoint] = useState<string>();
  // Source device the operator chose in step 1; null until they pick one.
  const [chosenDeviceKey, setChosenDeviceKey] = useState<string | null>(null);
  const [requestedType, setRestoreType] = useState<RestoreType>(
    initialSelectedPaths && initialSelectedPaths.length > 0 ? 'selective' : 'full'
  );
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(
    () => new Set(initialSelectedPaths ?? [])
  );
  // The snapshot-change effect below clears the file selection when the
  // operator moves from one snapshot to a *different* one, so a stale
  // selection is not dragged along. It must not fire for the carried
  // snapshot settling in once the list loads, or it would wipe the selection
  // carried in via `initialSelectedPaths` — hence the last-seen id, seeded
  // with the carried one.
  const lastSnapshotId = useRef(initialSnapshotId ?? '');
  const [destination, setDestination] = useState<DestinationType>('original');
  // #6349: this defaulted to the demo path '/restore/nyc-db-14'. The wizard
  // was unreachable, so nobody saw it; now that it is mounted, a pre-filled
  // stranger's path is a restore aimed at the wrong directory one click away.
  const [alternatePath, setAlternatePath] = useState('');
  // #12638: a volume-root destination (C:\, /) writes every file back over
  // its original. The operator confirms that explicitly; the confirmation is
  // dropped whenever the path changes, so it never carries to another path.
  const [overwriteOriginals, setOverwriteOriginals] = useState(false);
  // #13905: a device other than the backed-up one. Tied to the source it was
  // chosen for, so it never carries over to a backup of another device.
  const [otherTarget, setOtherTarget] = useState<{ sourceKey: string | null; id: string; name: string } | null>(null);
  const [targetSearch, setTargetSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [restoreError, setRestoreError] = useState<string>();
  const [restoreSuccess, setRestoreSuccess] = useState<string>();
  const [restoring, setRestoring] = useState(false);
  const [filesLoading, setFilesLoading] = useState(false);
  const [dirs, setDirs] = useState<Record<string, DirPage>>({});
  const [browseDir, setBrowseDir] = useState(ROOT_DIR);
  // Folders whose last read failed, with the page that was asked for.
  const [failedDirs, setFailedDirs] = useState<Record<string, { cursor?: string | null }>>({});
  // Bumped per snapshot so a slow page for the previous snapshot is dropped.
  const browseEpoch = useRef(0);
  const [restoreJob, setRestoreJob] = useState<RestoreJob | null>(null);
  const [restoreHistory, setRestoreHistory] = useState<RestoreJob[]>([]);
  const [restoreHistoryLoading, setRestoreHistoryLoading] = useState(false);
  const [restoreHistoryFailed, setRestoreHistoryFailed] = useState(false);
  const [cancellingRestoreId, setCancellingRestoreId] = useState<string | null>(null);
  // The success banner's "View progress" scrolls here. A plain anchor would
  // rewrite the URL hash, which carries the backup dashboard's tab state.
  const latestRestoreRef = useRef<HTMLDivElement>(null);

  const nextStep = () => setStep((prev) => Math.min(prev + 1, LAST_STEP));
  const prevStep = () => setStep((prev) => Math.max(prev - 1, 0));

  const fetchSnapshots = useCallback(async () => {
    try {
      setLoading(true);
      setError(undefined);
      const response = await fetchWithAuth('/backup/snapshots');
      if (!response.ok) {
        throw new Error(`Snapshots: ${response.status}`);
      }
      const payload = await response.json();
      const data = payload?.data ?? payload ?? {};
      const snapshotList = Array.isArray(data) ? data : data.snapshots ?? [];
      setSnapshots(Array.isArray(snapshotList) ? snapshotList : []);
    } catch (err) {
      console.error('[RestoreWizard] snapshots:', err);
      setError(stableT('restoreWizard.snapshotsLoadFailed'));
    } finally {
      setLoading(false);
    }
  }, [stableT]);

  const fetchRestoreHistory = useCallback(async () => {
    try {
      setRestoreHistoryLoading(true);
      const response = await fetchWithAuth('/backup/restore?limit=6');
      if (!response.ok) {
        throw new Error('Failed to fetch restore history');
      }
      const payload = await response.json();
      const data = asList(payload);
      setRestoreHistory(Array.isArray(data) ? data as RestoreJob[] : []);
      setRestoreHistoryFailed(false);
    } catch (err) {
      console.error('Failed to fetch restore history', err);
      setRestoreHistoryFailed(true);
    } finally {
      setRestoreHistoryLoading(false);
    }
  }, []);

  const fetchRestoreJob = useCallback(async (restoreId: string) => {
    const response = await fetchWithAuth(`/backup/restore/${restoreId}`);
    if (!response.ok) {
      throw new Error(await readApiError(response, stableT('restoreWizard.jobRefreshFailed')));
    }
    const payload = await response.json();
    const data = payload?.data ?? payload;
    setRestoreJob(data as RestoreJob);
    return data as RestoreJob;
  }, [stableT]);

  useEffect(() => {
    fetchSnapshots();
    void fetchRestoreHistory();
  }, [fetchRestoreHistory, fetchSnapshots]);

  const deviceGroups = useMemo(() => groupSnapshotsByDevice(snapshots), [snapshots]);

  // #9627: never preselect across devices. The org-wide list is newest-first,
  // so its first row is whichever server backed up last, not the device the
  // operator came to restore. Without an explicit choice, a device is only
  // implied by the carried snapshot (its own device) or by an org that has
  // exactly one device with snapshots. Derived, not set from an effect, so
  // the first render after the list loads is already scoped.
  // A carried id that is no longer listed (expired, deleted) implies no
  // device at all — not even a single-device org's — or that device's newest
  // snapshot would be silently substituted for the one the link named.
  const carriedSnapshotMissing = Boolean(initialSnapshotId)
    && !loading
    && !snapshots.some(isSnapshotNamed(initialSnapshotId));
  // A carried link can be missing for many reasons. Only the detail endpoint
  // can distinguish an incomplete backup from a deleted or expired point.
  useEffect(() => {
    if (!initialSnapshotId || !carriedSnapshotMissing || chosenDeviceKey !== null || privatePoint || error) return;
    const controller = new AbortController();
    void fetchWithAuth(`/backup/snapshots/${encodeURIComponent(initialSnapshotId)}`, {signal: controller.signal})
      .then(isPrivateRefusal).then(refused => {
        if (refused && !controller.signal.aborted) setPrivatePoint(initialSnapshotId);
      }).catch(() => { /* Keep the existing unavailable notice. */ });
    return () => controller.abort();
  }, [initialSnapshotId, carriedSnapshotMissing, chosenDeviceKey, privatePoint, error]);

  const removePrivatePoint = useCallback((id: string) => {
    setPrivatePoint(id);
    setRestoreError(undefined);
    setSnapshots(points => points.filter(point => point.id !== id));
    setSelectedFiles(new Set());
    setChosenDeviceKey(null);
    setStep(0);
  }, []);

  const impliedDeviceKey = useMemo(() => {
    if (initialSnapshotId) {
      const carried = snapshots.find(isSnapshotNamed(initialSnapshotId));
      return carried ? snapshotDeviceKey(carried) : null;
    }
    return deviceGroups.length === 1 ? deviceGroups[0].key : null;
  }, [deviceGroups, initialSnapshotId, snapshots]);
  const deviceKey = chosenDeviceKey ?? (privatePoint ? null : impliedDeviceKey);

  // Within the chosen device: the operator's pick, else that device's newest.
  // A pick from another device (or a carried id no longer listed) never
  // survives a device switch.
  const selectedSnapshot = useMemo(() => {
    const group = deviceGroups.find((candidate) => candidate.key === deviceKey);
    if (!group) return undefined;
    return group.snapshots.find(isSnapshotNamed(pickedSnapshotId)) ?? group.snapshots[0];
  }, [deviceGroups, deviceKey, pickedSnapshotId]);
  const snapshotId = selectedSnapshot?.id ?? '';
  const target = otherTarget && otherTarget.sourceKey === deviceKey ? otherTarget : null;
  const targetMissing = target !== null && !target.id;
  const targetName = target ? target.name || null : selectedSnapshot?.deviceName ?? null;
  // The server restores only to an online device of the same organization.
  const targetOptions = useDeviceOptions({
    search: targetSearch,
    orgId,
    osType: selectedSnapshot?.deviceOsType ?? undefined,
    status: 'online',
    includeIds: target?.id ? [target.id] : [],
    enabled: step === 3 && target !== null,
  });
  // Another device is offered only with the same OS, so this one decides, as on the server (#12747).
  const alternateIsRoot = destination === 'alternate' && isVolumeRootRestoreTarget(alternatePath, selectedSnapshot?.deviceOsType);
  const rootTargetUnconfirmed = alternateIsRoot && !overwriteOriginals;
  const partial = selectedSnapshot?.coverageKind === 'seed_checkpoint';
  const restoreType = partial ? 'selective' : requestedType;

  // #11026: while the file list is being built nothing is cached that is worth
  // keeping, so its arrival starts the listing again from the root.
  const { view: indexView, reportView: reportIndexView, retry: retryIndex, retrying: retryingIndex } = useSnapshotIndexState({
    snapshotId,
    onReady: () => {
      browseEpoch.current += 1;
      setDirs({});
      setFailedDirs({});
      setBrowseDir(ROOT_DIR);
      void loadDir(ROOT_DIR);
    },
  });

  useEffect(() => {
    if (!snapshotId) return;
    // Keep selective scope after leaving a partial backup until Full is explicitly chosen.
    if (partial) setRestoreType('selective');
    if (lastSnapshotId.current && lastSnapshotId.current !== snapshotId) {
      setSelectedFiles(new Set());
    }
    lastSnapshotId.current = snapshotId;
  }, [partial, snapshotId]);

  const loadDir = useCallback(async (dir: string, cursor?: string | null) => {
    if (!snapshotId) return;
    const epoch = browseEpoch.current;
    try {
      setFilesLoading(true);
      const response = await fetchWithAuth(browseUrl(snapshotId, dir, cursor));
      if (!response.ok) {
        if (await isPrivateRefusal(response)) {
          if (epoch === browseEpoch.current) removePrivatePoint(snapshotId);
          return;
        }
        throw new Error('Failed to browse snapshot contents');
      }
      const payload = await response.json();
      if (epoch !== browseEpoch.current) return;
      const items = Array.isArray(payload?.data) ? payload.data as SnapshotTreeItem[] : [];
      setDirs((prev) => ({
        ...prev,
        [dir]: {
          items: cursor ? [...(prev[dir]?.items ?? []), ...items] : items,
          nextCursor: typeof payload?.nextCursor === 'string' ? payload.nextCursor : null,
        },
      }));
      setFailedDirs(({ [dir]: _read, ...rest }) => rest);
      if (dir === ROOT_DIR && !cursor) reportIndexView(parseSnapshotIndexView(payload));
    } catch (err) {
      if (epoch === browseEpoch.current) {
        console.error('Failed to browse snapshot contents', err);
        setFailedDirs((prev) => ({ ...prev, [dir]: { cursor } }));
      }
    } finally {
      if (epoch === browseEpoch.current) setFilesLoading(false);
    }
  }, [snapshotId, reportIndexView, removePrivatePoint]);

  useEffect(() => {
    browseEpoch.current += 1;
    setDirs({});
    setFailedDirs({});
    setBrowseDir(ROOT_DIR);
    void loadDir(ROOT_DIR);
  }, [loadDir]);

  const openDir = (dir: string) => {
    setBrowseDir(dir);
    if (!dirs[dir]) void loadDir(dir);
  };

  const toggleFile = (id: string) => {
    setSelectedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  // Selecting a folder stores its tree path; the API expands it to the indexed
  // files beneath it (#9628). Counts are remembered to gate very large picks.
  const folderCounts = useRef(new Map<string, number>());
  const [pendingFolder, setPendingFolder] = useState<{ item: SnapshotTreeItem; total: number } | null>(null);
  const applyFolderToggle = (item: SnapshotTreeItem) => {
    setSelectedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(item.path)) next.delete(item.path);
      else next.add(item.path);
      return next;
    });
  };
  const toggleFolder = (item: SnapshotTreeItem) => {
    const count = item.fileCount ?? 0;
    folderCounts.current.set(item.path, count);
    const state = folderCheckState(item.path, selectedFiles);
    // Covered by a selected ancestor folder: uncheck that one instead.
    if (state === 'checked' && !selectedFiles.has(item.path)) return;
    if (state !== 'checked' && count > 0) {
      const total = selectedFolderFileTotal(selectedFiles, folderCounts.current, count);
      if (total > LARGE_FOLDER_SELECTION_THRESHOLD) {
        setPendingFolder({ item, total });
        return;
      }
    }
    applyFolderToggle(item);
  };

  // Folder paths are remembered in folderCounts when toggled; everything else
  // in the selection is a file. Count them separately so a folder isn't "1 file".
  const selectedFolderCount = Array.from(selectedFiles).filter((path) => folderCounts.current.has(path)).length;
  const selectedFileCount = selectedFiles.size - selectedFolderCount;
  const selectionSummary =
    selectedFolderCount === 0
      ? t('restoreWizard.filesSelected', { count: selectedFileCount, formatted: formatNumber(selectedFileCount) })
      : [
          selectedFileCount > 0
            ? t('restoreWizard.selectionFiles', { count: selectedFileCount, formatted: formatNumber(selectedFileCount) })
            : null,
          t('restoreWizard.selectionFolders', { count: selectedFolderCount, formatted: formatNumber(selectedFolderCount) }),
        ].filter(Boolean).join(', ');

  const restoreKindLabel = (job: RestoreJob): string => {
    if (job.restoreMode === 'vm') return t('restoreWizard.kindVm');
    if (job.restoreMode === 'instant_boot') return t('restoreWizard.kindInstantBoot');
    if (job.restoreMode === 'rebuild') return t('restoreWizard.kindRebuild');
    return job.restoreType === 'selective' ? t('restoreWizard.kindSelective') : t('restoreWizard.kindFull');
  };

  const copyCommandId = async (commandId: string) => {
    try {
      await navigator.clipboard.writeText(commandId);
      showToast({ type: 'success', message: t('restoreWizard.commandIdCopied') });
    } catch {
      showToast({ type: 'error', message: t('restoreWizard.commandIdCopyFailed') });
    }
  };

  const currentPage = dirs[browseDir];
  const currentItems = currentPage?.items ?? [];
  const currentFailure = failedDirs[browseDir];
  const parentDir = browseDir === ROOT_DIR
    ? null
    : `/${browseDir.split('/').filter(Boolean).slice(0, -1).join('/')}`.replace(/^\/$/, ROOT_DIR);
  const latestKnownRestore = useMemo(() => {
    if (restoreJob) return restoreJob;
    return restoreHistory[0] ?? null;
  }, [restoreHistory, restoreJob]);
  const activeRestore = useMemo(() => {
    const candidate =
      restoreJob
      ?? restoreHistory.find((job) => ['pending', 'running'].includes(`${job.status}`.toLowerCase()))
      ?? null;
    return candidate && ['pending', 'running'].includes(`${candidate.status}`.toLowerCase()) ? candidate : null;
  }, [restoreHistory, restoreJob]);

  useEffect(() => {
    if (!activeRestore?.id) return;
    const timer = window.setInterval(() => {
      void fetchRestoreJob(activeRestore.id)
        .then((nextJob) => {
          if (!['pending', 'running'].includes(`${nextJob.status}`.toLowerCase())) {
            void fetchRestoreHistory();
          }
        })
        .catch((err) => {
          setRestoreError(err instanceof Error ? err.message : stableT('restoreWizard.jobRefreshFailed'));
        });
    }, 5000);
    return () => window.clearInterval(timer);
  }, [activeRestore?.id, fetchRestoreHistory, fetchRestoreJob, stableT]);

  // A backup without an integrity attestation is restored only after the
  // operator confirms it (two-factor when enabled); the server asks for it.
  const unattestedStepUp = useUnattestedRestoreStepUp();
  // Presentational hint only (#9629): the server gate stays the one authority.
  const secondFactorMissing = useAuthStore((state) => state.user?.mfaEnabled === false);
  const selectedNeedsConfirmation = isUnverifiedSnapshotStatus(selectedSnapshot?.integrityStatus);

  // Every start asks for both (routes/backup). Unknown while they load: no button, and nothing said.
  const { permissions, can } = usePermissions();
  const mayStart = can('backup', 'read') && can('devices', 'execute');
  const { unanswered, begin, end, lose } = useUnansweredRestore(orgId, 'files');
  const submitRestore = useCallback(async (extras: UnattestedRestoreExtras): Promise<boolean> => {
    const startedAt = begin(targetName);
    if (startedAt === null) return true; // an earlier one has no answer yet, and the page says so
    try {
      setRestoring(true);
      setRestoreError(undefined);
      setRestoreSuccess(undefined);
      const requestBody = {
        snapshotId,
        ...(target?.id ? { deviceId: target.id } : {}),
        restoreType,
        selectedPaths: restoreType === 'selective' ? Array.from(selectedFiles) : [],
        targetPath: destination === 'alternate' ? alternatePath : undefined,
        ...(alternateIsRoot && overwriteOriginals ? { allowOverwriteOriginals: true } : {}),
        ...extras,
      };

      // runAction (CLAUDE.md): a failed restore must toast, not just tint a
      // panel the operator may have scrolled past.
      const created = await runAction<RestoreJob>({
        request: () =>
          fetchWithAuth('/backup/restore', {
            method: 'POST',
            body: JSON.stringify(requestBody)
          }),
        errorFallback: t('restoreWizard.startFailed'),
        friendly: code => {
          if (code === 'private_checkpoint') return t('parts.private');
          if (code === 'checkpoint_selective_only') return t('seedRestore.selective');
          if (code === 'checkpoint_not_ready') return t('seedRestore.notReady');
          return undefined;
        },
        parseSuccess: (data) => {
          const body = requireApiAnswer(data);
          return ((body as { data?: RestoreJob }).data ?? body) as RestoreJob;
        },
        suppressErrorToast: (status, code, body) => suppressUnattestedRestoreStepUpToast(status, code) || isUnknownOutcome(status, code, body),
      });
      end(startedAt);
      // Name the device, not the job UUID; the Latest restore job panel
      // below carries the details and the Cancel control.
      const deviceName = created.deviceName ?? targetName;
      setRestoreJob({ ...created, deviceName });
      const started = `${created.status}`.toLowerCase() === 'running';
      let confirmation: string;
      if (deviceName) {
        confirmation = started
          ? t('restoreWizard.restoreStartedOnDevice', { device: deviceName })
          : t('restoreWizard.restoreQueuedOnDevice', { device: deviceName });
      } else {
        confirmation = started ? t('restoreWizard.restoreStarted') : t('restoreWizard.restoreQueued');
      }
      setRestoreSuccess(confirmation);
      await fetchRestoreHistory();
      return true;
    } catch (err) {
      if (err instanceof ActionError && isUnknownOutcome(err.status, err.code, err.body)) {
        // It may run: Start stays off, and an open confirmation prompt closes.
        lose(startedAt);
        showToast({ type: 'error', message: t('restoreStartUnknown.toast') });
        void fetchRestoreHistory();
        return true;
      }
      end(startedAt);
      // 401 is handled by the auth redirect; every other ActionError was
      // already toasted by runAction, and the inline banner keeps the detail
      // on screen next to the wizard controls.
      if (err instanceof ActionError && err.status === 401) return false;
      // The confirmation prompt handles a step-up request.
      if (isUnattestedRestoreStepUp(err)) throw err;
      if (err instanceof ActionError && err.code === 'private_checkpoint') {
        removePrivatePoint(snapshotId);
        return false;
      }
      setRestoreError(err instanceof Error ? err.message : t('restoreWizard.startFailed'));
      return false;
    } finally {
      setRestoring(false);
    }
  }, [alternateIsRoot, alternatePath, begin, destination, end, fetchRestoreHistory, lose, overwriteOriginals, restoreType, selectedFiles, snapshotId, t, target?.id, targetName, removePrivatePoint]);

  const { run: runWithStepUp } = unattestedStepUp;
  const handleRestore = useCallback(() => {
    // Every other failure was surfaced by submitRestore itself.
    void runWithStepUp(submitRestore).catch(() => undefined);
  }, [runWithStepUp, submitRestore]);

  // What each step still needs. The ones after it stay closed until it is there.
  const missingIn = (index: number): string | null => {
    if (index === 0 && !selectedSnapshot) return t('vMRestoreWizard.chooseASnapshotToContinue');
    if (index === 2 && restoreType === 'selective' && selectedFiles.size === 0) return t('restoreWizard.filesRequired');
    if (index === 3 && targetMissing) return t('restoreWizard.targetDeviceRequired');
    if (index === 3 && destination === 'alternate' && !alternatePath.trim()) return t('restoreWizard.alternatePathRequired');
    if (index === 3 && rootTargetUnconfirmed) return t('restoreWizard.overwriteConfirmationRequired');
    return null;
  };
  /** The first choice missing before a step; null when it can be opened. */
  const missingBefore = (index: number): string | null =>
    Array.from({ length: index }, (_, earlier) => missingIn(earlier)).find((reason) => reason !== null) ?? null;
  const missing = step === LAST_STEP ? missingBefore(LAST_STEP) : missingIn(step);
  const startBlocked = permissions && !mayStart ? t('restoreWizard.startNotAllowed') : missing ?? (unanswered && !restoring ? t('restoreWizard.earlierRestoreUnanswered') : null);

  const jobStatuses = jobStatusLabels(t);
  const restoreStatus = (status: string): string => {
    const code = status.toLowerCase();
    if (code === 'pending') return jobStatuses.queued;
    return code in jobStatuses ? jobStatuses[code as JobStatus] : status.replaceAll('_', ' ');
  };

  // A new restore has no device name before the first poll; its snapshot has.
  const restoreDevice = (job: RestoreJob | null): string => {
    const snapshot = snapshots.find((item) => item.id === job?.snapshotId && (!job?.deviceId || !item.deviceId || item.deviceId === job.deviceId));
    return job?.deviceName ?? snapshot?.deviceName ?? t('restoreWizard.unknownDevice');
  };
  const [cancelRequest, setCancelRequest] = useState<RestoreJob | null>(null);
  const handleCancelRestore = useCallback(async (restoreId: string) => {
    setCancellingRestoreId(restoreId);
    try {
      // The cancel route answers 200 with a `warning` when the job is marked
      // cancelled but the stop signal could not reach the agent — a partial
      // success runAction treats as success, so surface it ourselves instead
      // of a clean "cancelled" toast.
      const result = await runAction<{ data?: RestoreJob; warning?: string } | null>({
        request: () => fetchWithAuth(`/backup/restore/${restoreId}/cancel`, { method: 'POST' }),
        errorFallback: t('restoreWizard.cancelRestoreFailed'),
        successMessage: (body) => (body?.warning ? '' : t('restoreWizard.restoreCancelled')),
      });
      if (result?.data) setRestoreJob(result.data);
      setRestoreSuccess(undefined);
      if (typeof result?.warning === 'string' && result.warning.trim()) {
        showToast({ message: result.warning, type: 'warning' });
      }
      await fetchRestoreHistory();
    } catch (err) {
      handleActionError(err, t('restoreWizard.cancelRestoreFailed'));
    } finally {
      setCancellingRestoreId(null);
    }
  }, [fetchRestoreHistory, t]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-4 text-sm text-muted-foreground">{t('restoreWizard.loadingRestoreOptions')}</p>
        </div>
      </div>
    );
  }

  if (error && snapshots.length === 0) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={fetchSnapshots}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('restoreWizard.tryAgain')} </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <AlphaBadge variant="banner" disclaimer={t('restoreWizard.earlyAccess')} />
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t('restoreWizard.restoreWizard')}</h2>
        <p className="text-sm text-muted-foreground">
          {t('restoreWizard.guidedRestoreFlowForSnapshotsAndTargetedFiles')} </p>
      </div>

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
          {error}
        </div>
      )}
      {unattestedStepUp.prompt}
      {privatePoint && chosenDeviceKey === null && (
        <div role="alert" data-testid="restore-refusal" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-ink">
          {t('parts.private')}
        </div>
      )}
      {unanswered && !restoring && (
        <RestoreStartUnknown
          start={unanswered}
          onShowHistory={() => {
            void fetchRestoreHistory();
            if (latestRestoreRef.current) scrollWithinNearest(latestRestoreRef.current, { block: 'start', behavior: 'smooth' });
          }}
        />
      )}
      {restoreError && (
        <div role="alert" data-testid="restore-refusal" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
          {restoreError}
        </div>
      )}
      {restoreSuccess && (
        <div
          data-testid="restore-success-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-success/40 bg-success/10 px-3 py-2 text-sm text-success-ink"
        >
          <span>{restoreSuccess}</span>
          <button
            type="button"
            onClick={() => {
              if (latestRestoreRef.current) scrollWithinNearest(latestRestoreRef.current, { block: 'start', behavior: 'smooth' });
            }}
            className="text-xs font-medium underline underline-offset-2 hover:no-underline"
          >
            {t('restoreWizard.viewProgress')}
          </button>
        </div>
      )}

      <div className="rounded-lg border bg-card p-5 shadow-xs">
        <div className="flex flex-wrap gap-2">
          {[t('restoreWizard.steps.snapshot'), t('restoreWizard.restoreType'), t('restoreWizard.steps.files'), t('restoreWizard.destination'), t('restoreWizard.steps.review')].map(
            (label, index) => (
              <button
                type="button"
                key={label}
                onClick={() => setStep(index)}
                disabled={index > step && missingBefore(index) !== null}
                title={index > step ? missingBefore(index) ?? undefined : undefined}
                aria-current={index === step ? 'step' : undefined}
                className={cn(
                  'disabled:cursor-not-allowed disabled:opacity-50 rounded-full border px-4 py-1.5 text-xs font-semibold uppercase tracking-wide transition-colors',
                  index === step
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-muted bg-muted/30 text-muted-foreground hover:text-foreground'
                )}
              >
                {index + 1}. {label}
              </button>
            )
          )}
        </div>

        <div className="mt-6 space-y-6">
          {step === 0 && (
            <RestoreSnapshotStep
              groups={deviceGroups}
              deviceKey={deviceKey}
              onDeviceChange={setChosenDeviceKey}
              snapshotId={snapshotId}
              onSnapshotChange={setPickedSnapshotId}
              formatBytes={formatBytes}
              carriedSnapshotMissing={carriedSnapshotMissing && chosenDeviceKey === null && !privatePoint}
              secondFactorMissing={secondFactorMissing}
            />
          )}

          {partial && <SeedRestoreNotice snapshot={selectedSnapshot} />}
          {step === 1 && (
            <div className="space-y-4">
              <div>
                <h3 className="text-base font-semibold text-foreground">{t('restoreWizard.selectRestoreType')}</h3>
                {!partial && (
                  <p className="text-sm text-muted-foreground">
                    {t('restoreWizard.fullRestoresEverythingSelectiveRestoresSpecificFiles')}
                  </p>
                )}
              </div>
              <div className="grid gap-4 md:grid-cols-2">
                <button
                  data-testid="restore-type-full"
                  disabled={partial}
                  onClick={() => setRestoreType('full')}
                  className={cn(
                    'rounded-lg border p-4 text-left disabled:opacity-50',
                    restoreType === 'full'
                      ? 'border-primary bg-primary/5'
                      : 'border-muted bg-muted/20'
                  )}
                >
                  <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                    <Server className="h-4 w-4 text-primary" />
                    {t('restoreWizard.fullRestore')} </div>
                  <p className="mt-2 text-xs text-muted-foreground">
                    {t('restoreWizard.restoresAllDataFromTheSelectedSnapshot')} </p>
                </button>
                <button
                  onClick={() => setRestoreType('selective')}
                  className={cn(
                    'rounded-lg border p-4 text-left',
                    restoreType === 'selective'
                      ? 'border-primary bg-primary/5'
                      : 'border-muted bg-muted/20'
                  )}
                >
                  <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                    <ClipboardList className="h-4 w-4 text-primary" />
                    {t('restoreWizard.selectiveRestore')} </div>
                  <p className="mt-2 text-xs text-muted-foreground">
                    {t('restoreWizard.restoreOnlyTheFilesAndFoldersYouChoose')} </p>
                </button>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-4">
              <div>
                <h3 className="text-base font-semibold text-foreground">{t('restoreWizard.selectFiles')}</h3>
                <p className="text-sm text-muted-foreground">
                  {t('restoreWizard.chooseFilesToRestoreForSelectiveRecoveries')} </p>
              </div>
              {restoreType === 'selective' ? (
                <div className="space-y-3">
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    {parentDir !== null && (
                      <button
                        type="button"
                        onClick={() => openDir(parentDir)}
                        className="rounded-md border px-2 py-1 font-medium text-foreground hover:bg-muted"
                      >
                        {t('restoreWizard.up')}
                      </button>
                    )}
                    <span data-testid="restore-wizard-current-dir">{browseDir}</span>
                  </div>
                  {currentFailure && !filesLoading && (
                    <ErrorState
                      testId="restore-files-error"
                      title={t('restoreWizard.filesLoadFailed')}
                      onRetry={() => void loadDir(browseDir, currentFailure.cursor)}
                    />
                  )}
                  {currentItems.length === 0 ? (currentFailure && !filesLoading ? null : (
                    <div className="rounded-md border border-dashed bg-muted/30 p-4 text-sm text-muted-foreground">
                      {filesLoading
                        ? t('restoreWizard.loadingContents')
                        : indexNoticeKind(indexView)
                          ? <SnapshotIndexNotice view={indexView} retrying={retryingIndex} onRetry={() => void retryIndex()} />
                          : t('restoreWizard.noFiles')}
                    </div>
                  )) : (
                    currentItems.map((item) => (
                      item.type === 'directory' ? (
                        <div
                          key={`d:${item.path}`}
                          className="flex w-full items-center gap-2 rounded-md border bg-muted/20 px-4 py-3 text-sm hover:bg-muted/40"
                        >
                          <input
                            type="checkbox"
                            aria-label={t('restoreWizard.selectFolder', { name: item.name })}
                            checked={folderCheckState(item.path, selectedFiles) === 'checked'}
                            ref={(el) => {
                              if (el) el.indeterminate = folderCheckState(item.path, selectedFiles) === 'partial';
                            }}
                            // Covered by a selected parent folder: uncheck that one instead.
                            disabled={folderCheckState(item.path, selectedFiles) === 'checked' && !selectedFiles.has(item.path)}
                            onChange={() => toggleFolder(item)}
                            className="h-4 w-4"
                          />
                          <button
                            type="button"
                            onClick={() => openDir(item.path)}
                            className="flex-1 text-left font-medium text-foreground"
                          >
                            {item.name}/
                          </button>
                          {typeof item.fileCount === 'number' && (
                            <span className="text-xs text-muted-foreground">
                              {t('restoreWizard.folderFileCount', { count: item.fileCount, formatted: formatNumber(item.fileCount) })}
                            </span>
                          )}
                        </div>
                      ) : (
                        <label
                          key={`f:${item.path}`}
                          className="flex items-center justify-between rounded-md border bg-muted/20 px-4 py-3 text-sm"
                        >
                          <div className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={selectedFiles.has(item.path)}
                              onChange={() => toggleFile(item.path)}
                              className="h-4 w-4"
                            />
                            <span className="font-medium text-foreground">{item.name}</span>
                          </div>
                          <span className="text-xs text-muted-foreground">
                            {typeof item.sizeBytes === 'number' ? formatBytes(item.sizeBytes) : '--'}
                          </span>
                        </label>
                      )
                    ))
                  )}
                  {currentPage?.nextCursor && (
                    <button
                      type="button"
                      onClick={() => void loadDir(browseDir, currentPage.nextCursor)}
                      disabled={filesLoading}
                      className="text-xs font-medium text-primary hover:underline disabled:opacity-60"
                    >
                      {t('restoreWizard.loadMore')}
                    </button>
                  )}
                </div>
              ) : (
                <div className="rounded-md border border-dashed bg-muted/30 p-4 text-sm text-muted-foreground">
                  {t('restoreWizard.fullRestoreSelectedSkipThisStepToContinue')} </div>
              )}
            </div>
          )}

          {step === 3 && (
            <div className="space-y-4">
              <div>
                <h3 className="text-base font-semibold text-foreground">{t('restoreWizard.destination')}</h3>
                <p className="text-sm text-muted-foreground">
                  {t('restoreWizard.restoreToAStagingFolderOrProvideAn')} </p>
              </div>
              <fieldset className="space-y-2">
                <legend className="text-xs font-medium text-muted-foreground">{t('restoreWizard.targetDevice')}</legend>
                <label className="flex items-center gap-2 text-sm text-foreground">
                  <input
                    type="radio"
                    name="restore-target-device"
                    data-testid="restore-target-source"
                    checked={target === null}
                    onChange={() => {
                      setOtherTarget(null);
                      setOverwriteOriginals(false);
                    }}
                  />
                  {t('restoreWizard.targetSource', { device: selectedSnapshot?.deviceName || t('restoreWizard.unknownDevice') })}
                </label>
                <label className="flex items-center gap-2 text-sm text-foreground">
                  <input
                    type="radio"
                    name="restore-target-device"
                    data-testid="restore-target-other"
                    checked={target !== null}
                    onChange={() => {
                      setOtherTarget({ sourceKey: deviceKey, id: '', name: '' });
                      setOverwriteOriginals(false);
                    }}
                  />
                  {t('restoreWizard.targetOther')}
                </label>
                {target && (
                  <div data-testid="restore-target-picker" className="space-y-2">
                    <p className="text-xs text-muted-foreground">{t('restoreWizard.targetOtherHint')}</p>
                    <DeviceOptionPicker
                      result={targetOptions}
                      selectedIds={target.id ? [target.id] : []}
                      onSelectedIdsChange={([id = '']) => {
                        const option = targetOptions.options.find((item) => item.id === id);
                        setOtherTarget({ sourceKey: deviceKey, id, name: option?.displayName?.trim() || option?.hostname || '' });
                        setOverwriteOriginals(false);
                      }}
                      search={targetSearch}
                      onSearchChange={setTargetSearch}
                      selectionMode="single"
                    />
                  </div>
                )}
              </fieldset>
              <div className="grid gap-4 md:grid-cols-2">
                <button
                  onClick={() => setDestination('original')}
                  className={cn(
                    'rounded-lg border p-4 text-left',
                    destination === 'original'
                      ? 'border-primary bg-primary/5'
                      : 'border-muted bg-muted/20'
                  )}
                >
                  <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                    <RotateCcw className="h-4 w-4 text-primary" />
                    {t('restoreWizard.stagingFolder')} </div>
                  <p className="mt-2 text-xs text-muted-foreground">{t('restoreWizard.stagingFolderHint')}</p>
                </button>
                <button
                  onClick={() => setDestination('alternate')}
                  className={cn(
                    'rounded-lg border p-4 text-left',
                    destination === 'alternate'
                      ? 'border-primary bg-primary/5'
                      : 'border-muted bg-muted/20'
                  )}
                >
                  <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                    <FolderOpen className="h-4 w-4 text-primary" />
                    {t('restoreWizard.alternatePath')} </div>
                  <p className="mt-2 text-xs text-muted-foreground">{t('restoreWizard.restoreToANewFolder')}</p>
                </button>
              </div>
              {destination === 'alternate' && (
                <div className="space-y-2">
                  <label htmlFor="restore-alt-path" className="block text-xs font-medium text-muted-foreground">{t('restoreWizard.alternatePath')}</label>
                  <input
                    id="restore-alt-path"
                    className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                    placeholder={t('restoreWizard.alternatePathPlaceholder')}
                    value={alternatePath}
                    maxLength={RESTORE_TARGET_PATH_MAX_LENGTH}
                    onChange={(event) => {
                      setAlternatePath(event.target.value);
                      setOverwriteOriginals(false);
                    }}
                  />
                  <p className="text-xs text-muted-foreground">{t('restoreWizard.alternatePathLayoutHint')}</p>
                  {alternateIsRoot && (
                    <div
                      data-testid="restore-root-target-warning"
                      className="space-y-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-ink"
                    >
                      <p className="flex items-start gap-2">
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                        {t('restoreWizard.rootTargetWarning', { path: alternatePath.trim() })}
                      </p>
                      <label className="flex items-center gap-2 font-medium">
                        <input
                          type="checkbox"
                          data-testid="restore-overwrite-originals"
                          checked={overwriteOriginals}
                          onChange={(event) => setOverwriteOriginals(event.target.checked)}
                        />
                        {t('restoreWizard.rootTargetConfirm')}
                      </label>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {step === 4 && (
            <div className="space-y-4">
              <div>
                <h3 className="text-base font-semibold text-foreground">{t('restoreWizard.reviewConfirm')}</h3>
                <p className="text-sm text-muted-foreground">{t('restoreWizard.confirmTheRestoreSummaryBeforeStarting')}</p>
              </div>
              <div className="grid gap-3 md:grid-cols-2">
                <div className="rounded-md border border-dashed bg-muted/30 p-4">
                  <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                    <CheckCircle2 className="h-4 w-4 text-success" />
                    {t('restoreWizard.snapshot')} </div>
                  {selectedSnapshot ? (
                    <p data-testid="restore-review-device" className="mt-2 text-xs font-medium text-foreground">
                      {t('restoreWizard.reviewDevice', {
                        device: selectedSnapshot.deviceName || t('restoreWizard.unknownDevice'),
                      })}
                    </p>
                  ) : null}
                  <p data-testid="restore-review-snapshot" className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    {selectedSnapshot ? snapshotTitle(selectedSnapshot) : t('restoreWizard.noSnapshotSelected')}
                    {selectedSnapshot?.label && selectedSnapshot.createdAt ? <span>{formatDateTime(selectedSnapshot.createdAt)}</span> : null}
                    <SnapshotIntegrityBadge status={selectedSnapshot?.integrityStatus} />
                  </p>
                  {selectedNeedsConfirmation ? (
                    <p
                      data-testid="restore-review-second-factor-note"
                      data-tone={secondFactorMissing ? 'warning' : 'info'}
                      className={cn(
                        'mt-2 rounded-md border px-2 py-1.5 text-xs',
                        secondFactorMissing
                          ? 'border-warning/40 bg-warning/10 text-warning-ink'
                          : 'border-muted bg-muted/40 text-muted-foreground'
                      )}
                    >
                      {secondFactorMissing
                        ? t('restoreWizard.secondFactorNoteNotEnrolled')
                        : t('restoreWizard.secondFactorNote')}
                      {secondFactorMissing ? (
                        <>
                          {' '}
                          <a href="/settings/profile" className="font-medium underline">{t('restoreWizard.secondFactorSetUp')}</a>
                        </>
                      ) : null}
                    </p>
                  ) : null}
                </div>
                <div className="rounded-md border border-dashed bg-muted/30 p-4">
                  <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                    <Server className="h-4 w-4 text-primary" />
                    {t('restoreWizard.restoreType')} </div>
                  <p className="mt-2 text-xs text-muted-foreground">
                    {restoreType === 'full' ? t('restoreWizard.kindFull') : t('restoreWizard.kindSelective')}
                  </p>
                </div>
                <div className="rounded-md border border-dashed bg-muted/30 p-4">
                  <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                    <MapPin className="h-4 w-4 text-primary" />
                    {t('restoreWizard.destination')} </div>
                  {target ? (
                    <p data-testid="restore-review-target" className="mt-2 text-xs font-medium text-foreground">
                      {t('restoreWizard.reviewTarget', { device: target.name || t('restoreWizard.unknownDevice') })}
                    </p>
                  ) : null}
                  <p className="mt-2 text-xs text-muted-foreground">
                    {destination === 'original'
                      ? t('restoreWizard.stagingFolder')
                      : t('restoreWizard.alternatePathReview', { path: alternatePath.trim() || t('restoreWizard.noPathEntered') })}
                  </p>
                  {alternateIsRoot && overwriteOriginals ? (
                    <p data-testid="restore-review-overwrites-originals" className="mt-2 text-xs font-medium text-warning-ink">
                      {t('restoreWizard.reviewOverwritesOriginals')}
                    </p>
                  ) : null}
                </div>
                <div className="rounded-md border border-dashed bg-muted/30 p-4">
                  <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                    <ClipboardList className="h-4 w-4 text-primary" />
                    {t('restoreWizard.files')} </div>
                  <p className="mt-2 text-xs text-muted-foreground">
                    {restoreType === 'full'
                      ? t('restoreWizard.allFilesFromSnapshot')
                      : selectionSummary}
                  </p>
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="mt-6 flex items-center justify-between border-t pt-4">
          <button
            onClick={prevStep}
            disabled={step === 0}
            className="inline-flex items-center gap-2 rounded-md border bg-card px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-accent disabled:opacity-50"
          >
            <ArrowLeft className="h-4 w-4" />
            {t('restoreWizard.back')} </button>
          <div className="flex items-center gap-2">
            {(step < LAST_STEP ? missing : startBlocked) && (
              <p data-testid="restore-missing" className="text-xs text-muted-foreground">{step < LAST_STEP ? missing : startBlocked}</p>
            )}
            {step < LAST_STEP ? (
              <button
                onClick={nextStep}
                disabled={missing !== null}
                className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                {t('restoreWizard.continue')} <ArrowRight className="h-4 w-4" />
              </button>
            ) : mayStart && (
              <button
                onClick={handleRestore}
                disabled={restoring || unanswered !== null || missing !== null}
                className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                {restoring ? t('vMRestoreWizard.starting') : t('restoreWizard.startRestore')}
                <ArrowRight className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={cancelRequest !== null}
        onClose={() => setCancelRequest(null)}
        onConfirm={() => {
          const job = cancelRequest;
          setCancelRequest(null);
          if (job) void handleCancelRestore(job.id);
        }}
        title={t('restoreWizard.cancelRestoreTitle', { device: restoreDevice(cancelRequest) })}
        message={t('restoreWizard.cancelRestoreMessage')}
        confirmLabel={t('restoreWizard.cancelRestore')}
        cancelLabel={t('restoreWizard.keepRestoreRunning')}
        confirmTestId="restore-cancel-confirm"
        dialogTestId="restore-cancel-dialog"
      />

      {restoreHistoryFailed && (
        <ErrorState
          testId="restore-history-error"
          title={t('restoreWizard.historyLoadFailed')}
          onRetry={() => void fetchRestoreHistory()}
        />
      )}
      {(latestKnownRestore || ((restoreHistoryLoading || unanswered) && !restoreHistoryFailed)) ? (
        <div className="grid gap-6 xl:grid-cols-[1.2fr_0.8fr]">
          <div ref={latestRestoreRef} data-testid="restore-latest-job" className="scroll-mt-4 rounded-lg border bg-card p-5 shadow-xs">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold text-foreground">{t('restoreWizard.latestRestoreJob')}</h3>
                <p className="text-sm text-muted-foreground">
                  {t('restoreWizard.statusAndResultDetailsForTheMostRecently')} </p>
              </div>
              {latestKnownRestore?.id ? (
                <div className="flex items-center gap-2">
                  {isCancellableFileRestore(latestKnownRestore) ? (
                    <button
                      type="button"
                      onClick={() => setCancelRequest(latestKnownRestore)}
                      disabled={cancellingRestoreId === latestKnownRestore.id}
                      className="inline-flex items-center gap-2 rounded-md border border-destructive/40 px-3 py-1.5 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
                    >
                      <XCircle className="h-3.5 w-3.5" />
                      {cancellingRestoreId === latestKnownRestore.id
                        ? t('restoreWizard.cancellingRestore')
                        : t('restoreWizard.cancelRestore')}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => void fetchRestoreJob(latestKnownRestore.id)}
                    className="inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    {t('restoreWizard.refresh')} </button>
                </div>
              ) : null}
            </div>

            {latestKnownRestore ? (
              <div className="mt-4 space-y-4">
                <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
                  <div className="rounded-md border bg-muted/20 p-4">
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('restoreWizard.status')}</p>
                    <p className="mt-2 text-sm font-semibold text-foreground">{restoreStatus(`${latestKnownRestore.status}`)}</p>
                  </div>
                  <div className="rounded-md border bg-muted/20 p-4">
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('restoreWizard.created')}</p>
                    <p className="mt-2 text-sm font-semibold text-foreground">{formatTimestamp(latestKnownRestore.createdAt)}</p>
                  </div>
                  <div className="rounded-md border bg-muted/20 p-4">
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('restoreWizard.restoredFiles')}</p>
                    <p className="mt-2 text-sm font-semibold text-foreground">{latestKnownRestore.restoredFiles ?? '--'}</p>
                  </div>
                  <div className="rounded-md border bg-muted/20 p-4">
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('restoreWizard.restoredSize')}</p>
                    <p className="mt-2 text-sm font-semibold text-foreground">{formatBytes(latestKnownRestore.restoredSize, '--')}</p>
                  </div>
                </div>

                {latestKnownRestore.errorSummary ? (
                  <div className="rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive-ink">
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                      <span>{latestKnownRestore.errorSummary}</span>
                    </div>
                    <BackupErrorDetail detail={latestKnownRestore.resultDetails?.errorDetail} />
                  </div>
                ) : null}

                {Array.isArray(latestKnownRestore.resultDetails?.warnings) && latestKnownRestore.resultDetails.warnings.length > 0 ? (
                  <div className="rounded-md border border-warning/30 bg-warning/5 px-4 py-3 text-sm text-warning-ink">
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                      <div>
                        <p className="font-medium">{t('restoreWizard.warnings')}</p>
                        <ul className="mt-1 space-y-1 text-xs">
                          {latestKnownRestore.resultDetails.warnings.map((warning) => (
                            <li key={warning}>{warning}</li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  </div>
                ) : null}

                <RestoreResultNotices result={latestKnownRestore.resultDetails} showUnattestedWarning={false} />

                <div className="grid gap-3">
                  <div className="rounded-md border border-dashed bg-muted/20 p-4">
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('restoreWizard.commandTarget')}</p>
                    <p data-testid="restore-job-summary" className="mt-2 text-sm font-semibold text-foreground">
                      <RestoreDeviceName job={latestKnownRestore} name={restoreDevice(latestKnownRestore)} /> · {restoreKindLabel(latestKnownRestore)}
                    </p>
                    <p className="mt-1 text-xs text-foreground">{t('restoreWizard.targetPath')} {latestKnownRestore.targetPath ?? t('restoreWizard.stagingFolder')}</p>
                    {latestKnownRestore.restoredTo ? (
                      <p data-testid="restore-job-restored-to" className="mt-1 break-all text-xs text-foreground">
                        {t('restoreWizard.restoredTo')} {latestKnownRestore.restoredTo}
                      </p>
                    ) : null}
                    <p className="mt-1 text-xs text-foreground">{t('restoreWizard.completed')} {formatTimestamp(latestKnownRestore.completedAt)}</p>
                    {latestKnownRestore.commandId ? (
                      <details className="mt-2 text-xs text-muted-foreground">
                        <summary className="cursor-pointer">{t('restoreWizard.commandDetails')}</summary>
                        <div className="mt-1 flex items-center gap-2">
                          <code className="break-all">{latestKnownRestore.commandId}</code>
                          <button
                            type="button"
                            onClick={() => void copyCommandId(latestKnownRestore.commandId as string)}
                            className="rounded border px-2 py-0.5 text-xs font-medium text-foreground hover:bg-muted"
                          >
                            {t('restoreWizard.copyCommandId')}
                          </button>
                        </div>
                      </details>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : restoreHistoryLoading ? (
              <Loader2 className="mt-4 h-4 w-4 animate-spin text-muted-foreground" aria-hidden="true" />
            ) : (
              <p className="mt-4 text-sm text-muted-foreground">{t('restoreWizard.noRestoreHistoryYet')}</p>
            )}
          </div>

          <div className="rounded-lg border bg-card p-5 shadow-xs">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold text-foreground">{t('restoreWizard.recentRestoreHistory')}</h3>
                <p className="text-sm text-muted-foreground">
                  {t('restoreWizard.mostRecentRestoreJobsForThisOrganization')} </p>
              </div>
              {restoreHistoryLoading ? <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" /> : null}
            </div>

            <div className="mt-4 space-y-3">
              {restoreHistory.length === 0 ? (restoreHistoryLoading || restoreHistoryFailed ? null : (
                <div className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">
                  {t('restoreWizard.noRestoreHistoryYet')} </div>
              )) : (
                restoreHistory.map((job) => {
                  const tone = restoreTone(`${job.status}`);
                  const { className: toneClass, Icon: ToneIcon } = RESTORE_TONES[tone];
                  return (
                    <div key={job.id} className="rounded-md border px-4 py-3">
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <p className="truncate text-sm font-semibold text-foreground">
                            <RestoreDeviceName job={job} name={restoreDevice(job)} />
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {restoreKindLabel(job)} · {formatTimestamp(job.createdAt)}
                          </p>
                        </div>
                        <span
                          data-testid={`restore-history-status-${job.id}`}
                          data-tone={tone}
                          className={cn('inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-medium', toneClass)}
                        >
                          <ToneIcon className="h-3.5 w-3.5" />
                          {restoreStatus(`${job.status}`)}
                        </span>
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                        <span>{t('restoreWizard.files2')} {job.restoredFiles ?? '--'}</span>
                        <span>{t('restoreWizard.size')} {formatBytes(job.restoredSize, '--')}</span>
                      </div>
                      {job.errorSummary ? (
                        <p className="mt-2 line-clamp-2 text-xs text-destructive">{job.errorSummary}</p>
                      ) : null}
                      <BackupErrorDetail detail={job.resultDetails?.errorDetail} />
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      ) : null}
      <ConfirmDialog
        open={pendingFolder !== null}
        onClose={() => setPendingFolder(null)}
        onConfirm={() => {
          if (!pendingFolder) return;
          const { item } = pendingFolder;
          setPendingFolder(null);
          applyFolderToggle(item);
        }}
        title={t('restoreWizard.largeFolderSelectionTitle')}
        message={t('restoreWizard.confirmLargeFolderSelection', {
          count: pendingFolder?.total ?? 0,
          formatted: formatNumber(pendingFolder?.total ?? 0),
        })}
        variant="warning"
        dialogTestId="restore-large-folder-dialog"
        confirmTestId="restore-large-folder-confirm"
      />
    </div>
  );
}
