import { useCallback, type ReactNode } from 'react';
import { usePageHistory } from '@/lib/usePageHistory';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { useHashState } from '@/lib/useHashState';
import { Network, Plug, ListChecks, ScrollText } from 'lucide-react';
import { OverflowTabs, type OverflowTab } from '@/components/shared/OverflowTabs';
import { PageHeader } from '@/components/shared/PageHeader';
import DnsSecurityIntegrationsTab from './DnsSecurityIntegrationsTab';
import DnsSecurityPoliciesTab from './DnsSecurityPoliciesTab';
import DnsSecurityEventsTab from './DnsSecurityEventsTab';
import DnsSecurityOverviewTab from './DnsSecurityOverviewTab';
import { DNS_TABS, type DnsTab } from './dnsView';

const ICONS: Record<DnsTab, ReactNode> = {
  overview: <Network className="h-4 w-4" />,
  integrations: <Plug className="h-4 w-4" />,
  policies: <ListChecks className="h-4 w-4" />,
  events: <ScrollText className="h-4 w-4" />,
};

export default function DnsSecurityPage() {
  usePageHistory();
  const { t } = useTranslation('security');
  const [activeTab, setActiveTab] = useHashState<DnsTab>('overview', (hash) => (parseHashGrammar(hash, DNS_TABS).tab ?? undefined) as DnsTab | undefined);

  // The period goes along to the other tab; the filters belong to the tab they were chosen on.
  const switchTab = useCallback((tab: DnsTab) => {
    const { range } = parseHashGrammar(window.location.hash, DNS_TABS).params;
    window.location.hash = writeHashKeys(`#${tab}`, { range: range ?? null }, DNS_TABS);
    setActiveTab(tab);
  }, [setActiveTab]);

  return (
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

      <div role="tabpanel">
        {activeTab === 'overview' && <DnsSecurityOverviewTab />}
        {activeTab === 'integrations' && <DnsSecurityIntegrationsTab />}
        {activeTab === 'policies' && <DnsSecurityPoliciesTab />}
        {activeTab === 'events' && <DnsSecurityEventsTab />}
      </div>
    </div>
  );
}
