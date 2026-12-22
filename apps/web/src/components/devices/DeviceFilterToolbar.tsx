// DeviceFilterToolbar — the single, unified filter surface for the Devices
// page, in the chip-centric model. EVERY structured filter is an editable chip
// living in one server-resolved FilterConditionGroup; the only standing inline
// control is the device Search box.
//
// Layout (one control row):
//   🔍 Search · quick-preset chips · More ▾ (add any chip type) · Advanced ▾
// Then an active editable-chip row (shown when the group has chips), each chip
// click-to-edit (operator/value popover) and ✕-to-remove, with a Clear that
// resets the group to null AND clears search.
//
// State routing:
//  - search → listFilters.search (instant client filter, owned by DevicesPage,
//    consumed by DeviceList).
//  - everything else → the FilterConditionGroup (`value`/`onChange`), resolved
//    server-side upstream via useAdvancedFilterIds. Status/OS/Role/Org/Site/
//    Group are NO LONGER inline client state — they are group conditions/chips.
import { useCallback, useEffect, useRef, useState } from "react";
import { Search, Check, ChevronLeft, ChevronRight, Plus, SlidersHorizontal } from "lucide-react";
import type { SetListFilter } from '../shared/filter/types';
import type { FilterCondition, FilterConditionGroup } from "@breeze/shared";
import { type NamedRef } from "./FilterValueEditor";
import { FilterSentenceBuilder } from "./FilterSentenceBuilder";
import { FilterAddDropdown } from "./FilterAddDropdown";
import { NO_VALUE_OPERATORS } from "./filterMigration";
import { Chip, defaultConditionForField } from "./FilterChipBar";
import { useSyncCustomFilterFields } from "./customFilterFieldsSync";
import { useFilterFieldLookup, type FilterFieldLookup } from "./pageFilterFields";
import { QUICK_ADD_CHIPS } from "./QuickAddChips";
import { DeviceGroupMenu } from "./DeviceGroupMenu";
import { DeviceGroupFormDialog } from "./DeviceGroupFormDialog";
import { groupReference, referencedGroupId } from "./deviceGroupMenuData";
import { useListOptionsOrgId } from "./listOptionsOrg";
import { activeListStateNotSaved, notSavedLabel } from "./listStateNotSaved";
import type { DeviceClassFilter } from "./deviceClassFilter";
import type { ListFilters } from "./deviceListFilters";
import { useTranslation } from "react-i18next";
import "../../lib/i18n";
import { usePermissions } from "../../lib/permissions";
import { formatNumber } from "../../lib/i18n/format";

type Org = { id: string; name: string };
type Site = { id: string; name: string };
type Group = {
  id: string;
  name: string;
  type: "static" | "dynamic";
  deviceCount: number;
};

export interface DeviceFilterToolbarProps {
  // The server-resolved group (quick chips + More-added chips + Advanced drawer).
  value: FilterConditionGroup | null;
  onChange: SetListFilter;
  // Instant client-side filter (device search only), owned by DevicesPage and
  // shared with DeviceList.
  listFilters: ListFilters;
  onListFiltersChange: (next: ListFilters) => void;
  orgs?: Org[];
  sites?: Site[];
  groups?: Group[];
  softwareOptions?: string[];
  onSoftwareSearch?: (q: string) => void;
  // The list's device class segment, for Save as group's "not saved" list.
  deviceClass?: DeviceClassFilter;
  // Field keys the Add filter picker leaves out (an org-pinned list: orgId).
  hiddenFields?: readonly string[];
  // The link's filter cannot be read: `value` is null, but the default group must not replace it.
  unreadable?: boolean;
  // The page's own one-click filters, in place of the standard set.
  quickFilters?: readonly QuickFilter[];
}

