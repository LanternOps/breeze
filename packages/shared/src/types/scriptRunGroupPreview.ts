import type { GroupExecutionSummary } from './deviceGroupExecution';

/** One requested group in a {@link ScriptRunGroupPreview}. */
export interface ScriptRunGroupPreviewGroup {
  groupId: string;
  /** The group's part of the preview's devices. A device in several of the groups counts in each. */
  count: number;
  /** The group may not be used as a target; it adds no device to the run. */
  refused: boolean;
  /** What the group runs on, or why it runs on none, as the caller may see it. */
  execution: GroupExecutionSummary;
}

/**
 * What a script run on saved device groups takes at this moment
 * (`POST /scripts/group-target/preview`, and the body of a 409
 * {@link SCRIPT_RUN_GROUP_TARGET_CHANGED}). The server resolves the groups as
 * it does for the run. The checks of each device (decommissioned, the script's
 * OS and organization, maintenance windows) follow when the script runs, so
 * fewer devices than `count` may run it.
 */
export interface ScriptRunGroupPreview {
  /**
   * The devices the groups resolve to, each counted once. A decommissioned
   * member of a static group is one of them; the run answers it `excluded`
   * (`device_decommissioned`).
   */
  count: number;
  /**
   * Stands for the devices and the numbers per group of this preview. Send it
   * back with the run as `previewDigest`. Null when nothing can run: no
   * device, or more than `maxTargets`.
   */
  previewDigest: string | null;
  /** Most devices one run takes. */
  maxTargets: number;
  /** In request order. */
  groups: ScriptRunGroupPreviewGroup[];
  /** The devices per organization. Empty when `previewDigest` is null. */
  organizations: { orgId: string; count: number }[];
  /** The operating systems among the devices. Empty when `previewDigest` is null. */
  osTypes: string[];
  /** Devices of the groups left out because they are at sites the caller has no access to. */
  outsideSites: number;
}

/** The code of a run refused because it would take other devices than the confirmed preview. */
export const SCRIPT_RUN_GROUP_TARGET_CHANGED = 'GROUP_TARGET_CHANGED';
