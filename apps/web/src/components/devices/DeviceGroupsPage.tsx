import {
  useState,
  useEffect,
  useMemo,
  useCallback,
  type DragEvent,
} from "react";
import { Plus, Pencil, Trash2, Shield, Play, ListFilter, LayoutDashboard } from "lucide-react";
import { fetchWithAuth } from "@/stores/auth";
import { fetchAllSites } from "@/lib/fetchAllSites";
import { AllOrgsBadge, PartnerGroupMembers } from "./PartnerGroupDetails";
import { GroupEvaluationStatus, useGroupRefresh, type GroupEvaluation } from "./GroupEvaluationStatus";
import { usePartnerGroupCapabilities, groupApiErrorMessage, type GroupOwnerScope } from "./partnerGroups";
import { DeviceGroupFormDialog } from "./DeviceGroupFormDialog";
import { DeviceGroupReportUsage } from "./DeviceGroupReportUsage";
import { UnconvertedSavedFilters } from "./UnconvertedSavedFilters";
import { ActionMenu } from "../shared/ActionMenu";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { Dialog } from "../shared/Dialog";
import DeployMonitorDialog from "../monitoring/DeployMonitorDialog";
import { useFleetOrgOwner } from "@/hooks/useFleetOrgOwner";
import { asList } from "@/lib/asList";
import { runAction, ActionError } from "@/lib/runAction";
import { applyAssignments, parseApplyFailure } from "../configurationPolicies/appliesTo/appliesToApi";
import { showToast } from "../shared/Toast";
import type { ScriptAdmissionResult } from "@breeze/shared";
import type { FilterConditionGroup } from "@breeze/shared";
import { deviceGroupDevicesHref } from "./list/devicesHref";
import { useDeviceFilterFields } from "../filters/useDeviceFilterFields";
import { describeFilterConditions } from "./filterMigration";
import {
  deviceOsType,
  matchDeviceIds,
  type DeviceGroupRule,
} from "./deviceGroupMatching";
import { useTranslation } from "react-i18next";
import { MAX_DASHBOARD_GROUPS } from "@breeze/shared";
import { useDashboardGroups, type DashboardGroupsState } from "../../lib/dashboardGroups";
import { admissionReasonsSummary } from "../scripts/admissionReason";
import "../../lib/i18n";
import { useHashState } from "../../lib/useHashState";
import { replaceUrl } from "../../lib/replaceUrl";
import type { GroupExecutionSummary } from "@breeze/shared";
import { GroupReviewCounts, readReviewSummary } from "./admissions/GroupReviewCounts";

type OSType = "windows" | "macos" | "linux";

/**
 * Whatever `/devices` returned. The list endpoint reports `osType` (never
 * `os`) and omits `siteName` entirely, so every field beyond `id` is optional
 * and read through a helper rather than dereferenced.
 */
type Device = {
  id: string;
  hostname?: string;
  osType?: OSType;
  /** Legacy alias this page used to assume; tolerated on read only. */
  os?: OSType;
  siteId?: string;
  siteName?: string;
  tags?: string[];
};

type GroupType = "static" | "dynamic";

type DeviceGroup = {
  id: string;
  orgId?: string | null;
  ownerScope?: GroupOwnerScope;
  evaluation?: GroupEvaluation | null;
  /** What execution features do with the group; null for a redacted row. */
  execution?: GroupExecutionSummary | null;
  name: string;
  description?: string | null;
  type: GroupType;
  deviceCount?: number;
  deviceIds?: string[];
  devices?: Device[];
  /**
   * Legacy, read-only. The web app has not authored these since the
   * FilterBuilder landed — see `handleSubmitGroup`.
   */
  rules?: DeviceGroupRule[] | null;
  filterConditions?: FilterConditionGroup | null;
  policy?: { id: string; name: string };
};

type Site = {
  id: string;
  name: string;
};

type Policy = {
  id: string;
  name: string;
};

type Script = {
  id: string;
  name: string;
};

type ModalMode =
  | "closed"
  | "create"
  | "edit"
  | "delete"
  | "bulk-script"
  | "bulk-policy"
  | "monitor";

// `/devices/groups#create` opens the create dialog on load. Linked from the
// Devices page Add-filter picker (DevicesPage `createGroupHref`, #9865).
const CREATE_HASH = "create";

type DragPayload = {
  deviceId: string;
  fromGroupId: string;
};

/**
 * Mirrors the `deviceIds` cap in the API's `executeScriptSchema`
 * (`apps/api/src/services/scriptRunRequest.ts`). Checked client-side so the
 * user gets a sentence naming the device count instead of a raw validation
 * error; the server still enforces it.
 */
const MAX_SCRIPT_TARGETS = 500;

const osLabels: Record<OSType, string> = {
  windows: "Windows",
  macos: "macOS",
  linux: "Linux",
};

/** OS label for a device, tolerating the missing/renamed OS field. */
const osLabel = (device: Device): string => {
  const os = deviceOsType(device);
  return osLabels[os as OSType] ?? os;
};

const normalizeGroup = (group: DeviceGroup): DeviceGroup => {
  const inferredType: GroupType =
    group.type ??
    (group.filterConditions || (group.rules && group.rules.length > 0)
      ? "dynamic"
      : "static");
  const deviceIds =
    group.deviceIds ?? group.devices?.map((device) => device.id) ?? [];

  return {
    ...group,
    type: inferredType,
    deviceIds,
  };
};

const buildRuleLabel = (
  rule: DeviceGroupRule,
  siteNameById: Map<string, string>,
): string => {
  const fieldLabel =
    rule.field === "os"
      ? "OS"
      : rule.field === "site"
        ? "Site"
        : rule.field === "tag"
          ? "Tag"
          : "Hostname";
  const operatorLabel =
    rule.operator === "is"
      ? "is"
      : rule.operator === "is_not"
        ? "is not"
        : rule.operator === "contains"
          ? "contains"
          : rule.operator === "not_contains"
            ? "does not contain"
            : rule.operator === "matches"
              ? "matches"
              : "does not match";

  const value =
    rule.field === "site"
      ? (siteNameById.get(rule.value) ?? rule.value)
      : rule.value;

  return `${fieldLabel} ${operatorLabel} ${value || "..."}`;
};

