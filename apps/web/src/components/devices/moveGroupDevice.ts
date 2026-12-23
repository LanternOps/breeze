import { i18n } from "@/lib/i18n";
import { ActionError, runAction } from "@/lib/runAction";
import { isUnknownOutcome } from "@/lib/unknownOutcome";
import { fetchWithAuth } from "@/stores/auth";
import { showToast } from "../shared/Toast";

type Named = { id: string; name: string };

/**
 * Moves one device between two static groups and says how it ended. Membership
 * has its own endpoints (`PATCH /device-groups/:id` takes no devices, #3554).
 * The device is added first and removed after, so a move that stops half way
 * leaves it in both groups, never in none.
 *
 * `moved`: both steps are done. `refused`: nothing changed. `unclear`: a step
 * may have happened, so the caller reads the groups again.
 */
export async function moveGroupDevice(device: Named, source: Named, target: Named): Promise<"moved" | "refused" | "unclear"> {
  const names = { device: device.name, source: source.name, target: target.name };
  const errorFallback = i18n.t("devices:deviceGroupsPage.failedToMoveDevice");
  let unknown = false;
  let added = false;
  const suppressErrorToast = (status: number, code: string | undefined, body?: unknown) => {
    unknown = isUnknownOutcome(status, code, body);
    // Once the device is added, the message below says where it is.
    return unknown || (added && status !== 401);
  };
  try {
    await runAction({
      request: () => fetchWithAuth(`/device-groups/${target.id}/devices`, {
        method: "POST",
        body: JSON.stringify({ deviceIds: [device.id] }),
      }),
      errorFallback,
      suppressErrorToast,
    });
    added = true;
    await runAction({
      request: () => fetchWithAuth(`/device-groups/${source.id}/devices/${device.id}`, { method: "DELETE" }),
      errorFallback,
      suppressErrorToast,
      successMessage: i18n.t("devices:deviceGroupsPage.move.done", names),
    });
    return "moved";
  } catch (err) {
    if (unknown) {
      showToast({ type: "warning", message: i18n.t("devices:deviceGroupsPage.move.notKnown", names) });
      return "unclear";
    }
    if (!added) return "refused";
    // It left the first group meanwhile, which is what the second step is for.
    if (err instanceof ActionError && err.status === 404) {
      showToast({ type: "success", message: i18n.t("devices:deviceGroupsPage.move.done", names) });
      return "moved";
    }
    if (!(err instanceof ActionError && err.status === 401)) {
      const reason = err instanceof Error ? err.message : errorFallback;
      showToast({ type: "error", message: i18n.t("devices:deviceGroupsPage.move.inBoth", { ...names, reason }) });
    }
    return "unclear";
  }
}
