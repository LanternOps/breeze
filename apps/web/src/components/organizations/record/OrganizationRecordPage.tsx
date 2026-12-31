import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Activity as ActivityIcon,
  Building2,
  ClipboardCheck,
  FileText,
  LayoutDashboard,
  MapPin,
  Monitor,
  Receipt,
  ShieldCheck,
  Ticket,
  UserCog,
  Users,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { isOrgIdForHash } from '@/components/devices/orgIdShape';
import SendMessageDialog from '@/components/endpointMessages/SendMessageDialog';
import ArchiveOrgModal from '@/components/settings/ArchiveOrgModal';
import ContactsCard from '@/components/settings/ContactsCard';
import MergeOrgModal from '@/components/settings/MergeOrgModal';
import { EmptyState } from '@/components/shared/EmptyState';
import {
  RecordPage,
  RecordTabs,
  useActiveRecordTab,
  useRecordHash,
  useRecordSource,
  type NotFoundAnswer,
  type RecordTab,
} from '@/components/shared/record';
import { useFocusAfterAction } from '@/components/shared/record/useFocusAfterAction';
import { ErrorState, loadErrorFromStatus, loadErrorFromThrown } from '@/components/shared/states';
import { STATE_BUTTON } from '@/components/shared/states/stateButton';
import TrustCenterTab from '@/components/trustCenter/TrustCenterTab';
import { isArchiveLifecycleOrg } from '@/lib/archiveLifecycle';
import { useJwtClaims } from '@/lib/authScope';
import { useFullPartnerAccess } from '@/lib/fullPartnerAccess';
import { navigateTo } from '@/lib/navigation';
import { applyOrgSwitch } from '@/lib/orgSwitch';
import { statusLabelKeys } from '@/lib/orgStatus';
import { usePermissions } from '@/lib/permissions';
import { runAction, handleActionError } from '@/lib/runAction';
import { isUnknownOutcome } from '@/lib/unknownOutcome';
import { showToast } from '@/components/shared/Toast';
import { useOrgStore, type Organization } from '@/stores/orgStore';
import { erasureRefusalText } from '../erasureRefusalText';
import InactiveOrgCard, { inactiveOrgRow } from './InactiveOrgCard';
import OrgActivityTab from './OrgActivityTab';
import OrgBillingTab from './OrgBillingTab';
import OrgDevicesTab from './OrgDevicesTab';
import OrgDocumentsTab from './OrgDocumentsTab';
import OrgOverviewTab from './OrgOverviewTab';
import { orgHeader } from './OrgRecordHeader';
import OrgReportHistory from './OrgReportHistory';
import OrgServiceTab from './OrgServiceTab';
import OrgSitesTab from './OrgSitesTab';
import OrgTicketsTab from './OrgTicketsTab';
import OrgUsersTab from './OrgUsersTab';
import { makeOrgFetch, useLatest, type OrgRecordOrg, type OrgSummary } from './orgRecordFetch';
import { TAB_PERMISSION, tabFromHash, tabsInMode, visibleTabs, type OrgRecordTab } from './orgRecordTabs';

const ORGS_HREF = '/organizations';

const TAB_ICONS: Record<OrgRecordTab, ReactNode> = {
  overview: <LayoutDashboard className="h-4 w-4" />,
  contacts: <Users className="h-4 w-4" />,
  sites: <MapPin className="h-4 w-4" />,
  devices: <Monitor className="h-4 w-4" />,
  tickets: <Ticket className="h-4 w-4" />,
  billing: <Receipt className="h-4 w-4" />,
  service: <ClipboardCheck className="h-4 w-4" />,
  documents: <FileText className="h-4 w-4" />,
  trust: <ShieldCheck className="h-4 w-4" />,
  users: <UserCog className="h-4 w-4" />,
  activity: <ActivityIcon className="h-4 w-4" />,
};

/**
 * The organization record (#5075 W01) on the shared record layout.
 *
 * The API is partner/system scope by design, so a sign-in scoped to one
 * organization gets a card of its own and sends no request.
 */
export default function OrganizationRecordPage({ orgId }: { orgId: string }) {
  const { t } = useTranslation('organizations');
  const claims = useJwtClaims();
  if (claims.status === 'resolved' && claims.claims.scope === 'organization') {
    return (
      <EmptyState
        testId="org-record-unavailable"
        icon={<Building2 className="h-7 w-7" />}
        headingLevel={1}
        title={t('orgRecord.unavailable.title')}
        description={t('orgRecord.unavailable.description')}
        action={
          <a href="/" className={STATE_BUTTON}>
            {t('orgRecord.unavailable.action')}
          </a>
        }
      />
    );
  }
  // Keyed: the summary, an open dialog and a pending restore belong to one organization.
  return <OrganizationRecord key={orgId} orgId={orgId} scope={claims.status === 'resolved' ? claims.claims.scope : null} />;
}

