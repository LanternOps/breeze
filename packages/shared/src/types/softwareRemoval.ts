import type { SoftwareRemovalRunStatus, SoftwareRemovalSkipReason } from '../constants/softwareRemoval';
import type { SoftwareRemovalTargetStatus } from '../constants/softwareRemoval';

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
  keepRemovingCoverage?: {
    governedByDefaultBlocklist: number;
    otherPolicies: { id: string; name: string; devices: number }[];
    autoUninstallAlreadyOn: boolean;
  };
}

export interface SoftwareRemovalPreview {
  orgs: SoftwareRemovalPreviewOrg[];
  totalDevices: number;
  capped: boolean;
}

export interface SoftwareRemovalRunResult {
  /** Per organization: devices with an uninstall queued, skipped with a reason, and refused by the command queue. */
  runs: { runId: string; orgId: string; queued: number; skipped: number; failed: number }[];
  /** Posted device ids that no longer report the title; dropped, never replaced. */
  dropped: number;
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
  counts: Partial<Record<SoftwareRemovalTargetStatus, number>>;
  /** The organization's Default Blocklist keeps removing the title (its rule has `autoRemove`). */
  keepRemoving: boolean;
  /** Devices of any run of the title that failed, expired or still had it, in the last 24 hours. */
  recentFailures: number;
}

/** Keyed by `softwareRemovalTitleKey(name, vendor)`; every requested title has an entry. */
export type SoftwareRemovalSummary = Record<string, SoftwareRemovalTitleSummary>;
