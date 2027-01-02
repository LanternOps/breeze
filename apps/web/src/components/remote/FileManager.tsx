import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import {
  Folder,
  FolderPlus,
  File,
  Upload,
  Download,
  RefreshCw,
  ChevronRight,
  Home,
  ArrowUp,
  Loader2,
  X,
  CheckCircle,
  AlertCircle,
  AlertTriangle,
  HardDrive,
  Sparkles,
  FileText,
  FileCode,
  FileImage,
  FileArchive,
  FileCog,
  Trash2,
  Copy,
  Move,
  History,
  Square,
  CheckSquare
} from 'lucide-react';
import { formatNumber } from '@/lib/i18n/format';
import { cn, leftPxClass, topPxClass, widthPercentClass } from '@/lib/utils';
import { fetchSystemTools, systemToolsTimeoutMs } from '@/lib/systemToolsFetch';
import { navigateTo as navigateToPage } from '@/lib/navigation';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { showToast } from '../shared/Toast';
import { buildBreadcrumbs, getParentPath, getPathBaseName, getPathRoot, isPathRoot, isInsideRemoteFolder, wouldReplaceParent,
  isSameRemoteFolder, isWindowsPath, joinRemotePath, nameComparer, surelyOneName } from './filePathUtils';
import {
  isUnverifiedWrite,
  uploadFile,
  summarizeBulkResults,
  bulkReasons,
  UnverifiedOperationError,
  type FileOpResult,
} from './fileOperations';
import FolderPickerDialog from './FolderPickerDialog';
import DeleteConfirmDialog from './DeleteConfirmDialog';
import NewFolderDialog from './NewFolderDialog';
import ReplaceNamesDialog from './ReplaceNamesDialog';
import TrashView, { type PurgeNote } from './TrashView';
import FileActivityPanel from './FileActivityPanel';
import type { FileActivity } from './FileActivityPanel';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useTranslation } from 'react-i18next';
import { AGENT_MAX_FILE_READ_BYTES, ERROR_CODES } from '@breeze/shared';
import { i18n } from '@/lib/i18n';
import '@/lib/i18n';
import { randomUuid } from '@/lib/randomUuid';
import { STICKY_TABLE_HEAD } from '@/components/shared/stickyTableHead';

export type FileEntry = {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size?: number;
  modified?: string;
  permissions?: string;
  /**
   * macOS Finder alias that the agent resolved. `type` reflects the target's
   * kind (so a folder alias navigates and a file alias downloads), while
   * `path`/`size`/`modified` still describe the alias file itself.
   */
  isAlias?: boolean;
  aliasTarget?: string;
};

export type TransferItem = {
  id: string;
  filename: string;
  direction: 'upload' | 'download';
  status: 'pending' | 'transferring' | 'completed' | 'failed' | 'unverified' | 'cancelled';
  progress: number;
  size: number;
  error?: string;
};

export type DriveInfo = {
  letter?: string;
  mountPoint: string;
  label?: string;
  fileSystem?: string;
  totalBytes: number;
  freeBytes: number;
  driveType?: string;
};

export type FileManagerProps = {
  deviceId: string;
  deviceHostname: string;
  sessionId?: string;
  initialPath: string;
  osType?: string;
  onError?: (error: string) => void;
  className?: string;
};

// Fetch abort rejections are DOMExceptions named 'AbortError'. DOMException is
// not `instanceof Error` in every runtime (Node/jsdom included), so match on
// the name instead.
function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && (error as { name?: unknown }).name === 'AbortError';
}

// runAction replaces the API's text with the `errors:<CODE>` translation. For
// these codes that translation is generic ("Unable to reach the device's
// agent"), so keep the agent's own reason, such as a denied system path. An
// unverified failure also keeps its text: that warning is what stops a retry.
const AGENT_REASON_CODES: ReadonlySet<string> = new Set([
  ERROR_CODES.AGENT_COMMAND_REJECTED,
  ERROR_CODES.AGENT_EXECUTION_FAILED,
]);

/** The device may have done the work, and nobody can say: see `isUnverifiedWrite`. */
const outcomeUnknown = (err: unknown): err is ActionError =>
  err instanceof ActionError && isUnverifiedWrite(err.status, err.body);

/** The most entries the agent lists. A copy or a move needs all names of its target. */
const FULL_LISTING_LIMIT = 5000;

/** A Finder alias that leads to a folder is listed as one, and is a file. */
const isRealFolder = (entry: FileEntry) => entry.type === 'directory' && !entry.isAlias;

function isUnverifiedBody(body: unknown): boolean {
  return typeof body === 'object' && body !== null
    && (body as { unverified?: unknown }).unverified === true;
}

// The API's text for a device that is plainly offline. DEVICE_OFFLINE also covers
// a device that is updating or quarantined; the translation calls those "offline"
// too, which sends a technician looking for a network fault, so any other text
// under this code names the real state and is kept.
const PLAIN_OFFLINE_TEXT = 'The device is offline.';

function agentReason(code: string, _message: string, body?: unknown): string | undefined {
  const error = typeof body === 'object' && body !== null
    ? (body as { error?: unknown }).error
    : undefined;
  if (typeof error !== 'string' || !error) return undefined;
  if (AGENT_REASON_CODES.has(code) || isUnverifiedBody(body)) return error;
  if (code === ERROR_CODES.DEVICE_OFFLINE && error !== PLAIN_OFFLINE_TEXT) return error;
  return undefined;
}

// Get file icon based on extension
function getFileIcon(filename: string) {
  const ext = filename.split('.').pop()?.toLowerCase();

  const codeExtensions = ['js', 'ts', 'jsx', 'tsx', 'py', 'rb', 'go', 'rs', 'java', 'c', 'cpp', 'h', 'cs', 'php'];
  const imageExtensions = ['jpg', 'jpeg', 'png', 'gif', 'svg', 'webp', 'ico', 'bmp'];
  const archiveExtensions = ['zip', 'tar', 'gz', 'rar', '7z', 'bz2', 'xz'];
  const configExtensions = ['json', 'yaml', 'yml', 'toml', 'ini', 'conf', 'xml'];

  if (codeExtensions.includes(ext || '')) return FileCode;
  if (imageExtensions.includes(ext || '')) return FileImage;
  if (archiveExtensions.includes(ext || '')) return FileArchive;
  if (configExtensions.includes(ext || '')) return FileCog;
  if (['txt', 'md', 'log', 'csv'].includes(ext || '')) return FileText;

  return File;
}

