import type {
  BatteryStatus,
  DesktopAccessState,
  RemoteAccessPolicy,
  VpnPresence,
  HardwareHealth,
} from "@breeze/shared";
import type { DeviceRole } from "@/lib/deviceRoles";
import type { DeviceDiskUsage } from "./diskUsage";
import type { RemoteToolOption } from "../remote/ConnectDesktopButton";

export type DeviceStatus =
  | "online"
  | "offline"
  | "maintenance"
  | "decommissioned"
  | "quarantined"
  | "updating"
  | "pending"
  /**
   * No reachability claim at all. Produced two ways: a manual asset (#4622
   * W04) that was hand-typed and never probed, and a manual network asset
   * (#5213) that no scan has ever reached. Distinct from 'offline', which is
   * a reachability claim (a probe ran and failed). Rendered as its own
   * neutral "Unknown" chip; claiming "offline" for a printer that was never
   * online is the kind of small lie that makes an inventory list
   * untrustworthy.
   */
  | "unknown";
export type OSType = "windows" | "macos" | "linux";
/** Stored device_warranty.status values (#9863). */
export type WarrantyStatus = "active" | "expiring" | "expired" | "unknown" | "subscription_active";

/**
 * Server-decided Wake-on-LAN availability (#10838). The API sets it on every
 * row of this list. Row and card menus offer Wake only with an answer whose
 * `show` is not false; the device page treats a missing answer as "show".
 */
export type WakeAvailability = {
  show: boolean;
  mode: "none" | "verified" | "always" | "unknown";
  state: string;
  testWakeAllowed: boolean;
  flaggedTimeouts: boolean;
};

/**
 * Presentation-level discriminator for the unified Devices list (#1322, #4622).
 * `agent` = an enrolled endpoint running the Go agent (devices table).
 * `network` = a discovered network device (printer/router/switch/…) from
 * discovered_assets that is approved and not linked to an agent. Agent-only
 * columns (CPU/RAM, agent version, OS build) render blank for `network` rows.
 * `manual` = a hand-entered, non-networked inventory row (manual_assets) — a
 * spare laptop, a desk phone, a non-networked printer. Carries no network
 * identity and no reachability at all (see the `unknown` DeviceStatus above).
 */
export type DeviceClass = "agent" | "network" | "manual";

