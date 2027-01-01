import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { replaceUrl } from "@/lib/replaceUrl";
import { useHashState } from "@/lib/useHashState";
import { usePageHistory } from "@/lib/usePageHistory";
import { LoadingState } from "../shared/states";
import SecurityPageHeader from "./SecurityPageHeader";
import SecurityScanManager from "./SecurityScanManager";
import SweepsPanel from "./sweeps/SweepsPanel";
import {
  DEFAULT_SCANS_HASH_STATE,
  parseScansHash,
  type ScansHashState,
  type ScansTab,
  type ScansView,
  writeScansHash,
} from "./scansHash";
import { useMoveToThreats } from "./useMoveToThreats";

export default function SecurityScansPage() {
  usePageHistory();
  const place = useMoveToThreats("/security/scans");
  const { t } = useTranslation("security");
  const [{ tab, group, view }, setHashState] = useHashState<ScansHashState>(
    DEFAULT_SCANS_HASH_STATE,
    parseScansHash,
  );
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

  return (
    <div className="space-y-6">
      <SecurityPageHeader
        title={t("securityScansPage.iocScans")}
        subtitle={t("securityScansPage.subtitle")}
      />

      <div className="inline-flex rounded-md border bg-muted/30 p-1 text-sm">
        <button
          type="button"
          data-testid="security-scans-tab-scans"
          onClick={() => switchTab("scans")}
          className={`rounded-md px-3 py-1 ${tab === "scans" ? "bg-background shadow-xs" : "text-muted-foreground"}`}
        >
          {t("securityScansPage.scansTab")}
        </button>
        <button
          type="button"
          data-testid="security-scans-tab-sweeps"
          onClick={() => switchTab("sweeps")}
          className={`rounded-md px-3 py-1 ${tab === "sweeps" ? "bg-background shadow-xs" : "text-muted-foreground"}`}
        >
          {t("securityScansPage.sweepsTab")}
        </button>
      </div>

      {place !== "here" ? (
        <LoadingState layout="rows" testId="security-scans-settling" />
      ) : tab === "sweeps" ? (
        <SweepsPanel group={group} onSelectGroup={selectGroup} />
      ) : (
        <div data-testid="security-scan-manager">
          <SecurityScanManager view={view} onViewChange={changeView} />
        </div>
      )}
    </div>
  );
}