const parseDragPayload = (event: DragEvent): DragPayload | null => {
  const data = event.dataTransfer.getData("text/plain");
  if (!data) return null;
  try {
    const parsed = JSON.parse(data) as DragPayload;
    if (parsed?.deviceId && parsed?.fromGroupId) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
};

/** "Show on dashboard" on a group row (#13139); hidden when the dashboard groups cannot be read. */
function GroupDashboardToggle({ dashboard, groupId }: { dashboard: DashboardGroupsState; groupId: string }) {
  const { t } = useTranslation("devices");
  if (dashboard.unavailable || dashboard.groupIds === null) return null;
  const shown = dashboard.isShown(groupId);
  const blocked = !shown && dashboard.atLimit;
  return (
    <button
      type="button"
      data-testid={`group-dashboard-toggle-${groupId}`}
      onClick={() => void dashboard.toggle(groupId)}
      disabled={blocked || dashboard.pendingId === groupId}
      title={blocked ? t("deviceGroupsPage.dashboard.limit", { count: MAX_DASHBOARD_GROUPS }) : undefined}
      className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
    >
      <LayoutDashboard className="h-4 w-4" />
      {shown ? t("deviceGroupsPage.dashboard.remove") : t("deviceGroupsPage.dashboard.show")}
    </button>
  );
}

export default function DeviceGroupsPage() {
  const { t } = useTranslation("devices");
  const dashboard = useDashboardGroups();
  // Static catalog + org/partner custom fields (#8843): the rule builder's
  // field picker and the card's condition chips both draw from it.
  const filterFields = useDeviceFilterFields();
  const { canCreatePartnerGroup, canWritePartnerGroups } = usePartnerGroupCapabilities();
  const [ownerFilter, setOwnerFilter] = useHashState<GroupOwnerScope | "all">("all", (hash) => {
    const owner = new URLSearchParams(hash).get("owner");
    return owner === "organization" || owner === "partner" ? owner : undefined;
  });
  const changeOwnerFilter = (owner: GroupOwnerScope | "all") => {
    setOwnerFilter(owner);
    const hash = new URLSearchParams(window.location.hash.slice(1));
    if (owner === "all") hash.delete("owner");
    else hash.set("owner", owner);
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}${hash.size ? `#${hash}` : ""}`);
  };
  const [needsReview, setNeedsReview] = useHashState<boolean>(false, (hash) =>
    new URLSearchParams(hash).get("review") === "needs" ? true : undefined);
  const toggleNeedsReview = () => {
    const next = !needsReview;
    setNeedsReview(next);
    const hash = new URLSearchParams(window.location.hash.slice(1));
    if (next) hash.set("review", "needs");
    else hash.delete("review");
    replaceUrl(`${window.location.pathname}${window.location.search}${hash.size ? `#${hash}` : ""}`);
  };
  const [groups, setGroups] = useState<DeviceGroup[]>([]);
  const visibleGroups = useMemo(
    () => groups.filter((group) =>
      (ownerFilter === "all" || (group.ownerScope ?? "organization") === ownerFilter) &&
      (!needsReview || (readReviewSummary(group.execution)?.toReview ?? 0) > 0)),
    [groups, ownerFilter, needsReview],
  );
  const [devices, setDevices] = useState<Device[]>([]);
  const [sites, setSites] = useState<Site[]>([]);
  const [policies, setPolicies] = useState<Policy[]>([]);
  const [scripts, setScripts] = useState<Script[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [modalMode, setModalMode] = useState<ModalMode>("closed");
  const [selectedGroup, setSelectedGroup] = useState<DeviceGroup | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string>();
  // Organization names for the rule chips.
  const fleet = useFleetOrgOwner();
  const [selectedGroupIds, setSelectedGroupIds] = useState<Set<string>>(
    new Set(),
  );
  const [bulkScriptId, setBulkScriptId] = useState("");
  const [bulkPolicyId, setBulkPolicyId] = useState("");
  const [deleteReassignGroupId, setDeleteReassignGroupId] = useState("");
  const [draggingDevice, setDraggingDevice] = useState<DragPayload | null>(
    null,
  );
  const [dragOverGroupId, setDragOverGroupId] = useState<string | null>(null);


  const deviceById = useMemo(() => {
    return new Map(devices.map((device) => [device.id, device]));
  }, [devices]);

  const siteOptions = useMemo(() => {
    if (sites.length > 0) {
      return sites;
    }
    const seen = new Map<string, string>();
    devices.forEach((device) => {
      if (device.siteId && device.siteName) {
        seen.set(device.siteId, device.siteName);
      }
    });
    return Array.from(seen.entries()).map(([id, name]) => ({ id, name }));
  }, [devices, sites]);

  const siteNameById = useMemo(() => {
    return new Map(siteOptions.map((site) => [site.id, site.name]));
  }, [siteOptions]);

  const tagOptions = useMemo(() => {
    const tags = new Set<string>();
    devices.forEach((device) => {
      device.tags?.forEach((tag: string) => tags.add(tag));
    });
    return Array.from(tags).sort((a, b) => a.localeCompare(b));
  }, [devices]);


  const fetchGroups = useCallback(async () => {
    try {
      setLoading(true);
      setError(undefined);
      // `includeMemberships` is what puts `deviceIds` on each row. Without it
      // every static group renders as empty and the drag-and-drop move is inert
      // (its source-membership guard can never pass).
      const response = await fetchWithAuth(
        "/device-groups?includeMemberships=true&ownerScope=all",
      );
      if (!response.ok) {
        throw new Error("Failed to fetch device groups");
      }
      const data = await response.json();
      const nextGroups = asList<DeviceGroup>(data, "groups").map(normalizeGroup);
      setGroups(nextGroups);
      return nextGroups;
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t("deviceGroupsPage.failedToFetchDeviceGroups"),
      );
    } finally {
      setLoading(false);
    }
  }, []);

  // A re-read that keeps the list on screen (no loading state): after a
  // Refresh finishes, or a save that wrote part of its change.
  const reloadGroupsQuietly = useCallback(async () => {
    try {
      const response = await fetchWithAuth("/device-groups?includeMemberships=true&ownerScope=all");
      if (!response.ok) return;
      setGroups(asList<DeviceGroup>(await response.json(), "groups").map(normalizeGroup));
    } catch {
      // The list on screen stays; the next full load shows any error.
    }
  }, []);
  const { refresh: refreshGroup, watch: watchGroup, refreshingIds, retryAfterSeconds, refreshOutcomes } = useGroupRefresh(() => void reloadGroupsQuietly());

  const fetchDevices = useCallback(async () => {
    try {
      const response = await fetchWithAuth("/devices");
      if (response.ok) {
        const data = await response.json();
        setDevices(asList<Device>(data, "devices"));
      }
    } catch {
      // Devices are optional for the page to render.
    }
  }, []);

  const fetchSites = useCallback(async () => {
    try {
      // Sites live under the orgs router (`/orgs/sites`) — a bare `/sites`
      // 404s, which this page swallowed silently. `fetchAllSites` (#6412)
      // pages to exhaustion instead of the route's default 50-row page.
      setSites(await fetchAllSites<Site>("/orgs/sites"));
    } catch {
      // Sites are optional and can be derived from device data.
    }
  }, []);

  const fetchPolicies = useCallback(async () => {
    try {
      const response = await fetchWithAuth("/configuration-policies?limit=100");
      if (response.ok) {
        const data = await response.json();
        setPolicies(asList<Policy>(data, "policies", "data"));
      }
    } catch {
      // Policies are optional for this page.
    }
  }, []);

  const fetchScripts = useCallback(async () => {
    try {
      const response = await fetchWithAuth("/scripts");
      if (response.ok) {
        const data = await response.json();
        setScripts(asList<Script>(data, "scripts"));
      }
    } catch {
      // Scripts are optional for this page.
    }
  }, []);

  useEffect(() => {
    fetchGroups();
    fetchDevices();
    fetchSites();
    fetchPolicies();
    fetchScripts();
  }, [fetchGroups, fetchDevices, fetchPolicies, fetchScripts, fetchSites]);

  useEffect(() => {
    setSelectedGroupIds((prev) => {
      const next = new Set<string>();
      visibleGroups.forEach((group) => {
        if (prev.has(group.id)) {
          next.add(group.id);
        }
      });
      return next;
    });
  }, [visibleGroups]);


  const handleOpenCreate = () => {
    setSelectedGroup(null);
    setModalMode("create");
  };

  const handleOpenEdit = (group: DeviceGroup) => {
    setSelectedGroup(group);
    setModalMode("edit");
  };

  const handleOpenDelete = (group: DeviceGroup) => {
    setSelectedGroup(group);
    setDeleteReassignGroupId("");
    setModalMode("delete");
  };

  // `#create` deep link (#9865): the Devices page "Add filter → New group…"
  // shortcut lands here so groups have one create path. Adopted post-mount so
  // the first client render still matches the SSR markup (#2421).
  useEffect(() => {
    if (window.location.hash === `#${CREATE_HASH}`) handleOpenCreate();
    // Mount-only: the hash is an entry point, not live state.
  }, []);

  const handleCloseModal = () => {
    // Drop the deep-link hash so a reload doesn't reopen the dialog. Replace,
    // not assign, so Back doesn't step through a bare `#` entry.
    if (window.location.hash === `#${CREATE_HASH}`) {
      window.history.replaceState(
        window.history.state,
        "",
        window.location.pathname + window.location.search,
      );
    }
    setModalMode("closed");
    setSelectedGroup(null);
    setFormError(undefined);
    setBulkScriptId("");
    setBulkPolicyId("");
    setDeleteReassignGroupId("");
  };

  const getGroupDeviceIds = (group: DeviceGroup): string[] => {
    if (group.type === "dynamic") {
      if (group.deviceIds && group.deviceIds.length > 0) {
        return group.deviceIds;
      }
      // A filter-authored group is the server's to evaluate — the legacy
      // matcher only understands four of the forty filter fields, so guessing
      // here would report a membership the server disagrees with.
      if (group.filterConditions) return [];
      return matchDeviceIds(devices, group.rules);
    }
    return group.deviceIds ?? group.devices?.map((device) => device.id) ?? [];
  };

  const getGroupDeviceCount = (group: DeviceGroup): number => {
    if (typeof group.deviceCount === "number") {
      return group.deviceCount;
    }
    return getGroupDeviceIds(group).length;
  };

  /**
   * Apply a membership change through the membership endpoints.
   *
   * Membership is NOT part of the group's definition: `PATCH /device-groups/:id`
   * has no `deviceIds` field, so folding membership into it is a write that
   * silently does nothing (#3554). Its one caller moves a single device
   * between two groups: the add is one `POST /:id/devices` and the removal one
   * `DELETE /:id/devices/:deviceId`. A caller with more than
   * `BULK_GROUP_MEMBERSHIP_CAP` devices sends them in batches
   * (`membershipBatches`).
   */
  const applyMembershipChanges = async (
    groupId: string,
    change: { add: string[]; remove: string[] },
  ) => {
    const failed = async (response: Response) => {
      const body = (await response.json().catch(() => null)) as {
        error?: string;
      } | null;
      throw new Error(
        body?.error ?? t("deviceGroupsPage.failedToUpdateGroupMembership"),
      );
    };

    if (change.add.length > 0) {
      const response = await fetchWithAuth(`/device-groups/${groupId}/devices`, {
        method: "POST",
        body: JSON.stringify({ deviceIds: change.add }),
      });
      if (!response.ok) await failed(response);
    }

    for (const deviceId of change.remove) {
      const response = await fetchWithAuth(
        `/device-groups/${groupId}/devices/${deviceId}`,
        { method: "DELETE" },
      );
      if (!response.ok) await failed(response);
    }
  };

  const handleConfirmDelete = async () => {
    if (!selectedGroup) return;
    setSubmitting(true);
    setFormError(undefined);
    try {
      await runAction({
        request: () => fetchWithAuth(`/device-groups/${selectedGroup.id}`, {
          method: "DELETE",
          body: JSON.stringify({
            reassignGroupId: selectedGroup.ownerScope === "partner" ? null : deleteReassignGroupId || null,
          }),
        }),
        errorFallback: t("deviceGroupsPage.failedToDeleteGroup"),
        successMessage: t("deviceGroupsPage.groupDeleted", { name: selectedGroup.name }),
        // A 409 names the contracts and quotes that block the delete.
        friendly: (_code, _message, body) => {
          const blocked = body as
            {
              contractCount?: number;
              contracts?: Array<{ name: string }>;
              quoteCount?: number;
              quotes?: Array<{ quoteNumber: string | null }>;
            } | null | undefined;
          const parts: string[] = [];
          if (blocked?.contractCount) {
            const names = blocked.contracts?.map((contract) => contract.name).join(", ");
            parts.push(names
              ? t("deviceGroupsPage.billedByContracts", { count: blocked.contractCount, names })
              : t("deviceGroupsPage.billedByContractsCount", { count: blocked.contractCount }));
          }
          if (blocked?.quoteCount) {
            const numbers = blocked.quotes?.map((quote) => quote.quoteNumber).filter(Boolean).join(", ");
            parts.push(numbers
              ? t("deviceGroupsPage.quotedByQuotes", { count: blocked.quoteCount, names: numbers })
              : t("deviceGroupsPage.quotedByQuotesCount", { count: blocked.quoteCount }));
          }
          return parts.length > 0 ? parts.join(" ") : undefined;
        },
      });

      await fetchGroups();
      handleCloseModal();
    } catch (err) {
      // A 401 is the auth redirect's; runAction already toasted other
      // ActionErrors, and the dialog keeps the reason beside the confirm.
      if (err instanceof ActionError && err.status === 401) return;
      setFormError(
        err instanceof Error
          ? err.message
          : t("deviceGroupsPage.failedToDeleteGroup"),
      );
    } finally {
      setSubmitting(false);
    }
  };

  /**
   * Run one script across every device in the selected groups (#3429).
   *
   * There is deliberately no `/device-groups/bulk` endpoint: this composes the
   * two canonical, access-checked routes instead of adding a second script
   * execution entrypoint to keep in sync.
   *
   *  1. `GET /device-groups/:id/devices` per group — authorizes each group
   *     against the caller's org access and site restrictions, and returns only
   *     members the caller may see.
   *  2. ONE `POST /scripts/:id/execute` with the de-duplicated device set — the
   *     server re-authorizes every device (org, site, script-org match, OS) and
   *     batches per device org, so a selection spanning orgs fans out under
   *     each device's own org and a device in two groups runs once.
   *
   * If any group's membership cannot be read, nothing runs: executing on the
   * readable subset would silently skip a group the user explicitly chose.
   */
  const handleBulkScript = async () => {
    if (!bulkScriptId || selectedGroupIds.size === 0) return;
    setSubmitting(true);
    setFormError(undefined);
    const script = scripts.find((candidate) => candidate.id === bulkScriptId);
    try {
      const memberLists = await Promise.all(
        Array.from(selectedGroupIds).map(async (groupId) => {
          const res = await fetchWithAuth(`/device-groups/${groupId}/devices`);
          const body = await res.json().catch(() => ({}));
          // A 200 whose body is not the `{ data: [...] }` envelope is a
          // failure, not an empty group: `asList` would fail closed to `[]`
          // and the user would be told their groups have no devices.
          if (!res.ok || !Array.isArray(body?.data)) {
            const groupName = groups.find((group) => group.id === groupId)?.name ?? groupId;
            const detail = typeof body?.error === "string" ? `: ${body.error}` : "";
            throw new Error(
              `${t("deviceGroupsPage.bulkScriptMembershipFailed", { group: groupName })}${detail}`,
            );
          }
          return (body.data as Array<{ deviceId?: unknown }>)
            .map((member) => member?.deviceId)
            .filter((id): id is string => typeof id === "string");
        }),
      );

      const deviceIds = Array.from(new Set(memberLists.flat()));
      if (deviceIds.length === 0) {
        setFormError(t("deviceGroupsPage.bulkScriptNoDevices"));
        return;
      }
      if (deviceIds.length > MAX_SCRIPT_TARGETS) {
        setFormError(
          t("deviceGroupsPage.bulkScriptTooManyDevices", {
            count: deviceIds.length,
            max: MAX_SCRIPT_TARGETS,
          }),
        );
        return;
      }

      const result = await runAction<ScriptAdmissionResult>({
        request: () =>
          fetchWithAuth(`/scripts/${bulkScriptId}/execute`, {
            method: "POST",
            body: JSON.stringify({ deviceIds }),
          }),
        errorFallback: t("deviceGroupsPage.failedToRunScriptOnGroups"),
        friendly: (code) =>
          code === "MFA_REQUIRED" ? t("devicesPage.toasts.mfaRequired") : undefined,
      });

      const targets = Array.isArray(result?.targets) ? result.targets : [];
      const admitted = targets.filter((target) => target.admission === "admitted");
      const refused = targets.filter((target) => target.admission !== "admitted");
      const reasons = admissionReasonsSummary(t, refused);

      if (admitted.length === 0) {
        setFormError(
          refused.length > 0
            ? t("deviceGroupsPage.bulkScriptNoneQueued", { reasons })
            : t("deviceGroupsPage.failedToRunScriptOnGroups"),
        );
        return;
      }
      if (refused.length > 0) {
        showToast({
          type: "warning",
          message: t("deviceGroupsPage.bulkScriptPartiallyQueued", {
            admitted: admitted.length,
            total: targets.length,
            refused: refused.length,
            reasons,
          }),
        });
      } else {
        showToast({
          type: "success",
          message: t("deviceGroupsPage.bulkScriptQueued", {
            script: script?.name ?? "",
            count: admitted.length,
          }),
        });
      }

      setSelectedGroupIds(new Set());
      handleCloseModal();
    } catch (err) {
      // runAction already toasted any HTTP failure (and a 401 goes to the
      // auth redirect); only membership/network errors still need showing.
      if (err instanceof ActionError) return;
      setFormError(
        err instanceof Error
          ? err.message
          : t("deviceGroupsPage.failedToRunScriptOnGroups"),
      );
    } finally {
      setSubmitting(false);
    }
  };

  // One staged Apply with one add per group (#12467): all of them land or none
  // does, and a collision names its group instead of a partial "N failed".
  const handleBulkPolicy = async () => {
    if (!bulkPolicyId || selectedGroupIds.size === 0) return;
    const groupIds = Array.from(selectedGroupIds);
    const fallback = t("deviceGroupsPage.failedToApplyPolicyToGroups");
    setSubmitting(true);
    setError(undefined);
    try {
      await applyAssignments(
        bulkPolicyId,
        {
          add: groupIds.map((groupId) => ({ level: "device_group" as const, targetId: groupId, priority: 0 })),
          update: [],
          remove: [],
        },
        {
          toastConflict: true,
          friendly: (_code, message, body) => {
            const failure = parseApplyFailure(body);
            const entry = failure.entry;
            if (entry?.op !== "add") return undefined;
            const groupId = groupIds[entry.index];
            const group = groups.find((g) => g.id === groupId)?.name ?? groupId;
            return group
              ? t("deviceGroupsPage.policyRefusedForGroup", { group, reason: failure.message ?? message })
              : undefined;
          },
        },
      );
      await fetchGroups();
      setSelectedGroupIds(new Set());
      handleCloseModal();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: "error", message: fallback });
      setError(err instanceof Error ? err.message : fallback);
    } finally {
      setSubmitting(false);
    }
  };

  const handleDropDevice = async (
    targetGroupId: string,
    payload: DragPayload | null,
  ) => {
    const dragPayload = payload ?? draggingDevice;
    if (!dragPayload) return;
    if (dragPayload.fromGroupId === targetGroupId) return;

    const sourceGroup = groups.find(
      (group) => group.id === dragPayload.fromGroupId,
    );
    const targetGroup = groups.find((group) => group.id === targetGroupId);
    if (!sourceGroup || !targetGroup) return;
    if (sourceGroup.type !== "static" || targetGroup.type !== "static") return;

    const sourceIds = sourceGroup.deviceIds ?? [];
    const targetIds = targetGroup.deviceIds ?? [];
    if (!sourceIds.includes(dragPayload.deviceId)) return;

    const nextSourceIds = sourceIds.filter((id) => id !== dragPayload.deviceId);
    const nextTargetIds = Array.from(
      new Set([...targetIds, dragPayload.deviceId]),
    );

    setGroups((prev) =>
      prev.map((group) => {
        if (group.id === sourceGroup.id) {
          return { ...group, deviceIds: nextSourceIds };
        }
        if (group.id === targetGroup.id) {
          return { ...group, deviceIds: nextTargetIds };
        }
        return group;
      }),
    );

    setDraggingDevice(null);
    setDragOverGroupId(null);

    try {
      // One device moves between two static groups: remove it there, add it
      // here. This used to go through a `PUT /device-groups/:id` that has no
      // handler at all (#3554) and carried a `deviceIds` the update route
      // ignores regardless — the optimistic state above was the only thing that
      // ever changed.
      await applyMembershipChanges(sourceGroup.id, {
        add: [],
        remove: [dragPayload.deviceId],
      });
      await applyMembershipChanges(targetGroup.id, {
        add: [dragPayload.deviceId],
        remove: [],
      });
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t("deviceGroupsPage.failedToMoveDevice"),
      );
      await fetchGroups();
    }
  };

  const toggleGroupSelection = (groupId: string, checked: boolean) => {
    setSelectedGroupIds((prev) => {
      const next = new Set(prev);
      if (checked) {
        next.add(groupId);
      } else {
        next.delete(groupId);
      }
      return next;
    });
  };

  const handleSelectAll = (checked: boolean) => {
    if (!checked) {
      setSelectedGroupIds(new Set());
      return;
    }
    setSelectedGroupIds(new Set(visibleGroups.map((group) => group.id)));
  };

  const allSelected =
    visibleGroups.length > 0 &&
    visibleGroups.every((group) => selectedGroupIds.has(group.id));

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="text-center">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent mx-auto" />
          <p className="mt-4 text-sm text-muted-foreground">
            {t("deviceGroupsPage.loadingDeviceGroups")}
          </p>
        </div>
      </div>
    );
  }

  if (error && groups.length === 0) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={fetchGroups}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t("deviceGroupsPage.tryAgain")}{" "}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">
            {t("deviceGroupsPage.deviceGroups2")}
          </h1>
          <p className="text-muted-foreground">
            {t("deviceGroupsPage.organizeDevicesIntoStaticAndDynamic")}{" "}
          </p>
        </div>
        <button
          type="button"
          onClick={handleOpenCreate}
          className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
        >
          <Plus className="h-4 w-4" />
          {t("deviceGroupsPage.createGroup")}{" "}
        </button>
      </div>

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      {(canCreatePartnerGroup || ownerFilter !== "all" || groups.some((group) => group.ownerScope === "partner")) && (
        <div data-testid="group-owner-filter" className="flex flex-wrap gap-1" role="group" aria-label={t("partnerGroups.ownerScope")}>
          {(["all", "organization", "partner"] as const).map((owner) => (
            <button key={owner} type="button" data-testid={`group-owner-filter-${owner}`} aria-pressed={ownerFilter === owner}
              onClick={() => changeOwnerFilter(owner)}
              className={`rounded-md border px-3 py-2 text-sm ${ownerFilter === owner ? "bg-primary/10 text-primary border-primary" : "hover:bg-muted"}`}>
              {owner === "all" ? t("deviceGroupsPage.ownerFilterAll") : owner === "organization" ? t("deviceGroupsPage.ownerFilterOrganization") : t("deviceGroupsPage.ownerFilterPartner")}
            </button>
          ))}
        </div>
      )}

      {(needsReview || groups.some((group) => readReviewSummary(group.execution))) && (
        <div className="flex flex-wrap gap-1">
          <button type="button" data-testid="group-review-filter" aria-pressed={needsReview}
            onClick={toggleNeedsReview}
            className={`rounded-md border px-3 py-2 text-sm ${needsReview ? "bg-primary/10 text-primary border-primary" : "hover:bg-muted"}`}>
            {t("deviceGroupsPage.review.filter")}
          </button>
        </div>
      )}

      {selectedGroupIds.size > 0 && (
        <div className="flex flex-col gap-3 rounded-md border bg-muted/40 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="text-sm font-medium">
            {t("deviceGroupsPage.groupsSelected", { count: selectedGroupIds.size })}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setModalMode("bulk-script")}
              className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium transition hover:bg-muted"
            >
              <Play className="h-4 w-4" />
              {t("deviceGroupsPage.runScript")}{" "}
            </button>
            <button
              type="button"
              onClick={() => setModalMode("bulk-policy")}
              className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium transition hover:bg-muted"
            >
              <Shield className="h-4 w-4" />
              {t("deviceGroupsPage.applyPolicy")}{" "}
            </button>
            <button
              type="button"
              onClick={() => setSelectedGroupIds(new Set())}
              className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium text-muted-foreground transition hover:bg-muted"
            >
              {t("deviceGroupsPage.clearSelection")}{" "}
            </button>
          </div>
        </div>
      )}

      {groups.length > 0 && visibleGroups.length === 0 ? (
        <p className="rounded-lg border p-6 text-center text-sm text-muted-foreground">{t("deviceGroupsPage.noGroupsMatchFilter")}</p>
      ) : groups.length === 0 ? (
        <div className="rounded-lg border bg-card p-6 text-center">
          <p className="text-sm text-muted-foreground">
            {t("deviceGroupsPage.noDeviceGroupsYetCreateOne")}{" "}
          </p>
          <button
            type="button"
            onClick={handleOpenCreate}
            className="mt-4 inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
          >
            {t("deviceGroupsPage.createYourFirstGroup")}{" "}
          </button>
        </div>
      ) : (
        <div className="rounded-lg border bg-card p-6 shadow-xs space-y-4">
          <label className="flex items-center gap-3 text-sm font-medium text-muted-foreground">
            <input
              type="checkbox"
              checked={allSelected}
              onChange={(event) => handleSelectAll(event.target.checked)}
              className="h-4 w-4 rounded border-muted text-primary focus:ring-primary"
            />
            {t("deviceGroupsPage.selectAllGroups")}{" "}
          </label>
          <div className="space-y-4">
            {visibleGroups.map((group) => {
              const isPartner = group.ownerScope === "partner";
              const isRedacted = isPartner && group.filterConditions == null && group.evaluation == null;
              const deviceIds = getGroupDeviceIds(group);
              const groupDevices = deviceIds
                .map((id) => deviceById.get(id))
                .filter((device): device is Device => Boolean(device));
              const deviceCount = getGroupDeviceCount(group);
              const reviewSummary = readReviewSummary(group.execution);
              // Describe what the server actually evaluates. Legacy `rules`
              // are only shown for rows that have no filter — otherwise a
              // stale stub would misreport the group's membership.
              const membershipChips = group.filterConditions
                ? describeFilterConditions(group.filterConditions, filterFields, {
                    orgs: fleet.organizations,
                    sites: siteOptions,
                    groups,
                  })
                : (group.rules ?? []).map((rule) =>
                    buildRuleLabel(rule, siteNameById),
                  );
              // Refresh needs a rule to evaluate (the API answers 400 without
              // one) and, for a partner group, partner-wide write.
              const canRefresh = group.type === "dynamic" && Boolean(group.filterConditions) &&
                (!isPartner || canWritePartnerGroups);
              const isSelected = selectedGroupIds.has(group.id);
              const isDragOver = dragOverGroupId === group.id;

              return (
                <div
                  key={group.id}
                  data-testid={`device-group-${group.id}`}
                  className="rounded-lg border bg-background p-4"
                >
                  <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
                    <div className="flex gap-3">
                      <input
                        type="checkbox"
                        aria-label={t("deviceGroupsPage.selectGroup", {
                          name: group.name,
                        })}
                        checked={isSelected}
                        onChange={(event) =>
                          toggleGroupSelection(group.id, event.target.checked)
                        }
                        className="mt-1 h-4 w-4 rounded border-muted text-primary focus:ring-primary"
                      />
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="text-lg font-semibold">
                            {group.name}
                          </h2>
                          <span className="rounded-full border bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                            {group.type === "dynamic"
                              ? t("deviceGroupsPage.dynamic")
                              : t("deviceGroupsPage.static")}
                          </span>
                          {isPartner && <AllOrgsBadge groupId={group.id} />}
                        </div>
                        <div className="mt-3 flex flex-wrap gap-2 text-xs text-muted-foreground">
                          {reviewSummary ? (
                            <GroupReviewCounts groupId={group.id} execution={group.execution} />
                          ) : (
                            <span className="rounded-full border bg-muted px-2 py-0.5">
                              {t("deviceGroupsPage.deviceCount", { count: deviceCount })}
                            </span>
                          )}
                          {!isRedacted && <span className="rounded-full border bg-muted px-2 py-0.5">
                            Group assignment: {group.policy?.name || "None"}
                          </span>}
                        </div>
                        {group.evaluation && (
                          <GroupEvaluationStatus
                            groupId={group.id}
                            evaluation={group.evaluation}
                            ownerScope={isPartner ? "partner" : "organization"}
                            onRefresh={canRefresh ? () => void refreshGroup(group) : undefined}
                            refreshing={refreshingIds.has(group.id)}
                            retryAfterSeconds={retryAfterSeconds[group.id]}
                            refreshOutcome={refreshOutcomes[group.id]}
                          />
                        )}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {/* One-click jump into the device list with this group
                          applied as a chip (the list resolves the id server-side). */}
                      <a
                        href={deviceGroupDevicesHref(group.id)}
                        data-testid={`group-view-devices-${group.id}`}
                        className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium transition hover:bg-muted"
                      >
                        <ListFilter className="h-4 w-4" />
                        {t("deviceGroupsPage.viewDevices")}
                      </a>
                      <GroupDashboardToggle dashboard={dashboard} groupId={group.id} />
                      {(!isPartner || canWritePartnerGroups) && <>
                      <button
                        type="button"
                        onClick={() => handleOpenEdit(group)}
                        className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium transition hover:bg-muted"
                      >
                        <Pencil className="h-4 w-4" />
                        {t("deviceGroupsPage.edit")}{" "}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleOpenDelete(group)}
                        className="inline-flex h-9 items-center gap-2 rounded-md border border-destructive/40 px-3 text-sm font-medium text-destructive transition hover:bg-destructive/10"
                      >
                        <Trash2 className="h-4 w-4" />
                        {t("deviceGroupsPage.delete")}{" "}
                      </button>
                      </>}
                      {/* Deploying a monitor to a partner-wide group creates a
                          partner-wide policy, which takes partner-wide write. */}
                      {!isRedacted && (!isPartner || canWritePartnerGroups) && (
                        <ActionMenu
                          label={t("deviceGroupsPage.moreActionsFor", { name: group.name })}
                          testId={`group-actions-${group.id}`}
                          items={[{
                            id: "monitor",
                            label: t("deviceGroupsPage.monitorThisGroup"),
                            testId: `group-monitor-${group.id}`,
                            onSelect: () => {
                              setSelectedGroup(group);
                              setModalMode("monitor");
                            },
                          }]}
                        />
                      )}
                    </div>
                  </div>

                  {isRedacted ? (
                    <p data-testid={`group-managed-by-partner-${group.id}`} className="mt-4 text-sm text-muted-foreground">{t("deviceGroupsPage.managedByPartner")}</p>
                  ) : group.type === "dynamic" ? (
                    <div className="mt-4 rounded-md border bg-muted/20 p-4">
                      <div className="flex items-center justify-between">
                        <p className="text-sm font-medium">
                          {t("deviceGroupsPage.autoMembershipRules")}
                        </p>
                        <span className="text-xs text-muted-foreground">
                          {t("deviceGroupsPage.matchesDevices", { count: deviceCount })}
                        </span>
                      </div>
                      {membershipChips.length > 0 ? (
                        <div className="mt-3 flex flex-wrap gap-2">
                          {membershipChips.map((chip, index) => (
                            <span
                              key={`${group.id}-chip-${index}`}
                              className="rounded-full border bg-background px-3 py-1 text-xs text-muted-foreground"
                            >
                              {chip}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <p className="mt-2 text-xs text-muted-foreground">
                          {t("deviceGroupsPage.noRulesDefined")}
                        </p>
                      )}
                    </div>
                  ) : (
                    <div
                      className={`mt-4 rounded-md border border-dashed p-4 transition ${
                        isDragOver
                          ? "border-primary/60 bg-primary/5"
                          : "border-muted-foreground/30 bg-muted/20"
                      }`}
                      onDragOver={(event) => {
                        if (draggingDevice?.fromGroupId === group.id) return;
                        event.preventDefault();
                        setDragOverGroupId(group.id);
                      }}
                      onDragLeave={() => setDragOverGroupId(null)}
                      onDrop={(event) => {
                        event.preventDefault();
                        const payload =
                          draggingDevice ?? parseDragPayload(event);
                        handleDropDevice(group.id, payload);
                      }}
                    >
                      <div className="flex items-center justify-between text-xs text-muted-foreground">
                        <span>{t("deviceGroupsPage.devices")}</span>
                        <span>
                          {t("deviceGroupsPage.dragDevicesBetweenGroups")}
                        </span>
                      </div>
                      <div className="mt-3 flex flex-wrap gap-2">
                        {groupDevices.length === 0 ? (
                          <span className="text-xs text-muted-foreground">
                            {t(
                              "deviceGroupsPage.dropDevicesHereOrAssignThem",
                            )}{" "}
                          </span>
                        ) : (
                          groupDevices.map((device) => (
                            <div
                              key={device.id}
                              draggable
                              onDragStart={(event) => {
                                const payload = {
                                  deviceId: device.id,
                                  fromGroupId: group.id,
                                };
                                setDraggingDevice(payload);
                                event.dataTransfer.setData(
                                  "text/plain",
                                  JSON.stringify(payload),
                                );
                              }}
                              onDragEnd={() => setDraggingDevice(null)}
                              className="flex items-center gap-2 rounded-full border bg-background px-3 py-1 text-xs text-muted-foreground transition hover:border-primary/40 cursor-grab"
                            >
                              <span className="font-medium text-foreground">
                                {device.hostname}
                              </span>
                              <span>{osLabel(device)}</span>
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  )}
                  {isPartner && <PartnerGroupMembers groupId={group.id} />}
                </div>
              );
            })}
          </div>
        </div>
      )}

      <UnconvertedSavedFilters />

      {modalMode === "monitor" && selectedGroup && (
        <DeployMonitorDialog
          preselectedGroupId={selectedGroup.id}
          preselectedGroupOwner={{
            ownerScope: selectedGroup.ownerScope === "partner" ? "partner" : "organization",
            orgId: selectedGroup.orgId ?? null,
          }}
          open
          onClose={handleCloseModal}
          onDeployed={() => {
            handleCloseModal();
            // The new policy's assignment shows on the row.
            void reloadGroupsQuietly();
          }}
        />
      )}

      <DeviceGroupFormDialog
        open={modalMode === "create" || modalMode === "edit"}
        mode={modalMode === "edit" ? "edit" : "create"}
        group={modalMode === "edit" ? selectedGroup ?? undefined : undefined}
        devices={devices}
        sites={siteOptions}
        onClose={handleCloseModal}
        onSaved={async (saved) => {
          const saveRow = (await fetchGroups())?.find((g) => g.id === saved.id);
          handleCloseModal();
          // A partner group is evaluated in the background (#13569).
          if (saveRow?.evaluation?.state === "pending") watchGroup(saveRow);
        }}
        onChanged={() => void reloadGroupsQuietly()}
      />

      {modalMode === "delete" && selectedGroup && (
        <ConfirmDialog
          open
          onClose={() => {
            if (!submitting) handleCloseModal();
          }}
          onConfirm={() => void handleConfirmDelete()}
          title={t("deviceGroupsPage.deleteGroup")}
          message={t("deviceGroupsPage.deleteConfirm", { name: selectedGroup.name, count: getGroupDeviceCount(selectedGroup) })}
          confirmLabel={t("deviceGroupsPage.deleteGroup2")}
          variant="destructive"
          isLoading={submitting}
          dialogTestId="delete-group-dialog"
          confirmTestId="delete-group-confirm"
        >
          {selectedGroup.ownerScope === "partner" ? (
            <p className="text-sm text-muted-foreground">{t("deviceGroupsPage.partnerDeleteWarning")}</p>
          ) : <div>
            <label htmlFor="delete-group-reassign" className="text-sm font-medium">
              {t("deviceGroupsPage.reassignDevicesOptional")}
            </label>
            <select
              id="delete-group-reassign"
              value={deleteReassignGroupId}
              onChange={(event) =>
                setDeleteReassignGroupId(event.target.value)
              }
              className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="">
                {t("deviceGroupsPage.leaveUnassigned")}
              </option>
              {groups
                .filter(
                  (group) =>
                    group.id !== selectedGroup.id && group.type === "static",
                )
                .map((group) => (
                  <option key={group.id} value={group.id}>
                    {group.name}
                  </option>
                ))}
            </select>
          </div>}
          <DeviceGroupReportUsage groupId={selectedGroup.id} />
          {formError && (
            <div role="alert" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {formError}
            </div>
          )}
        </ConfirmDialog>
      )}

      <Dialog
        open={modalMode === "bulk-script"}
        onClose={() => {
          if (!submitting) handleCloseModal();
        }}
        title={t("deviceGroupsPage.runScriptOnGroups")}
        labelledBy="bulk-script-title"
        maxWidth="md"
        className="p-6"
      >
        <div data-testid="bulk-script-dialog">
          <h2 id="bulk-script-title" className="text-lg font-semibold">
            {t("deviceGroupsPage.runScriptOnGroups")}
          </h2>
          <p className="mt-2 text-sm text-muted-foreground">
            {t("deviceGroupsPage.scriptOnGroupsPrompt", { count: selectedGroupIds.size })}
          </p>
          <div className="mt-4">
            <label htmlFor="bulk-script-select" className="text-sm font-medium">
              {t("deviceGroupsPage.script")}
            </label>
            <select
              id="bulk-script-select"
              value={bulkScriptId}
              onChange={(event) => setBulkScriptId(event.target.value)}
              className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="">{t("deviceGroupsPage.selectAScript")}</option>
              {scripts.map((script) => (
                <option key={script.id} value={script.id}>
                  {script.name}
                </option>
              ))}
            </select>
          </div>
          {formError && (
            <div role="alert" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {formError}
            </div>
          )}
          <div className="mt-6 flex justify-end gap-3">
            <button
              type="button"
              onClick={handleCloseModal}
              className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
            >
              {t("deviceGroupsPage.cancel")}{" "}
            </button>
            <button
              type="button"
              onClick={handleBulkScript}
              disabled={submitting || !bulkScriptId}
              className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {submitting
                ? t("deviceGroupsPage.running")
                : t("deviceGroupsPage.runScript")}
            </button>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={modalMode === "bulk-policy"}
        onClose={() => {
          if (!submitting) handleCloseModal();
        }}
        title={t("deviceGroupsPage.applyPolicyToGroups")}
        labelledBy="bulk-policy-title"
        maxWidth="md"
        className="p-6"
      >
        <div data-testid="bulk-policy-dialog">
          <h2 id="bulk-policy-title" className="text-lg font-semibold">
            {t("deviceGroupsPage.applyPolicyToGroups")}
          </h2>
          <p className="mt-2 text-sm text-muted-foreground">
            {t("deviceGroupsPage.policyOnGroupsPrompt", { count: selectedGroupIds.size })}
          </p>
          <div className="mt-4">
            <label htmlFor="bulk-policy-select" className="text-sm font-medium">
              {t("deviceGroupsPage.policy2")}
            </label>
            <select
              id="bulk-policy-select"
              value={bulkPolicyId}
              onChange={(event) => setBulkPolicyId(event.target.value)}
              className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="">{t("deviceGroupsPage.selectAPolicy")}</option>
              {policies.map((policy) => (
                <option key={policy.id} value={policy.id}>
                  {policy.name}
                </option>
              ))}
            </select>
          </div>
          <div className="mt-6 flex justify-end gap-3">
            <button
              type="button"
              onClick={handleCloseModal}
              className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
            >
              {t("deviceGroupsPage.cancel")}{" "}
            </button>
            <button
              type="button"
              onClick={handleBulkPolicy}
              disabled={submitting || !bulkPolicyId}
              className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {submitting
                ? t("deviceGroupsPage.applying")
                : t("deviceGroupsPage.applyPolicy")}
            </button>
          </div>
        </div>
      </Dialog>

      {tagOptions.length > 0 && (
        <datalist id="tag-options">
          {tagOptions.map((tag) => (
            <option key={tag} value={tag} />
          ))}
        </datalist>
      )}
    </div>
  );
}
