import { useCallback, useEffect, useState } from "react";
import { Loader2, ShieldAlert } from "lucide-react";
import { formatDateTime as formatUserDateTime } from "@/lib/dateTimeFormat";
import { usePermissions } from "@/lib/permissions";
import { fetchS1DeviceActive, isolateDevice } from "../../lib/edr";
import { handleActionError } from "../../lib/runAction";
import { useTranslation } from "react-i18next";
import "../../lib/i18n";
import DeviceEdrGenericSection from "./DeviceEdrGenericSection";
import SecurityAgentCoverageStateBadge from "../security/SecurityAgentCoverageStateBadge";
import SecurityAgentCoverageSetupLink from "../security/SecurityAgentCoverageSetupLink";
import {
  coverageReasonLabel,
  fetchSecurityAgentCoverage,
  vendorLabel,
  type CoverageRow,
} from "../../lib/securityAgentCoverage";

function fmt(value: string | null, timezone?: string): string {
  if (!value) return "-";
  const d = new Date(value);
  return Number.isNaN(d.getTime())
    ? "-"
    : formatUserDateTime(d, timezone ? { timeZone: timezone } : undefined);
}

type Props = {
  deviceId: string;
  orgId: string;
  timezone?: string;
  /** Counts the actions that the tab's threat list sent. */
  threatActionsSent?: number;
};

