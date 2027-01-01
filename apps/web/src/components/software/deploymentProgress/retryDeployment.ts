import { i18n } from "@/lib/i18n";
import { runAction, handleActionError } from "@/lib/runAction";
import { isUnknownOutcome } from "@/lib/unknownOutcome";
import { fetchWithAuth } from "../../../stores/auth";
import { showToast } from "../../shared/Toast";
import { readBody } from "../../shared/states";
import type { RetryAnswer } from "../deploymentPolicyWindow";

/** What one retry takes at most: the server's own limit. */
export const RETRY_LIMIT = 1000;
const PAGE = 500;

/** The devices a question is about, and how many failed ones it leaves out. */
export interface FailedDevices {
  deviceIds: string[];
  left: number;
}

/** Reads the failed devices of a deployment, over all pages, up to what one retry takes. */
export async function readFailedDevices(deploymentId: string, orgId: string | undefined): Promise<FailedDevices> {
  const ids = new Set<string>();
  let total = 0;
  for (let offset = 0; offset < RETRY_LIMIT; offset += PAGE) {
    const params = new URLSearchParams({ status: "failed", limit: String(PAGE), ...(offset > 0 ? { offset: String(offset) } : {}), ...(orgId ? { orgId } : {}) });
    const body = await readBody<{ data?: Array<{ deviceId: string }>; total?: number } | null>(
      await fetchWithAuth(`/software/deployments/${deploymentId}/results?${params}`),
    );
    if (!Array.isArray(body?.data)) throw new Error("failed devices: malformed response");
    for (const { deviceId } of body.data) ids.add(deviceId);
    total = Number(body.total ?? ids.size);
    if (body.data.length < PAGE || offset + PAGE >= total) break;
  }
  return { deviceIds: [...ids], left: Math.max(0, total - ids.size) };
}

/**
 * Sends exactly these devices back to waiting and says what the answer says.
 * The caller reads the deployment again afterwards, whatever came back.
 */
export async function retryInWindows(url: string, deviceIds: string[]): Promise<void> {
  // Without a device the server would take every failed one.
  if (deviceIds.length === 0) return;
  const failed = i18n.t("policies:software.deploymentProgress.failedToRetryDeployment");
  let unknown = false;
  try {
    const answer = await runAction<RetryAnswer>({
      request: () => fetchWithAuth(url, { method: "POST", body: JSON.stringify({ deviceIds }) }),
      errorFallback: failed,
      parseSuccess: (data) => {
        if (!Array.isArray((data as RetryAnswer | null)?.retriedDeviceIds)) {
          // Accepted or not: the answer does not say.
          unknown = true;
          throw new Error("not an answer to a retry");
        }
        return data as RetryAnswer;
      },
      suppressErrorToast: (status, code, body) => (unknown ||= isUnknownOutcome(status, code, body)),
    });
    const retried = answer.retriedDeviceIds!.length;
    const skipped = answer.skippedDeviceIds?.length ?? 0;
    showToast(
      retried === 0
        ? { type: "info", message: i18n.t("policies:software.deploymentProgress.policyWindow.nothingRetried") }
        : { type: "success", message: [i18n.t("policies:software.deploymentProgress.policyWindow.retried", { count: retried }), ...(skipped > 0 ? [i18n.t("policies:software.deploymentProgress.policyWindow.skipped", { count: skipped })] : [])].join(" ") },
    );
  } catch (err) {
    if (unknown) showToast({ type: "warning", message: i18n.t("policies:software.deploymentProgress.policyWindow.retryNotKnown") });
    else handleActionError(err, failed);
  }
}
