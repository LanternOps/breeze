import type { ReactNode } from 'react';
import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';

/**
 * Sets a list's filter. In the user's own edit a row still being built is left
 * out of the link. `stored`: the filter comes from somewhere else (a group's
 * rule, a saved filter) and is taken whole, so one with any part that cannot be
 * read holds the list instead of opening the rest of it.
 */
export type SetListFilter = (next: FilterConditionGroup | null, opts?: { stored?: boolean }) => void;

/** The filter and search a bar shows, and how it changes them. */
export interface FilterBarState {
  filter: FilterConditionGroup | null;
  setFilter: SetListFilter;
  search: string;
  setSearch(next: string): void;
  /** Clears the filter and the search, and lets an unreadable link go. */
  clearFilters(): void;
  /** The link names a filter that cannot be read; the page loads nothing until it is cleared or edited. */
  unreadable: boolean;
  /** The link value that cannot be read, so Advanced can show what of it can and name what cannot. */
  unreadableFilter?: string;
  /**
   * Which list the filter is of, when one bar goes on to another list, as a list
   * does whose organization changes. What was started on one is dropped on the next.
   */
  listKey?: string;
}

/**
 * Whether the page's endpoint can be asked for a whole filter group. `path` is
 * the position of the refused condition or group (`[1, 0]`: the first
 * condition of the second entry); `[]` is the group itself. `reason` is
 * translated text.
 */
export type FilterSupport =
  | { ok: true }
  | { ok: false; unsupported: Array<{ path: number[]; reason: string }> };

export type FilterSupports = (group: FilterConditionGroup) => FilterSupport;

/** For a list that sends the whole filter as it is, to an endpoint that answers with an error for what it cannot read. */
export const supportsAnyFilter: FilterSupports = () => ({ ok: true });

/** A one-click condition. One per field at a time: another value of the same field replaces it. */
export interface QuickFilter {
  id: string;
  label: string;
  /** Rows it would leave; drawn also when 0. */
  count?: number;
  condition: FilterCondition;
  /** What the count counts, as the chip's tooltip. */
  title?: string;
  /** Set together with the chip, and removed with it: the chip is on while all of them hold. */
  requires?: readonly FilterCondition[];
  /** Ids of chips that turn off when this one turns on, and the other way round. */
  excludes?: readonly string[];
  /** What the condition reads as among the active filters, when its summary would not name it. */
  activeLabel?: string;
}

/** What the page's group menu is drawn with; the names are `DeviceGroupMenu`'s own props. */
export interface FilterGroupMenuProps {
  value: FilterConditionGroup | null;
  onApply: SetListFilter;
  onSaveAsGroup?(): void;
  ruleBlockedReason?: string;
  /** The link's filter cannot be read: `value` is null, which is not "no filter", so no default group applies. */
  unreadable?: boolean;
}

export interface PresetChip {
  label: string;
  /** Removes the page's filter: the chip then has a remove button in place of the lock. */
  onRemove?(): void;
  /** The page's `clearFilters` ends this filter too, so the bar offers Clear for it alone. */
  clearedWithFilters?: boolean;
  testId?: string;
}

export interface FilterBarGroups {
  /** Draws the group menu. The page gives it, so the bar holds no device code. */
  menu(props: FilterGroupMenuProps): ReactNode;
  onSaveAsGroup?(): void;
  /** Why the filter cannot be a group's rule. */
  ruleBlockedReason?: string;
  /** The page's own entry at the end of Add filter ("New group…"); `unavailable` says why it cannot be used now. */
  create?: { label: string; onSelect(): void; unavailable?: string };
}

/** Draws the page's own editor (operator and value) for a condition, such as a picker of names; undefined for the bar's own. */
export type ConditionEditorSlot = (
  field: FilterFieldDefinition,
  condition: FilterCondition,
  onChange: (next: FilterCondition) => void,
) => ReactNode | undefined;

export interface FilterBarProps {
  state: FilterBarState;
  /** Every field the bar offers. It reads no field catalog of its own. None, with neither `deviceFields` nor `groups`: no button to add one. */
  fields: FilterFieldDefinition[];
  /** Fields of the device a row belongs to, already named and categorized for this list. */
  deviceFields?: FilterFieldDefinition[];
  quickFilters?: readonly QuickFilter[];
  /**
   * Conditions the list starts with ("Open or in progress"). One in `state.filter` keeps its chip, which says so,
   * but is no filter of the person's: it is not counted, and there is nothing to clear for it alone. The page's
   * `clearFilters` goes back to them. An `ObjectList` takes the same ones for its empty text.
   */
  impliedConditions?: readonly FilterCondition[];
  /** Fields the list pins: never offered. */
  hiddenFields?: readonly string[];
  /** Asked before a field, operator or value is offered; a condition it refuses is shown marked, with the reason. */
  supports?: FilterSupports;
  /** What the search looks in ("Search alerts by title"), or false for a list with no search. */
  search?: {
    scope: string;
    /** False: the list waits after the last key itself (`ObjectList` does), so the bar hands on each key at once. */
    wait?: boolean;
    /** The most characters the server searches by. */
    maxLength?: number;
  } | false;
  /** The Groups control, for a list that takes device conditions. Absent: no Groups. */
  groups?: FilterBarGroups;
  /** False: the endpoint takes one flat list of conditions, so Advanced is not offered. */
  advanced?: boolean;
  /** A filter the page fixes: the first chip of the active row, which cannot be removed. */
  presetChip?: PresetChip;
  conditionEditor?: ConditionEditorSlot;
  /** What a condition reads as, when its value is an id only the page can name; undefined for the bar's own text. */
  describe?: (field: FilterFieldDefinition, condition: FilterCondition) => string | undefined;
  /** Drawn under a condition's value, such as how many rows it would leave. */
  valueFooter?: (field: FilterFieldDefinition, condition: FilterCondition) => ReactNode;
  /** Drawn under the rows of Advanced, for the whole filter. */
  filterFooter?: (filter: FilterConditionGroup | null) => ReactNode;
  /** Called when Add filter or Advanced opens: a page that reads names for the fields only then reads them now. */
  onFieldsOpen?(): void;
  /** Controls of the page's own at the end of the bar. */
  end?: ReactNode;
  /** In a narrow window `end` is in the drawer with the filters, not in the bar. `on`: how many of its controls are on, for the number on the Filters button. */
  foldEnd?: { on: number };
  testId: string;
  /** Test ids a page had for a part before it used this bar; undefined keeps `<testId>-<part>`. */
  testIds?: (part: string) => string | undefined;
}
