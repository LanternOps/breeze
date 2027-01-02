/**
 * The device group create and edit form (#13184 contract C11), in the shared
 * `Dialog`. Opened from the Device Groups page today; the Devices list ("Save
 * as group", `initialFilter` + `notSaved`) and the target pickers reuse it.
 *
 * Saves go through `runAction`: the group itself (`POST /device-groups`,
 * `PATCH /device-groups/:id`), then, for an edited static group, the
 * membership diff through the membership endpoints (the PATCH route has no
 * membership field, #3554/#3615).
 *
 * A save that moves groups into or out of review answers 409 with the changes
 * (#13824 C7): `ReviewChangeConfirm` lists them and resends the save with
 * `confirmReviewChange`. An edit that leaves admitted devices the new rule no
 * longer matches offers to remove them (`ReviewRemovalOffer`) before `onSaved`.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  FilterCondition,
  FilterConditionGroup,
  FilterFieldDefinition,
  GroupExecutionSummary,
  GroupReviewChange,
  GroupReviewChangeConfirmation,
} from "@breeze/shared";
import "../../lib/i18n";
import { fetchWithAuth } from "@/stores/auth";
import { useOrgStore } from "@/stores/orgStore";
import { runAction, ActionError } from "@/lib/runAction";
import { usePermissions } from "@/lib/permissions";
import { asList } from "@/lib/asList";
import { extractApiError } from "@/lib/apiError";
import { useDefaultOwnerScope } from "@/hooks/useDefaultOwnerScope";
import { useFleetOrgOwner } from "@/hooks/useFleetOrgOwner";
import { Dialog } from "../shared/Dialog";
import { useDiscardGuard } from "../settings/useDiscardGuard";
import { ErrorState } from "../shared/states";
import { showToast } from "../shared/Toast";
import { FilterBuilder } from "../filters/FilterBuilder";
import { ListOptionsOrgContext } from "./listOptionsOrg";
import { FilterPreview } from "../filters/FilterPreview";
import { useDeviceFilterFields } from "../filters/useDeviceFilterFields";
import { fieldLabel } from "../filters/filterFields";
import { conditionIsComplete, firstIncompleteRuleEntry } from "@/lib/filterConditionCompleteness";
import { executionRefusedFieldsUsed } from "@/lib/executionRefusedFields";
import { useFilterPreview } from "../../hooks/useFilterPreview";
import { LoadErrorState } from "../shared/states/LoadErrorState";
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from "../shared/states/loadError";
import { GroupOwnerScopeField } from "./GroupOwnerScopeField";
import { membershipBatches } from "./bulkGroupMembership";
import { legacyRulesToFilterConditions } from "./filterMigration";
import { GroupMemberChooser } from "./GroupMemberChooser";
import type { DeviceGroupRule } from "./deviceGroupMatching";
import {
  usePartnerGroupCapabilities,
  partnerGroupFilterFields,
  partnerGroupFilterHasRefusedField,
  type GroupOwnerScope,
} from "./partnerGroups";
import {
  REVIEW_CHANGE_CONFIRMATION_REQUIRED,
  ReviewChangeConfirm,
  ReviewRemovalOffer,
  readReviewChanges,
} from "./admissions/ReviewChangeConfirm";

type GroupType = "static" | "dynamic";

/** The group fields the form reads. The Device Groups page row is one. */
export interface DeviceGroupFormGroup {
  id: string;
  orgId?: string | null;
  ownerScope?: GroupOwnerScope;
  name: string;
  description?: string | null;
  type: GroupType;
  deviceIds?: string[];
  devices?: Array<{ id: string }>;
  /** Legacy, read-only: only a seed for groups that predate the FilterBuilder. */
  rules?: DeviceGroupRule[] | null;
  filterConditions?: FilterConditionGroup | null;
  /** Server-computed, read-only: the fields the group's rule matches on. */
  filterFieldsUsed?: string[];
  /** Server-computed, read-only. */
  deviceCount?: number;
  /** Server-computed, read-only: what jobs on the group run on, in the list and on an update answer. */
  execution?: GroupExecutionSummary | null;
}

interface DeviceGroupFormDialogBaseProps {
  open: boolean;
  mode: "create" | "edit";
  /** The group being edited. */
  group?: DeviceGroupFormGroup;
  /** "Save as group": the rule the dialog opens with. */
  initialFilter?: FilterConditionGroup | null;
  /** Labels of list state that is not part of a rule and is not saved. */
  notSaved?: string[];
  onClose(): void;
  onSaved(group: DeviceGroupFormGroup): void;
  /** Something was written but the dialog stays open (a membership step failed after the group saved). */
  onChanged?(): void;
}

/** Which owners a create may choose. The two presets exclude each other. */
type DeviceGroupFormOwnerProps =
  | {
      /**
       * Create only an organization group: no partner-wide choice. A target picker
       * sets it because the group it switches to must be one it accepts.
       */
      organizationOnly?: boolean;
      /** Create the group in this organization (no organization picker). Implies `organizationOnly`. */
      ownerOrgId?: string;
      partnerOnly?: false;
    }
  | {
      organizationOnly?: never;
      ownerOrgId?: never;
      /**
       * Create only a partner-wide group: owner preset to the partner, no owner
       * choice, no organization picker, dynamic type. The target picker of a
       * partner-wide automation sets it.
       */
      partnerOnly: true;
    };

export type DeviceGroupFormDialogProps = DeviceGroupFormDialogBaseProps & DeviceGroupFormOwnerProps;

type GroupFormState = {
  name: string;
  description: string;
  type: GroupType;
  deviceIds: string[];
  filterConditions: FilterConditionGroup;
};

