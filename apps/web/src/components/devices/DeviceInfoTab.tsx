import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  Monitor,
  Cpu,
  Shield,
  Info,
  ListChecks,
  Pencil,
  Check,
  X,
  AlertTriangle,
  BatteryCharging,
  Lock,
} from "lucide-react";
import type {
  BatteryStatus,
  DesktopAccessState,
  TCCPermissions,
  VpnPresence,
} from "@breeze/shared";
import {
  vpnList,
  getVpnProviderLabel,
  getVpnProviderIcon,
  isVpnTunnelStateUnknown,
} from "@/lib/vpnProviders";
import { STATUS_PILL } from "../billing/shared/statusPillRoles";
import { NEUTRAL_CHIP_TEXT } from "../tickets/ticketConfig";
import { STATUS_ROLE } from "./DeviceRecordHeader";
import type { DeviceStatus } from "./deviceTypes";
import MacOSPermissionsCard from "./MacOSPermissionsCard";
import { fetchWithAuth } from "../../stores/auth";
import { fetchForOrg } from "@/lib/orgFetch";
import { useRecordOrgId } from "@/hooks/useRecordOrg";
import { LoadErrorState, readBody, useRead } from "../shared/states";
import { useListFocus } from "../shared/list/useListFocus";
import { usePermissions } from "@/lib/permissions";
import { showToast } from "../shared/Toast";
import { formatUptime } from "../../lib/utils";
import { runAction, ActionError } from "../../lib/runAction";
import { formatDate as formatDay, formatDateTime } from "@/lib/dateTimeFormat";
import { formatDateOnly } from "@/lib/dateOnly";
import { DOCS_BASE_URL, isAgentUpdateStuck } from "@breeze/shared";
import {
  DEVICE_ROLES,
  getDeviceRoleLabel,
  getDeviceRoleIcon,
  getDeviceRoleSourceLabel,
} from "@/lib/deviceRoles";
import DeviceFunctionField from "./DeviceFunctionField";
import { asList } from '@/lib/asList';
import { formatDeviceDetailOsVersion } from "./osDisplay";
import { formatOsBuild } from "./formatOsLabel";
import DeviceTimeSection from "./time/DeviceTimeSection";
import { derivePromptRenderer, helperInstallIssueKey } from "./promptRenderer";
import { formatDisk, formatRam } from "./hardwareFormat";
import type { TFunction } from "i18next";
import { Trans, useTranslation } from "react-i18next";
import "../../lib/i18n";
import { formatHardwareIdentityValue } from "./hardwareIdentity";
import { useDeviceTimezone } from "./deviceTimezone";
import { dropdownChoiceLabel } from "../../lib/customFieldChoice";
import DeviceTagsCard from "./DeviceTagsCard";
import PurchaseDateRow from "./PurchaseDateRow";
import DeviceWarrantyCard from "./DeviceWarrantyCard";
import { CHIP_TONE } from "../shared/chipTones";
import MaturityBadge from "../shared/MaturityBadge";
import { maturityForOs } from "@/lib/maturityForOs";

type DeviceInfoTabProps = {
  deviceId: string;
  /** A record field was saved; the page refetches the device so the header's
   *  display name matches. The Details tab is the one place these fields are edited. */
  onSaved?: () => void;
  /** A warranty lookup or refresh produced a new result. */
  onWarrantyChanged?: () => void;
};

type CustomFieldDef = {
  id: string;
  name: string;
  fieldKey: string;
  type: "text" | "number" | "boolean" | "dropdown" | "date";
  options: {
    choices?: Array<{ label: string; value: string }>;
    min?: number;
    max?: number;
    minLength?: number;
    maxLength?: number;
    pattern?: string;
  } | null;
  required: boolean;
  defaultValue: unknown;
  deviceTypes: string[] | null;
  /** Null for a field of all organizations. */
  orgId?: string | null;
};

type DeviceInfo = {
  orgId?: string | null;
  hostname?: string | null;
  displayName?: string | null;
  osType?: string | null;
  osVersion?: string | null;
  osBuild?: string | null;
  architecture?: string | null;
  agentVersion?: string | null;
  updateOfferWithheldReason?: string | null;
  updateOfferWithheldSince?: string | null;
  updateAttemptTargetVersion?: string | null;
  updateAttemptStartedAt?: string | null;
  updateAttemptLastAt?: string | null;
  updateAttemptCount?: number | null;
  watchdogVersion?: string | null;
  helperVersion?: string | null;
  helperInstallIssue?: string | null;
  helperInstallIssueSince?: string | null;
  /**
   * Terminal watchdog-install failure view (#8620). The API only sends it for
   * `gave_up` / `unsupported`; every other state is null. Closed vocabulary.
   */
  watchdogInstall?: {
    state: string;
    errorClass: string;
    since: string | null;
  } | null;
  /**
   * #12729: non-null when the agent reported connecting to the server over
   * plain http:// / ws:// to a non-loopback host.
   */
  plaintextServerConnection?: { observedAt: string } | null;
  /**
   * Control-plane block notice (#8868): a network filter, captive portal or
   * untrusted TLS interceptor answered in place of the server. Derived by the
   * API; null when there is nothing to show. `locationHost` / `certIssuer`
   * come from the device's network: render as plain text only.
   */
  controlPlaneBlock?: {
    /** last_known: active when last reported; the device has not reported since. */
    state: "active" | "last_known" | "cleared";
    kind: string;
    host: string;
    firstSeenAt: string;
    lastSeenAt: string;
    clearedAt?: string;
    httpStatus?: number;
    locationHost?: string;
    certIssuer?: string;
    reachableViaEch: boolean;
    /** Server time of the last report; only on last_known. */
    lastReportedAt?: string;
  } | null;
  /** Derived read view from the API (#8608); absent until an agent reports. */
  logShipping?: {
    state: "healthy" | "quiet" | "failing" | "unknown";
    failingSince: string | null;
    lastError: string | null;
  } | null;
  /**
   * #8612 — set only when a debug/info log-level raise completed 5+ min ago
   * and no log has arrived since. Observational, never a fault verdict.
   */
  logsNotArriving?: { since: string } | null;
  status?: string | null;
  lastSeenAt?: string | null;
  enrolledAt?: string | null;
  lastUser?: string | null;
  uptimeSeconds?: number | null;
  deviceRole?: string | null;
  deviceRoleSource?: string | null;
  /** Fleet Designer W02 (#5652): projection of the active function assessment. */
  deviceFunction?: string | null;
  deviceFunctionSource?: string | null;
  tags?: string[];
  purchaseDate?: string | null;
  purchaseDateSource?: "manual" | "vendor" | null;
  customFields?: Record<string, unknown>;
  tccPermissions?: TCCPermissions | null;
  desktopAccess?: DesktopAccessState | null;
  batteryStatus?: BatteryStatus | null;
  activeVpns?: VpnPresence[] | null;
  hardware?: {
    serialNumber?: string | null;
    productSku?: string | null;
    manufacturer?: string | null;
    model?: string | null;
    biosVersion?: string | null;
    gpuModel?: string | null;
    cpuModel?: string | null;
    cpuCores?: number | null;
    cpuThreads?: number | null;
    ramTotalMb?: number | null;
    diskTotalGb?: number | null;
    motherboardManufacturer?: string | null;
    motherboardProduct?: string | null;
    motherboardVersion?: string | null;
  } | null;
};

function formatBatteryDuration(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined) return "—";
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

