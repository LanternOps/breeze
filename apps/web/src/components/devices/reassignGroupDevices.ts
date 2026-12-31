import { i18n } from "@/lib/i18n";
import { extractApiError } from "@/lib/apiError";
import { ActionError, runAction } from "@/lib/runAction";
import { isUnknownOutcome } from "@/lib/unknownOutcome";
import { fetchWithAuth } from "@/stores/auth";
import { membershipBatches } from "./bulkGroupMembership";

type Named = { id: string; name: string };

export type ReassignResult =
  /** Every device of the group is in the chosen one. */
  | { status: "added"; count: number }
  /** `changed`: some devices were, or may have been, added. No message: the auth redirect took over. */
  | { status: "stopped"; changed: boolean; message?: string };

/** A reason of the server as part of a longer sentence. */
export const withoutFullStop = (reason: string) => reason.trim().replace(/\.$/, "");

/**
 * Adds every device of a static group to another one, before the group is
 * deleted. The members are read now, not taken from the list on the page, which
 * may name only some of them. Unless the result is `added`, the caller must not
 * delete the group: a device would be left without one.
 */
export async function addDevicesToGroup(source: Named & { deviceCount: number }, target: Named): Promise<ReassignResult> {
  const names = { name: source.name, target: target.name };
  const refused = (reason: string, changed = false): ReassignResult => ({
    status: "stopped",
    changed,
    message: i18n.t("devices:deviceGroupsPage.reassign.refused", { ...names, reason: withoutFullStop(reason) }),
  });

  const read = async (path: string) => {
    const response = await fetchWithAuth(path).catch(() => null);
    return { response, body: (await response?.json().catch(() => null)) as { data?: unknown } | null | undefined };
  };

  const { response, body } = await read(`/device-groups/${source.id}/devices`);
  if (response?.status === 401) return { status: "stopped", changed: false };
  if (!response?.ok || !Array.isArray(body?.data)) {
    return refused(extractApiError(response?.ok ? null : body, "") || i18n.t("devices:deviceGroupsPage.failedToLoadGroupMembership"));
  }
  const deviceIds = [...new Set((body.data as Array<{ deviceId?: unknown }>)
    .map((member) => member?.deviceId)
    .filter((id): id is string => typeof id === "string"))];

  if (deviceIds.length < source.deviceCount) {
    // The number on the page may be old; ask once more before saying no.
    const now = await read(`/device-groups/${source.id}`);
    const total = (now.body?.data as { deviceCount?: unknown } | undefined)?.deviceCount;
    const known = now.response?.ok && typeof total === "number" ? total : source.deviceCount;
    if (deviceIds.length < known) {
      return {
        status: "stopped",
        changed: false,
        message: i18n.t("devices:deviceGroupsPage.reassign.incomplete", { ...names, shown: deviceIds.length, total: known }),
      };
    }
  }

  let added = 0;
  let unknown = false;
  try {
    for (const batch of membershipBatches(deviceIds)) {
      await runAction({
        request: () => fetchWithAuth(`/device-groups/${target.id}/devices`, {
          method: "POST",
          body: JSON.stringify({ deviceIds: batch }),
        }),
        errorFallback: i18n.t("devices:deviceGroupsPage.failedToUpdateGroupMembership"),
        // The reason stands in the question, which stays open.
        suppressErrorToast: (status, code, answer) => {
          unknown = status >= 500 || isUnknownOutcome(status, code, answer);
          return status !== 401;
        },
      });
      added += batch.length;
    }
  } catch (err) {
    if (err instanceof ActionError && err.status === 401) return { status: "stopped", changed: added > 0 };
    if (unknown) {
      return { status: "stopped", changed: true, message: i18n.t("devices:deviceGroupsPage.reassign.notKnown", names) };
    }
    return refused(err instanceof Error ? err.message : i18n.t("devices:deviceGroupsPage.failedToUpdateGroupMembership"), added > 0);
  }
  return { status: "added", count: deviceIds.length };
}
