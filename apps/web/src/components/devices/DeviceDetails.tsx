import TopologyEntry from '../topology/TopologyEntry';
import type { FeatureKey } from "@breeze/shared";
import { useState, useEffect, useMemo, useReducer, useRef, useCallback, type JSX, type ReactNode } from "react";
import { parseHashGrammar, writeHashKeys } from "@/lib/hashParams";
import { useHashState } from "@/lib/useHashState";
import { eventLogFilterFromHash } from "@/lib/deviceEventLogLink";
import { usePermissions } from "@/lib/permissions";
import { seedRouterHistoryState, URL_CHANGE_EVENT } from "@/lib/replaceUrl";
import { claimSamePageHistory } from "@/lib/samePageHistory";
import { fetchWithAuth } from "../../stores/auth";
import {
  Monitor,
  Container,
  Cpu,
  Database,
  MemoryStick,
  HardDrive,
  Clock,
  AlertTriangle,
  Terminal,
  Package,
  Activity,
  FileText,
  ScrollText,
  Network,
  CheckCircle,
  Bug,
  Info,
  Server,
  Shield,
  User,
  Layers,
  Timer,
  Usb,
  Ticket,
  TrendingUp,
  HeartPulse,
  ShieldCheck,
  Link2,
  Cloud,
  History,
  Bot,
} from "lucide-react";
import { formatPercent } from "@/lib/i18n/format";
import { formatUptime } from "../../lib/utils";
import type { Device, DeviceStatus } from "./deviceTypes";
import { formatDate, formatDateTime } from "@/lib/dateTimeFormat";
import DeviceActions, { type DeviceActionOptions } from "./DeviceActions";
import DeviceInfoTab from "./DeviceInfoTab";
import DeviceHardwareInventory from "./DeviceHardwareInventory";
import DeviceSoftwareInventory from "./DeviceSoftwareInventory";
import DevicePatchStatusTab from "./DevicePatchStatusTab";
import DeviceVulnerabilitiesTab from "./DeviceVulnerabilitiesTab";
import DeviceOneDriveTab from "./DeviceOneDriveTab";
import DeviceSecurityTab from "./DeviceSecurityTab";
import DeviceAlertHistory from "./DeviceAlertHistory";
import DeviceActivityFeed from "./DeviceActivityFeed";
import DeviceAiActivitySignal from "./DeviceAiActivitySignal";
import DeviceQueuedActions from "./DeviceQueuedActions";
import DeviceOverviewState from "./DeviceOverviewState";
import DeviceScriptHistory from "./DeviceScriptHistory";
import DevicePerformanceGraphs from "./DevicePerformanceGraphs";
import DeviceEventLogViewer from "./DeviceEventLogViewer";
import DeviceLogsTab from "./DeviceLogsTab";
import DeviceNetworkConnections from "./DeviceNetworkConnections";
import DeviceFilesystemTab from "./DeviceFilesystemTab";
import DeviceManagementTab from "./DeviceManagementTab";
import DeviceEffectiveConfigTab from "./DeviceEffectiveConfigTab";
import DeviceIpHistoryTab from "./DeviceIpHistoryTab";
import DeviceChangeHistoryTab from "./DeviceChangeHistoryTab";
import DeviceBootPerformanceTab from "./DeviceBootPerformanceTab";
import DevicePlaybookHistory from "./DevicePlaybookHistory";
import DevicePeripheralsTab from "./DevicePeripheralsTab";
import DeviceWorkloadsTab from "./DeviceWorkloadsTab";
import DeviceRestorePointAttempts from "./DeviceRestorePointAttempts";
import WispTalkButton from "@/components/wisp/WispTalkButton";
import DeviceUserIdleStat from "./DeviceUserIdleStat";
import DeviceHeaderFacts from "./DeviceHeaderFacts";
import DeviceAssetRecord from "./DeviceAssetRecord";
import { DEVICE_HEADER_CLASS, deviceName, hasLastSeen, useDeviceHeader } from "./DeviceRecordHeader";
import { DEVICE_WARRANTY_SECTION_ID, revealDeviceTab } from "./revealDeviceTab";
import { navigateTo } from "@/lib/navigation";
import { decodeScriptExecutionId } from "@/lib/deviceScriptsLink";
import {
  RecordPage,
  permittedTabs,
  recordTabInHash,
  useActiveRecordTab,
  useRecordHash,
  type RecordPageProps,
  type RecordSource,
  type RecordTab,
} from "../shared/record";
import { withRecordTab, type OwnKeys } from "../shared/record/recordTabHash";
import DeviceBackupTab from "../backup/DeviceBackupTab";
import DeviceTicketsTab from "../tickets/DeviceTicketsTab";
import OperatorTaskActivityFeed from "../aiOperator/OperatorTaskActivityFeed";
import DeviceAnomaliesPanel from "./DeviceAnomaliesPanel";
import DeviceStorageCard from "./storage/DeviceStorageCard";
import { useMlFeatureFlags } from "@/hooks/useMlFeatureFlags";
import type { DeviceTabCounts } from "./deviceTabCounts";
import DeviceReliabilityPanel from "./DeviceReliabilityPanel";
import DeviceMonitoringTab from "./DeviceMonitoringTab";
import DeviceComplianceTab from "./DeviceComplianceTab";
import DeviceLinkedProfilesTab from "./DeviceLinkedProfilesTab";
import { useTranslation } from "react-i18next";
import "../../lib/i18n";
import { Puzzle } from "lucide-react";
import ExtensionSlotHost, {
  useExtensionSlotDescriptors,
} from "../extensions/ExtensionSlotHost";

