// The ONE place with the answers of the server for a deployment that waits for
// the maintenance windows of its devices (`scheduleType: 'policy_window'`), as
// the contract of the plan writes them. If the server differs, change it here.
import type { PolicyWindowResultFields } from "./deploymentPolicyWindow";

export const PW_ID = "5b0c1b2e-0000-4000-8000-000000000001";
export const PW_ORG = "5b0c1b2e-0000-4000-8000-0000000000aa";
/** Every test that looks at a time runs at this one. */
export const PW_NOW = "2027-01-02T12:00:00.000Z";

export const deviceId = (n: number) => `5b0c1b2e-0000-4000-8000-${String(n).padStart(12, "0")}`;

type Counts = { pending: number; waiting: number; inProgress: number; completed: number; failed: number; cancelled: number; total: number };

/** `waiting` is a part of `pending`; `total` is counted when it is not given. */
export function pwCounts(counts: Partial<Counts> = {}): Counts {
  const all = { pending: 0, waiting: 0, inProgress: 0, completed: 0, failed: 0, cancelled: 0, ...counts };
  return { ...all, total: counts.total ?? all.pending + all.inProgress + all.completed + all.failed + all.cancelled };
}

/** One deployment, in the list and as `data` of GET /software/deployments/:id. */
export const pwDeployment = (status: string, counts: Partial<Counts> = {}, extra: Record<string, unknown> = {}) => ({
  id: PW_ID,
  orgId: PW_ORG,
  name: "Reader for everyone",
  scheduleType: "policy_window",
  scheduledAt: null,
  dispatchedAt: null,
  createdAt: "2027-01-01T10:00:00.000Z",
  status,
  counts: pwCounts(counts),
  ...extra,
});

const NO_WINDOW_FIELDS: PolicyWindowResultFields = {
  waiting: false,
  windowOpensAt: null,
  windowClosesAt: null,
  windowTimezone: null,
  waitUntil: "2027-02-05T10:00:00.000Z",
  windowReason: null,
  missedWindow: false,
  cancelRequested: false,
};

/** One row of GET /software/deployments/:id/results. */
export const pwRow = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `row-${n}`,
  deploymentId: PW_ID,
  deviceId: deviceId(n),
  status: "pending",
  startedAt: null,
  completedAt: null,
  exitCode: null,
  output: null,
  errorMessage: null,
  retryCount: 0,
  deviceCommandId: null,
  hostname: `HOST-${n}`,
  deviceDisplayName: null,
  queuedOffline: false,
  sentAt: null,
  agentStage: null,
  agentStageAt: null,
  restorePoint: null,
  ...NO_WINDOW_FIELDS,
  ...extra,
});

/** Waits; its window opens in New York on Sunday at 02:00. */
export const pwWaiting = (n: number, extra: Record<string, unknown> = {}) =>
  pwRow(n, {
    waiting: true,
    windowOpensAt: "2027-01-03T07:00:00.000Z",
    windowClosesAt: "2027-01-03T09:00:00.000Z",
    windowTimezone: "America/New_York",
    ...extra,
  });
export const pwWithoutWindow = (n: number, extra: Record<string, unknown> = {}) =>
  pwRow(n, { waiting: true, windowReason: "none", ...extra });
/** The install is with the device. */
export const pwHandedOver = (n: number, extra: Record<string, unknown> = {}) =>
  pwRow(n, { deviceCommandId: `command-${n}`, sentAt: "2027-01-02T11:57:00.000Z", ...extra });
export const pwFailed = (n: number, extra: Record<string, unknown> = {}) =>
  pwRow(n, { status: "failed", completedAt: "2027-01-02T09:00:00.000Z", errorMessage: "Insufficient disk space", ...extra });

/** POST .../cancel */
export const pwCancelAnswer = (
  numbers: { cancelledWaiting: number; cancelledQueued: number; alreadyHandedOver: number },
  data: unknown = pwDeployment("in_progress", { pending: numbers.alreadyHandedOver, cancelled: numbers.cancelledWaiting + numbers.cancelledQueued }),
) => ({ data, cancelledQueuedCommands: numbers.cancelledQueued, ...numbers });

/** POST .../retry */
export const pwRetryAnswer = (retriedDeviceIds: string[], skippedDeviceIds: string[] = []) => ({ retriedDeviceIds, skippedDeviceIds });
