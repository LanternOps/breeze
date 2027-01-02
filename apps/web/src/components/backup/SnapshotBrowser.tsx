import { isPrivateRefusal } from './snapshotCoverage';
import { ProtectedRestorePoint } from './ProtectedRestorePoint';
import { SeedRestoreNotice, groupSnapshotsByDevice, snapshotDeviceKey } from './RestoreSnapshotStep';
import SnapshotPicker from './SnapshotPicker';
import type { ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  Database,
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  FolderOpen,
  RefreshCw,
  Search,
} from 'lucide-react';
import { cn, marginLeftPxClass } from '@/lib/utils';
import { formatDateTime as formatUserDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { fetchWithAuth } from '../../stores/auth';
import HashLink from '../shared/HashLink';
import { buildRestoreHash } from './restoreHash';
import { ErrorState } from '../shared/states/ErrorState';
import ReadFailed from '../shared/ReadFailed';
import SnapshotIntegrityBadge, { snapshotIntegrityTone } from './SnapshotIntegrityBadge';
import {
  LARGE_FOLDER_SELECTION_THRESHOLD,
  folderCheckState,
  selectedFolderFileTotal,
} from './folderSelection';
import { formatBytes } from './backupDashboardHelpers';
import SnapshotIndexNotice from './SnapshotIndexNotice';
import { indexNoticeKind, parseSnapshotIndexView, useSnapshotIndexState } from './snapshotIndexState';
import { useTranslation } from 'react-i18next';
import { useStableT } from '@/lib/i18n/useStableT';
import { useHashParam } from '@/lib/useHashParam';
import { DeviceNameLink } from './DeviceNameLink';
import { LinkNotFound, useLinkNotFound } from './LinkNotFound';
import { useKeptFocus } from './useKeptFocus';
import { foldersDownTo } from './snapshotAddress';
import {
  SnapshotProtectionQuestion,
  effectiveEnforcement,
  immutableUntilAfter,
  protectionDoneText,
  type AskedProtection,
  type ProtectionAction,
} from './SnapshotProtectionQuestion';
import { retentionBlockedMessageKey, showsRetentionBlockedReason, type RetentionBlockedReason } from './retentionBlockedReason';
import { handleActionError, runAction } from '@/lib/runAction';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import '../../lib/i18n';

type BackupType = 'file' | 'system_image' | 'database' | 'application';

type Snapshot = {
  coverageKind?: string | null;
  deviceId?: string | null;
  /** The backup job that made it: a link may name the snapshot by that. */
  jobId?: string | null;
  id: string;
  label: string | null;
  // Display name (then hostname) of the backed-up device, attached by
  // GET /backup/snapshots; null when the lookup finds none.
  deviceName?: string | null;
  createdAt: string;
  backupType?: BackupType;
  sizeBytes: number | null;
  fileCount: number | null;
  location: string | null;
  seedProtectedSince?: string | null;
  expiresAt: string | null;
  legalHold: boolean;
  legalHoldReason: string | null;
  legalHoldSource?: 'policy' | 'manual' | null;
  isImmutable: boolean;
  immutableUntil: string | null;
  immutabilityEnforcement: 'application' | 'provider' | null;
  requestedImmutabilityEnforcement: 'application' | 'provider' | null;
  immutabilityFallbackReason: string | null;
  /** What keeps retention from removing it; a value this build does not know reads as a generic message. */
  retentionBlockedReason?: RetentionBlockedReason | (string & {}) | null;
  // GET /backup/snapshots; absent on an older API.
  integrityStatus?: string | null;
  bareMetalRestorable?: boolean | null;
  bareMetalReasons?: string[] | null;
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

// #8230: the browse endpoint returns ONE directory level per request, paged by
// an opaque cursor. Directories are fetched when first expanded/selected.
type DirState = {
  items: SnapshotTreeItem[];
  nextCursor: string | null;
  loading: boolean;
};

const ROOT_DIR = '/';

type BrowseProblem = { dir: string; cursor?: string | null; kind: 'timeout' | 'error' };

type SearchHit = {
  name: string;
  path: string;
  type: 'file' | 'directory';
  sizeBytes?: number;
};
type SearchStatus = 'idle' | 'loading' | 'ready' | 'timeout' | 'error';

const SEARCH_DEBOUNCE_MS = 300;
const SEARCH_MIN_CHARS = 2;

function searchUrl(snapshotId: string, q: string, cursor?: string | null): string {
  const params = [`q=${encodeURIComponent(q)}`];
  if (cursor) params.push(`cursor=${encodeURIComponent(cursor)}`);
  return `/backup/snapshots/${snapshotId}/search?${params.join('&')}`;
}

/** The API answers 503 `index_query_timeout` when an index query ran too long (#11026). */
async function isIndexQueryTimeout(response: Response): Promise<boolean> {
  if (response.status !== 503) return false;
  const body = await response.json().catch(() => null);
  return body?.code === 'index_query_timeout';
}

/** The most entries the server lists at once, and how many such pages are read to count one folder. */
const COUNT_PAGE_SIZE = 1000;
const MAX_COUNT_READS = 20;

function browseUrl(snapshotId: string, dir: string, cursor?: string | null, limit?: number): string {
  const params: string[] = [];
  if (dir !== ROOT_DIR) params.push(`dir=${encodeURIComponent(dir)}`);
  if (cursor) params.push(`cursor=${encodeURIComponent(cursor)}`);
  if (limit) params.push(`limit=${limit}`);
  return `/backup/snapshots/${snapshotId}/browse${params.length ? `?${params.join('&')}` : ''}`;
}

// The picker asks for the device before, so its text does not name it.
// The time tells two backups of one day apart: a label holds a date at most.
function snapshotOptionLabel(snapshot: Snapshot, typeLabel: string | null): string {
  return [
    snapshot.label ?? snapshot.id,
    snapshot.createdAt ? formatDateTime(snapshot.createdAt) : null,
    typeLabel,
  ].filter(Boolean).join(' — ');
}

function formatDateTime(value: string | null | undefined): string {
  return formatUserDateTime(value, {
    fallback: '-',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export default function SnapshotBrowser() {
  const { t } = useTranslation(['backup', 'common']);
  const stableT = useStableT(t);
  const typeLabel = (type: BackupType | undefined): string | null => {
    switch (type) {
      case 'system_image': return t('backupJobList.kind.system_image');
      case 'database': return t('snapshotBrowser.typeDatabase');
      case 'application': return t('snapshotBrowser.typeApplication');
      default: return null;
    }
  };
  // <option> text cannot hold the badge element, so the picker spells the status out.
  const integrityLabel = (status?: string | null): string | null => {
    const tone = snapshotIntegrityTone(status);
    return tone ? t(/* i18n-dynamic */ `snapshotIntegrityBadge.${tone}`) : null;
  };
  const [snapshots, setSnapshots] = useState<Snapshot[]>([]);
  // The device of a snapshot that was refused: another one of it is chosen by hand.
  const [refusedOn, setRefusedOn] = useState<string | null>(null);
  const needsSelection = refusedOn !== null;
  const [selectedSnapshotId, setSelectedSnapshotId] = useState('');
  // The chosen snapshot, its open folder and the search are in the address, so a reload shows them again.
  const [linkedSnapshot, setLinkedSnapshot] = useHashParam('snapshot');
  const [linkedFolder, setLinkedFolder] = useHashParam('folder');
  const [linkedSearch, setLinkedSearch] = useHashParam('q');
  const folderOfAddress = useRef(linkedFolder);
  folderOfAddress.current = linkedFolder;
  // A folder or a search is one of a snapshot: the address names both, also for the newest that opened by itself.
  const shownSnapshot = useRef(selectedSnapshotId);
  shownSnapshot.current = selectedSnapshotId;
  const nameSnapshot = useCallback(() => {
    if (shownSnapshot.current) setLinkedSnapshot(shownSnapshot.current);
  }, [setLinkedSnapshot]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selectedFolder, showFolder] = useState(ROOT_DIR);
  // The table and its pressed button make way for the folder: the focus goes to the path above it.
  const pathRef = useRef<HTMLHeadingElement>(null);
  const openedInTable = useRef<{ byKeyboard: boolean } | null>(null);
  useEffect(() => {
    if (!openedInTable.current) return;
    // After a press with the mouse the page stays where the person scrolled it.
    pathRef.current?.focus({ preventScroll: !openedInTable.current.byKeyboard });
    openedInTable.current = null;
  }, [selectedFolder]);
  const setSelectedFolder = (dir: string) => {
    showFolder(dir);
    if (dir !== ROOT_DIR) nameSnapshot();
    setLinkedFolder(dir === ROOT_DIR ? '' : dir);
  };
  const [dirs, setDirs] = useState<Record<string, DirState>>({});
  // Bumped on every snapshot change so a slow page for a previous snapshot
  // can never land in the new snapshot's directory cache.
  const browseEpoch = useRef(0);
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  /** The list was read at least once: a later read keeps the page, and the button that asked for it. */
  const [listRead, setListRead] = useState(false);
  const [error, setError] = useState<string>();
  /** The last read of the list failed. Stays until one succeeds, so that Retry keeps the focus. */
  const [readFailed, setReadFailed] = useState(false);
  const [reason, setReason] = useState('');
  const [pendingProtection, setPendingProtection] = useState<AskedProtection | null>(null);
  const [immutableDays, setImmutableDays] = useState(30);
  const [immutabilityMode, setImmutabilityMode] = useState<'application' | 'provider'>('application');
  const [actionLoading, setActionLoading] = useState(false);
  const actionInFlight = useRef(false);
  /** A change was under way at the last render. */
  const changed = useRef(false);
  const { hold: holdChange, land: landChange } = useKeptFocus();
  const { hold: holdRead, land: landRead } = useKeptFocus();
  const readButton = useRef<HTMLButtonElement>(null);
  const reasonField = useRef<HTMLInputElement>(null);
  const [actionMessage, setActionMessage] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  // #11026 search. `searchInput` is what is typed; `searchQuery` is the debounced
  // value that is actually sent. `searchSeq` orders requests so a slow answer for
  // an older query can never overwrite a newer one.
  const [searchInput, setSearchInput] = useState(linkedSearch);
  const [searchQuery, setSearchQuery] = useState(linkedSearch.trim().length >= SEARCH_MIN_CHARS ? linkedSearch : '');
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [searchCursor, setSearchCursor] = useState<string | null>(null);
  const [searchStatus, setSearchStatus] = useState<SearchStatus>('idle');
  const [searchLoadingMore, setSearchLoadingMore] = useState(false);
  const [searchRefresh, setSearchRefresh] = useState(0);
  const searchSeq = useRef(0);
  // The directory whose last browse failed or timed out (#11026), and the page asked for, to offer a retry.
  const [browseProblem, setBrowseProblem] = useState<BrowseProblem | null>(null);

  // #11026: while the file list is being built nothing is cached that is worth
  // keeping, so its arrival starts the tree again from the root.
  const { view: indexView, reportView: reportIndexView, retry: retryIndex, retrying: retryingIndex } = useSnapshotIndexState({
    snapshotId: selectedSnapshotId,
    onReady: () => {
      browseEpoch.current += 1;
      setDirs({});
      openTree();
      setSearchRefresh((n) => n + 1);
    },
  });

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
      setListRead(true);
      setReadFailed(false);
    } catch (err) {
      console.error('Failed to fetch snapshots', err);
      setReadFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchSnapshots();
  }, [fetchSnapshots]);

  const linked = linkedSnapshot ? snapshots.find(({ id, jobId }) => id === linkedSnapshot || jobId === linkedSnapshot) : undefined;
  const forgetLink = useCallback(() => {
    setLinkedFolder('');
    setLinkedSnapshot('');
  }, [setLinkedFolder, setLinkedSnapshot]);
  const [linkNotFound, dismissLinkNotFound] = useLinkNotFound({
    id: linkedSnapshot,
    found: linked !== undefined,
    listed: !loading && !error && !readFailed,
    clear: forgetLink,
  });
  // Nothing is chosen across devices: a snapshot opens by itself only when all are of one device.
  const groups = useMemo(() => groupSnapshotsByDevice(snapshots), [snapshots]);
  const firstId = groups.length === 1 ? groups[0]!.snapshots[0]!.id : '';
  // Back from a linked snapshot to the plain tab opens what the plain tab opens.
  const wasLinked = useRef(false);
  useEffect(() => {
    if (linked) {
      if (needsSelection) setError(undefined);
      setRefusedOn(null);
      setSelectedSnapshotId(linked.id);
    } else if (!needsSelection && !linkedSnapshot && (wasLinked.current || !snapshots.some(({ id }) => id === selectedSnapshotId))) {
      setSelectedSnapshotId(firstId);
    }
    wasLinked.current = linkedSnapshot !== '';
  }, [linked, linkedSnapshot, selectedSnapshotId, snapshots, firstId, needsSelection]);
  // What is open. The effect above follows one render after the answer: until then, what it will open (#6456).
  const openId = needsSelection ? '' : selectedSnapshotId || linked?.id || (linkedSnapshot ? '' : firstId);
  const openSnapshot = snapshots.find(({ id }) => id === openId);
  const deviceOf = openSnapshot ? snapshotDeviceKey(openSnapshot) : refusedOn ?? (groups.length === 1 ? groups[0]!.key : null);
  const deviceKey = groups.some(({ key }) => key === deviceOf) ? deviceOf : null;
  const openDevice = useRef(deviceKey);
  openDevice.current = deviceKey;
  const asksDevice = snapshots.length > 0 && deviceKey === null;
  const openLinked = (id: string) => {
    setLinkedFolder('');
    setLinkedSnapshot(id);
  };

  const removePrivatePoint = useCallback(() => {
    setSnapshots(points => points.filter(point => point.id !== selectedSnapshotId));
    setRefusedOn(openDevice.current ?? '');
    setSelectedSnapshotId('');
    forgetLink();
    setSearchInput('');
    setSearchQuery('');
    setError(t('parts.private'));
  }, [selectedSnapshotId, forgetLink, t]);

  const loadDir = useCallback(async (dir: string, cursor?: string | null) => {
    if (!selectedSnapshotId) return;
    const epoch = browseEpoch.current;
    setDirs((prev) => ({
      ...prev,
      [dir]: { items: prev[dir]?.items ?? [], nextCursor: prev[dir]?.nextCursor ?? null, loading: true },
    }));
    try {
      const response = await fetchWithAuth(browseUrl(selectedSnapshotId, dir, cursor));
      if (!response.ok) {
        if (await isPrivateRefusal(response)) {
          if (epoch === browseEpoch.current) removePrivatePoint();
          return;
        }
        if (await isIndexQueryTimeout(response)) {
          if (epoch !== browseEpoch.current) return;
          setDirs((prev) => {
            const existing = prev[dir];
            if (!existing || existing.items.length === 0) {
              const { [dir]: _dropped, ...rest } = prev;
              return rest;
            }
            return { ...prev, [dir]: { ...existing, loading: false } };
          });
          setBrowseProblem({ dir, cursor, kind: 'timeout' });
          return;
        }
        throw new Error('Failed to browse snapshot');
      }
      const payload = await response.json();
      if (epoch !== browseEpoch.current) return;
      setBrowseProblem((prev) => (prev?.dir === dir ? null : prev));
      const items = Array.isArray(payload?.data) ? payload.data as SnapshotTreeItem[] : [];
      setDirs((prev) => ({
        ...prev,
        [dir]: {
          items: cursor ? [...(prev[dir]?.items ?? []), ...items] : items,
          nextCursor: typeof payload?.nextCursor === 'string' ? payload.nextCursor : null,
          loading: false,
        },
      }));
      if (dir === ROOT_DIR && !cursor) reportIndexView(parseSnapshotIndexView(payload));
    } catch (err) {
      if (epoch !== browseEpoch.current) return;
      // A first-page failure must leave the directory "not loaded" so
      // expanding/selecting it again retries; only keep an entry that already
      // holds earlier pages (a failed "Load more").
      setDirs((prev) => {
        const existing = prev[dir];
        if (!existing || existing.items.length === 0) {
          const { [dir]: _dropped, ...rest } = prev;
          return rest;
        }
        return { ...prev, [dir]: { ...existing, loading: false } };
      });
      console.error('Failed to browse snapshot', err);
      setBrowseProblem({ dir, cursor, kind: 'error' });
    }
  }, [selectedSnapshotId, reportIndexView, removePrivatePoint]);

  /** The root, or the folder of the address with every folder on the way to it. */
  const openTree = useCallback(() => {
    const folder = folderOfAddress.current || ROOT_DIR;
    const open = [ROOT_DIR, ...foldersDownTo(folder)];
    setExpanded(new Set(open));
    showFolder(folder);
    for (const dir of open) void loadDir(dir);
  }, [loadDir]);

  // Reset + load the open folder whenever the snapshot changes.
  useEffect(() => {
    browseEpoch.current += 1;
    setDirs({});
    setSelectedFiles(new Set());
    setBrowseProblem(null);
    if (selectedSnapshotId) openTree();
    else showFolder(ROOT_DIR);
  }, [selectedSnapshotId, openTree]);

  // What is searched goes to the address; an address that changes by itself (Back, a link) is searched.
  const searched = useRef(searchQuery);
  useEffect(() => {
    searched.current = searchQuery;
    if (searchQuery) nameSnapshot();
    setLinkedSearch(searchQuery);
  }, [searchQuery, setLinkedSearch, nameSnapshot]);
  useEffect(() => {
    if (linkedSearch !== searched.current) setSearchInput(linkedSearch);
  }, [linkedSearch]);

  // Debounce typing; only a trimmed length of 2+ is ever sent (as typed).
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearchQuery(searchInput.trim().length >= SEARCH_MIN_CHARS ? searchInput : '');
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const runSearch = useCallback(async (cursor?: string | null) => {
    if (!selectedSnapshotId || !searchQuery) return;
    const seq = ++searchSeq.current;
    if (cursor) setSearchLoadingMore(true);
    else {
      setSearchStatus('loading');
      setSearchHits([]);
      setSearchCursor(null);
    }
    try {
      const response = await fetchWithAuth(searchUrl(selectedSnapshotId, searchQuery, cursor));
      if (!response.ok) {
        if (await isPrivateRefusal(response)) {
          if (seq === searchSeq.current) removePrivatePoint();
          return;
        }
        const timedOut = await isIndexQueryTimeout(response);
        if (seq !== searchSeq.current) return;
        setSearchStatus(timedOut ? 'timeout' : 'error');
        if (!timedOut) setError(stableT('snapshotBrowser.searchFailed'));
        return;
      }
      const payload = await response.json();
      if (seq !== searchSeq.current) return;
      const hits = Array.isArray(payload?.data) ? payload.data as SearchHit[] : [];
      setSearchHits((prev) => (cursor ? [...prev, ...hits] : hits));
      setSearchCursor(typeof payload?.nextCursor === 'string' ? payload.nextCursor : null);
      reportIndexView(parseSnapshotIndexView(payload));
      setSearchStatus('ready');
    } catch (err) {
      if (seq !== searchSeq.current) return;
      setSearchStatus('error');
      console.error('Failed to search snapshot', err);
      setError(stableT('snapshotBrowser.searchFailed'));
    } finally {
      if (seq === searchSeq.current) setSearchLoadingMore(false);
    }
  }, [selectedSnapshotId, searchQuery, reportIndexView, removePrivatePoint, stableT]);

  useEffect(() => {
    if (!searchQuery) {
      searchSeq.current += 1; // drop anything still in flight
      setSearchStatus('idle');
      setSearchHits([]);
      setSearchCursor(null);
      setSearchLoadingMore(false);
      return;
    }
    void runSearch();
  }, [runSearch, searchRefresh, searchQuery]);

  const ensureDirLoaded = (dir: string) => {
    if (!dirs[dir]) void loadDir(dir);
  };

  /** Checks the form, then asks first about everything but adding a hold. */
  const requestProtectionAction = (action: ProtectionAction, button: HTMLElement) => {
    if (actionInFlight.current) return;
    if (!reason.trim()) {
      setActionError(t('deviceBackupTab.protectionWords.reasonRequired'));
      return;
    }
    if (action === 'apply-immutability' && immutableDays < 1) {
      setActionError(t('deviceBackupTab.protectionWords.daysTooFew'));
      return;
    }
    setActionError(undefined);
    holdChange(button);
    if (action === 'apply-hold') void handleProtectionAction(action);
    else setPendingProtection(action);
  };

  const handleProtectionAction = useCallback(async (action: ProtectionAction) => {
    // Read at the press: a second press can come before the next render.
    if (!selectedSnapshotId || actionInFlight.current) return;
    actionInFlight.current = true;
    const trimmedReason = reason.trim();

    const path = (() => {
      switch (action) {
        case 'apply-hold':
          return `/backup/snapshots/${selectedSnapshotId}/legal-hold`;
        case 'release-hold':
          return `/backup/snapshots/${selectedSnapshotId}/legal-hold`;
        case 'apply-immutability':
          return `/backup/snapshots/${selectedSnapshotId}/immutability`;
        case 'release-immutability':
          return `/backup/snapshots/${selectedSnapshotId}/immutability/release`;
      }
    })();

    const selectedSnapshot = snapshots.find((snapshot) => snapshot.id === selectedSnapshotId) ?? null;
    const enforcement = effectiveEnforcement(selectedSnapshot, immutabilityMode);
    const body = action === 'apply-immutability'
      ? (
        selectedSnapshot?.isImmutable && selectedSnapshot.immutableUntil
          ? {
              reason: trimmedReason,
              extendUntil: immutableUntilAfter(selectedSnapshot, immutableDays),
              enforcement,
            }
          : { reason: trimmedReason, immutableDays, enforcement }
      )
      : { reason: trimmedReason };
    const method = action === 'release-hold' ? 'DELETE' : 'POST';

    try {
      setActionLoading(true);
      setActionError(undefined);
      setActionMessage(undefined);

      const payload = await runAction<{ data?: Partial<Snapshot> } & Partial<Snapshot>>({
        request: () => fetchWithAuth(path, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
        errorFallback: t('snapshotBrowser.protectionChangeFailed'),
      });

      const updated = payload?.data ?? payload ?? {};
      setSnapshots((prev) => prev.map((snapshot) => (
        snapshot.id === selectedSnapshotId
          ? {
              ...snapshot,
              ...updated,
              label: updated.label ?? snapshot.label,
            }
          : snapshot
      )));
      setActionMessage(protectionDoneText(t, action, enforcement, selectedSnapshot?.isImmutable === true));
      setReason('');
    } catch (err) {
      handleActionError(err, t('snapshotBrowser.protectionChangeFailed'));
    } finally {
      actionInFlight.current = false;
      setActionLoading(false);
    }
  }, [immutableDays, immutabilityMode, reason, selectedSnapshotId, snapshots, t]);
  // A hold that is set cannot be set again: the focus goes to the reason, where the next change begins.
  useEffect(() => {
    if (!actionLoading && changed.current) landChange(() => reasonField.current);
    changed.current = actionLoading;
  }, [actionLoading, landChange]);
  // A read that fails with nothing to show replaces the page, and the next one brings it back.
  useEffect(() => {
    if (!loading) landRead(() => readButton.current);
  }, [loading, landRead]);

  const selectedSnapshot = useMemo(
    () => snapshots.find((snapshot) => snapshot.id === selectedSnapshotId),
    [selectedSnapshotId, snapshots]
  );
  const partial = selectedSnapshot?.coverageKind === 'seed_checkpoint';
  const selectedSnapshotDisplayLabel = selectedSnapshot?.label ?? selectedSnapshot?.id ?? t('snapshotBrowser.snapshot');
  const visibleFiles = useMemo(
    () => (dirs[selectedFolder]?.items ?? [])
      .filter((item) => item.type === 'file')
      .map((item) => ({
        id: item.path,
        name: item.name,
        size: typeof item.sizeBytes === 'number' ? formatBytes(item.sizeBytes, '-') : undefined,
        modified: item.modifiedAt ? formatDateTime(item.modifiedAt) : undefined,
      })),
    [dirs, selectedFolder]
  );
  const visibleFolders = useMemo(
    () => (dirs[selectedFolder]?.items ?? []).filter((item) => item.type === 'directory'),
    [dirs, selectedFolder]
  );
  const folderCounts = useRef(new Map<string, number>());
  /**
   * The large folder that the question is about, what is asked for it, and how many files that would cover:
   * null when they could not be counted.
   */
  const [largeFolder, setLargeFolder] = useState<{
    snapshotId: string; path: string; name: string; files: number | null; from: 'tree' | 'search'; to: 'select' | 'restore';
  } | null>(null);
  // Selecting a folder stores its tree path; the API expands it to the indexed
  // files beneath it when the restore is created (#9628).
  const toggleFolder = (item: SnapshotTreeItem) => {
    const count = item.fileCount ?? 0;
    folderCounts.current.set(item.path, count);
    const state = folderCheckState(item.path, selectedFiles);
    // Covered by a selected ancestor folder: uncheck that one instead.
    if (state === 'checked' && !selectedFiles.has(item.path)) return;
    if (state !== 'checked' && count > 0) {
      const total = selectedFolderFileTotal(selectedFiles, folderCounts.current, count);
      if (total > LARGE_FOLDER_SELECTION_THRESHOLD) {
        setLargeFolder({ snapshotId: selectedSnapshotId, path: item.path, name: item.name, files: total, from: 'tree', to: 'select' });
        return;
      }
    }
    toggleFile(item.path);
  };
  // The question holds only while its folder is on screen: once another folder or
  // another backup is open it goes, and does not come back with that folder.
  const askedFolder = largeFolder
    && largeFolder.snapshotId === selectedSnapshotId
    && (largeFolder.from === 'tree' ? visibleFolders : searchHits).some((folder) => folder.path === largeFolder.path) ? largeFolder : null;
  const questionGone = largeFolder !== null && askedFolder === null;
  useEffect(() => {
    if (questionGone) setLargeFolder(null);
  }, [questionGone]);

  // A folder in the search result can hold files (one with its own mode or owner is recorded, #11235), and the
  // result does not say how many: the listing of its parent does.
  const countFolder = async (path: string): Promise<number | null> => {
    for (const dir of Object.values(dirs)) {
      const known = dir?.items.find((item) => item.type === 'directory' && item.path === path)?.fileCount;
      if (known !== undefined) return known;
    }
    const parent = path.slice(0, path.lastIndexOf('/')) || ROOT_DIR;
    let cursor: string | null = null;
    for (let reads = 0; reads < MAX_COUNT_READS; reads += 1) {
      const response = await fetchWithAuth(browseUrl(selectedSnapshotId, parent, cursor, COUNT_PAGE_SIZE));
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      const items = Array.isArray(payload?.data) ? payload.data as SnapshotTreeItem[] : [];
      const found = items.find((item) => item.type === 'directory' && item.path === path);
      if (found) return found.fileCount ?? null;
      cursor = typeof payload?.nextCursor === 'string' ? payload.nextCursor : null;
      // Folders come before files: behind the first file there is none.
      if (!cursor || items.some((item) => item.type === 'file')) return null;
    }
    return null;
  };
  const [countingFolder, setCountingFolder] = useState<string | null>(null);
  // Only the newest press counts, and only while its result is on screen.
  const newestCount = useRef(0);
  useEffect(() => () => {
    newestCount.current += 1;
    setCountingFolder(null);
  }, [selectedSnapshotId, searchQuery]);
  const selectedNow = useRef(selectedFiles);
  selectedNow.current = selectedFiles;
  const finishFolder = (path: string, to: 'select' | 'restore') => {
    if (to === 'select') setSelectedFiles((prev) => new Set(prev).add(path));
    else window.location.hash = buildRestoreHash(openId, [path]);
  };
  const takeFoundFolder = async (hit: SearchHit, to: 'select' | 'restore') => {
    if (to === 'select' && selectedFiles.has(hit.path)) {
      toggleFile(hit.path);
      return;
    }
    const mine = ++newestCount.current;
    setCountingFolder(hit.path);
    let count: number | null = null;
    try {
      count = await countFolder(hit.path);
    } catch (err) {
      console.error('Failed to count the files of a folder', err);
    }
    if (mine !== newestCount.current) return;
    setCountingFolder(null);
    if (count !== null) folderCounts.current.set(hit.path, count);
    const files = count === null || to === 'restore' ? count : selectedFolderFileTotal(selectedNow.current, folderCounts.current, count);
    // An empty folder adds nothing to restore, as in the tree.
    if (count === 0 || (files !== null && files <= LARGE_FOLDER_SELECTION_THRESHOLD)) finishFolder(hit.path, to);
    else setLargeFolder({ snapshotId: selectedSnapshotId, path: hit.path, name: hit.name, files, from: 'search', to });
  };
  const rootLoaded = dirs[ROOT_DIR] !== undefined && !dirs[ROOT_DIR]!.loading;
  const rootEmpty = rootLoaded && dirs[ROOT_DIR]!.items.length === 0;

  const toggleExpanded = (id: string) => {
    ensureDirLoaded(id);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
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

  // Folder ids are the directory's tree path, exactly what the API takes as `dir`.
  const renderTree = (item: SnapshotTreeItem | null, depth = 0): ReactNode => {
    const dirPath = item ? item.path : ROOT_DIR;
    const name = item ? item.name : t('snapshotBrowser.rootFolder');
    const state = dirs[dirPath];
    const isExpanded = expanded.has(dirPath);

    return (
      <div key={dirPath}>
        <div
          className={cn(
            'flex items-center gap-2 rounded-md px-2 py-1 text-sm',
            dirPath === selectedFolder ? 'bg-primary/10 text-foreground' : 'text-muted-foreground',
            marginLeftPxClass(depth * 14)
          )}
        >
          <button
            type="button"
            onClick={() => toggleExpanded(dirPath)}
            aria-expanded={isExpanded}
            aria-label={t('snapshotBrowser.subfoldersOf', { name })}
            className="text-muted-foreground"
          >
            {isExpanded ? (
              <ChevronDown className="h-4 w-4" />
            ) : (
              <ChevronRight className="h-4 w-4" />
            )}
          </button>
          <button
            onClick={() => {
              ensureDirLoaded(dirPath);
              setSelectedFolder(dirPath);
            }}
            data-print="keep"
            aria-current={dirPath === selectedFolder ? 'true' : undefined}
            className="flex items-center gap-2"
          >
            {isExpanded ? (
              <FolderOpen className="h-4 w-4" />
            ) : (
              <Folder className="h-4 w-4" />
            )}
            {name}
          </button>
        </div>
        {isExpanded && (
          <div className="space-y-1">
            {(state?.items ?? [])
              .filter((child) => child.type === 'directory')
              .map((child) => renderTree(child, depth + 1))}
            {state?.loading && (
              <div className={cn('px-2 py-1 text-xs text-muted-foreground', marginLeftPxClass((depth + 1) * 14))}>
                {t('common:stateParts.loading')}
              </div>
            )}
            {state?.nextCursor && !state.loading && (
              <button
                type="button"
                onClick={() => void loadDir(dirPath, state.nextCursor)}
                className={cn('px-2 py-1 text-xs text-primary hover:underline', marginLeftPxClass((depth + 1) * 14))}
              >
                {t('snapshotBrowser.searchLoadMore')}
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  // One problem is shown; the other folders on the way to the open one may have failed with it.
  const retryBrowse = () => {
    if (!browseProblem) return;
    void loadDir(browseProblem.dir, browseProblem.cursor);
    for (const dir of [ROOT_DIR, ...foldersDownTo(selectedFolder)]) {
      if (dir !== browseProblem.dir && !dirs[dir]) void loadDir(dir);
    }
  };
  const filesError = browseProblem && (
    <ErrorState
      testId="snapshot-files-error"
      title={t('snapshotBrowser.filesLoadFailed')}
      onRetry={retryBrowse}
    />
  );
  const breadcrumbs = selectedFolder.split('/').filter(Boolean);

  if (loading && !listRead) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-4 text-sm text-muted-foreground">{t('snapshotBrowser.loadingSnapshots')}</p>
        </div>
      </div>
    );
  }

  const pageError = error ?? (readFailed && !loading ? t('snapshotBrowser.loadFailed') : undefined);
  if (pageError && snapshots.length === 0) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p role="alert" className="text-sm text-destructive-ink">{pageError}</p>
        <button
          type="button"
          ref={readButton}
          onClick={(event) => {
            holdRead(event.currentTarget);
            void fetchSnapshots();
          }}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
        >
          {t('snapshotBrowser.tryAgain')} </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <ConfirmDialog
        open={askedFolder !== null}
        onClose={() => setLargeFolder(null)}
        onConfirm={() => {
          if (askedFolder) finishFolder(askedFolder.path, askedFolder.to);
          setLargeFolder(null);
        }}
        variant="warning"
        title={askedFolder?.to === 'restore'
          ? t('snapshotBrowser.largeFolderRestoreTitle', { name: askedFolder.name })
          : t('snapshotBrowser.largeFolderTitle', { name: askedFolder?.name ?? '' })}
        message={askedFolder?.files === null
          ? t('snapshotBrowser.largeFolderUncounted')
          : askedFolder?.to === 'restore'
            ? t('snapshotBrowser.largeFolderRestoreMessage', { files: formatNumber(askedFolder.files) })
            : t('snapshotBrowser.confirmLargeFolderSelection', { files: formatNumber(askedFolder?.files ?? 0) })}
        confirmLabel={askedFolder?.to === 'restore' ? t('snapshotBrowser.searchRestoreFolder') : t('snapshotBrowser.largeFolderConfirm')}
        confirmTestId="snapshot-large-folder-confirm"
        dialogTestId="snapshot-large-folder-dialog"
      />
      {linkNotFound && (
        <LinkNotFound text={t('snapshotBrowser.linkNotFound')} onClose={dismissLinkNotFound} testId="snapshot-link-not-found" />
      )}
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t('snapshotBrowser.snapshots')}</h2>
        <p className="text-sm text-muted-foreground">
          {t('snapshotBrowser.manageBackupRestorePointsInspectProtectionStateAnd')} </p>
      </div>

      <div className="rounded-lg border bg-card p-5 shadow-xs space-y-4">
        {readFailed && snapshots.length > 0 && (
          <ReadFailed
            variant="warning"
            message={t('common:stateParts.error.refreshFailed')}
            retrying={loading}
            onRetry={() => {
              if (document.activeElement instanceof HTMLElement) holdRead(document.activeElement);
              return fetchSnapshots();
            }}
            testId="snapshot-refresh-failed"
            retryTestId="snapshot-refresh-retry"
          />
        )}
        {/* There before its text, or a screen reader may miss it. */}
        <div role="status" className="space-y-4 empty:sr-only" data-testid="snapshot-results">
          {(error || actionError) && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
              {actionError ?? error}
            </div>
          )}
          {actionMessage && (
            <div className="rounded-md border border-success/40 bg-success/10 px-3 py-2 text-sm text-success-ink">
              {actionMessage}
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-end justify-between gap-3">
          {snapshots.length > 0 && (
            <SnapshotPicker
              groups={groups}
              deviceKey={deviceKey}
              onDeviceChange={(key) => {
                const newest = groups.find((group) => group.key === key)?.snapshots[0];
                if (newest) openLinked(newest.id);
              }}
              options={snapshots.filter((snapshot) => snapshotDeviceKey(snapshot) === deviceKey).map((snapshot) => ({
                id: snapshot.id,
                text: [
                  snapshotOptionLabel(snapshot, typeLabel(snapshot.backupType)),
                  snapshot.coverageKind === 'seed_checkpoint' ? t('seedRestore.partial') : null,
                  integrityLabel(snapshot.integrityStatus),
                ].filter(Boolean).join(' — '),
              }))}
              snapshotId={openId}
              onSnapshotChange={openLinked}
            />
          )}
          <button
            type="button"
            ref={readButton}
            aria-disabled={loading || undefined}
            onClick={(event) => {
              if (loading) return;
              holdRead(event.currentTarget);
              void fetchSnapshots();
            }}
            className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm font-medium text-muted-foreground hover:bg-accent aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            <RefreshCw className="h-4 w-4" />
            {t('snapshotBrowser.refresh')} </button>
        </div>

        {partial && <SeedRestoreNotice refreshing={loading} snapshot={selectedSnapshot} />}
        {selectedSnapshot && (
          <div className="grid gap-4 rounded-lg border bg-muted/15 p-4 lg:grid-cols-[1.1fr_0.9fr]">
            <div className="min-w-0 space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-foreground">{selectedSnapshotDisplayLabel}</span>
                <SnapshotIntegrityBadge status={selectedSnapshot.integrityStatus} />
                {selectedSnapshot.deviceName && (
                  <span data-testid="snapshot-device-name" className="min-w-0 max-w-full text-sm text-muted-foreground">
                    <DeviceNameLink id={selectedSnapshot.deviceId ?? ''} name={selectedSnapshot.deviceName} tone="muted" />
                  </span>
                )}
                {selectedSnapshot.backupType && selectedSnapshot.backupType !== 'file' && (
                  <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium text-foreground/70 dark:text-muted-foreground">
                    {typeLabel(selectedSnapshot.backupType)}
                  </span>
                )}
                {!partial && selectedSnapshot.bareMetalRestorable === true && (
                  <span data-testid="snapshot-bare-metal-ok" className="rounded-full border border-success/40 bg-success/10 px-2 py-0.5 text-xs font-medium text-success-ink">
                    {t('snapshotBrowser.bareMetalRestorable')}
                  </span>
                )}
                {selectedSnapshot.bareMetalRestorable === false && (
                  <span
                    data-testid="snapshot-bare-metal-no"
                    title={(selectedSnapshot.bareMetalReasons ?? []).join('; ')}
                    className="rounded-full border border-warning/40 bg-warning/10 px-2 py-0.5 text-xs font-medium text-warning-ink"
                  >
                    {t('snapshotBrowser.bareMetalNotRestorable')}
                  </span>
                )}
                {selectedSnapshot.legalHold && (
                  <span className="rounded-full border border-warning/40 bg-warning/10 px-2 py-0.5 text-xs font-medium text-warning-ink">
                    {t('snapshotBrowser.legalHold')} </span>
                )}
                {selectedSnapshot.isImmutable && (
                  <span className="rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary-ink">
                    {selectedSnapshot.immutabilityEnforcement === 'provider' ? t('deviceBackupTab.protectionWords.provider') : t('deviceBackupTab.protectionWords.application')}
                  </span>
                )}
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="rounded-md border bg-background p-3">
                  <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    <CalendarClock className="h-3.5 w-3.5" />
                    {t('snapshotBrowser.snapshotTiming')} </div>
                  <div className="mt-2 space-y-1 text-sm text-foreground">
                    <div>{t('snapshotBrowser.created')} {formatDateTime(selectedSnapshot.createdAt)}</div>
                    {selectedSnapshot.seedProtectedSince
                        ? <ProtectedRestorePoint since={selectedSnapshot.seedProtectedSince} />
                        : <div>{t('snapshotBrowser.expires')} {formatDateTime(selectedSnapshot.expiresAt)}</div>}
                    <div>{t('snapshotBrowser.immutableUntil')} {formatDateTime(selectedSnapshot.immutableUntil)}</div>
                  </div>
                </div>
                <div className="rounded-md border bg-background p-3">
                  <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    <Database className="h-3.5 w-3.5" />
                    {t('snapshotBrowser.snapshotDetails')} </div>
                  <div className="mt-2 space-y-1 text-sm text-foreground">
                    <div>{t('snapshotBrowser.size')} {formatBytes(selectedSnapshot.sizeBytes, '-')}</div>
                    <div>{t('snapshotBrowser.files')} {selectedSnapshot.fileCount ?? '-'}</div>
                    <div data-testid="snapshot-location" className="break-all">
                      {t('snapshotBrowser.location')}{' '}
                      <span className="text-muted-foreground">{selectedSnapshot.location ?? '-'}</span>
                    </div>
                  </div>
                </div>
              </div>

              {(selectedSnapshot.legalHoldReason || selectedSnapshot.immutabilityEnforcement) && (
                <div className="rounded-md border bg-background p-3 text-sm">
                  {selectedSnapshot.legalHoldReason && (
                    <div>
                      <span className="font-medium text-foreground">{t('snapshotBrowser.holdReason')}</span>{' '}
                      <span className="text-muted-foreground">{selectedSnapshot.legalHoldReason}</span>
                    </div>
                  )}
                  {selectedSnapshot.legalHoldSource && (
                    <div>
                      <span className="font-medium text-foreground">{t('snapshotBrowser.holdSource')}</span>{' '}
                      <span className="text-muted-foreground">
                        {selectedSnapshot.legalHoldSource === 'policy' ? t('deviceBackupTab.protectionWords.fromPolicy') : t('deviceBackupTab.protectionWords.manually')}
                      </span>
                    </div>
                  )}
                  {selectedSnapshot.immutabilityEnforcement && (
                    <div>
                      <span className="font-medium text-foreground">{t('snapshotBrowser.enforcement')}</span>{' '}
                      <span className="text-muted-foreground">
                        {selectedSnapshot.immutabilityEnforcement === 'provider'
                          ? t('deviceBackupTab.protectionWords.worm')
                          : t('deviceBackupTab.protectionWords.appCleanup')}
                      </span>
                    </div>
                  )}
                </div>
              )}

              {selectedSnapshot.requestedImmutabilityEnforcement === 'provider' &&
                selectedSnapshot.immutabilityEnforcement === 'application' && (
                  <div className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-warning-ink">
                    {t('snapshotBrowser.providerImmutabilityWasRequestedByPolicyButBreeze')} {selectedSnapshot.immutabilityFallbackReason && (
                      <div className="mt-1 text-xs text-warning-ink">
                        {t('snapshotBrowser.reason')} {selectedSnapshot.immutabilityFallbackReason}
                      </div>
                    )}
                  </div>
                )}
            </div>

            <div className="space-y-3 rounded-md border bg-background p-4">
              <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <AlertTriangle className="h-4 w-4 text-warning-strong" />
                {t('snapshotBrowser.protectionControls')} </div>
              <p className="text-xs text-muted-foreground">
                {t('snapshotBrowser.theseActionsApplyToTheSelectedSnapshotOnly')} </p>
              {selectedSnapshot.retentionBlockedReason && showsRetentionBlockedReason(selectedSnapshot) && (
                <p className="text-xs text-muted-foreground">
                  {t(/* i18n-dynamic */ retentionBlockedMessageKey(selectedSnapshot.retentionBlockedReason))}</p>
              )}
              <div>
                <label className="text-xs font-medium text-muted-foreground">{t('snapshotBrowser.reason2')}</label>
                <input
                  ref={reasonField}
                  aria-label={t('snapshotBrowser.reason2')}
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                  placeholder={t('snapshotBrowser.reasonForApplyingOrReleasingProtection')}
                  className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
                />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground">{t('snapshotBrowser.applicationImmutabilityDays')}</label>
                <input
                  aria-label={t('snapshotBrowser.applicationImmutabilityDays')}
                  type="number"
                  min={1}
                  max={3650}
                  value={immutableDays}
                  onChange={(event) => setImmutableDays(Number(event.target.value) || 30)}
                  className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
                />
              </div>
              <div>
                <label htmlFor="snapshot-immutability-enforcement" className="text-xs font-medium text-muted-foreground">{t('snapshotBrowser.immutabilityEnforcement')}</label>
                <select
                  id="snapshot-immutability-enforcement"
                  value={immutabilityMode}
                  onChange={(event) => setImmutabilityMode(event.target.value as 'application' | 'provider')}
                  className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
                >
                  <option value="application">{t('snapshotBrowser.applicationLevel')}</option>
                  <option value="provider">{t('snapshotBrowser.providerEnforced')}</option>
                </select>
              </div>
              {effectiveEnforcement(selectedSnapshot, immutabilityMode) === 'provider' && (
                <p data-testid="snapshot-provider-note" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground">
                  {t('snapshotBrowser.providerEnforcedImmutabilityCannotBeReleasedFromBreeze')} </p>
              )}
              <SnapshotProtectionQuestion
                action={pendingProtection}
                snapshot={selectedSnapshot}
                name={[selectedSnapshotDisplayLabel, selectedSnapshot.createdAt && formatDateTime(selectedSnapshot.createdAt)].filter(Boolean).join(', ')}
                chosen={immutabilityMode}
                days={immutableDays}
                formatTime={formatDateTime}
                onClose={() => setPendingProtection(null)}
                onConfirm={(action) => {
                  setPendingProtection(null);
                  void handleProtectionAction(action);
                }}
              />
              <div className="grid gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  disabled={selectedSnapshot.legalHold}
                  aria-disabled={actionLoading || undefined}
                  onClick={(event) => requestProtectionAction('apply-hold', event.currentTarget)}
                  className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm font-medium text-warning-ink disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                >
                  {actionLoading ? t('deviceBackupTab.protectionWords.working') : t('deviceBackupTab.protectionWords.applyHold')}
                </button>
                <button
                  type="button"
                  disabled={!selectedSnapshot.legalHold}
                  aria-disabled={actionLoading || undefined}
                  onClick={(event) => requestProtectionAction('release-hold', event.currentTarget)}
                  className="rounded-md border px-3 py-2 text-sm font-medium text-foreground disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                >
                  {t('snapshotBrowser.releaseLegalHold')} </button>
                <button
                  type="button"
                  aria-disabled={actionLoading || undefined}
                  onClick={(event) => requestProtectionAction('apply-immutability', event.currentTarget)}
                  className="rounded-md border border-primary/40 bg-primary/10 px-3 py-2 text-sm font-medium text-primary-ink disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                >
                  {selectedSnapshot.isImmutable ? t('deviceBackupTab.protectionWords.extend') : t('deviceBackupTab.protectionWords.apply')}
                </button>
                <button
                  type="button"
                  disabled={!selectedSnapshot.isImmutable || selectedSnapshot.immutabilityEnforcement === 'provider'}
                  aria-disabled={actionLoading || undefined}
                  onClick={(event) => requestProtectionAction('release-immutability', event.currentTarget)}
                  className="rounded-md border px-3 py-2 text-sm font-medium text-foreground disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                >
                  {t('snapshotBrowser.releaseAppImmutability')} </button>
              </div>
            </div>
          </div>
        )}

        {asksDevice ? (
          <div data-testid="snapshot-device-required" className="rounded-md border border-dashed bg-muted/30 p-4 text-sm text-muted-foreground">
            {t('snapshotBrowser.chooseTheDeviceToBrowse')}
          </div>
        ) : <div data-testid="snapshot-columns" className="grid grid-cols-1 gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
          <div className="rounded-md border bg-muted/10 p-3">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('snapshotBrowser.fileTree')}</h3>
            <div className="mt-3 space-y-1 text-sm">
              {browseProblem?.kind === 'timeout' && (
                <div data-testid="snapshot-browse-timeout" className="rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-warning-ink">
                  <p>{t('snapshotBrowser.browseTimeout')}</p>
                  <button
                    type="button"
                    data-testid="snapshot-browse-timeout-retry"
                    onClick={retryBrowse}
                    className="mt-1 font-medium text-primary-ink hover:underline"
                  >
                    {t('snapshotBrowser.tryAgain')}
                  </button>
                </div>
              )}
              {browseProblem?.kind === 'error' && browseProblem.dir !== selectedFolder && filesError}
              {rootLoaded && !rootEmpty ? (
                renderTree(null)
              ) : browseProblem?.kind === 'error' && browseProblem.dir === ROOT_DIR ? null : (
                <div className="rounded-md border border-dashed bg-muted/30 p-3 text-xs text-muted-foreground">
                  {t('snapshotBrowser.noFileTreeAvailable')} </div>
              )}
            </div>
          </div>

          <div className="space-y-4">
            <div className="space-y-1">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <input
                  type="search"
                  data-testid="snapshot-search-input"
                  value={searchInput}
                  onChange={(event) => setSearchInput(event.target.value)}
                  placeholder={t('snapshotBrowser.searchPlaceholder')}
                  aria-label={t('snapshotBrowser.searchPlaceholder')}
                  className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm"
                />
              </div>
              {searchInput.trim().length > 0 && searchInput.trim().length < SEARCH_MIN_CHARS && (
                <p className="text-xs text-muted-foreground">{t('snapshotBrowser.searchMinLength')}</p>
              )}
            </div>

            {searchQuery ? (
              <div className="space-y-3">
                {searchStatus === 'loading' && (
                  <p className="text-xs text-muted-foreground">{t('snapshotBrowser.searchLoading')}</p>
                )}
                {searchStatus === 'timeout' && (
                  <div data-testid="snapshot-search-timeout" className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-warning-ink">
                    <p>{t('snapshotBrowser.searchTimeout')}</p>
                    <button
                      type="button"
                      data-testid="snapshot-search-timeout-retry"
                      onClick={() => void runSearch()}
                      className="mt-1 text-xs font-medium text-primary-ink hover:underline"
                    >
                      {t('snapshotBrowser.tryAgain')}
                    </button>
                  </div>
                )}
                {searchStatus === 'ready' && indexNoticeKind(indexView) && (
                  <div className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
                    <SnapshotIndexNotice view={indexView} retrying={retryingIndex} onRetry={() => void retryIndex()} />
                  </div>
                )}
                {searchStatus === 'ready' && !indexNoticeKind(indexView) && searchHits.length === 0 && (
                  <div data-testid="snapshot-search-empty" className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
                    {t('snapshotBrowser.searchEmpty')}
                  </div>
                )}
                {searchHits.length > 0 && (
                  <ul data-testid="snapshot-search-results" className="divide-y divide-border rounded-lg border">
                    {searchHits.map((hit) => (
                      <li key={hit.path} className="flex items-center gap-3 px-3 py-2 text-sm">
                        <input
                          type="checkbox"
                          checked={selectedFiles.has(hit.path)}
                          disabled={countingFolder === hit.path}
                          onChange={() => (hit.type === 'directory' ? void takeFoundFolder(hit, 'select') : toggleFile(hit.path))}
                          aria-label={t('snapshotBrowser.selectFile', { name: hit.name })}
                          className="h-4 w-4"
                        />
                        {/* A folder hit is a directory entry, e.g. an empty folder (#11235). */}
                        {hit.type === 'directory'
                          ? <Folder data-testid="snapshot-search-hit-folder" className="h-4 w-4 shrink-0 text-muted-foreground" />
                          : <FileText data-testid="snapshot-search-hit-file" className="h-4 w-4 shrink-0 text-muted-foreground" />}
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium text-foreground">{hit.name}</div>
                          <div className="break-all text-xs text-muted-foreground">{hit.path}</div>
                        </div>
                        {typeof hit.sizeBytes === 'number' && (
                          <span className="shrink-0 text-xs text-muted-foreground">{formatBytes(hit.sizeBytes, '-')}</span>
                        )}
                        {hit.type === 'directory' ? (
                          // No link: opened in a new tab, it would pass the question about many files.
                          <button
                            type="button"
                            data-testid="snapshot-search-restore-folder"
                            disabled={countingFolder === hit.path}
                            onClick={() => void takeFoundFolder(hit, 'restore')}
                            className="shrink-0 text-xs font-medium text-primary underline-offset-2 hover:underline disabled:opacity-50"
                          >
                            {t('snapshotBrowser.searchRestoreFolder')}
                          </button>
                        ) : (
                          <HashLink
                            hash={buildRestoreHash(openId, [hit.path])}
                            data-testid="snapshot-search-restore-link"
                            className="shrink-0 text-xs font-medium text-primary underline-offset-2 hover:underline"
                          >
                            {t('snapshotBrowser.searchRestoreFile')}
                          </HashLink>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                {searchCursor && searchStatus === 'ready' && (
                  <button
                    type="button"
                    data-testid="snapshot-search-more"
                    disabled={searchLoadingMore}
                    onClick={() => void runSearch(searchCursor)}
                    className="text-xs font-medium text-primary hover:underline disabled:opacity-50"
                  >
                    {t('snapshotBrowser.searchLoadMore')}
                  </button>
                )}
              </div>
            ) : (
            <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h3 ref={pathRef} tabIndex={-1} data-testid="snapshot-path" className="min-w-0 break-words text-sm font-normal text-muted-foreground">
                <span className="font-semibold text-foreground">{t('snapshotBrowser.path')}</span>
                <span className="ml-2 text-muted-foreground">/</span>
                {breadcrumbs.map((crumb, index) => (
                  <span key={`${index}-${crumb}`} className="ml-2 text-muted-foreground">
                    {crumb}
                    {index < breadcrumbs.length - 1 && <span className="mx-1">/</span>}
                  </span>
                ))}
              </h3>
              {/* #6349: this sentence used to be dead copy — the restore
                  workflow it points at was never mounted. It is now the
                  Restore tab on this same dashboard, so the pointer is a real
                  link. #6456: the selected snapshot + checked files are now
                  carried into the wizard via the hash, so the operator isn't
                  made to re-select them there. */}
              <HashLink
                hash={openId ? buildRestoreHash(openId, Array.from(selectedFiles)) : 'restore'}
                data-testid="snapshot-browser-restore-link"
                className="text-xs font-medium text-primary underline-offset-2 hover:underline"
              >
                {t('snapshotBrowser.useTheRestoreWorkflowToRecoverOrExport')}
              </HashLink>
            </div>

            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full min-w-[400px]">
                <thead className="bg-muted/40 text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <tr>
                    <th className="px-4 py-3">{t('snapshotBrowser.select')}</th>
                    <th className="px-4 py-3">{t('snapshotBrowser.name')}</th>
                    <th className="px-4 py-3">{t('snapshotBrowser.size2')}</th>
                    <th className="px-4 py-3">{t('snapshotBrowser.modified')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {visibleFolders.map((folder) => (
                    <tr key={`d:${folder.path}`} className="text-sm text-foreground">
                      <td className="px-4 py-3">
                        <input
                          type="checkbox"
                          checked={folderCheckState(folder.path, selectedFiles) === 'checked'}
                          ref={(el) => {
                            if (el) el.indeterminate = folderCheckState(folder.path, selectedFiles) === 'partial';
                          }}
                          // Covered by a selected parent folder: uncheck that one instead.
                          disabled={folderCheckState(folder.path, selectedFiles) === 'checked' && !selectedFiles.has(folder.path)}
                          onChange={() => toggleFolder(folder)}
                          aria-label={t('snapshotBrowser.selectFolder', { name: folder.name })}
                          className="h-4 w-4"
                        />
                      </td>
                      <td className="px-4 py-3">
                        <button
                          type="button"
                          data-print="keep"
                          onClick={(event) => {
                            openedInTable.current = { byKeyboard: event.detail === 0 };
                            ensureDirLoaded(folder.path);
                            setSelectedFolder(folder.path);
                          }}
                          className="flex items-center gap-2 font-medium hover:underline"
                        >
                          <Folder className="h-4 w-4 text-muted-foreground" />
                          {folder.name}/
                        </button>
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {typeof folder.fileCount === 'number'
                          ? t('snapshotBrowser.folderFileCount', { count: folder.fileCount })
                          : ''}
                      </td>
                      <td className="px-4 py-3" />
                    </tr>
                  ))}
                  {visibleFiles.map((file) => (
                    <tr key={file.id} className="text-sm text-foreground">
                      <td className="px-4 py-3">
                        <input
                          type="checkbox"
                          checked={selectedFiles.has(file.id)}
                          onChange={() => toggleFile(file.id)}
                          aria-label={t('snapshotBrowser.selectFile', { name: file.name })}
                          className="h-4 w-4"
                        />
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          <FileText className="h-4 w-4 text-muted-foreground" />
                          {file.name}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">{file.size}</td>
                      <td className="px-4 py-3 text-muted-foreground">{file.modified}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {dirs[selectedFolder]?.nextCursor && !dirs[selectedFolder]?.loading && (
              <button
                type="button"
                onClick={() => void loadDir(selectedFolder, dirs[selectedFolder]?.nextCursor)}
                className="text-xs font-medium text-primary hover:underline"
              >
                {t('snapshotBrowser.searchLoadMore')}
              </button>
            )}

            {browseProblem?.kind === 'error' && browseProblem.dir === selectedFolder && filesError}
            {!needsSelection && visibleFiles.length === 0 && visibleFolders.length === 0 && !dirs[selectedFolder]?.loading && browseProblem === null && (
              <div className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
                {snapshots.length === 0
                  ? t('snapshotBrowser.noSnapshotsYetFilesAppearHere')
                  : !rootEmpty && rootLoaded
                  ? t('snapshotBrowser.pickFolder')
                  : indexNoticeKind(indexView)
                    ? <SnapshotIndexNotice view={indexView} retrying={retryingIndex} onRetry={() => void retryIndex()} />
                    : t('snapshotBrowser.noFiles')}
              </div>
            )}
            </>
            )}
          </div>
        </div>}
      </div>
    </div>
  );
}
