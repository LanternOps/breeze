import type { ReactNode } from 'react';
import { usePageHistory } from '@/lib/usePageHistory';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { usePermissions } from '@/lib/permissions';
import { useSiteLimit } from '@/lib/siteLimit';
import { useHashState } from '@/lib/useHashState';
import { Network, Plug, ListChecks, ScrollText } from 'lucide-react';
import { OverflowTabs, type OverflowTab } from '@/components/shared/OverflowTabs';
import { PageHeader } from '@/components/shared/PageHeader';
import SiteLimitNotice from '@/components/shared/SiteLimitNotice';
import DnsSecurityIntegrationsTab from './DnsSecurityIntegrationsTab';
import DnsSecurityPoliciesTab from './DnsSecurityPoliciesTab';
import DnsSecurityEventsTab from './DnsSecurityEventsTab';
import DnsSecurityOverviewTab from './DnsSecurityOverviewTab';
import { UnsavedFormsContext, useUnsavedForms } from '../settings/unsavedForms';
import { DNS_TABS, type DnsTab } from './dnsView';

const ICONS: Record<DnsTab, ReactNode> = {
  overview: <Network className="h-4 w-4" />,
  integrations: <Plug className="h-4 w-4" />,
  policies: <ListChecks className="h-4 w-4" />,
  events: <ScrollText className="h-4 w-4" />,
};

const tabOf = (hash: string) => (parseHashGrammar(hash, DNS_TABS).tab ?? 'overview') as DnsTab;

export default function DnsSecurityPage() {
  usePageHistory();
  const { t } = useTranslation('security');
  const [activeTab, setActiveTab] = useHashState<DnsTab>('overview', (hash) => (parseHashGrammar(hash, DNS_TABS).tab ?? undefined) as DnsTab | undefined);

  const mayWrite = usePermissions().can('organizations', 'write');
  const siteLimited = useSiteLimit() === 'limited' && mayWrite;

  // Domains that were typed into a policy ask before another tab drops them.
  const { register, leaveView, leaveViewDialog } = useUnsavedForms({ view: activeTab, viewOf: tabOf });

  // The period goes along to the other tab; the filters belong to the tab they were chosen on.
  const switchTab = (tab: DnsTab) => {
    if (tab === activeTab) return;
    leaveView(() => {
      const { range } = parseHashGrammar(window.location.hash, DNS_TABS).params;
      window.location.hash = writeHashKeys(`#${tab}`, { range: range ?? null }, DNS_TABS);
      setActiveTab(tab);
    });
  };

  return (
    <UnsavedFormsContext.Provider value={register}>
    <div className="space-y-6">
      <PageHeader title={t('dnsSecurityDnsSecurityPage.title')} description={t('dnsSecurityDnsSecurityPage.description')} />

      <OverflowTabs
        tabs={DNS_TABS.map((id): OverflowTab => ({
          id,
          label: t(/* i18n-dynamic */ `dnsSecurityDnsSecurityPage.tabs.${id}`),
          icon: ICONS[id],
        }))}
        activeTab={activeTab}
        onTabChange={(id) => switchTab(id as DnsTab)}
        testIdPrefix="dns-security-tab-"
      />

      {/* The overview has nothing to change. */}
      {siteLimited && activeTab !== 'overview' && <SiteLimitNotice about="dnsSecurity" />}
      <div role="tabpanel">
        {activeTab === 'overview' && <DnsSecurityOverviewTab />}
        {activeTab === 'integrations' && <DnsSecurityIntegrationsTab />}
        {activeTab === 'policies' && <DnsSecurityPoliciesTab />}
        {activeTab === 'events' && <DnsSecurityEventsTab />}
      </div>
    </div>
    {leaveViewDialog}
    </UnsavedFormsContext.Provider>
  );
}
