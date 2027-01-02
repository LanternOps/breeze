import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { usePermissions } from '@/lib/permissions';
import { useLive } from '@/hooks/useLive';
import { formatNumber } from '@/lib/i18n/format';
import LoadMoreRows from './LoadMoreRows';
import NetworkBaselineList from './NetworkBaselineList';
import { readBaselines, readMoreBaselines, type LoadedBaselines } from './networkChangePages';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';
import { runAction, handleActionError, ActionError } from '@/lib/runAction';
import type { NetworkBaseline } from './networkTypes';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { LoadErrorState, loadErrorFromThrown, type LoadError } from '../shared/states';

const NO_BASELINES: NetworkBaseline[] = [];

type SiteOption = {
  id: string;
  name: string;
};

type BaselineFormState = {
  siteId: string;
  subnet: string;
  enabled: boolean;
  intervalHours: number;
  alertNewDevice: boolean;
  alertDisappeared: boolean;
  alertChanged: boolean;
  alertRogueDevice: boolean;
};

type NetworkBaselinesPanelProps = {
  currentOrgId: string | null;
  currentSiteId: string | null;
  siteOptions: SiteOption[];
  timezone?: string;
};

const cidrRegex = /^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/;

function createDefaultForm(currentSiteId: string | null, siteOptions: SiteOption[]): BaselineFormState {
  return {
    siteId: currentSiteId ?? siteOptions[0]?.id ?? '',
    subnet: '',
    enabled: true,
    intervalHours: 4,
    alertNewDevice: true,
    alertDisappeared: true,
    alertChanged: true,
    alertRogueDevice: false
  };
}

function mapBaselineToForm(baseline: NetworkBaseline): BaselineFormState {
  return {
    siteId: baseline.siteId,
    subnet: baseline.subnet,
    enabled: baseline.scanSchedule.enabled,
    intervalHours: baseline.scanSchedule.intervalHours,
    alertNewDevice: baseline.alertSettings.newDevice,
    alertDisappeared: baseline.alertSettings.disappeared,
    alertChanged: baseline.alertSettings.changed,
    alertRogueDevice: baseline.alertSettings.rogueDevice
  };
}

