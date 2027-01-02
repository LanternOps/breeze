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
  FLOW_KEYS,
  STATUS_KEYS,
  decisionAttribution,
} from './types';
import { requestTarget } from './requestTarget';
import {
  EmptyState,
  ErrorAlert,
  RequestDevice,
  RowCard,
  RowCards,
  StatusBadge,
  TableSkeleton,
  actionsClass,
  requestName,
  btnOutlineDestructiveClass,
  tableClass,
  tbodyClass,
  tdClass,
  tdDeviceClass,
  tdUserClass,
  tdActionsClass,
  thClass,
  thActionsClass,
  theadClass,
  theadRowClass,
  rowClass,
  useSeveralOrganizations,
} from './ui';
import { WAITING_REQUESTS_HASH } from './requestsHash';
import { RowOrganization } from '../security/RowOrganization';
import { useStableT } from '@/lib/i18n/useStableT';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { orgScopeKey, useOrgScope } from '../../hooks/useOrgScope';
import { usePermissions } from '../../lib/permissions';
import { EntityLink } from '../shared/EntityLink';
import { useListFocus } from '../shared/list/useListFocus';
import HashLink from '../shared/HashLink';
import { CardField, ResponsiveTable } from '../shared/ResponsiveTable';
import { AccessDenied, ErrorState } from '../shared/states';
import { MissingValue } from '../shared/states/MissingValue';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';

interface OverviewData {
  active: ElevationRequest[];
  pendingTotal: number;
  decided: DecidedRows;
  /** The decided statuses that the last read did not bring; since when what is shown of them is known, null when never. */
  old: { status: DecidedStatus; readAt: Date | null }[];
  readAt: Partial<Record<DecidedStatus, Date>>;
  /** The organization in view when it was read. */
  scope: string;
}

/** Every status but `pending`. The list route takes one status at a time. */
const DECIDED_STATUSES = [
  'approved', 'auto_approved', 'actuating', 'denied', 'expired', 'revoked', 'withdrawn',
] as const satisfies readonly ElevationStatus[];
type DecidedStatus = (typeof DECIDED_STATUSES)[number];
type DecidedRows = Partial<Record<DecidedStatus, ElevationRequest[]>>;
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
async function readDecided(status: ElevationStatus, signal?: AbortSignal, only = ''): Promise<ElevationRequest[] | 'failed' | 'signed-out'> {
  try {
    const res = await fetchWithAuth(`/pam/elevation-requests?status=${status}&limit=${RECENT_MAX}${only}`, { signal });
    if (res.status === 401) return 'signed-out';
    const requests: unknown = res.ok ? (await res.json()).requests : null;
    if (Array.isArray(requests)) return requests as ElevationRequest[];
    console.warn(`[PamOverviewTab] the ${status} requests answered ${res.status}`);
  } catch (err) {
    if (!signal?.aborted) console.warn(`[PamOverviewTab] could not read the ${status} requests`, err);
  }
  return 'failed';
}

/**
 * One revoked request, wherever it stands in the list: the server orders by the time of the request, so ten
 * newer requests hide an older one that was revoked just now. The time comes in milliseconds, the server keeps more.
 */
async function readRevoked(r: ElevationRequest, signal?: AbortSignal): Promise<ElevationRequest | 'failed' | null> {
  const from = new Date(r.requestedAt);
  const only = new URLSearchParams({ deviceId: r.deviceId, from: from.toISOString(), to: new Date(from.getTime() + 1).toISOString() });
  const rows = await readDecided('revoked', signal, `&${only}`);
  return Array.isArray(rows) ? rows.find((row) => row.id === r.id) ?? null : 'failed';
}

function newestDecided(decided: DecidedRows, revokedHere: ElevationRequest[]): ElevationRequest[] {
  // A request whose status changes between two reads arrives twice: its latest state counts.
  const changed = (r: ElevationRequest) => new Date(r.updatedAt ?? r.requestedAt).getTime();
  const unique = new Map(
    Object.values(decided).flat().sort((a, b) => changed(a) - changed(b)).map((r) => [r.id, r]),
  );
  // A revocation is final: what an older read says of the request does not count.
  for (const r of revokedHere) unique.set(r.id, r);
  return [...unique.values()].sort((a, b) => decidedAt(b) - decidedAt(a)).slice(0, RECENT_MAX);
}

