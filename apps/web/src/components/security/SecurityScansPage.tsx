import { useCallback, useEffect } from "react";
import { ArrowLeft } from "lucide-react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { navigateTo } from "@/lib/navigation";
import { keepHashAcrossOrgSwitch } from "@/lib/orgSwitch";
import { replaceUrl } from "@/lib/replaceUrl";
import { useHashState } from "@/lib/useHashState";
import { usePageHistory } from "@/lib/usePageHistory";
import SecurityPageHeader from "./SecurityPageHeader";
import SecurityScanManager from "./SecurityScanManager";
import ThreatList from "./ThreatList";
import ThreatDetail from "./ThreatDetail";
import SweepsPanel from "./sweeps/SweepsPanel";
import {
  DEFAULT_SCANS_HASH_STATE,
  parseScansHash,
  scansHashAcrossOrgSwitch,
  type ScansHashState,
  type ScansTab,
  type ScansView,
  writeScansHash,
} from "./scansHash";
import { useThreatsTabLinks } from "./useThreatsTabLinks";

export default function SecurityScansPage() {
  usePageHistory();
  useThreatsTabLinks();
  const { t } = useTranslation("security");
  const [{ tab, group, threat, from, page, view }, setHashState] = useHashState<ScansHashState>(
    DEFAULT_SCANS_HASH_STATE,
    parseScansHash,
  );
  useEffect(() => keepHashAcrossOrgSwitch(() => scansHashAcrossOrgSwitch(window.location.hash)), []);

  // Over the address as it is: the threat list keeps its filter there, also while a threat or another tab is open.
  const writeState = useCallback(
    (next: ScansHashState, options?: { replace?: boolean }) => {
      const hash = writeScansHash(window.location.hash, next);
      if (options?.replace) replaceUrl(window.location.pathname + window.location.search + hash);
      else window.location.hash = hash;
      setHashState(next);
    },
    [setHashState],
  );

  const switchTab = useCallback(
    (next: ScansTab) => writeState({ tab: next, group: null }),
    [writeState],
  );

  const changeView = useCallback(
    (view: ScansView, options?: { replace?: boolean }) => writeState({ tab: "scans", group: null, view }, options),
    [writeState],
  );

  const selectGroup = useCallback(
    (groupId: string | null) => writeState({ tab: "sweeps", group: groupId }),
    [writeState],
  );

  const selectThreat = useCallback(
    (threatId: string) => writeState({ tab: "threats", group: null, threat: threatId, page }),
    [writeState, page],
  );

  const goToThreatsPage = useCallback(
    (next: number, options?: { replace?: boolean }) => writeState({ tab: "threats", group: null, page: next }, options),
    [writeState],
  );

  const closeThreat = () => {
    if (from) void navigateTo(`/security/vulnerabilities${from === "#" ? "" : from}`);
    else goToThreatsPage(page ?? 1);
  };

  return (
    <div className="space-y-6">
      <SecurityPageHeader
        title={t("securityScansPage.iocScans")}
        subtitle={t("securityScansPage.subtitle")}
      />

      <div className="inline-flex rounded-md border bg-muted/30 p-1 text-sm">
        <button
          type="button"
          data-print={tab === "scans" ? "keep" : undefined}
          data-testid="security-scans-tab-scans"
          onClick={() => switchTab("scans")}
          className={`rounded-md px-3 py-1 ${tab === "scans" ? "bg-background shadow-xs" : "text-muted-foreground"}`}
        >
          {t("securityScansPage.scansTab")}
        </button>
        <button
          type="button"
          data-print={tab === "threats" ? "keep" : undefined}
          data-testid="security-scans-tab-threats"
          onClick={() => switchTab("threats")}
          className={`rounded-md px-3 py-1 ${tab === "threats" ? "bg-background shadow-xs" : "text-muted-foreground"}`}
        >
          {t("securityScansPage.threatsTab")}
        </button>
        <button
          type="button"
          data-print={tab === "sweeps" ? "keep" : undefined}
          data-testid="security-scans-tab-sweeps"
          onClick={() => switchTab("sweeps")}
          className={`rounded-md px-3 py-1 ${tab === "sweeps" ? "bg-background shadow-xs" : "text-muted-foreground"}`}
        >
          {t("securityScansPage.sweepsTab")}
        </button>
      </div>

      {tab === "scans" ? (
        <div data-testid="security-scan-manager">
          <SecurityScanManager view={view} onViewChange={changeView} />
        </div>
      ) : tab === "sweeps" ? (
        <SweepsPanel group={group} onSelectGroup={selectGroup} />
      ) : threat ? (
        <div data-testid="security-threat-detail">
          <button
            type="button"
            data-testid="security-threat-detail-close"
            onClick={closeThreat}
            className="mb-4 inline-flex items-center gap-2 text-sm font-medium text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="h-4 w-4" />
            {t("securityScansPage.backToThreats")}
          </button>
          <ThreatDetail threatId={threat} />
        </div>
      ) : (
        <div data-testid="security-threat-list">
          <ThreatList
            onSelectThreat={selectThreat}
            page={page ?? 1}
            onPageChange={goToThreatsPage}
          />
        </div>
      )}
    </div>
  );
}
