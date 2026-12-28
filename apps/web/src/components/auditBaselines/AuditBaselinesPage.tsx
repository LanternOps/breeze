import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { usePageHistory } from '@/lib/usePageHistory';
import '@/lib/i18n';
import { BarChart3, ListChecks, ShieldCheck } from 'lucide-react';
import { parseHashGrammar } from '@/lib/hashParams';
import { keepHashAcrossOrgSwitch } from '@/lib/orgSwitch';
import { useHashState } from '@/lib/useHashState';
import { OverflowTabs, type OverflowTab } from '@/components/shared/OverflowTabs';
import { PageHeader } from '@/components/shared/PageHeader';
import ComplianceDashboard from './ComplianceDashboard';
import BaselineList from './BaselineList';
import BaselineApplyTab from './BaselineApplyTab';
import { baselineHashAcrossOrgSwitch, BASELINE_TABS, type BaselineTab } from './baselineListView';

const tabs = [
  { id: 'dashboard', labelKey: 'dashboard', icon: BarChart3 },
  { id: 'baselines', labelKey: 'baselines', icon: ListChecks },
  { id: 'approvals', labelKey: 'approvals', icon: ShieldCheck },
] as const satisfies readonly { id: BaselineTab; labelKey: string; icon: unknown }[];

export default function AuditBaselinesPage() {
  usePageHistory();
  const { t } = useTranslation('security');
  // SSR-safe hash tab (#2421): starts at the default, adopts the hash post-mount.
  // What narrows the list of a tab stands after it (`#baselines&q=l1`).
  const [activeTab, setActiveTab] = useHashState<BaselineTab>(
    'dashboard',
    (hash) => BASELINE_TABS.find((tab) => tab === parseHashGrammar(hash, BASELINE_TABS).tab),
  );

  // The tab and what narrows and orders its list stay when the header switches the organization.
  useEffect(() => keepHashAcrossOrgSwitch(() => baselineHashAcrossOrgSwitch(window.location.hash)), []);

  const handleTabChange = (id: BaselineTab) => {
    setActiveTab(id);
    window.location.hash = id;
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('auditBaselinesAuditBaselinesPage.title')}
        description={t('auditBaselinesAuditBaselinesPage.description')}
      />

      <OverflowTabs
        tabs={tabs.map((tab): OverflowTab => ({
          id: tab.id,
          label: t(/* i18n-dynamic */ `auditBaselinesAuditBaselinesPage.tabs.${tab.labelKey}`),
          icon: <tab.icon className="h-4 w-4" />,
        }))}
        activeTab={activeTab}
        onTabChange={(id) => handleTabChange(id as BaselineTab)}
        testIdPrefix="audit-baselines-tab-"
      />

      {activeTab === 'dashboard' && <ComplianceDashboard />}
      {activeTab === 'baselines' && <BaselineList />}
      {activeTab === 'approvals' && <BaselineApplyTab mode="approvals-only" />}
    </div>
  );
}
