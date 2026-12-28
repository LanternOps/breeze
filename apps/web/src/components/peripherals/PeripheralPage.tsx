import { useCallback, type ReactNode } from "react";
import { ShieldCheck, Activity } from "lucide-react";
import PeripheralPoliciesList from "./PeripheralPoliciesList";
import PeripheralActivityLog from "./PeripheralActivityLog";
import { useTranslation } from "react-i18next";
import MaturityBadge from '../shared/MaturityBadge';
import { PageHeader } from '../shared/PageHeader';
import { OverflowTabs, type OverflowTab } from '../shared/OverflowTabs';
import { parseHashGrammar } from '../../lib/hashParams';
import { useHashState } from '../../lib/useHashState';
import { usePageHistory } from '../../lib/usePageHistory';
import { PERIPHERAL_TABS, type PeripheralTab } from './peripheralView';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';

const ICONS: Record<PeripheralTab, ReactNode> = {
  policies: <ShieldCheck className="h-4 w-4" />,
  activity: <Activity className="h-4 w-4" />,
};

export default function PeripheralPage() {
  usePageHistory();
  const { t } = useTranslation("peripherals");
  const [activeTab, setActiveTab] = useHashState<PeripheralTab>("policies", (hash) =>
    (parseHashGrammar(hash, PERIPHERAL_TABS).tab ?? undefined) as PeripheralTab | undefined);
  const switchTab = useCallback((id: string) => {
    window.location.hash = id;
    setActiveTab(id as PeripheralTab);
  }, [setActiveTab]);

  return (
    <div className="space-y-6">
      <PageHeader title={t("peripheralPage.title")} badge={<MaturityBadge feature="peripheral_control" />} />
      <OverflowTabs
        tabs={PERIPHERAL_TABS.map((id): OverflowTab => ({
          id,
          label: t(/* i18n-dynamic */ `peripheralPage.tabs.${id}`),
          icon: ICONS[id],
        }))}
        activeTab={activeTab}
        onTabChange={switchTab}
        testIdPrefix="peripheral-tab-"
      />
      <div role="tabpanel">
        {activeTab === "policies" && <PeripheralPoliciesList />}
        {activeTab === "activity" && <PeripheralActivityLog />}
      </div>
    </div>
  );
}
