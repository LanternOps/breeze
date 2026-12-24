import { useCallback, useEffect, useState } from "react";
import { ClipboardCheck, RefreshCw } from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { hasProbeLimitNotCollected } from "@/lib/complianceProbeLimit";
import { DeviceCell } from "../shared/list";
import { deviceDisplayLabel } from "../../lib/deviceDisplayLabel";
type ComplianceRow = {
  id: string;
  configItemName: string | null;
  deviceId: string;
  status: "compliant" | "non_compliant" | "pending" | "error" | string;
  details?: unknown;
  lastCheckedAt: string | null;
  updatedAt: string | null;
  deviceHostname: string | null;
  deviceDisplayName?: string | null;
};
type ComplianceOverall = {
  total: number;
  compliant: number;
  nonCompliant: number;
  unknown: number;
};
type ComplianceResponse = {
  data: ComplianceRow[];
  overall?: ComplianceOverall;
  pagination?: {
    page: number;
    limit: number;
    total: number;
  };
};
type ComplianceStatusTabProps = {
  policyId: string;
  timezone?: string;
  /**
   * The policy belongs to the MSP, not to one organization. The API has no
   * compliance status for such a policy, so the tab says so and asks nothing.
   */
  mspManaged?: boolean;
};
const STATUS_STYLES: Record<string, string> = {
  compliant: "bg-success/15 text-success border-success/30",
  non_compliant: "bg-destructive/15 text-destructive border-destructive/30",
  pending: "bg-warning/15 text-warning border-warning/30",
  error: "bg-destructive/15 text-destructive border-destructive/30",
};
const STATUS_LABELS: Record<string, string> = {
  compliant: "Compliant",
  non_compliant: "Non-compliant",
  pending: "Pending",
  error: "Error",
};
function formatTimestamp(value: string | null, timezone?: string): string {
  if (!value) return "—";
  return formatDateTime(value, { timeZone: timezone });
}
export default function ComplianceStatusTab({
  policyId,
  timezone,
  mspManaged = false,
}: ComplianceStatusTabProps) {
  useTranslation("policies");
  const [rows, setRows] = useState<ComplianceRow[]>([]);
  const [overall, setOverall] = useState<ComplianceOverall>();
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const fetchCompliance = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const response = await fetchWithAuth(`/policies/${policyId}/compliance`);
      if (!response.ok)
        throw new Error(
          i18n.t(
            "policies:configurationPolicies.complianceStatusTab.failedToLoadComplianceStatus",
          ),
        );
      const json = (await response.json()) as ComplianceResponse;
      setRows(Array.isArray(json?.data) ? json.data : []);
      setOverall(json?.overall);
      setTotal(
        json?.pagination?.total ??
          (Array.isArray(json?.data) ? json.data.length : 0),
      );
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load compliance status",
      );
    } finally {
      setLoading(false);
    }
  }, [policyId]);
  useEffect(() => {
    if (!mspManaged) fetchCompliance();
  }, [fetchCompliance, mspManaged]);
  if (mspManaged) {
    return (
      <div
        data-testid="compliance-status-unavailable"
        className="rounded-lg border bg-card p-6 shadow-xs"
      >
        <div className="flex items-center gap-2">
          <ClipboardCheck className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-lg font-semibold">
            {i18n.t(
              "policies:configurationPolicies.complianceStatusTab.complianceStatus",
            )}
          </h3>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          {i18n.t(
            "policies:configurationPolicies.complianceStatusTab.notAvailableForMspManagedPolicy",
          )}
        </p>
      </div>
    );
  }
  if (loading) {
    return (
      <div
        data-testid="compliance-status-loading"
        className="flex items-center justify-center rounded-lg border bg-card py-12 shadow-xs"
      >
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-3 text-sm text-muted-foreground">
            {i18n.t(
              "policies:configurationPolicies.complianceStatusTab.loadingComplianceStatus",
            )}
          </p>
        </div>
      </div>
    );
  }
  if (error) {
    return (
      <div
        data-testid="compliance-status-error"
        className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center"
      >
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={fetchCompliance}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {i18n.t("common:actions.retry")}
        </button>
      </div>
    );
  }
  return (
    <div data-testid="compliance-status-tab" className="space-y-4">
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ClipboardCheck className="h-4 w-4 text-muted-foreground" />
            <h3 className="text-lg font-semibold">
              {i18n.t(
                "policies:configurationPolicies.complianceStatusTab.complianceStatus",
              )}
            </h3>
          </div>
          <button
            type="button"
            onClick={fetchCompliance}
            className="flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {i18n.t("common:actions.refresh")}
          </button>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          {i18n.t(
            "policies:configurationPolicies.complianceStatusTab.perDeviceEvaluationOfThisPolicyS",
          )}
        </p>

        {overall && (
          <p
            data-testid="compliance-status-coverage"
            className="mt-1 text-xs text-muted-foreground"
          >
            {i18n.t(
              "policies:configurationPolicies.complianceStatusTab.coverageNote",
            )}
          </p>
        )}

        {overall && total > rows.length && (
          <p
            data-testid="compliance-status-partial"
            className="mt-3 text-xs text-warning"
          >
            {i18n.t(
              "policies:configurationPolicies.complianceStatusTab.summary",
              { shown: rows.length, total },
            )}
          </p>
        )}

        {overall && (
          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-md border bg-background px-4 py-3">
              <p className="text-xs text-muted-foreground">
                {i18n.t(
                  "policies:configurationPolicies.complianceStatusTab.total",
                )}
              </p>
              <p className="mt-1 text-xl font-semibold tabular-nums">
                {overall.total}
              </p>
            </div>
            <div className="rounded-md border bg-background px-4 py-3">
              <p className="text-xs text-muted-foreground">
                {i18n.t(
                  "policies:configurationPolicies.complianceStatusTab.compliant",
                )}
              </p>
              <p className="mt-1 text-xl font-semibold tabular-nums text-success">
                {overall.compliant}
              </p>
            </div>
            <div className="rounded-md border bg-background px-4 py-3">
              <p className="text-xs text-muted-foreground">
                {i18n.t(
                  "policies:configurationPolicies.complianceStatusTab.nonCompliant",
                )}
              </p>
              <p className="mt-1 text-xl font-semibold tabular-nums text-destructive">
                {overall.nonCompliant}
              </p>
            </div>
            <div className="rounded-md border bg-background px-4 py-3">
              <p className="text-xs text-muted-foreground">
                {i18n.t("common:states.unknown")}
              </p>
              <p className="mt-1 text-xl font-semibold tabular-nums text-muted-foreground">
                {overall.unknown}
              </p>
            </div>
          </div>
        )}
      </div>

      <div className="overflow-hidden rounded-lg border bg-card shadow-xs">
        <div className="max-h-[500px] overflow-auto">
          <table className="min-w-full divide-y">
            <thead className="bg-muted/40 sticky top-0">
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="px-4 py-3">{i18n.t("common:labels.device")}</th>
                <th className="px-4 py-3">
                  {i18n.t(
                    "policies:configurationPolicies.complianceStatusTab.check",
                  )}
                </th>
                <th className="px-4 py-3">{i18n.t("common:labels.status")}</th>
                <th className="px-4 py-3">
                  {i18n.t(
                    "policies:configurationPolicies.complianceStatusTab.lastChecked",
                  )}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {rows.length === 0 ? (
                <tr>
                  <td
                    colSpan={4}
                    data-testid="compliance-status-empty"
                    className="px-4 py-6 text-center text-sm text-muted-foreground"
                  >
                    {i18n.t(
                      "policies:configurationPolicies.complianceStatusTab.noComplianceResultsYetAssignThisPolicy",
                    )}
                  </td>
                </tr>
              ) : (
                rows.map((row) => {
                  const probeLimit = hasProbeLimitNotCollected(row.details);
                  return (
                  <tr
                    key={row.id}
                    data-testid="compliance-status-row"
                    className="text-sm hover:bg-muted/30"
                  >
                    <td className="px-4 py-3 font-medium">
                      <DeviceCell
                        device={{ id: row.deviceId, name: deviceDisplayLabel(row.deviceDisplayName, row.deviceHostname, row.deviceId), hostname: row.deviceHostname }}
                        showOrg={false}
                      />
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {row.configItemName ?? "—"}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {/* A probe-limit `pending` is not "not evaluated yet". */}
                        {probeLimit && row.status === "pending" ? null : (
                          <span
                            className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${STATUS_STYLES[row.status] ?? "bg-muted text-muted-foreground border-border"}`}
                          >
                            {STATUS_LABELS[row.status] ?? row.status}
                          </span>
                        )}
                        {probeLimit ? (
                          <span
                            data-testid="compliance-status-probe-limit"
                            title={i18n.t(
                              "policies:configurationPolicies.complianceStatusTab.notCollectedProbeLimitHint",
                            )}
                            className="inline-flex items-center rounded-full border border-dashed border-warning/50 bg-warning/10 px-2 py-0.5 text-xs font-medium text-warning"
                          >
                            {i18n.t(
                              "policies:configurationPolicies.complianceStatusTab.notCollectedProbeLimit",
                            )}
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap text-muted-foreground">
                      {formatTimestamp(
                        row.lastCheckedAt ?? row.updatedAt,
                        timezone,
                      )}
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
