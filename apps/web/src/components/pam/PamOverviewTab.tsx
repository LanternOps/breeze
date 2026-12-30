import '@/lib/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { History, ShieldCheck, Timer, Inbox } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import PamRevokeModal, { type RevokeAnswer } from './PamRevokeModal';
import { openCleanupLabel } from './openCleanupLabel';
import type { OnRead } from './useLiveRead';
import {
  ACTIVE_STATUSES,
  type ElevationRequest,
  type ElevationStatus,
  FLOW_LABELS,
  decisionAttribution,
  requestTarget,
} from './types';
import {
  EmptyState,
  ErrorAlert,
  StatusBadge,
  TableSkeleton,
  actionsClass,
  btnOutlineDestructiveClass,
  tableClass,
  tableWrapClass,
  tbodyClass,
  tdClass,
  tdActionsClass,
  thClass,
  thActionsClass,
  theadClass,
  theadRowClass,
  rowClass,
} from './ui';
import { useStableT } from '@/lib/i18n/useStableT';
import { usePermissions } from '../../lib/permissions';
import { EntityLink } from '../shared/EntityLink';
import { DeviceCell } from '../shared/list';
import { ErrorState } from '../shared/states';
import { MissingValue } from '../shared/states/MissingValue';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';

interface OverviewData {
  active: ElevationRequest[];
  pendingTotal: number;
  decided: DecidedRows;
  /** At least one decided status could not be read. */
  decidedFailed: boolean;
}

/** Every status but `pending`. The list route takes one status at a time. */
const DECIDED_STATUSES = [
  'approved', 'auto_approved', 'actuating', 'denied', 'expired', 'revoked', 'withdrawn',
] as const satisfies readonly ElevationStatus[];
type DecidedRows = Partial<Record<(typeof DECIDED_STATUSES)[number], ElevationRequest[]>>;
const RECENT_MAX = 10;

/** When the status that a decided request shows was decided. A denial has no time of its own: it is the last change. */
function decidedAt(r: ElevationRequest): number {
  const time = r.status === 'revoked' ? r.revokedAt
    : r.status === 'withdrawn' ? r.withdrawnAt
      : r.status === 'denied' ? r.updatedAt
        : r.approvedAt ?? r.expiredAt; // an approval that ran out was decided when it was approved
  return new Date(time ?? r.updatedAt ?? r.requestedAt).getTime();
}

/** The newest requests of one status. `failed` never hides the other statuses; it is said beside them. */
async function readDecided(status: ElevationStatus, signal?: AbortSignal): Promise<ElevationRequest[] | 'failed' | 'signed-out'> {
  try {
    const res = await fetchWithAuth(`/pam/elevation-requests?status=${status}&limit=${RECENT_MAX}`, { signal });
    if (res.status === 401) return 'signed-out';
    const requests: unknown = res.ok ? (await res.json()).requests : null;
    if (Array.isArray(requests)) return requests as ElevationRequest[];
    console.warn(`[PamOverviewTab] the ${status} requests answered ${res.status}`);
  } catch (err) {
    if (!signal?.aborted) console.warn(`[PamOverviewTab] could not read the ${status} requests`, err);
  }
  return 'failed';
}

function newestDecided(decided: DecidedRows): ElevationRequest[] {
  // A request whose status changes between two reads arrives twice: its latest state counts.
  const changed = (r: ElevationRequest) => new Date(r.updatedAt ?? r.requestedAt).getTime();
  const unique = new Map(
    Object.values(decided).flat().sort((a, b) => changed(a) - changed(b)).map((r) => [r.id, r]),
  );
  return [...unique.values()].sort((a, b) => decidedAt(b) - decidedAt(a)).slice(0, RECENT_MAX);
}

