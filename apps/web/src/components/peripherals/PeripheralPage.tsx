import { useCallback, type ReactNode } from "react";
import { ShieldCheck, Activity } from "lucide-react";
import PeripheralPoliciesList from "./PeripheralPoliciesList";
import PeripheralActivityLog from "./PeripheralActivityLog";
import { useTranslation } from "react-i18next";
import MaturityBadge from '../shared/MaturityBadge';
import { PageHeader } from '../shared/PageHeader';
import SiteLimitNotice from '../shared/SiteLimitNotice';
import { LoadingState } from '../shared/states';
import { OverflowTabs, type OverflowTab } from '../shared/OverflowTabs';
import { parseHashGrammar } from '../../lib/hashParams';
import { useHashState } from '../../lib/useHashState';
import { usePageHistory } from '../../lib/usePageHistory';
import { PERIPHERAL_TABS, useMayChangePolicy, type PeripheralTab } from './peripheralView';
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
  // Null until the address was read: a list drawn before that would write its own keys beside those of the other tab.
  const [tab, setActiveTab] = useHashState<PeripheralTab | null>(null, (hash) =>
    (parseHashGrammar(hash, PERIPHERAL_TABS).tab ?? "policies") as PeripheralTab);
  const activeTab = tab ?? "policies";
  const { siteLimited } = useMayChangePolicy();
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
      {siteLimited && <SiteLimitNotice about="peripheralPolicies" />}
      <div role="tabpanel">
        {tab === null && <LoadingState layout="rows" testId="peripherals-loading" label={t("peripheralPage.title")} />}
        {tab === "policies" && <PeripheralPoliciesList />}
        {tab === "activity" && <PeripheralActivityLog />}
      </div>
    </div>
  );
}
