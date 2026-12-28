import type { FilterConditionGroup } from './filters';
import type { GroupAdmissionState } from './deviceGroupExecution';
import type { DeviceListSortKey } from '../constants/deviceListColumns';
import type { SoftwareRemovalAutomaticState, SoftwareRemovalDeviceState } from '../constants/softwareRemoval';
import type { WebPage } from '../utils/networkPorts';
import type { OemDisplayState, OemLane, OemOutcome } from '../utils/oemUpdates';

export type DeviceListClass = 'agent' | 'network' | 'manual' | 'all';
export type DeviceRowClass = Exclude<DeviceListClass, 'all'>;
export type DeviceListSortDir = 'asc' | 'desc';
export const DEVICE_LIST_PAGE_SIZES = [10, 25, 50, 100, 200] as const;
export type DeviceListPageSize = (typeof DEVICE_LIST_PAGE_SIZES)[number];

/** A request for a registered projection (`software`). */
export interface DeviceListProjectionRequest {
  name: string;
  args?: unknown;
}

/**
 * Args of the `software` projection. `vendor` absent matches any vendor; an
 * empty string matches only installations that report no vendor. Name and
 * vendor compare case-insensitively.
 */
export interface DeviceListSoftwareProjectionArgs {
  name: string;
  vendor?: string;
}

/** `projections.software` of a row: one application on one device. */
export interface DeviceListSoftwareProjection {
  /** At least one installation matches the name (and vendor). */
  installed: boolean;
  /** Distinct reported versions, highest first; installations with no version add none. */
  versions: string[];
  /** The latest inventory report of a matching installation (ISO 8601, UTC). */
  lastSeen: string | null;
}

/**
 * Args of the `softwareRemoval` projection. `vendor` absent matches a run of
 * any vendor; name and vendor compare case-insensitively.
 */
export interface DeviceListSoftwareRemovalProjectionArgs {
  name: string;
  vendor?: string;
}

/** `projections.softwareRemoval` of a row: the latest removal-run target state of the title on the device (all null when no run targeted it), and its automatic uninstall. */
export interface DeviceListSoftwareRemovalProjection {
  /** `found_again`: the latest target is removed, and the device reports the title now. */
  status: SoftwareRemovalDeviceState | null;
  runId: string | null;
  /** The target's redacted result summary. */
  reason: string | null;
  /** When the target finished (ISO 8601, UTC). */
  completedAt: string | null;
  /** An uninstall a software policy queued by itself, outside any run; `failed` covers the last 24 hours. */
  automatic: SoftwareRemovalAutomaticState | null;
  /** With `automatic: 'waiting'`: when the maintenance window that holds it ends (ISO 8601, UTC). */
  automaticUntil: string | null;
}

/** Args of the `patch` projection. `ringId` absent: every patch the device reports counts; present: only patches with an approved approval for exactly that update ring (container images then count 0). */
export interface DeviceListPatchProjectionArgs {
  ringId?: string;
}

/** `projections.patch` of a row: the device's outstanding patches (`device_patches.status = 'pending'`). `approved + awaitingApproval + failed = pending`. */
export interface DeviceListPatchProjection {
  /** Outstanding patch rows. */
  pending: number;
  /** Outstanding, latest install attempt not failed, approved. */
  approved: number;
  /** Outstanding, latest install attempt not failed, not approved. */
  awaitingApproval: number;
  /** Outstanding and the latest install attempt failed. */
  failed: number;
  /** Outstanding with effective severity critical. */
  critical: number;
  /** Outstanding with effective severity important. */
  important: number;
  /** Outstanding with source microsoft, apple or linux. */
  os: number;
  /** Outstanding with source third_party or custom. */
  thirdParty: number;
  /** Distinct container (repository, tag) with any replica behind. */
  staleImages: number;
  /**
   * False with an outstanding patch or a stale image, true for a scanned device
   * with neither. Null when nothing was measured: never scanned.
   */
  compliant: boolean | null;
  /**
   * A patch install would take the device: it has a machine-wide pending patch
   * its partner's latest manual decision approves, in any ring. The rule of
   * `POST /patches/install`, whatever the ring the counts are for (#14586).
   */
  installable: boolean;
  /** Latest patch install (ISO 8601, UTC). */
  lastInstalledAt: string | null;
  /** Latest patch scan (ISO 8601, UTC). */
  lastScannedAt: string | null;
  /** The later of lastInstalledAt and lastScannedAt (ISO 8601, UTC). */
  lastActivity: string | null;
}

