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
import DeployMonitorDialog from "../monitoring/DeployMonitorDialog";
import { useFleetOrgOwner } from "@/hooks/useFleetOrgOwner";
import { asList } from "@/lib/asList";
import { runAction, ActionError } from "@/lib/runAction";
import { isUnknownOutcome } from "@/lib/unknownOutcome";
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
import { setHashParams, useHashParam } from "../../lib/useHashParam";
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
import { SearchBox } from "../shared/filter/SearchBox";
import { ListPager } from "../shared/list/ListPager";
import { ListSortSelect } from "../shared/list/ListSortSelect";
import { NoMatchState } from "../shared/states";
import { useSortedPages } from "../settings/useSortedPages";
import { GroupPolicies, type GroupPolicyChange, type NamedPolicy } from "./GroupPolicies";
import { GroupPolicyDialog } from "./GroupPolicyDialog";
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
  /** The first active configuration policy; `GroupPolicies` reads the others. */
  policy?: NamedPolicy;
};

type Site = {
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

const getGroupDeviceIds = (group: DeviceGroup, devices: Device[]): string[] => {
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

const getGroupDeviceCount = (group: DeviceGroup, devices: Device[]): number =>
  typeof group.deviceCount === "number" ? group.deviceCount : getGroupDeviceIds(group, devices).length;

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
      className="inline-flex min-h-9 items-center gap-2 rounded-md border px-3 py-1 text-sm font-medium transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
    >
      <LayoutDashboard className="h-4 w-4 shrink-0" />
      {shown ? t("deviceGroupsPage.dashboard.remove") : t("deviceGroupsPage.dashboard.show")}
    </button>
  );
}

