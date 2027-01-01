import type { SoftwareRemovalRunStatus, SoftwareRemovalSkipReason } from '../constants/softwareRemoval';
import type {
  SoftwareRemovalAutomaticState,
  SoftwareRemovalDeviceState,
  SoftwareRemovalTitleRefusal,
} from '../constants/softwareRemoval';

export interface SoftwareRemovalPreviewOrg {
  orgId: string;
  orgName: string;
  /** At most 500 across the whole preview. */
  deviceIds: string[];
  /** Installed versions per device id ('' never appears; a null version is reported as []). */
  versionsByDevice: Record<string, string[]>;
  /** Devices with the title that would be removed, before the cap. */
  totalDevices: number;
  capped: boolean;
  offlineCount: number;
  samples: { deviceId: string; hostname: string }[];
  skipped: Partial<Record<SoftwareRemovalSkipReason, number>>;
  /** Of `deviceIds`: devices whose automatic uninstall waits for a maintenance window to end; the removal replaces it (#14841). */
  replacesWaiting: number;
  /** What "keep removing" would cover, of `totalDevices`: the devices of the one default list that would hold the flag. */
  keepRemovingCoverage?: {
    /** The devices that list decides. The name is from when it was always the Default Blocklist. */
    governedByDefaultBlocklist: number;
    /** The Default Allowlist, when that list would hold the flag. Absent: the Default Blocklist. */
    lists?: string[];
    otherPolicies: { id: string; name: string; devices: number }[];
    autoUninstallAlreadyOn: boolean;
  };
}

export interface SoftwareRemovalPreview {
  orgs: SoftwareRemovalPreviewOrg[];
  totalDevices: number;
  capped: boolean;
  /**
   * Only when the request named `deviceIds` (#14757): the posted ids that no
   * organization line lists. `skipped.outside_sites` counts ids outside the
   * caller's reach (another site, or none the caller can see), which the
   * remove route refuses; `dropped` counts ids in reach that do not report the
   * title, which it drops. Nothing is ever added to what was posted.
   */
  selection?: {
    skipped: Partial<Record<SoftwareRemovalSkipReason, number>>;
    dropped: number;
  };
}

export interface SoftwareRemovalRunResult {
  /**
   * Per organization: devices with an uninstall queued, skipped with a reason,
   * and refused by the command queue; `replaced` of the queued ones had an
   * automatic uninstall waiting for a maintenance window (#14841).
   */
  runs: { runId: string; orgId: string; queued: number; skipped: number; failed: number; replaced: number }[];
  /** Posted device ids that no longer report the title; dropped, never replaced. */
  dropped: number;
  /** With `keepRemoving` (#8959 W4a): the keep-removing answer for the title. */
  keepRemoving?: KeepRemovingResult;
}

/** Keep removing / stop removing answer (#8959 W4a). */
export interface KeepRemovingResult {
  /** The default list that holds the flag, or held it. Null when stop removing found none. */
  policyId: string | null;
  /**
   * The names of the lists that hold the flag (keep), or that stop removing changed or cancelled for, when the
   * Default Allowlist is among them. Absent: the Default Blocklist alone.
   */
  lists?: string[];
  /** The Default Blocklist was created by this request. */
  created: boolean;
  /** Per title: `changed` when its rule's flag was set (keep) or cleared (stop). */
  titles: { name: string; vendor: string | null; outcome: 'changed' | 'unchanged' }[];
  /** Keep removing: enforcement was off on the list and is now on. */
  enforcementTurnedOn?: boolean;
  /** The list already removes every title on it (automatic uninstall on), so the flag changes nothing. */
  autoUninstallAlreadyOn: boolean;
  /** Stop removing: the names of those lists, when the Default Allowlist is among them. Absent: the Default Blocklist alone. */
  autoUninstallLists?: string[];
  /** Stop removing: queued automatic uninstalls of these titles that were cancelled. */
  cancelled?: number;
  /** A compliance check could not be queued; the next scheduled pass applies the change. */
  warning?: string;
  /** Keep removing: devices where automatic uninstall had given up on this list and starts again; absent when none. */
  devicesRestarted?: number;
  /** Keep removing: the Default Blocklist is not active, so nothing is removed until it is. */
  defaultBlocklistInactive?: true;
  /** Keep removing: the software policies the Default Blocklist now takes precedence over, as Approve and Deny answer. */
  overrides?: {
    policyId: string | null;
    name: string | null;
    mode: string | null;
    partnerWide: boolean;
    configPolicyId: string;
    configPolicyName: string | null;
    deviceCount: number;
  }[];
  /**
   * Sent by servers before the approve-and-deny change only (#15430): the list could not be linked to the organization's
   * default configuration policy. Now nothing is saved then, and the request is refused.
   */
  defaultConfigPolicyLink?: { linked: boolean; error?: string };
}