/**
 * `projections.quarantine` of a row: when and why the device was quarantined,
 * and its agent id. When and why are null unless the device's status is `quarantined` (approving a
 * device clears them; any other status shows none).
 */
export interface DeviceListQuarantineProjection {
  /** When the device was quarantined (ISO 8601, UTC). */
  at: string | null;
  /** Why, as the server recorded it (for example `mtls_cert_expired`). */
  reason: string | null;
  /** The device's agent id, whatever its status; null on a row with no agent. */
  agentId: string | null;
}

/**
 * `projections.brokenInstall` of a row (#14618): the apps a winget update left
 * missing on the device, from its open `device_broken_installs` records, for the
 * Patches page's Missing apps list. The projection takes no args. A device with
 * no open record, and every network or manual row, has `count: 0` and every
 * other field null.
 */
export interface DeviceListBrokenInstallProjection {
  /** Open records of the device: one per missing package. */
  count: number;
  /** Every open record's package id, sorted case-insensitively and joined with ", ". */
  packages: string | null;
  /** The newest open record's package id (for example `Zoom.Zoom`). */
  packageId: string | null;
  /** The version the newest open record's app had before the update; null when unknown. */
  fromVersion: string | null;
  /** The version the update to the newest open record's app was meant to install. */
  failedVersion: string | null;
}

/**
 * `projections.onedrive` of a row: the device's reported OneDrive state
 * (`onedrive_device_state`, one row per device), as the OneDrive page shows it.
 * The `onedrive` projection takes no args. A device with no reported state has
 * `reported: false` and every other field null.
 *
 * A device that did report can also have a null count (and then a null
 * `kfmProtected`): the heartbeat stores a folder map or list that is over its
 * bound (more than 64 folders, 20,000 mounted libraries, 1000 entitled
 * libraries or 1000 drift entries, or an over-long string in it) as unknown.
 * Otherwise every count is the exact number of entries stored.
 */
export interface DeviceListOneDriveProjection {
  /** The device has reported a OneDrive state. */
  reported: boolean;
  signedIn: boolean | null;
  filesOnDemandOn: boolean | null;
  oneDriveVersion: string | null;
  /** Known Folder Move folders the device reports; null when unknown. */
  kfmFolders: number | null;
  /** Of those, the folders reported as redirected. */
  kfmRedirected: number | null;
  /** At least one folder reported and every one redirected. */
  kfmProtected: boolean | null;
  /** Libraries mounted on the device; null when unknown. */
  mountedCount: number | null;
  /** Libraries the device's user is entitled to; null when unknown. */
  entitledCount: number | null;
  /** Mount drift entries; null when unknown. */
  driftCount: number | null;
  /** When the state was last reported (ISO 8601, UTC). */
  lastReportedAt: string | null;
}

/** Args of the `admission` projection: the reviewed device group whose review list the rows' states come from. */
export interface DeviceListAdmissionProjectionArgs {
  groupId: string;
}

/**
 * `projections.admission` of a row: the device in the group's review list
 * (`GET /groups/:id/admissions`). `state` is null, and nothing else is set, for
 * a device that is not in it, and for every device when the caller has no
 * review list for the group.
 */
export interface DeviceListAdmissionProjection {
  state: GroupAdmissionState | null;
  decidedBy: { id: string; name: string } | null;
  decidedAt: string | null;
  /** The group's rule matches the device now. */
  ruleMatches: boolean;
  /** The group's `filter_revision` the state was read at: send it back with a decision. */
  groupRevision: number | null;
}

/** One device an admission decision was resolved to, with what a person checks before deciding (`POST /devices/query/targets`). */
export interface DeviceListReviewTarget {
  id: string;
  name: string;
  orgName: string;
  siteName: string | null;
  enrolledAt: string | null;
  state: GroupAdmissionState;
}

/** Args of the `fleetFinding` projection: the fleet finding whose current member devices the row is tested against. */
export interface DeviceListFleetFindingProjectionArgs {
  findingId: string;
}

