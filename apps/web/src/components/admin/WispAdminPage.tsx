import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { Sparkles, RefreshCw, Lock, ChevronDown, ChevronRight } from 'lucide-react';
import { fetchWithAuth } from '@/stores/auth';
// Initializes the shared i18next singleton — see ThirdPartyCatalog.tsx for why
// this import must run before any island renders translated text.
import '../../lib/i18n';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { usePageHistory } from '@/lib/usePageHistory';
import MaturityBadge from '@/components/shared/MaturityBadge';
import { OrgNameLink, useOrgName } from '../aiAgents/OrgNameLink';
import { SearchBox } from '../shared/filter/SearchBox';
import { ObjectList, type ListColumn, type ListQueryState } from '../shared/list';
import { PageHeader } from '../shared/PageHeader';
import { EmptyState, ErrorState } from '../shared/states';

// Contract of the platform-admin Wisp routes (apps/api/src/routes/admin/wisp.ts).
interface WispPartnerOverviewRow {
  partnerId: string;
  partnerName: string;
  plan: string;
  activeGrants: number;
  pausedGrants: Record<string, number>;
  assessmentsToday: number;
  specialistRequestsToday: number;
  openConcerns: number;
  budgetExhaustedGrantsToday: number;
}

interface WispGrantAdminRow {
  id: string;
  orgId: string | null;
  grantorUserId: string;
  grantorName: string | null;
  status: 'active' | 'paused' | 'revoked' | 'expired';
  pausedReason: string | null;
  expiresAt: string;
  budgetCentsPerDay: number;
  floorTickMinutes: number;
  currentRevisionId: string | null;
  assessmentsToday: number;
}

type PageState = 'loading' | 'ready' | 'locked' | 'disabled' | 'error';
type T = TFunction<'admin'>;

interface GrantsState {
  loading: boolean;
  error: boolean;
  /** These grants are from before; the new ones are on their way. */
  refreshing?: boolean;
  grants: WispGrantAdminRow[];
}

/**
 * Only the routes' own flag-off answer (`404 { error: 'wisp_disabled' }`) means
 * "not enabled on this deployment". Any other 404 — e.g. the router's generic
 * "Not Found" when the API is older than the page (#10141) — is a load error.
 */
async function isWispDisabled(response: Response): Promise<boolean> {
  if (response.status !== 404) return false;
  try {
    const body = (await response.json()) as { error?: unknown } | null;
    return body?.error === 'wisp_disabled';
  } catch {
    return false;
  }
}

function sumPaused(paused: Record<string, number>): number {
  return Object.values(paused).reduce((a, b) => a + b, 0);
}

function pausedReasonLabel(t: T, reason: string): string {
  switch (reason) {
    case 'budget_exhausted':
      return t('admin.wisp.pausedReason.budget_exhausted');
    case 'grantor_suspended':
      return t('admin.wisp.pausedReason.grantor_suspended');
    case 'grantor_access_lost':
      return t('admin.wisp.pausedReason.grantor_access_lost');
    case 'factor_expired':
      return t('admin.wisp.pausedReason.factor_expired');
    case 'entitlement_lost':
      return t('admin.wisp.pausedReason.entitlement_lost');
    case 'user_paused':
      return t('admin.wisp.pausedReason.user_paused');
    case 'partner_disabled':
      return t('admin.wisp.pausedReason.partner_disabled');
    default:
      return reason;
  }
}

function statusLabel(t: T, status: WispGrantAdminRow['status']): string {
  switch (status) {
    case 'active':
      return t('admin.wisp.status.active');
    case 'paused':
      return t('admin.wisp.status.paused');
    case 'revoked':
      return t('admin.wisp.status.revoked');
    case 'expired':
      return t('admin.wisp.status.expired');
    default:
      return status;
  }
}

/** By name for an organization of the person's own list, else by its id: these grants are of every partner. */
function GrantOrganization({ orgId }: { orgId: string }) {
  return useOrgName(orgId) ? <OrgNameLink orgId={orgId} /> : <span className="font-mono text-xs">{orgId}</span>;
}

