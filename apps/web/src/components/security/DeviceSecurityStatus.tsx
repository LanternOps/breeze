import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useState, type JSX } from "react";
import {
  CheckCircle2,
  CircleHelp,
  Loader2,
  Shield,
  ShieldAlert,
  XCircle,
  Zap,
} from "lucide-react";
import { useRecordFetch, type RecordFetch } from "@/hooks/useRecordOrg";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { usePermissions } from "@/lib/permissions";
import { friendlyFetchError } from "@/lib/utils";
import { throwIfNotOk } from "@/lib/httpError";
import AccessDenied from "../shared/AccessDenied";
import ReadFailed from "../shared/ReadFailed";
import { LoadErrorState } from "../shared/states/LoadErrorState";
import { StateRegion } from "../shared/states/StateRegion";
import { readBody, useRead } from "../shared/states/useRead";
import { deviceLabelWithHostname } from "../../lib/deviceDisplayLabel";
import { encryptionStatusLabel } from "./encryptionLabels";
import { scanTypeLabel } from "./securityLabels";
// Provider 'unknown' = collection failed (#8538): render the localized
// unknown-provider copy instead of the server's English fallback name.
function knownProvider<T extends { id?: string }>(p: T | null): T | null {
  return p && p.id !== "unknown" ? p : null;
}
type DeviceSecurity = {
  deviceId: string;
  deviceName: string;
  deviceDisplayName?: string | null;
  provider: {
    id?: string;
    name: string;
    vendor: string;
  } | null;
  providerVersion: string | null;
  definitionsVersion: string | null;
  definitionsUpdatedAt: string | null;
  lastScanAt: string | null;
  lastScanType: string | null;
  // null = unknown: the agent's collector failed or never reported (#8252).
  realTimeProtection: boolean | null;
  firewallEnabled: boolean | null;
  // "unknown": the report's state could not be read.
  encryptionStatus: "encrypted" | "partial" | "unencrypted" | "unknown";
  // false: the device never sent a security report.
  reported?: boolean;
  gatekeeperEnabled?: boolean | null;
  status: "protected" | "at_risk" | "unprotected" | "offline";
  threatsDetected: number;
};
type DeviceSecurityStatusProps = {
  deviceId?: string;
  showAvActions?: boolean;
  /** Goes to the threat list of the page; without one there is no "Review threats". */
  onReviewThreats?: () => void;
};
async function readDeviceSecurity(
  deviceId: string | undefined,
  signal: AbortSignal,
  request: RecordFetch,
): Promise<{ device: DeviceSecurity | null }> {
  let resolvedDeviceId = deviceId;
  if (!resolvedDeviceId) {
    const list = await readBody<{ data?: { deviceId: string }[] }>(
      await request("/security/status?limit=1", { signal }),
    );
    resolvedDeviceId = list.data?.[0]?.deviceId;
  }
  if (!resolvedDeviceId) return { device: null };
  const response = await request(`/security/status/${resolvedDeviceId}`, {
    signal,
  });
  // The route leaves out decommissioned devices: no data for this one, not a fault.
  if (response.status === 404) return { device: null };
  const status = await readBody<{ data?: DeviceSecurity | null }>(response);
  return { device: status.data ?? null };
}

/**
 * "No device security data" is said only after a read that worked: a refusal
 * and a failure each have their own state, never the empty text. (#2472)
 */
export default function DeviceSecurityStatus({
  deviceId,
  showAvActions = false,
  onReviewThreats,
}: DeviceSecurityStatusProps) {
  const { t } = useTranslation("security");
  const fetchWithAuth = useRecordFetch();
  const read = useRead(deviceId ?? "first", (_key, signal) =>
    readDeviceSecurity(deviceId, signal, fetchWithAuth),
    { keepOnFailure: (data) => data.device !== null },
  );
  let content: JSX.Element;
  if (read.data?.device) {
    content = (
      <>
        {read.error && (
          <div className="mb-4">
            <ReadFailed
              variant="warning"
              message={t("common:stateParts.error.refreshFailed")}
              onRetry={read.reload}
              retrying={read.loading}
              testId="device-security-status-stale"
              retryTestId="device-security-status-stale-retry"
            />
          </div>
        )}
        <SecurityStatusDetails
          key={read.data.device.deviceId}
          data={read.data.device}
          onChanged={read.reload}
          showAvActions={showAvActions}
          onReviewThreats={onReviewThreats}
        />
      </>
    );
  } else if (read.data) {
    content = (
      <p className="text-sm text-muted-foreground">
        {t("securityDeviceSecurityStatus.noDeviceSecurityDataAvailable")}
      </p>
    );
  } else if (read.error?.kind === "forbidden") {
    content = <AccessDenied testId="device-security-status-denied" />;
  } else if (read.error) {
    content = (
      <LoadErrorState
        error={read.error}
        title={t("securityDeviceSecurityStatus.loadFailed")}
        onRetry={read.reload}
        testId="device-security-status-error"
      />
    );
  } else {
    content = (
      <div
        role="status"
        data-state-loading=""
        className="flex items-center gap-2 text-sm text-muted-foreground"
      >
        <Loader2 className="h-4 w-4 animate-spin" />
        {t("securityDeviceSecurityStatus.loadingSecurityStatus")}
      </div>
    );
  }
  return (
    <StateRegion
      label={t("securityDeviceSecurityStatus.deviceSecurityStatus")}
      className="rounded-lg border bg-card p-6 shadow-xs"
    >
      {content}
    </StateRegion>
  );
}

