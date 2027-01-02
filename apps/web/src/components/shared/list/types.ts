/**
 * Types of the shared list: the generic `ObjectList` core and the presets built
 * on it. See docs/superpowers/plans/web-ui/2026-12-11-shared-list-component.md, C4.
 */
import type { FilterSupports } from '../filter/types';
import type { LoadError } from '../states/loadError';
import type {
  DeviceListReviewTarget,
  DeviceRowClass,
  FilterConditionGroup,
  GroupAdmissionState,
  ListPageSize,
  ListPreferences,
} from '@breeze/shared';
import type { ReactNode } from 'react';

export type { ListPreferences };

export interface ListContext {
  scope: 'all' | 'org';
  orgId: string | null;
  permissions: ReadonlySet<string>;
}

export interface ListColumn<Row> {
  id: string; // stable; stored in preferences
  label: string; // i18n'd
  /** What the column says, in a sentence: behind a help mark at its header, and under its name in the column chooser. */
  hint?: string;
  cell: (row: Row) => ReactNode;
  sortKey?: string; // present only if the source can sort on it
  /** Set without `sortKey`: why the column cannot be sorted right now (shown on its header). */
  sortDisabledReason?: string;
  /** Set without `sortKey`: the list has one order, and it is by this column. Its header says so and has no button. */
  fixedOrder?: 'asc' | 'desc';
  defaultVisible?: boolean;
  locked?: boolean; // cannot be hidden
  available?: (ctx: ListContext) => boolean | { reason: string };
  card?: 'title' | 'subtitle' | 'field' | 'hidden'; // phone layout
  align?: 'left' | 'right';
  exportValue?: (row: Row) => string | number | null; // CSV
  /**
   * The projection value the server writes for this column in the device list's
   * CSV export (`POST /devices/query/export`, #14311): the cell's source,
   * `projections.<projection>.<field>`. A column of a shared device list with
   * neither this nor a standard device column id is left out of the file, and
   * the export says so.
   */
  exportProjection?: { projection: string; field: string };
  /** The heading the column chooser lists this column under while it is hidden (#15690). Absent: under "Hidden". */
  chooserGroup?: { id: string; label: string };
  testId?: string;
}

/**
 * How one drawn row is laid out beyond its cells (#14460): a group's left edge,
 * a lead before the content of its name, and a full-width line after it. The
 * table and the phone cards draw all three; absent fields draw nothing.
 */
export interface RowLayout {
  /** Draws the row with the group's left edge (a VM host and its guests). */
  grouped?: boolean;
  /** Drawn before the content of the row's name cell (a toggle, a nesting mark). */
  lead?: ReactNode;
  /**
   * A full-width line drawn after the row. In the table it takes the next row
   * index, so give one only in place of rows the page leaves out (a "3 hidden"
   * line), never as an extra row. It is outside the rows' arrow-key navigation:
   * a control in it keeps its own tab stop.
   */
  after?: ReactNode;
}

/** One row of a page as `ObjectList`'s `arrangeRows` draws it. */
export interface ArrangedRow<Row> extends RowLayout {
  row: Row;
}

/** What the list source is asked for, before it is turned into a server query. */
export interface ListQueryState {
  filter: FilterConditionGroup | null;
  search: string;
  sort: { key: string; dir: 'asc' | 'desc' } | null; // null = the source's natural order
  page: number; // 1-based
  pageSize: ListPageSize;
  cls?: string;
  groupIds?: string[]; // group scope
  columns?: string[]; // visible column ids, so a source can ask for optional fields
  includeTotal?: boolean; // false while the core reuses the last total
}

export interface Page<Row> {
  rows: Row[];
  total: number | null;
  classCounts?: Record<string, number>;
}

/**
 * What a server source rejects with, so the list can pick its state. The
 * shared `LoadError` (`shared/states/loadError.ts`) is taken as well.
 */
export interface ListLoadError {
  kind: 'forbidden' | 'timeout' | 'invalid' | 'network';
  message: string;
  /**
   * Set with `invalid` when the server named the query's sort as what it
   * refused: the list then falls back to its default order once instead of
   * showing the error.
   */
  refused?: 'sort';
}

interface ListSourceBase {
  /**
   * Whether the source can apply this filter (`supportsAnyFilter` for one that
   * takes them all). One it refuses is never applied without the refused part:
   * the list holds, with no request and no rows, until the filter is changed.
   * Absent: the source takes no filter, so any filter in a link holds the list.
   */
  supports?: FilterSupports;
}

export type ListSource<Row, Q> =
  | (ListSourceBase & {
      kind: 'server';
      toServerQuery(state: ListQueryState): Q;
      load(q: Q, signal: AbortSignal): Promise<Page<Row>>;
    })
  | (ListSourceBase & {
      kind: 'static';
      /** Every row: the list sorts and pages them in the browser. */
      rows: Row[];
      /** True when the page holds every row on purpose (its read has no pages): no warning in development for a long source. */
      whole?: boolean;
      /**
       * Whether a row is in the list for this state: its filter, search and
       * class. The list leaves the others out, counts and pages what is left,
       * and unticks a row that stops matching. Needed for the source to take a
       * filter at all; without it the page narrows `rows` itself.
       */
      matches?(row: Row, state: ListQueryState): boolean;
      /** The page is fetching the rows. With no rows yet the list shows its loading state; otherwise it dims them. */
      loading?: boolean;
      /** The page's fetch failed: the list shows the error with Retry, which calls `onRetry`. */
      error?: ListLoadError | LoadError | null;
      /**
       * Reading `rows` again failed: they stay, and the list says above them that
       * they may be old, with Retry. After a refusal it shows that in their place.
       */
      staleError?: ListLoadError | LoadError | null;
      /** Return the read's promise, and the Retry above old rows takes no second press until it settles. */
      onRetry?(): unknown;
    });

