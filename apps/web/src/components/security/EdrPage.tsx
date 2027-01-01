import { useEffect, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Activity, Shield, ShieldAlert } from "lucide-react";
import "@/lib/i18n";
import { fetchEdrStatus, type EdrStatusSummary } from "@/lib/edrProviders";
import { parseHashGrammar } from "@/lib/hashParams";
import { replaceUrl, seedRouterHistoryState } from "@/lib/replaceUrl";
import { useHashState } from "@/lib/useHashState";
import { usePageHistory } from "@/lib/usePageHistory";
import { useOrgStore } from "@/stores/orgStore";
import MaturityBadge from "../shared/MaturityBadge";
import { OverflowTabs } from "../shared/OverflowTabs";
import { PageHeader } from "../shared/PageHeader";
import ReadFailed from "../shared/ReadFailed";
import { AccessDenied, LoadingState, useRead } from "../shared/states";
import HuntressIncidentList from "./HuntressIncidentList";
import OtherEdrDetectionList from "./OtherEdrDetectionList";
import S1ThreatList from "./S1ThreatList";
import { EDR_TABS, type EdrTab } from "./edr/edrFilter";
import { useS1Quarantine } from "./edr/useS1Quarantine";

export default function EdrPage() {
  usePageHistory();
  const { t } = useTranslation(["security", "common"]);
  const orgId = useOrgStore((s) => s.currentOrgId);
  // `#<tab>`, and after it the filters of the tab (`useEdrList`).
  const [hashTab, setHashTab] = useHashState<EdrTab>(
    "sentinelone",
    (hash) => (parseHashGrammar(hash, EDR_TABS).tab as EdrTab | null) ?? undefined,
  );
  // The other providers have a tab only when there is one.
  const quarantine = useS1Quarantine();
  const status = useRead<EdrStatusSummary>(`edr-status/${orgId ?? "all"}`, () => fetchEdrStatus(), { keepOnFailure: () => true });
  const providers = status.data?.providers ?? [];
  const hasOther = providers.length > 0;
  // Who may not read it has no such tab, and is told so by a link to it alone. Any other
  // failure is said on every tab: it does not mean that there is none.
  const denied = status.error?.kind === "forbidden";
  const failed = status.error !== null && !denied;
  const wantsOther = hashTab === "other-edr" && !hasOther;
  const noSuchTab = wantsOther && !status.loading && status.error === null;
  // The filters after `#other-edr` are of that tab: the first one opens without them.
  useEffect(() => {
    if (!noSuchTab) return;
    replaceUrl(`${window.location.pathname}${window.location.search}`);
    setHashTab("sentinelone");
  }, [noSuchTab, setHashTab]);

  const switchTab = (next: string) => {
    if (next === hashTab) return;
    window.location.hash = next;
    seedRouterHistoryState();
    setHashTab(next as EdrTab);
  };

  const sameProvider = new Set(providers.map((p) => p.provider)).size === 1;
  const tabs = [
    { id: "sentinelone", label: t("securityEdrPage.sentineloneThreats"), icon: <ShieldAlert className="h-4 w-4" /> },
    { id: "huntress", label: t("securityEdrPage.huntressIncidents"), icon: <Activity className="h-4 w-4" /> },
    ...(hasOther ? [{ id: "other-edr", label: sameProvider ? providers[0]!.label : t("securityOtherEdr.tabLabel"), icon: <Shield className="h-4 w-4" /> }] : []),
  ];

  // Another organization's list starts anew: no tick, question or open finding of the former one stays.
  const listKey = orgId ?? "all";
  let list: ReactNode;
  if (hashTab === "huntress") list = <HuntressIncidentList key={listKey} />;
  else if (hashTab === "sentinelone") list = <S1ThreatList key={listKey} quarantine={quarantine} />;
  else if (status.data && hasOther) list = <OtherEdrDetectionList key={listKey} status={status.data} onRefresh={status.reload} />;
  else if (denied) list = <AccessDenied testId="edr-other-denied" />;
  // The notice above says why there is nothing.
  else list = failed ? null : <LoadingState layout="rows" testId="edr-other-loading" />;

  return (
    <div className="space-y-6">
      <PageHeader
        title={t("securityEdrPage.endpointDetectionAndAmpResponse")}
        badge={<MaturityBadge feature="edr_framework" />}
        description={t("securityEdrPage.description")}
        actions={
          <a href="/security/scans" data-testid="edr-ioc-scans-link" className="text-sm font-medium text-primary hover:underline">
            {t("securityEdrPage.iocScansLink")}
          </a>
        }
      />
      <OverflowTabs tabs={tabs} activeTab={hashTab} onTabChange={switchTab} testIdPrefix="edr-tab-" mobileMode="scroll" ariaLabel={t("securityEdrPage.endpointDetectionAndAmpResponse")} />
      {failed && (
        <ReadFailed
          variant="warning"
          message={t("securityOtherEdr.statusError")}
          onRetry={status.reload}
          retrying={status.loading}
          testId="edr-other-status-error"
          retryTestId="edr-other-status-retry"
        />
      )}
      {quarantine.notice}
      {list}
      {quarantine.dialog}
    </div>
  );
}
