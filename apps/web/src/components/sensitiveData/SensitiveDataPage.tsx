import '@/lib/i18n';
import { usePageHistory } from '@/lib/usePageHistory';
import { useEffect, type ReactNode } from 'react';
import { useHashState } from '@/lib/useHashState';
import { keepHashAcrossOrgSwitch } from '@/lib/orgSwitch';
import { LayoutDashboard, ListChecks, ScanSearch, ShieldCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import DashboardTab from './DashboardTab';
import FindingsTab from './FindingsTab';
import ScansTab from './ScansTab';
import PoliciesTab from './PoliciesTab';
import { PageHeader } from '../shared/PageHeader';
import { OverflowTabs, overflowPanelId, overflowTabId } from '../shared/OverflowTabs';
import { tabOf, type SensitiveTab } from './sensitiveDataView';
import { UnsavedFormsContext, useUnsavedForms } from '../settings/unsavedForms';

const TEST_ID = 'sensitive-data-tab-';
const TABS: { id: SensitiveTab; icon: ReactNode }[] = [
  { id: 'dashboard', icon: <LayoutDashboard className="h-4 w-4" /> },
  { id: 'findings', icon: <ListChecks className="h-4 w-4" /> },
  { id: 'scans', icon: <ScanSearch className="h-4 w-4" /> },
  { id: 'policies', icon: <ShieldCheck className="h-4 w-4" /> },
];

export default function SensitiveDataPage() {
  usePageHistory();
  const { t } = useTranslation('security');
  // SSR-safe hash tab (#2421): starts at the default, adopts the hash post-mount.
  const [activeTab, setActiveTab] = useHashState<SensitiveTab>('dashboard', (hash) => tabOf(hash) ?? undefined);

  // #10083: a header org switch re-renders this page in place. The tab means the
  // same thing in every org, so keep it, read at switch time; filters and an open
  // scan belong to the organization that was left.
  useEffect(() => keepHashAcrossOrgSwitch(() => tabOf(window.location.hash)), []);

  // A policy that is being written, or devices chosen for a scan, ask before another tab drops them.
  const { register, leaveView, leaveViewDialog } = useUnsavedForms({ view: activeTab, viewOf: (hash) => tabOf(hash) ?? 'dashboard' });
  const switchTab = (tab: string) => {
    if (tab === activeTab) return;
    leaveView(() => {
      window.location.hash = tab;
      setActiveTab(tab as SensitiveTab);
    });
  };

  return (
    <UnsavedFormsContext.Provider value={register}>
    <div className="space-y-6">
      <PageHeader title={t('sensitiveDataSensitiveDataPage.heading')} />
      <OverflowTabs
        tabs={TABS.map(({ id, icon }) => ({ id, label: t(/* i18n-dynamic */ `sensitiveDataSensitiveDataPage.tabs.${id}`), icon }))}
        activeTab={activeTab}
        onTabChange={switchTab}
        testIdPrefix={TEST_ID}
      />

      <div role="tabpanel" id={overflowPanelId(activeTab, TEST_ID)} aria-labelledby={overflowTabId(activeTab, TEST_ID)}>
        {activeTab === 'dashboard' && <DashboardTab />}
        {activeTab === 'findings' && <FindingsTab />}
        {activeTab === 'scans' && <ScansTab />}
        {activeTab === 'policies' && <PoliciesTab />}
      </div>
    </div>
    {leaveViewDialog}
    </UnsavedFormsContext.Provider>
  );
}