function PartnerGrants({ partnerId, state: g, onRetry }: { partnerId: string; state: GrantsState | undefined; onRetry: () => void }) {
  const { t } = useTranslation('admin');
  return (
    <div data-testid={`wisp-admin-grants-${partnerId}`} className="py-2 text-foreground">
      {(!g || g.loading) && (
        <div className="text-sm text-muted-foreground">{t('admin.wisp.grants.loading')}</div>
      )}
      {g?.refreshing && <p role="status" className="pb-2 text-sm text-muted-foreground">{t('admin.wisp.grants.loadingAgain')}</p>}
      {g?.error && (
        <div className="text-sm text-red-700 dark:text-red-300 flex items-center gap-3">
          {t('admin.wisp.grants.error')}
          <button
            data-testid={`wisp-admin-grants-retry-${partnerId}`}
            onClick={() => onRetry()}
            className="px-2 py-1 border rounded hover:bg-muted"
          >
            {t('admin.wisp.retry')}
          </button>
        </div>
      )}
      {g && !g.loading && !g.error && g.grants.length === 0 && (
        <div className="text-sm text-muted-foreground">{t('admin.wisp.grants.empty')}</div>
      )}
      {g && !g.loading && !g.error && g.grants.length > 0 && (
        <div className="overflow-x-auto"><table className="w-full text-left text-sm">
          <thead>
            <tr className="text-xs uppercase tracking-wide text-muted-foreground">
              <th className="py-2 pr-4">{t('admin.wisp.grants.grantor')}</th>
              <th className="py-2 pr-4">{t('admin.wisp.grants.scope')}</th>
              <th className="py-2 pr-4">{t('admin.wisp.grants.status')}</th>
              <th className="py-2 pr-4">{t('admin.wisp.grants.pausedReason')}</th>
              <th className="py-2 pr-4">{t('admin.wisp.grants.expires')}</th>
              <th className="py-2 pr-4 text-right">{t('admin.wisp.grants.budget')}</th>
              <th className="py-2 pr-4 text-right">{t('admin.wisp.grants.tickMinutes')}</th>
              <th className="py-2 text-right">{t('admin.wisp.grants.assessmentsToday')}</th>
            </tr>
          </thead>
          <tbody>
            {g.grants.map((grant) => (
              <tr key={grant.id} data-testid={`wisp-admin-grant-${grant.id}`} className="border-t">
                <td className="py-2 pr-4" title={grant.grantorUserId}>
                  {grant.grantorName?.trim() || grant.grantorUserId.slice(0, 8)}
                </td>
                <td className="py-2 pr-4">
                  {grant.orgId ? <GrantOrganization orgId={grant.orgId} /> : t('admin.wisp.grants.partnerWide')}
                </td>
                <td className="py-2 pr-4">{statusLabel(t, grant.status)}</td>
                <td className="py-2 pr-4">
                  {grant.pausedReason ? pausedReasonLabel(t, grant.pausedReason) : '—'}
                </td>
                <td className="py-2 pr-4">{formatDateTime(grant.expiresAt)}</td>
                <td className="py-2 pr-4 text-right">{grant.budgetCentsPerDay}</td>
                <td className="py-2 pr-4 text-right">{grant.floorTickMinutes}</td>
                <td className="py-2 text-right">{grant.assessmentsToday}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
    </div>
  );
}

const COLUMN_IDS = ['partner', 'plan', 'activeGrants', 'pausedGrants', 'assessmentsToday', 'specialistRequestsToday', 'openConcerns', 'budgetExhaustedToday'];
const getRowId = (row: WispPartnerOverviewRow) => row.partnerId;
const matches = (row: WispPartnerOverviewRow, { search }: ListQueryState) =>
  row.partnerName.toLowerCase().includes(search.trim().toLowerCase());

function columnsOf(t: T, opened: string | null, onToggle: (partnerId: string) => void): ListColumn<WispPartnerOverviewRow>[] {
  const number = (id: string, label: string, value: (row: WispPartnerOverviewRow) => number): ListColumn<WispPartnerOverviewRow> =>
    ({ id, label, sortKey: id, align: 'right', exportValue: value, cell: value });
  return [
    {
      id: 'partner', label: t('admin.wisp.table.partner'), sortKey: 'partner', locked: true, card: 'title', exportValue: (row) => row.partnerName,
      cell: (row) => {
        const isOpen = opened === row.partnerId;
        const Chevron = isOpen ? ChevronDown : ChevronRight;
        return (
          <button
            type="button"
            data-testid={`wisp-admin-partner-toggle-${row.partnerId}`}
            aria-expanded={isOpen}
            onClick={() => onToggle(row.partnerId)}
            className="inline-flex min-h-8 items-center gap-2 text-left font-medium hover:underline"
          >
            <Chevron aria-hidden className="h-4 w-4 shrink-0" />
            <span className="[overflow-wrap:anywhere]">{row.partnerName}</span>
          </button>
        );
      },
    },
    { id: 'plan', label: t('admin.wisp.table.plan'), sortKey: 'plan', exportValue: (row) => row.plan, cell: (row) => row.plan },
    number('activeGrants', t('admin.wisp.table.activeGrants'), (row) => row.activeGrants),
    {
      ...number('pausedGrants', t('admin.wisp.table.pausedGrants'), (row) => sumPaused(row.pausedGrants)),
      cell: (row) => {
        const breakdown = Object.entries(row.pausedGrants).map(([reason, n]) => `${pausedReasonLabel(t, reason)}: ${n}`).join(', ');
        return (
          <div title={breakdown || undefined} data-testid={`wisp-admin-paused-${row.partnerId}`}>
            {sumPaused(row.pausedGrants)}
            {breakdown && <div className="text-xs text-muted-foreground">{breakdown}</div>}
          </div>
        );
      },
    },
    number('assessmentsToday', t('admin.wisp.table.assessmentsToday'), (row) => row.assessmentsToday),
    number('specialistRequestsToday', t('admin.wisp.table.specialistRequestsToday'), (row) => row.specialistRequestsToday),
    number('openConcerns', t('admin.wisp.table.openConcerns'), (row) => row.openConcerns),
    number('budgetExhaustedToday', t('admin.wisp.table.budgetExhaustedToday'), (row) => row.budgetExhaustedGrantsToday),
  ];
}

export default function WispAdminPage() {
  const { t } = useTranslation('admin');
  usePageHistory();
  const [state, setState] = useState<PageState>('loading');
  const [partners, setPartners] = useState<WispPartnerOverviewRow[]>([]);
  /** The partner whose grants are shown: one at a time. */
  const [expanded, setExpanded] = useState<string | null>(null);
  const [grantsByPartner, setGrantsByPartner] = useState<Record<string, GrantsState>>({});
  /** The number of the last read of each kind: an older answer is dropped. */
  const overviewRead = useRef(0);
  const grantsRead = useRef(new Map<string, number>());

  const load = useCallback(async () => {
    const read = ++overviewRead.current;
    const isOld = () => read !== overviewRead.current;
    setState('loading');
    try {
      const response = await fetchWithAuth('/admin/wisp/overview');
      if (isOld()) return;
      if (response.status === 403) {
        setState('locked');
        return;
      }
      if (await isWispDisabled(response)) {
        if (!isOld()) setState('disabled');
        return;
      }
      if (!response.ok) throw new Error(`overview HTTP ${response.status}`);
      const body = (await response.json()) as { partners?: unknown };
      // A 200 without a partners array is contract drift, not "no activity" —
      // show the error state rather than a misleading empty table.
      if (!Array.isArray(body.partners)) throw new Error('overview response has no partners array');
      if (isOld()) return;
      setPartners(body.partners as WispPartnerOverviewRow[]);
      setState('ready');
    } catch (err) {
      console.error('[WispAdminPage] overview load failed', err);
      if (!isOld()) setState('error');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const loadGrants = useCallback(async (partnerId: string, { quiet = false } = {}) => {
    const read = (grantsRead.current.get(partnerId) ?? 0) + 1;
    grantsRead.current.set(partnerId, read);
    const page = overviewRead.current;
    const isOld = () => grantsRead.current.get(partnerId) !== read;
    const settle = (next: GrantsState) => {
      if (!isOld()) setGrantsByPartner((prev) => ({ ...prev, [partnerId]: next }));
    };
    /** Ends the page, unless it was read again since. The counts still on their way do not open it again. */
    const endPage = (next: 'locked' | 'disabled') => {
      if (isOld() || page !== overviewRead.current) return;
      overviewRead.current += 1;
      setState(next);
    };
    setGrantsByPartner((prev) => {
      const known = prev[partnerId];
      return {
        ...prev,
        [partnerId]: quiet && known && !known.error && known.grants.length > 0
          ? { ...known, refreshing: true }
          : { loading: true, error: false, grants: [] },
      };
    });
    try {
      const response = await fetchWithAuth(`/admin/wisp/grants?partnerId=${encodeURIComponent(partnerId)}`);
      // Same meaning as on the overview: platform-admin access or the
      // deployment flag went away since the page loaded — not a retryable error.
      if (response.status === 403) {
        endPage('locked');
        return;
      }
      if (await isWispDisabled(response)) {
        endPage('disabled');
        return;
      }
      if (!response.ok) throw new Error(`grants HTTP ${response.status}`);
      const body = (await response.json()) as { grants?: unknown };
      if (!Array.isArray(body.grants)) throw new Error('grants response has no grants array');
      settle({ loading: false, error: false, grants: body.grants as WispGrantAdminRow[] });
    } catch (err) {
      console.error('[WispAdminPage] grants load failed', { partnerId, err });
      settle({ loading: false, error: true, grants: [] });
    }
  }, []);

  /** The counts again, and the grants below them: those shown now, the others when they are opened. */
  const refresh = () => {
    void load();
    // Grants that are still on their way belong to the counts before.
    for (const [partnerId, read] of grantsRead.current) grantsRead.current.set(partnerId, read + 1);
    setGrantsByPartner((known) => Object.fromEntries(Object.entries(known).filter(([partnerId]) => partnerId === expanded)));
    if (expanded) void loadGrants(expanded, { quiet: true });
  };

  const togglePartner = useCallback((partnerId: string) => {
    if (expanded === partnerId) {
      setExpanded(null);
      return;
    }
    setExpanded(partnerId);
    const existing = grantsByPartner[partnerId];
    if (!existing || existing.error) void loadGrants(partnerId);
  }, [expanded, grantsByPartner, loadGrants]);

  const columns = useMemo(() => columnsOf(t, expanded, togglePartner), [t, expanded, togglePartner]);
  const arrangeRows = useCallback((rows: WispPartnerOverviewRow[]) => rows.map((row) => ({
    row,
    after: row.partnerId === expanded
      ? <PartnerGrants partnerId={row.partnerId} state={grantsByPartner[row.partnerId]} onRetry={() => void loadGrants(row.partnerId)} />
      : undefined,
  })), [expanded, grantsByPartner, loadGrants]);

  const heading = { title: t('admin.wisp.title'), icon: <Sparkles className="h-5 w-5" />, badge: <MaturityBadge feature="wisp" /> };

  if (state === 'locked') {
    return (
      <div className="space-y-6">
        <PageHeader {...heading} />
        <div
          data-testid="wisp-admin-locked"
          className="bg-blue-50 border border-blue-200 text-blue-900 dark:bg-blue-950/30 dark:border-blue-900 dark:text-blue-200 px-6 py-8 rounded flex items-start gap-4"
        >
          <Lock className="w-6 h-6 shrink-0 mt-0.5" />
          <div>
            <div className="font-semibold mb-1">{t('admin.wisp.platformAdmin.title')}</div>
            <div className="text-sm">{t('admin.wisp.platformAdmin.description')}</div>
          </div>
        </div>
      </div>
    );
  }

  if (state === 'disabled') {
    return (
      <div className="space-y-6">
        <PageHeader {...heading} />
        <div
          data-testid="wisp-admin-disabled"
          className="bg-amber-50 border border-amber-200 text-amber-900 dark:bg-amber-950/30 dark:border-amber-900 dark:text-amber-200 px-6 py-6 rounded text-sm"
        >
          {t('admin.wisp.disabled')}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        {...heading}
        description={t('admin.wisp.description')}
        actions={(
          <button
            type="button"
            data-testid="wisp-admin-refresh"
            onClick={refresh}
            className="flex items-center gap-1 rounded-md border px-3 py-2 text-sm hover:bg-muted"
          >
            <RefreshCw className="h-4 w-4" /> {t('admin.wisp.refresh')}
          </button>
        )}
      />

      {state === 'error' ? (
        <ErrorState
          title={t('admin.wisp.errors.load')}
          onRetry={refresh}
          testId="wisp-admin-error"
          retryTestId="wisp-admin-retry"
        />
      ) : (
        <ObjectList<WispPartnerOverviewRow>
          listId="admin-wisp"
          label={t('admin.wisp.title')}
          object={t('admin.wisp.object')}
          columns={columns}
          defaultColumns={COLUMN_IDS}
          source={{ kind: 'static', whole: true, rows: partners, matches, loading: state === 'loading' }}
          getRowId={getRowId}
          getRowLabel={(row) => row.partnerName}
          rowSelection={false}
          actions={[]}
          arrangeRows={arrangeRows}
          toolbar={(api) => (
            <SearchBox framed className="sm:w-80" value={api.search} onChange={api.setSearch} scope={t('admin.wisp.search')} testId="wisp-admin-search" />
          )}
          states={{ empty: <EmptyState title={t('admin.wisp.empty')} testId="wisp-admin-empty" /> }}
          testId="wisp-admin"
        />
      )}
    </div>
  );
}
