import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { AlertCircle, FileText, LayoutDashboard, MapPin, Monitor, ShieldAlert } from 'lucide-react';
import { OverflowTabs, overflowPanelId, overflowTabId, type OverflowTab } from '@/components/shared/OverflowTabs';
import SendMessageDialog from '@/components/endpointMessages/SendMessageDialog';
import { usePageItemName } from '@/components/layout/usePageItemName';
import { isOrgIdForHash } from '@/components/devices/orgIdShape';
import { useRecordPageContext } from '@/hooks/useRecordPageContext';
import { useJwtClaims } from '@/lib/authScope';
import { usePermissions } from '@/lib/permissions';
import { useHashState } from '@/lib/useHashState';
import { fetchWithAuth } from '@/stores/auth';
import SiteDetailsTab from './SiteDetailsTab';
import SiteDevicesTab, { type SiteRecordSite } from './SiteDevicesTab';
import SiteOverviewTab from './SiteOverviewTab';
import SitePoliciesTab from './SitePoliciesTab';
import SiteRecordHeader from './SiteRecordHeader';
import { useSiteDraft } from './useSiteDraft';
import { tabFromHash, visibleTabs, type SiteRecordTab } from './siteRecordTabs';

type LoadState =
  | { kind: 'loading' }
  | { kind: 'loaded'; site: SiteRecordSite }
  | { kind: 'forbidden' }
  | { kind: 'not-found' }
  | { kind: 'error' };

const TAB_ICONS: Record<SiteRecordTab, React.ReactNode> = {
  overview: <LayoutDashboard className="h-4 w-4" />,
  devices: <Monitor className="h-4 w-4" />,
  policies: <FileText className="h-4 w-4" />,
  details: <MapPin className="h-4 w-4" />,
};

const TAB_LABEL_KEYS: Record<SiteRecordTab, string> = {
  overview: 'siteRecord.tabs.overview',
  devices: 'siteDetailPage.tabs.devices',
  policies: 'siteDetailPage.tabs.policies',
  details: 'siteDetailPage.tabs.details',
};

/**
 * The site record (#14515): header, `OverflowTabs`, Overview first.
 *
 * The site is read by its id, never through the header's organization, so a
 * record opened from a link renders whatever the switcher says. The states are
 * told apart by HTTP status, not by message: 403 (outside the organization or
 * the site allowlist, an empty allowlist included) is its own card, as is 404
 * and a malformed id; any other failure is a retryable error.
 */
