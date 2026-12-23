import { i18n } from "@/lib/i18n";
import { runAction, handleActionError } from "@/lib/runAction";
import { isUnknownOutcome } from "@/lib/unknownOutcome";
import { fetchWithAuth } from "../../stores/auth";
import { showToast } from "../shared/Toast";
import type {
  SoftwareDeploymentAggregateStatus,
  SoftwareDeploymentCounts,
} from "./DeploymentList";

type CancelAnswer = {
  data?: { status?: SoftwareDeploymentAggregateStatus; counts?: SoftwareDeploymentCounts };
  cancelledQueuedCommands?: number;
} | null;

/**
 * Cancels a deployment and says what the answer says. The server answers 200
 * also when no install was waiting any more, so the counts tell whether
 * anything was cancelled. The caller reads the deployment again afterwards,
 * whatever came back.
 */
export async function cancelDeployment(
  url: string,
  /** How many of its devices were cancelled already when the question was asked. */
  cancelledBefore: number,
): Promise<void> {
  const failed = i18n.t("policies:software.deploymentList.failedToCancelDeployment");
  let unknown = false;
  try {
    const answer = await runAction<CancelAnswer>({
      request: () => fetchWithAuth(url, { method: "POST", body: JSON.stringify({}) }),
      errorFallback: failed,
      suppressErrorToast: (status, code, body) => (unknown = isUnknownOutcome(status, code, body)),
    });
    const counts = answer?.data?.counts;
    if (!counts || counts.cancelled > cancelledBefore || Number(answer?.cancelledQueuedCommands) > 0) {
      showToast({ type: "success", message: i18n.t("policies:software.deploymentList.deploymentCancelled") });
      return;
    }
    const status = answer?.data?.status;
    showToast({
      type: "info",
      message:
        status === "pending" || status === "in_progress"
          ? i18n.t("policies:software.cancelDeployment.nothingAllStarted")
          : i18n.t("policies:software.cancelDeployment.nothingEnded"),
    });
  } catch (err) {
    if (unknown) {
      showToast({ type: "warning", message: i18n.t("policies:software.cancelDeployment.notKnown") });
      return;
    }
    handleActionError(err, failed);
  }
}