/** Mirrors `groupDescriptionField` in apps/api/src/routes/groups.ts. */
export const GROUP_DESCRIPTION_MAX_LENGTH = 1000;

/** The stated maximum lag of a time-relative rule (spec §4.8): the sweep runs every 15 minutes. */
export const TIME_RELATIVE_LAG_MINUTES = 15;

const EMPTY_FILTER: FilterConditionGroup = {
  operator: "AND",
  conditions: [{ field: "hostname", operator: "contains", value: "" }],
};

const MINUTES_PER_UNIT: Record<string, number> = { minutes: 1, hours: 60, days: 1440, weeks: 10080, months: 43200 };

/**
 * Whether the rule has a `withinLast` / `notWithinLast` window shorter than the
 * time-relative lag, at any depth (the client side of the API's
 * `filterHasTimeRelativeRule`, narrowed to windows the lag can hide).
 */
export function filterWindowShorterThanLag(filter: FilterConditionGroup | FilterCondition | null | undefined): boolean {
  if (!filter || typeof filter !== "object") return false;
  if ("conditions" in filter && Array.isArray(filter.conditions)) {
    return filter.conditions.some((child) => filterWindowShorterThanLag(child));
  }
  const condition = filter as FilterCondition;
  if (condition.operator !== "withinLast" && condition.operator !== "notWithinLast") return false;
  const value = condition.value as { amount?: unknown; unit?: unknown } | null;
  if (!value || typeof value.amount !== "number" || typeof value.unit !== "string") return false;
  const perUnit = MINUTES_PER_UNIT[value.unit];
  return perUnit !== undefined && value.amount * perUnit < TIME_RELATIVE_LAG_MINUTES;
}

/** The fields a rule decides on, each once: a condition without its value says nothing yet. */
function completeRuleFields(rule: FilterConditionGroup, fields: readonly FilterFieldDefinition[]): string[] {
  const used = rule.conditions.flatMap((entry) => "conditions" in entry
    ? completeRuleFields(entry, fields)
    : conditionIsComplete(entry, fields.find((field) => field.key === entry.field)) ? [entry.field] : []);
  return [...new Set(used)];
}

/** The groups a rule's complete conditions refer to. */
function referencedGroupIds(rule: FilterConditionGroup): string[] {
  return rule.conditions.flatMap((entry) => "conditions" in entry
    ? referencedGroupIds(entry)
    : entry.field === "groupId" ? [entry.value].flat().filter((id): id is string => typeof id === "string" && id !== "") : []);
}

function initialForm(
  props: Pick<DeviceGroupFormDialogProps, "mode" | "group" | "initialFilter">,
  owner: GroupOwnerScope,
): GroupFormState {
  const { group, initialFilter } = props;
  if (props.mode === "edit" && group) {
    // The filter is the authored representation. Legacy `rules` are only a
    // seed for groups that predate the FilterBuilder and have no filter yet.
    const filterConditions =
      group.filterConditions ??
      (group.rules && group.rules.length > 0 ? legacyRulesToFilterConditions(group.rules) : EMPTY_FILTER);
    return {
      name: group.name ?? "",
      description: group.description ?? "",
      type: owner === "partner" ? "dynamic" : group.type ?? "static",
      // A dynamic group's members are the server's evaluation, not an authored
      // list: the chooser starts empty if the user converts it to static.
      deviceIds: group.type === "static" ? [...(group.deviceIds ?? group.devices?.map((d) => d.id) ?? [])] : [],
      filterConditions,
    };
  }
  return {
    name: "",
    description: "",
    type: owner === "partner" || initialFilter ? "dynamic" : "static",
    deviceIds: [],
    filterConditions: initialFilter ?? EMPTY_FILTER,
  };
}