export default function NetworkBaselinesPanel({
  currentOrgId,
  currentSiteId,
  siteOptions,
  timezone
}: NetworkBaselinesPanelProps) {
  const { t } = useTranslation('discovery');
  // Null until a read of this organization and site answered.
  const [loaded, setLoaded] = useState<LoadedBaselines | null>(null);
  const loadedRef = useRef<LoadedBaselines | null>(null);
  loadedRef.current = loaded;
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<LoadError | null>(null);
  const baselines = loaded?.rows ?? NO_BASELINES;
  const baselinesRequest = useRef(0);
  // A read of the list is running: "Load more" waits, or it would throw that answer away.
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const { can } = usePermissions();
  // Without the permission nothing is offered. Refused all the same: the controls stay, off, and the panel says why.
  const mayManage = can('devices', 'write');
  const [refused, setRefused] = useState(false);
  const canManage = mayManage && !refused;
  // The baseline as it was when Edit was chosen: a list read again never turns the form into that of a new one.
  const [editing, setEditing] = useState<NetworkBaseline | null>(null);
  const editingId = editing?.id ?? null;
  const formRef = useRef<HTMLFormElement>(null);
  const [deleteTarget, setDeleteTarget] = useState<NetworkBaseline | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [form, setForm] = useState<BaselineFormState>(() => createDefaultForm(currentSiteId, siteOptions));

  const siteNameById = useMemo(
    () => new Map(siteOptions.map((site) => [site.id, site.name])),
    [siteOptions]
  );

  const query = useMemo(() => {
    const params = new URLSearchParams();
    if (currentOrgId) params.set('orgId', currentOrgId);
    if (currentSiteId) params.set('siteId', currentSiteId);
    return params.toString();
  }, [currentOrgId, currentSiteId]);

  const live = useLive();
  const fetchBaselines = useCallback(async () => {
    if (!live.current) return;
    const request = ++baselinesRequest.current;
    setRefreshing(true);
    setError(null);
    // Rows that could not be read again say so until they could.
    if (loadedRef.current?.key !== query) setLoadError(null);

    // Rows of another organization or site never stand in for this one's, not even while they load.
    setLoaded((previous) => (previous?.key === query ? previous : null));
    setMoreError(null);
    // The same list again (a refresh, or after an action) comes back as long as it was.
    const shown = loadedRef.current?.key === query ? loadedRef.current.read : undefined;
    try {
      const next = await readBaselines(query, shown);
      if (request !== baselinesRequest.current) return;
      setLoaded(next);
      setLoadError(null);
    } catch (fetchError) {
      if (request !== baselinesRequest.current) return;
      const failure = loadErrorFromThrown(fetchError);
      setLoadError(failure);
      if (failure && !failure.retryable) setLoaded(null);
    } finally {
      if (request === baselinesRequest.current) setRefreshing(false);
    }
  }, [query, live]);

  // The list as it is when an action ends, not as it was when it started.
  const refetchBaselines = useRef(fetchBaselines);
  refetchBaselines.current = fetchBaselines;

  const loadMore = async () => {
    if (!loaded || loadingMore || refreshing) return;
    const request = ++baselinesRequest.current;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const next = await readMoreBaselines(loaded);
      if (request === baselinesRequest.current) setLoaded(next);
    } catch (moreFailure) {
      if (request === baselinesRequest.current) setMoreError(loadErrorFromThrown(moreFailure));
    } finally {
      setLoadingMore(false);
    }
  };

  useEffect(() => {
    fetchBaselines();
  }, [fetchBaselines]);

  useEffect(() => {
    if (editingId) return;
    setForm((previous) => ({
      ...previous,
      siteId: currentSiteId ?? previous.siteId ?? siteOptions[0]?.id ?? ''
    }));
  }, [currentSiteId, editingId, siteOptions]);

  const resetForm = useCallback(() => {
    setEditing(null);
    setForm(createDefaultForm(currentSiteId, siteOptions));
  }, [currentSiteId, siteOptions]);
  const resetFormNow = useRef(resetForm);
  resetFormNow.current = resetForm;

  const handleEdit = (baseline: NetworkBaseline) => {
    setEditing(baseline);
    setForm(mapBaselineToForm(baseline));
    setInfo(null);
    setError(null);
    // On a narrow screen the form stands below the list, out of sight.
    if (formRef.current) scrollWithinNearest(formRef.current);
  };

  const validateForm = (): string | null => {
    if (!form.siteId.trim()) return t('networkBaselinesPanel.validation.selectSite');
    if (!cidrRegex.test(form.subnet.trim())) return t('networkBaselinesPanel.validation.cidr');
    if (!Number.isInteger(form.intervalHours) || form.intervalHours < 1 || form.intervalHours > 168) {
      return t('networkBaselinesPanel.validation.interval');
    }
    return null;
  };

  const handleSubmit = async (submitEvent: FormEvent) => {
    submitEvent.preventDefault();

    const validationError = validateForm();
    if (validationError) {
      setError(validationError);
      return;
    }

    setSaving(true);
    setError(null);
    setInfo(null);

    const scanSchedule = {
      enabled: form.enabled,
      intervalHours: form.intervalHours
    };
    const alertSettings = {
      newDevice: form.alertNewDevice,
      disappeared: form.alertDisappeared,
      changed: form.alertChanged,
      rogueDevice: form.alertRogueDevice
    };

    // Mutations go through runAction so every failure is toasted (#3531); the
    // inline banner is kept as well because the form it describes stays open.
    const onFailure = (err: unknown, fallback: string) => {
      handleActionError(err, fallback);
      if (err instanceof ActionError) {
        if (err.status === 401) return;
        if (err.status === 403) setRefused(true);
      }
      setError(err instanceof Error ? err.message : fallback);
    };

    const saveFallback = editingId
      ? t('networkBaselinesPanel.errors.update')
      : t('networkBaselinesPanel.errors.create');
    try {
      if (editingId) {
        await runAction({
          request: () =>
            fetchWithAuth(`/network/baselines/${editingId}`, {
              method: 'PATCH',
              body: JSON.stringify({ scanSchedule, alertSettings })
            }),
          errorFallback: saveFallback,
          onUnauthorized: handleSessionExpired,
        });

        setInfo(t('networkBaselinesPanel.messages.updated'));
      } else {
        await runAction({
          request: () =>
            fetchWithAuth('/network/baselines', {
              method: 'POST',
              body: JSON.stringify({
                orgId: currentOrgId ?? undefined,
                siteId: form.siteId.trim(),
                subnet: form.subnet.trim(),
                scanSchedule,
                alertSettings
              })
            }),
          errorFallback: saveFallback,
          onUnauthorized: handleSessionExpired,
        });

        setInfo(t('networkBaselinesPanel.messages.created'));
      }

      await refetchBaselines.current();
      resetFormNow.current();
    } catch (saveError) {
      onFailure(saveError, saveFallback);
    } finally {
      setSaving(false);
    }
  };

  const handleRunNow = async (baseline: NetworkBaseline) => {
    setError(null);
    setInfo(null);

    const fallback = t('networkBaselinesPanel.errors.run');
    try {
      const payload = await runAction<unknown>({
        request: () =>
          fetchWithAuth(`/network/baselines/${baseline.id}/scan`, {
            method: 'POST'
          }),
        errorFallback: fallback,
        onUnauthorized: handleSessionExpired,
      });

      const queueJobId = payload && typeof payload === 'object' && typeof (payload as { queueJobId?: unknown }).queueJobId === 'string'
        ? (payload as { queueJobId: string }).queueJobId
        : null;

      setInfo(queueJobId ? t('networkBaselinesPanel.messages.scanQueuedWithId', { id: queueJobId }) : t('networkBaselinesPanel.messages.scanQueued'));
      await refetchBaselines.current();
    } catch (runError) {
      handleActionError(runError, fallback);
      if (runError instanceof ActionError && runError.status === 401) return;
      if (runError instanceof ActionError && runError.status === 403) setRefused(true);
      setError(runError instanceof Error ? runError.message : fallback);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;

    setDeleting(true);
    setError(null);
    setInfo(null);

    // The ConfirmDialog stays open on failure, and the page `error` banner
    // renders behind it (#3531) — runAction's toast is what the operator sees.
    const fallback = t('networkBaselinesPanel.errors.delete');
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/network/baselines/${deleteTarget.id}?deleteChanges=true`, {
            method: 'DELETE'
          }),
        errorFallback: fallback,
        onUnauthorized: handleSessionExpired,
      });

      setInfo(t('networkBaselinesPanel.messages.deleted', { subnet: deleteTarget.subnet }));
      await refetchBaselines.current();
      if (editingId === deleteTarget.id) {
        resetFormNow.current();
      }
      setDeleteTarget(null);
    } catch (deleteError) {
      handleActionError(deleteError, fallback);
      if (deleteError instanceof ActionError && deleteError.status === 401) return;
      if (deleteError instanceof ActionError && deleteError.status === 403) setRefused(true);
      setError(deleteError instanceof Error ? deleteError.message : fallback);
    } finally {
      setDeleting(false);
    }
  };

  const countText = !loaded
    ? null
    : !loaded.more
      ? t('networkBaselinesPanel.configuredCount', { count: baselines.length })
      : loaded.total === null
        ? t('networkBaselinesPanel.shownMore', { shown: formatNumber(baselines.length) })
        : t('networkBaselinesPanel.shownOf', { shown: formatNumber(baselines.length), total: formatNumber(loaded.total) });

  return (
    <>
    <div className={mayManage ? 'grid gap-6 xl:grid-cols-[2fr_1fr]' : 'grid gap-6'}>
      {/* min-w-0: a column does not grow to its content, so a wide table scrolls in its own box. */}
      <div className="min-w-0 rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-semibold">{t('networkBaselinesPanel.title')}</h2>
            {loaded && (
              <p className="text-sm text-muted-foreground">{countText}</p>
            )}
          </div>
          <button
            type="button"
            onClick={() => fetchBaselines()}
            className="inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
          >
            <RefreshCw className="h-4 w-4" />
            {t('common:actions.refresh')}
          </button>
        </div>

        {refused && (
          <div className="mt-4 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-ink">
            {t('networkBaselinesPanel.permissionManage')}
          </div>
        )}

        {error && (
          <div role="alert" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
            {error}
          </div>
        )}
        {info && (
          <div role="status" className="mt-4 rounded-md border border-success/40 bg-success/10 px-3 py-2 text-sm text-success-ink">
            {info}
          </div>
        )}

        <div className="mt-4 space-y-4">
          {loadError && !loaded && (
            <LoadErrorState
              error={loadError}
              onRetry={() => void fetchBaselines()}
              title={t('networkBaselinesPanel.errors.load')}
              testId="baselines-load-error"
            />
          )}
          {(loaded || !loadError) && (
            <NetworkBaselineList
              baselines={baselines}
              cut={loaded?.more ?? false}
              loading={!loaded}
              staleError={loadError}
              onRetry={fetchBaselines}
              listKey={query}
              siteNames={siteNameById}
              currentSiteId={currentSiteId}
              timezone={timezone}
              mayManage={mayManage}
              refused={refused}
              onRunNow={handleRunNow}
              onEdit={handleEdit}
              onDelete={setDeleteTarget}
            />
          )}
          {loaded?.more && (
            <LoadMoreRows
              onLoadMore={() => void loadMore()}
              busy={loadingMore}
              waiting={refreshing}
              error={moreError}
              errorTitle={t('networkBaselinesPanel.errors.loadMore')}
              note={t('networkBaselinesPanel.pagerCountsLoaded')}
              testId="baselines-load-more"
            />
          )}
        </div>
      </div>

      {mayManage && <form ref={formRef} onSubmit={handleSubmit} className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-semibold">{editing ? t('networkBaselinesPanel.form.editTitle') : t('networkBaselinesPanel.form.createTitle')}</h2>
            <p className="text-sm text-muted-foreground">
              {editing
                ? t('networkBaselinesPanel.form.editDescription')
                : t('networkBaselinesPanel.form.createDescription')}
            </p>
          </div>
          {editing && (
            <button
              type="button"
              onClick={resetForm}
              className="rounded-md border px-2 py-1 text-xs hover:bg-muted"
            >
              {t('common:actions.cancel')}
            </button>
          )}
        </div>

        <div className="mt-4 space-y-4">
          <div>
            <label className="mb-1 block text-xs font-medium text-muted-foreground">{t('common:labels.site')}</label>
            <select
              value={form.siteId}
              onChange={(event) => setForm((previous) => ({ ...previous, siteId: event.target.value }))}
              disabled={!!editing}
              className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60"
            >
              <option value="">{t('networkBaselinesPanel.options.selectSite')}</option>
              {siteOptions.map((site) => (
                <option key={site.id} value={site.id}>
                  {site.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-muted-foreground">{t('networkBaselinesPanel.fields.subnetCidr')}</label>
            <input
              type="text"
              value={form.subnet}
              onChange={(event) => setForm((previous) => ({ ...previous, subnet: event.target.value }))}
              placeholder={t('networkBaselinesPanel.placeholders.subnet')}
              disabled={!!editing}
              className="h-9 w-full rounded-md border bg-background px-3 text-sm font-mono focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60"
            />
            <p className="mt-1 text-xs text-muted-foreground">{t('networkBaselinesPanel.subnetTopologyNote')}</p>
            {editing && (
              <p className="mt-1 text-xs text-muted-foreground">{t('networkBaselinesPanel.form.immutableHint')}</p>
            )}
          </div>

          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(event) => setForm((previous) => ({ ...previous, enabled: event.target.checked }))}
              className="h-4 w-4 rounded border"
            />
            {t('networkBaselinesPanel.fields.enableScheduledScans')}
          </label>

          <div>
            <label className="mb-1 block text-xs font-medium text-muted-foreground">{t('networkBaselinesPanel.fields.scanInterval')}</label>
            <input
              type="number"
              min={1}
              max={168}
              value={form.intervalHours}
              onChange={(event) => setForm((previous) => ({ ...previous, intervalHours: Number(event.target.value) || 1 }))}
              className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>

          <div className="rounded-md border p-3">
            <p className="text-xs font-medium text-muted-foreground">{t('networkBaselinesPanel.fields.alertSettings')}</p>
            <div className="mt-2 space-y-2 text-sm">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={form.alertNewDevice}
                  onChange={(event) => setForm((previous) => ({ ...previous, alertNewDevice: event.target.checked }))}
                  className="h-4 w-4 rounded border"
                />
                {t('networkBaselinesPanel.alertLabels.newDevice')}
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={form.alertDisappeared}
                  onChange={(event) => setForm((previous) => ({ ...previous, alertDisappeared: event.target.checked }))}
                  className="h-4 w-4 rounded border"
                />
                {t('networkBaselinesPanel.alertLabels.disappeared')}
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={form.alertChanged}
                  onChange={(event) => setForm((previous) => ({ ...previous, alertChanged: event.target.checked }))}
                  className="h-4 w-4 rounded border"
                />
                {t('networkBaselinesPanel.alertLabels.changed')}
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={form.alertRogueDevice}
                  onChange={(event) => setForm((previous) => ({ ...previous, alertRogueDevice: event.target.checked }))}
                  className="h-4 w-4 rounded border"
                />
                {t('networkBaselinesPanel.alertLabels.rogue')}
              </label>
            </div>
          </div>
        </div>

        <button
          type="submit"
          disabled={saving || !canManage}
          className="mt-6 w-full rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {saving
            ? (editing ? t('common:states.saving') : t('networkBaselinesPanel.actions.creating'))
            : (editing ? t('networkBaselinesPanel.actions.saveSettings') : t('networkBaselinesPanel.actions.create'))}
        </button>
      </form>}
    </div>
    <ConfirmDialog
      open={deleteTarget !== null}
      // While the request runs the question stays, so its answer never closes the one for another baseline.
      onClose={() => { if (!deleting) setDeleteTarget(null); }}
      onConfirm={handleConfirmDelete}
      title={t('networkBaselinesPanel.deleteDialog.title')}
      message={t('networkBaselinesPanel.deleteDialog.message', { subnet: deleteTarget?.subnet })}
      confirmLabel={t('networkBaselinesPanel.deleteDialog.confirm')}
      variant="destructive"
      isLoading={deleting}
    />
    </>
  );
}