type CoreTab =
  | "overview"
  | "details"
  | "hardware"
  | "software"
  | "patches"
  | "vulnerabilities"
  | "security"
  | "management"
  | "effective-config"
  | "onedrive"
  | "alerts"
  | "anomalies"
  | "scripts"
  | "performance"
  | "eventlog"
  | "topology"
  | "monitoring"
  | "compliance"
  | "activities"
  | "connections"
  | "filesystem"
  | "ip-history"
  | "change-history"
  | "boot-performance"
  | "playbooks"
  | "peripherals"
  | "workloads"
  | "system-restore"
  | "backup"
  | "linked-profiles"
  | "tickets"
  | "operator-tasks";

/**
 * Extension-contributed `device.detail.tabs` tab id:
 * `ext:<extensionName>:<contributionId>` (contributionId is
 * ExtensionSlotDescriptor.key without the extension-name prefix duplicated —
 * see `ExtensionSlotDescriptor.key`, which this literally embeds via
 * `` `ext:${descriptor.key}` ``). Existence is NOT tracked in this closed
 * union — the registry (via `useExtensionSlotDescriptors`) is the source of
 * truth. An `ext:...` id with no matching enabled descriptor (extension
 * disabled/withdrawn after the hash was set) simply renders nothing, same
 * no-oracle posture as ExtensionPageHost.
 */
type ExtTab = `ext:${string}`;

type Tab = CoreTab | ExtTab;

/** What this component describes of the record; the page that read the device adds its source and its home list. */
export type DeviceRecordLayout = Omit<
  Extract<RecordPageProps<Device>, { status: unknown; tabs: unknown }>,
  keyof RecordSource<Device> | "home"
>;

type DeviceDetailsProps = {
  device: Device;
  timezone?: string;
  /** Passed straight to DeviceActions, whose confirms may add their answers (`opts`). */
  onAction?: (action: string, device: Device, opts?: DeviceActionOptions) => void;
  /**
   * Timestamp of the newest CPU/RAM sample behind `device.cpuPercent` /
   * `ramPercent`; `null` = the device has no sample in the last 24h. Omitted =
   * the caller cannot say, so only the offline rule applies (#9026).
   */
  metricsSampledAt?: string | null;
  /** The user's working org (null = fleet view); drives the scope cue (#9027). */
  workingOrgId?: string | null;
  /** Switch the working org to this device's org and stay on the record. */
  onSwitchToDeviceOrg?: () => void;
  /** A field was saved in the Details tab; the page refetches the device in
   *  place so the header reflects it. */
  onDeviceUpdated?: () => void;
  /** Mounts the shared layout with the page's own source. Without it the device is drawn as it was given. */
  renderRecord?: (layout: DeviceRecordLayout) => JSX.Element;
};

// A sample is written on every heartbeat that carries metrics (60s by
// default, routes/agents/heartbeat.ts). Twice the API's 5-minute offline
// threshold (services/deviceLiveness) tolerates a lengthened heartbeat or a
// skipped sample without flapping to "—", while a genuinely stale number
// still never reads as live.
export const METRIC_SAMPLE_FRESH_MS = 10 * 60 * 1000;

/** Whether the header's CPU/RAM numbers describe the machine right now (#9026). */
export function metricsAreCurrent(
  status: DeviceStatus,
  sampledAt: string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (status === "offline" || status === "decommissioned") return false;
  if (sampledAt === undefined) return true;
  if (!sampledAt) return false;
  const at = Date.parse(sampledAt);
  return Number.isFinite(at) && now - at <= METRIC_SAMPLE_FRESH_MS;
}

function formatLastSeen(dateString: string, timezone?: string): string {
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return dateString;

  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / (1000 * 60));
  const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  if (diffMins < 1) return "Just now";
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;
  if (diffDays < 7) return `${diffDays}d ago`;
  return formatDate(date, timezone ? { timeZone: timezone } : undefined);
}

const VALID_TABS: CoreTab[] = [
  "overview",
  "details",
  "hardware",
  "software",
  "patches",
  "vulnerabilities",
  "security",
  "management",
  "effective-config",
  "onedrive",
  "alerts",
  "scripts",
  "performance",
  "anomalies",
  "eventlog",
  "topology",
  "monitoring",
  "compliance",
  "activities",
  "connections",
  "filesystem",
  "ip-history",
  "change-history",
  "boot-performance",
  "playbooks",
  "peripherals",
  "workloads",
  "system-restore",
  "backup",
  "linked-profiles",
  "tickets",
  "operator-tasks",
];

// Mirrors the character set an `ExtensionSlotDescriptor.key` can contain:
// `extensionName` (packages/extension-sdk NAME_RE: `[a-z][a-z0-9-]{1,31}`)
// plus `:` plus `contributionId` (an `identifier`, or the `slot:element`
// fallback key — both draw only from `[a-z0-9._:-]`). Hash-safe: none of
// these characters are touched by `location.hash` normalization, and none
// collide with the `/` this module's own hash format uses as a separator
// (see `anomalyIdFromHash`'s sibling `<tab>/<rest>` shape).
const EXT_TAB_RE = /^ext:[a-z][a-z0-9-]{1,31}:[a-z0-9._:-]+$/;