export default function SiteRecordPage({ siteId }: { siteId: string }) {
  const { t } = useTranslation('settings');
  const { permissions, can } = usePermissions();
  const claims = useJwtClaims();

  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [sendMessageOpen, setSendMessageOpen] = useState(false);

  const site = state.kind === 'loaded' ? state.site : null;
  usePageItemName(site?.name);
  useRecordPageContext(site ? { kind: 'site', id: site.id, orgId: site.orgId, label: site.name } : null);

  // The Details draft lives here, not in the tab, so it survives a tab switch (rule 14).
  const siteDraft = useSiteDraft(site);

  const loadSite = useCallback(async () => {
    if (!isOrgIdForHash(siteId)) {
      setState({ kind: 'not-found' });
      return;
    }
    setState({ kind: 'loading' });
    try {
      const res = await fetchWithAuth(`/orgs/sites/${siteId}`);
      if (res.status === 403) return setState({ kind: 'forbidden' });
      if (res.status === 404) return setState({ kind: 'not-found' });
      if (!res.ok) return setState({ kind: 'error' });
      setState({ kind: 'loaded', site: (await res.json()) as SiteRecordSite });
    } catch (err) {
      console.error('[SiteRecordPage] site load failed', err);
      setState({ kind: 'error' });
    }
  }, [siteId]);

  useEffect(() => {
    void loadSite();
  }, [loadSite]);

  const tabs = useMemo(() => visibleTabs(permissions), [permissions]);
  const [activeTab, setActiveTab] = useHashState<SiteRecordTab>('overview', tabFromHash);
  // A tab can disappear under the user (grants resolve late): fall back to Overview.
  const effectiveTab = tabs.includes(activeTab) ? activeTab : 'overview';

  const switchTab = (id: string) => {
    const tab = tabFromHash(id);
    if (!tab) return;
    window.location.hash = tab;
    setActiveTab(tab);
  };

  if (state.kind === 'loading') {
    return (
      <div data-testid="site-record-loading" className="space-y-4" aria-busy="true">
        <span className="sr-only">{t('siteDetailPage.loading')}</span>
        <div className="h-8 w-64 animate-pulse rounded bg-muted" />
        <div className="h-9 w-96 max-w-full animate-pulse rounded bg-muted" />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-20 animate-pulse rounded-lg bg-muted" />
          ))}
        </div>
      </div>
    );
  }

  if (state.kind === 'forbidden') {
    return (
      <Centered
        testId="site-record-forbidden"
        icon={<ShieldAlert className="h-7 w-7" aria-hidden="true" />}
        title={t('siteRecord.states.forbiddenTitle')}
        description={t('siteRecord.states.forbiddenDescription')}
        actionLabel={t('siteDetailPage.backToSites')}
        actionHref="/settings/sites"
      />
    );
  }

  if (state.kind === 'not-found') {
    return (
      <Centered
        testId="site-record-not-found"
        icon={<MapPin className="h-7 w-7" aria-hidden="true" />}
        title={t('siteRecord.states.notFoundTitle')}
        description={t('siteRecord.states.notFoundDescription')}
        actionLabel={t('siteDetailPage.backToSites')}
        actionHref="/settings/sites"
      />
    );
  }

  if (state.kind === 'error') {
    return (
      <Centered
        testId="site-record-error"
        icon={<AlertCircle className="h-7 w-7" aria-hidden="true" />}
        title={t('siteRecord.states.errorTitle')}
        description={t('siteRecord.states.errorDescription')}
        actionLabel={t('common:actions.retry')}
        onAction={() => void loadSite()}
      />
    );
  }

  const loaded = state.site;
  const isPartnerScope = claims.status === 'resolved' && claims.claims.scope !== 'organization';
  const overflowTabs: OverflowTab[] = tabs.map((tab) => ({
    id: tab,
    label: t(/* i18n-dynamic */ TAB_LABEL_KEYS[tab]),
    icon: TAB_ICONS[tab],
  }));

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      <SiteRecordHeader
        site={loaded}
        onEdit={() => switchTab('details')}
        onSendMessage={() => setSendMessageOpen(true)}
        onOpenDetails={() => switchTab('details')}
        saveStatus={
          // A pending edit shows on every tab; "Saved at" only while Details is selected.
          siteDraft.hasUnsavedChanges
            ? { unsaved: true, label: t('siteDetailPage.saveStatus.unsaved') }
            : effectiveTab === 'details' && siteDraft.lastSavedAt
              ? { unsaved: false, label: t('siteDetailPage.saveStatus.savedAt', { time: siteDraft.lastSavedAt }) }
              : null
        }
      />
      <SendMessageDialog open={sendMessageOpen} onClose={() => setSendMessageOpen(false)} targets={{ siteIds: [loaded.id] }} />

      <OverflowTabs tabs={overflowTabs} activeTab={effectiveTab} onTabChange={switchTab} />

      <div role="tabpanel" id={overflowPanelId(effectiveTab)} aria-labelledby={overflowTabId(effectiveTab)} tabIndex={-1}>
        {effectiveTab === 'overview' && <SiteOverviewTab site={loaded} />}
        {effectiveTab === 'devices' && <SiteDevicesTab site={loaded} />}
        {effectiveTab === 'policies' && <SitePoliciesTab site={loaded} />}
        {effectiveTab === 'details' && (
          <SiteDetailsTab
            site={loaded}
            canWrite={can('sites', 'write')}
            isPartnerScope={isPartnerScope}
            draft={siteDraft.draft}
            onFieldChange={siteDraft.setField}
            onSaved={(next, savedAt) => {
              setState({ kind: 'loaded', site: next });
              siteDraft.markSaved(next, savedAt);
            }}
          />
        )}
      </div>
    </div>
  );
}

function Centered({
  testId,
  icon,
  title,
  description,
  actionLabel,
  actionHref,
  onAction,
}: {
  testId: string;
  icon: React.ReactNode;
  title: string;
  description: string;
  actionLabel: string;
  actionHref?: string;
  onAction?: () => void;
}) {
  const buttonClass = 'mt-4 inline-flex items-center rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-accent';
  return (
    <div data-testid={testId} className="mx-auto max-w-md rounded-lg border border-dashed px-5 py-12 text-center">
      <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
        {icon}
      </div>
      <h1 className="mt-3 text-lg font-semibold">{title}</h1>
      <p className="mt-1 text-sm text-muted-foreground">{description}</p>
      {actionHref ? (
        <a className={buttonClass} href={actionHref} data-testid={`${testId}-action`}>
          {actionLabel}
        </a>
      ) : (
        <button type="button" className={buttonClass} onClick={onAction} data-testid={`${testId}-action`}>
          {actionLabel}
        </button>
      )}
    </div>
  );
}