/**
 * Its org comes from the URL, never from the OrgSwitcher: every request goes
 * through `makeOrgFetch(orgId)`, so a tech reading a customer's record while
 * their workspace points at another customer sees this customer's data (and a
 * line in the header saying so), not a silent mix.
 */
function OrganizationRecord({ orgId, scope }: { orgId: string; scope: 'system' | 'partner' | 'organization' | null }) {
  const { t } = useTranslation('organizations');
  const { t: tSettings } = useTranslation('settings');
  const { permissions } = usePermissions();
  const orgFetch = useMemo(() => makeOrgFetch(orgId), [orgId]);
  const isPartnerScope = scope === 'partner';
  // Around everything the page can show: an archive or a restore can end with the header gone.
  const rootRef = useRef<HTMLDivElement>(null);
  const keepFocus = useFocusAfterAction(rootRef);

  const [summary, setSummary] = useState<OrgSummary | null>(null);
  const [summaryFailed, setSummaryFailed] = useState(false);
  const [restoring, setRestoring] = useState(false);
  // A second press in the same frame still reads `restoring` as false.
  const restoringRef = useRef(false);
  const [sendMessageOpen, setSendMessageOpen] = useState(false);
  // With the org it was opened for: the dialog's result outlives the record's next read.
  const [modal, setModal] = useState<{ kind: 'archive' | 'merge'; org: Organization } | null>(null);
  const summaryLatest = useLatest<OrgSummary | null>();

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

  const source = useRecordSource<OrgRecordOrg>(orgId, async (id, signal) => {
    const res = await orgFetch(`/orgs/organizations/${id}`, { signal });
    if (!res.ok) throw loadErrorFromStatus(res.status, await res.json().catch(() => undefined));
    return (await res.json()) as OrgRecordOrg;
  });
  const org = source.record;
  const archived = isArchiveLifecycleOrg(org);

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

  // After every read of the record. An archived org's summary read 404s by
  // design (read-only archived door, see `isArchiveLifecycleOrg`), and
  // OrgOverviewTab renders its own notice for it (sweep F6).
  useEffect(() => {
    if (!org || isArchiveLifecycleOrg(org)) return;
    void fetchSummary().then((next) => {
      if (next === undefined) return;
      setSummary(next);
      setSummaryFailed(next === null);
    });
  }, [org, fetchSummary]);

  // #9954: the header's primary contact (and the overview's contact count) come
  // from the summary, read once on load. A write on the Contacts tab re-reads
  // just the summary, and so does a site write on the Sites tab (#12294). A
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

  /**
   * #6850: a suspended or churned org's GET 404s, and it is not in `GET
   * /orgs/organizations` for partner scope either, so the store names it only
   * when it was read before the status changed. Without that row the report
   * history (#6771) is asked: it is an authorized read for exactly these orgs,
   * so a 200 there is proof that the org is readable read-only. Only a 403
   * there means that there is nothing to say; any other failure left the
   * question open, and says so.
   */
  const notFoundDetail = async (): Promise<NotFoundAnswer | null> => {
    if (!isOrgIdForHash(orgId)) return null; // names no organization
    const known = () => inactiveOrgRow(useOrgStore.getState().organizations, orgId) !== null;
    const card = { card: <InactiveOrgCard orgId={orgId} orgFetch={orgFetch} />, hasHeading: true };
    if (known()) return card;
    const failure = await orgFetch('/reports?limit=1')
      .then(async (res) => (res.ok ? 'readable' : loadErrorFromStatus(res.status, await res.json().catch(() => undefined))))
      .catch(loadErrorFromThrown);
    // The list may have named it in the meantime.
    if (failure === 'readable' || known()) return card;
    // An ended session: the auth redirect is on its way.
    if (failure === null) return { card: null };
    if (failure.kind === 'forbidden') return null;
    return {
      card: (
        <div className="space-y-4">
          <ErrorState
            testId="org-record-check-failed"
            kind={failure.kind === 'timeout' ? 'timeout' : 'error'}
            message={failure.message}
            onRetry={failure.retryable ? () => void source.reload() : undefined}
          />
          {!failure.retryable && (
            <a href={ORGS_HREF} className={STATE_BUTTON} data-testid="org-record-check-failed-home">
              {t('orgRecord.lifecycle.backToList')}
            </a>
          )}
        </div>
      ),
    };
  };

  // The partner's own billing country (#9024): the header leaves a matching
  // country off the address. Asked for only when there is a country to drop
  // and only by partner sessions (the route is partner-scope); any failure
  // just leaves the country on — the address is still correct, only noisier.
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

  // The layout's own tab rules, run here because the page keeps a `body`: an
  // archived organization's report history stands above the strip.
  const place = useRecordHash();
  const allTabs = useMemo(() => tabsInMode(mode), [mode]);
  const fullPartnerAccess = useFullPartnerAccess();
  // An archived organization's members cannot be managed: the routes answer 404 for it.
  const membersInReach = archived ? false : fullPartnerAccess;
  const tabs = useMemo(() => visibleTabs(permissions, mode, membersInReach), [permissions, mode, membersInReach]);
  const couldShow = useMemo(() => visibleTabs(permissions, mode, true), [permissions, mode]);
  const namedTab = tabFromHash(place.hash);
  const activeTab = useActiveRecordTab(place, {
    enabled: org !== null,
    // A link to a tab that only the partner access answer can still bring is not rewritten before that answer.
    settled: permissions !== undefined && (membersInReach !== undefined || !namedTab || tabs.includes(namedTab) === couldShow.includes(namedTab)),
    visibleIds: tabs,
    allIds: allTabs,
  });

  const handleWorkHere = (name: string) => {
    // Switch and STAY (#9019): the record's own URL, tab hash included. Every
    // read on this page is pinned to `orgId` (via `orgFetch`, or the tab's own
    // `orgId` override), so nothing here needs a remount — the store update
    // alone turns the button into the "Working here" state and drops the
    // mismatch line.
    const { pathname, search, hash } = window.location;
    void applyOrgSwitch(orgId, t('orgRecord.actions.workHereToast', { orgName: name }), `${pathname}${search}${hash}`);
  };

  // The header org switcher reads the global store: it gains or drops the org (#8371).
  const refreshStore = (after: string) =>
    useOrgStore
      .getState()
      .fetchOrganizations()
      .catch((err: unknown) => console.warn(`[OrganizationRecordPage] org store refresh failed after ${after}`, err));

  /**
   * The merge removes this organization, so the selection goes to the one it
   * was merged into, as in the organizations list. It moves before the store
   * reads again: the store would select its first one, which is another customer.
   */
  const leaveMergedOrg = (survivor: { id: string; name: string } | undefined) => {
    const store = useOrgStore.getState();
    if (store.currentOrgId === orgId) {
      if (survivor) {
        store.selectOrganization(survivor.id);
        showToast({ type: 'success', message: t('common:layout.org.toast.switched', { name: survivor.name }) });
      } else store.selectAllOrgs();
    }
    void refreshStore('merge');
  };

  const handleRestore = async () => {
    if (restoringRef.current) return;
    restoringRef.current = true;
    const orgName = org?.name ?? '';
    keepFocus();
    setRestoring(true);
    let unknown = false;
    try {
      const answer = await runAction<{ erasureWithdrawn?: boolean } | null>({
        request: () => orgFetch(`/orgs/organizations/${orgId}/restore`, { method: 'POST' }),
        errorFallback: t('orgRecord.archived.restoreError'),
        friendly: (code) => erasureRefusalText(code, orgName, t),
        suppressErrorToast: (status, code, body) => (unknown = isUnknownOutcome(status, code, body)),
      });
      const restored = t('orgRecord.archived.restored', { orgName });
      showToast(answer?.erasureWithdrawn
        ? { type: 'warning', message: `${restored} ${t('orgBoard.restore.erasureWithdrawnNote')}` }
        : { type: 'success', message: restored });
      await source.reload({ silent: true });
      await refreshStore('restore');
    } catch (err) {
      if (unknown) {
        showToast({ type: 'warning', message: t('orgRecord.archived.restoreNotKnown', { orgName }) });
        await source.reload({ silent: true });
        await refreshStore('restore');
      } else {
        handleActionError(err, t('orgRecord.archived.restoreError'));
      }
    } finally {
      restoringRef.current = false;
      setRestoring(false);
    }
  };

  const panel = (tab: OrgRecordTab, record: OrgRecordOrg): ReactNode => {
    switch (tab) {
      case 'overview':
        return (
          <OrgOverviewTab
            orgId={orgId}
            orgFetch={orgFetch}
            summary={summary}
            summaryFailed={summaryFailed}
            onReadSummaryAgain={() => void refreshSummary()}
            mode={mode}
            tabs={tabs}
            archived={archived}
            customFields={record.customFields}
          />
        );
      case 'contacts':
        return <ContactsCard orgId={orgId} onContactsChanged={() => void refreshSummary()} />;
      case 'sites':
        return <OrgSitesTab orgId={orgId} orgName={record.name} onSitesChanged={() => void refreshSummary()} />;
      case 'devices':
        return <OrgDevicesTab orgId={orgId} orgName={record.name} />;
      case 'tickets':
        return <OrgTicketsTab orgId={orgId} orgFetch={orgFetch} />;
      case 'billing':
        return <OrgBillingTab orgId={orgId} />;
      case 'service':
        return <OrgServiceTab orgId={orgId} orgFetch={orgFetch} />;
      case 'documents':
        return <OrgDocumentsTab orgId={orgId} orgName={record.name} orgFetch={orgFetch} />;
      case 'trust':
        return <TrustCenterTab orgId={orgId} orgFetch={orgFetch} />;
      case 'users':
        return <OrgUsersTab orgId={orgId} orgName={record.name} orgFetch={orgFetch} keepFocus={keepFocus} />;
      case 'activity':
        return <OrgActivityTab orgId={orgId} />;
    }
  };

  const recordTabs = tabs.map(
    (id): RecordTab<OrgRecordOrg> => ({
      id,
      label: t(/* i18n-dynamic */ `orgRecord.tabs.${id}`),
      icon: TAB_ICONS[id],
      permission: TAB_PERMISSION[id],
      render: (record) => panel(id, record),
    }),
  );

  const open = (kind: 'archive' | 'merge', record: OrgRecordOrg) => {
    keepFocus();
    setModal({ kind, org: { ...record, status: record.status as Organization['status'] } as Organization });
  };

  const statusLabel = (status: string): string => {
    const key = statusLabelKeys[status as Organization['status']];
    return key ? tSettings(/* i18n-dynamic */ key) : status;
  };

  return (
    <div ref={rootRef}>
      <RecordPage<OrgRecordOrg>
        {...source}
        kind="org"
        id={orgId}
        object={t('orgRecordPage.object')}
        home={{ href: ORGS_HREF, label: t('orgRecord.lifecycle.backToList') }}
        copy={{ forbidden: t('orgRecordPage.forbidden'), errorTitle: t('orgRecord.error.title') }}
        testId="org-record"
        context={(record) => ({ orgId: record.id, label: record.name })}
        breadcrumbs={(record) => [{ label: t('orgRecordPage.breadcrumb'), href: ORGS_HREF }, { label: record.name }]}
        notFoundDetail={notFoundDetail}
        activeTab={activeTab}
        onTabChange={place.openTab}
        header={(record, { can }) =>
          orgHeader(t, record, {
            summary,
            archived,
            mismatchedScopeOrgName: scopeOrgName,
            workingHere: scopeOrgId === orgId,
            partnerCountry,
            can,
            onWorkHere: () => handleWorkHere(record.name),
            onArchive: () => open('archive', record),
            onMerge: isPartnerScope ? () => open('merge', record) : undefined,
            onSendMessage: () => setSendMessageOpen(true),
            banner: archived && <ArchivedBanner restoring={restoring} onRestore={() => void handleRestore()} />,
          })
        }
        body={(record, ctx) => (
          <>
            {archived && <OrgReportHistory orgId={orgId} orgFetch={orgFetch} statusLabel={statusLabel(record.status)} />}
            <RecordTabs
              // The server answers a tab's reads differently once the org is archived or restored: the open tab reads again.
              key={archived ? 'archived' : 'live'}
              tabs={recordTabs}
              activeTab={activeTab}
              onTabChange={ctx.openTab}
              record={record}
              ctx={ctx}
              // The ids the strip had (`tab-<id>`).
              testIdPrefix=""
            />
          </>
        )}
      />
      {org && <SendMessageDialog open={sendMessageOpen} onClose={() => setSendMessageOpen(false)} targets={{ orgId }} />}
      {modal?.kind === 'archive' && (
        <ArchiveOrgModal
          org={modal.org}
          onClose={() => setModal(null)}
          onArchived={() => {
            void source.reload({ silent: true });
            void refreshStore('archive');
          }}
          onDoneClose={() => setModal(null)}
        />
      )}
      {modal?.kind === 'merge' && (
        <MergeOrgModal
          loserOrg={modal.org}
          orgs={allOrgs}
          onClose={() => setModal(null)}
          onMerged={(_loserId, survivorId) => leaveMergedOrg(allOrgs.find((o) => o.id === survivorId))}
          // It goes on on the server, so the list may have changed as well.
          onProgressUnknown={(merge) => leaveMergedOrg(merge.survivor)}
          onDoneClose={() => {
            setModal(null);
            void navigateTo(ORGS_HREF);
          }}
        />
      )}
    </div>
  );
}

function ArchivedBanner({ restoring, onRestore }: { restoring: boolean; onRestore: () => void }) {
  const { t } = useTranslation('organizations');
  return (
    <div
      data-testid="org-record-archived-banner"
      className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-sm"
    >
      <span>{t('orgRecord.archived.banner')}</span>
      <button
        type="button"
        data-testid="org-record-restore"
        // Not `disabled`, which would drop focus; `onRestore` takes no second press.
        aria-disabled={restoring || undefined}
        onClick={onRestore}
        className="inline-flex items-center rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-accent aria-disabled:opacity-60"
      >
        {t('orgRecord.actions.restore')}
      </button>
    </div>
  );
}