// Pure hash parsers (leading `#` already stripped by useHashState) so they are
// SSR-safe — the hash is adopted post-mount by the hook (#2421). Exported for
// direct unit-testing of the hash round-trip without mounting the (heavy)
// full component.
export function tabFromHash(hash: string): Tab | undefined {
  // `&k=v` filters may follow the tab segment (`#eventlog&from=…`); strip them.
  const seg = hash.split("/")[0]?.split("&")[0] ?? "";
  if (seg === "chat") return "tickets";
  if (VALID_TABS.includes(seg as CoreTab)) return seg as CoreTab;
  if (EXT_TAB_RE.test(seg)) return seg as ExtTab;
  return undefined;
}

function anomalyIdFromHash(hash: string): string | undefined {
  const [tab, anomalyId] = hash.split("/");
  return tab === "anomalies" && anomalyId ? anomalyId : undefined;
}

// #13090 (contract C6) — `#performance/storage` selects the Performance tab
// (tabFromHash reads only the first segment) and focuses its Storage card.
export function performanceSectionFromHash(hash: string): "storage" | undefined {
  const [tab, section] = hash.split("/");
  return tab === "performance" && section === "storage" ? "storage" : undefined;
}

// #4886 — mirrors anomalyIdFromHash: `#scripts/<executionId>` both selects the
// Scripts tab (via tabFromHash, which only looks at the first segment) and
// tells DeviceScriptHistory which execution to auto-open/highlight, so a
// post-run redirect lands the operator watching the right row rather than a
// generic tab switch. The segment is percent-decoded — deviceScriptsHash()
// (the only writer) percent-encodes it, so this must reverse that or a
// highlight for any id needing an escape would silently never match.
function scriptExecutionIdFromHash(hash: string): string | undefined {
  const [tab, executionId] = hash.split("/");
  return tab === "scripts" ? decodeScriptExecutionId(executionId) : undefined;
}

/** One cell of the Overview stat strip; an unknown value is muted so the eye
 *  lands on the stats that are actually there. */
function HeaderStat({
  icon,
  label,
  value,
  title,
  testId,
}: {
  icon: ReactNode;
  label: string;
  value: string;
  title?: string;
  testId?: string;
}) {
  const unknown = value === "—";
  return (
    <div className="min-w-0">
      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <span className="shrink-0" aria-hidden="true">
          {icon}
        </span>
        <span className="min-w-0 truncate">{label}</span>
      </div>
      <p
        data-testid={testId}
        title={title}
        className={`mt-1 truncate text-lg font-semibold tabular-nums ${
          unknown ? "text-muted-foreground/60" : ""
        }`}
      >
        {value}
      </p>
    </div>
  );
}

