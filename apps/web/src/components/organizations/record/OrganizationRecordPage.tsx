import { useRecordPageContext } from '@/hooks/useRecordPageContext';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity as ActivityIcon,
  AlertCircle,
  Building2,
  ClipboardCheck,
  FileText,
  LayoutDashboard,
  MapPin,
  Monitor,
  Receipt,
  ShieldCheck,
  Ticket,
  Users,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { OverflowTabs, overflowPanelId, overflowTabId, type OverflowTab } from '@/components/shared/OverflowTabs';
import ArchiveOrgModal from '@/components/settings/ArchiveOrgModal';
import MergeOrgModal from '@/components/settings/MergeOrgModal';
import { statusLabelKeys } from '@/lib/orgStatus';
import { isArchiveLifecycleOrg } from '@/lib/archiveLifecycle';
import { useJwtClaims } from '@/lib/authScope';
import { formatDate } from '@/lib/dateTimeFormat';
import { navigateTo } from '@/lib/navigation';
import { applyOrgSwitch } from '@/lib/orgSwitch';
import { usePermissions } from '@/lib/permissions';
import { runAction, ActionError } from '@/lib/runAction';
import { useHashState } from '@/lib/useHashState';
import { useOrgStore, type Organization } from '@/stores/orgStore';
import ContactsCard from '@/components/settings/ContactsCard';
import OrgActivityTab from './OrgActivityTab';
import OrgBillingTab from './OrgBillingTab';
import OrgDevicesTab from './OrgDevicesTab';
import OrgOverviewTab from './OrgOverviewTab';
import OrgRecordHeader from './OrgRecordHeader';
import SendMessageDialog from '@/components/endpointMessages/SendMessageDialog';
import OrgReportHistory from './OrgReportHistory';
import OrgServiceTab from './OrgServiceTab';
import OrgDocumentsTab from './OrgDocumentsTab';
import TrustCenterTab from '@/components/trustCenter/TrustCenterTab';
import OrgSitesTab from './OrgSitesTab';
import OrgTicketsTab from './OrgTicketsTab';
import { makeOrgFetch, useLatest, type OrgRecordOrg, type OrgSummary } from './orgRecordFetch';
import { tabFromHash, visibleTabs, type OrgRecordTab } from './orgRecordTabs';
import { usePageItemName } from '../../layout/usePageItemName';

type LoadState =
  | { kind: 'loading' }
  | { kind: 'loaded'; org: OrgRecordOrg }
  | { kind: 'not-found' }
  | { kind: 'error' };

const TAB_ICONS: Record<OrgRecordTab, React.ReactNode> = {
  overview: <LayoutDashboard className="h-4 w-4" />,
  contacts: <Users className="h-4 w-4" />,
  sites: <MapPin className="h-4 w-4" />,
  devices: <Monitor className="h-4 w-4" />,
  tickets: <Ticket className="h-4 w-4" />,
  billing: <Receipt className="h-4 w-4" />,
  service: <ClipboardCheck className="h-4 w-4" />,
  documents: <FileText className="h-4 w-4" />,
  trust: <ShieldCheck className="h-4 w-4" />,
  activity: <ActivityIcon className="h-4 w-4" />,
};

/**
 * The organization record (#5075 W01).
 *
 * Its org comes from the URL, never from the OrgSwitcher: every request goes
 * through `makeOrgFetch(orgId)`, so a tech reading a customer's record while
 * their workspace points at another customer sees this customer's data (and a
 * line in the header saying so), not a silent mix.
 *
 * Three states are load-bearing and each has its own card rather than a generic
 * error, because they mean genuinely different things to the operator:
 *   • an org-scoped sign-in cannot use this page at all (the API is
 *     partner/system scope by design — see plan critical note 2);
 *   • a `suspended`/`churned` org 404s the record GET even though the partner
 *     legitimately owns it, so the list's cached row supplies the identity;
 *   • an archived org is readable but unwritable, so its actions come off.
 */
