import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, ExternalLink, Lock, RefreshCw } from 'lucide-react';
import { fetchWithAuth } from '@/stores/auth';
import { ActionError, runAction } from '@/lib/runAction';
import { showToast } from '../../shared/Toast';
// Initializes the shared i18next singleton before any island renders translated text.
import '../../../lib/i18n';
import {
  CONNECTION_STATUSES,
  PROBEABLE_ENTRY_IDS,
  displayableValue,
  filterGroups,
  isConnectionsReport,
  parseProbeReport,
  safeDocsUrl,
  type ExecutorProbeView,
  type ConnectionEntryView,
  type ConnectionStatus,
  type ConnectionsReport,
} from './connectionsTypes';
import { useStableT } from '@/lib/i18n/useStableT';
import ConnectionHealthJobsCard from './ConnectionHealthJobsCard';

/**
 * System → Connections (spec 2026-09-23-system-connections-page-design.md §4).
 *
 * Read-only (D1) view of which integrations the API container is configured
 * for. "Enabled" means configured, not reachable (D4). Secret vars render
 * only as a set / not set pill, never a value (D2/D8) — enforced here by
 * `displayableValue`, independent of what the API sends. Platform admins
 * only: the route sits behind platformAdminMiddleware (D6); a 403 renders
 * the platform-admin panel.
 */

const STATUS_CLASSES: Record<ConnectionStatus, string> = {
  enabled: 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200',
  disabled: 'bg-muted text-muted-foreground',
  misconfigured: 'bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200',
  required_missing: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200',
};

function ProbeResult({ probe }: { probe: ExecutorProbeView }) {
  const { t } = useTranslation('admin');
  const rowClass = 'px-3 py-1.5';
  return (
    <ul data-testid={`connection-probe-result-${probe.id}`} className="text-sm border rounded divide-y">
      {!probe.configured ? (
        <li data-testid="probe-row-reachable" className={rowClass}>{t('admin.systemPage.connections.probe.notConfigured')}</li>
      ) : (
        <>
          <li data-testid="probe-row-reachable" className={rowClass}>
            {probe.reachable ? t('admin.systemPage.connections.probe.reachable', { ms: probe.latencyMs ?? 0 }) : t('admin.systemPage.connections.probe.unreachable')}
          </li>
          {probe.reachable &&
            Object.entries(probe.routes).map(([route, state]) => (
              <li key={route} data-testid={`probe-row-route-${route}`} className={rowClass}>
                {t('admin.systemPage.connections.probe.route', {
                  route,
                  state: t(/* i18n-dynamic */ `admin.systemPage.connections.probe.state.${state}`, { defaultValue: state }),
                })}
              </li>
            ))}
          {probe.reachable && (
            <li data-testid="probe-row-version" className={rowClass}>
              {probe.version === null
                ? t('admin.systemPage.connections.probe.versionUnavailable')
                : probe.versionMatchesApi === false
                  ? t('admin.systemPage.connections.probe.versionMismatch', { version: probe.version.version, sha: probe.version.gitSha })
                  : t('admin.systemPage.connections.probe.version', { version: probe.version.version, sha: probe.version.gitSha })}
            </li>
          )}
        </>
      )}
    </ul>
  );
}

/** Long enough that a screen reader knows the region before the words come into it. */
const REGION_KNOWN_MS = 100;
/** Results that were put into a region which was there: drawn again, they are no news. */
const said = new WeakSet<ExecutorProbeView>();

/**
 * Reads a result out when it comes. The region is always mounted; a card that is
 * drawn with a result which nobody heard yet (the filter hid it meanwhile) shows
 * the region first and the result in it a moment later.
 */
function ProbeRegion({ label, probe }: { label: string; probe?: ExecutorProbeView }) {
  const [known, setKnown] = useState(!probe || said.has(probe));
  useEffect(() => {
    if (known) {
      if (probe) said.add(probe);
      return;
    }
    const timer = setTimeout(() => setKnown(true), REGION_KNOWN_MS);
    return () => clearTimeout(timer);
  }, [known, probe]);
  return (
    <div role="status">
      {probe && known && (
        <>
          {/* One check fills the region of two cards: each says whose it is. */}
          <span className="sr-only">{label}: </span>
          <ProbeResult probe={probe} />
        </>
      )}
    </div>
  );
}

