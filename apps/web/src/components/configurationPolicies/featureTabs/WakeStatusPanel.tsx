import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Info } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '@/lib/i18n/format';
import { fetchWithAuth } from '@/stores/auth';
import { ActionError, runAction } from '@/lib/runAction';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { DeviceMenuOnDemand } from '../../devices/DeviceMenu';
import { EntityLink } from '../../shared/EntityLink';
import { showToast } from '../../shared/Toast';
import ReadFailed from '../../shared/ReadFailed';
import { PAGER_BUTTON_OFF, pagerButton } from '../../shared/pagerButton';
import { LoadErrorState, LoadingState, StateRegion, loadErrorFromThrown, readBody, type LoadError } from '../../shared/states';
import { useFeatureReadOnly } from './featureEditing';

// Per-policy Wake-on-LAN status (#10838 W02). Reads GET
// /configuration-policies/:id/wake-status. "Send test wake" deliberately reuses
// the device command route so there is one authorization path; "Allow wake
// again" clears the repeated-timeout block for a device this policy governs.

const PAGE_SIZE = 25;
const BLOCK_THRESHOLD = 3; // mirrors WAKE_BLOCK_THRESHOLD on the API
const PREFIX = 'configurationPolicies.featureTabs.wakeOnLanTab.panel';

interface WakeRow {
  deviceId: string;
  hostname: string;
  osType: string;
  status: string;
  state: string;
  reasonCodes: string[];
  vendor: string | null;
  model: string | null;
  lastAttempt: { outcome: string; refusalCode: string | null; at: string } | null;
  consecutiveTimeouts: number;
  testWakeAllowed: boolean;
  show: boolean;
  mode: 'none' | 'verified' | 'always' | 'unknown';
  /** Vendor firmware observation summary (observe-first amendment); absent from older APIs. */
  observation?: { vendor: string; interface: string; errorCode: string | null } | null;
}

/** Brand names for the observed vendor lanes; brands are not translated. */
const OBSERVE_VENDOR_NAMES: Record<string, string> = { hp: 'HP', lenovo: 'Lenovo', microsoft: 'Surface' };

interface WakePage {
  data: WakeRow[];
  counts: Record<string, number>;
  total: number;
  page: number;
  limit: number;
  scanned: number;
  capped: boolean;
}

