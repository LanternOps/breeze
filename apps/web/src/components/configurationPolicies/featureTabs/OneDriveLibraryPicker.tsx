import { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { X, Search, Cloud, Loader2, Plus, AlertTriangle, CloudOff } from 'lucide-react';
import {
  fetchM365ConnectionStatus,
  fetchOneDriveLibraries,
  type OneDriveLibrary,
} from '../../../lib/api/onedrive';
import { useFeatureDirty } from './featureEditing';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Dialog } from '../../shared/Dialog';
import { useDiscardGuard } from '../../settings/useDiscardGuard';
import { LoadErrorState, loadErrorFromThrown, StateRegion, type LoadError } from '../../shared/states';

export type PickedLibrary = {
  libraryId: string;
  displayName: string;
  siteUrl: string;
  siteId: string;
  webId: string;
  listId: string;
};

type OneDriveLibraryPickerProps = {
  orgId?: string;
  onAdd: (lib: PickedLibrary) => void;
  onClose: () => void;
};

type SkippedSite = { siteId: string; code: string };

// State machine: while we don't yet know the connection status we're 'checking';
// a false status short-circuits to 'disconnected' WITHOUT ever fetching
// libraries (Graph call would 409). A true status flips us into the library
// list, which has its own loading/error/ready phases.
type Phase = 'checking' | 'disconnected' | 'loading' | 'error' | 'ready';

const NO_MANUAL = { id: '', name: '' };

// Map a Graph library row to the wire shape the tab persists. libraryId is the
// composite autoMountValue; siteId is the BARE GUID (spSiteId), matching the DB
// column meaning — NOT the `siteId` field (which is the composite Graph id).
function toPicked(lib: OneDriveLibrary): PickedLibrary {
  return {
    libraryId: lib.autoMountValue,
    displayName: lib.libraryName,
    siteUrl: lib.siteUrl,
    siteId: lib.spSiteId,
    webId: lib.webId,
    listId: lib.listId,
  };
}