/**
 * `projections.fleetFinding` of a row: whether the device is a current member
 * of the finding (it is still in the finding's organization). A finding the
 * caller cannot read, or that does not exist, reads as no member on every row.
 */
export interface DeviceListFleetFindingProjection {
  member: boolean;
  /** What put the device in the finding (`metric_anomaly_episode`, `log_correlation`, `device_reliability`); null when not a member. */
  sourceKind: string | null;
  /** When the device first joined the finding (ISO 8601, UTC); null when not a member. */
  firstSeenAt: string | null;
  /** When the device was last seen in the finding (ISO 8601, UTC); null when not a member. */
  lastSeenAt: string | null;
}

/**
 * `projections.oemUpdate` of a row: the device's vendor updates (Dell, Surface,
 * HP, Lenovo), as `GET /oem-updates/fleet` reports them, with the state
 * evaluated at the request's time.
 */
export interface DeviceListOemUpdateProjection {
  /** What the device shows for vendor updates (never null). */
  state: OemDisplayState;
  /** The vendor lane the hardware offers, else the lane of a past run; null when none. */
  lane: OemLane | null;
  /** The outcome of the last run. */
  lastOutcome: OemOutcome | null;
  /** When the last run was sent (ISO 8601, UTC). */
  lastAttemptAt: string | null;
  /** When a run last succeeded (ISO 8601, UTC). */
  lastSuccessAt: string | null;
  /** Since when the device has owed a reboot a run asked for (ISO 8601, UTC). */
  rebootPendingSince: string | null;
  /** The vendor tool's own update schedule could not be handed back to the device. */
  scheduleNotHandedBack: boolean;
  /**
   * The device's policy side is not computed yet for the current gates and
   * occurrence, so it reads as not managed until the next refresh.
   */
  pendingRefresh: boolean;
}

export interface DeviceListQuery {
  scope: { orgIds?: string[]; siteIds?: string[]; groupIds?: string[] };
  class: DeviceListClass; // W1a accepts 'agent' only; W3a1 adds the rest
  filter?: FilterConditionGroup;
  search?: string; // trimmed, 2..100 chars
  sort?: { key: DeviceListSortKey; dir: DeviceListSortDir }; // absent = natural order
  page: number; // 1-based
  pageSize: DeviceListPageSize;
  include?: DeviceListProjectionRequest[]; // <= 3
  includeDecommissioned?: boolean;
  includeTotal?: boolean; // default true
  fields?: Array<'disks' | 'warranty' | 'customFields'>; // optional heavy fields
}