function formatDate(dateString: string | null | undefined, timeZone: string | undefined): string {
  if (!dateString) return "—";
  return formatDateTime(dateString, {
    timeZone,
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const osTypeLabels: Record<string, string> = {
  windows: "Windows",
  macos: "macOS",
  linux: "Linux",
};

function formatOsType(raw: string | null | undefined): string {
  if (!raw) return "—";
  return osTypeLabels[raw.toLowerCase()] ?? raw;
}

function formatWatchdogVersion(raw: string | null | undefined, t: TFunction): string {
  return raw?.trim() || t("recordWords.notInstalled");
}

const DESKTOP_MODES = ["user_session", "login_window", "unavailable"];

function formatDesktopAccessMode(mode: DesktopAccessState["mode"] | undefined, t: TFunction): string {
  const word = mode && DESKTOP_MODES.includes(mode) ? mode : "unknown";
  return t(/* i18n-dynamic */ `recordWords.desktopMode.${word}`);
}

function formatDesktopAccessReason(reason: DesktopAccessState["reason"] | undefined | null, t: TFunction): string {
  return reason ? t(/* i18n-dynamic */ `recordWords.desktopReason.${reason}`, { defaultValue: "—" }) : "—";
}

function AssistStatusRow({
  helperVersion,
  helperInstallIssue,
}: {
  helperVersion?: string | null;
  helperInstallIssue?: string | null;
}) {
  const { t } = useTranslation("devices");
  const renderer = derivePromptRenderer({ helperVersion, helperInstallIssue });
  let value: string;
  if (renderer.status === "installed") {
    value = t("deviceInfoTab.assistStatus.installed");
  } else if (renderer.status === "notDeployed") {
    value = t("deviceInfoTab.assistStatus.notDeployed");
  } else {
    let reason: string;
    switch (helperInstallIssueKey(renderer.issue ?? "")) {
      case "webview2Outdated":
        reason = t("deviceInfoTab.assistStatus.reason.webview2Outdated");
        break;
      case "crashLoop":
        reason = t("deviceInfoTab.assistStatus.reason.crashLoop");
        break;
      case "unmanagedInstall":
        reason = t("deviceInfoTab.assistStatus.reason.unmanagedInstall");
        break;
      case "noDesktopSession":
        reason = t("deviceInfoTab.assistStatus.reason.noDesktopSession");
        break;
      case "awaitingServerOffer":
        reason = t("deviceInfoTab.assistStatus.reason.awaitingServerOffer");
        break;
      case "installAbandoned":
        reason = t("deviceInfoTab.assistStatus.reason.installAbandoned");
        break;
      default:
        reason = t("deviceInfoTab.assistStatus.reason.unknown");
    }
    value = t("deviceInfoTab.assistStatus.unavailable", { reason });
  }
  return (
    <div className="flex justify-between py-2" data-testid="assist-status">
      <dt className="text-sm text-muted-foreground">{t("deviceInfoTab.assistStatus.label")}</dt>
      <dd className="text-sm font-medium text-right">{value}</dd>
    </div>
  );
}

function InfoRow({ label, value }: { label: string; value: string }) {
  const { t } = useTranslation("devices");
  return (
    <div className="flex justify-between gap-4 py-2">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-sm font-medium text-right break-words">{value || "—"}</dd>
    </div>
  );
}

const CONTROL_PLANE_BLOCK_DOCS_URL = `${DOCS_BASE_URL}/agents/advanced-install/#blocked-by-a-network-filter`;

/**
 * Control-plane block notice (#8868). `locationHost` and `certIssuer` come
 * from whatever answered on the device's network, so an attacker on the path
 * controls them: they are only ever interpolated as plain text (React escapes
 * it; never a link, never `Trans`). An unknown kind renders nothing.
 */
function ControlPlaneBlockNotice({ block }: { block: DeviceInfo["controlPlaneBlock"] }) {
  const { t } = useTranslation("devices");
  const timeZone = useDeviceTimezone();
  if (!block) return null;
  if (block.state !== "active" && block.state !== "last_known" && block.state !== "cleared") return null;

  const noDetail = t("deviceInfoTab.controlPlaneBlock.noDetail");
  let title: string;
  let message: string;
  switch (block.kind) {
    case "web_filter":
      title = t("deviceInfoTab.controlPlaneBlock.title");
      message = t("deviceInfoTab.controlPlaneBlock.webFilter", { locationHost: block.locationHost || noDetail });
      break;
    case "captive_portal":
      title = t("deviceInfoTab.controlPlaneBlock.title");
      message = t("deviceInfoTab.controlPlaneBlock.captivePortal");
      break;
    case "plaintext_unknown":
      title = t("deviceInfoTab.controlPlaneBlock.title");
      message = t("deviceInfoTab.controlPlaneBlock.plaintextUnknown");
      break;
    case "untrusted_certificate":
      title = t("deviceInfoTab.controlPlaneBlock.titleUntrustedCertificate");
      message = t("deviceInfoTab.controlPlaneBlock.untrustedCertificate", { certIssuer: block.certIssuer || noDetail });
      break;
    default:
      return null;
  }

  const cleared = block.state === "cleared";
  const lastKnown = block.state === "last_known";
  return (
    <div
      data-testid="control-plane-block-notice"
      data-state={block.state}
      role="status"
      className={
        cleared || lastKnown
          ? `rounded-md border border-muted bg-muted/40 px-3 py-2 text-sm ${NEUTRAL_CHIP_TEXT}`
          : "rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground"
      }
    >
      <p className="font-medium">{title}</p>
      {cleared ? (
        <p>
          {t("deviceInfoTab.controlPlaneBlock.cleared", {
            from: formatDate(block.firstSeenAt, timeZone),
            to: formatDate(block.clearedAt ?? block.lastSeenAt, timeZone),
          })}
        </p>
      ) : lastKnown ? (
        <>
          <p>{message}</p>
          <p>
            {t("deviceInfoTab.controlPlaneBlock.lastKnown", {
              time: formatDate(block.lastReportedAt ?? block.lastSeenAt, timeZone),
            })}
          </p>
        </>
      ) : (
        <>
          <p>{message}</p>
          {block.reachableViaEch ? <p>{t("deviceInfoTab.controlPlaneBlock.viaEch")}</p> : null}
        </>
      )}
      <a
        href={CONTROL_PLANE_BLOCK_DOCS_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="text-primary underline"
      >
        {t("deviceInfoTab.controlPlaneBlock.howToFix")}
      </a>
    </div>
  );
}

const PLAINTEXT_SERVER_CONNECTION_DOCS_URL = `${DOCS_BASE_URL}/agents/installation/#configuration-file`;

/**
 * Plaintext server connection notice (#12729): the agent reported that its
 * server_url is http:// (a plain ws:// WebSocket) to a non-loopback host.
 * Renders nothing when the API sends null/undefined.
 */
function PlaintextServerConnectionNotice({
  connection,
}: {
  connection: DeviceInfo["plaintextServerConnection"];
}) {
  const { t } = useTranslation("devices");
  if (!connection) return null;
  return (
    <div
      data-testid="plaintext-server-connection-notice"
      role="status"
      className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground"
    >
      <p className="font-medium">{t("deviceInfoTab.plaintextServerConnection.title")}</p>
      <p>{t("deviceInfoTab.plaintextServerConnection.message")}</p>
      <a
        href={PLAINTEXT_SERVER_CONNECTION_DOCS_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="text-primary underline"
      >
        {t("deviceInfoTab.plaintextServerConnection.howToFix")}
      </a>
    </div>
  );
}

const LOG_SHIPPING_CHIP_CLASS: Record<string, string> = {
  healthy: STATUS_PILL.success,
  quiet: STATUS_PILL.neutral,
  failing: STATUS_PILL.warning,
};

/**
 * Terminal watchdog-install failure (#8620). Read-only; the API only sends the
 * view for `gave_up` / `unsupported`, and this renders nothing for anything
 * else (including a state a newer API might add).
 */
function WatchdogInstallNotice({ watchdogInstall }: { watchdogInstall: DeviceInfo["watchdogInstall"] }) {
  const { t } = useTranslation("devices");
  const timeZone = useDeviceTimezone();
  if (!watchdogInstall) return null;
  const { state } = watchdogInstall;
  if (state !== "gave_up" && state !== "unsupported") return null;

  const since = watchdogInstall.since ? formatDay(watchdogInstall.since, { timeZone }) : "—";
  let message: React.ReactNode;
  if (state === "unsupported") {
    message = t("deviceInfoTab.watchdogInstall.unsupported", { since });
  } else {
    // Closed `lastErrorClass` vocabulary; the raw token is never rendered and
    // anything outside it falls through to the generic reason.
    let reason: string;
    switch (watchdogInstall.errorClass) {
      case "network":
        reason = t("deviceInfoTab.watchdogInstall.reason.network");
        break;
      case "server":
        reason = t("deviceInfoTab.watchdogInstall.reason.server");
        break;
      case "policy":
        reason = t("deviceInfoTab.watchdogInstall.reason.policy");
        break;
      case "signature":
        reason = t("deviceInfoTab.watchdogInstall.reason.signature");
        break;
      case "checksum":
        reason = t("deviceInfoTab.watchdogInstall.reason.checksum");
        break;
      case "dev_build":
        reason = t("deviceInfoTab.watchdogInstall.reason.devBuild");
        break;
      case "unsupported_os":
        reason = t("deviceInfoTab.watchdogInstall.reason.unsupportedOs");
        break;
      case "install_cmd":
        reason = t("deviceInfoTab.watchdogInstall.reason.installCmd");
        break;
      case "locked":
        reason = t("deviceInfoTab.watchdogInstall.reason.locked");
        break;
      default:
        reason = t("deviceInfoTab.watchdogInstall.reason.unknown");
    }
    message = (
      <Trans
        i18nKey="deviceInfoTab.watchdogInstall.gaveUp"
        t={t}
        values={{ since, reason }}
        components={{ code: <code className="font-mono text-xs" /> }}
      />
    );
  }

  return (
    <div
      data-testid="watchdog-install-issue"
      role="status"
      className={
        state === "unsupported"
          ? `rounded-md border border-muted bg-muted/40 px-3 py-2 text-sm ${NEUTRAL_CHIP_TEXT}`
          : "rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground"
      }
    >
      {message}
    </div>
  );
}

/**
 * Log-shipping health (#8609). Renders nothing for `unknown`/absent so
 * devices whose agent has not reported show no row. The reason is mapped from
 * a closed vocabulary; payload text is never rendered verbatim.
 */
function LogShippingRow({ logShipping }: { logShipping: DeviceInfo["logShipping"] }) {
  const { t } = useTranslation("devices");
  const timeZone = useDeviceTimezone();
  const state = logShipping?.state;
  if (state !== "healthy" && state !== "quiet" && state !== "failing") return null;

  let tooltip: string;
  if (state === "failing") {
    const raw = logShipping?.lastError ?? "";
    const httpStatus = /^http (\d{3})$/.exec(raw)?.[1];
    let reason: string;
    if (httpStatus) {
      reason = t("deviceInfoTab.logShipping.reason.http", { status: httpStatus });
    } else {
      switch (raw) {
        case "timeout":
          reason = t("deviceInfoTab.logShipping.reason.timeout");
          break;
        case "dns":
          reason = t("deviceInfoTab.logShipping.reason.dns");
          break;
        case "connection refused":
          reason = t("deviceInfoTab.logShipping.reason.connectionRefused");
          break;
        case "tls":
          reason = t("deviceInfoTab.logShipping.reason.tls");
          break;
        case "auth rejected":
          reason = t("deviceInfoTab.logShipping.reason.authRejected");
          break;
        case "url unresolved":
          reason = t("deviceInfoTab.logShipping.reason.urlUnresolved");
          break;
        case "other":
          reason = t("deviceInfoTab.logShipping.reason.other");
          break;
        default:
          reason = t("deviceInfoTab.logShipping.reason.unspecified");
      }
    }
    const sinceDate = logShipping?.failingSince ? new Date(logShipping.failingSince) : null;
    const since =
      sinceDate && !Number.isNaN(sinceDate.getTime()) ? formatDay(sinceDate, { timeZone }) : "—";
    tooltip = t("deviceInfoTab.logShipping.tooltip.failing", { since, reason });
  } else {
    tooltip =
      state === "healthy"
        ? t("deviceInfoTab.logShipping.tooltip.healthy")
        : t("deviceInfoTab.logShipping.tooltip.quiet");
  }
  const stateLabel =
    state === "healthy"
      ? t("deviceInfoTab.logShipping.state.healthy")
      : state === "quiet"
        ? t("deviceInfoTab.logShipping.state.quiet")
        : t("deviceInfoTab.logShipping.state.failing");

  return (
    <div className="flex justify-between py-2">
      <dt className="text-sm text-muted-foreground">{t("deviceInfoTab.logShipping.label")}</dt>
      <dd>
        <span
          data-testid="log-shipping-health"
          data-state={state}
          title={tooltip}
          className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${LOG_SHIPPING_CHIP_CLASS[state]}`}
        >
          {stateLabel}
        </span>
      </dd>
    </div>
  );
}

function formatMotherboard(hw: DeviceInfo["hardware"]): string {
  const values = [
    formatHardwareIdentityValue(hw?.motherboardManufacturer),
    formatHardwareIdentityValue(hw?.motherboardProduct),
    formatHardwareIdentityValue(hw?.motherboardVersion),
  ].filter((part) => part !== "—");

  const parts: string[] = [];
  for (const value of values) {
    const valueLower = value.toLowerCase();
    const containingIndex = parts.findIndex((part) =>
      valueLower.startsWith(`${part.toLowerCase()} `),
    );
    if (containingIndex >= 0) {
      parts.splice(containingIndex, 1);
    }
    const isDuplicate = parts.some((part) => {
      const partLower = part.toLowerCase();
      return partLower === valueLower || partLower.startsWith(`${valueLower} `);
    });
    if (!isDuplicate) {
      parts.push(value);
    }
  }

  if (parts.length === 0) return "—";

  return parts.join(" ");
}

function splitGpuModels(value: string | null | undefined): string[] {
  return (value ?? "")
    .split(";")
    .map((model) => model.trim())
    .filter(Boolean);
}

function GpuInfoRow({ value }: { value: string | null | undefined }) {
  const { t } = useTranslation("devices");
  const gpuModels = splitGpuModels(value);

  return (
    <div className="flex justify-between gap-4 py-2">
      <dt className="text-sm text-muted-foreground">
        {t("deviceInfoTab.gpu")}
      </dt>
      <dd className="space-y-1 text-sm font-medium text-right">
        {gpuModels.length > 0
          ? gpuModels.map((model, index) => (
              <div key={`${model}-${index}`}>{model}</div>
            ))
          : t("deviceInfoTab.text")}
      </dd>
    </div>
  );
}

function Section({
  title,
  badge,
  icon,
  children,
}: {
  title: string;
  badge?: React.ReactNode;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  const { t } = useTranslation("devices");
  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex items-center gap-2 mb-4">
        {icon}
        <h2 className="text-sm font-semibold">{title}</h2>
        {badge}
      </div>
      <dl className="divide-y">{children}</dl>
    </div>
  );
}

export default function DeviceInfoTab({ deviceId, onSaved, onWarrantyChanged }: DeviceInfoTabProps) {
  // `remote` is loaded for the desktop-access copy shared with ConnectDesktopButton.
  const { t } = useTranslation(["devices", "remote"]);
  const timeZone = useDeviceTimezone();
  // PATCH /devices/:id asks for devices:write: a reader sees the values alone.
  const canWrite = usePermissions().can("devices", "write");
  const [info, setInfo] = useState<DeviceInfo | null>(null);
  const desktopMaturity = maturityForOs(info?.osType);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [editingField, setEditingField] = useState<string | null>(null);
  const [editValue, setEditValue] = useState<unknown>(null);
  const [savingField, setSavingField] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [editingRole, setEditingRole] = useState(false);
  const [selectedRole, setSelectedRole] = useState<string>("unknown");
  const [savingRole, setSavingRole] = useState(false);
  const [editingDisplayName, setEditingDisplayName] = useState(false);
  const [displayNameDraft, setDisplayNameDraft] = useState("");
  const [savingDisplayName, setSavingDisplayName] = useState(false);
  const formId = useId();
  // The pencil goes while its field is open, and the field goes with Save or
  // Cancel: the focus stays in the row (`data-focus-row`).
  const displayNameRow = useRef<HTMLDivElement>(null);
  const roleRow = useRef<HTMLDivElement>(null);
  const customFieldsCard = useRef<HTMLDivElement>(null);
  useListFocus(displayNameRow, t("deviceInfoTab.displayName"));
  useListFocus(roleRow, t("deviceInfoTab.role"));
  useListFocus(customFieldsCard, t("deviceInfoTab.customFields"));

  const fetchInfo = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const response = await fetchWithAuth(`/devices/${deviceId}`);
      if (!response.ok) {
        let detail = t("recordWords.role.fetchFailed", { status: response.status });
        try {
          const body = await response.json();
          if (body.error) detail = body.error;
        } catch {
          /* failed to parse error details, using HTTP status */
        }
        throw new Error(detail);
      }
      const data = await response.json();
      setInfo(data);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t("deviceInfoTab.failedToFetchDeviceDetails"),
      );
    } finally {
      setLoading(false);
    }
  }, [deviceId]);

  useEffect(() => {
    fetchInfo();
  }, [fetchInfo]);

  // A device takes the fields of all organizations and those of its own; the
  // server refuses any other. Waits for the device where nothing around names its organization.
  const recordOrgId = useRecordOrgId();
  const fieldOrgId = recordOrgId ?? info?.orgId ?? undefined;
  const fields = useRead(
    recordOrgId || info ? `/custom-fields ${fieldOrgId ?? ""}` : null,
    async () =>
      asList<CustomFieldDef>(await readBody<unknown>(await fetchForOrg(fieldOrgId, "/custom-fields"))).filter(
        (def) => !def.orgId || !fieldOrgId || def.orgId === fieldOrgId,
      ),
  );
  const fieldDefs = fields.data ?? [];

  // `runAction` says its own failures in a toast; any other is said here.
  const reportSaveError = (message: string) => {
    setSaveError(message);
    showToast({ type: "error", message });
  };

  const handleSaveRole = async () => {
    if (savingRole) return;
    setSavingRole(true);
    setSaveError(null);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/devices/${deviceId}`, {
            method: "PATCH",
            body: JSON.stringify({ deviceRole: selectedRole }),
          }),
        errorFallback: t("recordWords.role.saveFailed"),
        successMessage: t("recordWords.role.saved"),
      });
      setInfo((prev) =>
        prev
          ? { ...prev, deviceRole: selectedRole, deviceRoleSource: "manual" }
          : prev,
      );
      setEditingRole(false);
      onSaved?.();
    } catch (err) {
      if (err instanceof ActionError) {
        if (err.status === 401) return;
        setSaveError(err.message);
      } else {
        console.error("Failed to save device role:", err);
        reportSaveError(t("recordWords.role.saveFailed"));
      }
    } finally {
      setSavingRole(false);
    }
  };

  const handleSaveDisplayName = async () => {
    if (savingDisplayName) return;
    setSavingDisplayName(true);
    setSaveError(null);
    // Trim; an empty draft clears the display name (PATCH with null).
    const trimmed = displayNameDraft.trim();
    const payload: { displayName: string | null } = {
      displayName: trimmed === "" ? null : trimmed,
    };
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/devices/${deviceId}`, {
            method: "PATCH",
            body: JSON.stringify(payload),
          }),
        errorFallback: t("recordWords.displayNameSaveFailed"),
        successMessage:
          payload.displayName === null
            ? t("deviceInfoTab.displayNameCleared")
            : t("deviceInfoTab.displayNameSaved"),
      });
      setInfo((prev) =>
        prev ? { ...prev, displayName: payload.displayName } : prev,
      );
      setEditingDisplayName(false);
      onSaved?.();
    } catch (err) {
      if (err instanceof ActionError) {
        if (err.status === 401) return; // auth redirect handles UX
        // runAction already surfaced a toast; mirror the message inline for
        // the form so the user sees it next to the input.
        setSaveError(err.message);
      } else {
        console.error("Failed to save display name:", err);
        reportSaveError(t("recordWords.displayNameSaveFailed"));
      }
    } finally {
      setSavingDisplayName(false);
    }
  };

  // Filter field definitions to those applicable to this device's OS type
  const applicableFields = fieldDefs.filter((def) => {
    if (!def.deviceTypes || def.deviceTypes.length === 0) return true;
    return info?.osType ? def.deviceTypes.includes(info.osType) : true;
  });

  const handleSaveField = async (fieldKey: string) => {
    if (savingField) return;
    setSavingField(fieldKey);
    setSaveError(null);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/devices/${deviceId}`, {
            method: "PATCH",
            body: JSON.stringify({ customFields: { [fieldKey]: editValue } }),
          }),
        errorFallback: t("recordWords.customField.saveFailed", { name: fieldDefs.find((d) => d.fieldKey === fieldKey)?.name ?? fieldKey }),
        friendly: (_code, _message, body) => {
          const def = fieldDefs.find((d) => d.fieldKey === fieldKey);
          const reason = (body as { fields?: Array<{ reason?: string }> } | undefined)?.fields?.[0]?.reason;
          if (!def || !reason) return undefined;
          const text = t(/* i18n-dynamic */ `deviceInfoTab.fieldErrors.${reason}`, {
            name: def.name,
            min: def.options?.minLength,
            max: def.options?.maxLength ?? 10000,
            pattern: def.options?.pattern,
            defaultValue: "",
          });
          return text || undefined;
        },
        successMessage: t("recordWords.customField.saved"),
      });
      setInfo((prev) =>
        prev
          ? {
              ...prev,
              customFields: {
                ...(prev.customFields ?? {}),
                [fieldKey]: editValue,
              },
            }
          : prev,
      );
      // Another field can have been opened meanwhile.
      setEditingField((open) => (open === fieldKey ? null : open));
      onSaved?.();
    } catch (err) {
      if (err instanceof ActionError) {
        if (err.status === 401) return;
        setSaveError(err.message);
      } else {
        console.error(`Failed to save custom field "${fieldKey}":`, err);
        reportSaveError(t("recordWords.customField.saveFailed", { name: fieldDefs.find((d) => d.fieldKey === fieldKey)?.name ?? fieldKey }));
      }
    } finally {
      setSavingField(null);
    }
  };

  const renderFieldValue = (def: CustomFieldDef, value: unknown): string => {
    if (value === null || value === undefined || value === "") return "—";
    if (def.type === "boolean")
      return value ? t("deviceInfoTab.yes") : t("deviceInfoTab.no");
    if (def.type === "dropdown") return dropdownChoiceLabel(def, value) ?? String(value);
    if (def.type === "date" && typeof value === "string")
      return formatDateOnly(value);
    return String(value);
  };

  const renderFieldEditor = (def: CustomFieldDef) => {
    const inputClass =
      "h-8 w-full rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring";
    const id = `${formId}-field`;
    switch (def.type) {
      case "text":
        return (
          <input
            id={id}
            required={def.required}
            type="text"
            value={String(editValue ?? "")}
            onChange={(e) => setEditValue(e.target.value)}
            maxLength={def.options?.maxLength}
            className={inputClass}
            autoFocus
          />
        );
      case "number":
        return (
          <input
            id={id}
            required={def.required}
            type="number"
            value={
              editValue === null || editValue === undefined
                ? ""
                : String(editValue)
            }
            onChange={(e) =>
              setEditValue(e.target.value ? Number(e.target.value) : null)
            }
            min={def.options?.min}
            max={def.options?.max}
            className={inputClass}
            autoFocus
          />
        );
      case "boolean":
        return (
          <button
            id={id}
            type="button"
            role="switch"
            aria-checked={Boolean(editValue)}
            // The name of the field, and the word that is shown.
            aria-labelledby={`${id}-label ${id}-word`}
            autoFocus
            onClick={() => setEditValue(!editValue)}
            className={`inline-flex h-8 items-center rounded-full border px-3 text-sm transition ${
              editValue
                ? "border-primary bg-primary/10 text-primary"
                : `bg-muted ${NEUTRAL_CHIP_TEXT}`
            }`}
          >
            <span id={`${id}-word`}>{editValue ? t("deviceInfoTab.yes") : t("deviceInfoTab.no")}</span>
          </button>
        );
      case "dropdown":
        return (
          <select
            id={id}
            required={def.required}
            value={String(editValue ?? "")}
            onChange={(e) => setEditValue(e.target.value)}
            className={inputClass}
            autoFocus
          >
            <option value="">{t("deviceInfoTab.select")}</option>
            {def.options?.choices?.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        );
      case "date":
        return (
          <input
            id={id}
            required={def.required}
            type="date"
            value={String(editValue ?? "")}
            onChange={(e) => setEditValue(e.target.value)}
            className={inputClass}
            autoFocus
          />
        );
      default:
        return null;
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center rounded-lg border bg-card py-12 shadow-xs">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-3 text-sm text-muted-foreground">
            {t("deviceInfoTab.loadingDeviceDetails")}
          </p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={fetchInfo}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t("deviceInfoTab.retry")}{" "}
        </button>
      </div>
    );
  }

  const hw = info?.hardware;
  const productNumber = formatHardwareIdentityValue(hw?.productSku);
  const status = info?.status ?? "offline";
  const tags = info?.tags ?? [];

  return (
    <div className="grid grid-cols-1 gap-6 max-sm:[&_:is(dd,p,li)]:min-w-0 max-sm:[&_:is(dd,p,li)]:[overflow-wrap:anywhere] lg:grid-cols-2">
      {/* Page-level save error. Hoisted out of the Custom Fields section
          (which only renders when applicableFields.length > 0) so the
          display-name / role / field error states are always visible. */}
      {saveError && (
        // No alert of its own: the toast has said it.
        <div
          data-testid="device-info-save-error"
          className="lg:col-span-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {saveError}
        </div>
      )}
      <Section
        title={t("deviceInfoTab.system")}
        icon={<Monitor className="h-4 w-4 text-muted-foreground" />}
      >
        <InfoRow
          label={t("deviceInfoTab.hostname")}
          value={info?.hostname ?? "—"}
        />
        <div ref={displayNameRow} className="flex items-center justify-between gap-x-4 py-2 max-sm:flex-wrap">
          <dt className="text-sm text-muted-foreground">
            {editingDisplayName ? (
              <label htmlFor={`${formId}-display-name`}>{t("deviceInfoTab.displayName")}</label>
            ) : (
              t("deviceInfoTab.displayName")
            )}
          </dt>
          <dd data-focus-row="display-name" className="ml-auto min-w-0 text-sm font-medium text-right flex items-center gap-2">
            {editingDisplayName ? (
              <>
                <input
                  id={`${formId}-display-name`}
                  type="text"
                  value={displayNameDraft}
                  onChange={(e) => setDisplayNameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleSaveDisplayName();
                    if (e.key === "Escape" && !savingDisplayName) setEditingDisplayName(false);
                  }}
                  maxLength={255}
                  placeholder={t("deviceInfoTab.leaveBlankToClear")}
                  className="h-8 w-48 rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  autoFocus
                />
                <button
                  type="button"
                  onClick={handleSaveDisplayName}
                  aria-disabled={savingDisplayName}
                  aria-label={t("deviceInfoTab.saveNamed", { name: t("deviceInfoTab.displayName") })}
                  className="inline-flex h-7 w-7 items-center justify-center rounded text-primary hover:bg-primary/10 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                  title={t("deviceInfoTab.save")}
                >
                  <Check className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => { if (!savingDisplayName) setEditingDisplayName(false); }}
                  aria-disabled={savingDisplayName}
                  aria-label={t("deviceInfoTab.cancelNamed", { name: t("deviceInfoTab.displayName") })}
                  className="inline-flex h-7 w-7 items-center justify-center rounded text-muted-foreground hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                  title={t("deviceInfoTab.cancel")}
                >
                  <X className="h-4 w-4" />
                </button>
              </>
            ) : (
              <>
                <span
                  className={
                    info?.displayName ? "min-w-0 [overflow-wrap:anywhere]" : "text-muted-foreground italic"
                  }
                >
                  {info?.displayName ?? t("recordWords.notSet")}
                </span>
                {canWrite && (
                  <button
                    type="button"
                    onClick={() => {
                      setDisplayNameDraft(info?.displayName ?? "");
                      setEditingDisplayName(true);
                      setSaveError(null);
                    }}
                    className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                    data-focus-first=""
                    aria-label={t("deviceInfoTab.editDisplayName")}
                    title={t("deviceInfoTab.editDisplayName")}
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                )}
              </>
            )}
          </dd>
        </div>
        <InfoRow
          label={t("deviceInfoTab.serialNumber")}
          value={formatHardwareIdentityValue(hw?.serialNumber)}
        />
        {productNumber !== "—" && (
          <InfoRow label={t("deviceInfoTab.productSku")} value={productNumber} />
        )}
        <InfoRow
          label={t("deviceInfoTab.manufacturer")}
          value={formatHardwareIdentityValue(hw?.manufacturer)}
        />
        <InfoRow
          label={t("deviceInfoTab.model")}
          value={formatHardwareIdentityValue(hw?.model)}
        />
      </Section>

      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex items-center gap-2 mb-4">
          {(() => {
            const role = (info?.deviceRole ?? "unknown") as string;
            const RoleIcon = getDeviceRoleIcon(role);
            return <RoleIcon className="h-4 w-4 text-muted-foreground" />;
          })()}
          <h2 className="text-sm font-semibold">
            {t("deviceInfoTab.deviceRole")}
          </h2>
        </div>
        <dl className="divide-y">
          <div ref={roleRow} className="flex items-center justify-between py-2">
            <dt className="text-sm text-muted-foreground">
              {editingRole ? (
                <label htmlFor={`${formId}-role`}>{t("deviceInfoTab.role")}</label>
              ) : (
                t("deviceInfoTab.role")
              )}
            </dt>
            <dd
              data-focus-row="role"
              onKeyDown={(e) => {
                if (e.key === "Escape" && editingRole && !savingRole) setEditingRole(false);
              }}
              className="text-sm font-medium text-right flex items-center gap-2"
            >
              {editingRole ? (
                <>
                  <select
                    id={`${formId}-role`}
                    value={selectedRole}
                    onChange={(e) => setSelectedRole(e.target.value)}
                    className="h-8 w-40 rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    autoFocus
                  >
                    {DEVICE_ROLES.map((role) => (
                      <option key={role} value={role}>
                        {getDeviceRoleLabel(role)}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={handleSaveRole}
                    aria-disabled={savingRole}
                    aria-label={t("deviceInfoTab.saveNamed", { name: t("deviceInfoTab.role") })}
                    className="inline-flex h-7 w-7 items-center justify-center rounded text-primary hover:bg-primary/10 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                    title={t("deviceInfoTab.save")}
                  >
                    <Check className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => { if (!savingRole) setEditingRole(false); }}
                    aria-disabled={savingRole}
                    aria-label={t("deviceInfoTab.cancelNamed", { name: t("deviceInfoTab.role") })}
                    className="inline-flex h-7 w-7 items-center justify-center rounded text-muted-foreground hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                    title={t("deviceInfoTab.cancel")}
                  >
                    <X className="h-4 w-4" />
                  </button>
                </>
              ) : (
                <>
                  {(() => {
                    const role = (info?.deviceRole ?? "unknown") as string;
                    const RoleIcon = getDeviceRoleIcon(role);
                    // #9030: "Unknown" read as a fact about the device; it
                    // only means nothing has classified it yet.
                    if (role === "unknown") {
                      return (
                        <span className="text-sm font-normal text-muted-foreground">
                          {t("deviceInfoTab.roleNotAssessed")}
                        </span>
                      );
                    }
                    return (
                      <span className="inline-flex items-center gap-1.5 rounded-full border bg-muted/50 px-2.5 py-1 text-xs font-medium">
                        <RoleIcon className="h-3 w-3" />
                        {getDeviceRoleLabel(role)}
                      </span>
                    );
                  })()}
                  {canWrite && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedRole(info?.deviceRole ?? "unknown");
                        setEditingRole(true);
                        setSaveError(null);
                      }}
                      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                      data-focus-first=""
                      aria-label={t("deviceInfoTab.changeRole")}
                      title={t("deviceInfoTab.changeRole")}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                  )}
                </>
              )}
            </dd>
          </div>
          <div className="flex justify-between py-2">
            <dt className="text-sm text-muted-foreground">
              {t("deviceInfoTab.source")}
            </dt>
            <dd>
              <span
                className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${CHIP_TONE.neutral}`}
              >
                {getDeviceRoleSourceLabel(info?.deviceRoleSource ?? "auto")}
              </span>
            </dd>
          </div>
          {/* Fleet Designer W02 (#5652): what the device is FOR, beside the billable role. */}
          <DeviceFunctionField
            deviceId={deviceId}
            functionKey={info?.deviceFunction}
            functionSource={info?.deviceFunctionSource}
            onChanged={(next) =>
              setInfo((prev) =>
                prev
                  ? { ...prev, deviceFunction: next.functionKey, deviceFunctionSource: next.source }
                  : prev,
              )
            }
          />
        </dl>
      </div>

      {/* Warranty is administrative, so it lives here rather than on the
          Hardware tab, as one section with the purchase date (the vendor
          ship date often doubles as both). */}
      <DeviceWarrantyCard
        deviceId={deviceId}
        purchaseDate={info?.purchaseDate ?? null}
        onChanged={onWarrantyChanged}
        purchase={
          <PurchaseDateRow
            deviceId={deviceId}
            value={info?.purchaseDate ?? null}
            source={info?.purchaseDateSource ?? null}
            onSaved={(purchaseDate) => {
              setInfo((prev) =>
                prev
                  ? { ...prev, purchaseDate, purchaseDateSource: purchaseDate ? "manual" : null }
                  : prev,
              );
              onSaved?.();
            }}
          />
        }
      />

      <Section
        title={t("deviceInfoTab.operatingSystem")}
        icon={<Info className="h-4 w-4 text-muted-foreground" />}
      >
        <InfoRow
          label={t("deviceInfoTab.osType")}
          value={formatOsType(info?.osType)}
        />
        <InfoRow
          label={t("deviceInfoTab.osVersion")}
          value={
            formatDeviceDetailOsVersion(info?.osType, info?.osVersion) || "—"
          }
        />
        <InfoRow
          label={t("deviceInfoTab.osBuild")}
          value={formatOsBuild(info?.osType, info?.osVersion, info?.osBuild) ?? "—"}
        />
        <InfoRow
          label={t("deviceInfoTab.architecture")}
          value={info?.architecture ?? "—"}
        />
      </Section>

      <DeviceTimeSection
        deviceId={deviceId}
        deviceName={info?.displayName ?? info?.hostname ?? deviceId}
      />

      <Section
        title={t("deviceInfoTab.hardwareSummary")}
        icon={<Cpu className="h-4 w-4 text-muted-foreground" />}
      >
        <InfoRow
          label={t("deviceInfoTab.cpuModel")}
          value={hw?.cpuModel ?? "—"}
        />
        <InfoRow
          label={t("deviceInfoTab.coresThreads")}
          value={
            hw?.cpuCores
              ? [
                  t("deviceInfoTab.coreCount", { count: hw.cpuCores }),
                  hw.cpuThreads ? t("deviceInfoTab.threadCount", { count: hw.cpuThreads }) : null,
                ].filter(Boolean).join(" / ")
              : t("deviceInfoTab.text")
          }
        />
        <InfoRow
          label={t("deviceInfoTab.ramTotal")}
          value={formatRam(hw?.ramTotalMb)}
        />
        <InfoRow
          label={t("deviceInfoTab.diskTotal")}
          value={formatDisk(hw?.diskTotalGb)}
        />
        <GpuInfoRow value={hw?.gpuModel} />
        <InfoRow
          label={t("deviceInfoTab.motherboard")}
          value={formatMotherboard(hw)}
        />
        <InfoRow
          label={t("deviceInfoTab.biosVersion")}
          value={hw?.biosVersion ?? "—"}
        />
      </Section>

      {/* Power / battery current state (#2142) — only for devices that actually
          have a battery. Desktops (present: false) and never-reported devices
          (null) omit the section entirely. */}
      {info?.batteryStatus?.present && (
        <Section
          title={t("deviceInfoTab.power")}
          icon={<BatteryCharging className="h-4 w-4 text-muted-foreground" />}
        >
          <InfoRow
            label={t("deviceInfoTab.batteryCharge")}
            value={
              typeof info.batteryStatus.percent === "number"
                ? `${Math.round(info.batteryStatus.percent)}%`
                : t("deviceInfoTab.text")
            }
          />
          <InfoRow
            label={t("deviceInfoTab.chargingState")}
            value={
              info.batteryStatus.chargingState
                ? t(/* i18n-dynamic */ `recordWords.battery.${info.batteryStatus.chargingState}`)
                : t("deviceInfoTab.text")
            }
          />
          <InfoRow
            label={t("deviceInfoTab.powerSource")}
            value={
              info.batteryStatus.pluggedIn === undefined
                ? t("deviceInfoTab.text")
                : info.batteryStatus.pluggedIn
                  ? t("deviceInfoTab.acPluggedIn")
                  : t("deviceInfoTab.battery")
            }
          />
          {typeof info.batteryStatus.timeRemainingMinutes === "number" && (
            <InfoRow
              label={t("deviceInfoTab.timeRemaining")}
              value={formatBatteryDuration(
                info.batteryStatus.timeRemainingMinutes,
              )}
            />
          )}
          {typeof info.batteryStatus.timeToFullMinutes === "number" && (
            <InfoRow
              label={t("deviceInfoTab.timeToFull")}
              value={formatBatteryDuration(
                info.batteryStatus.timeToFullMinutes,
              )}
            />
          )}
          <InfoRow
            label={t("deviceInfoTab.lastReported")}
            value={formatDate(info.batteryStatus.reportedAt, timeZone)}
          />
        </Section>
      )}

      {/* VPN clients (#2139) — full list from cached network inventory:
          connected tunnels first, then clients that are running with no tunnel
          up. Only rendered when at least one VPN was reported. */}
      {(() => {
        const vpns = vpnList(info?.activeVpns);
        if (vpns.length === 0) return null;
        return (
          <Section
            title={t("deviceInfoTab.vpn")}
            icon={<Lock className="h-4 w-4 text-muted-foreground" />}
          >
            <div className="space-y-4" data-testid="device-vpn-section">
              {vpns.map((vpn) => {
                const Icon = getVpnProviderIcon(vpn.provider);
                return (
                  <div
                    key={`${vpn.provider}:${vpn.interfaceName}`}
                    className={`rounded-md border p-3${vpn.active ? "" : " bg-muted/30"}`}
                    data-vpn-active={vpn.active ? "true" : "false"}
                    data-testid={`device-vpn-row-${vpn.provider}`}
                  >
                    <div className="mb-2 flex items-center gap-2">
                      <Icon
                        className="h-4 w-4 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span className="text-sm font-semibold">
                        {getVpnProviderLabel(vpn.provider)}
                      </span>
                    </div>
                    <dl className="divide-y">
                      <InfoRow
                        label={t("deviceInfoTab.vpnState")}
                        value={
                          vpn.active
                            ? t("deviceInfoTab.vpnConnected")
                            : isVpnTunnelStateUnknown(vpn)
                              ? t("deviceInfoTab.vpnClientRunning")
                              : t("deviceInfoTab.vpnDisconnected")
                        }
                      />
                      {vpn.interfaceName && (
                        <InfoRow
                          label={t("deviceInfoTab.interface")}
                          value={vpn.interfaceName}
                        />
                      )}
                      {vpn.ipv4 && (
                        <InfoRow
                          label={t("deviceInfoTab.vpnIpv4")}
                          value={vpn.ipv4}
                        />
                      )}
                      {vpn.ipv6 && (
                        <InfoRow
                          label={t("deviceInfoTab.vpnIpv6")}
                          value={vpn.ipv6}
                        />
                      )}
                      {vpn.dnsName && (
                        <InfoRow
                          label={t("deviceInfoTab.vpnDnsName")}
                          value={vpn.dnsName}
                        />
                      )}
                      <InfoRow
                        label={t("deviceInfoTab.detectionSource")}
                        value={vpn.detectionSource}
                      />
                      <InfoRow
                        label={t("deviceInfoTab.lastReported")}
                        value={formatDate(vpn.reportedAt, timeZone)}
                      />
                    </dl>
                  </div>
                );
              })}
            </div>
          </Section>
        );
      })()}

      <Section
        title={t("deviceInfoTab.agent")}
        icon={<Shield className="h-4 w-4 text-muted-foreground" />}
      >
        <InfoRow
          label={t("deviceInfoTab.agentVersion")}
          value={info?.agentVersion ?? "—"}
        />
        {info &&
        isAgentUpdateStuck({
          targetVersion: info.updateAttemptTargetVersion,
          startedAt: info.updateAttemptStartedAt,
          lastAttemptAt: info.updateAttemptLastAt,
        }) ? (
          <div
            data-testid="update-stuck"
            role="status"
            className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground"
          >
            {t("deviceInfoTab.updateStuck", {
              target: info.updateAttemptTargetVersion,
              // #7214 (paper cut #22): use the same shared date style as the
              // Last Seen / Enrolled rows below, instead of the locale-default
              // format (which can include seconds and a different order).
              since: formatDate(info.updateAttemptStartedAt, timeZone),
              attempts: info.updateAttemptCount ?? 1,
            })}
          </div>
        ) : null}
        {info?.updateOfferWithheldReason ? (
          <div
            data-testid="update-offer-withheld"
            role="status"
            className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground"
          >
            {(() => {
              const since = info.updateOfferWithheldSince
                ? formatDay(info.updateOfferWithheldSince, { timeZone })
                : "—";
              switch (info.updateOfferWithheldReason) {
                case "os_below_minimum":
                  return t("deviceInfoTab.updateOfferWithheldOs", { since });
                case "os_version_unknown":
                  return t("deviceInfoTab.updateOfferWithheldOsUnknown", { since });
                default:
                  return t("deviceInfoTab.updateOfferWithheld", { since });
              }
            })()}
          </div>
        ) : null}
        <InfoRow
          label={t("deviceInfoTab.watchdogVersion")}
          value={formatWatchdogVersion(info?.watchdogVersion, t)}
        />
        <InfoRow
          label={t("deviceInfoTab.helperVersion")}
          value={info?.helperVersion?.trim() || "—"}
        />
        {/* #10190 W01: whether Breeze Assist can draw prompts here, from the
            last-reported helper state (not the live per-session renderer). */}
        <AssistStatusRow
          helperVersion={info?.helperVersion}
          helperInstallIssue={info?.helperInstallIssue}
        />
        {/* #6925, #10183, #10185: the agent reports why Assist is not
            installed or not running. */}
        {info?.helperInstallIssue ? (
          <div
            data-testid="helper-install-issue"
            role="status"
            className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground"
          >
            {(() => {
              const since = info.helperInstallIssueSince
                ? formatDay(info.helperInstallIssueSince, { timeZone })
                : "—";
              switch (helperInstallIssueKey(info.helperInstallIssue)) {
                case "awaitingServerOffer":
                  return t("deviceInfoTab.helperInstallIssue.awaitingServerOffer", { since });
                case "installAbandoned":
                  return t("deviceInfoTab.helperInstallIssue.installAbandoned", { since });
                case "webview2Outdated":
                  return t("deviceInfoTab.helperInstallIssue.webview2Outdated", { since });
                case "crashLoop":
                  return t("deviceInfoTab.helperInstallIssue.crashLoop", { since });
                case "unmanagedInstall":
                  return t("deviceInfoTab.helperInstallIssue.unmanagedInstall", { since });
                case "noDesktopSession":
                  return t("deviceInfoTab.helperInstallIssue.noDesktopSession", { since });
                default:
                  return t("deviceInfoTab.helperInstallIssue.unknown", { since });
              }
            })()}
          </div>
        ) : null}
        <WatchdogInstallNotice watchdogInstall={info?.watchdogInstall} />
        <ControlPlaneBlockNotice block={info?.controlPlaneBlock} />
        <PlaintextServerConnectionNotice connection={info?.plaintextServerConnection} />
        <LogShippingRow logShipping={info?.logShipping} />
        {info?.logsNotArriving ? (
          <div className="flex justify-between py-2">
            <dt className="text-sm text-muted-foreground">
              {t("deviceInfoTab.logsNotArriving.label")}
            </dt>
            <dd data-testid="logs-not-arriving" className="text-sm text-right">
              {t("deviceInfoTab.logsNotArriving.text", {
                since: formatDate(info.logsNotArriving.since, timeZone),
              })}
            </dd>
          </div>
        ) : null}
        <div className="flex justify-between py-2">
          <dt className="text-sm text-muted-foreground">
            {t("deviceInfoTab.status")}
          </dt>
          <dd>
            <span
              className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${STATUS_PILL[STATUS_ROLE[status as DeviceStatus] ?? "neutral"]}`}
            >
              {status.charAt(0).toUpperCase() + status.slice(1)}
            </span>
          </dd>
        </div>
        <InfoRow
          label={t("deviceInfoTab.lastSeen")}
          value={formatDate(info?.lastSeenAt, timeZone)}
        />
        <InfoRow
          label={t("deviceInfoTab.enrolled")}
          value={formatDate(info?.enrolledAt, timeZone)}
        />
        <InfoRow
          label={t("deviceInfoTab.systemUptime")}
          value={formatUptime(info?.uptimeSeconds)}
        />
        <InfoRow
          label={t("deviceInfoTab.loggedInUser")}
          value={info?.lastUser ?? "—"}
        />
      </Section>

      {info?.osType === "macos" && info?.desktopAccess && (
        <Section
          title={t("deviceInfoTab.desktopAccess")}
          badge={desktopMaturity ? <MaturityBadge feature={desktopMaturity} /> : null}
          icon={<Monitor className="h-4 w-4 text-muted-foreground" />}
        >
          <InfoRow
            label={t("deviceInfoTab.mode")}
            value={formatDesktopAccessMode(info.desktopAccess.mode, t)}
          />
          <InfoRow
            label={t("deviceInfoTab.loginUiReachable")}
            value={
              info.desktopAccess.loginUiReachable
                ? t("deviceInfoTab.yes")
                : t("deviceInfoTab.no")
            }
          />
          <InfoRow
            label={t("deviceInfoTab.virtualDisplay")}
            value={
              info.desktopAccess.virtualDisplayReady
                ? t("deviceInfoTab.ready")
                : t("deviceInfoTab.notReady")
            }
          />
          <InfoRow
            label={t("deviceInfoTab.remoteDesktopPermission")}
            value={
              info.desktopAccess.remoteDesktopPermission == null
                ? t("deviceInfoTab.unknown")
                : info.desktopAccess.remoteDesktopPermission
                  ? t("deviceInfoTab.granted")
                  : t("deviceInfoTab.missing")
            }
          />
          <InfoRow
            label={t("deviceInfoTab.reason")}
            value={
              info.desktopAccess.reason === "unsupported_os"
                ? t("deviceInfoTab.reasonLoginWindow")
                : formatDesktopAccessReason(info.desktopAccess.reason, t)
            }
          />
          <InfoRow
            label={t("deviceInfoTab.lastChecked")}
            value={formatDate(info.desktopAccess.checkedAt, timeZone)}
          />
          {info.desktopAccess.mode === "unavailable" && (
            <div className="pt-3">
              <div className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                <p className="text-sm text-warning-ink">
                  {info.desktopAccess.reason === "unsupported_os"
                    ? t("remote:connectDesktopButton.unavailable.unsupportedOs")
                    : info.desktopAccess.reason === "manual_install"
                      ? t(
                          "deviceInfoTab.loginWindowReachabilityIsOnlyAdvertised",
                        )
                      : info.desktopAccess.reason === "missing_entitlement"
                        ? t("deviceInfoTab.theNativeLoginWindowDesktopPath")
                        : t("deviceInfoTab.theNativeLoginWindowDesktopPath2")}
                </p>
              </div>
            </div>
          )}
        </Section>
      )}

      {info?.osType === "macos" && info?.tccPermissions && (
        <MacOSPermissionsCard
          deviceId={deviceId}
          tccPermissions={info.tccPermissions}
          formatDate={(value) => formatDate(value, timeZone)}
        />
      )}

      <DeviceTagsCard
        deviceId={deviceId}
        tags={tags}
        onSaved={(next) => {
          setInfo((prev) => (prev ? { ...prev, tags: next } : prev));
          onSaved?.();
        }}
      />

      {fields.error && (
        <section className="lg:col-span-2" aria-label={t("deviceInfoTab.customFields")}>
          <LoadErrorState
            error={fields.error}
            onRetry={fields.reload}
            title={t("deviceInfoTab.customFieldsLoadFailed")}
            size="sm"
            testId="device-custom-fields-error"
          />
        </section>
      )}
      {applicableFields.length > 0 && (
        <div ref={customFieldsCard} className="rounded-lg border bg-card p-6 shadow-xs lg:col-span-2">
          <div className="flex items-center gap-2 mb-4">
            <ListChecks className="h-4 w-4 text-muted-foreground" />
            <h2 className="text-sm font-semibold">
              {t("deviceInfoTab.customFields")}
            </h2>
          </div>
          <dl className="divide-y">
            {applicableFields.map((def) => {
              const currentValue =
                info?.customFields?.[def.fieldKey] ?? def.defaultValue ?? null;
              const isEditing = editingField === def.fieldKey;

              return (
                <div
                  key={def.fieldKey}
                  className="flex items-center justify-between gap-x-4 py-2 max-sm:flex-wrap"
                >
                  <dt className="min-w-0 text-sm text-muted-foreground max-sm:[overflow-wrap:anywhere] sm:max-w-3/5">
                    {isEditing ? (
                      <label id={`${formId}-field-label`} htmlFor={`${formId}-field`}>{def.name}</label>
                    ) : (
                      def.name
                    )}
                    {def.required && (
                      <span className="ml-1 text-warning-ink">
                        {t("deviceInfoTab.text2")}
                      </span>
                    )}
                  </dt>
                  <dd
                    data-focus-row={def.fieldKey}
                    onKeyDown={(e) => {
                      if (e.key === "Escape" && isEditing && savingField !== def.fieldKey) setEditingField(null);
                    }}
                    className="ml-auto min-w-0 text-sm font-medium text-right flex items-center gap-2"
                  >
                    {isEditing ? (
                      <>
                        <div className="w-48">{renderFieldEditor(def)}</div>
                        <button
                          type="button"
                          onClick={() => handleSaveField(def.fieldKey)}
                          aria-disabled={savingField !== null}
                          aria-label={t("deviceInfoTab.saveNamed", { name: def.name })}
                          className="inline-flex h-7 w-7 items-center justify-center rounded text-primary hover:bg-primary/10 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                          title={t("deviceInfoTab.save")}
                        >
                          <Check className="h-4 w-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => { if (savingField !== def.fieldKey) setEditingField(null); }}
                          aria-disabled={savingField === def.fieldKey}
                          aria-label={t("deviceInfoTab.cancelNamed", { name: def.name })}
                          className="inline-flex h-7 w-7 items-center justify-center rounded text-muted-foreground hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                          title={t("deviceInfoTab.cancel")}
                        >
                          <X className="h-4 w-4" />
                        </button>
                      </>
                    ) : (
                      <>
                        <span className="min-w-0 [overflow-wrap:anywhere]" data-testid={`device-custom-field-value-${def.fieldKey}`}>
                          {renderFieldValue(def, currentValue)}
                        </span>
                        {canWrite && (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingField(def.fieldKey);
                              setEditValue(currentValue);
                              setSaveError(null);
                            }}
                            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                            data-focus-first=""
                            aria-label={t("deviceInfoTab.editNamed", { name: def.name })}
                            title={t("deviceInfoTab.edit")}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </>
                    )}
                  </dd>
                </div>
              );
            })}
          </dl>
        </div>
      )}
    </div>
  );
}