// Format file size
function formatSize(bytes?: number): string {
  if (bytes === undefined || bytes === null) return '-';
  if (bytes === 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${formatNumber(bytes / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${formatNumber(bytes / (1024 * 1024), { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB`;
  if (bytes < 1024 * 1024 * 1024 * 1024) return `${formatNumber(bytes / (1024 * 1024 * 1024), { minimumFractionDigits: 2, maximumFractionDigits: 2 })} GB`;
  return `${formatNumber(bytes / (1024 * 1024 * 1024 * 1024), { minimumFractionDigits: 2, maximumFractionDigits: 2 })} TB`;
}

// Format date
function formatDate(dateString?: string): string {
  if (!dateString) return '-';
  return formatDateTime(dateString, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

export default function FileManager({
  deviceId,
  deviceHostname,
  initialPath,
  osType,
  onError,
  className
}: FileManagerProps) {
  const { t } = useTranslation('remote');
  const [currentPath, setCurrentPath] = useState(initialPath);
  const [pathDraft, setPathDraft] = useState<string | null>(null);
  const pathInputValue = pathDraft ?? currentPath;
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [directoryLoad, setDirectoryLoad] = useState<'navigate' | 'refresh' | null>(null);
  const loading = directoryLoad !== null;
  // The folder holds more than the device listed.
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<{ message: string; path: string } | null>(null);
  const canWriteToCurrentFolder = !loading && error === null && pathInputValue === currentPath;
  const isWindows = osType ? osType.toLowerCase() === 'windows' : isWindowsPath(initialPath);
  const [selectedItems, setSelectedItems] = useState<Set<string>>(new Set());
  const [transfers, setTransfers] = useState<TransferItem[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [sortBy, setSortBy] = useState<'name' | 'size' | 'modified'>('name');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc');
  /** A copy or a move that waits for an answer: `taken` are the items whose name exists in the folder. */
  const [replaceQuestion, setReplaceQuestion] = useState<{
    action: 'copy' | 'move' | 'upload'; folder: string; names: string[]; answer: (choice: 'replace' | 'skip') => void;
  } | null>(null);
  const [showFolderPicker, setShowFolderPicker] = useState(false);
  const [folderPickerMode, setFolderPickerMode] = useState<'copy' | 'move'>('copy');
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [showNewFolder, setShowNewFolder] = useState(false);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [showTrash, setShowTrash] = useState(false);
  const [purgeNotes, setPurgeNotes] = useState<PurgeNote[]>([]);
  const [showActivity, setShowActivity] = useState(false);
  const [operationLoading, setOperationLoading] = useState(false);
  // One target is read, and one question asked, at a time.
  const canUpload = canWriteToCurrentFolder && !operationLoading;
  const [activities, setActivities] = useState<FileActivity[]>([]);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; entry: FileEntry } | null>(null);
  const [drives, setDrives] = useState<DriveInfo[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Where a Shift-click starts its range: the item clicked before in this folder.
  const selectionAnchor = useRef<string | null>(null);
  // What the open dialog names, and so what is sent. Taken when it opens: the
  // list behind it can be read again while the question is being answered.
  const [dialogItems, setDialogItems] = useState<FileEntry[]>([]);
  const directoryRequestId = useRef(0);
  const displayedDirectory = useRef({ path: initialPath, navigating: false });

  // One AbortController per in-flight transfer so Cancel actually aborts the
  // browser-side request instead of just hiding the row (issue #2396).
  const transferControllersRef = useRef<Map<string, AbortController>>(new Map());
  // Ids the user cancelled — lets the catch paths tell an intentional abort
  // apart from a real failure (e.g. the upload watchdog timeout, which aborts
  // the same controller but is NOT a user cancel).
  const cancelledTransfersRef = useRef<Set<string>>(new Set());

  const clearSelection = useCallback(() => {
    selectionAnchor.current = null;
    setSelectedItems(new Set());
    setContextMenu(null);
  }, []);

  const toggleSelected = useCallback((path: string) => {
    selectionAnchor.current = path;
    setSelectedItems(prev => {
      const next = new Set(prev);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  }, []);

  // Fetch directory contents
  // Why the device did not list a folder.
  const listingError = async (response: Response): Promise<Error> => {
    const json = await response.json().catch(() => ({ error: t('fileManager.errors.loadDirectory') }));
    // The API rides a stable `code` (e.g. DEVICE_OFFLINE, DEVICE_UNREACHABLE
    // — shared ERROR_CODES, #6317) alongside an English `error` string.
    // Prefer the localized copy for the code when one exists; fall back to
    // the server's English string, then the generic fallback.
    // An agent-side failure keeps the agent's own reason (a folder that
    // does not exist, a denied path) the same way the mutations do: the
    // code's translation says the agent could not be reached (#12800).
    const code: unknown = json?.code;
    const reason = typeof code === 'string' ? agentReason(code, '', json) : undefined;
    const translated = typeof code === 'string' && i18n.exists(`errors:${code}`)
      ? i18n.t(/* i18n-dynamic */ `errors:${code}`)
      : undefined;
    return new Error(reason || translated || json.error || t('fileManager.errors.loadDirectory'));
  };

  const fetchDirectory = useCallback(async (path: string, mode: 'navigate' | 'refresh' = 'navigate') => {
    const directory = displayedDirectory.current;
    // A completed write may have started in a folder the user has since left.
    if (mode === 'refresh' && (directory.navigating || directory.path !== path)) return;
    const requestId = ++directoryRequestId.current;
    directory.navigating = mode === 'navigate';
    setDirectoryLoad(mode);
    clearSelection();

    try {
      const response = await fetchSystemTools(`/system-tools/devices/${deviceId}/files?${new URLSearchParams({ path })}`);
      if (!response.ok) throw await listingError(response);
      const json = await response.json();
      if (requestId !== directoryRequestId.current) return;
      const entriesData = Array.isArray(json.data) ? json.data : [];
      setEntries(entriesData);
      setTruncated(json.truncated === true);
      clearSelection();
      // Prefer the path the agent actually listed: navigating into a macOS
      // Finder alias lands on the alias's target, and uploads/breadcrumbs must
      // follow it there rather than stay on the alias file.
      const listedPath = typeof json.path === 'string' && json.path ? json.path : path;
      if (mode === 'navigate' || listedPath !== directory.path) setPathDraft(null);
      directory.path = listedPath;
      setCurrentPath(listedPath);
      setError(null);
    } catch (err) {
      if (requestId !== directoryRequestId.current) return;
      const message = err instanceof Error ? err.message : t('fileManager.errors.loadDirectory');
      console.error('[FileManager] Failed to load directory:', err);
      onError?.(message);
      setError({ message, path });
      setEntries([]);
      setTruncated(false);
      clearSelection();
    } finally {
      if (requestId === directoryRequestId.current) {
        directory.navigating = false;
        setDirectoryLoad(null);
      }
    }
  }, [deviceId, onError, clearSelection]);

  // Navigate to directory
  const navigateTo = useCallback((path: string) => {
    fetchDirectory(path);
  }, [fetchDirectory]);

  const refreshDirectory = useCallback((path: string) => {
    fetchDirectory(path, 'refresh');
  }, [fetchDirectory]);

  // Go up one directory
  const goUp = useCallback(() => {
    const parentPath = getParentPath(currentPath);
    navigateTo(parentPath);
  }, [currentPath, navigateTo]);

  // Go to home
  const goHome = useCallback(() => {
    navigateTo(initialPath);
  }, [initialPath, navigateTo]);

  // The entries of the open folder, in the order shown.
  const shownEntries = useMemo(() => [...entries].sort((a, b) => {
    // Directories first
    if (a.type !== b.type) {
      return a.type === 'directory' ? -1 : 1;
    }

    let comparison = 0;
    switch (sortBy) {
      case 'name':
        comparison = a.name.localeCompare(b.name);
        break;
      case 'size':
        comparison = (a.size || 0) - (b.size || 0);
        break;
      case 'modified':
        comparison = new Date(a.modified || 0).getTime() - new Date(b.modified || 0).getTime();
        break;
    }

    return sortOrder === 'asc' ? comparison : -comparison;
  }), [entries, sortBy, sortOrder]);

  // What an action acts on: entries that are shown as selected, nothing else.
  // Never read `selectedItems` for that, it can hold paths that are not shown.
  const selectedEntries = useMemo(
    () => (loading ? [] : shownEntries.filter(e => selectedItems.has(e.path))),
    [loading, shownEntries, selectedItems],
  );

  // Handle item click
  const handleItemClick = useCallback((entry: FileEntry, event: React.MouseEvent) => {
    if (entry.type === 'directory') {
      navigateTo(entry.path);
    } else {
      // Toggle selection
      if (event.ctrlKey || event.metaKey) {
        toggleSelected(entry.path);
      } else if (event.shiftKey) {
        // Range selection, from the item clicked before in this folder
        const fileEntries = shownEntries.filter(e => e.type === 'file');
        const currentIndex = fileEntries.findIndex(e => e.path === entry.path);
        const anchorIndex = fileEntries.findIndex(e => e.path === selectionAnchor.current);
        const from = anchorIndex === -1 ? currentIndex : anchorIndex;
        setSelectedItems(new Set(
          fileEntries.slice(Math.min(currentIndex, from), Math.max(currentIndex, from) + 1).map(e => e.path),
        ));
        if (anchorIndex === -1) selectionAnchor.current = entry.path;
      } else {
        selectionAnchor.current = entry.path;
        setSelectedItems(new Set([entry.path]));
      }
    }
  }, [navigateTo, shownEntries, toggleSelected]);

  // Initiate file download
  const initiateDownload = useCallback(async (entry: FileEntry) => {
    const transferId = randomUuid();

    // Pre-flight the agent's 1MB read cap. The directory listing already carries
    // every entry's size, so an over-cap file can be refused here — with the
    // actual numbers — instead of spending a round trip to have the device
    // answer "file too large" in bytes.
    //
    // Fail OPEN on anything we cannot measure: an absent size, or a macOS alias
    // whose `size` describes the alias file and not the target the agent
    // resolves and reads. The agent enforces the real cap regardless; this guard
    // exists to save a doomed round trip, not to be the enforcement point.
    if (!entry.isAlias && typeof entry.size === 'number' && entry.size > AGENT_MAX_FILE_READ_BYTES) {
      setTransfers(prev => [...prev, {
        id: transferId,
        filename: entry.name,
        direction: 'download',
        status: 'failed',
        progress: 0,
        size: entry.size ?? 0,
        error: t('fileManager.errors.downloadTooLarge', {
          size: formatSize(entry.size),
          max: formatSize(AGENT_MAX_FILE_READ_BYTES),
        }),
      }]);
      return;
    }

    const controller = new AbortController();
    transferControllersRef.current.set(transferId, controller);

    setTransfers(prev => [...prev, {
      id: transferId,
      filename: entry.name,
      direction: 'download',
      status: 'pending',
      progress: 0,
      size: entry.size || 0
    }]);

    try {
      setTransfers(prev => prev.map(t =>
        t.id === transferId ? { ...t, status: 'transferring', progress: 25 } : t
      ));

      const params = new URLSearchParams({ path: entry.path });
      const response = await fetchSystemTools(`/system-tools/devices/${deviceId}/files/download?${params}`, {
        signal: controller.signal,
      });
      if (!response.ok) {
        const err = await response.json().catch(() => ({ error: t('fileManager.errors.download') }));
        throw new Error(err.error || t('fileManager.errors.download'));
      }

      setTransfers(prev => prev.map(t =>
        t.id === transferId ? { ...t, progress: 80 } : t
      ));

      const blob = await response.blob();
      const downloadUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = downloadUrl;
      anchor.download = entry.name;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(downloadUrl);

      setTransfers(prev => prev.map(t =>
        t.id === transferId ? { ...t, status: 'completed', progress: 100 } : t
      ));
    } catch (error) {
      if (cancelledTransfersRef.current.has(transferId)) {
        // Intentional user cancel — cancelTransfer already marked the row
        // 'cancelled'; don't overwrite it with a generic failure. Preserve
        // the diagnostic if a real failure raced the cancel.
        if (!isAbortError(error)) {
          console.error('[FileManager] Download failed after cancel:', error);
        }
        return;
      }
      console.error('[FileManager] Download failed:', error);
      setTransfers(prev => prev.map(transfer =>
        transfer.id === transferId ? {
          ...transfer,
          status: 'failed',
          error: error instanceof Error ? error.message : t('fileManager.errors.download')
        } : transfer
      ));
    } finally {
      transferControllersRef.current.delete(transferId);
      cancelledTransfersRef.current.delete(transferId);
    }
  }, [deviceId]);

  // Handle double click
  const handleDoubleClick = useCallback((entry: FileEntry) => {
    if (entry.type === 'file') {
      initiateDownload(entry);
    }
  }, [initiateDownload]);

  // Files on their way, or waiting for it: the device does not list them yet.
  const pendingUploads = useRef(new Map<string, { folder: string; name: string }>());

  // Writes files to the device. What exists under their names is replaced, so `sendTo` asks first.
  const uploadFiles = useCallback(async (files: File[], folder: string) => {
    const queue = files.map((file) => ({ file, transferId: randomUuid() }));
    for (const { file, transferId } of queue) pendingUploads.current.set(transferId, { folder, name: file.name });
    for (const { file, transferId } of queue) {
      const controller = new AbortController();
      transferControllersRef.current.set(transferId, controller);

      setTransfers(prev => [...prev, {
        id: transferId,
        filename: file.name,
        direction: 'upload',
        status: 'pending',
        progress: 0,
        size: file.size
      }]);

      try {
        // Read file content as base64
        setTransfers(prev => prev.map(t =>
          t.id === transferId ? { ...t, status: 'transferring', progress: 10 } : t
        ));

        const content = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => {
            const result = reader.result as string;
            // Strip the data URL prefix (e.g., "data:text/plain;base64,")
            const base64 = result.split(',')[1] || '';
            resolve(base64);
          };
          reader.onerror = () => reject(new Error(t('fileManager.errors.readFile')));
          reader.readAsDataURL(file);
        });

        // Bail before dispatch if the user cancelled during the local read —
        // the write command never reaches the API in that case.
        if (controller.signal.aborted) {
          throw new DOMException('The transfer was cancelled.', 'AbortError');
        }

        setTransfers(prev => prev.map(t =>
          t.id === transferId ? { ...t, progress: 40 } : t
        ));

        // Upload file content to agent via system tools API
        const remotePath = joinRemotePath(folder, file.name);

        // Large files transit API → DB → WS → agent → disk; allow up to 2 minutes.
        // The watchdog shares the transfer's controller so user cancel and
        // timeout both abort the same request.
        const uploadTimeout = setTimeout(() => controller.abort(), 120_000);
        try {
          await uploadFile(
            deviceId,
            { path: remotePath, content, encoding: 'base64' },
            { signal: controller.signal, unknown: t('fileManager.errors.uploadUnknown') },
          );
        } finally {
          clearTimeout(uploadTimeout);
        }

        setTransfers(prev => prev.map(t =>
          t.id === transferId ? { ...t, status: 'completed', progress: 100 } : t
        ));

        // Refresh directory to show new file
        refreshDirectory(currentPath);
      } catch (error) {
        const aborted = isAbortError(error);
        if (cancelledTransfersRef.current.has(transferId)) {
          // Intentional user cancel — the row is already marked 'cancelled'.
          // Preserve the diagnostic if a real failure raced the cancel.
          if (!aborted) {
            console.error('[FileManager] Upload failed after cancel:', error);
          }
          continue;
        }
        console.error('[FileManager] Upload failed:', error);
        if (aborted) {
          // Not user-cancelled, so the 120s watchdog fired. The write command
          // may already have reached the device, so this is 'unverified', not
          // a plain failure — and the browser's abort boilerplate ("The user
          // aborted a request.") would be misleading here.
          const timeoutMessage = t('fileManager.errors.uploadTimeout');
          setTransfers(prev => prev.map(item =>
            item.id === transferId
              ? { ...item, status: 'unverified', error: timeoutMessage }
              : item
          ));
          refreshDirectory(currentPath);
          continue;
        }
        const message = error instanceof Error ? error.message : t('fileManager.errors.upload');
        const status: TransferItem['status'] =
          error instanceof UnverifiedOperationError ? 'unverified' : 'failed';
        setTransfers(prev => prev.map(t =>
          t.id === transferId ? { ...t, status, error: message } : t
        ));
        // The device may have written it: show what is there now.
        if (status === 'unverified') refreshDirectory(currentPath);
      } finally {
        pendingUploads.current.delete(transferId);
        transferControllersRef.current.delete(transferId);
        cancelledTransfersRef.current.delete(transferId);
      }
    }
  }, [deviceId, currentPath, refreshDirectory]);

  // Handle drag and drop
  const handleDragOver = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    if (canUpload) setIsDragging(true);
  }, [canUpload]);

  const handleDragLeave = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    setIsDragging(false);
  }, []);

  // Cancel an in-flight transfer. This aborts the browser-side request only:
  // there is no device-side cancellation on the single-shot file_read /
  // file_write path, so a write command that already reached the API may
  // still complete on the device (issue #2396).
  const cancelTransfer = useCallback((transferId: string) => {
    // No live controller means the transfer already reached a terminal state
    // (a stale click can land just before React swaps Cancel for Dismiss) —
    // don't record a cancel that can't abort anything.
    const controller = transferControllersRef.current.get(transferId);
    if (controller) {
      cancelledTransfersRef.current.add(transferId);
      controller.abort();
    }
    setTransfers(prev => prev.map(item => {
      if (item.id !== transferId) return item;
      // Never relabel a row that already completed or failed.
      if (item.status !== 'pending' && item.status !== 'transferring') return item;
      // Progress hits 40 right before the upload request is dispatched — from
      // then on the device may still write the file even though we aborted.
      const note = item.direction === 'upload' && item.progress >= 40
        ? t('fileManager.cancelledUploadNote')
        : undefined;
      return { ...item, status: 'cancelled', error: note };
    }));
  }, [t]);

  // Remove completed transfer from list
  const dismissTransfer = useCallback((transferId: string) => {
    setTransfers(prev => prev.filter(t => t.id !== transferId));
  }, []);

  // Toggle sort
  const toggleSort = useCallback((column: 'name' | 'size' | 'modified') => {
    if (sortBy === column) {
      setSortOrder(prev => prev === 'asc' ? 'desc' : 'asc');
    } else {
      setSortBy(column);
      setSortOrder('asc');
    }
  }, [sortBy]);

  // Download selected files
  const downloadSelected = useCallback(() => {
    for (const entry of selectedEntries) {
      if (entry.type === 'file') initiateDownload(entry);
    }
  }, [selectedEntries, initiateDownload]);

  // Add activity log entry
  const addActivity = useCallback((action: FileActivity['action'], paths: string[], result: FileActivity['result'], error?: string, note?: string) => {
    setActivities(prev => [{
      id: randomUuid(),
      timestamp: new Date().toISOString(),
      action,
      paths,
      result,
      error,
      note,
    }, ...prev]);
  }, []);

  // Copy, move and delete answer 200 with one result per item: a refused item is
  // in the results, not in the status. What did not work is said in a toast and,
  // item by item, in the Activity list, which opens for it.
  const runBulk = useCallback(async (action: 'copy' | 'move' | 'delete', paths: string[], body: unknown) => {
    const fallback = {
      copy: t('fileManager.errors.copy'),
      move: t('fileManager.errors.move'),
      delete: t('fileManager.errors.delete'),
    }[action];
    setOperationLoading(true);
    try {
      const { results } = await runAction<{ results: FileOpResult[] }>({
        request: () => fetchSystemTools(`/system-tools/devices/${deviceId}/files/${action}`, {
          method: 'POST',
          body: JSON.stringify(body),
        }, systemToolsTimeoutMs(action === 'delete' ? 30 : 60, paths.length)),
        errorFallback: fallback,
        suppressErrorToast: (status, _code, body) => isUnverifiedWrite(status, body),
        friendly: agentReason,
        parseSuccess: (data) => {
          const parsed = data as { results?: unknown };
          if (!Array.isArray(parsed?.results)) throw new Error('no results');
          return { results: parsed.results as FileOpResult[] };
        },
      });
      const { result } = summarizeBulkResults(results);
      const withLinks = results.filter((item) => (item.skippedLinks ?? 0) > 0);
      const linksLeftOut = (count: number) => t('fileManager.outcome.linksLeftOut', { links: formatNumber(count) });
      const note = withLinks.map((item) =>
        `${getPathBaseName(item.sourcePath ?? '')}: ${linksLeftOut(item.skippedLinks!)}`).join('\n') || undefined;
      if (note) {
        showToast({ type: 'warning', message: linksLeftOut(withLinks.reduce((sum, item) => sum + item.skippedLinks!, 0)) });
        setShowActivity(true);
      }
      if (result === 'success') {
        addActivity(action, paths, result, undefined, note);
      } else {
        const problems = results.filter((item) => item.status === 'failure' || item.unverified);
        const counts = {
          failed: formatNumber(problems.filter((item) => !item.unverified).length),
          unverified: formatNumber(problems.filter((item) => item.unverified).length),
          total: formatNumber(results.length),
        };
        const failed = {
          copy: t('fileManager.outcome.copyFailed', counts),
          move: t('fileManager.outcome.moveFailed', counts),
          delete: t('fileManager.outcome.deleteFailed', counts),
        }[action];
        const unconfirmed = t('fileManager.outcome.unverified', counts);
        const message = result === 'unverified'
          ? unconfirmed
          : problems.some((item) => item.unverified) ? `${failed} ${unconfirmed}` : failed;
        const reasons = bulkReasons(results, (item) => getPathBaseName(item.sourcePath ?? item.path ?? ''), fallback);
        showToast({ type: 'error', message, detail: reasons[0] });
        addActivity(action, paths, result, reasons.join('\n'), note);
        setShowActivity(true);
      }
      refreshDirectory(currentPath);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (outcomeUnknown(err)) {
        const count = formatNumber(paths.length);
        const message = t('fileManager.outcome.unverified', { unverified: count, total: count });
        showToast({ type: 'error', message });
        addActivity(action, paths, 'unverified', message);
        setShowActivity(true);
        refreshDirectory(currentPath);
        return;
      }
      handleActionError(err, fallback);
      addActivity(action, paths, 'failure', err instanceof ActionError ? err.message : fallback);
      setShowActivity(true);
    } finally {
      setOperationLoading(false);
    }
  }, [deviceId, currentPath, refreshDirectory, addActivity, t]);

  const intoFolder = (paths: string[], folder: string) => ({
    items: paths.map((sourcePath) => ({ sourcePath, destPath: joinRemotePath(folder, getPathBaseName(sourcePath)) })),
  });

  /** Why the items cannot go to `folder`, or null: they are there already, or it lies in one of them. */
  const targetProblem = (folder: string, paths: string[]): string | null => {
    if (paths.some((path) => isInsideRemoteFolder(folder, path, osType))) return t('fileManager.errors.intoItself');
    if (paths.some((path) => isSameRemoteFolder(getParentPath(path), folder, osType))) return t('fileManager.errors.sameFolder');
    if (paths.some((path) => wouldReplaceParent(path, folder, osType))) return t('fileManager.errors.replacesParent');
    return null;
  };

  /**
   * Sends items to a folder of the device. The device replaces what it finds
   * under the same name without a word, so the folder is read first and the
   * names that exist there are asked about. What cannot be known is not sent.
   */
  const sendTo = async <T,>(
    action: 'copy' | 'move' | 'upload',
    chosenFolder: string,
    chosen: T[],
    { nameOf, labelOf = nameOf, problem, isFolder, send }: {
      /** The name the item gets in the folder. */
      nameOf: (item: T) => string;
      /** What the Activity list calls it. */
      labelOf?: (item: T) => string;
      problem?: (folder: string) => string | null;
      /** For a move: the device does not move a folder onto a folder, so those are left out. */
      isFolder?: (item: T) => boolean;
      send: (items: T[], folder: string) => void;
    },
  ) => {
    const refuse = (message: string, detail?: string, items = chosen) => {
      showToast({ type: 'error', message, detail });
      addActivity(action, items.map(labelOf), 'failure', detail ? `${message}\n${detail}` : message);
      setShowActivity(true);
    };
    setOperationLoading(true);
    // An upload that ends while the folder is read may be in neither the answer
    // nor the uploads that are left afterwards.
    const uploadsBefore = [...pendingUploads.current.values()];
    let folder = chosenFolder;
    let present: FileEntry[];
    try {
      const params = new URLSearchParams({ path: chosenFolder, limit: String(FULL_LISTING_LIMIT) });
      const response = await fetchSystemTools(`/system-tools/devices/${deviceId}/files?${params}`);
      if (!response.ok) throw await listingError(response);
      const json = await response.json();
      if (!Array.isArray(json.data)) throw new Error(t('fileManager.errors.loadDirectory'));
      if (json.truncated === true) {
        refuse(t('fileManager.errors.targetTooLarge'));
        return;
      }
      // The device may have followed an alias to the real folder.
      if (typeof json.path === 'string' && json.path) folder = json.path;
      present = json.data as FileEntry[];
    } catch (err) {
      console.error('[FileManager] Failed to read the target folder:', err);
      refuse(t('fileManager.errors.readTarget'), err instanceof Error ? err.message : undefined);
      return;
    } finally {
      setOperationLoading(false);
    }
    const found = problem?.(folder);
    if (found) {
      refuse(found);
      return;
    }
    const surely = surelyOneName(folder, osType);
    const folders = new Set(present.filter(isRealFolder).map((entry) => surely(entry.name)));
    const stays = (item: T) => isFolder?.(item) === true && folders.has(surely(nameOf(item)));
    const left = chosen.filter(stays);
    const items = chosen.filter((item) => !stays(item));
    if (left.length > 0) refuse(t('fileManager.errors.folderExists'), left.map(nameOf).join('\n'), left);
    if (items.length === 0) return;
    const comparable = nameComparer(folder, osType);
    const onTheirWay = [...uploadsBefore, ...pendingUploads.current.values()]
      .filter((upload) => isSameRemoteFolder(upload.folder, folder, osType))
      .map((upload) => upload.name);
    const names = new Set([...present.map((entry) => entry.name), ...onTheirWay].map(comparable));
    const free: T[] = [];
    const taken: T[] = [];
    for (const item of items) {
      const name = comparable(nameOf(item));
      (names.has(name) ? taken : free).push(item);
      // Of two items that get one name, the second would replace the first.
      names.add(name);
    }
    if (taken.length === 0) {
      send(items, folder);
      return;
    }
    setReplaceQuestion({
      action,
      folder,
      names: taken.map(nameOf),
      answer: (choice) => {
        setReplaceQuestion(null);
        const wanted = choice === 'replace' ? items : free;
        if (wanted.length > 0) send(wanted, folder);
      },
    });
  };

  const sendInto = (action: 'copy' | 'move', chosenFolder: string) => {
    setShowFolderPicker(false);
    const paths = dialogItems.map((item) => item.path);
    const folders = new Set(dialogItems.filter(isRealFolder).map((item) => item.path));
    void sendTo(action, chosenFolder, paths, {
      nameOf: getPathBaseName,
      labelOf: (path) => path,
      problem: (folder) => targetProblem(folder, paths),
      isFolder: action === 'move' ? (path) => folders.has(path) : undefined,
      send: (wanted, folder) => void runBulk(action, wanted, intoFolder(wanted, folder)),
    });
  };

  const handleUpload = (files: File[]) => {
    if (files.length === 0) return;
    if (!canUpload) {
      showToast({ type: 'error', message: t('fileManager.errors.uploadNotNow') });
      return;
    }
    void sendTo('upload', currentPath, files, {
      nameOf: (file) => file.name,
      send: (wanted, folder) => void uploadFiles(wanted, folder),
    });
  };

  const handleDrop = (event: React.DragEvent) => {
    event.preventDefault();
    setIsDragging(false);
    handleUpload(Array.from(event.dataTransfer.files));
  };

  const handleCopyTo = (folder: string) => sendInto('copy', folder);
  const handleMoveTo = (folder: string) => sendInto('move', folder);

  const handleDelete = (permanent: boolean) => {
    setShowDeleteConfirm(false);
    const paths = dialogItems.map((item) => item.path);
    void runBulk('delete', paths, { paths, permanent });
  };

  // Create a folder in the current directory
  const handleCreateFolder = useCallback(async (name: string) => {
    const path = joinRemotePath(currentPath, name);
    const fallback = t('fileManager.errors.createFolder');
    setCreatingFolder(true);
    try {
      await runAction({
        request: () => fetchSystemTools(`/system-tools/devices/${deviceId}/files/mkdir`, {
          method: 'POST',
          body: JSON.stringify({ path }),
        }),
        errorFallback: fallback,
        successMessage: t('fileManager.newFolder.created', { name }),
        // Told below, in words that say it is not known.
        suppressErrorToast: (status, _code, body) => isUnverifiedWrite(status, body),
        friendly: agentReason,
      });
      addActivity('mkdir', [path], 'success');
      setShowNewFolder(false);
      refreshDirectory(currentPath);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      const unknown = outcomeUnknown(err);
      const message = unknown
        ? t('fileManager.outcome.unverified', { unverified: formatNumber(1), total: formatNumber(1) })
        : err instanceof Error ? err.message : fallback;
      if (unknown) showToast({ type: 'error', message });
      else handleActionError(err, fallback);
      if (unknown) {
        // The folder may exist by now, so the listing is the way to find out.
        addActivity('mkdir', [path], 'unverified', message);
        setShowNewFolder(false);
        refreshDirectory(currentPath);
      } else {
        // The dialog stays open so the name can be corrected and retried.
        addActivity('mkdir', [path], 'failure', message);
      }
    } finally {
      setCreatingFolder(false);
    }
  }, [deviceId, currentPath, refreshDirectory, addActivity, t]);

  // Handle context menu
  const handleContextMenu = useCallback((e: React.MouseEvent, entry: FileEntry) => {
    e.preventDefault();
    setContextMenu({ x: e.clientX, y: e.clientY, entry });
  }, []);

  // Close context menu on any click
  useEffect(() => {
    const handleClick = () => setContextMenu(null);
    document.addEventListener('click', handleClick);
    return () => document.removeEventListener('click', handleClick);
  }, []);

  const openFolderPicker = useCallback((mode: 'copy' | 'move', items: FileEntry[]) => {
    setDialogItems(items);
    setFolderPickerMode(mode);
    setShowFolderPicker(true);
  }, []);

  const openDeleteConfirm = useCallback((items: FileEntry[]) => {
    setDialogItems(items);
    setShowDeleteConfirm(true);
  }, []);

  // Context menu actions
  const contextCopyTo = useCallback(() => {
    if (contextMenu) {
      setSelectedItems(new Set([contextMenu.entry.path]));
      openFolderPicker('copy', [contextMenu.entry]);
      setContextMenu(null);
    }
  }, [contextMenu, openFolderPicker]);

  const contextMoveTo = useCallback(() => {
    if (contextMenu) {
      setSelectedItems(new Set([contextMenu.entry.path]));
      openFolderPicker('move', [contextMenu.entry]);
      setContextMenu(null);
    }
  }, [contextMenu, openFolderPicker]);

  const contextDelete = useCallback(() => {
    if (contextMenu) {
      setSelectedItems(new Set([contextMenu.entry.path]));
      openDeleteConfirm([contextMenu.entry]);
      setContextMenu(null);
    }
  }, [contextMenu, openDeleteConfirm]);

  // Initial load
  useEffect(() => {
    fetchDirectory(initialPath);
  }, [fetchDirectory, initialPath]);

  // Fetch available drives on mount
  useEffect(() => {
    const fetchDrives = async () => {
      try {
        const response = await fetchSystemTools(`/system-tools/devices/${deviceId}/files/drives`);
        if (response.ok) {
          const json = await response.json();
          setDrives(json.data || []);
        }
      } catch {
        // Drive listing is non-critical; silently fail
      }
    };
    fetchDrives();
  }, [deviceId]);

  const breadcrumbs = buildBreadcrumbs(currentPath);

  const activeTransfers = transfers.filter(t => ['pending', 'transferring'].includes(t.status));

  return (
    <div className={cn('flex flex-col min-h-0 flex-1 rounded-lg border bg-card shadow-xs overflow-hidden', className)}>
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-4 py-2">
        <div className="flex items-center gap-3">
          <Folder className="h-5 w-5 text-muted-foreground" />
          <div>
            <h3 className="text-sm font-semibold">{deviceHostname}</h3>
            <p className="text-xs text-muted-foreground">{t('fileManager.title')}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 [&>button]:shrink-0">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            disabled={!canUpload}
            className="hidden"
            onChange={(e) => {
              handleUpload(Array.from(e.target.files ?? []));
              // Choosing the same file again, after Cancel say, is a new choice.
              e.target.value = '';
            }}
          />

          {selectedEntries.length > 0 && (
            <>
              <span className="text-xs text-muted-foreground">{t('fileManager.selectedCount', { count: selectedEntries.length })}</span>
              <button
                type="button"
                onClick={() => openFolderPicker('copy', selectedEntries)}
                disabled={operationLoading}
                className="flex h-8 items-center gap-1.5 rounded-md border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50"
              >
                <Copy className="h-4 w-4" />
                {t('fileManager.copyTo')}
              </button>
              <button
                type="button"
                onClick={() => openFolderPicker('move', selectedEntries)}
                disabled={operationLoading}
                className="flex h-8 items-center gap-1.5 rounded-md border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50"
              >
                <Move className="h-4 w-4" />
                {t('fileManager.moveTo')}
              </button>
              <button
                type="button"
                onClick={() => openDeleteConfirm(selectedEntries)}
                disabled={operationLoading}
                className="flex h-8 items-center gap-1.5 rounded-md border border-destructive/30 px-3 text-sm font-medium text-destructive-ink hover:bg-destructive/10 disabled:opacity-50"
              >
                <Trash2 className="h-4 w-4" />
                {t('common:actions.delete')}
              </button>
              <button
                type="button"
                onClick={downloadSelected}
                disabled={operationLoading}
                className="flex h-8 items-center gap-1.5 rounded-md border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50"
              >
                <Download className="h-4 w-4" />
                {t('common:actions.download')}
              </button>
              <div className="h-5 w-px bg-border" />
            </>
          )}

          <button
            type="button"
            onClick={() => refreshDirectory(currentPath)}
            disabled={loading}
            className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted disabled:opacity-50"
            title={t('common:actions.refresh')}
          >
            <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} />
          </button>

          {/* Trash toggle */}
          <button
            type="button"
            onClick={() => setShowTrash(!showTrash)}
            className={cn(
              'flex h-8 items-center gap-1.5 rounded-md px-3 text-sm font-medium transition-colors',
              showTrash ? 'bg-destructive/10 text-destructive-ink' : 'hover:bg-muted'
            )}
          >
            <Trash2 className="h-4 w-4" />
            {t('fileManager.trash')}
          </button>

          <button
            type="button"
            data-testid="file-manager-new-folder"
            onClick={() => setShowNewFolder(true)}
            disabled={!canWriteToCurrentFolder}
            className="flex h-8 items-center gap-1.5 rounded-md border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50"
          >
            <FolderPlus className="h-4 w-4" />
            {t('fileManager.newFolder.action')}
          </button>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={!canUpload}
            className="flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            <Upload className="h-4 w-4" />
            {t('common:actions.upload')}
          </button>
        </div>
      </div>

      {/* Navigation */}
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
        <button
          type="button"
          onClick={goHome}
          className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
          title={t('fileManager.home')}
        >
          <Home className="h-4 w-4" />
        </button>

        <button
          type="button"
          onClick={goUp}
          disabled={isPathRoot(currentPath)}
          className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted disabled:opacity-50"
          title={t('fileManager.goUp')}
        >
          <ArrowUp className="h-4 w-4" />
        </button>

        {drives.length > 1 && (
          <div className="flex items-center gap-0.5 border-r pr-2 mr-1">
            {drives.map((drive) => {
              const label = drive.letter || drive.mountPoint;
              const isActive = currentPath.toLowerCase().startsWith(drive.mountPoint.toLowerCase()) ||
                (drive.letter && currentPath.toLowerCase().startsWith(drive.letter.toLowerCase()));
              return (
                <button
                  key={drive.mountPoint}
                  type="button"
                  onClick={() => navigateTo(drive.mountPoint)}
                  className={cn(
                    'flex h-7 items-center gap-1 rounded px-2 text-xs font-medium transition-colors',
                    isActive ? 'bg-primary/15 text-primary' : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                  )}
                  title={[
                    drive.label || label,
                    drive.fileSystem,
                    drive.totalBytes > 0 ? t('fileManager.freeOf', { free: formatSize(drive.freeBytes), total: formatSize(drive.totalBytes) }) : '',
                  ].filter(Boolean).join(' — ')}
                >
                  <HardDrive className="h-3 w-3" />
                  {label}
                </button>
              );
            })}
          </div>
        )}

        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto whitespace-nowrap text-sm">
          <button
            type="button"
            data-print="keep"
            onClick={() => navigateTo(breadcrumbs.rootPath)}
            className="hover:text-primary"
          >
            {breadcrumbs.rootLabel}
          </button>
          {breadcrumbs.segments.map((segment) => (
            <span key={segment.path} className="flex items-center gap-1">
              <ChevronRight className="h-4 w-4 text-muted-foreground" />
              <button
                type="button"
                data-print="keep"
                onClick={() => navigateTo(segment.path)}
                className="hover:text-primary"
              >
                {segment.label}
              </button>
            </span>
          ))}
        </div>

        {/* Activity toggle */}
        <button
          type="button"
          onClick={() => setShowActivity(!showActivity)}
          className={cn(
            'flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors',
            showActivity ? 'bg-primary/15 text-primary-ink' : 'text-muted-foreground hover:bg-muted hover:text-foreground'
          )}
        >
          <History className="h-3.5 w-3.5" />
          {t('fileManager.activity')}{activities.length > 0 && ` (${activities.length})`}
        </button>

        <form
          className="flex w-full min-w-0 items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (loading || !pathInputValue.trim()) return;
            setShowTrash(false);
            // A bare drive letter in the address field means the drive root.
            navigateTo(/^[A-Za-z]:$/.test(pathInputValue) ? getPathRoot(pathInputValue) : pathInputValue);
          }}
        >
          <input
            type="text"
            aria-label={t('fileManager.folderPath')}
            title={t('fileManager.absolutePathHint')}
            placeholder={t('fileManager.folderPath')}
            value={pathInputValue}
            required
            maxLength={2048}
            pattern={isWindows ? String.raw`[A-Za-z]:(?:(?:/|\\).*)?` : String.raw`/(?!(?:/|\\)|\?\?(?:/|\\)).*`}
            readOnly={directoryLoad === 'navigate'}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="none"
            onChange={(event) => setPathDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setPathDraft(null);
            }}
            className="h-8 min-w-0 flex-1 rounded-md border bg-background px-2 font-mono text-sm"
          />
          <button
            type="submit"
            disabled={loading || !pathInputValue.trim()}
            className="h-8 shrink-0 rounded-md border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50"
          >
            {t('fileManager.openFolder')}
          </button>
        </form>
      </div>

      {/* Disk Cleanup lives on the device's own tab. */}
      <div className="flex items-center justify-between gap-2 border-b bg-muted/20 px-4 py-2">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-primary">{t('fileManager.disk.title')}</p>
          <p className="truncate text-xs text-muted-foreground">{t('fileManager.disk.openHint')}</p>
        </div>
        <button
          type="button"
          data-testid="file-manager-disk-cleanup"
          onClick={() => { void navigateToPage(`/devices/${deviceId}#filesystem`); }}
          className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border px-3 text-sm font-medium hover:bg-muted"
        >
          <Sparkles className="h-4 w-4" />
          {t('fileManager.disk.openTab')}
        </button>
      </div>

      {/* File List + Activity sidebar */}
      <div className="flex flex-1 min-h-0">
      {showTrash ? (
        <TrashView deviceId={deviceId} purgeNotes={purgeNotes} onPurgeNotes={setPurgeNotes} onRestore={({ paths, result, error: reason }) => {
          refreshDirectory(currentPath);
          addActivity('restore', paths, result, reason);
          if (result !== 'success') setShowActivity(true);
        }} onPurgeLeft={({ paths, error: reason }) => {
          addActivity('purge', paths, 'failure', reason);
          setShowActivity(true);
        }} />
      ) : (
        <div
          className={cn(
            'relative flex min-w-0 flex-1 flex-col',
            isDragging && canUpload && 'ring-2 ring-primary ring-inset'
          )}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {/* Beside the scroll frame: inside it, the hint would scroll away with a long folder. */}
          {isDragging && canUpload && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-primary/10 z-20">
              <div className="flex flex-col items-center gap-2 text-primary">
                <Upload className="h-12 w-12" />
                <p className="font-medium">{t('fileManager.dropFiles')}</p>
              </div>
            </div>
          )}

          <div className="min-h-0 flex-1 overflow-auto">
          {truncated && !loading && !error && (
            <p className="border-b bg-warning/10 px-4 py-2 text-sm text-warning-ink" data-testid="folder-truncated">
              {t('fileManager.truncated', { count: entries.length })}
            </p>
          )}

          <table className="min-w-full divide-y">
            <thead className={STICKY_TABLE_HEAD}>
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="px-4 py-3 w-8">
                  {!loading && entries.length > 0 && (
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={
                        selectedEntries.length === 0 ? false : selectedEntries.length === shownEntries.length || 'mixed'
                      }
                      aria-label={t('fileManager.selectAll')}
                      className="block cursor-pointer rounded-sm focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => {
                        const allSelected = selectedEntries.length === shownEntries.length;
                        selectionAnchor.current = null;
                        setSelectedItems(new Set(allSelected ? [] : shownEntries.map(e => e.path)));
                      }}
                    >
                      {selectedEntries.length === shownEntries.length ? (
                        <CheckSquare className="w-4 h-4 text-blue-400" />
                      ) : (
                        <Square className="w-4 h-4 text-gray-500" />
                      )}
                    </button>
                  )}
                </th>
                <th
                  className="px-4 py-3 cursor-pointer hover:text-foreground"
                  onClick={() => toggleSort('name')}
                >
                  {t('common:labels.name')}
                  {sortBy === 'name' && (
                    <span className="ml-1">{sortOrder === 'asc' ? '\u2191' : '\u2193'}</span>
                  )}
                </th>
                <th
                  className="px-4 py-3 cursor-pointer hover:text-foreground text-right"
                  onClick={() => toggleSort('size')}
                >
                  {t('fileManager.size')}
                  {sortBy === 'size' && (
                    <span className="ml-1">{sortOrder === 'asc' ? '\u2191' : '\u2193'}</span>
                  )}
                </th>
                <th
                  className="px-4 py-3 cursor-pointer hover:text-foreground"
                  onClick={() => toggleSort('modified')}
                >
                  {t('fileManager.modified')}
                  {sortBy === 'modified' && (
                    <span className="ml-1">{sortOrder === 'asc' ? '\u2191' : '\u2193'}</span>
                  )}
                </th>
                <th className="px-4 py-3 w-20" />
              </tr>
            </thead>
            <tbody className="divide-y">
              {loading ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center">
                    <Loader2 className="h-6 w-6 animate-spin mx-auto text-muted-foreground" />
                  </td>
                </tr>
              ) : error ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center">
                    <div className="flex flex-col items-center gap-2">
                      <AlertCircle className="h-6 w-6 text-destructive-ink" />
                      <p role="alert" className="text-sm text-destructive-ink">{error.message}</p>
                      <button
                        type="button"
                        onClick={() => fetchDirectory(error.path)}
                        className="text-xs text-primary hover:underline"
                      >
                        {t('common:actions.retry')}
                      </button>
                    </div>
                  </td>
                </tr>
              ) : shownEntries.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-sm text-muted-foreground">
                    {t('fileManager.emptyDirectory')}
                  </td>
                </tr>
              ) : (
                shownEntries.map((entry) => {
                  const FileIcon = entry.type === 'directory' ? Folder : getFileIcon(entry.name);
                  const isSelected = selectedItems.has(entry.path);

                  return (
                    <tr
                      key={entry.path}
                      className={cn(
                        'group transition hover:bg-muted/40 cursor-pointer',
                        isSelected && 'bg-primary/10'
                      )}
                      onClick={(e) => handleItemClick(entry, e)}
                      onDoubleClick={(e) => {
                        // Two quick clicks on the box or on Download are that button's.
                        if (!(e.target as Element).closest('button')) handleDoubleClick(entry);
                      }}
                      onContextMenu={(e) => handleContextMenu(e, entry)}
                    >
                      <td className="px-4 py-2">
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            role="checkbox"
                            aria-checked={isSelected}
                            aria-label={t('fileManager.selectItem', { name: entry.name })}
                            className="cursor-pointer rounded-sm opacity-0 focus:outline-hidden focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100 aria-checked:opacity-100"
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleSelected(entry.path);
                            }}
                          >
                            {isSelected ? (
                              <CheckSquare className="w-4 h-4 text-blue-400" />
                            ) : (
                              <Square className="w-4 h-4 text-gray-500" />
                            )}
                          </button>
                          <FileIcon
                            className={cn(
                              'h-5 w-5',
                              entry.type === 'directory' ? 'text-blue-500' : 'text-muted-foreground'
                            )}
                          />
                        </div>
                      </td>
                      <td className="px-4 py-2 text-sm font-medium">{entry.name}</td>
                      <td className="px-4 py-2 text-sm text-muted-foreground text-right">
                        {entry.type === 'file' ? formatSize(entry.size) : '-'}
                      </td>
                      <td className="px-4 py-2 text-sm text-muted-foreground">
                        {formatDate(entry.modified)}
                      </td>
                      <td className="px-4 py-2">
                        {entry.type === 'file' && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              initiateDownload(entry);
                            }}
                            className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-muted"
                            title={t('common:actions.download')}
                          >
                            <Download className="h-4 w-4" />
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
          </div>
        </div>
      )}

      {/* Activity sidebar */}
      {showActivity && (
        <FileActivityPanel
          deviceId={deviceId}
          open={showActivity}
          onToggle={() => setShowActivity(prev => !prev)}
          activities={activities}
          onClear={() => setActivities([])}
        />
      )}
      </div>

      {/* Transfer Progress Panel */}
      {transfers.length > 0 && (
        <div className="border-t">
          <div className="px-4 py-2 bg-muted/40">
            <h4 className="text-sm font-medium">
              {t('fileManager.transfers')}
              {activeTransfers.length > 0 && (
                <span className="ml-2 text-muted-foreground">
                  ({t('fileManager.activeCount', { count: activeTransfers.length })})
                </span>
              )}
            </h4>
          </div>
          <div className="max-h-48 overflow-auto divide-y">
            {transfers.map((transfer) => (
              <div key={transfer.id} className="flex items-center gap-3 px-4 py-2">
                {transfer.direction === 'upload' ? (
                  <Upload className="h-4 w-4 text-blue-500" />
                ) : (
                  <Download className="h-4 w-4 text-green-500" />
                )}
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between">
                    <p className="text-sm font-medium truncate">{transfer.filename}</p>
                    <span className="text-xs text-muted-foreground ml-2">
                      {formatSize(transfer.size)}
                    </span>
                  </div>
                  {transfer.status === 'transferring' && (
                    <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className={cn('h-full bg-primary transition-all', widthPercentClass(transfer.progress))}
                      />
                    </div>
                  )}
                  {transfer.error && (
                    <p className={cn(
                      'mt-1 text-xs',
                      transfer.status === 'unverified'
                        ? 'text-warning-ink'
                        : transfer.status === 'cancelled'
                          ? 'text-muted-foreground'
                          : 'text-destructive-ink',
                    )}>
                      {transfer.error}
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  {transfer.status === 'completed' && (
                    <CheckCircle className="h-4 w-4 text-green-500" />
                  )}
                  {transfer.status === 'failed' && (
                    <AlertCircle className="h-4 w-4 text-destructive-ink" />
                  )}
                  {transfer.status === 'unverified' && (
                    <AlertTriangle className="h-4 w-4 text-warning-ink" />
                  )}
                  {transfer.status === 'cancelled' && (
                    <span className="text-xs text-muted-foreground">
                      {t('fileManager.cancelled')}
                    </span>
                  )}
                  {transfer.status === 'transferring' && (
                    <span className="text-xs text-muted-foreground">
                      {transfer.progress}%
                    </span>
                  )}
                  {['pending', 'transferring'].includes(transfer.status) ? (
                    <button
                      type="button"
                      onClick={() => cancelTransfer(transfer.id)}
                      className="flex h-6 w-6 items-center justify-center rounded-md hover:bg-muted"
                      title={t('common:actions.cancel')}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => dismissTransfer(transfer.id)}
                      className="flex h-6 w-6 items-center justify-center rounded-md hover:bg-muted"
                      title={t('fileManager.dismiss')}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Context Menu */}
      {contextMenu && (
        <div
          className={cn(
            'fixed z-50 min-w-[160px] rounded-lg border bg-popover py-1 shadow-xl',
            leftPxClass(contextMenu.x),
            topPxClass(contextMenu.y)
          )}
        >
          <button type="button" onClick={contextCopyTo} className="w-full px-3 py-2 text-left text-sm text-foreground hover:bg-muted flex items-center gap-2">
            <Copy className="w-4 h-4" /> {t('fileManager.copyTo')}
          </button>
          <button type="button" onClick={contextMoveTo} className="w-full px-3 py-2 text-left text-sm text-foreground hover:bg-muted flex items-center gap-2">
            <Move className="w-4 h-4" /> {t('fileManager.moveTo')}
          </button>
          <div className="border-t my-1" />
          <button type="button" onClick={contextDelete} className="w-full px-3 py-2 text-left text-sm text-destructive-ink hover:bg-destructive/10 flex items-center gap-2">
            <Trash2 className="w-4 h-4" /> {t('common:actions.delete')}
          </button>
          {contextMenu.entry.type === 'file' && (
            <button type="button" onClick={() => { initiateDownload(contextMenu.entry); setContextMenu(null); }} className="w-full px-3 py-2 text-left text-sm text-foreground hover:bg-muted flex items-center gap-2">
              <Download className="w-4 h-4" /> {t('common:actions.download')}
            </button>
          )}
        </div>
      )}

      {/* Dialogs */}
      <NewFolderDialog
        open={showNewFolder}
        parentPath={currentPath}
        existingNames={entries.map(e => e.name)}
        osType={osType}
        busy={creatingFolder}
        onSubmit={handleCreateFolder}
        onClose={() => setShowNewFolder(false)}
      />
      <FolderPickerDialog
        open={showFolderPicker}
        title={folderPickerMode === 'copy' ? t('fileManager.copyTo') : t('fileManager.moveTo')}
        deviceId={deviceId}
        initialPath={currentPath}
        refuse={(path) => targetProblem(path, dialogItems.map((item) => item.path))}
        itemNames={dialogItems.map(item => item.name)}
        onSelect={folderPickerMode === 'copy' ? handleCopyTo : handleMoveTo}
        onClose={() => setShowFolderPicker(false)}
      />
      {replaceQuestion && (
        <ReplaceNamesDialog
          action={replaceQuestion.action}
          names={replaceQuestion.names}
          folder={replaceQuestion.folder}
          onReplace={() => replaceQuestion.answer('replace')}
          onSkip={() => replaceQuestion.answer('skip')}
          onClose={() => setReplaceQuestion(null)}
        />
      )}
      <DeleteConfirmDialog
        open={showDeleteConfirm}
        items={dialogItems.map(e => ({ name: e.name, path: e.path, size: e.size, type: e.type }))}
        onConfirm={handleDelete}
        onClose={() => setShowDeleteConfirm(false)}
      />
    </div>
  );
}
