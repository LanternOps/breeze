import { LoadErrorState } from "../shared/states/LoadErrorState";
import { loadErrorFromThrown, type LoadError } from "../shared/states/loadError";
import { readBody } from "../shared/states/useRead";
import { MissingValue } from "../shared/states/MissingValue";
import { ENTITY_LINK_CLASS } from "../shared/EntityLink";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ShieldCheck, RefreshCw } from "lucide-react";
import { useRecordFetch, useRecordOrgId } from "@/hooks/useRecordOrg";
import { orgPolicies } from "@/lib/siteLinks";
import { claimSamePageHashClick } from "@/lib/samePageHashClick";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { hasProbeLimitNotCollected } from "@/lib/complianceProbeLimit";
import "../../lib/i18n";
import { STICKY_TABLE_HEAD } from '@/components/shared/stickyTableHead';

type ComplianceRow = {
  id: string;
  policyId: string | null;
  configPolicyId: string | null;
  configItemName: string | null;
  deviceId: string;
  status: "compliant" | "non_compliant" | "pending" | "error" | string;
  details: unknown;
  lastCheckedAt: string | null;
  remediationAttempts?: number | null;
  updatedAt: string | null;
  deviceHostname?: string | null;
  deviceStatus?: string | null;
  deviceOsType?: string | null;
};

/** The policies, by the feature link that a row carries as its `configPolicyId`. Not every policy is in it. */
type RuleInfo = Record<string, Array<{ configPolicyId: string; configPolicyName: string }> | undefined>;

type DeviceComplianceTabProps = {
  deviceId: string;
  timezone?: string;
};

const STATUS_STYLES: Record<string, string> = {
  compliant: "bg-success/15 text-success-ink border-success/30",
  non_compliant: "bg-destructive/15 text-destructive-ink border-destructive/30",
  pending: "bg-warning/15 text-warning-ink border-warning/30",
  error: "bg-destructive/15 text-destructive-ink border-destructive/30",
};

function formatTimestamp(value: string | null, timezone?: string): string {
  if (!value) return "—";
  return formatDateTime(value, { timeZone: timezone });
}