export default function OneDriveLibraryPicker({ orgId, onAdd, onClose }: OneDriveLibraryPickerProps) {
  const { t } = useTranslation('policies');
  const { markDirty } = useFeatureDirty();
  const [phase, setPhase] = useState<Phase>('checking');
  const [failure, setFailure] = useState<{ of: 'connection' | 'libraries'; error: LoadError } | null>(null);
  const [libraries, setLibraries] = useState<OneDriveLibrary[]>([]);
  const [skippedSites, setSkippedSites] = useState<SkippedSite[]>([]);
  const [query, setQuery] = useState('');
  const [manualOpen, setManualOpen] = useState(false);
  // Here and not in the form: a retry and the toggle take the form away, not the text.
  const [manual, setManual] = useState(NO_MANUAL);
  const typed = manual.id.trim() !== '' || manual.name.trim() !== '';
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: typed, onClose });

  // Generation token for the in-flight connection/library fetch. Every state
  // write that happens after an `await` is gated on it, and the token is
  // invalidated on unmount, on an `orgId` change, and on each Retry. Graph
  // calls here are slow (a site enumeration plus a drive call per site), so
  // closing the picker mid-flight — or retrying twice — is easy to do by hand:
  // without the gate a late response either warns about setting state on an
  // unmounted component or overwrites the newer request's result.
  const requestRef = useRef(0);

  const fail = useCallback((of: 'connection' | 'libraries', err: unknown) => {
    const error = loadErrorFromThrown(err);
    // Null: the session ended and the auth redirect takes over.
    if (!error) return;
    setFailure({ of, error });
    setPhase('error');
  }, []);

  const loadLibraries = useCallback(
    async (token: number) => {
      setPhase('loading');
      setFailure(null);
      try {
        const { libraries: libs, skippedSites: skipped } = await fetchOneDriveLibraries(orgId);
        if (token !== requestRef.current) return;
        setLibraries(libs);
        setSkippedSites(skipped);
        setPhase('ready');
      } catch (err) {
        if (token !== requestRef.current) return;
        fail('libraries', err);
      }
    },
    [orgId, fail],
  );

  // Check connection FIRST; only fetch libraries when actually connected.
  const checkConnection = useCallback(
    async (token: number) => {
      setPhase('checking');
      setFailure(null);
      try {
        const connected = await fetchM365ConnectionStatus(orgId);
        if (token !== requestRef.current) return;
        if (connected) {
          await loadLibraries(token);
        } else {
          setPhase('disconnected');
        }
      } catch (err) {
        if (token !== requestRef.current) return;
        fail('connection', err);
      }
    },
    [orgId, loadLibraries, fail],
  );

  // Claims a fresh token (invalidating whatever was in flight) and starts a load.
  const startCheck = useCallback(() => {
    requestRef.current += 1;
    void checkConnection(requestRef.current);
  }, [checkConnection]);

  // What was typed by hand beside the failure stays in view when the list comes.
  const retry = () => {
    if (typed) setManualOpen(true);
    startCheck();
  };

  useEffect(() => {
    startCheck();
    // Bumping on cleanup invalidates the request this effect started, so a
    // response that lands after unmount is dropped instead of setting state.
    return () => {
      requestRef.current += 1;
    };
  }, [startCheck]);

  // Group filtered libraries by site name, preserving first-seen order.
  const groups = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    const matches = libraries.filter((lib) => {
      if (!normalized) return true;
      return (
        lib.libraryName.toLowerCase().includes(normalized) ||
        lib.siteName.toLowerCase().includes(normalized) ||
        lib.siteUrl.toLowerCase().includes(normalized)
      );
    });
    const bySite = new Map<string, OneDriveLibrary[]>();
    for (const lib of matches) {
      const bucket = bySite.get(lib.siteName);
      if (bucket) bucket.push(lib);
      else bySite.set(lib.siteName, [lib]);
    }
    return Array.from(bySite.entries());
  }, [libraries, query]);

  const handleAddLibrary = (lib: OneDriveLibrary) => {
    markDirty();
    onAdd(toPicked(lib));
  };

  return (
    <>
    <Dialog
      open
      onClose={requestClose}
      title={t('oneDriveLibraryPicker.label')}
      labelledBy="onedrive-picker-title"
      maxWidth="2xl"
    >
      <div data-testid="onedrive-picker" className="flex max-h-[80vh] flex-col overflow-hidden rounded-lg">
        {/* Header */}
        <div className="flex items-center justify-between border-b px-6 py-4">
          <div className="flex items-center gap-3">
            <Cloud className="h-5 w-5 text-primary" />
            <div>
              <h2 id="onedrive-picker-title" className="text-lg font-semibold">{t('oneDriveLibraryPicker.title')}</h2>
              <p className="text-sm text-muted-foreground">
                {t('oneDriveLibraryPicker.description')}
              </p>
            </div>
          </div>
          <button
            type="button"
            data-testid="onedrive-picker-close"
            onClick={requestClose}
            className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
            aria-label={t('common:actions.close')}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Search (only meaningful in the connected list view) */}
        {phase === 'ready' && (
          <div className="border-b px-6 py-3">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                data-testid="onedrive-picker-search"
                placeholder={t('oneDriveLibraryPicker.search')}
                aria-label={t('oneDriveLibraryPicker.search')}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="h-9 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
          </div>
        )}

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-4">
          <StateRegion label={t('oneDriveLibraryPicker.label')}>
            {(phase === 'checking' || phase === 'loading') && (
              <div data-testid="onedrive-picker-loading" data-state-loading="" className="flex items-center justify-center py-12">
                <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
              </div>
            )}

            {phase === 'error' && failure && (
              <div className="space-y-4">
                <LoadErrorState
                  error={failure.error}
                  onRetry={retry}
                  title={failure.of === 'connection' ? t('oneDriveLibraryPicker.connectionFailed') : t('oneDriveLibraryPicker.librariesFailed')}
                  testId="onedrive-picker-error"
                />
                {/* The way forward while Graph cannot be browsed. */}
                <ManualPaste value={manual} onChange={setManual} onAdd={onAdd} />
              </div>
            )}
          </StateRegion>

          {phase === 'disconnected' && (
            <div data-testid="onedrive-picker-no-connection" className="space-y-4">
              <div className="flex items-start gap-3 rounded-md border border-warning/40 bg-warning/10 px-4 py-3">
                <CloudOff className="mt-0.5 h-5 w-5 shrink-0 text-warning-strong" />
                <div className="text-sm">
                  <p className="font-medium">{t('oneDriveLibraryPicker.noConnection')}</p>
                  <p className="mt-1 text-foreground/80">
                    {t('oneDriveLibraryPicker.noConnectionHint')}
                  </p>
                  <a
                    href="/integrations#m365"
                    className="mt-2 inline-block font-medium text-primary-ink hover:underline"
                  >
                    {t('oneDriveLibraryPicker.openConnectionSettings')}
                  </a>
                </div>
              </div>
              <ManualPaste value={manual} onChange={setManual} onAdd={onAdd} />
            </div>
          )}

          {phase === 'ready' && (
            <div className="space-y-4">
              {skippedSites.length > 0 && (
                <div
                  data-testid="onedrive-picker-skipped-warning"
                  className="flex items-center gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-ink"
                >
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  {t('oneDriveLibraryPicker.skippedSites', { count: skippedSites.length })}
                </div>
              )}

              <p data-testid="onedrive-picker-site-limit" className="text-xs text-muted-foreground">
                {t('oneDriveLibraryPicker.siteLimit')}
              </p>

              {groups.length === 0 ? (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  {libraries.length === 0 ? t('oneDriveLibraryPicker.noneFound') : t('oneDriveLibraryPicker.noMatches')}
                </p>
              ) : (
                groups.map(([siteName, libs]) => (
                  <div key={siteName} className="space-y-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      {siteName}
                    </h3>
                    <div className="space-y-2">
                      {libs.map((lib) => {
                        const disabled = !lib.autoMountValue;
                        return (
                          <div
                            key={lib.driveId}
                            className="flex items-center justify-between gap-3 rounded-lg border bg-background p-3"
                          >
                            <div className="min-w-0">
                              <p className="truncate text-sm font-medium">{lib.libraryName}</p>
                              {disabled ? (
                                <p className="truncate text-xs text-warning-ink">
                                  {t('oneDriveLibraryPicker.notMountable')}
                                </p>
                              ) : (
                                <p className="truncate text-xs text-muted-foreground">{lib.siteUrl}</p>
                              )}
                            </div>
                            <button
                              type="button"
                              data-testid={`onedrive-picker-add-${lib.driveId}`}
                              onClick={() => handleAddLibrary(lib)}
                              disabled={disabled}
                              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-primary/40 px-3 py-1.5 text-sm font-medium text-primary-ink transition hover:bg-primary/10 disabled:cursor-not-allowed disabled:opacity-40"
                            >
                              <Plus className="h-4 w-4" />
                              {t('common:actions.add')}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))
              )}

              {/* Manual paste stays available as a secondary path in the connected view. */}
              <div className="border-t pt-3">
                <button
                  type="button"
                  data-testid="onedrive-picker-manual-toggle"
                  onClick={() => setManualOpen((v) => !v)}
                  className="text-sm font-medium text-muted-foreground hover:text-foreground"
                >
                  {manualOpen ? t('oneDriveLibraryPicker.hideManual') : t('oneDriveLibraryPicker.showManual')}
                </button>
                {manualOpen && (
                  <div className="mt-3">
                    <ManualPaste value={manual} onChange={setManual} onAdd={onAdd} />
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end border-t px-6 py-4">
          <button
            type="button"
            onClick={requestClose}
            className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
          >
            {t('common:actions.done')}
          </button>
        </div>
      </div>
    </Dialog>
    {discardDialog}
    </>
  );
}

// Composite-ID paste fallback. Validates the `tenantId=` prefix (mirrors the
// server-side library-id format) so bad input is caught before it reaches Save.
function ManualPaste({ value, onChange, onAdd }: {
  value: typeof NO_MANUAL;
  onChange: (next: typeof NO_MANUAL) => void;
  onAdd: (lib: PickedLibrary) => void;
}) {
  const { t } = useTranslation('policies');
  const { markDirty } = useFeatureDirty();
  const [manualError, setManualError] = useState<string | null>(null);

  const submit = () => {
    const libraryId = value.id.trim();
    const displayName = value.name.trim();
    if (!libraryId.startsWith('tenantId=')) {
      setManualError(t('oneDriveLibraryPicker.idFormat'));
      return;
    }
    if (!displayName) {
      setManualError(t('oneDriveLibraryPicker.nameRequired'));
      return;
    }
    markDirty();
    onAdd({ libraryId, displayName, siteUrl: '', siteId: '', webId: '', listId: '' });
    onChange(NO_MANUAL);
    setManualError(null);
  };

  return (
    <div className="space-y-3 rounded-md border border-dashed bg-muted/30 px-4 py-4">
      <div>
        <label className="text-sm font-medium">{t('oneDriveLibraryPicker.compositeId')}</label>
        <input
          type="text"
          data-testid="onedrive-picker-manual-id"
          value={value.id}
          onChange={(e) => onChange({ ...value, id: e.target.value })}
          placeholder="tenantId=…&siteId=…&webId=…&listId=…"
          className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
        />
      </div>
      <div>
        <label className="text-sm font-medium">{t('oneDriveLibraryPicker.displayName')}</label>
        <input
          type="text"
          data-testid="onedrive-picker-manual-name"
          value={value.name}
          onChange={(e) => onChange({ ...value, name: e.target.value })}
          placeholder={t('oneDriveLibraryPicker.namePlaceholder')}
          className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
        />
      </div>
      {manualError && (
        <p data-testid="onedrive-picker-manual-error" className="text-xs text-destructive-ink">
          {manualError}
        </p>
      )}
      <div className="flex justify-end">
        <button
          type="button"
          data-testid="onedrive-picker-manual-submit"
          onClick={submit}
          className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90"
        >
          {t('common:actions.add')}
        </button>
      </div>
    </div>
  );
}
