import { useState, useCallback, useEffect, useRef } from 'react';
import { Folder, ChevronRight, ArrowUp, X, Loader2, AlertCircle } from 'lucide-react';
import { Dialog } from '../shared/Dialog';
import { fetchSystemTools } from '@/lib/systemToolsFetch';
import { buildBreadcrumbs, getParentPath, isPathRoot } from './filePathUtils';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';

type FileEntry = {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size?: number;
  modified?: string;
  permissions?: string;
};

export type FolderPickerDialogProps = {
  open: boolean;
  title: string;
  deviceId: string;
  initialPath: string;
  /** Why this folder cannot be chosen, or null when it can. */
  refuse?: (path: string) => string | null;
  /** Names of the chosen items: exactly what is sent when a folder is selected. */
  itemNames: string[];
  onSelect: (path: string) => void;
  onClose: () => void;
};

export default function FolderPickerDialog({
  open,
  title,
  deviceId,
  initialPath,
  refuse,
  itemNames,
  onSelect,
  onClose
}: FolderPickerDialogProps) {
  const { t } = useTranslation('remote');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [currentPath, setCurrentPath] = useState(initialPath);
  const [directories, setDirectories] = useState<FileEntry[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Only the answer to the last request counts: `currentPath` is both what is
  // shown and what is sent, so an earlier folder must not come back into it.
  const requestId = useRef(0);

  const fetchDirectory = useCallback(async (path: string) => {
    const id = ++requestId.current;
    setCurrentPath(path);
    setLoading(true);
    setError(null);

    try {
      const params = new URLSearchParams({ path });
      const response = await fetchSystemTools(`/system-tools/devices/${deviceId}/files?${params}`);
      if (!response.ok) {
        const json = await response.json().catch(() => ({ error: stableT('folderPickerDialog.errors.loadDirectory') }));
        throw new Error(json.error || stableT('folderPickerDialog.errors.loadDirectory'));
      }
      const json = await response.json();
      if (id !== requestId.current) return;
      const entries: FileEntry[] = Array.isArray(json.data) ? json.data : [];
      // Only keep directories
      setDirectories(
        entries
          .filter((e) => e.type === 'directory')
          .sort((a, b) => a.name.localeCompare(b.name))
      );
      setTruncated(json.truncated === true);
      // The agent resolves a macOS Finder alias before listing, so the chosen
      // destination must be the path it actually listed, not the alias file.
      setCurrentPath(typeof json.path === 'string' && json.path ? json.path : path);
    } catch (err) {
      if (id !== requestId.current) return;
      const message = err instanceof Error ? err.message : stableT('folderPickerDialog.errors.loadDirectory');
      setError(message);
      setDirectories([]);
      setTruncated(false);
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, [deviceId, stableT]);

  // Fetch directory when dialog opens or initialPath changes
  useEffect(() => {
    if (open) fetchDirectory(initialPath);
    // Closed, or opened for another folder: what is still on its way is void.
    return () => { requestId.current += 1; };
  }, [open, initialPath, fetchDirectory]);

  const navigateTo = useCallback((path: string) => {
    fetchDirectory(path);
  }, [fetchDirectory]);

  const goUp = useCallback(() => {
    const parentPath = getParentPath(currentPath);
    navigateTo(parentPath);
  }, [currentPath, navigateTo]);

  const handleDoubleClick = useCallback((entry: FileEntry) => {
    if (entry.type === 'directory') {
      navigateTo(entry.path);
    }
  }, [navigateTo]);

  const handleSelect = useCallback(() => {
    onSelect(currentPath);
  }, [currentPath, onSelect]);

  if (!open) return null;

  const breadcrumbs = buildBreadcrumbs(currentPath);
  const refusal = refuse?.(currentPath) ?? null;

  return (
    <Dialog open={true} onClose={onClose} title={title} maxWidth="xl" className="flex max-h-[80vh] flex-col">
        {/* Header */}
        <div className="flex items-center justify-between border-b px-4 py-3">
          <h2 className="text-lg font-semibold">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            title={t('common:actions.close')}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <ul className="max-h-24 shrink-0 overflow-auto border-b px-4 py-2 text-sm" data-testid="folder-picker-items">
          {itemNames.map((name) => (
            <li key={name} className="truncate" title={name}>{name}</li>
          ))}
        </ul>

        {/* Breadcrumb navigation */}
        <div className="flex items-center gap-2 border-b px-4 py-2">
          <button
            type="button"
            onClick={goUp}
            disabled={isPathRoot(currentPath)}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40 disabled:hover:bg-transparent"
            title={t('folderPickerDialog.goUp')}
          >
            <ArrowUp className="h-4 w-4" />
          </button>

          <div className="flex min-w-0 flex-wrap items-center gap-1 text-sm">
            <button
              type="button"
              onClick={() => navigateTo(breadcrumbs.rootPath)}
              className="shrink-0 text-foreground hover:text-primary"
            >
              {breadcrumbs.rootLabel}
            </button>
            {breadcrumbs.segments.map((segment) => (
              <span key={segment.path} className="flex items-center gap-1">
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/50" />
                <button
                  type="button"
                  onClick={() => navigateTo(segment.path)}
                  className="truncate text-foreground hover:text-primary"
                >
                  {segment.label}
                </button>
              </span>
            ))}
          </div>
        </div>

        {/* Current path display */}
        <div className="border-b bg-muted/30 px-4 py-2">
          <p className="text-xs text-muted-foreground">{t('folderPickerDialog.selectedFolder')}</p>
          <p className="truncate text-sm font-medium" data-testid="folder-picker-path">{currentPath}</p>
        </div>

        {truncated && !loading && !error && (
          <p className="border-b bg-warning/10 px-4 py-2 text-sm text-warning" data-testid="folder-picker-truncated">
            {t('folderPickerDialog.truncated')}
          </p>
        )}

        {/* Directory listing */}
        <div className="u-min-h-px-200 flex-1 overflow-auto">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : error ? (
            <div className="flex flex-col items-center gap-2 py-12">
              <AlertCircle className="h-6 w-6 text-destructive" />
              <p className="text-sm text-destructive">{error}</p>
              <button
                type="button"
                onClick={() => fetchDirectory(currentPath)}
                className="text-xs text-primary hover:underline"
              >
                {t('common:actions.retry')}
              </button>
            </div>
          ) : directories.length === 0 ? (
            <div className="py-12 text-center text-sm text-muted-foreground">
              {t('folderPickerDialog.noSubdirectories')}
            </div>
          ) : (
            <div className="divide-y">
              {directories.map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  className="flex w-full items-center gap-3 px-4 py-2 text-left transition hover:bg-muted/50"
                  onDoubleClick={() => handleDoubleClick(entry)}
                  onClick={() => navigateTo(entry.path)}
                >
                  <Folder className="h-5 w-5 shrink-0 text-primary" />
                  <span className="truncate text-sm">{entry.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-3 border-t px-4 py-3">
          {refusal && (
            <p id="folder-picker-refusal" data-testid="folder-picker-refusal" className="mr-auto text-sm text-muted-foreground">
              {refusal}
            </p>
          )}
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            {t('common:actions.cancel')}
          </button>
          <button
            type="button"
            onClick={handleSelect}
            // Until the device has answered, the folder shown is not the one it would be.
            disabled={loading || error !== null || refusal !== null}
            aria-describedby={refusal ? 'folder-picker-refusal' : undefined}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('folderPickerDialog.selectFolder')}
          </button>
        </div>
    </Dialog>
  );
}