/** The facts actions gate on, kept for a ticked row after its page is gone. */
export interface RowFacts {
  class: DeviceRowClass;
  status: string;
  /** The end of the maintenance lease: while it runs the device is in maintenance whatever `status` says. */
  maintenanceUntil?: string | null;
  orgId: string;
  siteId: string | null;
  decommissioned: boolean;
  /** A list reviewing a device group: the row's state in the review list, and the group revision it was read at. */
  admission?: { state: GroupAdmissionState | null; groupRevision: number | null };
}

/** `query` is the effective server query, captured when "all matching" was chosen. */
export type Selection<Q> =
  | { mode: 'ids'; rows: Map<string, RowFacts> }
  | { mode: 'matching'; query: Q; excluded: Set<string>; total: number };

export type ActionTargets<Q> =
  | { mode: 'ids'; ids: string[]; facts: RowFacts[] }
  | { mode: 'matching'; query: Q; excluded: string[] };

/**
 * The ticks an action was run on, for when its answer comes, which can be long
 * after `run` (a question, an Undo). Without a call every tick stays.
 */
export interface RowTicks<Q> {
  /** `done` lose their tick, on whatever page. How many of `refusedIds` are ticked still; 0 once the list is gone. */
  finish(done: SettledRows<Q>, refusedIds?: readonly string[]): number;
}

export interface ObjectAction<Row, Q> {
  id: string;
  label: string;
  /** The name on the menu of this one row, where it differs from `label`. */
  rowLabel?: (row: Row) => string | undefined;
  /** What a screen reader calls the inline button of this row, where the visible word alone does not say which row. Contains that word. */
  accessibleName?: (row: Row) => string;
  permission?: string; // `resource:action`; absent from menus without it
  appliesTo: (row: Row) => true | { reason: string };
  /** `appliesTo` for a ticked row whose page is gone. Actions on the `bulk` surface set it. */
  appliesToFacts?: (facts: RowFacts) => true | { reason: string };
  minTargets?: number; // absent = no minimum
  maxTargets?: number; // absent = no cap
  /** Shown on the bulk bar in place of the generic cap message when more than `maxTargets` rows are eligible. */
  overCapReason?: string;
  /** With no eligible row selected, the bulk bar shows the rows' own reason when they all give the same one. */
  explainIneligible?: boolean;
  /** Every eligible target must belong to one organization (blocked as `mixedOrg` otherwise). */
  sameOrg?: boolean;
  /** Whether "all matching" may target this action; `false` = ticked rows only. Absent = true. */
  matching?: boolean;
  /**
   * Row menus and the inline slot leave the action out for a row where this is
   * false, instead of showing it disabled: it does not belong to that kind of
   * row at all (a network asset has no Connect). Bulk eligibility still comes
   * from `appliesTo` / `appliesToFacts`.
   */
  visibleFor?: (row: Row) => boolean;
  /** Why the action cannot run at all right now (the server refused this session); shown, disabled, on every surface. */
  blockedReason?: string;
  confirm?: 'destructive' | 'none';
  /**
   * `rows` are the rows of `targets`, as the list has them: the one of a row menu, or the ticked ones, also of
   * other pages. Absent for "all matching", and from a caller that has ids only (a record's header).
   * `ticks`: from the bulk bar of an `ObjectList`.
   */
  run: (targets: ActionTargets<Q>, rows?: readonly Row[], ticks?: RowTicks<Q>) => Promise<void>;
  /** The page a row's entry opens: it is a real link then, and `run` runs as it is followed. `opensPage` gives both. */
  href?: (row: Row) => string;
  /** What the entry does, one muted line under its name in the row menu. The reason stands there instead while it does not apply. */
  hint?: (row: Row) => string | undefined;
  surfaces: Array<'row' | 'bulk' | 'record'>;
  primary?: boolean; // the inline row action: the first primary action visible for the row
}

export type BlockReason = 'mixedOrg' | 'belowMin';

/** One action's preflight answer for an "all matching" selection. */
export interface MatchingCount {
  eligible: number;
  overCap: boolean;
  blockReason: BlockReason | null;
}

/** Why a matching row is not a target of the action (contract C7), in the order the server applies them. */
export type MatchingSkipReason =
  | 'excluded' | 'notAgent' | 'notManual' | 'decommissioned' | 'status' | 'admissionState'
  // #14375: devices Lock cannot run on (@breeze/shared LockSkipReason).
  | 'lockMacos' | 'lockOsNotSupported' | 'lockAgentUpgrade'
  // #14586: a patch install would take nothing on the device.
  | 'noApprovedPatches';

/**
 * The server's answer when an "all matching" selection is confirmed for one
 * action. `Skip` is the list's own skip reasons; a device list keeps the
 * default (C5 of the non-device lists plan).
 */
export interface MatchingResolution<Id = string, Skip extends string = MatchingSkipReason> {
  eligibleIds: Id[]; // empty when overCap or blocked
  eligibleCount: number;
  maxTargets: number;
  overCap: boolean;
  blockReason: BlockReason | null;
  skipped: Partial<Record<Skip, number>>;
  moveFacts?: Array<{ id: Id; siteId: string }>; // site move: each row's current site
  deviceReportedFields: string[];
  /** A device group decision: the group revision the set was resolved at. */
  groupRevision?: number;
  /** A device group decision: the devices of `eligibleIds`, which the confirmation lists. */
  reviewDevices?: DeviceListReviewTarget[];
}