export default function PamOverviewTab({ liveTick, onRead }: { liveTick: number; onRead?: OnRead }) {
  const { t } = useTranslation('security');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const scope = orgScopeKey(useOrgScope());
  const scopeNow = useRef(scope);
  scopeNow.current = scope;
  const [held, setData] = useState<OverviewData | null>(null);
  const data = held?.scope === scope ? held : null;
  const [reading, setLoading] = useState(true);
  const [failure, setError] = useState<{ scope: string; message: string; refused: boolean } | null>(null);
  const error = failure?.scope === scope ? failure.message : null;
  const denied = error !== null && failure!.refused;
  const showOrg = useSeveralOrganizations();
  const loading = reading || (data === null && error === null);
  // What was revoked on this page, as the server last told it.
  const [revokedHere, setRevokedHere] = useState<{ scope: string; rows: ElevationRequest[] }>({ scope, rows: [] });
  const ownRevoked = revokedHere.scope === scope ? revokedHere.rows : [];
  const ownRevokedNow = useRef(ownRevoked);
  ownRevokedNow.current = ownRevoked;
  const canRevoke = usePermissions().can('pam', 'approve');
  const [revoking, setRevoking] = useState<ElevationRequest | null>(null);
  // The question goes with the organization it was asked in.
  useEffect(() => setRevoking(null), [scope]);
  const activeRef = useRef<HTMLElement>(null);
  useListFocus(activeRef, t('pamPamOverviewTab.active.title'));
  const tell = useRef(onRead);
  tell.current = onRead;

  const readSeq = useRef(0);
  const fetchOverview = useCallback(async (signal?: AbortSignal) => {
    if (scopeNow.current !== scope) return;
    const mine = ++readSeq.current;
    const own = ownRevokedNow.current;
    let refused = false;
    try {
      const [ownReads, activeRes, pendingRes, ...decidedReads] = await Promise.all([
        Promise.all(own.map((r) => readRevoked(r, signal))),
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
      const now = new Date();
      const revokedRead = decidedReads[DECIDED_STATUSES.indexOf('revoked')];
      const revokedRows = Array.isArray(revokedRead) ? revokedRead : [];
      const told = new Map([...revokedRows, ...ownReads.filter((row) => row !== null && row !== 'failed')].map((row) => [row.id, row]));
      const ownFailed = own.some((r, i) => ownReads[i] === 'failed' && !told.has(r.id));
      const failed = DECIDED_STATUSES.filter((status, i) => !Array.isArray(decidedReads[i]) || (status === 'revoked' && ownFailed));
      setRevokedHere((prev) => (prev.scope !== scope ? prev : {
        scope,
        rows: prev.rows.map((r) => told.get(r.id) ?? r),
      }));
      // A failure, or the word that access is missing, stays while it is read again.
      setError(null);
      setData((last) => {
        const prev = last?.scope === scope ? last : null;
        const readAt = { ...prev?.readAt };
        for (const status of DECIDED_STATUSES) if (!failed.includes(status)) readAt[status] = now;
        return {
          active: (activeBody.active ?? []) as ElevationRequest[],
          pendingTotal: Number(pendingBody.pagination?.total ?? 0),
          // What was read before stays for a status that could not be read again.
          decided: Object.fromEntries(
            DECIDED_STATUSES.map((status, i) => {
              const rows = decidedReads[i];
              return [status, Array.isArray(rows) ? rows : prev?.decided[status] ?? []];
            }),
          ),
          old: failed.map((status) => ({ status, readAt: readAt[status] ?? null })),
          readAt,
          scope,
        };
      });
      tell.current?.(failed.length > 0 ? 'partial' : now);
    } catch (err) {
      if (mine !== readSeq.current || (err instanceof Error && err.name === 'AbortError')) return;
      tell.current?.(refused ? 'refused' : 'failed');
      // After a refusal nothing that was read before may stay.
      if (refused) setData(null);
      setError({
        scope,
        refused,
        message: err instanceof Error
          ? err.message
          : stableT('pamPamOverviewTab.errors.load', { defaultValue: 'Failed to load overview' }),
      });
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [stableT, scope]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchOverview(controller.signal);
    return () => controller.abort();
  }, [fetchOverview, liveTick]);

  /**
   * The row moves to the decisions with what the server answered, and stays there until the server
   * says more of it. The new read also overtakes one that began before the answer.
   */
  const revoked = (request: ElevationRequest, answer?: RevokeAnswer) => {
    // The question can be left while it is sent; the next one stays.
    setRevoking((asked) => (asked?.id === request.id ? null : asked));
    if (scopeNow.current !== scope) return;
    if (answer) {
      // It is the latest decision, also when the clock of this computer is slow.
      const at = new Date(Math.max(Date.now(), ...newestDecided(data?.decided ?? {}, ownRevoked).map(decidedAt))).toISOString();
      const row: ElevationRequest = {
        ...request,
        status: 'revoked',
        revokedAt: at,
        updatedAt: at,
        cleanupState: answer.enforcementStatus === 'cleanup_pending' ? 'unconfirmed' : null,
      };
      const rows = [row, ...ownRevoked.filter((r) => r.id !== request.id)].slice(0, RECENT_MAX);
      ownRevokedNow.current = rows;
      setRevokedHere({ scope, rows });
      setData((prev) => prev && { ...prev, active: prev.active.filter((r) => r.id !== request.id) });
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

  const recent = data ? newestDecided(data.decided, ownRevoked) : [];
  // With a failed read, "none" would only be known of the other statuses.
  const noneDecided = !!data && recent.length === 0 && data.old.length === 0;
  const isFirstRun = noneDecided && data.active.length === 0 && data.pendingTotal === 0;

  const revokeButton = (r: ElevationRequest, testId: string) => (
    <button
      type="button"
      onClick={() => setRevoking(r)}
      data-testid={testId}
      aria-label={`${t('pamPamRequestsTab.actions.revoke')}: ${requestName(t, r)}`}
      className={btnOutlineDestructiveClass}
    >
      {t('pamPamRequestsTab.actions.revoke')}
    </button>
  );

  return (
    <div className="space-y-6">
      {denied && <AccessDenied testId="pam-overview-denied" />}
      {error && !denied && <ErrorAlert>{error}</ErrorAlert>}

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

      {!denied && <div className="grid gap-4 sm:grid-cols-3">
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
          hash={WAITING_REQUESTS_HASH}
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
      </div>}

      {/* After a failed first read there is nothing to say about either list. */}
      {data && (
        <>
          <section ref={activeRef}>
            <h2 className="mb-2 text-sm font-semibold">
              {t('pamPamOverviewTab.active.title', { defaultValue: 'Active elevations' })}
            </h2>
            {data.active.length === 0 ? (
              <EmptyState
                icon={ShieldCheck}
                headingLevel={3}
                title={t('pamPamOverviewTab.active.emptyTitle', { defaultValue: 'No active elevations' })}
                description={t('pamPamOverviewTab.active.emptyDescription', {
                  defaultValue:
                    'Approved elevation windows will appear here until they expire or are revoked.',
                })}
              />
            ) : (
              <ResponsiveTable
                table={(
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
                        <tr key={r.id} className={rowClass} data-focus-row={r.id} data-testid={`pam-active-row-${r.id}`}>
                          <td className={tdDeviceClass}>
                            <RequestDevice request={r} showOrg={showOrg} />
                          </td>
                          <td className={tdUserClass} title={r.subjectUsername}>{r.subjectUsername}</td>
                          <td className={`${tdClass} max-w-[200px] 2xl:max-w-[280px] truncate`} title={requestTarget(t, r)}>
                            {requestTarget(t, r)}
                          </td>
                          <td className={`${tdClass} whitespace-nowrap`}>{t(/* i18n-dynamic */ FLOW_KEYS[r.flowType])}</td>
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
                                  {revokeButton(r, `pam-active-revoke-${r.id}`)}
                                </div>
                              )}
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                cards={(
                  <RowCards>
                    {data.active.map((r) => (
                      <RowCard
                        key={r.id}
                        id={r.id}
                        testId={`pam-active-card-${r.id}`}
                        title={<RequestDevice request={r} showOrg={showOrg} />}
                        actions={canRevoke && ACTIVE_STATUSES.includes(r.status) ? revokeButton(r, `pam-card-active-revoke-${r.id}`) : null}
                      >
                        <CardField label={t('pamPamOverviewTab.table.user')}>{r.subjectUsername}</CardField>
                        <CardField label={t('pamPamOverviewTab.table.target')}>{requestTarget(t, r)}</CardField>
                        <CardField label={t('pamPamOverviewTab.table.expires')}>{r.expiresAt ? <ExpiresIn at={r.expiresAt} /> : '—'}</CardField>
                        <CardField label={t('pamPamOverviewTab.table.status')}><StatusBadge status={r.status} /></CardField>
                        <CardField label={t('pamPamOverviewTab.table.flow')}>{t(/* i18n-dynamic */ FLOW_KEYS[r.flowType])}</CardField>
                      </RowCard>
                    ))}
                  </RowCards>
                )}
              />
            )}
          </section>

          <section data-testid="pam-recent-decisions">
            <h2 className="mb-2 text-sm font-semibold">
              {t('pamPamOverviewTab.recent.title', { defaultValue: 'Recent decisions' })}
            </h2>
            {data.old.length > 0 && (
              <div className="mb-2">
                <ErrorState
                  size="sm"
                  title={t('pamPamOverviewTab.recent.partFailed')}
                  message={data.old.map(({ status, readAt }) => (readAt
                    ? t('pamPamOverviewTab.recent.oldSince', { status: t(/* i18n-dynamic */ STATUS_KEYS[status]), time: formatDateTime(readAt) })
                    : t('pamPamOverviewTab.recent.neverRead', { status: t(/* i18n-dynamic */ STATUS_KEYS[status]) }))).join(' · ')}
                  onRetry={() => void fetchOverview()}
                  testId="pam-recent-failed"
                />
              </div>
            )}
            {noneDecided && (
              <EmptyState
                icon={History}
                headingLevel={3}
                title={t('pamPamOverviewTab.recent.empty', { defaultValue: 'No decided requests yet.' })}
              />
            )}
            {recent.length > 0 && (
              <ul className="divide-y rounded-lg border bg-card shadow-xs">
                {recent.map((r) => {
                  const attribution = decisionAttribution(t, r);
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
                        <span className="min-w-0 truncate text-muted-foreground" title={requestTarget(t, r)}>
                          · {r.subjectUsername} · {requestTarget(t, r)}
                        </span>
                      </div>
                      {showOrg && (
                        <span className="min-w-0 max-w-full truncate text-xs">
                          <RowOrganization orgId={r.orgId} />
                        </span>
                      )}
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
  hash,
  testId,
}: {
  icon: typeof ShieldCheck;
  iconClass: string;
  label: string;
  /** Undefined when it could not be read. */
  value: number | undefined;
  hint?: string | null;
  /** The list that the number counts. */
  hash?: string;
  testId: string;
}) {
  const cardClass = 'flex items-start justify-between gap-3 rounded-lg border bg-card p-4 shadow-xs';
  const content = (
    <>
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
    </>
  );
  if (hash === undefined || value === undefined) return <div className={cardClass} data-testid={testId}>{content}</div>;
  return (
    <HashLink
      hash={hash}
      data-testid={testId}
      className={`${cardClass} transition hover:bg-muted/40 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring`}
    >
      {content}
    </HashLink>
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