function SecurityStatusDetails({
  data,
  onChanged,
  showAvActions,
  onReviewThreats,
}: {
  data: DeviceSecurity;
  onChanged: () => void;
  showAvActions: boolean;
  onReviewThreats?: () => void;
}) {
  const { t } = useTranslation("security");
  const fetchWithAuth = useRecordFetch();
  // Grants that are not known yet hide nothing; the route asks for this one.
  const { permissions, can } = usePermissions();
  const mayScan = permissions === undefined || can("devices", "execute");
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string>();
  const runQuickScan = async () => {
    setScanning(true);
    setError(undefined);
    try {
      const response = await fetchWithAuth(`/security/scan/${data.deviceId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scanType: "quick" }),
      });
      // #10057 gap 2: a Scan now already waiting for a slot on this device.
      if (response.status === 409) {
        setError(t("errors:SCAN_ALREADY_QUEUED"));
        return;
      }
      throwIfNotOk(response);
      onChanged();
    } catch (err) {
      setError(friendlyFetchError(err));
    } finally {
      setScanning(false);
    }
  };
  const notReported = t("securityDeviceList.notReported");
  const formatDate = (value: string | null): string => formatDateTime(value, { fallback: notReported });
  const encryptionLabel =
    data.reported === false
      ? t("securityDeviceList.notReported")
      : encryptionStatusLabel(data.encryptionStatus, t);
  const baseProtectionItems = [
    {
      id: "realtime",
      label: t("securityDeviceSecurityStatus.realTimeProtection"),
      enabled: data.realTimeProtection,
      detail:
        data.realTimeProtection === null
          ? t("securityDeviceSecurityStatus.unknown")
          : data.realTimeProtection
            ? t("securityDeviceSecurityStatus.running")
            : t("securityDeviceSecurityStatus.disabled"),
    },
    {
      id: "firewall",
      label: t("securityDeviceSecurityStatus.firewall"),
      enabled: data.firewallEnabled,
      detail:
        data.firewallEnabled === null
          ? t("securityDeviceSecurityStatus.unknown")
          : data.firewallEnabled
            ? t("securityDeviceSecurityStatus.policyEnforced")
            : t("securityDeviceSecurityStatus.disabled"),
    },
    {
      id: "encryption",
      label: t("securityDeviceSecurityStatus.diskEncryption"),
      enabled:
        data.reported === false || data.encryptionStatus === "unknown"
          ? null
          : data.encryptionStatus !== "unencrypted",
      detail: encryptionLabel,
    },
  ];
  const hasGatekeeper = typeof data.gatekeeperEnabled === "boolean";
  const protectionItems = hasGatekeeper
    ? [
        ...baseProtectionItems,
        {
          id: "gatekeeper",
          label: t("securityDeviceSecurityStatus.guardianGatekeeper"),
          enabled: data.gatekeeperEnabled === true,
          detail: data.gatekeeperEnabled
            ? t("securityDeviceSecurityStatus.enabled")
            : t("securityDeviceSecurityStatus.disabled"),
        },
      ]
    : baseProtectionItems;
  if (!showAvActions) {
    return (
      <div>
        {error && (
          <div className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive-ink">
            {error}
          </div>
        )}

        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-full border bg-muted/40">
            <Shield className="h-5 w-5 text-emerald-600" />
          </div>
          <div>
            <h2 className="text-lg font-semibold">
              {t("securityDeviceSecurityStatus.deviceSecurityStatus")}
            </h2>
            <p className="text-sm text-muted-foreground">{deviceLabelWithHostname(data.deviceDisplayName, data.deviceName)}</p>
          </div>
        </div>

        <div
          className={`mt-6 grid gap-4 ${hasGatekeeper ? "sm:grid-cols-4" : "sm:grid-cols-3"}`}
        >
          <div className="rounded-md border bg-muted/30 p-4">
            <p className="text-xs uppercase text-muted-foreground">
              {t("securityDeviceSecurityStatus.detectedAV")}
            </p>
            <p className="mt-2 text-sm font-medium">
              {knownProvider(data.provider)?.name ??
                t("securityDeviceSecurityStatus.unknownProvider")}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {knownProvider(data.provider)?.vendor ??
                t("securityDeviceSecurityStatus.unknownVendor")}
            </p>
          </div>
          <div className="rounded-md border bg-muted/30 p-4">
            <p className="text-xs uppercase text-muted-foreground">
              {t("securityDeviceSecurityStatus.firewall")}
            </p>
            <p className="mt-2 text-sm font-medium">
              {data.firewallEnabled === null
                ? t("securityDeviceSecurityStatus.unknown")
                : data.firewallEnabled
                  ? t("securityDeviceSecurityStatus.enabled")
                  : t("securityDeviceSecurityStatus.disabled")}
            </p>
          </div>
          <div className="rounded-md border bg-muted/30 p-4">
            <p className="text-xs uppercase text-muted-foreground">
              {t("securityDeviceSecurityStatus.diskEncryption")}
            </p>
            <p className="mt-2 text-sm font-medium" data-testid="device-security-encryption">
              {encryptionLabel}
            </p>
          </div>
          {hasGatekeeper && (
            <div className="rounded-md border bg-muted/30 p-4">
              <p className="text-xs uppercase text-muted-foreground">
                {t("securityDeviceSecurityStatus.guardianGatekeeper")}
              </p>
              <p className="mt-2 text-sm font-medium">
                {data.gatekeeperEnabled
                  ? t("securityDeviceSecurityStatus.enabled")
                  : t("securityDeviceSecurityStatus.disabled")}
              </p>
            </div>
          )}
        </div>
      </div>
    );
  }
  return (
    <div>
      {error && (
        <div className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive-ink">
          {error}
        </div>
      )}

      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-full border bg-muted/40">
            <Shield className="h-5 w-5 text-emerald-600" />
          </div>
          <div>
            <h2 className="text-lg font-semibold">
              {t("securityDeviceSecurityStatus.deviceSecurityStatus")}
            </h2>
            <p className="text-sm text-muted-foreground">
              {deviceLabelWithHostname(data.deviceDisplayName, data.deviceName)} -{" "}
              {knownProvider(data.provider)?.name ??
                t("securityDeviceSecurityStatus.unknownProvider")}
            </p>
          </div>
        </div>
        <span
          className={`inline-flex items-center rounded-full border px-3 py-1 text-xs font-semibold ${data.threatsDetected > 0 ? "bg-destructive/10 text-destructive-ink" : "bg-success/10 text-success-ink"}`}
        >
          {t("securityDeviceSecurityStatus.threatsDetectedCount", {
            count: data.threatsDetected,
          })}
        </span>
      </div>

      <div className="mt-6 grid gap-4 sm:grid-cols-2">
        <div className="rounded-md border bg-muted/30 p-4">
          <p className="text-xs uppercase text-muted-foreground">
            {t("securityDeviceSecurityStatus.agentDefinitions")}
          </p>
          <p className="mt-2 text-sm font-medium">
            {data.providerVersion ?? data.definitionsVersion ?? notReported}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {t("securityDeviceSecurityStatus.definitionsUpdated", {
              time: formatDate(data.definitionsUpdatedAt),
            })}
          </p>
        </div>
        <div className="rounded-md border bg-muted/30 p-4">
          <p className="text-xs uppercase text-muted-foreground">
            {t("securityDeviceSecurityStatus.lastScan")}
          </p>
          <p className="mt-2 text-sm font-medium">
            {data.lastScanType ? scanTypeLabel(data.lastScanType, t) : notReported}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {formatDate(data.lastScanAt)}
          </p>
        </div>
      </div>

      <div className="mt-6 space-y-3">
        {protectionItems.map((item) => (
          <div
            key={item.id}
            data-testid={`device-security-item-${item.id}`}
            className="flex items-center justify-between rounded-md border bg-background px-4 py-3"
          >
            <div>
              <p className="text-sm font-medium">{item.label}</p>
              <p className="text-xs text-muted-foreground">
                {item.detail}
              </p>
            </div>
            {item.enabled === null ? (
              <CircleHelp className="h-5 w-5 text-muted-foreground" />
            ) : item.enabled ? (
              <CheckCircle2 className="h-5 w-5 text-emerald-600" />
            ) : (
              <XCircle className="h-5 w-5 text-red-500" />
            )}
          </div>
        ))}
      </div>

      {(mayScan || onReviewThreats) && (
        <div className="mt-6 flex flex-wrap items-center gap-3">
          {mayScan && (
            <button
              type="button"
              onClick={runQuickScan}
              disabled={scanning}
              className="inline-flex items-center gap-2 rounded-md border bg-background px-4 py-2 text-sm font-medium hover:bg-muted disabled:opacity-60"
            >
              {scanning ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Zap className="h-4 w-4" />
              )}
              {t("securityDeviceSecurityStatus.quickScan")}
            </button>
          )}
          {onReviewThreats && (
            <button
              type="button"
              onClick={onReviewThreats}
              className="inline-flex items-center gap-2 rounded-md border bg-background px-4 py-2 text-sm font-medium hover:bg-muted"
            >
              <ShieldAlert className="h-4 w-4" />
              {t("securityDeviceSecurityStatus.reviewThreats")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