export default function OrganizationRecordPage({ orgId }: { orgId: string }) {
  const { t } = useTranslation('organizations');
  const { t: tSettings } = useTranslation('settings');
  const claims = useJwtClaims();
  const { permissions } = usePermissions();
  const orgFetch = useMemo(() => makeOrgFetch(orgId), [orgId]);

  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  usePageItemName(state.kind === 'loaded' ? state.org.name : undefined);
  useRecordPageContext(state.kind === 'loaded' ? { kind: 'organization', id: state.org.id, orgId: state.org.id, label: state.org.name } : null);
  const [summary, setSummary] = useState<OrgSummary | null>(null);
  const [summaryFailed, setSummaryFailed] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [sendMessageOpen, setSendMessageOpen] = useState(false);
  const [modal, setModal] = useState<'archive' | 'merge' | null>(null);
  // #6850: a suspended/churned org's GET 404s, and — unlike an archived org —
  // it never rides in `GET /orgs/organizations` for partner scope
  // (`computeAccessibleOrgIds` admits only active/trial; #4166 deliberately
  // keeps suspended/churned out of the archived door too), so the store below
  // can supply the lifecycle identity only when it happens to have been
  // populated before the status changed — never on a fresh page load. When
  // the store comes up empty, fall back to the #6771 report-history reach
  // itself: it is already an authorized read for exactly these orgs, so a 200
  // here is proof the org is readable read-only, with no new capability and
  // no widened `accessibleOrgIds`.
  const [historyProbe, setHistoryProbe] = useState<'idle' | 'checking' | 'reachable' | 'unreachable'>('idle');
  const orgLatest = useLatest<LoadState>();
  const summaryLatest = useLatest<OrgSummary | null>();
  const historyProbeLatest = useLatest<'reachable' | 'unreachable'>();

  // The org store is the record's fallback identity source: a suspended or
  // churned org is outside `computeAccessibleOrgIds`, so its GET 404s while the
  // list route still returns the row.
  const storeOrg = useOrgStore((s) => s.organizations.find((o) => o.id === orgId) ?? null);
  const scopeOrgId = useOrgStore((s) => s.currentOrgId);
  const scopeOrgName = useOrgStore((s) =>
    s.currentOrgId && s.currentOrgId !== orgId
      ? (s.organizations.find((o) => o.id === s.currentOrgId)?.name ?? null)
      : null,
  );
  const allOrgs = useOrgStore((s) => s.organizations);

  // The partner's stored Service Management mode (#5075 W04). Persisted and
  // seeded by the Sidebar's /orgs/partners/me fetch; it defaults to 'native' and
  // a failed fetch leaves it alone, so the record fails OPEN — hiding a module a
  // partner actually runs is worse than showing a tab they have turned off.
  const mode = useOrgStore((s) => s.serviceManagementMode);

  const isOrgScoped = claims.status === 'resolved' && claims.claims.scope === 'organization';

  // `undefined` when a newer read superseded this one, `null` when it failed.
  const fetchSummary = useCallback(
    () =>
      summaryLatest
        .run(
          orgFetch(`/orgs/organizations/${orgId}/summary`).then(async (res) =>
            res.ok ? ((await res.json()) as OrgSummary) : null,
          ),
        )
        .catch(() => null),
    [orgFetch, orgId, summaryLatest],
  );

  const loadOrg = useCallback(async () => {
    setState({ kind: 'loading' });
    setSummaryFailed(false);
    const next = await orgLatest
      .run(
        orgFetch(`/orgs/organizations/${orgId}`).then<LoadState>(async (res) => {
          if (res.status === 404) return { kind: 'not-found' };
          if (!res.ok) return { kind: 'error' };
          return { kind: 'loaded', org: (await res.json()) as OrgRecordOrg };
        }),
      )
      .catch<LoadState>(() => ({ kind: 'error' }));
    if (next === undefined) return;
    setState(next);

    if (next.kind !== 'loaded') return;
    // An archived org's summary read 404s by design (read-only archived door,
    // see `isArchiveLifecycleOrg`) — OrgOverviewTab already renders its own
    // notice for `archived` regardless of `summaryFailed`, so the request
    // itself is dead weight (sweep F6).
    if (isArchiveLifecycleOrg(next.org)) return;
    const nextSummary = await fetchSummary();
    if (nextSummary === undefined) return;
    setSummary(nextSummary);
    setSummaryFailed(nextSummary === null);
  }, [orgFetch, orgId, orgLatest, fetchSummary]);

  // #9954: the header's primary contact (and the overview's contact count) come
  // from the summary, read once on load. A write on the Contacts tab re-reads
  // just the summary — not the record, which would flash the loading state —
  // and so does a site write on the Sites tab (#12294). A
  // failed refresh keeps the last good summary rather than replacing a correct
  // header with the overview's error panel.
  const refreshSummary = useCallback(async () => {
    const nextSummary = await fetchSummary();
    if (nextSummary === undefined) return;
    if (nextSummary === null) {
      console.error(
        `[OrganizationRecordPage] summary refresh after a contact or site change failed for org ${orgId}; the header keeps the last summary until reload`,
      );
      return;
    }
    setSummary(nextSummary);
    setSummaryFailed(false);
  }, [fetchSummary, orgId]);

  useEffect(() => {
    if (isOrgScoped) return;
    void loadOrg();
  }, [loadOrg, isOrgScoped]);

  // The store-backed lifecycle identity (see `storeOrg` above): present only
  // when the org happened to be cached before its status flipped.
  const storeLifecycleOrg =
    storeOrg && (storeOrg.status === 'suspended' || storeOrg.status === 'churned') ? storeOrg : null;

  useEffect(() => {
    if (state.kind !== 'not-found' || storeLifecycleOrg) {
      if (historyProbe !== 'idle') setHistoryProbe('idle');
      return;
    }
    setHistoryProbe('checking');
    void historyProbeLatest
      .run(
        // #6771's own read surface: a report-history-eligible org answers 200
        // here (even with zero reports), an inaccessible one 403s. `orgFetch`
        // pins the request to THIS org regardless of what the switcher points
        // at, same as every other request this page makes.
        orgFetch('/reports?limit=1')
          .then((res) => (res.ok ? ('reachable' as const) : ('unreachable' as const)))
          .catch(() => 'unreachable' as const),
      )
      .then((result) => {
        if (result !== undefined) setHistoryProbe(result);
      });
    // `historyProbe`/`historyProbeLatest` are intentionally excluded from the
    // deps below: including them would re-fire the probe on its own state
    // update.
  }, [state.kind, storeLifecycleOrg, orgFetch]);

  const tabs = useMemo(() => visibleTabs(permissions, mode), [permissions, mode]);
  const [activeTab, setActiveTab] = useHashState<OrgRecordTab>('overview', tabFromHash);
  // A tab can disappear under the user (grants resolve late, W04's mode
  // arrives): fall back to Overview rather than rendering nothing.
  const effectiveTab = tabs.includes(activeTab) ? activeTab : 'overview';

  const switchTab = (id: string) => {
    const tab = tabFromHash(id);
    if (!tab) return;
    window.location.hash = tab;
    setActiveTab(tab);
  };

  const org = state.kind === 'loaded' ? state.org : null;
  const archived = isArchiveLifecycleOrg(org);

  // The partner's own billing country (#9024): the header leaves a matching
  // country off the address. Asked for only when there is a country to drop
  // and only by partner sessions (the route is partner-scope); any failure
  // just leaves the country on — the address is still correct, only noisier.
  const isPartnerScope = claims.status === 'resolved' && claims.claims.scope === 'partner';
  const orgCountry = org?.billingAddressCountry?.trim() || null;
  const [partnerCountry, setPartnerCountry] = useState<string | null>(null);
  useEffect(() => {
    if (!isPartnerScope || !orgCountry) return;
    let cancelled = false;
    void orgFetch('/orgs/partners/me')
      .then(async (res) => {
        if (!res.ok) throw new Error(`partner load failed: ${res.status}`);
        const body = (await res.json()) as { billingAddressCountry?: unknown };
        if (!cancelled) setPartnerCountry(typeof body?.billingAddressCountry === 'string' ? body.billingAddressCountry : null);
      })
      .catch((err) => console.warn('[OrganizationRecordPage] partner country unavailable; showing the full address', err));
    return () => {
      cancelled = true;
    };
  }, [orgFetch, isPartnerScope, orgCountry]);

  const handleWorkHere = () => {
    if (!org) return;
    // Switch and STAY (#9019): the record's own URL, tab hash included. Every
    // read on this page is pinned to `orgId` (via `orgFetch`, or the tab's own
    // `orgId` override), so nothing here needs a remount — the store update
    // alone turns the button into the "Working here" state and drops the
    // mismatch line.
    const { pathname, search, hash } = window.location;
    void applyOrgSwitch(orgId, t('orgRecord.actions.workHereToast', { orgName: org.name }), `${pathname}${search}${hash}`);
  };

  const handleRestore = async () => {
    if (!org || restoring) return;
    setRestoring(true);
    try {
      await runAction({
        request: () => orgFetch(`/orgs/organizations/${orgId}/restore`, { method: 'POST' }),
        errorFallback: t('orgRecord.archived.restoreError'),
        successMessage: () => t('orgRecord.actions.restore'),
      });
      await loadOrg();
      await useOrgStore.getState().fetchOrganizations();
    } catch (err) {
      // 401 is handled by the auth redirect; any other ActionError already
      // toasted inside runAction.
      if (!(err instanceof ActionError)) throw err;
    } finally {
      setRestoring(false);
    }
  };

  if (isOrgScoped) {
    return (
      <Centered
        testId="org-record-unavailable"
        icon={<Building2 className="h-7 w-7" aria-hidden="true" />}
        title={t('orgRecord.unavailable.title')}
        description={t('orgRecord.unavailable.description')}
        actionLabel={t('orgRecord.unavailable.action')}
        actionHref="/"
      />
    );
  }

  if (state.kind === 'loading') {
    return (
      <div data-testid="org-record-loading" className="space-y-4" aria-busy="true">
        <span className="sr-only">{t('orgRecord.loading')}</span>
        <div className="h-8 w-64 animate-pulse rounded bg-muted" />
        <div className="h-4 w-96 animate-pulse rounded bg-muted" />
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="h-20 animate-pulse rounded-lg bg-muted" />
          ))}
        </div>
      </div>
    );
  }

  if (state.kind === 'error') {
    return (
      <Centered
        testId="org-record-error"
        icon={<AlertCircle className="h-7 w-7" aria-hidden="true" />}
        title={t('orgRecord.error.title')}
        description={t('orgRecord.error.description')}
        actionLabel={t('orgRecord.actions.retry')}
        onAction={() => void loadOrg()}
      />
    );
  }

  if (state.kind === 'not-found') {
    // A partner token cannot reach a suspended/churned org through the record
    // GET, but it is still their customer — name it from the list's cached row
    // rather than claiming the org does not exist.
    if (storeLifecycleOrg) {
      const statusLabelKey = statusLabelKeys[storeLifecycleOrg.status];
      const lifecycleStatusLabel = statusLabelKey ? tSettings(/* i18n-dynamic */ statusLabelKey) : storeLifecycleOrg.status;
      return (
        <div className="space-y-4">
          <Centered
            testId="org-record-lifecycle"
            icon={<Building2 className="h-7 w-7" aria-hidden="true" />}
            title={storeLifecycleOrg.name}
            description={t('orgRecord.lifecycle.inaccessible', { status: lifecycleStatusLabel })}
            detail={storeLifecycleOrg.createdAt ? t('orgRecord.header.created', { date: formatDate(storeLifecycleOrg.createdAt) }) : undefined}
            actionLabel={t('orgRecord.lifecycle.backToList')}
            actionHref="/organizations"
          />
          <OrgReportHistory orgId={orgId} orgFetch={orgFetch} statusLabel={lifecycleStatusLabel} />
        </div>
      );
    }

    // The store had no cached row (the common case after a fresh load — see
    // the `historyProbe` effect above), but the org is still readable
    // read-only through the #6771 report-history reach. Wait for that probe
    // before committing to "not found", so a genuinely inaccessible org
    // doesn't flash the lifecycle card and a reachable one doesn't flash
    // "not found".
    if (historyProbe === 'checking') {
      return (
        <div data-testid="org-record-loading" className="space-y-4" aria-busy="true">
          <span className="sr-only">{t('orgRecord.loading')}</span>
          <div className="h-8 w-64 animate-pulse rounded bg-muted" />
          <div className="h-4 w-96 animate-pulse rounded bg-muted" />
        </div>
      );
    }

    if (historyProbe === 'reachable') {
      return (
        <div className="space-y-4">
          <Centered
            testId="org-record-lifecycle"
            icon={<Building2 className="h-7 w-7" aria-hidden="true" />}
            title={t('orgRecord.lifecycle.unknownTitle')}
            description={t('orgRecord.lifecycle.inaccessibleHistoryOnly')}
            actionLabel={t('orgRecord.lifecycle.backToList')}
            actionHref="/organizations"
          />
          <OrgReportHistory orgId={orgId} orgFetch={orgFetch} statusLabel={t('orgRecord.lifecycle.genericStatusLabel')} />
        </div>
      );
    }

    return (
      <Centered
        testId="org-record-not-found"
        icon={<Building2 className="h-7 w-7" aria-hidden="true" />}
        title={t('orgRecord.notFound.title')}
        description={t('orgRecord.notFound.description')}
        actionLabel={t('orgRecord.notFound.action')}
        actionHref="/organizations"
      />
    );
  }

  const loadedOrg = state.org;
  const canMerge = claims.status === 'resolved' && claims.claims.scope === 'partner';
  const modalOrg = { ...loadedOrg, status: loadedOrg.status as Organization['status'] } as Organization;

  const overflowTabs: OverflowTab[] = tabs.map((tab) => ({
    id: tab,
    label: t(/* i18n-dynamic */ `orgRecord.tabs.${tab}`),
    icon: TAB_ICONS[tab],
  }));

  return (
    <div className="space-y-5">
      <OrgRecordHeader
        org={loadedOrg}
        summary={summary}
        archived={archived}
        mismatchedScopeOrgName={scopeOrgId && scopeOrgId !== orgId ? scopeOrgName : null}
        workingHere={scopeOrgId === orgId}
        partnerCountry={partnerCountry}
        onWorkHere={handleWorkHere}
        onOpenSettings={() => void navigateTo(`/settings/organizations/${orgId}`)}
        onArchive={archived ? undefined : () => setModal('archive')}
        onMerge={archived || !canMerge ? undefined : () => setModal('merge')}
        onSendMessage={() => setSendMessageOpen(true)}
      />
      <SendMessageDialog open={sendMessageOpen} onClose={() => setSendMessageOpen(false)} targets={{ orgId }} />

      {archived && (
        <>
          <div
            data-testid="org-record-archived-banner"
            className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-sm"
          >
            <span>{t('orgRecord.archived.banner')}</span>
            <button
              type="button"
              data-testid="org-record-restore"
              disabled={restoring}
              onClick={() => void handleRestore()}
              className="inline-flex items-center rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-accent disabled:opacity-60"
            >
              {t('orgRecord.actions.restore')}
            </button>
          </div>
          <OrgReportHistory
            orgId={orgId}
            orgFetch={orgFetch}
            statusLabel={
              statusLabelKeys[loadedOrg.status as Organization['status']]
                ? tSettings(/* i18n-dynamic */ statusLabelKeys[loadedOrg.status as Organization['status']])
                : loadedOrg.status
            }
          />
        </>
      )}

      <OverflowTabs tabs={overflowTabs} activeTab={effectiveTab} onTabChange={switchTab} />

      <div role="tabpanel" id={overflowPanelId(effectiveTab)} aria-labelledby={overflowTabId(effectiveTab)} tabIndex={-1}>
      {effectiveTab === 'overview' && (
        <OrgOverviewTab
          orgId={orgId}
          orgFetch={orgFetch}
          summary={summary}
          summaryFailed={summaryFailed}
          mode={mode}
          tabs={tabs}
          archived={archived}
        />
      )}
      {effectiveTab === 'contacts' && (
        <ContactsCard orgId={orgId} onContactsChanged={() => void refreshSummary()} />
      )}
      {effectiveTab === 'sites' && <OrgSitesTab orgId={orgId} orgName={loadedOrg.name} onSitesChanged={() => void refreshSummary()} />}
      {effectiveTab === 'devices' && <OrgDevicesTab orgId={orgId} orgName={loadedOrg.name} orgFetch={orgFetch} />}
      {effectiveTab === 'activity' && <OrgActivityTab orgId={orgId} />}
      {effectiveTab === 'tickets' && <OrgTicketsTab orgId={orgId} orgFetch={orgFetch} />}
      {effectiveTab === 'billing' && <OrgBillingTab orgId={orgId} />}
      {effectiveTab === 'service' && <OrgServiceTab orgId={orgId} orgFetch={orgFetch} />}
      {effectiveTab === 'documents' && <OrgDocumentsTab orgId={orgId} orgFetch={orgFetch} />}
      {effectiveTab === 'trust' && <TrustCenterTab orgId={orgId} orgFetch={orgFetch} />}
      </div>

      {modal === 'archive' && (
        <ArchiveOrgModal
          org={modalOrg}
          onClose={() => setModal(null)}
          onArchived={() => {
            void loadOrg();
            // Header org switcher reads the global store; refresh so it drops the archived org (#8371).
            useOrgStore
              .getState()
              .fetchOrganizations()
              .catch((storeErr: unknown) => console.warn('[OrganizationRecordPage] org store refresh failed after archive', storeErr));
          }}
          onDoneClose={() => setModal(null)}
        />
      )}
      {modal === 'merge' && (
        <MergeOrgModal
          loserOrg={modalOrg}
          orgs={allOrgs}
          onClose={() => setModal(null)}
          onMerged={() => undefined}
          onDoneClose={() => {
            setModal(null);
            void navigateTo('/organizations');
          }}
        />
      )}
    </div>
  );
}

function Centered({
  testId,
  icon,
  title,
  description,
  detail,
  actionLabel,
  actionHref,
  onAction,
}: {
  testId: string;
  icon: React.ReactNode;
  title: string;
  description: string;
  detail?: string;
  actionLabel: string;
  actionHref?: string;
  onAction?: () => void;
}) {
  return (
    <div data-testid={testId} className="mx-auto max-w-md rounded-lg border border-dashed px-5 py-12 text-center">
      <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
        {icon}
      </div>
      <h1 className="mt-3 text-lg font-semibold">{title}</h1>
      <p className="mt-1 text-sm text-muted-foreground">{description}</p>
      {detail && <p className="mt-1 text-xs text-muted-foreground">{detail}</p>}
      {actionHref ? (
        <a
          className="mt-4 inline-flex items-center rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-accent"
          href={actionHref}
        >
          {actionLabel}
        </a>
      ) : (
        <button
          type="button"
          onClick={onAction}
          className="mt-4 inline-flex items-center rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-accent"
        >
          {actionLabel}
        </button>
      )}
    </div>
  );
}