/** A one-click filter a page draws in the bar, in place of the standard chips. */
export interface QuickFilter {
  id: string;
  /** Already translated. */
  label: string;
  /** How many devices it matches, when the page knows. */
  count?: number;
  condition: FilterCondition;
  /**
   * Conditions the chip applies with `condition` and clears with it: the chip
   * is on only while all of them hold ("Key missing" is no escrowed key on an
   * encrypted or partially encrypted device that is not Linux). An `equals` or
   * `in` sets its field's values, as the field's own chips do; any other
   * condition is added and removed as itself.
   */
  requires?: readonly FilterCondition[];
  /**
   * What the condition's chip in the active row reads while it is applied
   * (already translated), when the field's summary would not name it: an
   * "is empty" reading reads as the page's word for it ("Firewall is Unknown",
   * not "Firewall is null", #14388). Not used with `requires`.
   */
  activeLabel?: string;
  /**
   * Ids of chips this one is exclusive with, on any field: turning either on
   * turns the other off ("Not reported" and a reading's own chip would AND to
   * no device, #14436). Either side may name the other.
   */
  excludes?: readonly string[];
}

/**
 * Whether a condition built for a field just added says anything yet: an
 * empty text, an empty list or a software version without a name does not,
 * and applying it would filter on nothing (#14049).
 */
export function conditionHasValue(cond: FilterCondition): boolean {
  // An operator that takes no value says everything it needs to (#14308).
  if (NO_VALUE_OPERATORS.includes(cond.operator)) return true;
  const { value } = cond;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object" && "name" in value) {
    return typeof value.name === "string" && value.name.trim().length > 0;
  }
  return true;
}

type GroupDialogState = {
  initialFilter: FilterConditionGroup | null;
  notSaved: string[];
};

const EMPTY_GROUP: FilterConditionGroup = { operator: "AND", conditions: [] };

function chipMatches(c: FilterCondition, target: FilterCondition): boolean {
  return (
    c.field === target.field &&
    c.operator === target.operator &&
    JSON.stringify(c.value) === JSON.stringify(target.value)
  );
}