export default function DeviceGroupsPage() {
  const { t } = useTranslation("devices");
  const dashboard = useDashboardGroups();
  const { canCreatePartnerGroup, canWritePartnerGroups } = usePartnerGroupCapabilities();
  // Search and filters are in the address, as the order and the page (`useSortedPages`).
  // Another one is another set of rows, so it starts at the first page.
  const [search] = useHashParam("q");
  const [ownerParam] = useHashParam("owner");
  const ownerFilter: GroupOwnerScope | "all" = ownerParam === "organization" || ownerParam === "partner" ? ownerParam : "all";
  const changeOwnerFilter = (owner: GroupOwnerScope | "all") =>
    setHashParams({ owner: owner === "all" ? "" : owner, page: "" });
  const [reviewParam] = useHashParam("review");
  const needsReview = reviewParam === "needs";
  const toggleNeedsReview = () => setHashParams({ review: needsReview ? "" : "needs", page: "" });
  const clearFilters = () => setHashParams({ q: "", owner: "", review: "", page: "" });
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
      group.name.toLowerCase().includes(search.trim().toLowerCase()) &&
      (ownerFilter === "all" || (group.ownerScope ?? "organization") === ownerFilter) &&
      (!needsReview || (readReviewSummary(group.execution)?.toReview ?? 0) > 0)),
    [groups, search, ownerFilter, needsReview],
  );
  const [devices, setDevices] = useState<Device[]>([]);
  const list = useSortedPages({
    rows: visibleGroups,
    valueOf: { name: (group) => group.name, devices: (group) => getGroupDeviceCount(group, devices) },
    testId: "device-groups",
  });
  const pageGroups = list.pageRows;
  const [devicesSettled, setDevicesSettled] = useState(false);
  const [sites, setSites] = useState<Site[]>([]);
  const [policyChanges, setPolicyChanges] = useState<ReadonlyMap<string, GroupPolicyChange>>(new Map());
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


  // An older answer never replaces a newer one. A newer read that failed has no
  // answer, so the good one before it still counts.
  const groupsRead = useRef(0);
  const groupsShown = useRef(0);
  /** A list that was asked for before a change may still hold what the change took out. */
  const dropReadsBeforeThis = () => { groupsShown.current = ++groupsRead.current; };
  const showGroups = useCallback((read: number, next: DeviceGroup[]) => {
    if (read < groupsShown.current) return;
    groupsShown.current = read;
    setGroups(next);
    setError(undefined);
  }, []);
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
      showGroups(read, nextGroups);
      return nextGroups;
    } catch (err) {
      if (read > groupsShown.current) setError(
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
      if (!response.ok) return read < groupsShown.current;
      const nextGroups = asList<DeviceGroup>(await response.json(), "groups").map(normalizeGroup);
      showGroups(read, nextGroups);
      return true;
    } catch {
      // The list on screen stays; the next full load shows any error.
      return read < groupsShown.current;
    }
  }, []);
  /** The same after a change: the groups on screen may be wrong now, so a failed read has to show. */
  const reloadGroupsOrSay = async () => {
    if (!(await reloadGroupsQuietly())) setError(t("deviceGroupsPage.failedToFetchDeviceGroups"));
  };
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

  useEffect(() => {
    fetchGroups();
    fetchDevices();
    fetchSites();
  }, [fetchGroups, fetchDevices, fetchSites]);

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


  // Every change of a group needs it. While the person's permissions are not
  // known the server decides, as on the page of a configuration policy.
  const { can, permissions } = usePermissions();
  const mayWrite = !permissions || can("devices", "write");
  const canEdit = (group: DeviceGroup) => mayWrite && (group.ownerScope !== "partner" || canWritePartnerGroups);

  const handleOpenCreate = () => {
    setDialogHash(CREATE_HASH);
    setSelectedGroup(null);
    setModalMode("create");
  };

  const handleOpenEdit = (group: DeviceGroup) => {
    setDialogHash({ edit: group.id });
    setFormError(undefined);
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
    if (window.location.hash.slice(1).split("&")[0] !== CREATE_HASH) return;
    if (mayWrite) handleOpenCreate();
    else setDialogHash(null);
    // Mount-only: the hash is an entry point, not live state.
  }, []);

  // `#edit=<group id>` opens that group, on load and while the page is open (the
  // question about a deletion links to other groups). After a failed read the
  // groups are not known yet: the link waits for the next one.
  const [editId] = useHashParam(EDIT_HASH_KEY);
  const groupsKnown = !loading && !(error && groups.length === 0);
  useEffect(() => {
    if (!editId || !groupsKnown || submitting) return;
    if (modalMode === "create" || modalMode === "edit") {
      // What is typed into the open form stays, and the address names that form.
      if (modalMode === "create") setDialogHash(CREATE_HASH);
      else if (selectedGroup && selectedGroup.id !== editId) setDialogHash({ edit: selectedGroup.id });
      return;
    }
    const group = groups.find((g) => g.id === editId);
    if (group && canEdit(group)) return handleOpenEdit(group);
    handleCloseModal();
    // Not theirs to change: they see it in the list.
    if (group) setHashParams({ q: group.name, owner: "", review: "", page: "" });
    else showToast({ type: "warning", message: t("deviceGroupsPage.linkedGroupNotListed") });
  }, [editId, groupsKnown, groups, submitting, modalMode, selectedGroup]);

  const handleCloseModal = () => {
    // Drop the dialog from the address so a reload doesn't reopen it.
    setDialogHash(null);
    setModalMode("closed");
    setSelectedGroup(null);
    setFormError(undefined);
    setDeleteReassignGroupId("");
  };

  // The organization at the top changed: nothing asked or chosen for the old
  // one stays open.
  useScopeChange(() => {
    handleCloseModal();
    setSelectedGroupIds(new Set());
  });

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
        const added = await addDevicesToGroup({ ...selectedGroup, deviceCount: getGroupDeviceCount(selectedGroup, devices) }, target);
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
      dropReadsBeforeThis();
      setGroups((shown) => shown.filter((group) => group.id !== selectedGroup.id));
      void reloadGroupsOrSay();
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

  /** Reads the configuration policies of these groups again; `applied` is on their cards at once. */
  const policiesChanged = (groupIds: string[], applied?: NamedPolicy) => {
    setPolicyChanges((before) => {
      const next = new Map(before);
      for (const id of groupIds) {
        const old = before.get(id);
        next.set(id, {
          version: (old?.version ?? 0) + 1,
          at: Date.now(),
          applied: [...(old?.applied ?? []).filter((policy) => policy.id !== applied?.id), ...(applied ? [applied] : [])],
        });
      }
      return next;
    });
    void reloadGroupsOrSay();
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
    setSelectedGroupIds((before) => {
      const next = new Set(before);
      for (const { id } of pageGroups) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  const allSelected =
    pageGroups.length > 0 &&
    pageGroups.every((group) => selectedGroupIds.has(group.id));

  // Only while there is nothing to show: a later read leaves the page, its search and its dialogs in place.
  if (loading && groups.length === 0) {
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
        actions={mayWrite && <button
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

      {(groups.length > 1 || search !== "") && (
        <div className="flex flex-wrap items-center gap-3">
          <SearchBox
            framed
            value={search}
            onChange={(next) => setHashParams({ q: next, page: "" })}
            scope={t("deviceGroupsPage.search.scope")}
            testId="device-groups-search"
          />
          <ListSortSelect
            {...list.sortSelect}
            options={[
              { key: "name", label: t("common:labels.name") },
              { key: "devices", label: t("deviceGroupsPage.search.sortDevices") },
            ]}
            className="mb-0 min-w-0 max-sm:w-full"
          />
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
            {groups.every((group) => !selectedGroupIds.has(group.id) || canEdit(group)) && (
              <button
                type="button"
                onClick={() => setModalMode("bulk-policy")}
                className="inline-flex min-h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium transition hover:bg-muted"
              >
                <Shield className="h-4 w-4 shrink-0" />
                {t("deviceGroupsPage.applyPolicy")}
              </button>
            )}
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
        <NoMatchState
          object={t("common:stateParts.objects.deviceGroups")}
          onClearFilters={clearFilters}
          testId="device-groups-no-match"
        />
      ) : groups.length === 0 ? (
        <div className="rounded-lg border bg-card p-6 text-center">
          <p className="text-sm text-muted-foreground">
            {t("deviceGroupsPage.noDeviceGroupsYetCreateOne")}{" "}
          </p>
          {mayWrite && <button
            type="button"
            onClick={handleOpenCreate}
            className="mt-4 inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
          >
            {t("deviceGroupsPage.createYourFirstGroup")}{" "}
          </button>}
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
            {pageGroups.length < visibleGroups.length
              ? t("common:list.selection.selectPage")
              : t("deviceGroupsPage.selectAllGroups")}
          </label>
          <div className="space-y-4">
            {pageGroups.map((group) => {
              const isPartner = group.ownerScope === "partner";
              // Of a group for all organizations the Devices list shows the selected one's devices
              // only, beside a number for all: no link then. "Show members" lists them all.
              const listShowsAll = !isPartner || !currentOrgId;
              const isRedacted = isPartner && group.filterConditions == null && group.evaluation == null;
              const deviceIds = getGroupDeviceIds(group, devices);
              const deviceCount = getGroupDeviceCount(group, devices);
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
              const canRefresh = group.type === "dynamic" && Boolean(group.filterConditions) && canEdit(group);
              const isSelected = selectedGroupIds.has(group.id);
              const isDragOver = dragOverGroupId === group.id;

              return (
                <div
                  key={group.id}
                  data-testid={`device-group-${group.id}`}
                  className="rounded-lg border bg-background p-4"
                >
                  <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
                    <div className="flex min-w-0 gap-3">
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
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="text-lg font-semibold [overflow-wrap:anywhere]">
                            {!listShowsAll ? group.name : (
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
                            <GroupReviewCounts groupId={group.id} execution={group.execution} linked={listShowsAll} />
                          ) : !listShowsAll ? (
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
                          {!isRedacted && (
                            <GroupPolicies groupId={group.id} listed={group.policy} change={policyChanges.get(group.id)} />
                          )}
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
                      {listShowsAll && (
                        <a
                          href={deviceGroupDevicesHref(group.id)}
                          data-testid={`group-view-devices-${group.id}`}
                          className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium transition hover:bg-muted"
                        >
                          <ListFilter className="h-4 w-4" />
                          {t("deviceGroupsPage.viewDevices")}
                        </a>
                      )}
                      <GroupDashboardToggle dashboard={dashboard} groupId={group.id} />
                      {canEdit(group) && <>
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
                      {!isRedacted && canEdit(group) && (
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
                              className="max-w-full [overflow-wrap:anywhere] rounded-full border bg-background px-3 py-1 text-xs text-muted-foreground"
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
                      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                        <span>{t("deviceGroupsPage.devices")}</span>
                        {mayWrite && <span>
                          {t("deviceGroupsPage.dragDevicesBetweenGroups")}
                        </span>}
                      </div>
                      <StaticGroupMembers
                        groupId={group.id}
                        deviceIds={deviceIds}
                        count={deviceCount}
                        nameOrganization={groups.some((other) => other.orgId !== group.orgId)}
                        known={deviceById as ReadonlyMap<string, GroupMember>}
                        knownSettled={devicesSettled}
                        draggable={mayWrite && !moving}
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
          {list.pager && <ListPager {...list.pager} />}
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
            policiesChanged([selectedGroup.id]);
          }}
        />
      )}

      <DeviceGroupFormDialog
        open={modalMode === "create" || modalMode === "edit"}
        mode={modalMode === "edit" ? "edit" : "create"}
        group={modalMode === "edit" ? selectedGroup ?? undefined : undefined}
        onClose={handleCloseModal}
        onSaved={async (saved) => {
          // First: a form that was opened while the list is read stays open.
          handleCloseModal();
          const saveRow = (await fetchGroups())?.find((g) => g.id === saved.id);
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
          message={t("deviceGroupsPage.deleteConfirm", { name: selectedGroup.name, count: getGroupDeviceCount(selectedGroup, devices) })}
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
          <DeviceGroupUsage groupId={selectedGroup.id} deleting={submitting} />
          <DeviceGroupReportUsage groupId={selectedGroup.id} />
          {formError && (
            <div role="alert" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {formError}
            </div>
          )}
        </ConfirmDialog>
      )}

      {scriptRun.dialogs}

      <GroupPolicyDialog
        open={modalMode === "bulk-policy"}
        groups={groups.filter((group) => selectedGroupIds.has(group.id))}
        onClose={handleCloseModal}
        onApplied={(policy, groupIds) => {
          policiesChanged(groupIds, policy);
          setSelectedGroupIds(new Set());
          setModalMode((mode) => (mode === "bulk-policy" ? "closed" : mode));
        }}
      />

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
