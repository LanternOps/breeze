import {
  useState,
  useEffect,
  useMemo,
  useCallback,
  useRef,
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
import { DeviceGroupUsage } from "./DeviceGroupUsage";
import { UnconvertedSavedFilters } from "./UnconvertedSavedFilters";
import { ActionMenu } from "../shared/ActionMenu";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { Dialog } from "../shared/Dialog";
import DeployMonitorDialog from "../monitoring/DeployMonitorDialog";
import { useFleetOrgOwner } from "@/hooks/useFleetOrgOwner";
import { asList } from "@/lib/asList";
import { runAction, ActionError } from "@/lib/runAction";
import { isUnknownOutcome } from "@/lib/unknownOutcome";
import { applyAssignments, parseApplyFailure } from "../configurationPolicies/appliesTo/appliesToApi";
import { showToast } from "../shared/Toast";
import type { FilterConditionGroup } from "@breeze/shared";
import { deviceGroupDevicesHref } from "./list/devicesHref";
import { useDeviceFilterFields } from "../filters/useDeviceFilterFields";
import { describeFilterConditions } from "./filterMigration";
import {
  matchDeviceIds,
  type DeviceGroupRule,
} from "./deviceGroupMatching";
import { useTranslation } from "react-i18next";
import { isPolicyHandoverRefusal, MAX_DASHBOARD_GROUPS } from "@breeze/shared";
import { useDashboardGroups, type DashboardGroupsState } from "../../lib/dashboardGroups";
import "../../lib/i18n";
import { useHashState } from "../../lib/useHashState";
import { replaceUrl } from "../../lib/replaceUrl";
import type { GroupExecutionSummary } from "@breeze/shared";
import { GroupReviewCounts, readReviewSummary } from "./admissions/GroupReviewCounts";
import { useGroupScriptRun } from "./GroupScriptRun";
import { StaticGroupMembers, type GroupMember } from "./StaticGroupMembers";
import { moveGroupDevice } from "./moveGroupDevice";
import { addDevicesToGroup, withoutFullStop } from "./reassignGroupDevices";
import { deviceDisplayLabel } from "@/lib/deviceDisplayLabel";
import { ENTITY_LINK_CLASS, EntityLink } from "../shared/EntityLink";
import { PageHeader } from "../shared/PageHeader";
import { GroupExecutionNotice } from "../filters/GroupExecutionNotice";
import { useGroupExecutionVerdicts } from "@/lib/groupExecutionVerdicts";
import { usePermissions } from "@/lib/permissions";
import { useOrgStore } from "@/stores/orgStore";
import { useDialogReturnFocus } from "@/hooks/useDialogReturnFocus";
import { useScopeChange } from "@/hooks/useScopeChange";

type OSType = "windows" | "macos" | "linux";

/**
 * Whatever `/devices` returned. The list endpoint reports `osType` (never
 * `os`) and omits `siteName` entirely, so every field beyond `id` is optional
 * and read through a helper rather than dereferenced.
 */
type Device = {
  id: string;
  hostname?: string;
  displayName?: string | null;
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

type ModalMode =
  | "closed"
  | "create"
  | "edit"
  | "delete"
  | "bulk-policy"
  | "monitor";

// `/devices/groups#create` opens the create dialog on load. Linked from the
// Devices page Add-filter picker (DevicesPage `createGroupHref`, #9865).
const CREATE_HASH = "create";

// `#edit=<group id>` opens the edit dialog of that group.
const EDIT_HASH_KEY = "edit";

/** Writes the open dialog to the address, in place, and leaves the filters there alone. */
function setDialogHash(dialog: typeof CREATE_HASH | { edit: string } | null): void {
  const kept = window.location.hash.slice(1).split("&")
    .filter((part) => part && part !== CREATE_HASH && part !== `${CREATE_HASH}=` && !part.startsWith(`${EDIT_HASH_KEY}=`));
  const parts = dialog === CREATE_HASH ? [CREATE_HASH, ...kept]
    : dialog ? [...kept, `${EDIT_HASH_KEY}=${encodeURIComponent(dialog.edit)}`] : kept;
  const hash = parts.length > 0 ? `#${parts.join("&")}` : "";
  if (hash !== window.location.hash) replaceUrl(`${window.location.pathname}${window.location.search}${hash}`);
}

type DragPayload = {
  deviceId: string;
  fromGroupId: string;
  /** The name on screen, for the message after the move. */
  deviceName?: string;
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

/** The static groups that can take the devices of this one: those of its own organization. */
const otherStaticGroups = (from: DeviceGroup, groups: readonly DeviceGroup[]): DeviceGroup[] =>
  from.type === "static" && from.ownerScope !== "partner"
    ? groups.filter((group) =>
        group.id !== from.id && group.type === "static" &&
        group.ownerScope !== "partner" && group.orgId === from.orgId)
    : [];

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
  // Static catalog + org/partner custom fields (#8843), and the names of the device
  // facts the cards' rules hold (#15690): the condition chips draw from it.
  const cardRules = useMemo<FilterConditionGroup>(
    () => ({ operator: "AND", conditions: groups.flatMap((group) => group.filterConditions ?? []) }),
    [groups],
  );
  const filterFields = useDeviceFilterFields(null, { alsoName: cardRules });
  const visibleGroups = useMemo(
    () => groups.filter((group) =>
      (ownerFilter === "all" || (group.ownerScope ?? "organization") === ownerFilter) &&
      (!needsReview || (readReviewSummary(group.execution)?.toReview ?? 0) > 0)),
    [groups, ownerFilter, needsReview],
  );
  const [devices, setDevices] = useState<Device[]>([]);
  const [devicesSettled, setDevicesSettled] = useState(false);
  const [sites, setSites] = useState<Site[]>([]);
  const [policies, setPolicies] = useState<Policy[]>([]);
  const [loading, setLoading] = useState(true);
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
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
  const [bulkPolicyId, setBulkPolicyId] = useState("");
  const policyVerdicts = useGroupExecutionVerdicts([...selectedGroupIds], {
    enabled: modalMode === "bulk-policy" && bulkPolicyId !== "",
    policyId: bulkPolicyId,
  });
  const [deleteReassignGroupId, setDeleteReassignGroupId] = useState("");
  const [draggingDevice, setDraggingDevice] = useState<DragPayload | null>(
    null,
  );
  const [dragOverGroupId, setDragOverGroupId] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  const movingRef = useRef(false);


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


  // An older answer never replaces a newer one.
  const groupsRead = useRef(0);
  const fetchGroups = useCallback(async () => {
    const read = ++groupsRead.current;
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
        throw new Error(t("deviceGroupsPage.failedToFetchDeviceGroups"));
      }
      const data = await response.json();
      const nextGroups = asList<DeviceGroup>(data, "groups").map(normalizeGroup);
      if (read === groupsRead.current) setGroups(nextGroups);
      return nextGroups;
    } catch (err) {
      if (read === groupsRead.current) setError(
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
    const read = ++groupsRead.current;
    try {
      const response = await fetchWithAuth("/device-groups?includeMemberships=true&ownerScope=all");
      if (!response.ok) return read !== groupsRead.current;
      const nextGroups = asList<DeviceGroup>(await response.json(), "groups").map(normalizeGroup);
      if (read === groupsRead.current) setGroups(nextGroups);
      return true;
    } catch {
      // The list on screen stays; the next full load shows any error.
      return read !== groupsRead.current;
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
      // A group whose members are not among these reads them itself.
    } finally {
      setDevicesSettled(true);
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

  useEffect(() => {
    fetchGroups();
    fetchDevices();
    fetchSites();
    fetchPolicies();
  }, [fetchGroups, fetchDevices, fetchPolicies, fetchSites]);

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
    setDialogHash(CREATE_HASH);
    setSelectedGroup(null);
    setModalMode("create");
  };

  const handleOpenEdit = (group: DeviceGroup) => {
    setDialogHash({ edit: group.id });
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
    if (window.location.hash.slice(1).split("&")[0] === CREATE_HASH) handleOpenCreate();
    // Mount-only: the hash is an entry point, not live state.
  }, []);

  // `#edit=<group id>`: once, when the groups are first here. A group that is
  // not among them, or that this person may not edit, opens nothing.
  const editFromHash = useRef(true);
  useEffect(() => {
    // After a failed read the groups are not known yet: the link waits for the next one.
    if (loading || error || !editFromHash.current) return;
    editFromHash.current = false;
    const id = new URLSearchParams(window.location.hash.slice(1)).get(EDIT_HASH_KEY);
    if (!id) return;
    const group = groups.find((g) => g.id === id);
    if (group && (group.ownerScope !== "partner" || canWritePartnerGroups)) handleOpenEdit(group);
    else setDialogHash(null);
  }, [loading, error, groups]);

  const handleCloseModal = () => {
    // Drop the dialog from the address so a reload doesn't reopen it.
    setDialogHash(null);
    setModalMode("closed");
    setSelectedGroup(null);
    setFormError(undefined);
    setBulkPolicyId("");
    setDeleteReassignGroupId("");
  };

  // The organization at the top changed: nothing asked or chosen for the old
  // one stays open.
  useScopeChange(() => {
    handleCloseModal();
    setSelectedGroupIds(new Set());
  });

  const { can } = usePermissions();
  const scriptRun = useGroupScriptRun({
    selectedGroupIds,
    organizationName: (orgId) => fleet.organizations.find((org) => org.id === orgId)?.name,
    onRan: (groupIds) =>
      setSelectedGroupIds((prev) => new Set([...prev].filter((id) => !groupIds.includes(id)))),
    onStale: () => void reloadGroupsQuietly(),
  });

  /** Whose group it is, for the view of all organizations. */
  const ownerName = (group: DeviceGroup): string | undefined => {
    if (group.ownerScope === "partner") return t("deviceGroupsPage.ownerFilterPartner");
    return fleet.isFleetScope ? fleet.organizations.find((org) => org.id === group.orgId)?.name : undefined;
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
   * The groups that can take the devices of the one to delete: static ones of
   * the same owner. A dynamic group's devices are found by its rule, so it has
   * none to hand over.
   */
  const reassignTargets = selectedGroup ? otherStaticGroups(selectedGroup, groups) : [];

  const asksDelete = modalMode === "delete" && selectedGroup !== null;
  const notePressed = useDialogReturnFocus(asksDelete, asksDelete);
  /** The group of the open question; none once the organization at the top changed. */
  const askedGroup = useRef<DeviceGroup | null>(null);
  askedGroup.current = asksDelete ? selectedGroup : null;

  const handleConfirmDelete = async () => {
    if (!selectedGroup) return;
    const stillAsked = () => askedGroup.current === selectedGroup;
    const target = reassignTargets.find((group) => group.id === deleteReassignGroupId);
    setSubmitting(true);
    setFormError(undefined);
    let unknown = false;
    let reassigned = 0;
    try {
      // The chosen group vanished from the list: deleting now would drop the devices.
      if (deleteReassignGroupId && !target) throw new Error(t("deviceGroupsPage.reassign.targetGone", { name: selectedGroup.name }));
      if (target) {
        const added = await addDevicesToGroup({ ...selectedGroup, deviceCount: getGroupDeviceCount(selectedGroup) }, target);
        if (added.status === "stopped") {
          // The question is another organization's by now: the reason is told apart from it.
          if (stillAsked()) setFormError(added.message);
          else if (added.message) showToast({ type: "error", message: added.message });
          if (added.changed) void reloadGroupsQuietly();
          return;
        }
        reassigned = added.count;
      }
      await runAction({
        request: () => fetchWithAuth(`/device-groups/${selectedGroup.id}`, { method: "DELETE" }),
        errorFallback: t("deviceGroupsPage.failedToDeleteGroup"),
        successMessage: target && reassigned > 0
          ? t("deviceGroupsPage.reassign.done", { name: selectedGroup.name, target: target.name, count: reassigned })
          : t("deviceGroupsPage.groupDeleted", { name: selectedGroup.name }),
        suppressErrorToast: (status, code, body) => (unknown = isUnknownOutcome(status, code, body)),
        // A 409 names the contracts and quotes that block the delete. The delete
        // also removes the policy assignments on the group, with their rights.
        friendly: (code, message, body) => {
          if (isPolicyHandoverRefusal(code)) return t("deviceGroupsPage.deleteHandsOver", { reason: message });
          if (code === "GROUP_HAS_OTHER_ASSIGNMENTS") return t("deviceGroupsPage.deleteOtherAssignments");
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

      // The question and the group go at once; the list is read behind them.
      if (stillAsked()) handleCloseModal();
      setGroups((shown) => shown.filter((group) => group.id !== selectedGroup.id));
      const unread = t("deviceGroupsPage.failedToFetchDeviceGroups");
      void reloadGroupsQuietly().then((read) => {
        setError((shown) => (!read ? unread : shown === unread ? undefined : shown));
      });
    } catch (err) {
      if (unknown) {
        showToast({ type: "warning", message: t("deviceGroupsPage.deleteNotKnown", { name: selectedGroup.name }) });
        if (stillAsked()) handleCloseModal();
        void reloadGroupsQuietly();
        return;
      }
      if (reassigned > 0) void reloadGroupsQuietly();
      // A 401 is the auth redirect's; runAction already toasted other
      // ActionErrors, and the dialog keeps the reason beside the confirm.
      if (err instanceof ActionError && err.status === 401) return;
      const reason = err instanceof Error ? err.message : t("deviceGroupsPage.failedToDeleteGroup");
      if (stillAsked()) setFormError(target && reassigned > 0
        ? t("deviceGroupsPage.reassign.addedNotDeleted", { name: selectedGroup.name, target: target.name, reason: withoutFullStop(reason) })
        : reason);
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

    if (!(sourceGroup.deviceIds ?? []).includes(dragPayload.deviceId)) return;

    setDraggingDevice(null);
    setDragOverGroupId(null);
    // One move at a time: a second drop meanwhile sends nothing.
    if (movingRef.current) return;
    movingRef.current = true;
    setMoving(true);
    try {
      const { deviceId } = dragPayload;
      const device = deviceById.get(deviceId);
      const name = dragPayload.deviceName ?? deviceDisplayLabel(device?.displayName, device?.hostname, deviceId);
      const outcome = await moveGroupDevice({ id: deviceId, name }, sourceGroup, targetGroup);
      if (outcome === "refused") return;
      if (outcome === "moved") {
        const without = (ids: string[] = []) => ids.filter((id) => id !== deviceId);
        setGroups((prev) =>
          prev.map((group) => {
            if (group.id !== sourceGroup.id && group.id !== targetGroup.id) return group;
            const ids = group.id === targetGroup.id ? [...without(group.deviceIds), deviceId] : without(group.deviceIds);
            const change = ids.length - (group.deviceIds ?? []).length;
            return {
              ...group,
              deviceIds: ids,
              ...(typeof group.deviceCount === "number" ? { deviceCount: group.deviceCount + change } : {}),
            };
          }),
        );
        return;
      }
      // The groups on screen may be wrong now, so a failed read has to show.
      if (!(await reloadGroupsQuietly())) await fetchGroups();
    } finally {
      movingRef.current = false;
      setMoving(false);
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
    <div className="space-y-6" onClickCapture={notePressed}>
      <PageHeader
        title={t("deviceGroupsPage.deviceGroups2")}
        description={t("deviceGroupsPage.organizeDevicesIntoStaticAndDynamic")}
        actions={<button
          type="button"
          onClick={handleOpenCreate}
          className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
        >
          <Plus className="h-4 w-4" />
          {t("deviceGroupsPage.createGroup")}{" "}
        </button>}
      />

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}{" "}
          <button type="button" onClick={() => void fetchGroups()} className="font-medium underline">
            {t("deviceGroupsPage.tryAgain")}
          </button>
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
            {can("scripts", "execute") && (
              <button
                type="button"
                data-testid="groups-run-script"
                onClick={() =>
                  void scriptRun.start(
                    groups
                      .filter((group) => selectedGroupIds.has(group.id))
                      .map((group) => ({
                        id: group.id,
                        name: group.name,
                        owner: ownerName(group),
                        partnerWide: group.ownerScope === "partner",
                        orgId: group.orgId,
                      })),
                  )
                }
                disabled={scriptRun.starting}
                aria-busy={scriptRun.starting}
                className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
              >
                <Play className="h-4 w-4" />
                {t("deviceGroupsPage.runScript")}
              </button>
            )}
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
                          <h2 className="text-lg font-semibold [overflow-wrap:anywhere]">
                            {/* Text where the count below is: the list would show one customer's devices only. */}
                            {isPartner && currentOrgId ? group.name : (
                              <a href={deviceGroupDevicesHref(group.id)} className={ENTITY_LINK_CLASS}>{group.name}</a>
                            )}
                          </h2>
                          <span className="rounded-full border bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                            {group.type === "dynamic"
                              ? t("deviceGroupsPage.dynamic")
                              : t("deviceGroupsPage.static")}
                          </span>
                          {isPartner && <AllOrgsBadge groupId={group.id} />}
                          {!isPartner && ownerName(group) && (
                            <EntityLink
                              kind="org"
                              id={can("organizations", "read") ? group.orgId ?? "" : ""}
                              name={ownerName(group) ?? ""}
                              tone="muted"
                              className="text-sm"
                            />
                          )}
                        </div>
                        <div className="mt-3 flex flex-wrap gap-2 text-xs text-muted-foreground">
                          {reviewSummary ? (
                            <GroupReviewCounts groupId={group.id} execution={group.execution} />
                          ) : isPartner && currentOrgId ? (
                            // Counted over every customer; the Devices page would show one. "Show members" lists them all.
                            <span data-testid={`group-device-count-${group.id}`}>
                              {t("deviceGroupsPage.deviceCount", { count: deviceCount })}
                            </span>
                          ) : (
                            <a
                              href={deviceGroupDevicesHref(group.id)}
                              data-testid={`group-device-count-${group.id}`}
                              className={`${ENTITY_LINK_CLASS} text-xs`}
                            >
                              {t("deviceGroupsPage.deviceCount", { count: deviceCount })}
                            </a>
                          )}
                          {!isRedacted && <span className="rounded-full border bg-muted px-2 py-0.5">
                            {group.policy?.name ? <>{t("deviceGroupsPage.policy2")}:{" "}
                              <EntityLink
                                kind="policy"
                                id={can("devices", "read") ? group.policy.id : ""}
                                name={group.policy.name}
                                tone="muted"
                                className="min-h-0"
                              />
                            </> : t("deviceGroupsPage.noPolicy")}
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
                      data-testid={`group-members-${group.id}`}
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
                      <StaticGroupMembers
                        groupId={group.id}
                        deviceIds={deviceIds}
                        count={deviceCount}
                        nameOrganization={groups.some((other) => other.orgId !== group.orgId)}
                        known={deviceById as ReadonlyMap<string, GroupMember>}
                        knownSettled={devicesSettled}
                        draggable={!moving}
                        onDragStart={(event, member) => {
                          const payload: DragPayload = {
                            deviceId: member.id,
                            fromGroupId: group.id,
                            deviceName: deviceDisplayLabel(member.displayName, member.hostname, member.id),
                          };
                          setDraggingDevice(payload);
                          event.dataTransfer.setData("text/plain", JSON.stringify(payload));
                        }}
                        onDragEnd={() => setDraggingDevice(null)}
                        moveTargets={can("devices", "write") ? otherStaticGroups(group, groups) : []}
                        onMove={(member, targetId) => void handleDropDevice(targetId, {
                          deviceId: member.id,
                          fromGroupId: group.id,
                          deviceName: deviceDisplayLabel(member.displayName, member.hostname, member.id),
                        })}
                        onRemoved={() => void reloadGroupsQuietly()}
                      />
                    </div>
                  )}
                  {isPartner && <PartnerGroupMembers groupId={group.id} onDevicesChanged={() => void reloadGroupsQuietly()} />}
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
          {selectedGroup.ownerScope === "partner" && (
            <p className="text-sm text-muted-foreground">{t("deviceGroupsPage.partnerDeleteWarning")}</p>
          )}
          {reassignTargets.length > 0 && <div>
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
              {reassignTargets.map((group) => (
                <option key={group.id} value={group.id}>
                  {group.name}
                </option>
              ))}
            </select>
          </div>}
          <DeviceGroupUsage groupId={selectedGroup.id} />
          <DeviceGroupReportUsage groupId={selectedGroup.id} />
          {formError && (
            <div role="alert" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {formError}
            </div>
          )}
        </ConfirmDialog>
      )}

      {scriptRun.dialogs}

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
            {/* What the policy will not do through a chosen group, before it is applied. */}
            {bulkPolicyId && groups.filter((group) => selectedGroupIds.has(group.id)).map((group) => (
              <GroupExecutionNotice
                key={group.id}
                context="policy"
                groupName={group.name}
                verdict={policyVerdicts.verdictFor(group.id)}
                reviewable={group.ownerScope !== "partner"}
                className="mt-2"
              />
            ))}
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