export interface SoftwareRemovalRunSummary {
  id: string;
  orgId: string;
  softwareName: string;
  vendor: string | null;
  status: SoftwareRemovalRunStatus;
  devicesTargeted: number;
  devicesSkipped: number;
  devicesRemoved: number;
  devicesFailed: number;
  devicesCancelled: number;
  requestedByUserId: string | null;
  createdAt: string;
  completedAt: string | null;
  stoppedAt: string | null;
}

/** Removal progress of one inventory title, for its row (POST /software-inventory/removals/summary). */
export interface SoftwareRemovalTitleSummary {
  /** Runs still in progress (`running`), that the caller may stop. */
  activeRunIds: string[];
  /** Devices of those runs by state, counting only devices in the caller's sites. */
  counts: Partial<Record<SoftwareRemovalDeviceState, number>>;
  /**
   * Devices of stopped runs that have not settled yet (`queued`, `running`,
   * `uninstalled`), unless a later run took the device over (#14796).
   */
  stoppedCounts: Partial<Record<SoftwareRemovalDeviceState, number>>;
  /**
   * Devices of completed runs that have not settled yet (`uninstalled`, waiting
   * for their next inventory report), under the same rule (#14840).
   */
  finishedCounts: Partial<Record<SoftwareRemovalDeviceState, number>>;
  /**
   * Devices that report the title and have an automatic uninstall of it queued
   * or running, or one that failed in the last 24 hours (#14796).
   */
  automatic: Partial<Record<SoftwareRemovalAutomaticState, number>>;
  /** With `automatic.waiting`: when the maintenance window ends (ISO 8601); null when the devices' windows end at different times. */
  automaticWaitingUntil?: string | null;
  /** Why the removal routes refuse the title by its name; null when they do not. */
  refusal: SoftwareRemovalTitleRefusal | null;
  /** A default list of the organization keeps removing the title (its denial has `autoRemove`). */
  keepRemoving: boolean;
  /** With `keepRemoving`: the names of those lists, when the Default Allowlist is among them. Absent: the Default Blocklist alone. */
  keepRemovingLists?: string[];
  /** With `keepRemoving`: that list is deactivated, so nothing is removed until it is active again. */
  keepRemovingInactive?: boolean;
  /** With `keepRemoving`: that list is active and enforces. False: nothing is removed until its enforcement is on. */
  keepRemovingEnforced?: boolean;
  /** With `keepRemoving`: devices that report the title on which the enforcing list stopped trying. */
  keepRemovingGaveUp?: number;
  /** Devices of any run of the title that failed, expired or still had it, in the last 24 hours. */
  recentFailures: number;
}

/** Keyed by `softwareRemovalTitleKey(name, vendor)`; every requested title has an entry. */
export type SoftwareRemovalSummary = Record<string, SoftwareRemovalTitleSummary>;

/** `POST /software-inventory/removals/summary`. */
export interface SoftwareRemovalSummaryResponse {
  data: SoftwareRemovalSummary;
  /**
   * The caller may change keep removing for the organization (the check
   * /keep-removing and /stop-removing make): false for a caller limited to
   * some sites or to exact devices.
   */
  keepRemovingAllowed: boolean;
}