export default function DeviceEdrPanel({ deviceId, orgId, timezone, threatActionsSent }: Props) {
  const { t } = useTranslation("devices");
  const { t: tSecurity } = useTranslation("security");
  const [coverageRows, setCoverageRows] = useState<CoverageRow[]>([]);
  const [confirmAction, setConfirmAction] = useState<
    null | "isolate" | "unisolate"
  >(null);
  const [isolating, setIsolating] = useState(false);
  // The legacy isolate buttons call the SentinelOne routes: shown only for a
  // device covered by an ACTIVE SentinelOne integration (#12789).
  const [s1Active, setS1Active] = useState(false);
  const [s1StatusUnknown, setS1StatusUnknown] = useState(false);
  // Grants that are not known yet hide nothing; the route asks for this one.
  const { permissions, can } = usePermissions();
  const mayIsolate = s1Active && (permissions === undefined || can("devices", "execute"));

  // Read-only coverage: a failure is only logged.
  const loadCoverage = useCallback(
    async (isStale: () => boolean) => {
      try {
        const res = await fetchSecurityAgentCoverage({
          orgId,
          deviceId,
          limit: 50,
        });
        if (isStale()) return;
        setCoverageRows(res.data);
      } catch (err) {
        if (isStale()) return;
        console.error("[DeviceEdrPanel] security agent coverage failed:", err);
        setCoverageRows([]);
      }
    },
    [orgId, deviceId],
  );

  const doIsolate = async (isolate: boolean) => {
    setIsolating(true);
    try {
      await isolateDevice(orgId, deviceId, isolate, {
        success: isolate
          ? t("deviceEdrPanel.isolationRequested")
          : t("deviceEdrPanel.isolationRemovalRequested"),
        error: isolate
          ? t("deviceEdrPanel.failedToIsolateDevice")
          : t("deviceEdrPanel.failedToRemoveIsolation"),
      });
    } catch (err) {
      handleActionError(
        err,
        isolate
          ? t("deviceEdrPanel.failedToIsolateDevice")
          : t("deviceEdrPanel.failedToRemoveIsolation"),
      );
    } finally {
      setIsolating(false);
      setConfirmAction(null);
    }
  };

  useEffect(() => {
    let cancelled = false;
    setS1Active(false);
    setS1StatusUnknown(false);
    fetchS1DeviceActive(orgId, deviceId)
      .then((active) => {
        if (!cancelled) setS1Active(active);
      })
      .catch((err) => {
        // Fail closed: no SentinelOne buttons when we cannot tell, but say so.
        if (!cancelled) {
          setS1Active(false);
          setS1StatusUnknown(true);
        }
        console.error("[DeviceEdrPanel] SentinelOne device status failed:", err);
      });
    return () => {
      cancelled = true;
    };
  }, [orgId, deviceId]);

  useEffect(() => {
    let cancelled = false;
    setCoverageRows([]);
    void loadCoverage(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [loadCoverage]);

  return (
    <div
      className="rounded-lg border bg-card p-6 shadow-xs"
      data-testid="device-edr-panel"
    >
      <div className="mb-4 flex items-center gap-2">
        <ShieldAlert className="h-4 w-4 text-primary" />
        <h3 className="text-lg font-semibold">
          {t("deviceEdrPanel.endpointProtectionEdr")}
        </h3>
        {mayIsolate && (
          <>
            <button
              type="button"
              data-testid="edr-isolate-btn"
              onClick={() => setConfirmAction("isolate")}
              className="ml-auto inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
            >
              {t("deviceEdrPanel.isolateDevice")}{" "}
            </button>
            <button
              type="button"
              data-testid="edr-unisolate-btn"
              onClick={() => setConfirmAction("unisolate")}
              className="inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
            >
              {t("deviceEdrPanel.removeIsolation")}{" "}
            </button>
          </>
        )}
        {s1StatusUnknown && (
          <span
            className="ml-auto text-xs text-muted-foreground"
            data-testid="edr-s1-status-unknown"
          >
            {t("deviceEdrPanel.s1StatusUnknown")}
          </span>
        )}
      </div>

      <p className="text-sm text-muted-foreground">
        {t("deviceThreats:edrPanelDescription")}
      </p>

      {coverageRows.length > 0 && (
        <div className="mt-6" data-testid="device-security-agent-coverage">
          <h4 className="mb-3 text-sm font-semibold">
            {t("deviceEdrPanel.managedSecurityAgents")}
          </h4>
          <div className="space-y-2">
            {coverageRows.map((row) => (
              <div
                key={row.id}
                className="rounded-md border bg-background p-3"
                data-testid="device-security-agent-coverage-row"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-sm font-medium">
                    {vendorLabel(row.vendor)}
                  </p>
                  <SecurityAgentCoverageStateBadge state={row.state} />
                  {row.reasonCode && (
                    <span className="text-xs text-muted-foreground">
                      {coverageReasonLabel(tSecurity, row.reasonCode, row.vendor)}
                    </span>
                  )}
                  <SecurityAgentCoverageSetupLink row={row} />
                </div>
                {row.detail && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {row.detail}
                  </p>
                )}
                <p className="mt-1 text-xs text-muted-foreground">
                  {t("deviceEdrPanel.since", {
                    date: fmt(row.stateChangedAt, timezone),
                  })}
                </p>
              </div>
            ))}
          </div>
        </div>
      )}

      <DeviceEdrGenericSection deviceId={deviceId} orgId={orgId} timezone={timezone} threatActionsSent={threatActionsSent} />

      {confirmAction !== null && mayIsolate && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="edr-isolate-dialog-title"
        >
          <div className="w-full max-w-md rounded-lg border bg-card p-6 shadow-lg">
            <h4
              id="edr-isolate-dialog-title"
              className="text-base font-semibold"
            >
              {confirmAction === "isolate"
                ? t("deviceEdrPanel.isolateThisDevice")
                : t("deviceEdrPanel.removeIsolation2")}
            </h4>
            <p className="mt-2 text-sm text-muted-foreground">
              {confirmAction === "isolate"
                ? t("deviceEdrPanel.sentineloneWillCutTheDeviceOff")
                : t("deviceEdrPanel.sentineloneWillRestoreThisDeviceS")}
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmAction(null)}
                className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
              >
                {t("deviceEdrPanel.cancel")}
              </button>
              <button
                type="button"
                data-testid={`edr-${confirmAction}-confirm`}
                onClick={() => doIsolate(confirmAction === "isolate")}
                disabled={isolating}
                className="inline-flex items-center gap-2 rounded-md bg-destructive px-3 py-1.5 text-sm font-medium text-destructive-foreground hover:opacity-90 disabled:opacity-60"
              >
                {isolating && <Loader2 className="h-4 w-4 animate-spin" />}
                {confirmAction === "isolate"
                  ? t("deviceEdrPanel.isolate")
                  : t("deviceEdrPanel.removeIsolation")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
