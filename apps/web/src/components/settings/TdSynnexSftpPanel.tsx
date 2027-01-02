import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, Plug, RefreshCw } from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import PermissionFieldset, { useMayChange } from './PermissionFieldset';
import { useStableT } from '@/lib/i18n/useStableT';
import { runAction, handleActionError } from '../../lib/runAction';
import { isApiFailure, extractApiError } from '../../lib/apiError';
import { showToast } from '../shared/Toast';
import { SearchBox } from '../shared/filter/SearchBox';
import { ErrorState } from '../shared/states/ErrorState';
import { StateRegion } from '../shared/states/StateRegion';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { formatNumber } from '@/lib/i18n/format';
import { formatDateTime } from '@/lib/dateTimeFormat';

// The API masks a populated password as this sentinel. It must never be echoed
// back on save (the service skips it, but the input is kept empty regardless so
// a "leave blank to keep current" save is the obvious default).
const MASKED = '********';
const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

const REGIONS = ['US', 'CA'] as const;
type Region = (typeof REGIONS)[number];

interface SftpStatus {
  configured: boolean;
  enabled: boolean;
  id?: string;
  region?: string;
  accountNumber?: string;
  // Derived server-side from region + account number. Rendered read-only so a
  // typo'd account number is obvious before the first nightly sync runs.
  username?: string | null;
  remoteFileName?: string | null;
  host?: string;
  credentials?: { password?: string };
  lastTestStatus?: string | null;
  lastTestAt?: string | null;
  lastTestError?: string | null;
  lastSyncStatus?: string | null;
  lastSyncAt?: string | null;
  lastSyncError?: string | null;
  lastFileName?: string | null;
  lastRowCount?: number | null;
  // The server's pinned SSH host key, and a differing key it presented that was
  // refused (waiting for an administrator to review).
  hostKey?: { fingerprint: string; pinnedAt: string; acceptedBy?: string | null } | null;
  hostKeyPresented?: { fingerprint: string; seenAt: string } | null;
}

interface SftpTestResult {
  success: boolean;
  fileFound: boolean;
  message?: string;
  error?: string | null;
}

// numeric columns come back from the API as strings (Drizzle numeric -> string).
interface SftpProduct {
  id?: string;
  synnexSku: string;
  mfgPartNo: string | null;
  name: string | null;
  description?: string | null;
  status?: string | null;
  currency: string | null;
  cost: string | number | null;
  msrp: string | number | null;
  totalQty: number | null;
  warehouses?: unknown;
  syncedAt?: string | null;
}

interface ConfigForm {
  enabled: boolean;
  region: Region;
  accountNumber: string;
  password: string;
}

const EMPTY_CONFIG: ConfigForm = {
  enabled: false,
  region: 'US',
  accountNumber: '',
  password: '',
};

function asRegion(value: string | undefined): Region {
  return REGIONS.includes(value as Region) ? (value as Region) : 'US';
}

function configFromStatus(status: SftpStatus | null): ConfigForm {
  if (!status) return EMPTY_CONFIG;
  return {
    enabled: status.enabled,
    region: asRegion(status.region),
    accountNumber: status.accountNumber ?? '',
    // Never seed the form with the mask sentinel — an empty field means
    // "keep the stored password".
    password: '',
  };
}

/** Rows drawn for one search. */
const SHOWN_PRODUCTS = 50;