function groupHasCondition(
  group: FilterConditionGroup | null,
  target: FilterCondition,
): boolean {
  if (!group) return false;
  for (const c of group.conditions) {
    if ("conditions" in c) continue;
    if (chipMatches(c, target)) return true;
  }
  return false;
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// The values currently selected for `field` via `equals`/`in` conditions. Two
// `equals` on the same field would AND to empty (a device can't be both online
// AND offline), so we model multi-select as ONE condition — OR within a field,
// AND across fields. This reads them back out for toggling/active state.
function fieldEqualsValues(
  group: FilterConditionGroup | null,
  field: string,
): unknown[] {
  const vals: unknown[] = [];
  for (const c of group?.conditions ?? []) {
    if ("conditions" in c) continue;
    if (c.field !== field) continue;
    if (c.operator === "equals") vals.push(c.value);
    else if (c.operator === "in" && Array.isArray(c.value))
      vals.push(...c.value);
  }
  return vals;
}

// Replace every equals/in condition on `field` with one normalized condition for
// `values` (none → drop the field; 1 → `equals`; >1 → `in`). The merged chip
// takes the slot of the first replaced condition so chip order stays stable;
// other fields and non-equals/in conditions on this field are left untouched.
function setFieldEqualsValues(
  group: FilterConditionGroup | null,
  field: string,
  values: unknown[],
): FilterConditionGroup | null {
  const base = group ?? EMPTY_GROUP;
  const merged: FilterCondition | null =
    values.length === 0
      ? null
      : values.length === 1
        ? ({ field, operator: "equals", value: values[0] } as FilterCondition)
        : ({ field, operator: "in", value: values } as FilterCondition);
  let placed = false;
  const next: FilterConditionGroup["conditions"] = [];
  for (const c of base.conditions) {
    const isTargetEnum =
      !("conditions" in c) &&
      c.field === field &&
      (c.operator === "equals" || c.operator === "in");
    if (isTargetEnum) {
      if (merged && !placed) {
        next.push(merged);
        placed = true;
      }
      continue;
    }
    next.push(c);
  }
  if (merged && !placed) next.push(merged);
  return next.length === 0 ? null : { operator: "AND", conditions: next };
}

// Top-level chip conditions, with their absolute index in group.conditions so
// edit/remove can target the right element even when nested groups (which only
// the Advanced drawer can create) are interleaved.
/** The group with `cond` set (on) or cleared (off), the way its chip sets it. */
function withPreset(
  group: FilterConditionGroup | null,
  cond: FilterCondition,
  on: boolean,
): FilterConditionGroup | null {
  if (cond.operator === "equals" || cond.operator === "in") {
    const values = cond.operator === "in" && Array.isArray(cond.value) ? cond.value : [cond.value];
    return setFieldEqualsValues(group, cond.field, on ? values : []);
  }
  const base = group ?? EMPTY_GROUP;
  const rest = base.conditions.filter((c) => "conditions" in c || !chipMatches(c, cond));
  const next = on ? [...rest, cond] : rest;
  return next.length === 0 ? null : { operator: "AND", conditions: next };
}

function topLevelConditions(
  group: FilterConditionGroup | null,
): Array<{ condition: FilterCondition; index: number }> {
  if (!group) return [];
  const out: Array<{ condition: FilterCondition; index: number }> = [];
  group.conditions.forEach((c, index) => {
    if (!("conditions" in c)) out.push({ condition: c, index });
  });
  return out;
}

// A value that actually constrains the query — blank text / empty array are
// "incomplete" (a half-built Advanced-drawer row) and must NOT trigger merging,
// or the drawer can't hold two in-progress rows on the same default field.
function isConcrete(v: unknown): boolean {
  if (v === "" || v === null || v === undefined) return false;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

// Collapse same-field `equals`/`in` conditions at the top level of an AND group
// into ONE `in` condition (OR within a field). This is the single chokepoint
// that makes a self-contradictory status filter (status=online AND
// status=offline → always empty) structurally impossible, no matter which entry
// point produced it: presets, the More picker, the chip editor, or the Advanced
// drawer. Only fires for a field that has TWO OR MORE concrete equals/in values
// — so a power user can still add blank/in-progress rows in the Advanced drawer,
// and range filters (gt/lt, different operators) are never touched. OR / nested
// groups (operator !== 'AND') are left untouched so a deliberately-built
// advanced sentence keeps its meaning.
function normalizeGroup(
  group: FilterConditionGroup | null,
  pageField: FilterFieldLookup["pageField"],
): FilterConditionGroup | null {
  if (!group || group.operator !== "AND") return group;
  const concreteCount = new Map<string, number>();
  for (const c of group.conditions) {
    if ("conditions" in c) continue;
    if (
      (c.operator === "equals" || c.operator === "in") &&
      isConcrete(c.value)
    ) {
      concreteCount.set(c.field, (concreteCount.get(c.field) ?? 0) + 1);
    }
  }
  let acc: FilterConditionGroup | null = group;
  for (const [field, count] of concreteCount) {
    if (count < 2) continue; // single value (plus any blank rows) → leave as-is
    // A page's own field that takes no `in` (a count, a yes/no) cannot be merged into one.
    const own = pageField(field);
    if (own && !own.operators.includes("in")) continue;
    const vals: unknown[] = [];
    for (const v of fieldEqualsValues(acc, field)) {
      if (isConcrete(v) && !vals.some((x) => sameValue(x, v))) vals.push(v);
    }
    acc = setFieldEqualsValues(acc, field, vals);
  }
  return acc;
}

export function DeviceFilterToolbar({
  value,
  onChange: rawOnChange,
  listFilters,
  onListFiltersChange,
  orgs = [],
  sites = [],
  groups: pageGroups = [],
  softwareOptions,
  onSoftwareSearch,
  deviceClass,
  hiddenFields,
  quickFilters,
  unreadable,
}: DeviceFilterToolbarProps) {
  const { t } = useTranslation("devices");
  const fieldLookup = useFilterFieldLookup();
  const usesPageFields = fieldLookup.usesPageFields(value);
  // Save as group and New group (#13184 W3b): the shared group dialog, opened
  // in place with the list's filter. Mounted only while open, so each opening
  // starts from the list as it is then.
  const [groupDialog, setGroupDialog] = useState<GroupDialogState | null>(null);
  // A list pinned to an organization other than the switcher's creates the
  // group there (#14310); null leaves the owner to the dialog, as before.
  const listOrgId = useListOptionsOrgId();
  const [groupsReloadKey, setGroupsReloadKey] = useState(0);
  // A group created here is missing from the page's list until it reloads;
  // the chips name it from here meanwhile (#13568).
  const [createdGroups, setCreatedGroups] = useState<Array<{ id: string; name: string }>>([]);
  const groups = [...pageGroups, ...createdGroups.filter((g) => !pageGroups.some((p) => p.id === g.id))];
  // Creating a group needs devices.write, as the group routes check.
  const canCreateGroup = usePermissions().can("devices", "write");
  // #6594 — this toolbar, not <FilterChipBar>, is the surface actually
  // mounted on /devices (it composes Chip/FilterSentenceBuilder/
  // FilterAddDropdown directly). The sync must run here for custom.<key>
  // fields to be selectable and chip labels to resolve on the real page.
  useSyncCustomFilterFields();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // A field just added whose condition has no value yet: drawn with its
  // editor open, applied when the editor closes with a value, dropped without.
  const [draft, setDraft] = useState<FilterCondition | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  // Scroll-edge state for the chip row: with the scrollbar hidden, a right/left
  // gradient is the only cue that more chips exist off-screen. Recomputed on
  // scroll + resize.
  const chipsRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  // Scroll the strip by most of its visible width so the last partly-clipped
  // chip lands fully in view; `updateEdges` runs on the resulting scroll event.
  const scrollChips = useCallback((direction: -1 | 1) => {
    const el = chipsRef.current;
    if (!el) return;
    el.scrollBy({ left: direction * Math.max(80, el.clientWidth * 0.8), behavior: "smooth" });
  }, []);
  const updateEdges = useCallback(() => {
    const el = chipsRef.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdges((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right },
    );
  }, []);
  useEffect(() => {
    updateEdges();
    const el = chipsRef.current;
    if (!el) return;
    el.addEventListener("scroll", updateEdges, { passive: true });
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(updateEdges);
      ro.observe(el);
    }
    window.addEventListener("resize", updateEdges);
    return () => {
      el.removeEventListener("scroll", updateEdges);
      ro?.disconnect();
      window.removeEventListener("resize", updateEdges);
    };
  }, [updateEdges]);

  // Every group mutation flows through here so the merge invariant holds for all
  // entry points (preset toggle already produces merged output; chip edit and
  // the Advanced drawer would not without this).
  const onChange = (next: FilterConditionGroup | null) =>
    rawOnChange(normalizeGroup(next, fieldLookup.pageField));

  const patch = (next: Partial<ListFilters>) =>
    onListFiltersChange({ ...listFilters, ...next });

  // --- GROUP helpers (all structured filters live here) ---
  const addCondition = (cond: FilterCondition) => {
    // An `equals` value is single-select per field: a device has exactly one
    // status / OS / role, so picking a value REPLACES any existing value for
    // that field (mirrors the old single-select dropdowns). This also makes a
    // contradictory status=online AND status=offline impossible by construction.
    if (cond.operator === "equals") {
      onChange(setFieldEqualsValues(value, cond.field, [cond.value]));
      return;
    }
    const base = value ?? EMPTY_GROUP;
    onChange({ operator: "AND", conditions: [...base.conditions, cond] });
  };
  const removeConditionAt = (index: number) => {
    if (!value) return;
    const next = value.conditions.filter((_, i) => i !== index);
    onChange(next.length === 0 ? null : { operator: "AND", conditions: next });
  };
  const updateConditionAt = (index: number, cond: FilterCondition) => {
    if (!value) return;
    const next = value.conditions.map((c, i) => (i === index ? cond : c));
    onChange({ operator: "AND", conditions: next });
  };
  const toggleCondition = (cond: FilterCondition) => {
    if (groupHasCondition(value, cond)) {
      const idx = value!.conditions.findIndex(
        (c) => !("conditions" in c) && chipMatches(c, cond),
      );
      if (idx !== -1) removeConditionAt(idx);
    } else {
      addCondition(cond);
    }
  };

  // A preset is active when its value is currently selected for the field
  // (stored as `equals`, or part of an `in` built in the Advanced drawer).
  // Non-equals presets (greaterThan / isEmpty / boolean) match exactly.
  const presetActive = (cond: FilterCondition): boolean =>
    cond.operator === "equals"
      ? fieldEqualsValues(value, cond.field).some((v) =>
          sameValue(v, cond.value),
        )
      : groupHasCondition(value, cond);

  // `equals` presets are single-select within their field: clicking Offline
  // while Online is active SWITCHES to Offline (online/offline are mutually
  // exclusive, like the old status dropdown). Clicking the already-active value
  // clears it. Other operators (greaterThan / isEmpty / boolean) toggle on/off.
  const togglePreset = (cond: FilterCondition) => {
    if (cond.operator !== "equals") {
      toggleCondition(cond);
      return;
    }
    const current = fieldEqualsValues(value, cond.field);
    const isSoleActive =
      current.length === 1 && sameValue(current[0], cond.value);
    commit(
      setFieldEqualsValues(value, cond.field, isSoleActive ? [] : [cond.value]),
    );
  };

  // A chip that requires further conditions is on while all of them hold, and
  // sets or clears them together.
  const chipActive = (chip: { condition: FilterCondition; requires?: readonly FilterCondition[] }): boolean =>
    presetActive(chip.condition) && (chip.requires ?? []).every(presetActive);
  const activeIn = (group: FilterConditionGroup | null, cond: FilterCondition): boolean =>
    cond.operator === "equals"
      ? fieldEqualsValues(group, cond.field).some((v) => sameValue(v, cond.value))
      : groupHasCondition(group, cond);
  // A chip with `requires` owns those conditions while it is on. When a click
  // turns such a chip off by replacing its own condition (Key missing -> Key
  // escrowed share a field), its requires would be left behind and keep
  // narrowing the list; they go with it, unless another chip still on holds the
  // same condition. A hand-built condition equal to a chip's own requires is
  // indistinguishable from the chip's and goes the same way.
  const commit = (next: FilterConditionGroup | null) => {
    const was = quickChips.filter((chip) => chip.requires?.length && chipActive(chip));
    const dropped = was.filter((chip) => !activeIn(next, chip.condition) || !(chip.requires ?? []).every((c) => activeIn(next, c)));
    if (dropped.length === 0) {
      onChange(next);
      return;
    }
    const stillOn = quickChips.filter((chip) => !dropped.includes(chip) && [chip.condition, ...(chip.requires ?? [])].every((c) => activeIn(next, c)));
    const kept = (cond: FilterCondition) => stillOn.some((chip) => [chip.condition, ...(chip.requires ?? [])].some((c) => c.field === cond.field && c.operator === cond.operator && sameValue(c.value, cond.value)));
    onChange(dropped.flatMap((chip) => [...(chip.requires ?? [])]).filter((cond) => !kept(cond)).reduce<FilterConditionGroup | null>((group, cond) => withPreset(group, cond, false), next));
  };
  const toggleChip = (chip: { id: string; condition: FilterCondition; requires?: readonly FilterCondition[]; excludes?: readonly string[] }) => {
    if (!chipActive(chip)) {
      const exclusive = quickChips.filter((other) =>
        other.id !== chip.id && (chip.excludes?.includes(other.id) || other.excludes?.includes(chip.id)) && chipActive(other));
      if (exclusive.length > 0) {
        const cleared = exclusive.reduce(
          (group, other) => [other.condition, ...(other.requires ?? [])].reduce((g, cond) => withPreset(g, cond, false), group),
          value,
        );
        commit([chip.condition, ...(chip.requires ?? [])].reduce((group, cond) => withPreset(group, cond, true), cleared));
        return;
      }
    }
    if (!chip.requires?.length) {
      // Chips on one field are one choice: turning one on clears the others,
      // whatever their operator (Firewall's Enabled, Disabled and Unknown would
      // otherwise AND to no device, #14388). Same-field `equals` chips already
      // replace each other through the field's values.
      if (!chipActive(chip)) {
        const rivals = quickChips.filter((other) =>
          other !== chip && !other.requires?.length && other.condition.field === chip.condition.field
          && other.condition.operator !== chip.condition.operator && chipActive(other));
        if (rivals.length > 0) {
          const cleared = rivals.reduce((group, other) => withPreset(group, other.condition, false), value);
          commit(withPreset(cleared, chip.condition, true));
          return;
        }
      }
      togglePreset(chip.condition);
      return;
    }
    const on = !chipActive(chip);
    commit([chip.condition, ...chip.requires].reduce((group, cond) => withPreset(group, cond, on), value));
  };

  const quickChips: Array<{ id: string; label: string; condition: FilterCondition; requires?: readonly FilterCondition[]; excludes?: readonly string[] }> = quickFilters
    ? quickFilters.map(({ id, label, count, condition, requires, excludes }) => ({
        id,
        condition,
        requires,
        excludes,
        label: count === undefined ? label : `${label} (${formatNumber(count)})`,
      }))
    : QUICK_ADD_CHIPS
        // A field the list hides (one its preset pins) offers no standard chip either (#14316).
        .filter((chip) => !hiddenFields?.includes(chip.condition.field))
        .map((chip) => ({ id: chip.id, condition: chip.condition, label: t(/* i18n-dynamic */ chip.translationKey) }));

  const activeConditions = topLevelConditions(value);
  const activeLabelFor = (condition: FilterCondition): string | undefined =>
    quickFilters?.find((qf) => qf.activeLabel && !qf.requires?.length && chipMatches(condition, qf.condition))?.activeLabel;
  const hasSearch = listFilters.search.trim().length > 0;
  const hasChips = activeConditions.length > 0;
  const hasAnyActive = hasChips || hasSearch;

  const clearAll = () => {
    onListFiltersChange({ ...listFilters, search: "" });
    onChange(null);
  };

  // A list that shows a group by reference starts New group empty: its filter
  // as a rule would be "in that group", a copy of the group that drifts from it.
  // (Save as group is unavailable in that state.)
  const openGroupDialog = () =>
    setGroupDialog({
      initialFilter: value && value.conditions.length > 0 && referencedGroupId(value) === null && !usesPageFields ? value : null,
      notSaved: activeListStateNotSaved({ listFilters, deviceClass, hash: window.location.hash })
        .map((key) => notSavedLabel(t, key)),
    });

  // The list switches to the new group by reference, the same set every
  // feature that targets the group sees.
  const handleGroupSaved = (group: { id: string; name: string }) => {
    setGroupDialog(null);
    setCreatedGroups((prev) => [...prev, group]);
    setGroupsReloadKey((key) => key + 1);
    rawOnChange(groupReference(group.id));
  };

  return (
    <div data-testid="device-filter-toolbar" className="flex min-w-0 flex-col gap-2">
      {/* Unified filter bar — one surface holding the live device search, the
          quick-preset chips, and the "+ Add filter" picker. The bar itself owns
          the border + focus ring; everything inside is borderless/chip-light so
          the controls read as one cohesive tool, not three stacked widgets. */}
      {/* Stacked on phones (search / chips / controls, each full width so the
          chip strip keeps a real scroll port), one row from `sm` up. Only
          ubiquitous responsive utilities here on purpose: Astro's client
          router keeps the previous page's inline dev stylesheet on Back, and a
          variant that exists nowhere else can be missing from that copy. */}
      <div className="flex flex-col gap-2 rounded-lg border bg-background px-2 py-1.5 transition focus-within:ring-2 focus-within:ring-ring sm:flex-row sm:items-center">
        {/* Device search — borderless, blends into the bar (the one live filter).
            Narrower below xl so the quick chips keep room for three (#14316). */}
        <div className="flex shrink-0 items-center gap-2 sm:w-44 xl:w-56">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
          <input
            type="text"
            placeholder={t("deviceFilterToolbar.searchDevices")}
            aria-label={t("deviceFilterToolbar.searchDevices")}
            value={listFilters.search}
            onChange={(e) => patch({ search: e.target.value })}
            data-testid="device-filter-search"
            className="w-full appearance-none border-0 bg-transparent p-0 text-sm placeholder:text-muted-foreground focus:outline-hidden focus:ring-0"
          />
        </div>

        {/* Divider between the live search and the chip controls. */}
        <div className="hidden h-5 w-px shrink-0 bg-border sm:block" aria-hidden="true" />

        {/* Quick-preset chips — scroll horizontally if they outgrow the row.
            The scrollbar is hidden, so left/right gradient fades are the cue
            that more chips exist off-screen. */}
        <div className="relative flex min-w-0 flex-1 items-center">
          <div
            ref={chipsRef}
            data-testid="quick-add-chips"
            className="no-scrollbar flex w-full items-center gap-1.5 overflow-x-auto"
            role="group"
            aria-label={t("deviceFilterToolbar.quickFilters")}
          >
            {quickChips.map((chip) => {
              const active = chipActive(chip);
              return (
                <button
                  type="button"
                  key={chip.id}
                  data-testid={`quick-add-${chip.id}`}
                  aria-pressed={active}
                  onClick={() => toggleChip(chip)}
                  className={`inline-flex min-h-6 shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-xs transition-colors ${
                    active
                      ? "border-primary bg-primary text-primary-foreground hover:bg-primary/90"
                      : "hover:bg-muted"
                  }`}
                >
                  {active && <Check className="h-3 w-3" />}
                  {chip.label}
                </button>
              );
            })}
          </div>
          {/* Clipped edges get a fade AND an explicit scroll button: the fade
              alone was the only cue that more chips existed (#9037). */}
          {edges.left && (
            <>
              <div
                className="pointer-events-none absolute inset-y-0 left-0 w-10 bg-linear-to-r from-background to-transparent"
                aria-hidden="true"
              />
              <button
                type="button"
                data-testid="quick-chips-scroll-left"
                aria-label={t("deviceFilterToolbar.scrollChipsLeft")}
                onClick={() => scrollChips(-1)}
                className="absolute left-0 flex h-6 w-6 items-center justify-center rounded-full border bg-background shadow-sm hover:bg-muted"
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </>
          )}
          {edges.right && (
            <>
              <div
                className="pointer-events-none absolute inset-y-0 right-0 w-10 bg-linear-to-l from-background to-transparent"
                aria-hidden="true"
              />
              <button
                type="button"
                data-testid="quick-chips-scroll-right"
                aria-label={t("deviceFilterToolbar.scrollChipsRight")}
                onClick={() => scrollChips(1)}
                className="absolute right-0 flex h-6 w-6 items-center justify-center rounded-full border bg-background shadow-sm hover:bg-muted"
              >
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </>
          )}
        </div>

        {/* + Add filter — the field-type picker, chip-styled so it reads as part
            of the chip row. Kept OUTSIDE the scroll group so its dropdown isn't
            clipped, and so it stays pinned/reachable as presets scroll. */}
        <div className="flex shrink-0 items-center gap-2">
          <FilterAddDropdown
            align="right"
            onCreateGroup={canCreateGroup ? openGroupDialog : undefined}
            hiddenFields={hiddenFields}
            onSelect={(field) => {
              const cond = defaultConditionForField(field);
              if (conditionHasValue(cond)) addCondition(cond);
              else setDraft(cond);
            }}
            renderTrigger={({ open, toggle }) => (
              <button
                type="button"
                data-testid="filter-more-button"
                aria-haspopup="true"
                aria-expanded={open}
                onClick={toggle}
                className={`inline-flex shrink-0 items-center gap-1 rounded-full border border-dashed px-2.5 py-0.5 text-xs transition-colors hover:border-solid hover:bg-muted hover:text-foreground ${
                  open
                    ? "border-solid bg-muted text-foreground"
                    : "text-muted-foreground"
                }`}
              >
                <Plus className="h-3 w-3" />
                {t("deviceFilterToolbar.addFilter")}{" "}
              </button>
            )}
          />

          {/* Groups — choose a device group (by reference), edit its rule, or
              save the filter as a group (#13184 W3b). Its own ghost menu so
              recall stays separate from building chips. */}
          <DeviceGroupMenu
            value={value}
            // Raw, not `onChange`: the menu applies stored objects (a group
            // reference, a group's rule, a saved filter) and the chip merge in
            // `normalizeGroup` would change what a stored rule matches.
            onApply={rawOnChange}
            onSaveAsGroup={canCreateGroup ? openGroupDialog : undefined}
            ruleBlockedReason={usesPageFields ? t("deviceGroupMenu.saveAsGroupPageFields") : undefined}
            unreadable={unreadable}
            reloadKey={groupsReloadKey}
          />

          {/* Advanced — de-emphasized ghost toggle; opens the boolean sentence
              builder for power users. */}
          <button
            type="button"
            data-testid="filter-advanced-toggle"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((o) => !o)}
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium transition-colors ${
              advancedOpen
                ? "bg-muted text-foreground"
                : "text-muted-foreground hover:bg-muted hover:text-foreground"
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            {t("deviceFilterToolbar.advanced")}{" "}
          </button>
        </div>
      </div>

      {/* Active editable-chip row — only when the group has chips or a field is being added. */}
      {(hasChips || draft) && (
        <div
          data-testid="active-filter-chips"
          className="flex flex-wrap items-center gap-2"
        >
          {activeConditions.map(({ condition, index }) => (
            <Chip
              key={index}
              condition={condition}
              label={activeLabelFor(condition)}
              onChange={(next) => updateConditionAt(index, next)}
              onRemove={() => removeConditionAt(index)}
              orgs={orgs as NamedRef[]}
              sites={sites as NamedRef[]}
              groups={groups as NamedRef[]}
              softwareOptions={softwareOptions}
              onSoftwareSearch={onSoftwareSearch}
            />
          ))}
          {draft && (
            <Chip
              key={`draft-${draft.field}`}
              condition={draft}
              defaultOpen
              onChange={setDraft}
              onRemove={() => setDraft(null)}
              onClose={() => {
                const pending = draftRef.current;
                setDraft(null);
                if (pending && conditionHasValue(pending)) addCondition(pending);
              }}
              orgs={orgs as NamedRef[]}
              sites={sites as NamedRef[]}
              groups={groups as NamedRef[]}
              softwareOptions={softwareOptions}
              onSoftwareSearch={onSoftwareSearch}
            />
          )}
          {hasAnyActive && (
            <button
              type="button"
              data-testid="filter-clear-all"
              onClick={clearAll}
              className="ml-auto text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              {t("deviceFilterToolbar.clear")}{" "}
            </button>
          )}
        </div>
      )}

      {/* Clear control when only a search filter is active (no chips). */}
      {!hasChips && hasSearch && (
        <div className="flex items-center">
          <button
            type="button"
            data-testid="filter-clear-all"
            onClick={clearAll}
            className="ml-auto text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            {t("deviceFilterToolbar.clear")}{" "}
          </button>
        </div>
      )}

      {/* Advanced drawer */}
      {advancedOpen && (
        <div className="rounded-md border bg-card p-2">
          <FilterSentenceBuilder
            value={value ?? EMPTY_GROUP}
            onChange={(g) => onChange(g.conditions.length === 0 ? null : g)}
            orgs={orgs as NamedRef[]}
            sites={sites as NamedRef[]}
            groups={groups as NamedRef[]}
            softwareOptions={softwareOptions}
            onSoftwareSearch={onSoftwareSearch}
            hiddenFields={hiddenFields}
          />
        </div>
      )}

      {groupDialog && (
        <DeviceGroupFormDialog
          open
          mode="create"
          initialFilter={groupDialog.initialFilter}
          notSaved={groupDialog.notSaved}
          ownerOrgId={listOrgId ?? undefined}
          sites={sites}
          onClose={() => setGroupDialog(null)}
          onSaved={handleGroupSaved}
        />
      )}
    </div>
  );
}
