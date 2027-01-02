import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, Lock } from "lucide-react";
import type { FilterCondition } from "@breeze/shared";
import "@/lib/i18n";
import { formatNumber, widthPercentClass } from "@/lib/utils";
import { useReadOrgId } from "@/hooks/useReadOrgId";
import { loadDeviceListCounts, toDeviceListQuery } from "../../lib/deviceList/deviceListClient";
import { claimSamePageHashClick } from "../../lib/samePageHashClick";
import ReadFailed from "../shared/ReadFailed";
import { StateRegion, useRead, type Read } from "../shared/states";
import { securityListHref } from "./securityListHref";

// The conditions of the Encryption page's own tiles (ENCRYPTION_TILES), which
// this page does not load: the test compares the two.
const isState = (value: string): FilterCondition => ({ field: "securityStatus.encryptionStatus", operator: "equals", value });
const CONDITIONS = {
  encrypted: isState("encrypted"),
  partial: isState("partial"),
  unencrypted: isState("unencrypted"),
  unknown: isState("unknown"),
  notReported: { field: "securityStatus.reported", operator: "equals", value: false },
} satisfies Record<string, FilterCondition>;
type State = keyof typeof CONDITIONS;
const STATES = Object.keys(CONDITIONS) as State[];
type Counts = Record<State, number>;

/** The states of the devices in view, whatever encrypts them: BitLocker, FileVault, LUKS or another. */
export function useEncryptionCounts(): Read<Counts> {
  const orgId = useReadOrgId();
  return useRead<Counts>(`security-overview-encryption|${orgId ?? ""}`, async (_key, signal) => {
    const query = toDeviceListQuery(
      { filter: null, search: "", sort: null, page: 1, pageSize: 25, cls: "agent" },
      orgId ? { scope: "org", orgId } : { scope: "all" },
      { include: [{ name: "securityStatus", args: {} }] },
    );
    const counts = STATES.map((key) => ({ key, filter: { operator: "AND" as const, conditions: [CONDITIONS[key]] } }));
    return (await loadDeviceListCounts({ query, counts }, signal)) as Counts;
  }, { keepOnFailure: () => true });
}

/** A card without its counts: they are on their way, or their read failed, which Retry makes again unless it was refused. Read out with the name of its card: several can fail at once. */
export function CountsMissing({ read, title }: { read: Read<unknown>; title: string }) {
  const { t } = useTranslation("security");
  if (!read.loading && read.error?.retryable) {
    return <ReadFailed message={<><span className="sr-only">{title}: </span>{t("securitySecurityDashboard.dataUnavailable")}</>} onRetry={read.reload} />;
  }
  return (
    <p className="text-xs text-muted-foreground" data-state-loading={read.loading ? "" : undefined}>
      {read.loading ? t("common:states.loading") : t("securitySecurityDashboard.dataUnavailable")}
    </p>
  );
}

export default function EncryptionOverviewCard({ read }: { read: Read<Counts> }) {
  const { t } = useTranslation("security");
  const counts = read.data;
  const labels = useMemo<Record<State, string>>(() => ({
    encrypted: t("securityEncryptionPage.encrypted"),
    partial: t("securityEncryptionPage.partial"),
    unencrypted: t("securityEncryptionPage.unencrypted"),
    unknown: t("securityEncryptionPage.unknown"),
    notReported: t("securityDeviceList.notReported"),
  }), [t]);
  const total = counts ? STATES.reduce((sum, state) => sum + counts[state], 0) : 0;
  const reporting = counts ? total - counts.notReported : 0;
  const percent = counts && reporting > 0 ? Math.round((counts.encrypted / reporting) * 100) : 0;
  return (
    <div data-testid="security-overview-encryption-card" className="rounded-lg border bg-card p-6 shadow-xs lg:col-span-4">
      <div className="flex items-start justify-between">
        <div>
          <p className="text-sm font-semibold">{t("securitySecurityDashboard.encryptionStatus")}</p>
          {counts && (
            <p className="text-xs text-muted-foreground">
              {t("securitySecurityDashboard.devicesReviewed", { count: reporting, countLabel: formatNumber(reporting) })}
            </p>
          )}
        </div>
        <div className="rounded-full border bg-muted/30 p-2.5">
          <Lock className="h-4 w-4 text-muted-foreground" />
        </div>
      </div>
      <StateRegion label={t("securitySecurityDashboard.encryptionStatus")} className="mt-4 space-y-3">
        {counts ? (
          <>
            {read.error && (
              <ReadFailed message={t("common:stateParts.error.refreshFailed")} onRetry={read.reload} retrying={read.loading} />
            )}
            {STATES.filter((state) => state === "encrypted" || state === "unencrypted" || counts[state] > 0).map((state) => (
              <a
                key={state}
                href={securityListHref("/security/encryption", CONDITIONS[state])}
                onClick={(event) => claimSamePageHashClick(event)}
                className="-mx-2 flex items-center justify-between rounded-md px-2 py-1 text-sm hover:bg-muted/50"
              >
                <span className="text-muted-foreground">{labels[state]}</span>{" "}
                <span className="inline-flex items-center gap-1 font-medium">
                  {formatNumber(counts[state])}
                  <ChevronRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                </span>
              </a>
            ))}
            <div
              role="progressbar"
              aria-label={t("securitySecurityDashboard.encryptedShare", { percent })}
              aria-valuenow={percent}
              className="h-2 w-full rounded-full bg-muted"
            >
              <div className={`h-2 rounded-full bg-violet-500 ${widthPercentClass(percent)}`} />
            </div>
          </>
        ) : (
          <CountsMissing read={read} title={t("securitySecurityDashboard.encryptionStatus")} />
        )}
      </StateRegion>
      <div className="mt-4 flex items-center justify-between text-xs">
        <span className="text-muted-foreground">{t("securitySecurityDashboard.diskProtection")}</span>
        <a href="/security/encryption" className="inline-flex items-center gap-1 text-primary hover:underline">
          {t("securitySecurityDashboard.viewDetails")}
          <ChevronRight className="h-3 w-3" />
        </a>
      </div>
    </div>
  );
}