export interface DeviceSummary {
  rowId: string; // `${class}:${id}`
  id: string;
  class: DeviceRowClass;
  orgId: string;
  orgName: string;
  siteId: string | null;
  siteName: string | null;
  agentId: string | null;
  hostname: string;
  displayName: string | null;
  status: string;
  /**
   * Agent rows only. The end of the maintenance lease (ISO 8601), null without
   * one. While it runs the device is in maintenance although `status` may say
   * otherwise: read the two through `shownDeviceStatus` or `isInMaintenance`.
   */
  maintenanceUntil?: string | null;
  os: string | null;
  osVersion: string | null;
  osBuild: string | null;
  architecture: string | null;
  deviceRole: string | null;
  isHeadless: boolean | null;
  pendingReboot: boolean | null;
  cpuPercent: number | null; // latest sample; null when none
  ramPercent: number | null;
  batteryStatus: unknown | null;
  cpuModel: string | null;
  cpuCores: number | null;
  ramTotalMb: number | null;
  diskTotalGb: number | null;
  serialNumber: string | null;
  productSku: string | null;
  hardwareModel: string | null;
  lastSeenAt: string | null;
  enrolledAt: string | null;
  agentVersion: string | null;
  watchdogVersion: string | null;
  helperVersion: string | null;
  agentServerUrl: string | null;
  wanIp: string | null;
  lanIp: string | null;
  tags: string[];
  lastUser: string | null;
  uptimeSeconds: number | null;
  desktopAccess: unknown | null;
  activeVpns: unknown | null;
  reliabilityScore: number | null;
  hardwareHealth: string | null;
  linkGroupId: string | null;
  linkGroupRole: string | null;
  /**
   * Agent rows only. For a VM host (`linkGroupRole` 'host'): how many of its
   * guest VMs the caller may read, on this page or not and whatever the
   * request filters; 0 when none. Null for any other agent row.
   */
  vmGuestTotal?: number | null;
  /** Only with `fields: ['disks']`. */
  disks?: Array<{
    id: string;
    mountPoint: string;
    isOsVolume: boolean | null;
    totalGb: number;
    usedGb: number;
    freeGb: number;
    usedPercent: number;
  }>;
  /** Only with `fields: ['warranty']`. */
  warrantyEndDate?: string | null;
  warrantyStatus?: string | null;
  /** Only with `fields: ['customFields']`: the device's custom-field values by field key (agent rows; asset rows get `{}`). */
  customFields?: Record<string, unknown>;
  // Row badges of the device list (#13863), through `reliabilityProvisional`:
  // agent rows always carry them (null when there is nothing to show), read from
  // the device's own row and its reliability row. Network and manual rows leave
  // them out, as agent rows leave out `assetType`.
  /** Agent rows only. Why the server withholds agent update offers (#6449): the "update withheld" badge. */
  updateOfferWithheldReason?: string | null;
  /** Agent rows only. The agent self-update being attempted (#4073): the "update stuck" badge. */
  updateAttemptTargetVersion?: string | null;
  /** Agent rows only. When the attempt at `updateAttemptTargetVersion` started (ISO 8601). */
  updateAttemptStartedAt?: string | null;
  /** Agent rows only. When the agent last retried it (ISO 8601). */
  updateAttemptLastAt?: string | null;
  /** The Assist install problem the agent reports (#6925): the Assist badge. */
  helperInstallIssue?: string | null;
  /**
   * The kind of an active control-plane block (#8868); null when there is none
   * or it is too old to show (`deriveControlPlaneBlockListView`).
   */
  controlPlaneBlockKind?: string | null;
  /** Set when the block is shown as last known: the device stopped reporting it. */
  controlPlaneBlockLastKnownAt?: string | null;
  /** The device this enrollment may be replacing (#2764): the "possible duplicate" badge. */
  possibleReplacementOfDeviceId?: string | null;
  /** Since when the main agent is silent (#851); the badge needs the watchdog not offline. */
  mainAgentSilentSince?: string | null;
  /** The watchdog's own state (`connected`, `failover`, `offline`). */
  watchdogStatus?: string | null;
  /** The reliability trend (`improving`, `stable`, `degrading`). */
  reliabilityTrend?: string | null;
  /** The reliability score is provisional (a recent fix or reimage, #5876). */
  reliabilityProvisional?: boolean;
  /** Network and manual rows only (W3a1): the asset's type (the discovered asset type enum). */
  assetType?: string;
  /** Network and manual rows only: what the scan or the person recorded. */
  manufacturer?: string | null;
  model?: string | null;
  /** Network rows only. */
  macAddress?: string | null;
  /** Network rows only: how the row was created (scan, unifi, manual). */
  source?: string | null;
  /** Network rows only: the identity of a website or service asset. */
  url?: string | null;
  /** Network rows only: the web pages that the last scan found (`findWebPages`); empty when it found none or has not looked. */
  webPages?: WebPage[];
  /** Manual rows only. */
  assetTag?: string | null;
  location?: string | null;
  projections?: Record<string, unknown>;
}

export interface DeviceListPage {
  data: DeviceSummary[];
  pagination: { page: number; pageSize: DeviceListPageSize; total: number | null };
  classCounts?: Record<DeviceRowClass, number>; // W3a1
  appliedSort: { key: DeviceListSortKey; dir: DeviceListSortDir } | null;
  evaluatedAt: string;
}

/**
 * One count of `POST /devices/query/counts`: the list's total for its query
 * with `filter` ANDed in (no filter: the list's own total).
 */
export interface DeviceListCountRequest {
  /** Names the count in the answer: a letter, then letters and digits (at most 32). */
  key: string;
  filter?: FilterConditionGroup;
}

/** The body of `POST /devices/query/counts`: the list's query (its page, sort and fields are not read) and up to 8 counts. */
export interface DeviceListCountsRequest {
  query: DeviceListQuery;
  counts: DeviceListCountRequest[];
}

/** The answer of `POST /devices/query/counts`: each count by key, read in one statement. */
export interface DeviceListCounts {
  counts: Record<string, number>;
  evaluatedAt: string;
}
