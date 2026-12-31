/**
 * What the maintenance windows of Configuration Policies mean for the devices
 * of a software deployment that waits for them (`scheduleType: 'policy_window'`).
 * A picture of one moment: a policy can change before a window opens.
 */

/** Days a device waits for its window, from the creation of the deployment or from a retry. */
export const POLICY_WINDOW_WAIT_DAYS = 35;

/** An opening, with the time zone of its window. `at` is an ISO instant. */
export interface PolicyWindowOpening {
  at: string;
  timezone: string;
}

export interface PolicyWindowCounts {
  devices: number;
  /** A window opens within {@link POLICY_WINDOW_WAIT_DAYS} days, the open ones included. */
  withWindow: number;
  /** A part of `withWindow`: open for at least the 15 minutes that a start needs. */
  openNow: number;
  withoutWindow: { none: number; opensTooLate: number };
  /** The devices of `withWindow` whose window suppresses patching. */
  suppressPatching: number;
  /** Over the devices of `withWindow` whose window is not open yet: the first and the last opening. */
  nextOpening: PolicyWindowOpening | null;
  lastDeviceOpening: PolicyWindowOpening | null;
}

/** The answer of `POST /software/deployments/window-preview`. */
export interface PolicyWindowPreview {
  asOf: string;
  organizations: Array<{ orgId: string; counts: PolicyWindowCounts }>;
}