function ConnectionCard({
  entry,
  probe,
  probing,
  onProbe,
}: {
  entry: ConnectionEntryView;
  probe?: ExecutorProbeView;
  probing: boolean;
  onProbe: () => void;
}) {
  const { t } = useTranslation('admin');
  const docsUrl = safeDocsUrl(entry.docsUrl);
  return (
    <article data-testid={`connection-card-${entry.id}`} className="border rounded-md p-4 space-y-3">
      <header className="flex items-start justify-between gap-3">
        <h3 className="font-medium">{entry.label}</h3>
        <span
          data-testid="connection-status"
          className={`inline-block px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap ${STATUS_CLASSES[entry.status]}`}
        >
          {t(/* i18n-dynamic */ `admin.systemPage.connections.status.${entry.status}`)}
        </span>
      </header>
      {entry.reason && (
        <p data-testid="connection-reason" className="text-sm text-amber-900 dark:text-amber-200">
          {entry.reason}
        </p>
      )}
      {entry.vars.length > 0 && (
        <dl className="text-sm border rounded divide-y">
          {entry.vars.map((v) => {
            const value = displayableValue(v);
            return (
              <div
                key={v.name}
                data-testid={`connection-var-${v.name}`}
                className="flex items-center justify-between gap-3 px-3 py-1.5"
              >
                <dt className="font-mono text-xs break-all">{v.name}</dt>
                <dd className="text-right">
                  {value !== null ? (
                    <code data-testid="connection-var-value" className="text-xs break-all">
                      {value}
                    </code>
                  ) : (
                    <span
                      data-testid="connection-var-pill"
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs ${
                        v.set
                          ? 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200'
                          : 'bg-muted text-muted-foreground'
                      }`}
                    >
                      {v.secret !== false && (
                        <>
                          <Lock className="w-3 h-3" aria-hidden="true" />
                          <span className="sr-only">{t('admin.systemPage.connections.var.secret')}</span>
                        </>
                      )}
                      {v.set === true
                        ? t('admin.systemPage.connections.var.set')
                        : t('admin.systemPage.connections.var.notSet')}
                    </span>
                  )}
                </dd>
              </div>
            );
          })}
        </dl>
      )}
      {PROBEABLE_ENTRY_IDS.includes(entry.id) && (
        <div className="space-y-2">
          <button
            type="button"
            data-testid={`connection-probe-${entry.id}`}
            // Not `disabled`: the focus stays here while the check runs.
            aria-disabled={probing}
            aria-busy={probing}
            aria-label={t('settings:orgRecordControls.named', {
              action: probing ? t('admin.systemPage.connections.probe.checking') : t('admin.systemPage.connections.probe.checkNow'),
              name: entry.label,
            })}
            onClick={probing ? undefined : onProbe}
            className="px-3 py-1.5 text-sm border rounded-md hover:bg-muted aria-disabled:opacity-60 aria-disabled:cursor-not-allowed"
          >
            {probing ? t('admin.systemPage.connections.probe.checking') : t('admin.systemPage.connections.probe.checkNow')}
          </button>
          <ProbeRegion label={entry.label} probe={probe} />
        </div>
      )}
      {docsUrl && (
        <a
          href={docsUrl}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="connection-docs"
          className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
        >
          {t('admin.systemPage.connections.docs')}
          <ExternalLink className="w-3 h-3" aria-hidden="true" />
        </a>
      )}
    </article>
  );
}

export default function ConnectionsTab() {
  const { t } = useTranslation('admin');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [report, setReport] = useState<ConnectionsReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [error, setError] = useState<string>();
  const [problemsOnly, setProblemsOnly] = useState(false);
  const [probes, setProbes] = useState<Record<string, ExecutorProbeView>>({});
  const [probing, setProbing] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const response = await fetchWithAuth('/admin/system/connections');
      if (response.status === 403) {
        setForbidden(true);
        setReport(null);
        return;
      }
      if (!response.ok) throw new Error(`GET /admin/system/connections returned ${response.status}`);
      const body = (await response.json()) as { data?: unknown } | null;
      // A 200 with a missing or malformed report must take the error path,
      // not render a blank tab that reads as "nothing to show".
      if (!isConnectionsReport(body?.data)) {
        throw new Error('GET /admin/system/connections returned a malformed report');
      }
      setForbidden(false);
      setReport(body.data);
    } catch (err) {
      // Always the localized message: a raw network/JSON error text is not
      // useful to an admin and should not leak implementation detail.
      console.error('[ConnectionsTab] failed to load connection status', err);
      // A report that was read before stays, with the error above it.
      setError(stableT('admin.systemPage.connections.errors.load'));
    } finally {
      setLoading(false);
    }
  }, [stableT]);

  useEffect(() => {
    void load();
  }, [load]);

  // #9324: one probe call covers both M365 executors; each card shows its own rows.
  const runProbe = useCallback(async () => {
    setProbing(true);
    // The same words again are read only when they were gone meanwhile.
    setProbes({});
    try {
      const result = await runAction<ExecutorProbeView[]>({
        request: () => fetchWithAuth('/admin/system/connections/m365-executors/probe', { method: 'POST' }),
        errorFallback: stableT('admin.systemPage.connections.probe.failed'),
        parseSuccess: (body) => {
          const parsed = parseProbeReport((body as { data?: unknown } | null)?.data);
          if (!parsed) throw new Error('malformed probe report');
          return parsed;
        },
      });
      setProbes(Object.fromEntries(result.map((p) => [p.id, p])));
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: stableT('admin.systemPage.connections.probe.failed') });
      }
    } finally {
      setProbing(false);
    }
  }, [stableT]);

  const groups = useMemo(() => (report ? filterGroups(report.groups, problemsOnly) : []), [report, problemsOnly]);

  const statusLabel = (status: ConnectionStatus) =>
    t(/* i18n-dynamic */ `admin.systemPage.connections.status.${status}`);

  if (forbidden) {
    return (
      <div
        data-testid="connections-requires-platform-admin"
        className="border rounded-md px-6 py-8 flex items-start gap-4 bg-muted/40"
      >
        <Lock className="w-6 h-6 shrink-0 mt-0.5" aria-hidden="true" />
        <div>
          <div className="font-semibold mb-1">{t('admin.systemPage.connections.platformAdmin.title')}</div>
          <div className="text-sm text-muted-foreground">{t('admin.systemPage.connections.platformAdmin.description')}</div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1 text-sm text-muted-foreground max-w-3xl">
          {report && (
            <p data-testid="connections-meta" className="font-mono text-foreground">
              {t('admin.systemPage.connections.meta', {
                version: report.version,
                mode: t(/* i18n-dynamic */ `admin.systemPage.connections.deployMode.${report.deployMode}`),
              })}
            </p>
          )}
          <p data-testid="connections-enabled-meaning">{t('admin.systemPage.connections.enabledMeaning')}</p>
        </div>
        <button
          type="button"
          data-testid="connections-refresh"
          aria-disabled={loading || undefined}
          aria-busy={loading}
          onClick={loading ? undefined : () => void load()}
          className="px-3 py-2 text-sm border rounded-md hover:bg-muted flex items-center gap-1 shrink-0 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" /> {t('admin.systemPage.connections.refresh')}
        </button>
      </div>

      {report?.versionMismatch && (
        <div
          data-testid="connections-version-mismatch"
          role="alert"
          className="bg-amber-50 text-amber-900 dark:bg-amber-900/30 dark:text-amber-100 px-4 py-3 rounded-md text-sm flex items-start gap-2"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>
            {t('admin.systemPage.connections.versionMismatch', {
              running: report.versionMismatch.running,
              configured: report.versionMismatch.configured,
            })}
          </span>
        </div>
      )}

      {/* Only the first read has nothing to show: a later one keeps the cards, and a result that comes into them is read out. */}
      {loading && !report && (
        <div className="text-center py-12 text-muted-foreground">{t('admin.systemPage.connections.loading')}</div>
      )}
      {error && (
        <div
          data-testid="connections-error"
          role="alert"
          className="bg-red-50 text-red-800 dark:bg-red-900/30 dark:text-red-200 px-4 py-3 rounded-md"
        >
          {error}
        </div>
      )}
      {report && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <ul
              data-testid="connections-summary"
              aria-label={t('admin.systemPage.connections.summaryLabel')}
              className="flex flex-wrap gap-2 text-sm"
            >
              {CONNECTION_STATUSES.filter(
                (s) => s === 'enabled' || s === 'disabled' || (report.summary[s] ?? 0) > 0,
              ).map((s) => (
                <li
                  key={s}
                  data-testid={`connections-summary-${s}`}
                  className={`px-3 py-1 rounded-full ${STATUS_CLASSES[s]}`}
                >
                  <span className="font-semibold">{report.summary[s] ?? 0}</span> {statusLabel(s)}
                </li>
              ))}
            </ul>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                data-testid="connections-problems-only"
                checked={problemsOnly}
                onChange={(e) => setProblemsOnly(e.target.checked)}
              />
              {t('admin.systemPage.connections.problemsOnly')}
            </label>
          </div>

          {groups.length === 0 ? (
            problemsOnly ? (
              <p data-testid="connections-no-problems" className="text-sm text-muted-foreground">
                {t('admin.systemPage.connections.noProblems')}
              </p>
            ) : (
              <p data-testid="connections-empty" className="text-sm text-muted-foreground">
                {t('admin.systemPage.connections.empty')}
              </p>
            )
          ) : (
            groups.map((g) => (
              <section key={g.group} data-testid={`connections-group-${g.group}`} className="space-y-3">
                <h2 className="text-lg font-semibold">
                  {t(/* i18n-dynamic */ `admin.systemPage.connections.groups.${g.group}`, { defaultValue: g.group })}
                </h2>
                <div className="grid gap-3 md:grid-cols-2">
                  {g.entries.map((entry) => (
                    <ConnectionCard
                      key={entry.id}
                      entry={entry}
                      probe={probes[entry.id === 'm365-graph-read' || entry.id === 'm365-graph-actions' ? entry.id : '']}
                      probing={probing}
                      onProbe={() => void runProbe()}
                    />
                  ))}
                </div>
              </section>
            ))
          )}
        </>
      )}

      <ConnectionHealthJobsCard />

      <p data-testid="connections-footnote" className="text-xs text-muted-foreground">
        {t('admin.systemPage.connections.footnote')}
      </p>
    </div>
  );
}