export default function DeviceDetails({
  device,
  timezone,
  onAction,
  metricsSampledAt,
  workingOrgId,
  onSwitchToDeviceOrg,
  onDeviceUpdated,
  renderRecord,
}: DeviceDetailsProps) {
  // #9027: the record is in another org than the one the user is working in
  // (fleet view has no working org, so it never shows the cue).
  const scopeMismatch =
    workingOrgId != null && device.orgId !== "" && workingOrgId !== device.orgId;
  const { t } = useTranslation("devices");
  const statsCurrent = metricsAreCurrent(device.status, metricsSampledAt);
  const formatStat = (value: number | null) =>
    statsCurrent && value !== null && Number.isFinite(value)
      ? formatPercent(value / 100, { minimumFractionDigits: 1, maximumFractionDigits: 1 })
      : "—";
  const lastSeenValid = hasLastSeen(device);
  // Enabled `device.detail.tabs` contributions, deterministically ordered.
  // Never throws — a registry failure or zero enabled contributions simply
  // appends no extension tabs (see useExtensionSlotDescriptors).
  const extensionTabDescriptors = useExtensionSlotDescriptors("device.detail.tabs", 1);
  // Old `#chat[/<id>]` links are Tickets links now. Before `useRecordHash`, so
  // that it, and the Tickets tab after it, read the new form.
  useHashState<undefined>(undefined, (hash) => {
    const legacy = parseHashGrammar(hash, ["chat"]);
    if (legacy.tab === "chat") {
      const next = writeHashKeys("#tickets", { chat: legacy.selection ? [legacy.selection] : null }, ["tickets"]);
      window.history.replaceState(window.history.state, "", next);
    }
    return undefined;
  });
  const place = useRecordHash();
  const hashTab = tabFromHash(place.hash);
  const focusedAnomalyId = anomalyIdFromHash(place.hash);
  const highlightedExecutionId = scriptExecutionIdFromHash(place.hash);
  const performanceSection = performanceSectionFromHash(place.hash);
  // Wave F (#9791): `#eventlog[/<source>]&from=&to=` hands the reliability
  // scoring window (and, where one exists, the exact source) to the Event log tab.
  const eventLogFilter = useMemo(() => eventLogFilterFromHash(place.hash), [place.hash]);
  // Whether the Overview Activity rail is collapsed to its thin vertical bar.
  // Starts collapsed so the page paints at full width during the async load and
  // never flashes a rail that then vanishes (the v0.85.0 stretch bug). Once the
  // feed loads, the data-driven default opens it when there's content; an empty
  // device simply stays collapsed with zero motion.
  const [activityCollapsed, setActivityCollapsed] = useState(true);
  // Set once the user clicks the collapse/expand affordance, so a manual choice
  // wins over the data-driven default for the rest of this device's view. Reset
  // per device below (no cross-device persistence).
  const activityUserToggled = useRef(false);

  const handleActivityHasContent = useCallback((hasContent: boolean) => {
    if (activityUserToggled.current) return;
    setActivityCollapsed(!hasContent);
  }, []);

  const toggleActivityCollapsed = useCallback(() => {
    activityUserToggled.current = true;
    setActivityCollapsed((c) => !c);
  }, []);

  // Re-derive the rail state for each device: forget any manual toggle and drop
  // back to the collapsed-during-load default until the new device's feed reports.
  useEffect(() => {
    activityUserToggled.current = false;
    setActivityCollapsed(true);
  }, [device.id]);

  // Placement and warranty are header facts whose records are edited on the
  // Details tab; a save there bumps this so the header reloads them.
  const [factsVersion, bumpFactsVersion] = useReducer((n: number) => n + 1, 0);

  // Use provided timezone or browser default
  const effectiveTimezone =
    timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

  // Linked Profiles only means something for a device that is actually in a
  // link group — a multi-boot peer, or a member of a vm_host group (#2865).
  // Everything else would land on a two-paragraph "not part of a linked group"
  // explainer, so the tab is omitted entirely rather than rendered dead.
  const isLinked = device.linkGroupId != null;

  // "Needs attention" counts per signal tab (GET /devices/:id/tab-counts).
  // Drives the badges and the promotion of by-default-empty tabs (Anomalies,
  // Tickets, Operator Tasks) into the primary row. Best-effort: a failed
  // request simply leaves every count undefined and the layout at its default.
  // Re-fetched on every tab switch so acting inside a tab (resolving alerts,
  // closing a ticket) is reflected on the next navigation without a reload;
  // the previous counts are kept meanwhile so the row does not flicker.
  const [tabCounts, setTabCounts] = useState<DeviceTabCounts | null>(null);
  // Bumped by a tab that mutates a counted signal in place (resolving an
  // anomaly) so the badge refreshes without waiting for a tab switch.
  const [tabCountsNonce, setTabCountsNonce] = useState(0);
  const refreshTabCounts = useCallback(() => setTabCountsNonce((n) => n + 1), []);
  // Sweep E1: the API count is device-scoped and does not know whether
  // anomaly detection is on for the org — going through
  // isMlFeatureEnabledForOrg on the tab-counts route would open a second
  // pooled connection (readWithPartnerAxisVisibility's system-context
  // escalation) inside the request's own transaction on every device-page
  // load, the same double-hold pattern that wedged US prod (#6671). Zero the
  // badge here instead, using the SAME client-side signal
  // DeviceAnomaliesPanel already uses to render "Anomaly detection
  // disabled".
  const mlFlags = useMlFeatureFlags();
  const anomaliesDisabled = mlFlags.isDisabled("ml.anomalies.enabled");
  useEffect(() => {
    setTabCounts(null);
  }, [device.id]);

  // Curated layout: only `primary` tabs sit in the row; everything else is
  // grouped inside "More" under these section headers. A `promoteOnCount`
  // tab joins the row when its count is non-zero, so Anomalies / Tickets /
  // Operator Tasks stop taking prime real estate while empty but surface the
  // moment they have something to show.
  const groups = {
    monitoring: t("deviceDetails.tabGroups.monitoring"),
    inventory: t("deviceDetails.tabGroups.inventory"),
    management: t("deviceDetails.tabGroups.management"),
    history: t("deviceDetails.tabGroups.history"),
    extensions: t("deviceDetails.tabGroups.extensions"),
  };
  // A tab this device has no use for is not offered, but a link to it opens it:
  // its panel says why there is nothing.
  const offers = (tab: CoreTab, useful: boolean) => useful || hashTab === tab;
  const promoted = (count: number | undefined) => (count ?? 0) > 0;

  type DeviceTab = Omit<RecordTab<Device>, "id" | "render" | "secondary" | "separator"> & { id: Tab; primary?: boolean };
  const offered: DeviceTab[] = [
    // --- Summary ---
    {
      id: "overview",
      primary: true,
      label: t("deviceDetails.overview"),
      icon: <Monitor className="h-4 w-4" />,
    },
    {
      id: "details",
      primary: true,
      label: t("deviceDetails.details"),
      icon: <Info className="h-4 w-4" />,
      title: t("deviceDetails.osNetworkAndSystemDetails"),
    },
    ...(isLinked
      ? [
          {
            id: "linked-profiles" as Tab,
            primary: true,
            label: t("deviceDetails.linkedProfiles"),
            icon: <Link2 className="h-4 w-4" />,
            title: t("deviceDetails.multiBootOsProfilesLinkedTo"),
          },
        ]
      : []),
    // --- Monitoring ---
    {
      id: "performance",
      primary: true,
      group: groups.monitoring,
      label: t("deviceDetails.performance"),
      icon: <Activity className="h-4 w-4" />,
      title: t("deviceDetails.cpuRamAndDiskUsageOver"),
    },
    {
      id: "alerts",
      primary: true,
      group: groups.monitoring,
      count: tabCounts?.alerts,
      label: t("deviceDetails.alerts"),
      icon: <AlertTriangle className="h-4 w-4" />,
      title: t("deviceDetails.alertHistoryForThisDevice"),
    },
    {
      id: "anomalies",
      // sweep E1: never promote/badge on a stale open-episode count once
      // detection is confirmed off for this org — the panel itself would
      // just say "disabled" under it.
      primary: !anomaliesDisabled && promoted(tabCounts?.anomalies),
      group: groups.monitoring,
      count: anomaliesDisabled ? 0 : tabCounts?.anomalies,
      label: t("deviceDetails.anomalies"),
      icon: <TrendingUp className="h-4 w-4" />,
      title: t("deviceDetails.metricAnomalySignalsForThisDevice"),
    },
    {
      id: "tickets",
      hashKeys: ["chat"],
      primary: promoted(tabCounts?.tickets),
      group: groups.monitoring,
      count: tabCounts?.tickets,
      label: t("deviceDetails.tickets"),
      icon: <Ticket className="h-4 w-4" />,
      title: t("deviceDetails.ticketsLinkedToThisDevice"),
    },
    {
      id: "operator-tasks",
      primary: promoted(tabCounts?.operatorTasks),
      group: groups.monitoring,
      count: tabCounts?.operatorTasks,
      label: t("deviceDetails.operatorTasks"),
      icon: <Bot className="h-4 w-4" />,
      title: t("deviceDetails.operatorTasksForThisDevice"),
    },
    {
      id: "eventlog",
      hashKeys: ["from", "to", "source"],
      primary: true,
      group: groups.monitoring,
      label: t("deviceDetails.eventLog"),
      icon: <FileText className="h-4 w-4" />,
      title: t("deviceDetails.windowsMacosSystemEventLogs"),
    },
    ...(offers("topology", Boolean(device.siteId))
      ? [
          {
            id: "topology" as Tab,
            // #9030: grouped, so it sits under the Monitoring header in "More"
            // instead of orphaned above the first section.
            group: groups.monitoring,
            label: t("topology:title"),
            icon: <Network className="h-4 w-4" />,
            title: t("topology:title"),
          },
        ]
      : []),
    {
      id: "monitoring",
      group: groups.monitoring,
      count: tabCounts?.monitoring,
      label: t("deviceDetails.monitoring"),
      icon: <HeartPulse className="h-4 w-4" />,
      title: t("deviceDetails.serviceProcessWatchResultsFromConfiguration"),
    },
    {
      id: "compliance",
      group: groups.monitoring,
      count: tabCounts?.compliance,
      label: t("deviceDetails.compliance"),
      icon: <ShieldCheck className="h-4 w-4" />,
      title: t("deviceDetails.perDeviceConfigurationPolicyComplianceResults"),
    },
    // --- Inventory ---
    {
      id: "hardware",
      primary: true,
      group: groups.inventory,
      label: t("deviceDetails.hardware"),
      icon: <Cpu className="h-4 w-4" />,
    },
    {
      id: "software",
      primary: true,
      group: groups.inventory,
      label: t("deviceDetails.software"),
      icon: <Package className="h-4 w-4" />,
    },
    {
      id: "patches",
      primary: true,
      group: groups.inventory,
      label: t("deviceDetails.patches"),
      icon: <CheckCircle className="h-4 w-4" />,
      title: t("deviceDetails.osUpdateAndPatchStatus"),
    },
    {
      id: "vulnerabilities",
      group: groups.inventory,
      label: t("deviceDetails.vulnerabilities"),
      icon: <Bug className="h-4 w-4" />,
      title: t("deviceDetails.cvesDetectedOnThisDevice"),
    },
    {
      id: "peripherals",
      group: groups.inventory,
      label: t("deviceDetails.peripherals"),
      icon: <Usb className="h-4 w-4" />,
      title: t("deviceDetails.usbBluetoothAndConnectedDevices"),
    },
    // Workload hosts only (#8193): hostsWorkloads is true once any container
    // or VM runtime is detected. A `#workloads` deep link still opens the
    // panel on other devices: it explains "no runtime" / "agent too old".
    ...(offers("workloads", Boolean(device.hostsWorkloads))
      ? [
          {
            id: "workloads" as Tab,
            group: groups.inventory,
            label: t("deviceDetails.workloads"),
            icon: <Container className="h-4 w-4" />,
            title: t("deviceDetails.workloadsTitle"),
          },
        ]
      : []),
    // Windows only (#4759): System Restore request ledger. A `#system-restore`
    // deep link still opens the panel on other devices, where the explicit
    // empty state explains there is nothing recorded.
    ...(offers("system-restore", device.os === "windows")
      ? [
          {
            id: "system-restore" as Tab,
            group: groups.management,
            label: t("deviceDetails.systemRestore"),
            icon: <History className="h-4 w-4" />,
            title: t("deviceDetails.systemRestore"),
          },
        ]
      : []),
    // --- Management ---
    {
      id: "scripts",
      primary: true,
      group: groups.management,
      label: t("deviceDetails.scripts"),
      icon: <Terminal className="h-4 w-4" />,
      title: t("deviceDetails.scriptExecutionHistory"),
    },
    {
      id: "management",
      group: groups.management,
      label: t("deviceDetails.management"),
      icon: <Server className="h-4 w-4" />,
      title: t("deviceDetails.agentSettingsAndDeviceManagement"),
    },
    {
      id: "effective-config",
      group: groups.management,
      label: t("deviceDetails.config"),
      icon: <Layers className="h-4 w-4" />,
      title: t("deviceDetails.resolvedConfigurationFromAllAssignedPolicies"),
    },
    {
      id: "onedrive",
      group: groups.management,
      label: "OneDrive",
      icon: <Cloud className="h-4 w-4" />,
      title: "OneDrive",
    },
    {
      id: "security",
      group: groups.management,
      label: t("deviceDetails.security"),
      icon: <Shield className="h-4 w-4" />,
    },
    {
      id: "playbooks",
      feature: "playbooks",
      group: groups.management,
      label: t("deviceDetails.playbooks"),
      icon: <Activity className="h-4 w-4" />,
      title: t("deviceDetails.automatedRemediationPlaybookRuns"),
    },
    // --- History & Network ---
    {
      id: "activities",
      group: groups.history,
      label: t("deviceDetails.activities"),
      icon: <ScrollText className="h-4 w-4" />,
      title: t("deviceDetails.auditLogForThisDevice"),
    },
    {
      id: "connections",
      group: groups.history,
      label: t("deviceDetails.connections"),
      icon: <Network className="h-4 w-4" />,
      title: t("deviceDetails.activeNetworkConnections"),
    },
    {
      id: "ip-history",
      group: groups.history,
      label: t("deviceDetails.ipHistory"),
      icon: <Network className="h-4 w-4" />,
      title: t("deviceDetails.historicalPublicAndPrivateIpAddresses"),
    },
    {
      id: "change-history",
      group: groups.history,
      label: t("deviceDetails.changeHistory"),
      icon: <History className="h-4 w-4" />,
      title: t("deviceDetails.changeHistoryTitle"),
    },
    {
      id: "filesystem",
      group: groups.history,
      label: t("deviceDetails.diskCleanup"),
      icon: <HardDrive className="h-4 w-4" />,
      title: t("deviceDetails.diskUsageAnalysisAndCleanup"),
    },
    {
      id: "boot-performance",
      group: groups.history,
      label: t("deviceDetails.bootPerf"),
      icon: <Timer className="h-4 w-4" />,
      title: t("deviceDetails.startupTimeAndBootProcessAnalysis"),
    },
    {
      id: "backup",
      group: groups.history,
      label: t("deviceDetails.backup"),
      icon: <Database className="h-4 w-4" />,
      title: t("deviceDetails.backupStatusJobsSnapshotsAndVerification"),
    },
    // --- Runtime extensions (device.detail.tabs@1) ---
    // Appended last, after every core tab; `extensionTabDescriptors` is
    // already deterministically ordered (order -> extension name ->
    // contribution id), so this preserves that order here too.
    ...extensionTabDescriptors.map((descriptor) => ({
      id: `ext:${descriptor.key}` as ExtTab,
      label: descriptor.label ?? descriptor.extensionName,
      icon: <Puzzle className="h-4 w-4" />,
      group: groups.extensions,
    })),
  ];

  // Primary tabs keep their declaration order in the row; separators only
  // make sense between primaries, so derive them from group changes.
  const tabs = offered.map(
    ({ primary, ...tab }, index): RecordTab<Device> => ({
      ...tab,
      secondary: !primary,
      separator: primary ? Boolean(tab.group && offered[index - 1]?.group !== tab.group) : undefined,
      render: () => renderPanel(tab.id),
    }),
  );

  // The selected tab is kept here and not by the shell: the panels read the rest
  // of its segment, and a click on the open tab clears that.
  const { permissions } = usePermissions();
  const allIds = tabs.map((tab) => tab.id);
  const visibleIds = permittedTabs(tabs, permissions).map((tab) => tab.id);
  const ownKeys: OwnKeys = (hash) => tabs.find((tab) => tab.id === recordTabInHash(hash, allIds))?.hashKeys ?? [];
  const resolvedTab = useActiveRecordTab(place, {
    enabled: true,
    settled: permissions !== undefined,
    visibleIds,
    allIds,
    // An extension's tab arrives after the first render; its link waits for it.
    resolveTab: (hash) => (hash.startsWith("ext:") ? tabFromHash(hash) : undefined),
    ownKeys,
  });
  // `#scripts/view=all`: the shell reads a first segment with a "=" as a key, not as a tab.
  const activeTab = hashTab && visibleIds.includes(hashTab) ? hashTab : resolvedTab;
  const switchTab = (tab: string) => {
    // Without the selection inside the open tab, also when that is the tab chosen again.
    const open = window.location.hash.replace(/^#([^/&=]+)\/[^&]*/, "#$1");
    const next = withRecordTab(open, tab, ownKeys(open, tab));
    place.rewritten.current = null;
    if (next !== window.location.hash) {
      window.location.hash = next;
      seedRouterHistoryState();
    }
    place.setHash(next.slice(1));
  };

  // Back / Forward between tabs stays on this page. The router would fetch and
  // swap it when it was opened without a hash, and the device would load again.
  // `hashchange` still follows, so the tab is read from the hash as ever.
  useEffect(() => {
    const page = window.location.pathname + window.location.search;
    return claimSamePageHistory((event) => {
      if (window.location.pathname + window.location.search !== page) return false;
      if ((event.state ?? null) === null) {
        // A plain write of the hash, from any part of this page. The router
        // ignores an entry without state, so Back to it from another device
        // would change the address and leave that device on screen.
        seedRouterHistoryState();
        return false;
      }
      // The sidebar mirrors the URL; its own popstate listener is skipped.
      window.dispatchEvent(new CustomEvent(URL_CHANGE_EVENT));
      return true;
    });
  }, [device.id]);

  useEffect(() => {
    let cancelled = false;
    fetchWithAuth(`/devices/${device.id}/tab-counts`)
      .then(async (res) => (res.ok ? ((await res.json()) as { data?: DeviceTabCounts }).data ?? null : null))
      .catch(() => null)
      .then((data) => {
        if (!cancelled && data) setTabCounts(data);
      });
    return () => {
      cancelled = true;
    };
  }, [device.id, activeTab, tabCountsNonce]);

  const renderPanel = (tab: string): ReactNode => (
    <>
      {tab === "overview" && (
        <div
          className={`grid gap-6 lg:items-start ${
            activityCollapsed ? "lg:grid-cols-[minmax(0,1fr)_2.75rem]" : "lg:grid-cols-[minmax(0,1fr)_20rem]"
          }`}
        >
          <div data-testid="device-overview-main" className="min-w-0 space-y-6">
            {/* #9029: blocks run in triage order — (1) state + what is open,
                (2) health, (3) reliability, (4) the performance chart — and
                Overview ENDS there. Contacts, warranty and placement surface
                as header facts (DeviceHeaderFacts). Full records are on the
                Details tab: warranty in DeviceInfoTab's "Warranty & purchase"
                section; contacts, placement and billing in DeviceAssetRecord.
                WAN/circuit is on Hardware.
                DeviceDetails.overviewOrder.test.tsx holds the allowlist. */}
            <DeviceOverviewState
              deviceId={device.id}
              status={device.status}
              lastSeen={device.lastSeen}
              alertCount={tabCounts?.alerts}
              ticketCount={tabCounts?.tickets}
              onOpenTab={(tab) => switchTab(tab)}
            />
            {device.status !== "decommissioned" && (
              <DeviceQueuedActions deviceId={device.id} />
            )}
            {/* Six stats on one even grid (6 across at xl, 3 at sm, 2 below)
                instead of two content-sized flex groups with a divider, which
                crowded CPU/RAM/Uptime together and spread the rest. Every cell
                is min-w-0 and truncates, so an arbitrarily long username or
                "14d 13h 24m" never pushes a neighbour out (#7153). */}
            <div
              data-testid="device-health-strip"
              className="grid grid-cols-2 gap-x-6 gap-y-4 rounded-lg border bg-card px-5 py-4 sm:grid-cols-3 xl:grid-cols-6"
            >
              <HeaderStat
                icon={<Cpu className="h-3.5 w-3.5" />}
                label="CPU"
                value={formatStat(device.cpuPercent)}
                testId="device-stat-cpu"
              />
              <HeaderStat
                icon={<MemoryStick className="h-3.5 w-3.5" />}
                label="RAM"
                value={formatStat(device.ramPercent)}
                testId="device-stat-ram"
              />
              <HeaderStat
                icon={<Clock className="h-3.5 w-3.5" />}
                label={t("deviceDetails.uptime")}
                value={formatUptime(device.uptimeSeconds)}
              />
              <HeaderStat
                icon={<Clock className="h-3.5 w-3.5" />}
                label={t("deviceDetails.lastSeen")}
                value={formatLastSeen(device.lastSeen, effectiveTimezone)}
                title={lastSeenValid ? formatDateTime(device.lastSeen, { timeZone: effectiveTimezone }) : undefined}
              />
              <HeaderStat
                icon={<User className="h-3.5 w-3.5" />}
                label={t("deviceDetails.loggedInUser")}
                value={device.lastUser || "—"}
                title={device.lastUser || undefined}
                testId="device-stat-user"
              />
              <div className="min-w-0">
                <DeviceUserIdleStat deviceId={device.id} />
              </div>
            </div>

            <DeviceReliabilityPanel deviceId={device.id} />

            <DevicePerformanceGraphs
              deviceId={device.id}
              compact
              offlineSince={device.status === "offline" ? device.lastSeen : undefined}
            />
          </div>

          {/* #9030: the rail collapses instantly — animating `width` reflowed
              the whole Overview column on every frame. */}
          <div
            className={`min-w-0 overflow-hidden ${activityCollapsed ? "lg:self-stretch" : ""}`}
          >
            {/* #5022 W02 — mounted above the activity feed; renders nothing
                when there is no recorded AI activity in the window. */}
            <DeviceAiActivitySignal deviceId={device.id} />
            <DeviceActivityFeed
              deviceId={device.id}
              timezone={effectiveTimezone}
              collapsed={activityCollapsed}
              onToggleCollapse={toggleActivityCollapsed}
              onHasContentChange={handleActivityHasContent}
            />
          </div>
        </div>
      )}

      {tab === "details" && (
        <div className="space-y-8">
          <DeviceInfoTab deviceId={device.id} onSaved={onDeviceUpdated} onWarrantyChanged={bumpFactsVersion} />
          <DeviceAssetRecord device={device} onPlacementSaved={bumpFactsVersion} />
        </div>
      )}

      {tab === "linked-profiles" && (
        <DeviceLinkedProfilesTab deviceId={device.id} />
      )}

      {tab === "hardware" && (
        <DeviceHardwareInventory deviceId={device.id} />
      )}

      {tab === "software" && (
        <DeviceSoftwareInventory
          deviceId={device.id}
          timezone={effectiveTimezone}
          osType={device.os}
        />
      )}

      {tab === "patches" && (
        <DevicePatchStatusTab
          deviceId={device.id}
          timezone={effectiveTimezone}
          osType={device.os}
        />
      )}

      {tab === "vulnerabilities" && (
        <DeviceVulnerabilitiesTab
          deviceId={device.id}
          timezone={effectiveTimezone}
        />
      )}

      {tab === "filesystem" && (
        <DeviceFilesystemTab
          deviceId={device.id}
          osType={device.os}
          deviceStatus={device.status === "unknown" ? undefined : device.status}
          onOpenFiles={() => {
            if (onAction) {
              onAction("files", device);
              return;
            }
            void navigateTo(`/remote/files/${device.id}`);
          }}
        />
      )}

      {tab === "security" && (
        <DeviceSecurityTab
          deviceId={device.id}
          orgId={device.orgId}
          timezone={effectiveTimezone}
        />
      )}

      {tab === "workloads" && (
        <DeviceWorkloadsTab
          deviceId={device.id}
          timezone={effectiveTimezone}
        />
      )}

      {tab === "system-restore" && (
        <DeviceRestorePointAttempts deviceId={device.id} />
      )}

      {tab === "peripherals" && (
        <DevicePeripheralsTab
          deviceId={device.id}
          timezone={effectiveTimezone}
        />
      )}

      {tab === "management" && (
        <DeviceManagementTab deviceId={device.id} />
      )}

      {tab === "onedrive" && (
        <DeviceOneDriveTab deviceId={device.id} />
      )}

      {tab === "effective-config" && (
        <DeviceEffectiveConfigTab deviceId={device.id} />
      )}

      {tab === "alerts" && (
        <DeviceAlertHistory deviceId={device.id} timezone={effectiveTimezone} />
      )}

      {tab === "anomalies" && (
        <DeviceAnomaliesPanel
          deviceId={device.id}
          focusedAnomalyId={focusedAnomalyId}
          onChanged={refreshTabCounts}
        />
      )}

      {tab === "tickets" && <DeviceTicketsTab deviceId={device.id} orgId={device.orgId || undefined} />}

      {tab === "operator-tasks" && (
        <OperatorTaskActivityFeed deviceId={device.id} />
      )}

      {tab === "scripts" && (
        <DeviceScriptHistory
          deviceId={device.id}
          orgId={device.orgId}
          timezone={effectiveTimezone}
          highlightExecutionId={highlightedExecutionId}
          deviceStatus={device.status}
        />
      )}

      {tab === "performance" && (
        <div className="space-y-6">
          <DevicePerformanceGraphs
            deviceId={device.id}
            offlineSince={device.status === "offline" ? device.lastSeen : undefined}
          />
          <DeviceStorageCard deviceId={device.id} focused={performanceSection === "storage"} />
          <DeviceAnomaliesPanel deviceId={device.id} compact onChanged={refreshTabCounts} />
        </div>
      )}

      {tab === "boot-performance" && (
        <DeviceBootPerformanceTab
          deviceId={device.id}
          timezone={effectiveTimezone}
        />
      )}

      {tab === "eventlog" && (
        <DeviceLogsTab
          deviceId={device.id}
          timezone={effectiveTimezone}
          osType={device.os}
          linkedFilter={eventLogFilter}
        />
      )}

      {tab === "topology" && <TopologyEntry siteId={device.siteId} deviceId={device.id} orgId={device.orgId} />}

      {tab === "monitoring" && (
        <DeviceMonitoringTab
          deviceId={device.id}
          deviceName={device.displayName || device.hostname}
          timezone={effectiveTimezone}
        />
      )}

      {tab === "compliance" && (
        <DeviceComplianceTab
          deviceId={device.id}
          timezone={effectiveTimezone}
        />
      )}

      {tab === "activities" && (
        <DeviceEventLogViewer
          deviceId={device.id}
          timezone={effectiveTimezone}
        />
      )}

      {tab === "connections" && (
        <DeviceNetworkConnections deviceId={device.id} />
      )}

      {tab === "ip-history" && (
        <DeviceIpHistoryTab deviceId={device.id} />
      )}

      {tab === "change-history" && (
        <DeviceChangeHistoryTab deviceId={device.id} />
      )}

      {tab === "playbooks" && (
        <DevicePlaybookHistory
          deviceId={device.id}
          timezone={effectiveTimezone}
        />
      )}

      {tab === "backup" && (
        <DeviceBackupTab
          deviceId={device.id}
          // 'unknown' (#5213 network rows, #4622 manual assets) never reaches
          // this agent-only detail page; DeviceBackupTab's status prop predates
          // that value, so treat it as "not provided" rather than widening a
          // backup-module type for a status it can never actually see.
          deviceStatus={device.status === "unknown" ? undefined : device.status}
          timezone={effectiveTimezone}
        />
      )}

      {tab.startsWith("ext:") && (
        // Scoped to exactly the active extension's descriptor — never
        // mounts every enabled device.detail.tabs contribution at once.
        // CONTEXT: only the documented DeviceDetailTabContextV1 shape (no
        // full `device` object, no orgName/siteName, nothing else).
        <ExtensionSlotHost
          slot="device.detail.tabs"
          contractVersion={1}
          descriptorKey={tab.slice("ext:".length)}
          context={{
            contractVersion: 1,
            deviceId: device.id,
            organizationId: device.orgId,
            siteId: device.siteId,
          }}
        />
      )}
    </>
  );

  const header = useDeviceHeader(device, {
    scopeMismatch,
    onSwitchToDeviceOrg,
    identityStrip: (
      <DeviceHeaderFacts
        device={device}
        factsVersion={factsVersion}
        onOpenTab={(tab) => {
          // Its only link is "Warranty details": land on that section,
          // also when the Details tab is already open.
          switchTab(tab);
          revealDeviceTab(tab, DEVICE_WARRANTY_SECTION_ID);
        }}
      />
    ),
    actions: (
      <DeviceActions
        device={device}
        onAction={onAction}
        extraActions={<WispTalkButton kind="device" id={device.id} orgId={device.orgId} label={deviceName(device)} />}
      />
    ),
  });

  const layout: DeviceRecordLayout = {
    kind: "device",
    id: device.id,
    object: t("deviceRecord.object"),
    testId: "device",
    headerClassName: DEVICE_HEADER_CLASS,
    // Drawn by the page, above the banner for active sessions.
    breadcrumbs: () => [],
    header: () => header,
    tabs: () => tabs,
    activeTab,
    onTabChange: switchTab,
  };

  return renderRecord ? (
    renderRecord(layout)
  ) : (
    <RecordPage<Device>
      {...layout}
      record={device}
      status="ready"
      home={{ href: "/devices", label: t("deviceDetailPage.backToDevices") }}
    />
  );
}