export default function PamOverviewTab({ liveTick, onRead }: { liveTick: number; onRead?: OnRead }) {
  const { t } = useTranslation('security');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [data, setData] = useState<OverviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const canRevoke = usePermissions().can('pam', 'approve');
  const [revoking, setRevoking] = useState<ElevationRequest | null>(null);
  const tell = useRef(onRead);
  tell.current = onRead;

  const readSeq = useRef(0);
  const fetchOverview = useCallback(async (signal?: AbortSignal) => {
    const mine = ++readSeq.current;
    setError(null);
    let refused = false;
    try {
      const [activeRes, pendingRes, ...decidedReads] = await Promise.all([
        fetchWithAuth('/pam/active', { signal }),
        fetchWithAuth('/pam/elevation-requests?status=pending&limit=1', { signal }),
        ...DECIDED_STATUSES.map((status) => readDecided(status, signal)),
      ]);
      if (mine !== readSeq.current) return;
      if (decidedReads.includes('signed-out')) {
        void navigateTo('/login', { replace: true });
        return;
      }
      for (const res of [activeRes, pendingRes]) {
        if (!res.ok) {
          if (res.status === 401) {
            void navigateTo('/login', { replace: true });
            return;
          }
          refused = res.status === 403;
          throw new Error(
            stableT('pamPamOverviewTab.errors.loadWithStatus', {
              defaultValue: 'Failed to load overview (HTTP {{status}})',
              status: res.status,
            }),
          );
        }
      }
      const activeBody = await activeRes.json();
      const pendingBody = await pendingRes.json();
      if (mine !== readSeq.current) return;
      setData((prev) => ({
        active: (activeBody.active ?? []) as ElevationRequest[],
        pendingTotal: Number(pendingBody.pagination?.total ?? 0),
        // What was read before stays for a status that could not be read again.
        decided: Object.fromEntries(
          DECIDED_STATUSES.map((status, i) => {
            const rows = decidedReads[i];
            return [status, Array.isArray(rows) ? rows : prev?.decided[status] ?? []];
          }),
        ),
        decidedFailed: decidedReads.includes('failed'),
      }));
      tell.current?.(new Date());
    } catch (err) {
      if (mine !== readSeq.current || (err instanceof Error && err.name === 'AbortError')) return;
      tell.current?.(refused ? 'refused' : 'failed');
      // After a refusal nothing that was read before may stay.
      if (refused) setData(null);
      setError(
        err instanceof Error
          ? err.message
          : stableT('pamPamOverviewTab.errors.load', { defaultValue: 'Failed to load overview' }),
      );
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [stableT]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchOverview(controller.signal);
    return () => controller.abort();
  }, [fetchOverview, liveTick]);

  /**
   * The row moves to the decisions with what the server answered, so that it is right also when
   * the page cannot be read again now. The new read also overtakes one that began before the answer.
   */
  const revoked = (request: ElevationRequest, answer?: RevokeAnswer) => {
    // The question can be left while it is sent; the next one stays.
    setRevoking((asked) => (asked?.id === request.id ? null : asked));
    if (answer) {
      const now = new Date().toISOString();
      const row: ElevationRequest = {
        ...request,
        status: 'revoked',
        revokedAt: now,
        updatedAt: now,
        cleanupState: answer.enforcementStatus === 'cleanup_pending' ? 'trying' : null,
      };
      setData((prev) => prev && {
        ...prev,
        active: prev.active.filter((r) => r.id !== request.id),
        // Its approval goes: which of two is newer would be told by two clocks.
        decided: {
          ...Object.fromEntries(Object.entries(prev.decided).map(([status, rows]) => [status, rows.filter((r) => r.id !== request.id)])),
          revoked: [row, ...(prev.decided.revoked ?? []).filter((r) => r.id !== request.id)],
        },
      });
    }
    void fetchOverview();
  };

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="grid gap-4 sm:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <div key={i} className="rounded-lg border bg-card p-4 shadow-xs">
              <div className="skeleton h-3 w-28" />
              <div className="skeleton mt-3 h-8 w-12" />
            </div>
          ))}
        </div>
        <TableSkeleton
          rows={4}
          label={t('pamPamOverviewTab.loading', { defaultValue: 'Loading overview…' })}
        />
      </div>
    );
  }

  const recent = data ? newestDecided(data.decided) : [];
  // With a failed read, "none" would only be known of the other statuses.
  const noneDecided = !!data && recent.length === 0 && !data.decidedFailed;
  const isFirstRun = noneDecided && data.active.length === 0 && data.pendingTotal === 0;

  return (
    <div className="space-y-6">
      {error && <ErrorAlert>{error}</ErrorAlert>}

      {isFirstRun && (
        <div className="rounded-lg border bg-card p-5 shadow-xs" data-testid="pam-setup-steps">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/10">
              <ShieldCheck className="h-4.5 w-4.5 text-primary" aria-hidden="true" />
            </div>
            <p className="text-sm font-semibold">
              {t('pamPamOverviewTab.setup.title', {
                defaultValue: 'Getting started with Privileged Access',
              })}
            </p>
          </div>
          <ol className="mt-3 list-decimal space-y-1.5 pl-10 text-sm text-muted-foreground marker:font-medium marker:text-foreground">
            <li>
              {t('pamPamOverviewTab.setup.step1BeforeLink', {
                defaultValue: 'UAC prompt capture is on by default. Scope it per device with a',
              })}{' '}
              <a
                href="/configuration-policies"
                className="font-medium text-foreground underline underline-offset-2 hover:text-primary"
              >
                {t('pamPamOverviewTab.setup.configurationPolicyLink', {
                  defaultValue: 'Configuration Policy → Privileged Access',
                })}
              </a>{' '}
              {t('pamPamOverviewTab.setup.step1AfterLink', { defaultValue: 'feature link.' })}
            </li>
            <li>
              {t('pamPamOverviewTab.setup.step2', {
                defaultValue:
                  'Elevation prompts, JIT admin requests, and AI tool actions queue in the Requests tab.',
              })}
            </li>
            <li>
              {t('pamPamOverviewTab.setup.step3', {
                defaultValue:
                  'Approve or deny each request — or create a rule from it so the decision is automatic next time.',
              })}
            </li>
          </ol>
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-3">
        <StatCard
          icon={ShieldCheck}
          iconClass="bg-green-500/10 text-green-600 dark:text-green-400"
          label={t('pamPamOverviewTab.stats.activeElevations', { defaultValue: 'Active elevations' })}
          value={data?.active.length}
          testId="pam-stat-active"
        />
        <StatCard
          icon={Inbox}
          iconClass="bg-amber-500/10 text-amber-600 dark:text-amber-400"
          label={t('pamPamOverviewTab.stats.pendingRequests', { defaultValue: 'Pending requests' })}
          value={data?.pendingTotal}
          testId="pam-stat-pending"
        />
        <StatCard
          icon={Timer}
          iconClass="bg-blue-500/10 text-blue-600 dark:text-blue-400"
          label={t('pamPamOverviewTab.stats.recentDecisions', { defaultValue: 'Recent decisions' })}
          value={noneDecided || recent.length > 0 ? recent.length : undefined}
          hint={recent.length === RECENT_MAX ? t('pamPamOverviewTab.recent.newest', { count: RECENT_MAX }) : null}
          testId="pam-stat-recent"
        />
      </div>

      {/* After a failed first read there is nothing to say about either list. */}
      {data && (
        <>
          <section>
            <h2 className="mb-2 text-sm font-semibold">
              {t('pamPamOverviewTab.active.title', { defaultValue: 'Active elevations' })}
            </h2>
            {data.active.length === 0 ? (
              <EmptyState
                icon={ShieldCheck}
                title={t('pamPamOverviewTab.active.emptyTitle', { defaultValue: 'No active elevations' })}
                description={t('pamPamOverviewTab.active.emptyDescription', {
                  defaultValue:
                    'Approved elevation windows will appear here until they expire or are revoked.',
                })}
              />
            ) : (
              <div className={tableWrapClass}>
                <table className={tableClass}>
                  <thead className={theadClass}>
                    <tr className={theadRowClass}>
                      <th className={thClass}>{t('pamPamOverviewTab.table.device', { defaultValue: 'Device' })}</th>
                      <th className={thClass}>{t('pamPamOverviewTab.table.user', { defaultValue: 'User' })}</th>
                      <th className={thClass}>{t('pamPamOverviewTab.table.target', { defaultValue: 'Target' })}</th>
                      <th className={thClass}>{t('pamPamOverviewTab.table.flow', { defaultValue: 'Flow' })}</th>
                      <th className={thClass}>{t('pamPamOverviewTab.table.status', { defaultValue: 'Status' })}</th>
                      <th className={thClass}>{t('pamPamOverviewTab.table.expires', { defaultValue: 'Expires' })}</th>
                      {canRevoke && <th className={thActionsClass} />}
                    </tr>
                  </thead>
                  <tbody className={tbodyClass}>
                    {data.active.map((r) => (
                      <tr key={r.id} className={rowClass} data-testid={`pam-active-row-${r.id}`}>
                        <td className={`${tdClass} font-medium`}>
                        <DeviceCell device={{ id: r.deviceId, name: deviceDisplayLabel(r.deviceDisplayName, r.deviceHostname, r.deviceId), hostname: r.deviceHostname }} showOrg={false} />
                      </td>
                        <td className={tdClass}>{r.subjectUsername}</td>
                        <td className={`${tdClass} max-w-[200px] 2xl:max-w-[280px] truncate`} title={requestTarget(r)}>
                          {requestTarget(r)}
                        </td>
                        <td className={`${tdClass} whitespace-nowrap`}>{FLOW_LABELS[r.flowType]}</td>
                        <td className={tdClass}>
                          <StatusBadge status={r.status} />
                        </td>
                        <td className={`${tdClass} whitespace-nowrap tabular-nums text-muted-foreground`}>
                          {r.expiresAt ? <ExpiresIn at={r.expiresAt} /> : '—'}
                        </td>
                        {canRevoke && (
                          <td className={tdActionsClass}>
                            {ACTIVE_STATUSES.includes(r.status) && (
                              <div className={actionsClass}>
                                <button
                                  type="button"
                                  onClick={() => setRevoking(r)}
                                  data-testid={`pam-active-revoke-${r.id}`}
                                  className={btnOutlineDestructiveClass}
                                >
                                  {t('pamPamRequestsTab.actions.revoke')}
                                </button>
                              </div>
                            )}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section data-testid="pam-recent-decisions">
            <h2 className="mb-2 text-sm font-semibold">
              {t('pamPamOverviewTab.recent.title', { defaultValue: 'Recent decisions' })}
            </h2>
            {data.decidedFailed && (
              <div className="mb-2">
                <ErrorState
                  size="sm"
                  title={t('pamPamOverviewTab.recent.partFailed')}
                  onRetry={() => void fetchOverview()}
                  testId="pam-recent-failed"
                />
              </div>
            )}
            {noneDecided && (
              <EmptyState
                icon={History}
                title={t('pamPamOverviewTab.recent.empty', { defaultValue: 'No decided requests yet.' })}
              />
            )}
            {recent.length > 0 && (
              <ul className="divide-y rounded-lg border bg-card shadow-xs">
                {recent.map((r) => {
                  const attribution = decisionAttribution(r);
                  const openCleanup = openCleanupLabel(t, r);
                  return (
                    <li
                      key={r.id}
                      data-testid={`pam-decision-${r.id}`}
                      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-2.5 text-sm transition-colors hover:bg-muted/40"
                    >
                      <div className="flex min-w-0 flex-1 basis-64 items-center gap-1.5">
                        <span className="min-w-0 max-w-[50%] shrink-0 truncate font-medium">
                          <EntityLink kind="device" id={r.deviceId} name={deviceDisplayLabel(r.deviceDisplayName, r.deviceHostname, r.deviceId)} />
                        </span>
                        <span className="min-w-0 truncate text-muted-foreground" title={requestTarget(r)}>
                          · {r.subjectUsername} · {requestTarget(r)}
                        </span>
                      </div>
                      {attribution && (
                        <span
                          className="min-w-0 max-w-full truncate text-xs text-muted-foreground"
                          data-testid={`pam-decided-by-${r.id}`}
                          title={attribution}
                        >
                          {attribution}
                        </span>
                      )}
                      {openCleanup && (
                        <span className="text-xs text-destructive" data-testid={`pam-open-cleanup-${r.id}`}>
                          {openCleanup}
                        </span>
                      )}
                      <StatusBadge status={r.status} />
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </>
      )}

      {revoking && (
        <PamRevokeModal
          request={revoking}
          onClose={() => setRevoking(null)}
          onActioned={(answer) => revoked(revoking, answer)}
        />
      )}
    </div>
  );
}

function StatCard({
  icon: Icon,
  iconClass,
  label,
  value,
  hint,
  testId,
}: {
  icon: typeof ShieldCheck;
  iconClass: string;
  label: string;
  /** Undefined when it could not be read. */
  value: number | undefined;
  hint?: string | null;
  testId: string;
}) {
  return (
    <div
      className="flex items-start justify-between gap-3 rounded-lg border bg-card p-4 shadow-xs"
      data-testid={testId}
    >
      <div>
        <div className="text-xs font-medium text-muted-foreground">{label}</div>
        <div className="mt-1.5 text-3xl font-bold tabular-nums tracking-tight">
          {value ?? (
            <span className="text-base font-medium">
              <MissingValue reason="unknown" />
            </span>
          )}
        </div>
        {hint && <div className="mt-1 text-xs text-muted-foreground">{hint}</div>}
      </div>
      <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-md ${iconClass}`}>
        <Icon className="h-4.5 w-4.5" aria-hidden="true" />
      </div>
    </div>
  );
}

function ExpiresIn({ at }: { at: string }) {
  const { t } = useTranslation('security');
  const ms = new Date(at).getTime() - Date.now();
  if (Number.isNaN(ms)) return <>—</>;
  if (ms <= 0) return <>{t('pamPamOverviewTab.expires.expired', { defaultValue: 'expired' })}</>;
  const mins = Math.round(ms / 60000);
  if (mins < 60) return <>{mins}m</>;
  const hours = Math.floor(mins / 60);
  return (
    <>
      {hours}h {mins % 60}m
    </>
  );
}