export type Device = {
  id: string;
  /** Defaults to 'agent' when absent (older API / agent-only rows). */
  deviceClass?: DeviceClass;
  /** discovered_asset_type for network devices; reuses the deviceRole value space. */
  assetType?: DeviceRole;
  /** Network-device fields — null/undefined for agent rows. */
  manufacturer?: string | null;
  model?: string | null;
  responseTimeMs?: number | null;
  /** Whether SNMP/network monitoring is configured for a network device. */
  monitoringEnabled?: boolean;
  /**
   * Manual-asset-only fields (#4622 W04) — null/undefined for agent and
   * network rows. `serialNumber` doubles as the warranty key and is also
   * surfaced (read-only) for agent rows via `hardware` in a future column;
   * `assetTag` and `location` are manual-only.
   */
  serialNumber?: string | null;
  assetTag?: string | null;
  /** Hardware Lifecycle: YYYY-MM-DD, with who set it ('manual' operator entry
   *  or 'vendor' ship date from a warranty lookup). */
  purchaseDate?: string | null;
  purchaseDateSource?: 'manual' | 'vendor' | null;
  location?: string | null;
  /** An org `contacts` row id — the person holding this manual asset. */
  assignedContactId?: string | null;
  /**
   * Reversible promotion links (#4622 W04, manual assets only): set when an
   * agent was later installed on this physical asset, or a scan later found
   * it. A linked manual asset drops out of `GET /devices/manual`, so these
   * never appear on a manual row rendered from the list fetch — only on the
   * row passed into the edit modal, which fetches the asset directly.
   */
  linkedDeviceId?: string | null;
  linkedDiscoveredAssetId?: string | null;
  /** Free-text notes (manual assets only, #4622 W04). */
  notes?: string | null;
  hostname: string;
  os: OSType;
  osVersion: string;
  osBuild?: string;
  architecture?: string;
  status: DeviceStatus;
  /** `null`: no sample, which is drawn as a dash, never 0%. */
  cpuPercent: number | null;
  ramPercent: number | null;
  lastSeen: string;
  orgId: string;
  orgName: string;
  siteId: string;
  siteName: string;
  /** Only the answer of the record names it (`toRecordDevice`), not a row of a list. */
  siteTimezone?: string;
  agentVersion: string;
  /** Why the server withholds update offers from this device (#6449); null/absent = offers flowing. */
  updateOfferWithheldReason?: string | null;
  /** Open self-update attempt record (#4073); drives the stuck-update badge. */
  updateAttemptTargetVersion?: string | null;
  updateAttemptStartedAt?: string | null;
  updateAttemptLastAt?: string | null;
  watchdogVersion?: string | null;
  /** Installed Breeze Assist helper version (devices.helper_version, #6751). */
  helperVersion?: string | null;
  /** Agent-reported Breeze Assist install problem (#6925); null/absent = none. */
  helperInstallIssue?: string | null;
  /**
   * Active control-plane block kind (#8868): a network filter, captive portal
   * or untrusted TLS interceptor answers in place of the server. null/absent =
   * none. The detail (filter host, issuer) is on the device page only.
   */
  controlPlaneBlockKind?: string | null;
  /**
   * Set (server time of the last report) when the device has not reported
   * since its block was last asserted: the pill renders in a muted
   * "last known" form. null/absent = the block is current.
   */
  controlPlaneBlockLastKnownAt?: string | null;
  /** Server-decided Wake button availability (#10838); absent on older APIs. */
  wakeAvailability?: WakeAvailability;
  /**
   * Control-plane URL the agent last heartbeated to (devices.agent_server_url,
   * #2288). The opt-in Server column renders only its hostname. Any current
   * agent reports it on every heartbeat (failover or not); absent only on
   * responses from older API versions or agents too old to send it.
   */
  agentServerUrl?: string | null;
  /**
   * Public address the control plane last saw the agent connect from
   * (devices.last_seen_ip, #2503). Agent rows only — null until the device
   * has made one authenticated request, and always null for network rows.
   */
  wanIp?: string | null;
  /**
   * Best current local address for the device (#2503). For agent rows the API
   * picks one interface from device_network (primary > IPv4 > routable);
   * for network-discovered rows it is the discovered asset's own IP.
   */
  lanIp?: string | null;
  // Discovered assets carry a MAC; agent rows leave it unset.
  macAddress?: string | null;
  /**
   * RMM-QA-176 manual maintenance lease end (ISO). `maintenanceUntil > now` —
   * not `status` — is the truth of "a technician put this device into
   * maintenance": the heartbeat overwrites `status` on every beat, so a device
   * with a live lease can read back as `online`. Use `isInMaintenance`.
   */
  maintenanceUntil?: string | null;
  /** Why the device was put into maintenance (`GET /devices/:id` only). */
  maintenanceReason?: string | null;
  /** When and why the device was quarantined (`GET /devices/:id` only). Read them only while `status` is `quarantined`. */
  quarantinedAt?: string | null;
  quarantinedReason?: string | null;
  tags: string[];
  /**
   * Custom field values (#6594), agent rows only — keyed by fieldKey, same
   * shape DeviceInfoTab reads for the device-detail "Custom fields" section.
   * Powers the opt-in custom field columns; undefined for network/manual rows.
   */
  customFields?: Record<string, unknown> | null;
  lastUser?: string;
  uptimeSeconds?: number;
  enrolledAt?: string;
  deviceRole?: DeviceRole;
  deviceRoleSource?: string;
  displayName?: string;
  isHeadless?: boolean;
  /**
   * OS-level pending-reboot flag persisted from the agent heartbeat
   * (devices.pending_reboot). True when Windows registry / Linux
   * reboot-required markers say a reboot is outstanding. Absent on
   * responses from older API versions.
   */
  pendingReboot?: boolean;
  /**
   * Scheduled end-user restart, denormalized from the agent heartbeat
   * (#3207 W5, `devices.reboot_scheduled_at` and friends).
   *
   * Distinct from `pendingReboot` above: that is the OS saying a restart is
   * required at some point; these say one is BOOKED for a specific instant and
   * how much of the deferral budget the end user has spent on it.
   *
   * Absent on responses from older API versions, and null on every device that
   * has no restart scheduled — including devices running an agent that
   * predates reboot-status reporting. `rebootMaxDeferrals` is the one field
   * where 0 and null differ meaningfully: 0 means this restart cannot be
   * postponed, null means the agent never told us.
   */
  rebootScheduledAt?: string | null;
  rebootDeadline?: string | null;
  rebootSource?: string | null;
  rebootDeferralsUsed?: number | null;
  rebootMaxDeferrals?: number | null;
  /**
   * Set when this row was created by a hostname-collision enrollment and may
   * be replacing an earlier device record (#2764,
   * `devices.possible_replacement_of_device_id`). Null/absent on every
   * ordinary device — a non-null value is a prompt for a human to review the
   * old row and retire it. Drives the list badge and the review banner on the
   * device page.
   */
  possibleReplacementOfDeviceId?: string | null;
  /**
   * When this record last took over a reinstalled machine (#8318,
   * `devices.last_reattached_at`): drives the "Reinstalled on <date>" badge on
   * the device page. Null/absent for a record never reattached.
   */
  lastReattachedAt?: string | null;
  /**
   * What became of the agent-uninstall this device's Remove queued (#3987).
   *
   * Present ONLY on the `GET /devices/:id` detail payload, and only ever
   * non-null for a `decommissioned` device. The three-way distinction is
   * load-bearing for `UninstallStateBadge`:
   *
   *   undefined → this payload does not carry the field (a list row) — say
   *               nothing, because we do not know.
   *   null      → the Remove deliberately left the agent installed.
   *   object    → an uninstall was queued; `state` says how far it got.
   *
   * `state: 'sent'` means the agent's handler acked the command, NOT that the
   * teardown is confirmed — only `'completed'` claims that.
   */
  uninstall?: {
    state: string;
    queuedAt?: string | null;
    sentAt: string | null;
    completedAt?: string | null;
    expiresAt: string | null;
  } | null;
  desktopAccess?: DesktopAccessState | null;
  remoteAccessPolicy?: RemoteAccessPolicy | null;
  /**
   * #10922 — detail endpoint only: the third-party tools this device can be
   * opened with, and which one the Connect button's primary click launches.
   * Empty unless the caller holds remote:access.
   */
  remoteAccessProviders?: RemoteToolOption[];
  remoteAccessDefaultProviderId?: string | null;
  /** The detail endpoint says that no default tool is set up (`hasNoDefaultTool`). */
  noDefaultRemoteTool?: boolean;
  /**
   * Server-detected asymmetry: timestamp at which the API stopped
   * receiving main-agent heartbeats while the watchdog is still
   * reporting in. Set by the heartbeat handler (#851 / Layer C).
   * Null when the agent is heartbeating normally or has fully gone
   * silent (watchdog included).
   */
  mainAgentSilentSince?: string | null;
  /**
   * Watchdog reachability as last reported. 'connected' = normal,
   * 'failover' = watchdog took over because main-agent stopped,
   * 'offline' = we haven't heard from the watchdog either (in which
   * case `status === 'offline'` is the load-bearing signal).
   */
  watchdogStatus?: "connected" | "failover" | "offline" | null;
  /**
   * When the watchdog last heartbeated (ISO). The watchdog only heartbeats
   * while it is in failover, so a recent value means it can take a "Restart
   * agent" request (#9234); null means it has never reported.
   */
  watchdogLastSeen?: string | null;
  disks?: DeviceDiskUsage[];
  hardware?: {
    cpuModel?: string;
    cpuCores?: number;
    ramTotalMb?: number;
    diskTotalGb?: number;
    /**
     * device_hardware.serial_number from the list API. Read by the
     * opt-in Serial column (#4622 W04) so an agent row's serial can sit
     * beside a manual asset's `serialNumber` in the same column.
     */
    serialNumber?: string;
    /** device_hardware.product_sku (#9593); the opt-in Product Number column. */
    productSku?: string;
    /** device_hardware.model (#11332), as reported; the opt-in Model column. */
    model?: string;
  };
  /**
   * Headline device reliability score (0-100) from the existing
   * device_reliability subsystem (#1720). Null/undefined when no score has
   * been computed yet (newly enrolled, or before the reliability worker runs)
   * — the Reliability column renders a dash and sorts those rows last.
   */
  reliabilityScore?: number | null;
  /** Reliability trend from the same subsystem; drives the small arrow indicator. */
  reliabilityTrend?: "improving" | "stable" | "degrading" | null;
  /** True while the score is provisional (recent fix or reimage baseline, #5876). */
  reliabilityProvisional?: boolean;
  /**
   * Hardware & RAID health rollup (#6854 W04). Null/undefined when no report
   * has been received yet — the Hardware column renders a dash.
   */
  hardwareHealth?: HardwareHealth | null;
  hardwareHealthSummary?: Record<string, number> | null;
  /**
   * Warranty column (#9863): device_warranty end date (bare YYYY-MM-DD) and
   * its stored status — the same value the device's Warranty card shows.
   * Both null when the device has no warranty record; the column dashes.
   */
  warrantyEndDate?: string | null;
  warrantyStatus?: WarrantyStatus | null;
  /**
   * Current-state power/battery snapshot (#2142). null/undefined = no data
   * reported yet (old agent or network device) → the Power column renders a
   * dash. { present: false } = a real no-battery desktop → also a dash.
   */
  batteryStatus?: BatteryStatus | null;
  /**
   * Active-VPN-client presence snapshot (#2139). null/undefined = no data
   * reported yet (old agent or network device) → the VPN column renders a
   * dash. [] = reported with no active VPN → also a dash. Rendered purely
   * from cached inventory — the list never fans out live commands.
   */
  activeVpns?: VpnPresence[] | null;
  /**
   * Linked multi-boot profiles (#2138). `linkGroupId` comes straight from the
   * devices list API (null/undefined = unlinked). The grouping presentation
   * (inactive strips / left-edge group bar) is computed client-side per page by
   * groupLinkedDevices in linkedDevices.ts.
   */
  linkGroupId?: string | null;
  /**
   * vm_host link groups (#2308). 'host' = this record is the host server of a
   * vm_host group; 'guest' = a guest VM nested under that host. null/undefined
   * for unlinked devices and multiboot members (peers). A non-null role
   * implies the group's kind is 'vm_host' — no group fetch needed.
   */
  linkGroupRole?: 'host' | 'guest' | null;
  /**
   * Workload host axis (#8193): true once the agent detects any container or
   * VM runtime (devices.hosts_workloads). Gates the device page Workloads tab.
   * undefined = not carried by this payload.
   */
  hostsWorkloads?: boolean;
  /**
   * RDS per-session helper mode reported by the agent heartbeat
   * (devices.helper_lifecycle_mode). 'on-demand' gates Tasks 13/14's session
   * pickers (RD connect, script dialog). null/undefined = not reported
   * (non-RDS host, or an agent predating the per-session helper plan).
   * This is a UI hint, not an auth gate — see the truthy-guard comment in
   * apps/api/src/routes/agents/heartbeat.ts.
   */
  helperLifecycleMode?: 'always-on' | 'on-demand' | null;
  /**
   * Who created a network row (#5213): 'scan' (discovery worker), 'unifi'
   * (controller sync), or 'manual' (operator-entered via
   * POST /devices/network). undefined/null for agent rows, which have no
   * concept of discovery provenance.
   */
  source?: 'scan' | 'unifi' | 'manual' | null;
  /** Website/SaaS endpoint identity for an IP-less manual asset (#5213). */
  url?: string | null;
};