export default function DeviceComplianceTab({
  deviceId,
  timezone,
}: DeviceComplianceTabProps) {
  const fetchWithAuth = useRecordFetch();
  const recordOrgId = useRecordOrgId();
  const { t } = useTranslation("devices");
  const [rows, setRows] = useState<ComplianceRow[]>([]);
  const [ruleInfo, setRuleInfo] = useState<RuleInfo>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);

  const fetchCompliance = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetchWithAuth(
        `/policies/compliance/device/${deviceId}`,
      );
      const json = await readBody<{ data?: ComplianceRow[]; ruleInfo?: RuleInfo }>(response);
      setRuleInfo(json?.ruleInfo ?? {});
      setRows(Array.isArray(json?.data) ? json.data : []);
    } catch (err) {
      setError(loadErrorFromThrown(err));
    } finally {
      setLoading(false);
    }
  }, [deviceId]);

  useEffect(() => {
    fetchCompliance();
  }, [fetchCompliance]);

  const sorted = useMemo(
    () =>
      [...rows].sort((a, b) => {
        // Surface non-compliant rows first, then by check name.
        const aBad =
          a.status === "non_compliant" || a.status === "error" ? 0 : 1;
        const bBad =
          b.status === "non_compliant" || b.status === "error" ? 0 : 1;
        if (aBad !== bBad) return aBad - bBad;
        return (a.configItemName ?? "").localeCompare(b.configItemName ?? "");
      }),
    [rows],
  );

  const nonCompliantCount = useMemo(
    () =>
      rows.filter((r) => r.status === "non_compliant" || r.status === "error")
        .length,
    [rows],
  );

  if (loading) {
    return (
      <div
        data-testid="device-compliance-loading"
        className="flex items-center justify-center rounded-lg border bg-card py-12 shadow-xs"
      >
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-3 text-sm text-muted-foreground">
            {t("deviceComplianceTab.loadingComplianceStatus")}
          </p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <LoadErrorState
        error={error}
        onRetry={() => void fetchCompliance()}
        title={t("deviceComplianceTab.failedToLoadComplianceStatus")}
        testId="device-compliance-error"
      />
    );
  }

  return (
    <div
      data-testid="device-compliance-tab"
      className="rounded-lg border bg-card p-6 shadow-xs"
    >
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-lg font-semibold">
            {t("deviceComplianceTab.configurationPolicyCompliance")}
          </h3>
          <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
            {rows.length}
          </span>
          {nonCompliantCount > 0 ? (
            <span className="rounded-full bg-destructive/15 px-2 py-0.5 text-xs font-medium text-destructive-ink">
              {nonCompliantCount} {t("deviceComplianceTab.failing")}{" "}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          onClick={fetchCompliance}
          className="flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {t("deviceComplianceTab.refresh")}{" "}
        </button>
      </div>
      <p className="mt-1 text-sm text-muted-foreground">
        {t("deviceComplianceTab.howThisDeviceFaresAcrossEvery")}{" "}
      </p>

      <div className="mt-4 overflow-hidden rounded-md border">
        <div className="max-h-[500px] overflow-auto">
          <table className="min-w-full divide-y">
            <thead className={STICKY_TABLE_HEAD}>
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="px-4 py-3">{t("deviceComplianceTab.check")}</th>
                <th className="px-4 py-3">{t("deviceComplianceTab.policy")}</th>
                <th className="px-4 py-3">{t("deviceComplianceTab.status")}</th>
                <th className="px-4 py-3">
                  {t("deviceComplianceTab.remediation")}
                </th>
                <th className="px-4 py-3">
                  {t("deviceComplianceTab.lastChecked")}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {sorted.length === 0 ? (
                <tr>
                  <td
                    colSpan={5}
                    data-testid="device-compliance-empty"
                    className="px-4 py-6 text-center text-sm text-muted-foreground"
                  >
                    <p>
                      {t(
                        "deviceComplianceTab.noComplianceResultsReportedAssignA",
                      )}
                    </p>
                    <a
                      href={(recordOrgId && orgPolicies(recordOrgId)) || "/configuration-policies"}
                      onClick={(event) => claimSamePageHashClick(event)}
                      className="mt-2 inline-block text-sm font-medium text-primary hover:underline"
                    >
                      {t("deviceComplianceTab.assignPolicy")}
                    </a>
                  </td>
                </tr>
              ) : (
                sorted.map((row) => {
                  const policy = row.configPolicyId ? ruleInfo[row.configPolicyId]?.[0] : undefined;
                  const probeLimit = hasProbeLimitNotCollected(row.details);
                  return (
                  <tr
                    key={row.id}
                    data-testid="device-compliance-row"
                    className="text-sm hover:bg-muted/30"
                  >
                    <td className="px-4 py-3 font-medium">
                      {row.configItemName ?? t("recordWords.compliance.rule")}
                    </td>
                    <td className="px-4 py-3">
                      {policy?.configPolicyName ? (
                        <a href={`/configuration-policies/${policy.configPolicyId}`} className={ENTITY_LINK_CLASS}>
                          {policy.configPolicyName}
                        </a>
                      ) : (
                        <MissingValue reason="unknown" hint={t("deviceComplianceTab.policyNotNamed")} />
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {/* A probe-limit `pending` is not "not evaluated yet". */}
                        {probeLimit && row.status === "pending" ? null : (
                          <span
                            className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${
                              STATUS_STYLES[row.status] ??
                              "bg-muted text-muted-foreground border-border"
                            }`}
                          >
                            {t(/* i18n-dynamic */ `recordWords.compliance.${row.status}`, { defaultValue: row.status })}
                          </span>
                        )}
                        {probeLimit ? (
                          <span
                            data-testid="device-compliance-probe-limit"
                            title={t("deviceComplianceTab.notCollectedProbeLimitHint")}
                            className="inline-flex items-center rounded-full border border-dashed border-warning/50 bg-warning/10 px-2 py-0.5 text-xs font-medium text-warning-ink"
                          >
                            {t("deviceComplianceTab.notCollectedProbeLimit")}
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td className="px-4 py-3 tabular-nums text-muted-foreground">
                      {typeof row.remediationAttempts === "number" &&
                      row.remediationAttempts > 0
                        ? `${row.remediationAttempts} attempt${row.remediationAttempts === 1 ? "" : t("deviceComplianceTab.s")}`
                        : t("deviceComplianceTab.text")}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap text-muted-foreground">
                      {formatTimestamp(row.lastCheckedAt, timezone)}
                    </td>
                  </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
