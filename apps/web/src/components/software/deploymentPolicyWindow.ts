import { i18n } from "@/lib/i18n";
import { formatNumber } from "@/lib/i18n/format";
import { formatDateTime, type UserDateTimeFormatOptions } from "@/lib/dateTimeFormat";
import { parseHashGrammar } from "../../lib/hashParams";
import { DEPLOYMENT_LIST_TAB, parseDeploymentListView, type DeploymentListView } from "./deploymentLinks";

/** `scheduleType` of a deployment whose devices each start in the window of their own configuration policy. */
export const POLICY_WINDOW = "policy_window";

/**
 * What the server adds to each device's result of such a deployment. A server
 * that does not know them sends none, so every field is optional.
 */
export interface PolicyWindowResultFields {
  /** Nothing was started for this attempt yet; the device is not "queued offline". */
  waiting?: boolean;
  windowOpensAt?: string | null;
  /** Empty beside an opening: no opening is in reach, and the opening is a mark, not a date. */
  windowClosesAt?: string | null;
  /** IANA zone of the window; without it times are shown in the viewer's zone. */
  windowTimezone?: string | null;
  /** When the wait ends. */
  waitUntil?: string | null;
  windowReason?: "none" | "opens_too_late" | "earlier_install_may_run" | (string & {}) | null;
  /** The install could not begin in the last window. */
  missedWindow?: boolean;
  /** Cancel was asked for after the install had been handed over. */
  cancelRequested?: boolean;
}

/** The numbers that cancel adds to its answer for such a deployment. */
export interface PolicyWindowCancelNumbers {
  cancelledWaiting?: number;
  cancelledQueued?: number;
  alreadyHandedOver?: number;
}

export interface RetryAnswer {
  retriedDeviceIds?: string[];
  skippedDeviceIds?: string[];
}

interface Counts {
  pending: number;
  /** A part of `pending`. */
  waiting?: number;
  inProgress: number;
  total: number;
}

export const isPolicyWindow = (deployment: { scheduleType?: string }): boolean => deployment.scheduleType === POLICY_WINDOW;

/** What has not ended, in its two parts. */
export function openDevices(counts: Counts): { toStart: number; onTheWay: number } {
  const toStart = counts.waiting ?? 0;
  return { toStart, onTheWay: Math.max(0, counts.pending - toStart) + counts.inProgress };
}

/** "Starts in maintenance windows · 12 of 15 to start"; null when the plain status says it. */
export function policyWindowStatusText(deployment: { scheduleType?: string; status: string; counts?: Counts }): string | null {
  if (!isPolicyWindow(deployment) || !deployment.counts) return null;
  const { counts, status } = deployment;
  if (status !== "pending" && !(status === "in_progress" && openDevices(counts).toStart > 0)) return null;
  const numbers = { toStart: formatNumber(openDevices(counts).toStart), total: formatNumber(counts.total) };
  return status === "pending"
    ? i18n.t("policies:software.deploymentList.policyWindow.starts", numbers)
    : i18n.t("policies:software.deploymentList.policyWindow.inProgress", numbers);
}

/** The list's address with the new type, which `parseDeploymentListView` takes for no type. */
export function parseListView(hash: string): DeploymentListView {
  const view = parseDeploymentListView(hash);
  const { tab, params } = parseHashGrammar(hash, [DEPLOYMENT_LIST_TAB]);
  return tab === DEPLOYMENT_LIST_TAB && params.type?.[0] === POLICY_WINDOW ? { ...view, type: POLICY_WINDOW } : view;
}

/** What a device that has not ended says about its window; null when its plain status says it. */
export type WindowState = "starts" | "none" | "too_late" | "cancelled_too_late";

export function windowState(row: PolicyWindowResultFields & { status: string }): WindowState | null {
  if (row.status !== "pending") return null;
  if (row.cancelRequested) return "cancelled_too_late";
  if (!row.waiting) return null;
  if (row.windowReason === "none") return "none";
  return row.windowReason === "opens_too_late" ? "too_late" : "starts";
}

/** No window comes in time: the device waits for a change of its policy, or ended without one. */
export const lacksWindow = (row: PolicyWindowResultFields): boolean =>
  row.windowReason === "none" || row.windowReason === "opens_too_late";

const TIME: UserDateTimeFormatOptions = {
  weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
};

/** In the window's zone, and the viewer's beside it when the clocks differ. */
export function windowTime(at: string, timezone: string | null | undefined): string {
  const named = formatDateTime(at, { ...TIME, timeZoneName: "short", ...(timezone ? { timeZone: timezone } : {}) });
  const viewer = formatDateTime(at, TIME);
  if (!timezone || formatDateTime(at, { ...TIME, timeZone: timezone }) === viewer) return named;
  return i18n.t("policies:software.deploymentProgress.policyWindow.withYourTime", { time: named, yourTime: viewer });
}

/** The line about the opening of a waiting device; null when there is none to name. */
export function openingText(row: PolicyWindowResultFields, now: number = Date.now()): string | null {
  const opens = Date.parse(row.windowOpensAt ?? "");
  const closes = Date.parse(row.windowClosesAt ?? "");
  const known = Number.isFinite(opens) && Number.isFinite(closes);
  if (known && opens > now) {
    return i18n.t("policies:software.deploymentProgress.policyWindow.opens", { time: windowTime(row.windowOpensAt!, row.windowTimezone) });
  }
  if (lacksWindow(row)) return null;
  if (known && closes > now) {
    return i18n.t("policies:software.deploymentProgress.policyWindow.openUntil", { time: windowTime(row.windowClosesAt!, row.windowTimezone) });
  }
  // Not read yet, or read before the window closed.
  return i18n.t("policies:software.deploymentProgress.policyWindow.lookingUp");
}
