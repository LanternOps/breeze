import { i18n } from "@/lib/i18n";
import { formatNumber } from "@/lib/i18n/format";
import { runAction, handleActionError } from "@/lib/runAction";
import { isUnknownOutcome, requireApiAnswer } from "@/lib/unknownOutcome";
import { fetchWithAuth } from "../../stores/auth";
import { showToast } from "../shared/Toast";
import type { SoftwareDeploymentCounts } from "./DeploymentList";
import type { PolicyWindowCancelNumbers } from "./deploymentPolicyWindow";

type CancelAnswer = PolicyWindowCancelNumbers & {
  data?: { counts?: SoftwareDeploymentCounts };
  cancelledQueuedCommands?: number;
};

/** What the numbers of a deployment in maintenance windows say; null without them, and when nothing was left to cancel. */
function windowsToast(answer: CancelAnswer): { type: "success" | "info"; message: string } | null {
  const cancelled = Number(answer.cancelledWaiting ?? 0) + Number(answer.cancelledQueued ?? 0);
  const handedOver = Number(answer.alreadyHandedOver ?? 0);
  if (cancelled + handedOver === 0) return null;
  const parts = [
    cancelled > 0
      ? i18n.t("policies:software.cancelDeployment.policyWindow.cancelled", { count: cancelled, formatted: formatNumber(cancelled) })
      : i18n.t("policies:software.cancelDeployment.policyWindow.nothing"),
  ];
  if (handedOver > 0) parts.push(i18n.t("policies:software.cancelDeployment.policyWindow.handedOver", { count: handedOver, formatted: formatNumber(handedOver) }));
  return { type: cancelled > 0 ? "success" : "info", message: parts.join(" ") };
}

/**
 * Cancels a deployment and says what the answer says. The server answers 200
 * also when no install was waiting any more, so the counts tell whether
 * anything was cancelled; its status calls a mix of completed and cancelled
 * installs in progress, so that is not asked. The caller reads the deployment again afterwards,
 * whatever came back.
 */
export async function cancelDeployment(
  url: string,
  /** How many of its devices were cancelled already when the question was asked. */
  cancelledBefore: number,
): Promise<void> {
  const failed = i18n.t("policies:software.deploymentList.failedToCancelDeployment");
  const sayNotKnown = () =>
    showToast({ type: "warning", message: i18n.t("policies:software.cancelDeployment.notKnown") });
  let unknown = false;
  try {
    const answer = await runAction<CancelAnswer>({
      request: () => fetchWithAuth(url, { method: "POST", body: JSON.stringify({}) }),
      errorFallback: failed,
      parseSuccess: (data) => requireApiAnswer(data) as CancelAnswer,
      suppressErrorToast: (status, code, body) => (unknown = isUnknownOutcome(status, code, body)),
    });
    const counts = answer.data?.counts;
    if (!counts) {
      sayNotKnown();
      return;
    }
    const ofWindows = windowsToast(answer);
    if (ofWindows) {
      showToast(ofWindows);
      return;
    }
    // All three numbers are there and 0: what was cancelled since the question, somebody else cancelled.
    const nothingByNumbers = [answer.cancelledWaiting, answer.cancelledQueued, answer.alreadyHandedOver]
      .every((number) => typeof number === "number");
    if (!nothingByNumbers && (counts.cancelled > cancelledBefore || Number(answer.cancelledQueuedCommands) > 0)) {
      showToast({ type: "success", message: i18n.t("policies:software.deploymentList.deploymentCancelled") });
      return;
    }
    showToast({
      type: "info",
      message:
        // In maintenance windows an install that began is still stored as pending.
        counts.inProgress > 0 || (nothingByNumbers && counts.pending > 0)
          ? i18n.t("policies:software.cancelDeployment.nothingAllStarted")
          : i18n.t("policies:software.cancelDeployment.nothingEnded"),
    });
  } catch (err) {
    if (unknown) {
      sayNotKnown();
      return;
    }
    handleActionError(err, failed);
  }
}