export default function WakeStatusPanel({ policyId }: { policyId: string }) {
  const { t } = useTranslation('policies');
  const readOnly = useFeatureReadOnly();
  const [state, setState] = useState<string>('');
  const [page, setPage] = useState(1);
  // What was asked for: rows of another policy, state or page are no answer to it.
  const question = `${policyId}|${state}|${page}`;
  const [answer, setAnswer] = useState<{ question: string; policyId: string; state: string; page: WakePage } | null>(null);
  const [failure, setFailure] = useState<{ question: string; error: LoadError } | null>(null);
  const seq = useRef(0);
  const [busy, setBusy] = useState<string | null>(null);

  // A failure stays until the next answer, so that its Retry keeps its place.
  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const qs = new URLSearchParams({ page: String(page), limit: String(PAGE_SIZE) });
      if (state) qs.set('state', state);
      const read = await readBody<WakePage | null>(await fetchWithAuth(`/configuration-policies/${policyId}/wake-status?${qs.toString()}`));
      if (!Array.isArray(read?.data)) throw new Error('wake status: malformed response');
      if (mine !== seq.current) return;
      setAnswer({ question, policyId, state, page: read });
      setFailure(null);
    } catch (err) {
      if (mine !== seq.current) return;
      const error = loadErrorFromThrown(err);
      if (error?.kind === 'forbidden') setAnswer(null);
      setFailure(error && { question, error });
    }
  }, [policyId, page, state, question]);

  useEffect(() => {
    void load();
    return () => { seq.current += 1; };
  }, [load]);

  // The person can be on another page or state by the time an action ends: read what is on screen then.
  const loadRef = useRef(load);
  loadRef.current = load;

  const mutate = async (key: string, request: () => Promise<Response>, successMessage: string) => {
    setBusy(key);
    try {
      await runAction({ request, errorFallback: t('configurationPolicies.featureTabs.wakeOnLanTab.panel.actionFailed'), successMessage });
      await loadRef.current();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) showToast({ message: t('configurationPolicies.featureTabs.wakeOnLanTab.panel.actionFailed'), type: 'error' });
    } finally {
      setBusy(null);
    }
  };

  const allowAgain = (row: WakeRow) =>
    mutate(
      `allow-${row.deviceId}`,
      () => fetchWithAuth(`/configuration-policies/${policyId}/wake-status/${row.deviceId}/allow`, { method: 'POST' }),
      t('configurationPolicies.featureTabs.wakeOnLanTab.panel.allowedAgain', { host: row.hostname }),
    );

  const testWake = (row: WakeRow) =>
    mutate(
      `test-${row.deviceId}`,
      () =>
        fetchWithAuth(`/devices/${row.deviceId}/commands`, {
          method: 'POST',
          body: JSON.stringify({ type: 'wake', payload: { testWake: true } }),
        }),
      t('configurationPolicies.featureTabs.wakeOnLanTab.panel.testWakeSent', { host: row.hostname }),
    );

  const result = answer?.question === question ? answer.page : null;
  const error = failure?.question === question ? failure.error : null;
  // The counts are of the whole policy and the number of pages of the state:
  // they stay while another page is read, or cannot be.
  const counts = answer?.policyId === policyId ? answer.page.counts ?? {} : null;
  const totalCount = Object.values(counts ?? {}).reduce((sum, n) => sum + n, 0);
  const known = answer?.policyId === policyId && answer.state === state ? answer.page : null;
  const pages = known ? Math.max(1, Math.ceil(known.total / known.limit)) : 1;

  const stateLabel = (s: string) => t(/* i18n-dynamic */ `${PREFIX}.states.${s}`, { defaultValue: s });
  const reasonLabel = (code: string) => t(/* i18n-dynamic */ `${PREFIX}.reasons.${code}`, { defaultValue: code });
  const observingLabel = (o: NonNullable<WakeRow['observation']>) => {
    const vendor = OBSERVE_VENDOR_NAMES[o.vendor] ?? o.vendor;
    const iface = t(/* i18n-dynamic */ `${PREFIX}.observeInterfaces.${o.interface}`, { defaultValue: o.interface });
    if (o.errorCode) {
      return t('configurationPolicies.featureTabs.wakeOnLanTab.panel.observingWithCode', { vendor, interface: iface, code: o.errorCode });
    }
    return t('configurationPolicies.featureTabs.wakeOnLanTab.panel.observing', { vendor, interface: iface });
  };
  const attemptLabel = (a: NonNullable<WakeRow['lastAttempt']>) => {
    const base = t(/* i18n-dynamic */ `${PREFIX}.attempts.${a.outcome}`, { defaultValue: a.outcome });
    const withCode = a.refusalCode ? `${base} (${a.refusalCode})` : base;
    return `${withCode} · ${formatDateTime(a.at)}`;
  };

  return (
    <section data-testid="wake-status-panel" className="space-y-4 rounded-md border bg-background p-4">
      <div>
        <h3 className="text-sm font-semibold">{t('configurationPolicies.featureTabs.wakeOnLanTab.panel.title')}</h3>
        <p className="text-xs text-muted-foreground">{t('configurationPolicies.featureTabs.wakeOnLanTab.panel.description')}</p>
      </div>

      <div
        data-testid="wake-advisory"
        className="flex items-start gap-2 rounded-md border bg-muted/40 px-3 py-2 text-xs"
      >
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        <p>{t('configurationPolicies.featureTabs.wakeOnLanTab.panel.advisory')}</p>
      </div>

      {result?.capped && (
        <p data-testid="wake-capped-note" className="text-xs text-warning-ink">
          {t('configurationPolicies.featureTabs.wakeOnLanTab.panel.cappedNote', { scanned: result.scanned })}
        </p>
      )}

      {counts && (
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          data-testid="wake-chip-all"
          data-print="keep"
          onClick={() => { setState(''); setPage(1); }}
          className={`rounded-full border px-3 py-1 text-xs ${state === '' ? 'bg-primary text-primary-foreground' : 'bg-background'}`}
        >
          {t('configurationPolicies.featureTabs.wakeOnLanTab.panel.chipAll', { formatted: formatNumber(totalCount) })}
        </button>
        {Object.entries(counts).map(([key, n]) => (
          <button
            key={key}
            type="button"
            data-testid={`wake-chip-${key}`}
            data-print="keep"
            onClick={() => { setState(key); setPage(1); }}
            className={`rounded-full border px-3 py-1 text-xs ${state === key ? 'bg-primary text-primary-foreground' : 'bg-background'}`}
          >
            {stateLabel(key)} ({formatNumber(n)})
          </button>
        ))}
      </div>
      )}

      <StateRegion label={t('configurationPolicies.featureTabs.wakeOnLanTab.panel.title')} className="space-y-3">
      {error && result ? (
        <ReadFailed
          variant="warning"
          message={t('configurationPolicies.featureTabs.wakeOnLanTab.panel.loadStale')}
          onRetry={load}
          testId="wake-status-stale"
        />
      ) : error ? (
        <LoadErrorState
          error={error}
          onRetry={() => { setFailure(null); void load(); }}
          title={t('configurationPolicies.featureTabs.wakeOnLanTab.panel.loadFailed')}
          size="sm"
          testId="wake-status-failed"
        />
      ) : !result ? (
        <LoadingState layout="rows" label={t('configurationPolicies.featureTabs.wakeOnLanTab.panel.loading')} testId="wake-status-loading" />
      ) : result.data.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('configurationPolicies.featureTabs.wakeOnLanTab.panel.empty')}</p>
      ) : null}

      {result && result.data.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-muted-foreground">
              <tr>
                <th className="py-2 pr-3">{t('configurationPolicies.featureTabs.wakeOnLanTab.panel.columns.device')}</th>
                <th className="py-2 pr-3">{t('configurationPolicies.featureTabs.wakeOnLanTab.panel.columns.state')}</th>
                <th className="py-2 pr-3">{t('configurationPolicies.featureTabs.wakeOnLanTab.panel.columns.reasons')}</th>
                <th className="py-2 pr-3">{t('configurationPolicies.featureTabs.wakeOnLanTab.panel.columns.hardware')}</th>
                <th className="py-2 pr-3">{t('configurationPolicies.featureTabs.wakeOnLanTab.panel.columns.lastAttempt')}</th>
                <th className="sticky right-0 bg-background py-2 pl-3">{t('configurationPolicies.featureTabs.wakeOnLanTab.panel.columns.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {result.data.map((row) => {
                const flagged = row.consecutiveTimeouts >= BLOCK_THRESHOLD;
                return (
                  <tr key={row.deviceId} className="border-t align-top">
                    <td className="py-2 pr-3 font-medium">
                      <EntityLink kind="device" id={row.deviceId} name={row.hostname} />
                    </td>
                    <td className="py-2 pr-3">{stateLabel(row.state)}</td>
                    <td className="py-2 pr-3 text-xs">
                      {row.reasonCodes.length === 0 ? '-' : row.reasonCodes.map(reasonLabel).join('; ')}
                    </td>
                    <td className="py-2 pr-3 text-xs">
                      {[row.vendor, row.model].filter(Boolean).join(' ') || '-'}
                      {row.observation && (
                        <span data-testid={`wake-observing-${row.deviceId}`} className="mt-1 block text-muted-foreground">
                          {observingLabel(row.observation)}
                        </span>
                      )}
                    </td>
                    <td className="py-2 pr-3 text-xs">
                      {row.lastAttempt ? attemptLabel(row.lastAttempt) : t('configurationPolicies.featureTabs.wakeOnLanTab.panel.noAttempts')}
                      {flagged && (
                        <span
                          data-testid={`wake-flagged-${row.deviceId}`}
                          className="mt-1 flex items-center gap-1 text-warning-ink"
                        >
                          <AlertTriangle className="h-3 w-3" />
                          {t('configurationPolicies.featureTabs.wakeOnLanTab.panel.flagged', { count: row.consecutiveTimeouts })}
                        </span>
                      )}
                    </td>
                    <td className="sticky right-0 bg-background py-2 pl-3">
                      <div className="flex flex-wrap items-center justify-end gap-2">
                      {!readOnly && row.testWakeAllowed && (
                        <button
                          type="button"
                          data-testid={`wake-test-${row.deviceId}`}
                          disabled={busy !== null}
                          onClick={() => void testWake(row)}
                          className="rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
                        >
                          {t('configurationPolicies.featureTabs.wakeOnLanTab.panel.testWake')}
                        </button>
                      )}
                      {!readOnly && flagged && (
                        <button
                          type="button"
                          data-testid={`wake-allow-${row.deviceId}`}
                          disabled={busy !== null}
                          onClick={() => void allowAgain(row)}
                          className="rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
                        >
                          {t('configurationPolicies.featureTabs.wakeOnLanTab.panel.allowAgain')}
                        </button>
                      )}
                      <DeviceMenuOnDemand
                        deviceId={row.deviceId}
                        name={row.hostname}
                        testId={`wake-device-menu-${row.deviceId}`}
                        nameOrganization
                        // An action such as Wake changes what this row says; a device that is gone leaves the list.
                        onRead={(device, _asked, _before, acted) => { if (!device || acted) void loadRef.current(); }}
                      />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      </StateRegion>

      {pages > 1 && (
        <div className="flex items-center justify-between text-xs">
          <button
            type="button"
            data-testid="wake-page-prev"
            {...pagerButton(page <= 1, () => setPage((p) => Math.max(1, p - 1)))}
            className={`rounded-md border px-2 py-1 ${PAGER_BUTTON_OFF}`}
          >
            {t('configurationPolicies.featureTabs.wakeOnLanTab.panel.previous')}
          </button>
          <span>{t('configurationPolicies.featureTabs.wakeOnLanTab.panel.pageOf', { page, pages })}</span>
          <button
            type="button"
            data-testid="wake-page-next"
            {...pagerButton(page >= pages, () => setPage((p) => p + 1))}
            className={`rounded-md border px-2 py-1 ${PAGER_BUTTON_OFF}`}
          >
            {t('configurationPolicies.featureTabs.wakeOnLanTab.panel.next')}
          </button>
        </div>
      )}
    </section>
  );
}