function toNumber(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function TdSynnexSftpPanel() {
  const { t } = useTranslation('settings');
  // The callbacks below word their toasts in the language of the moment without being made anew with it.
  const stableT = useStableT(t);
  const mayConnect = useMayChange('catalog', 'write', { partnerWide: true });
  const [status, setStatus] = useState<SftpStatus | null>(null);
  const [config, setConfig] = useState<ConfigForm>(EMPTY_CONFIG);
  // The values the form was filled with. `status` may be refreshed since.
  const [filled, setFilled] = useState<ConfigForm>(EMPTY_CONFIG);
  const fillForm = useCallback((from: SftpStatus) => {
    setConfig(configFromStatus(from));
    setFilled(configFromStatus(from));
  }, []);
  const [loading, setLoading] = useState(true);
  // Set while the stored settings were not read: no form then, only Retry.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [acceptingHostKey, setAcceptingHostKey] = useState(false);
  const [testResult, setTestResult] = useState<SftpTestResult | null>(null);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [products, setProducts] = useState<SftpProduct[]>([]);
  const [hasMore, setHasMore] = useState(false);
  // The text the shown answer is for; null until the first search.
  const [searchedTerm, setSearchedTerm] = useState<string | null>(null);
  const searchSeq = useRef(0);

  // `quiet` refreshes only the status beside a form that is already filled: it
  // keeps unsaved edits, and a failure leaves what was read before.
  const loadStatus = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const res = await fetchWithAuth('/catalog/distributors/td-synnex-sftp/status');
      if (res.status === 401) {
        UNAUTHORIZED();
        return;
      }
      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(errBody?.error ?? '');
      }
      const body = (await res.json()) as { data?: SftpStatus } | null;
      if (!body?.data) throw new Error('');
      setStatus(body.data);
      if (!quiet) fillForm(body.data);
      setLoadError(null);
    } catch (err) {
      console.error('[td-synnex-sftp] status load failed', err);
      // The server's own reason, or nothing: the title already says what failed.
      const message = err instanceof Error ? err.message : '';
      if (quiet) showToast({ message: message || stableT('tdSynnexSftpPanel.tDSYNNEXPriceFileSettingsFailedToLoad'), type: 'error' });
      else setLoadError(message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadStatus(); }, [loadStatus]);

  const loadProducts = useCallback(async (rawTerm: string) => {
    const seq = ++searchSeq.current;
    const term = rawTerm.trim();
    if (!term) {
      // The server answers an empty search with no rows: say what to type.
      setProducts([]);
      setHasMore(false);
      setSearchedTerm('');
      setSearching(false);
      return;
    }
    setSearching(true);
    try {
      // One row more than is shown: the answer has no total.
      const params = new URLSearchParams({ limit: String(SHOWN_PRODUCTS + 1), offset: '0', q: term });
      const res = await fetchWithAuth(`/catalog/distributors/td-synnex-sftp/products?${params.toString()}`);
      if (res.status === 401) {
        UNAUTHORIZED();
        return;
      }
      const body = (await res.json().catch(() => null)) as { data?: SftpProduct[]; error?: string } | null;
      // A null body means the response wasn't valid JSON — treat that as a
      // failure rather than silently rendering an empty result set.
      if (body === null) {
        throw new Error(stableT('tdSynnexSftpPanel.tDSYNNEXPriceFileSearchFailedInvalidResponse'));
      }
      if (isApiFailure(body, res.status)) {
        throw new Error(extractApiError(body, stableT('tdSynnexSftpPanel.tDSYNNEXPriceFileSearchFailed')));
      }
      const rows = body.data ?? [];
      // Nothing found: a sync may have loaded the file since the page was opened.
      if (rows.length === 0) await loadStatus(true);
      if (seq !== searchSeq.current) return;
      setProducts(rows.slice(0, SHOWN_PRODUCTS));
      setHasMore(rows.length > SHOWN_PRODUCTS);
      setSearchedTerm(term);
    } catch (err) {
      if (seq !== searchSeq.current) return;
      // The rows of the search before must not stand under the new words.
      setProducts([]);
      setHasMore(false);
      setSearchedTerm(null);
      showToast({
        message: err instanceof Error ? err.message : stableT('tdSynnexSftpPanel.tDSYNNEXPriceFileSearchFailed'),
        type: 'error',
      });
    } finally {
      if (seq === searchSeq.current) setSearching(false);
    }
  }, [loadStatus]);

  const connectionLabel = useMemo(() => {
    // The service persists 'ok' / 'error' (not the EC panel's 'success'/'failed').
    if (status?.lastTestStatus === 'ok') return t('tdSynnexSftpPanel.lastTestSucceeded');
    if (status?.lastTestStatus === 'error') {
      return status.lastTestError ?? t('tdSynnexSftpPanel.lastTestFailed');
    }
    if (status?.configured) return t('tdSynnexSftpPanel.configured');
    return t('tdSynnexSftpPanel.notConfigured');
  }, [status, t]);

  const saveConfig = useCallback(async () => {
    setSaving(true);
    try {
      const password = config.password.trim();
      const result = await runAction<{ data: SftpStatus }>({
        request: () => fetchWithAuth('/catalog/distributors/td-synnex-sftp/config', {
          method: 'PUT',
          body: JSON.stringify({
            // Always sent: the server falls back to US without it.
            region: config.region,
            // Only what differs from what was read. An emptied account number
            // is sent as null, which is how the user removes it.
            ...(config.enabled !== filled.enabled ? { enabled: config.enabled } : {}),
            ...(config.accountNumber !== filled.accountNumber
              ? { accountNumber: config.accountNumber.trim() || null }
              : {}),
            // Omit entirely when blank (or when it somehow still holds the mask)
            // so an unchanged password is never overwritten.
            ...(password && password !== MASKED ? { password } : {}),
          }),
        }),
        errorFallback: stableT('tdSynnexSftpPanel.tDSYNNEXPriceFileSettingsFailedToSave'),
        successMessage: stableT('tdSynnexSftpPanel.tDSYNNEXPriceFileSettingsSaved'),
        onUnauthorized: UNAUTHORIZED,
      });
      setStatus(result.data);
      fillForm(result.data);
    } catch (err) {
      handleActionError(err, stableT('tdSynnexSftpPanel.tDSYNNEXPriceFileSettingsFailedToSave'));
    } finally {
      setSaving(false);
    }
  }, [config, filled, fillForm]);

  const testConnection = useCallback(async () => {
    setTesting(true);
    try {
      const result = await runAction<{ data: SftpTestResult }>({
        request: () => fetchWithAuth('/catalog/distributors/td-synnex-sftp/test', { method: 'POST' }),
        errorFallback: stableT('tdSynnexSftpPanel.tDSYNNEXPriceFileConnectionTestFailed'),
        onUnauthorized: UNAUTHORIZED,
      });
      const outcome = result.data;
      setTestResult(outcome);
      if (!outcome.success) {
        // The route answers HTTP 200 with { data: { success: false } }, which
        // runAction's top-level failure check cannot see — toast it here.
        showToast({
          message: outcome.error || stableT('tdSynnexSftpPanel.tDSYNNEXPriceFileConnectionTestFailed'),
          type: 'error',
        });
      } else {
        // A brand-new TD SYNNEX account authenticates ~24h before the first file
        // is generated. That is a successful connection, not a failure.
        showToast({
          message: outcome.fileFound
            ? stableT('tdSynnexSftpPanel.connectedAndTheNightlyFileWasFound')
            : stableT('tdSynnexSftpPanel.connectedButTheNightlyFileIsNotOnTheServerYet'),
          type: 'success',
        });
      }
    } catch (err) {
      handleActionError(err, stableT('tdSynnexSftpPanel.tDSYNNEXPriceFileConnectionTestFailed'));
    } finally {
      setTesting(false);
      // Refresh lastTestStatus / lastTestAt / lastTestError, which the test route
      // persists but does not return.
      void loadStatus(true);
    }
  }, [loadStatus]);

  const acceptHostKey = useCallback(async (fingerprint: string) => {
    setAcceptingHostKey(true);
    try {
      const result = await runAction<{ data: SftpStatus }>({
        request: () => fetchWithAuth('/catalog/distributors/td-synnex-sftp/host-key/accept', {
          method: 'POST',
          body: JSON.stringify({ fingerprint }),
        }),
        errorFallback: stableT('tdSynnexSftpPanel.serverKeyCouldNotBeAccepted'),
        successMessage: stableT('tdSynnexSftpPanel.serverKeyAccepted'),
        onUnauthorized: UNAUTHORIZED,
      });
      setStatus(result.data);
    } catch (err) {
      handleActionError(err, stableT('tdSynnexSftpPanel.serverKeyCouldNotBeAccepted'));
    } finally {
      setAcceptingHostKey(false);
    }
  }, []);

  const syncNow = useCallback(async () => {
    setSyncing(true);
    try {
      // Enqueues a background job — the toast must say "queued", never "synced".
      await runAction<{ data: { queued: boolean; jobId: string } }>({
        request: () => fetchWithAuth('/catalog/distributors/td-synnex-sftp/sync', { method: 'POST' }),
        errorFallback: stableT('tdSynnexSftpPanel.tDSYNNEXPriceFileSyncCouldNotBeQueued'),
        successMessage: stableT('tdSynnexSftpPanel.tDSYNNEXPriceFileSyncQueued'),
        onUnauthorized: UNAUTHORIZED,
      });
    } catch (err) {
      handleActionError(err, stableT('tdSynnexSftpPanel.tDSYNNEXPriceFileSyncCouldNotBeQueued'));
    } finally {
      setSyncing(false);
    }
  }, []);

  if (loading || loadError !== null) {
    return (
      <StateRegion key="region" label={t('tdSynnexSftpPanel.tDSYNNEXPriceFile')}>
        {loading ? (
          <p className="text-sm text-muted-foreground" data-testid="td-synnex-sftp-loading" data-state-loading="">
            {t('tdSynnexSftpPanel.loadingTDSYNNEXPriceFile')}
          </p>
        ) : (
          <ErrorState
            title={t('tdSynnexSftpPanel.tDSYNNEXPriceFileSettingsFailedToLoad')}
            message={loadError || undefined}
            onRetry={() => void loadStatus()}
            testId="td-synnex-sftp-load-error"
          />
        )}
      </StateRegion>
    );
  }

  const passwordConfigured = status?.credentials?.password === MASKED;

  return (
    <StateRegion key="region" label={t('tdSynnexSftpPanel.tDSYNNEXPriceFile')}>
    <section className="space-y-4 border-t pt-6" data-testid="td-synnex-sftp-panel">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold">
            <Plug className="h-4 w-4" aria-hidden="true" />
            {t('tdSynnexSftpPanel.tDSYNNEXPriceFile')}
          </h2>
          <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
            {t('tdSynnexSftpPanel.connectTheTDSYNNEXNightlySFTPPriceAndAvailabilityFeed')}
          </p>
        </div>
        <div className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="td-synnex-sftp-status-label">
          {status?.lastTestStatus === 'ok' && <CheckCircle2 className="h-4 w-4 text-green-600" aria-hidden="true" />}
          {connectionLabel}
        </div>
      </div>

      <PermissionFieldset allowed={mayConnect} className="space-y-4">
      <div className="grid gap-3 md:grid-cols-2">
        <label className="text-xs font-medium">
          {t('tdSynnexSftpPanel.region')}
          <select
            value={config.region}
            onChange={(e) => setConfig((f) => ({ ...f, region: asRegion(e.target.value) }))}
            className="mt-1 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
            data-testid="td-synnex-sftp-region"
          >
            <option value="US">{t('tdSynnexSftpPanel.unitedStates')}</option>
            <option value="CA">{t('tdSynnexSftpPanel.canada')}</option>
          </select>
        </label>
        <label className="text-xs font-medium">
          {t('tdSynnexSftpPanel.accountNumber')}
          <input
            value={config.accountNumber}
            onChange={(e) => setConfig((f) => ({ ...f, accountNumber: e.target.value }))}
            inputMode="numeric"
            className="mt-1 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
            data-testid="td-synnex-sftp-account-number"
          />
          <span className="mt-1 block font-normal text-muted-foreground">
            {t('tdSynnexSftpPanel.digitsOnlyTheSFTPUsernameAndFilenameAreDerivedFromIt')}
          </span>
        </label>
        <label className="text-xs font-medium">
          {t('tdSynnexSftpPanel.password')}
          <input
            value={config.password}
            onChange={(e) => setConfig((f) => ({ ...f, password: e.target.value }))}
            className="mt-1 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
            placeholder={passwordConfigured ? MASKED : ''}
            type="password"
            autoComplete="new-password"
            data-testid="td-synnex-sftp-password"
          />
          {passwordConfigured && (
            <span className="mt-1 block font-normal text-muted-foreground" data-testid="td-synnex-sftp-password-hint">
              {t('tdSynnexSftpPanel.leaveBlankToKeepTheCurrentPassword')}
            </span>
          )}
        </label>
      </div>

      {/* Derived, server-computed connection details. Read-only on purpose: a
          typo'd account number shows up here immediately after a save. */}
      <dl className="grid gap-3 rounded-md border bg-muted/30 p-4 text-sm sm:grid-cols-3" data-testid="td-synnex-sftp-derived">
        <div>
          <dt className="text-xs text-muted-foreground">{t('tdSynnexSftpPanel.sFTPHost')}</dt>
          <dd data-testid="td-synnex-sftp-host">{status?.host ?? '-'}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('tdSynnexSftpPanel.sFTPUsername')}</dt>
          <dd data-testid="td-synnex-sftp-username">{status?.username ?? '-'}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('tdSynnexSftpPanel.remoteFile')}</dt>
          <dd data-testid="td-synnex-sftp-remote-file">{status?.remoteFileName ?? '-'}</dd>
        </div>
        <div className="sm:col-span-3">
          <dt className="text-xs text-muted-foreground">{t('tdSynnexSftpPanel.serverKey')}</dt>
          <dd className="break-all font-mono text-xs" data-testid="td-synnex-sftp-host-key">
            {status?.hostKey
              ? status.hostKey.fingerprint
              : t('tdSynnexSftpPanel.serverKeyPinnedOnFirstConnection')}
          </dd>
        </div>
      </dl>

      {status?.hostKeyPresented && (
        <div
          className="space-y-2 rounded-md border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-700 dark:text-red-400"
          data-testid="td-synnex-sftp-host-key-changed"
        >
          <p className="flex items-start gap-2 font-medium">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            {t('tdSynnexSftpPanel.serverKeyChanged')}
          </p>
          <dl className="grid gap-1 font-mono text-xs">
            <div>
              <dt className="inline font-sans text-muted-foreground">{t('tdSynnexSftpPanel.serverKeyPinned')} </dt>
              <dd className="inline break-all">{status.hostKey?.fingerprint ?? '-'}</dd>
            </div>
            <div>
              <dt className="inline font-sans text-muted-foreground">{t('tdSynnexSftpPanel.serverKeyPresented')} </dt>
              <dd className="inline break-all">{status.hostKeyPresented.fingerprint}</dd>
            </div>
          </dl>
          <p className="text-xs">{t('tdSynnexSftpPanel.serverKeyAcceptOnlyIfConfirmed')}</p>
          <button
            type="button"
            onClick={() => void acceptHostKey(status.hostKeyPresented!.fingerprint)}
            disabled={acceptingHostKey}
            className="rounded-md border border-red-500/60 px-3 py-1.5 text-sm font-medium disabled:opacity-50"
            data-testid="td-synnex-sftp-host-key-accept"
          >
            {acceptingHostKey ? t('tdSynnexSftpPanel.serverKeyAccepting') : t('tdSynnexSftpPanel.serverKeyAccept')}
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={config.enabled}
            onChange={(e) => setConfig((f) => ({ ...f, enabled: e.target.checked }))}
            data-testid="td-synnex-sftp-enabled"
          />
          {t('tdSynnexSftpPanel.enabled')}
        </label>
        <button
          type="button"
          onClick={() => void saveConfig()}
          disabled={saving}
          className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
          data-testid="td-synnex-sftp-save"
        >
          {saving ? t('tdSynnexSftpPanel.saving') : t('tdSynnexSftpPanel.saveSettings')}
        </button>
        <button
          type="button"
          onClick={() => void testConnection()}
          disabled={testing || !status?.configured}
          className="rounded-md border px-3 py-1.5 text-sm font-medium disabled:opacity-50"
          data-testid="td-synnex-sftp-test"
        >
          {testing ? t('tdSynnexSftpPanel.testing') : t('tdSynnexSftpPanel.testConnection')}
        </button>
        <button
          type="button"
          onClick={() => void syncNow()}
          disabled={syncing || !status?.configured || !status?.enabled}
          className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm font-medium disabled:opacity-50"
          data-testid="td-synnex-sftp-sync"
        >
          <RefreshCw className={`h-4 w-4 ${syncing ? 'animate-spin' : ''}`} aria-hidden="true" />
          {syncing ? t('tdSynnexSftpPanel.queueing') : t('tdSynnexSftpPanel.syncNow')}
        </button>
      </div>
      </PermissionFieldset>

      {status?.lastTestStatus === 'error' && status.lastTestError && (
        <p className="text-sm text-red-600" data-testid="td-synnex-sftp-test-error">{status.lastTestError}</p>
      )}

      {/* Authenticated, but TD SYNNEX has not generated the file yet — an
          informational state, NOT a failure. */}
      {testResult?.success && !testResult.fileFound && (
        <p
          className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-400"
          data-testid="td-synnex-sftp-file-pending"
        >
          <Clock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          {t('tdSynnexSftpPanel.theConnectionWorksButTheFileIsNotAvailableYet')}
        </p>
      )}

      {/* Sync status */}
      <div className="space-y-2 border-t pt-4" data-testid="td-synnex-sftp-sync-status">
        <h3 className="text-sm font-semibold">{t('tdSynnexSftpPanel.lastSync')}</h3>
        <dl className="grid gap-3 text-sm sm:grid-cols-4">
          <div>
            <dt className="text-xs text-muted-foreground">{t('tdSynnexSftpPanel.status')}</dt>
            <dd data-testid="td-synnex-sftp-sync-state">
              {status?.lastSyncStatus ?? t('tdSynnexSftpPanel.never')}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">{t('tdSynnexSftpPanel.when')}</dt>
            <dd data-testid="td-synnex-sftp-sync-at">
              {status?.lastSyncAt ? formatDateTime(status.lastSyncAt) : '-'}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">{t('tdSynnexSftpPanel.file')}</dt>
            <dd data-testid="td-synnex-sftp-last-file">{status?.lastFileName ?? '-'}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">{t('tdSynnexSftpPanel.rows')}</dt>
            <dd data-testid="td-synnex-sftp-last-row-count">
              {typeof status?.lastRowCount === 'number' ? formatNumber(status.lastRowCount) : '-'}
            </dd>
          </div>
        </dl>
        {status?.lastSyncError && (
          <p className="flex items-start gap-2 text-sm text-red-600" data-testid="td-synnex-sftp-sync-error">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            {status.lastSyncError}
          </p>
        )}
      </div>

      {/* Ingested price & availability rows */}
      <div className="space-y-3 border-t pt-4">
        <div className="flex flex-col gap-2 sm:flex-row">
          {/* Typing sends nothing; Enter and the button do. */}
          <div
            className="flex min-h-10 min-w-0 flex-1 items-center rounded-md border bg-background px-3 focus-within:ring-2 focus-within:ring-ring [&>div]:w-full [&>div]:max-w-none sm:min-h-9"
            onKeyDown={(e) => {
              if (e.key === 'Enter') void loadProducts(query);
            }}
          >
            <SearchBox value={query} onChange={setQuery} scope={t('tdSynnexSftpPanel.searchBySKUMfgPartOrName')} wait={false} testId="td-synnex-sftp-search" />
          </div>
          <button
            type="button"
            onClick={() => void loadProducts(query)}
            disabled={searching}
            className="rounded-md border px-3 py-1.5 text-sm font-medium disabled:opacity-50"
            data-testid="td-synnex-sftp-search-button"
          >
            {searching ? t('tdSynnexSftpPanel.searching') : t('tdSynnexSftpPanel.search')}
          </button>
        </div>

        {products.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y text-sm" data-testid="td-synnex-sftp-products">
              <thead>
                <tr className="text-left text-xs text-muted-foreground">
                  <th className="px-2 py-1 font-medium">{t('tdSynnexSftpPanel.sYNNEXSKU')}</th>
                  <th className="px-2 py-1 font-medium">{t('tdSynnexSftpPanel.mfgPartNo')}</th>
                  <th className="px-2 py-1 font-medium">{t('tdSynnexSftpPanel.name')}</th>
                  <th className="px-2 py-1 font-medium">{t('tdSynnexSftpPanel.cost')}</th>
                  <th className="px-2 py-1 font-medium">{t('tdSynnexSftpPanel.qty')}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {products.map((product) => {
                  const cost = toNumber(product.cost);
                  return (
                    <tr key={product.synnexSku} data-testid={`td-synnex-sftp-product-${product.synnexSku}`}>
                      <td className="px-2 py-1">{product.synnexSku}</td>
                      <td className="px-2 py-1">{product.mfgPartNo ?? '-'}</td>
                      <td className="px-2 py-1">{product.name ?? '-'}</td>
                      <td className="px-2 py-1">
                        {cost !== null
                          ? `${product.currency ?? t('tdSynnexSftpPanel.uSD')} ${formatNumber(cost, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                          : '-'}
                      </td>
                      <td className="px-2 py-1">{product.totalQty ?? '-'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {hasMore && (
              <p className="px-2 py-2 text-xs text-muted-foreground" data-testid="td-synnex-sftp-products-more">
                {t('tdSynnexSftpPanel.onlyFirstMatchesShown', { limit: SHOWN_PRODUCTS })}
              </p>
            )}
          </div>
        ) : (
          searchedTerm !== null && !searching && (
            <p className="break-words text-sm text-muted-foreground" data-testid="td-synnex-sftp-products-empty">
              {searchedTerm === ''
                ? t('tdSynnexSftpPanel.typeToSearchThePriceFile')
                : (status?.lastRowCount ?? 0) > 0
                  ? t('tdSynnexSftpPanel.noProductMatches', { term: searchedTerm })
                  : t('tdSynnexSftpPanel.noPriceRowsYetRunASyncOnceTDSYNNEXHasGeneratedTheFile')}
            </p>
          )
        )}
      </div>
    </section>
    </StateRegion>
  );
}

export default TdSynnexSftpPanel;