export function DeviceGroupFormDialog(props: DeviceGroupFormDialogProps) {
  const { open, mode, group, initialFilter, notSaved, onClose, onSaved, onChanged, ownerOrgId } = props;
  const partnerOnly = props.partnerOnly === true;
  const organizationOnly = !partnerOnly && Boolean(props.organizationOnly || ownerOrgId);
  const { t } = useTranslation("devices");
  const titleId = useId();
  const partnerRefusedId = useId();
  // A pinned owner other than the switcher's organization: the rule fields, groups
  // and devices the form offers are read for the owner (#14310). Undefined = the switcher's.
  const switcherOrgId = useOrgStore((s) => s.currentOrgId);
  const readOrgId = ownerOrgId && ownerOrgId !== switcherOrgId ? ownerOrgId : undefined;
  // The rule being edited keeps the names of the device facts it holds (#15690).
  const filterFields = useDeviceFilterFields(readOrgId, { alsoName: mode === "edit" ? group?.filterConditions : null });
  const { canCreatePartnerGroup } = usePartnerGroupCapabilities();
  const { defaultOwnerScope } = useDefaultOwnerScope();
  // All-orgs view injects no `?orgId=`, so a create needs an explicit owner org
  // (the server would otherwise reject it with "orgId is required").
  const fleetOwner = useFleetOrgOwner();
  // A caller-pinned org is the owner: no picker, nothing left to choose.
  const fleet = ownerOrgId
    ? { ...fleetOwner, isFleetScope: false, needsOrgSelection: false, bodyOrgId: ownerOrgId }
    : fleetOwner;

  // A rule that names an organization or a device group cannot be partner-wide.
  const partnerRefused = mode === "create" && partnerGroupFilterHasRefusedField(initialFilter ?? null);
  const startOwner = (): GroupOwnerScope =>
    mode === "edit" && group
      ? group.ownerScope ?? "organization"
      : partnerOnly
        ? "partner"
        : canCreatePartnerGroup && !partnerRefused && !organizationOnly ? defaultOwnerScope : "organization";

  const [ownerScope, setOwnerScope] = useState<GroupOwnerScope>(startOwner);
  const [form, setForm] = useState<GroupFormState>(() => initialForm(props, startOwner()));
  // What the form opened with, and whether what it holds has been saved since.
  const [opened, setOpened] = useState(form);
  const [settled, setSettled] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string>();
  const [orgGroups, setOrgGroups] = useState<DeviceGroupFormGroup[]>([]);
  // `null` until the owner organization's sites have loaded; a failed read leaves it null
  // so a Site condition stays typed ids rather than an empty list of names.
  const [orgSites, setOrgSites] = useState<{ id: string; name: string }[] | null>(null);
  // The server creates a group for a user limited to sites only in one of them.
  const [limitedToSites, setLimitedToSites] = useState(false);
  const [sitesError, setSitesError] = useState<LoadError | null>(null);
  const [sitesAttempt, setSitesAttempt] = useState(0);
  const [siteId, setSiteId] = useState("");
  // Membership on an existing static group is edited against the server's own
  // answer, not the list payload: the diff on save issues DELETEs, so a stale
  // baseline would drop rows the user never touched. `undefined` means "not
  // loaded yet" and keeps the chooser disabled (#3615).
  const [baselineDeviceIds, setBaselineDeviceIds] = useState<string[] | undefined>(mode === "create" ? [] : undefined);
  // The same members for a read that finishes later: what the person ticked and
  // unticked is told against them.
  const readMembers = useRef<string[]>([]);
  const [membershipLoading, setMembershipLoading] = useState(false);
  /** The last membership read failed; `message` is the server's own, when it sent one. */
  const [membershipError, setMembershipError] = useState<{ message?: string }>();
  const membershipRequestId = useRef(0);
  // A save answered with review changes to confirm; `again` when a confirmed resend was.
  const [reviewPrompt, setReviewPrompt] = useState<{ changes: GroupReviewChange[]; again: boolean } | null>(null);
  // A saved edit whose admitted devices the new rule no longer matches: `onSaved` waits for the offer.
  const [removalOffer, setRemovalOffer] = useState<{ groupId: string; count: number; saved: DeviceGroupFormGroup } | null>(null);
  const { can } = usePermissions();

  const isPartnerForm = mode === "edit" ? group?.ownerScope === "partner" : ownerScope === "partner";

  const formOrgId = (mode === "edit" ? group?.orgId : undefined) ?? (mode === "create" ? fleet.bodyOrgId : undefined);
  // A Device Group condition names a group of the same organization by id (#13448).
  const ruleFields = useMemo(() => {
    if (isPartnerForm) return partnerGroupFilterFields(filterFields);
    const options = orgGroups.filter((g) => g.ownerScope !== "partner" && g.id !== group?.id
      // A create with no owner organization chosen yet has no groups to offer.
      && (formOrgId ? g.orgId === formOrgId : mode === "edit"));
    return filterFields.map((field) => {
      if (field.key === "siteId" && formOrgId && orgSites) {
        // A Site condition names one of the owner organization's sites (#14666).
        return {
          ...field,
          type: "enum" as const,
          enumValues: orgSites.map((s) => s.id),
          enumLabels: Object.fromEntries(orgSites.map((s) => [s.id, s.name])),
        };
      }
      if (field.key !== "groupId") return field;
      return {
        ...field,
        type: "enum" as const,
        enumValues: options.map((g) => g.id),
        enumLabels: Object.fromEntries(options.map((g) => [g.id, g.name])),
      };
    });
  }, [isPartnerForm, filterFields, orgGroups, orgSites, group?.id, formOrgId, mode, t]);

  const asksForSite = mode === "create" && !isPartnerForm && limitedToSites;
  // The group takes in devices of its site only, so the preview counts only those.
  const previewConditions = useMemo<FilterConditionGroup>(() => {
    if (!asksForSite || !siteId || form.filterConditions.conditions.length === 0) return form.filterConditions;
    return { operator: "AND", conditions: [{ field: "siteId", operator: "equals", value: siteId }, form.filterConditions] };
  }, [asksForSite, siteId, form.filterConditions]);

  const {
    preview: formPreview,
    loading: formPreviewLoading,
    error: formPreviewError,
    incomplete: formPreviewIncomplete,
    refresh: formPreviewRefresh,
  } = useFilterPreview(open && form.type === "dynamic" ? previewConditions : null, {
    enabled: true,
    // Same population membership evaluation materializes (#9933).
    excludeDecommissioned: true,
    allOrgs: isPartnerForm,
    // Pin to the group's own org when editing (All-orgs view has no injected
    // org, so a negated group filter would match every org's devices — #9262),
    // or to the chosen owner org when creating.
    orgId: isPartnerForm ? undefined : formOrgId,
  });

  /**
   * Current membership straight from the server. The edit diff turns "absent
   * from the selection" into a DELETE, so the baseline it diffs against has to
   * be the authoritative one read at open time.
   */
  const fetchGroupMembership = useCallback(
    async (groupId: string, options: { seedSelection?: boolean; showLoading?: boolean } = {}) => {
      const seedSelection = options.seedSelection ?? true;
      // Only the newest read may write state: a stale response for another
      // group would otherwise become this group's baseline.
      const requestId = ++membershipRequestId.current;
      const isCurrent = () => membershipRequestId.current === requestId;
      setMembershipLoading(options.showLoading ?? seedSelection);
      setMembershipError(undefined);
      if (seedSelection) setBaselineDeviceIds(undefined);
      try {
        const response = await fetchWithAuth(`/device-groups/${groupId}/devices`);
        const body: unknown = await response.json().catch(() => null);
        if (!response.ok) {
          if (isCurrent()) setMembershipError({ message: extractApiError(body, "") || undefined });
          return;
        }
        const memberIds = asList<{ deviceId: string }>(body, "devices")
          .map((member) => member.deviceId)
          .filter((id): id is string => typeof id === "string");
        if (!isCurrent()) return;
        const before = new Set(seedSelection ? [] : readMembers.current);
        readMembers.current = memberIds;
        setBaselineDeviceIds(memberIds);
        // A re-sync after a failed save keeps what the person ticked and
        // unticked, on top of the members as they are now: one that somebody
        // else added meanwhile is a member, not a device they unticked.
        setForm((prev) => {
          if (seedSelection) return { ...prev, deviceIds: memberIds };
          const picked = new Set(prev.deviceIds);
          return {
            ...prev,
            deviceIds: [...new Set([
              ...memberIds.filter((id) => picked.has(id) || !before.has(id)),
              ...prev.deviceIds.filter((id) => !before.has(id)),
            ])],
          };
        });
      } catch (err) {
        console.error("[DeviceGroupFormDialog] membership read failed", err);
        if (isCurrent()) setMembershipError({});
      } finally {
        if (isCurrent()) setMembershipLoading(false);
      }
    },
    [],
  );

  // Each open starts from the props: a fresh create, or the group as listed.
  useEffect(() => {
    if (!open) return;
    const owner = startOwner();
    setOwnerScope(owner);
    const start = initialForm({ mode, group, initialFilter }, owner);
    setForm(start);
    setOpened(start);
    setSettled(false);
    setFormError(undefined);
    setMembershipError(undefined);
    setReviewPrompt(null);
    setRemovalOffer(null);
    readMembers.current = [];
    if (mode === "create") {
      // The fleet hook is per dialog instance; a prior pick would linger.
      fleet.setOrgId("");
      membershipRequestId.current++;
      setBaselineDeviceIds([]);
      setMembershipLoading(false);
    } else if (group?.type === "static") {
      void fetchGroupMembership(group.id);
    } else {
      membershipRequestId.current++;
      setBaselineDeviceIds([]);
      setMembershipLoading(false);
    }
    // Open edge only: the props are read as they are when the dialog opens.
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void fetchWithAuth("/device-groups", { orgIdOverride: readOrgId })
      .then(async (response) => {
        if (response.ok && active) setOrgGroups(asList<DeviceGroupFormGroup>(await response.json(), "groups"));
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [open, readOrgId]);

  // The owner organization's sites, so a Site condition is chosen by name.
  // A partner-wide form has no owner organization and keeps typed ids.
  useEffect(() => {
    setOrgSites(null);
    setLimitedToSites(false);
    setSitesError(null);
    setSiteId("");
    if (!open || isPartnerForm || !formOrgId) return;
    let active = true;
    const SITE_PAGE = 100; // the sites route caps a page at 100
    void (async () => {
      const all: { id: string; name: string }[] = [];
      let limited = false;
      for (let page = 1; ; page++) {
        const response = await fetchWithAuth(
          `/orgs/sites?orgId=${encodeURIComponent(formOrgId)}&limit=${SITE_PAGE}&page=${page}`,
          { skipOrgIdInjection: true },
        );
        if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
        const body = await response.json() as { limitedToSites?: boolean } | null;
        limited = body?.limitedToSites === true;
        const rows = asList<{ id: string; name: string }>(body, "sites");
        all.push(...rows);
        if (rows.length < SITE_PAGE) break;
      }
      if (!active) return;
      setOrgSites(all);
      setLimitedToSites(limited);
      if (limited && all.length === 1) setSiteId(all[0]!.id);
    })().catch((err: unknown) => { if (active) setSitesError(loadErrorFromThrown(err)); });
    return () => { active = false; };
  }, [open, isPartnerForm, formOrgId, sitesAttempt]);

  // The chooser is inert until the server's membership answer is in hand: an
  // unloaded or failed baseline makes every diff on save a guess.
  const membershipUnavailable =
    mode === "edit" && form.type === "static" &&
    (membershipLoading || baselineDeviceIds === undefined || Boolean(membershipError));

  const showLagHint = form.type === "dynamic" && filterWindowShorterThanLag(form.filterConditions);
  // What the device reports about itself and the rule decides on: each device is admitted by a person first.
  const reviewedFields = form.type === "dynamic"
    ? executionRefusedFieldsUsed(completeRuleFields(form.filterConditions, ruleFields))
    : [];
  // A rule that refers to a reviewed group needs a review too. Its state came
  // with the groups the rule can name.
  const referenced = form.type === "dynamic" ? new Set(referencedGroupIds(form.filterConditions)) : null;
  const reviewedReferences = orgGroups.filter((g) => referenced?.has(g.id) && g.execution?.source === "admissions");

  // A partner-only create cannot fall back to an organization group: a rule
  // that names a field a partner-wide group refuses blocks Save until removed.
  const partnerOnlyRefused = mode === "create" && partnerOnly && partnerGroupFilterHasRefusedField(form.filterConditions);

  /**
   * Adds devices to a static group through `POST /:id/devices`, one request
   * per batch of the per-request cap. `onBatchAdded` counts what landed;
   * `quiet` leaves the failure message to the caller.
   */
  const addMembers = async (
    groupId: string,
    deviceIds: readonly string[],
    options: { quiet?: boolean; onBatchAdded?: (count: number) => void } = {},
  ) => {
    const errorFallback = t("deviceGroupsPage.failedToUpdateGroupMembership");
    for (const batch of membershipBatches(deviceIds)) {
      await runAction({
        request: () => fetchWithAuth(`/device-groups/${groupId}/devices`, {
          method: "POST",
          body: JSON.stringify({ deviceIds: batch }),
        }),
        errorFallback,
        ...(options.quiet ? { suppressErrorToast: () => true } : {}),
      });
      options.onBatchAdded?.(batch.length);
    }
  };

  /**
   * Membership is NOT part of the group's definition: adds go to
   * `POST /:id/devices` in batches of the per-request cap; removals are one
   * `DELETE /:id/devices/:deviceId` each.
   */
  const applyMembershipChanges = async (groupId: string, change: { add: string[]; remove: string[] }) => {
    const errorFallback = t("deviceGroupsPage.failedToUpdateGroupMembership");
    await addMembers(groupId, change.add);
    for (const deviceId of change.remove) {
      await runAction({
        request: () => fetchWithAuth(`/device-groups/${groupId}/devices/${deviceId}`, { method: "DELETE" }),
        errorFallback,
      });
    }
  };

  // The members are compared with what the server answered; until then nobody can tick one.
  const membersChanged = useMemo(() => {
    if (baselineDeviceIds === undefined) return false;
    if (form.deviceIds.length !== baselineDeviceIds.length) return true;
    const before = new Set(baselineDeviceIds);
    return form.deviceIds.some((id) => !before.has(id));
  }, [form.deviceIds, baselineDeviceIds]);
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: open && !settled && (
      form.name.trim() !== opened.name.trim()
      || form.description.trim() !== opened.description.trim()
      || JSON.stringify(form.filterConditions) !== JSON.stringify(opened.filterConditions)
      || membersChanged
    ),
    busy: submitting || Boolean(removalOffer),
    onClose,
  });

  // The rule an edited dynamic group opened with, including one seeded from
  // legacy `rules`: saving it back unchanged is not authoring a new rule.
  const openedRule = useMemo(
    () => (mode === "edit" && group?.type === "dynamic" ? initialForm({ mode, group, initialFilter }, "organization").filterConditions : null),
    [mode, group, initialFilter],
  );

  /**
   * Why the dynamic rule cannot be saved, or undefined when it can: it needs a
   * condition, and every condition at any nesting level must be complete for
   * its operator (#14356). An edit that leaves the stored rule exactly as it
   * was saves it as it is, so a group whose rule already holds a blank
   * condition still takes a name or description change.
   */
  const dynamicRuleError = (): string | undefined => {
    const rule = form.filterConditions;
    if (rule.conditions.length === 0) return t("deviceGroupForm.conditionRequired");
    if (openedRule && JSON.stringify(openedRule) === JSON.stringify(rule)) return undefined;
    const entry = firstIncompleteRuleEntry(rule, ruleFields);
    if (!entry) return undefined;
    if (entry.kind === "emptyGroup") return t("deviceGroupForm.conditionGroupEmpty");
    return t("deviceGroupForm.conditionIncomplete", { field: entry.field?.label || entry.condition.field });
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    // React bubbles a submit across the Dialog portal: rendered inside another
    // <form>, saving the group would submit that form too.
    event.stopPropagation();
    const trimmedName = form.name.trim();
    if (!trimmedName) {
      setFormError(t("deviceGroupForm.nameRequired"));
      return;
    }
    // A new group must land in one org; edits keep the group's existing owner.
    if (mode === "create" && !isPartnerForm && fleet.needsOrgSelection) {
      setFormError(t("common:layout.orgRequired.title"));
      return;
    }
    if (asksForSite && !siteId) {
      setFormError(t("deviceGroupForm.siteRequired"));
      return;
    }
    if (isPartnerForm && partnerGroupFilterHasRefusedField(form.filterConditions)) {
      setFormError(t("errors:PARTNER_GROUP_FILTER_UNSUPPORTED"));
      return;
    }
    if (form.type === "dynamic") {
      const ruleError = dynamicRuleError();
      if (ruleError) {
        setFormError(ruleError);
        return;
      }
    }
    await save();
  };

  /**
   * Saves the group, then (an edited static group) its membership. With
   * `confirmReviewChange`, the save carries the review changes the person
   * confirmed.
   */
  const save = async (confirmReviewChange?: GroupReviewChangeConfirmation[]) => {
    const trimmedName = form.name.trim();
    setSubmitting(true);
    setFormError(undefined);
    const errorFallback = t("deviceGroupsPage.failedToSaveDeviceGroup");
    const isEdit = mode === "edit" && Boolean(group);
    const isDynamic = isPartnerForm || form.type === "dynamic";
    let groupSaved = false;
    let laterDeviceIds: string[] = [];
    try {
      // `filterConditions` is the only membership representation this form
      // authors; it never sends legacy `rules` (the server evaluates only the
      // filter, routes/groups.ts).
      const payload: Record<string, unknown> = { name: trimmedName };
      // A create carries the concrete owner org in the body (the focused org,
      // or the fleet picker's choice); edits never move a group between orgs.
      if (!isEdit && isPartnerForm) payload.ownerScope = "partner";
      if (!isEdit && !isPartnerForm && fleet.bodyOrgId) payload.orgId = fleet.bodyOrgId;
      if (asksForSite) payload.siteId = siteId;
      const description = form.description.trim();
      if (!isEdit) {
        if (description) payload.description = description;
      } else if (description !== (group?.description ?? "").trim()) {
        // Sent only when changed; `null` clears it.
        payload.description = description || null;
      }
      payload.type = isPartnerForm ? "dynamic" : form.type;

      if (isDynamic) {
        payload.filterConditions = form.filterConditions;
      } else if (isEdit) {
        // EDIT sends an explicit `null`: the update route reads `undefined` as
        // "leave the filter alone", which would strand a stale filter on a
        // group converted from dynamic to static (#3159).
        payload.filterConditions = null;
      } else {
        // Devices are only meaningful for a static group; the create route
        // rejects a non-empty list on a dynamic one. The create carries one
        // request's worth (the per-request cap); the rest are added after it.
        const [firstBatch = [], ...rest] = membershipBatches(form.deviceIds);
        payload.deviceIds = firstBatch;
        laterDeviceIds = rest.flat();
      }
      if (confirmReviewChange) payload.confirmReviewChange = confirmReviewChange;

      const createdMessage = t("deviceGroupsPage.groupCreated", { name: trimmedName });
      const saved = await runAction<{ data?: DeviceGroupFormGroup }>({
        request: () => fetchWithAuth(isEdit ? `/device-groups/${group!.id}` : "/device-groups", {
          // The update route is PATCH /:id (#3554); create is POST.
          method: isEdit ? "PATCH" : "POST",
          body: JSON.stringify(payload),
        }),
        errorFallback,
        // A create that carries every device confirms here; one with later
        // batches confirms after them, so a partial create gets one message.
        ...(!isEdit && laterDeviceIds.length === 0 ? { successMessage: createdMessage } : {}),
        // The review-change dialog explains this answer.
        suppressErrorToast: (status, code, body) =>
          status === 409 && code === REVIEW_CHANGE_CONFIRMATION_REQUIRED && readReviewChanges(body) !== null,
      });
      groupSaved = true;
      setReviewPrompt(null);

      // A create with more devices than one request takes adds the rest now.
      // A failed batch leaves the group saved with the devices added so far.
      // One message says how many, and the dialog closes as saved, so a retry
      // edits that group instead of creating a second one.
      if (!isEdit && laterDeviceIds.length > 0) {
        const total = form.deviceIds.length;
        let added = total - laterDeviceIds.length;
        const createdId = saved?.data?.id;
        try {
          if (!createdId) throw new Error("The created group came back without an id");
          await addMembers(createdId, laterDeviceIds, { quiet: true, onBatchAdded: (count) => { added += count; } });
          showToast({ type: "success", message: createdMessage });
        } catch (batchErr) {
          onChanged?.();
          if (batchErr instanceof ActionError && batchErr.status === 401) return;
          showToast({ type: "error", message: t("deviceGroupForm.createdWithSomeDevices", { name: trimmedName, added, total }) });
        }
      }

      // Membership rides its own endpoints on edit — create carried
      // `deviceIds` in the POST body. The definition is saved first so a
      // dynamic→static conversion is committed before the membership calls.
      if (isEdit && !isDynamic) {
        if (baselineDeviceIds === undefined) {
          // Diffing against a guessed baseline is how a "Save" removes devices
          // the user never deselected.
          throw new Error(t("deviceGroupsPage.failedToLoadGroupMembership"));
        }
        const baseline = baselineDeviceIds;
        const selected = form.deviceIds;
        try {
          await applyMembershipChanges(group!.id, {
            add: selected.filter((id) => !baseline.includes(id)),
            remove: baseline.filter((id) => !selected.includes(id)),
          });
        } catch (membershipErr) {
          // Removals are one call per device, so a failure can leave the group
          // half-applied. Re-read the baseline (keeping the user's picks): a
          // retry against the pre-save baseline would re-DELETE a removed device.
          await fetchGroupMembership(group!.id, { seedSelection: false });
          throw membershipErr;
        }
      }

      // All of it is saved. The page reads its list before it closes this, and asks nothing meanwhile.
      setSettled(true);
      const result = saved?.data ?? { ...(group as DeviceGroupFormGroup), name: trimmedName };
      // Admitted devices the narrowed rule no longer matches: organization
      // groups only, and only for someone who may decide admissions. After a
      // change to a partner-wide group its review list shows them.
      const execution = saved?.data?.execution;
      const removalProposed = execution?.source === "admissions" ? execution.removalProposed ?? 0 : 0;
      if (isEdit && !isPartnerForm && (saved?.data?.orgId ?? group?.orgId) && removalProposed > 0
        && can("devices", "execute") && can("devices", "write")) {
        setRemovalOffer({ groupId: group!.id, count: removalProposed, saved: result });
        return;
      }
      onSaved(result);
    } catch (err) {
      if (groupSaved) onChanged?.();
      const changes = !groupSaved && err instanceof ActionError ? readReviewChanges(err.body) : null;
      if (changes) {
        setReviewPrompt({ changes, again: Boolean(confirmReviewChange) });
        return;
      }
      setReviewPrompt(null);
      // A 401 is the auth redirect's; runAction already toasted other
      // ActionErrors, and the dialog keeps the reason beside the form.
      if (err instanceof ActionError && err.status === 401) return;
      setFormError(err instanceof Error ? err.message : errorFallback);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
    <Dialog
      open={open}
      onClose={requestClose}
      title={mode === "create" ? t("deviceGroupsPage.createDeviceGroup") : t("deviceGroupsPage.editDeviceGroup")}
      labelledBy={titleId}
      maxWidth="3xl"
      alignTop
      dismissOnBackdrop={false}
      className="my-8 p-6"
    >
      <div data-testid="device-group-form-dialog" className="relative">
        <div className="pr-10">
          <h2 id={titleId} className="text-lg font-semibold">
            {mode === "create" ? t("deviceGroupsPage.createDeviceGroup") : t("deviceGroupsPage.editDeviceGroup")}
          </h2>
          <p className="text-sm text-muted-foreground">
            {mode === "create"
              ? t("deviceGroupsPage.defineMembershipRulesOrManuallyAssign")
              : t("deviceGroupsPage.updateTheGroupNameRulesAnd")}
          </p>
        </div>

        <form className="mt-6 space-y-6" onSubmit={handleSubmit}>
          {mode === "create" && canCreatePartnerGroup && !organizationOnly && !partnerOnly && (
            <GroupOwnerScopeField
              value={ownerScope}
              onChange={(scope) => {
                setOwnerScope(scope);
                if (scope === "partner") setForm((prev) => ({ ...prev, type: "dynamic" }));
              }}
              disabled={submitting}
              partnerDisabledReason={partnerRefused ? t("deviceGroupForm.partnerRefusedReason") : undefined}
            />
          )}
          {mode === "create" && !isPartnerForm && fleet.isFleetScope && (
            <div>
              <label className="text-sm font-medium">{t("common:labels.organization")}</label>
              <select
                data-testid="group-form-owner-org"
                value={fleet.orgId}
                onChange={(event) => {
                  fleet.setOrgId(event.target.value);
                  // The ticked devices belong to the organization that was chosen before.
                  setForm((prev) => ({ ...prev, deviceIds: [] }));
                }}
                className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              >
                <option value="" disabled>{t("common:layout.org.noSelection")}</option>
                {fleet.organizations.map((org) => (
                  <option key={org.id} value={org.id}>{org.name}</option>
                ))}
              </select>
            </div>
          )}
          {mode === "create" && sitesError && (
            <LoadErrorState
              error={sitesError}
              title={t("changeSiteModal.failedToLoadSites")}
              onRetry={() => setSitesAttempt((n) => n + 1)}
              size="sm"
              testId="group-form-sites-error"
            />
          )}
          {asksForSite && (
            <div>
              <label className="text-sm font-medium" htmlFor={`${titleId}-site`}>{t("common:labels.site")}</label>
              <select
                id={`${titleId}-site`}
                data-testid="group-form-site"
                aria-required="true"
                value={siteId}
                onChange={(event) => {
                  setSiteId(event.target.value);
                  // The ticked devices belong to the site that was chosen before.
                  setForm((prev) => ({ ...prev, deviceIds: [] }));
                }}
                className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              >
                <option value="" disabled>{t("changeSiteModal.selectSite")}</option>
                {(orgSites ?? []).map((site) => (
                  <option key={site.id} value={site.id}>{site.name}</option>
                ))}
              </select>
            </div>
          )}
          <div>
            <label className="text-sm font-medium">{t("deviceGroupsPage.groupName")}</label>
            <input
              type="text"
              data-testid="group-name-input"
              value={form.name}
              onChange={(event) => setForm((prev) => ({ ...prev, name: event.target.value }))}
              className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              placeholder={t("deviceGroupsPage.eGProductionLinux")}
            />
          </div>
          <div>
            <label className="text-sm font-medium" htmlFor={`${titleId}-description`}>
              {t("deviceGroupForm.description")}
            </label>
            <textarea
              id={`${titleId}-description`}
              data-testid="group-description-input"
              value={form.description}
              maxLength={GROUP_DESCRIPTION_MAX_LENGTH}
              rows={2}
              onChange={(event) => setForm((prev) => ({ ...prev, description: event.target.value }))}
              className="mt-2 w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>

          {isPartnerForm ? (
            <p className="text-sm text-muted-foreground">{t("deviceGroupsPage.partnerDynamicType")}</p>
          ) : (
            <div>
              <label className="text-sm font-medium">{t("deviceGroupsPage.groupType")}</label>
              <div className="mt-2 flex flex-wrap gap-2">
                {(["static", "dynamic"] as const).map((type) => (
                  <button
                    key={type}
                    type="button"
                    aria-pressed={form.type === type}
                    onClick={() => setForm((prev) => ({
                      ...prev,
                      type,
                      filterConditions: type === "dynamic" && prev.filterConditions.conditions.length === 0
                        ? EMPTY_FILTER
                        : prev.filterConditions,
                    }))}
                    className={`inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium transition ${
                      form.type === type ? "border-primary bg-primary/10 text-primary" : "hover:bg-muted"
                    }`}
                  >
                    {type === "static" ? t("deviceGroupsPage.static") : t("deviceGroupsPage.dynamic")}
                  </button>
                ))}
              </div>
            </div>
          )}

          {form.type === "dynamic" ? (
            <div className="rounded-md border bg-muted/20 p-4 space-y-4">
              <div>
                <h3 className="text-sm font-semibold">{t("deviceGroupsPage.autoMembershipFilter")}</h3>
                <p className="text-xs text-muted-foreground">
                  {t("deviceGroupsPage.devicesMatchingTheseConditionsWillAutomatically")}
                </p>
              </div>
              <ListOptionsOrgContext.Provider value={readOrgId ?? null}>
                <FilterBuilder
                  value={form.filterConditions}
                  onChange={(conditions) => setForm((prev) => ({ ...prev, filterConditions: conditions }))}
                  filterFields={ruleFields}
                  showPreview={false}
                />
              </ListOptionsOrgContext.Provider>
              {showLagHint && (
                <p data-testid="group-rule-lag-hint" className="text-xs text-muted-foreground">
                  {t("deviceGroupForm.lagHint", { minutes: TIME_RELATIVE_LAG_MINUTES })}
                </p>
              )}
              {(reviewedFields.length > 0 || reviewedReferences.length > 0) && (
                <p data-testid="group-rule-review-hint" className="text-xs text-muted-foreground">
                  {reviewedFields.length > 0
                    ? t("deviceGroupForm.reviewHint", {
                      fields: reviewedFields.map((key) => ruleFields.find((field) => field.key === key)?.label ?? fieldLabel(key)).join(", "),
                    })
                    : t("deviceGroupForm.reviewHintReferenced", { groups: reviewedReferences.map((g) => g.name).join(", ") })}
                </p>
              )}
              <FilterPreview
                preview={formPreview}
                loading={formPreviewLoading}
                error={formPreviewError}
                incomplete={formPreviewIncomplete}
                onRefresh={formPreviewRefresh}
              />
            </div>
          ) : (
            // Static membership is editable on create AND edit: create carries
            // `deviceIds` in the POST body; edit diffs the selection against
            // the server's current membership (#3615).
            <div className="rounded-md border bg-muted/20 p-4">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <h3 className="text-sm font-semibold">{t("deviceGroupsPage.manualDeviceAssignment")}</h3>
                  <p className="text-xs text-muted-foreground">{t("deviceGroupsPage.selectDevicesThatShouldBelongTo")}</p>
                </div>
                <span className="text-xs text-muted-foreground">
                  {form.deviceIds.length} {t("deviceGroupsPage.selected")}
                </span>
              </div>
              {membershipLoading ? (
                <p role="status" className="mt-3 text-xs text-muted-foreground">{t("deviceGroupsPage.loadingGroupMembership")}</p>
              ) : membershipError ? (
                <div className="mt-3">
                  <ErrorState
                    title={t("deviceGroupsPage.failedToLoadGroupMembership")}
                    message={membershipError.message}
                    onRetry={() => {
                      // Picks made before a failed save stay; a first read that failed starts from the server's.
                      if (group) void fetchGroupMembership(group.id, { seedSelection: baselineDeviceIds === undefined, showLoading: true });
                    }}
                    size="sm"
                    testId="group-membership-error"
                  />
                </div>
              ) : mode === "create" && !formOrgId ? (
                <p data-testid="group-members-choose-org" className="mt-3 text-xs text-muted-foreground">
                  {t("deviceGroupForm.members.chooseOrganization")}
                </p>
              ) : !membershipUnavailable && (
                <GroupMemberChooser
                  // Another owner, another list: the one on screen goes at once.
                  key={`${formOrgId ?? ""}/${asksForSite ? siteId : ""}`}
                  siteId={asksForSite && siteId ? siteId : undefined}
                  selectedIds={form.deviceIds}
                  orgId={formOrgId}
                  onChange={(deviceId, checked) => setForm((prev) => ({
                    ...prev,
                    deviceIds: checked
                      ? [...new Set([...prev.deviceIds, deviceId])]
                      : prev.deviceIds.filter((id) => id !== deviceId),
                  }))}
                />
              )}
            </div>
          )}

          {notSaved && notSaved.length > 0 && (
            <div data-testid="group-form-not-saved" className="rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
              <p className="font-medium text-foreground">{t("deviceGroupForm.notSavedTitle")}</p>
              <ul className="mt-1 list-disc pl-4">
                {notSaved.map((label) => <li key={label}>{label}</li>)}
              </ul>
            </div>
          )}

          {partnerOnlyRefused && (
            <p id={partnerRefusedId} data-testid="group-form-partner-refused" className="text-sm text-warning-ink">
              {t("deviceGroupForm.partnerRefusedReason")}
            </p>
          )}

          {formError && (
            <div role="alert" data-testid="group-form-error" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {formError}
            </div>
          )}

          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <button
              type="button"
              onClick={requestClose}
              className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
            >
              {t("deviceGroupsPage.cancel")}
            </button>
            <button
              type="submit"
              data-testid="group-form-submit"
              disabled={submitting || membershipUnavailable || partnerOnlyRefused || (mode === "create" && !isPartnerForm && fleet.needsOrgSelection)}
              aria-describedby={partnerOnlyRefused ? partnerRefusedId : undefined}
              className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {submitting
                ? mode === "create" ? t("deviceGroupsPage.creating") : t("deviceGroupsPage.saving")
                : mode === "create" ? t("deviceGroupsPage.createGroup2") : t("deviceGroupsPage.saveChanges")}
            </button>
          </div>
        </form>
        {/* After the form in DOM order so the Dialog's first focus lands on the
            first field; shown at the top right. */}
        <button
          type="button"
          onClick={requestClose}
          aria-label={t("common:actions.close")}
          className="absolute right-0 top-0 rounded-md p-2 text-muted-foreground transition hover:bg-muted"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </Dialog>
    {discardDialog}
    <ReviewChangeConfirm
      changes={open ? reviewPrompt?.changes ?? null : null}
      changedAgain={reviewPrompt?.again}
      savedGroup={{ id: group?.id ?? "", name: form.name.trim(), partnerWide: isPartnerForm }}
      saving={submitting}
      onConfirm={(confirmations) => void save(confirmations)}
      onCancel={() => { if (!submitting) setReviewPrompt(null); }}
    />
    <ReviewRemovalOffer
      offer={open && removalOffer ? { groupId: removalOffer.groupId, count: removalOffer.count } : null}
      onDone={() => {
        const saved = removalOffer?.saved;
        setRemovalOffer(null);
        if (saved) onSaved(saved);
      }}
    />
    </>
  );
}
