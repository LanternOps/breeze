/**
 * The device list (feature #13852, plan W2c): the shared `ObjectList` core with
 * the device preset (W2b's client, columns and actions) and the Devices filter
 * toolbar. Every page that lists devices mounts this component.
 *
 * - Rows come from `POST /devices/query`, read one page at a time, for the
 *   class in the URL (agents when it names none). The class segment shows the
 *   server's count of each class; "All" is the server's union of the three, and
 *   a column the class cannot sort by loses its sort control with the reason.
 * - A `preset` is a locked filter ANDed with the user's (preset first), shown
 *   as a chip, with an "Open in Devices" link that carries both.
 * - A
 *   page action whose id is a page-only bulk action id (`patch-scan`,
 *   `patch-install`) takes that id's limits from `DEVICE_BULK_ACTIONS` and
 *   resolves an "all matching" selection on the server like a standard action.
 * - Actions are W2b's registry; `run` hands the page's handler the ticked rows.
 *   `pageActions` are added after the standard ones and cannot replace one.
 * - `staticRows` (spec §3.2 `staticSource`): a list bounded by construction and
 *   below one page (a device's linked profiles) passes its rows instead of
 *   reading the server. The list sorts and pages them in the browser, and
 *   leaves out what only a server read can do: the filter toolbar, the class
 *   segment, Open in Devices, CSV export and "select all matching". The column
 *   chooser offers only `defaultColumns` and `extraColumns`, the fields such
 *   rows carry.
 * - With `groupReview`, a list filtered to one reviewed device group is that
 *   group's review list (`useDeviceListReview.tsx`, #14079): an Admission
 *   column, the state filter with its counts, and the review decisions. The
 *   list handles those itself; they never reach the page's handlers.
 * - The device facts (`facts/`, #15690) are columns, filters and sorts of every
 *   list of whole devices, as far as the server offers them. A list names a
 *   fact's projection only while it uses the fact.
 * - Links and settings from the current Devices page carry over: the old hash
 *   keys are adopted before the first request and the new keys are written to
 *   the old ones too (C8); the old local column and page-size settings seed this
 *   account's list settings once, when it has none on the server or locally.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { DEVICE_BULK_ACTIONS, deviceListSortKeyAllowed, isDevicePageBulkActionId } from '@breeze/shared';
import type { PermissionAction, PermissionResource } from '@breeze/shared';
import type {
  DeviceBulkActionId,
  DeviceFactFamily,
  DeviceListClass,
  DeviceListQuery,
  DeviceRowClass,
  FilterCondition,
  FilterConditionGroup,
  FilterFieldDefinition,
} from '@breeze/shared';
import { Download } from 'lucide-react';
import { ActionMenu, type ActionMenuItem } from '../../shared/ActionMenu';
import { cn } from '@/lib/utils';
import { ObjectList, type ListSelectionStore, type ListToolbarApi } from '../../shared/list/ObjectList';
import { RowActions, visibleRowActions } from '../../shared/list/RowActions';
import { TICKED_CARD_CLASS, type BodyRowSelection } from '../../shared/list/parts';
import type { ActionTargets, ListColumn, ListQueryState, ListSource, MatchingResolution, ObjectAction } from '../../shared/list/types';
import { EMPTY_LIST_HASH_STATE, parseListHash, writeListHash } from '../../shared/list/useListHashState';
import type { ListToolbarSelection } from '../../shared/list/ObjectList';
import { listPreferencesStorageKey } from '../../shared/list/useListPreferences';
import type { SettledRows } from '../../shared/list/useListSelection';
import { useListSetChange } from '../../shared/list/useListSetChange';
import { completeConditionsOnly } from '../../shared/filter/completeConditionsOnly';
import type { FilterSupports } from '../../shared/filter/types';
import { loadErrorFromThrown } from '../../shared/states/loadError';
import { showToast } from '../../shared/Toast';
import {
  combinePresetFilter,
  deviceRowId,
  loadDevicePage,
  toDeviceListQuery,
  type DeviceListContext,
} from '../../../lib/deviceList/deviceListClient';
import type { DeviceRow } from '../../../lib/deviceList/types';
import { withoutIncompleteConditions } from '../../../lib/filterConditionCompleteness';
import { wasReplaced } from '../../../hooks/requestLimit';
import { formatNumber } from '../../../lib/i18n/format';
import { usePermissions } from '../../../lib/permissions';
import { ENABLE_NETWORK_DEVICES_IN_LIST } from '../../../lib/featureFlags';
import { writeHashKeys } from '../../../lib/hashParams';
import { URL_CHANGE_EVENT, replaceUrl } from '../../../lib/replaceUrl';
import { useAuthStore } from '../../../stores/auth';
import { DeviceClassSegment } from '../DeviceClassSegment';
import { ListOptionsOrgContext, listOptionsOrgId } from '../listOptionsOrg';
import { useOrgStore } from '../../../stores/orgStore';
import { useCustomFieldDefinitionsFor } from '../useListCustomFieldDefinitions';
import { DeviceFilterToolbar, type DeviceFilterToolbarProps, type PageRule, type QuickFilter } from '../DeviceFilterToolbar';
import { V2_FILTER_FIELDS } from '../filterFields';
import { SHOW_FACTS_KEY, useListFacts, waitsForFacts } from '../facts/useListFacts';
import { FactInRulesContext, PageFilterFieldsContext } from '../pageFilterFields';
import RestartBitLockerChoiceBox from '../RestartBitLockerChoiceBox';
import { isRestartAction, restartBitLockerAnswer, restartReachesWindows } from '../restartBitLockerChoice';
import { useDeviceAttentionCounts } from '../deviceAttentionCounts';
import { START_CHAT_ACTION_ID, startChatDeviceFrom, useCanStartChat, useStartChat } from '../startChat/useStartChat';
import { buildDeviceActions, devicePageActionPermission, type DeviceAction, type DeviceActionId } from './deviceActions';
import { DEVICE_LIST_DEFAULT_COLUMNS, useDeviceColumns } from './deviceColumns';
import { DEVICE_LIST_EXPORT_MAX_ROWS, downloadDeviceListCsv, exportPlan } from './deviceListExport';
import { isMatchingBulkAction, preflightMatchingTargets, resolveMatchingTargets } from './deviceListTargets';
import { NetworkAssetRowActions } from '../networkDevice/NetworkAssetRowActions';
import { knownWebPages } from './networkRowFacts';
import { MatchingConfirmDialog } from './MatchingConfirmDialog';
import { adoptLegacyDeviceHash } from './legacyHash';
import { DEVICES_LIST_ID, ORG_DEVICES_LIST_ID, takeLegacyDeviceListPreferences } from './legacyStorage';
import { goneRows } from './goneRows';
import { useDeviceListReview, type ListGroupState, type MatchingDecision } from './useDeviceListReview';
import { useLinkGroupLayout } from './linkGroupLayout';
import { withRemovedInHash } from './removedDevices';

/** A page's handler for one action: the ticked rows it applies to. */
export type DeviceRowsHandler = (rows: DeviceRow[]) => void | Promise<void>;

/** A "select all matching" selection the server resolved for one action and the user confirmed. */
export interface ResolvedMatchingTargets {
  /** The eligible device ids, at most the action's cap. */
  deviceIds: string[];
  /** The rows of those ids this list has read; an id on a page never shown has none. */
  knownRows: DeviceRow[];
  /** Move site: each device's current site, the bulk move's expected site. */
  moveFacts?: Array<{ id: string; siteId: string }>;
  /**
   * Reboot and Reboot in safe mode: the confirm's "Don't suspend BitLocker
   * this time" box was ticked (#13204). Absent when it was not, or not shown.
   */
  bitLockerChoice?: 'none';
}

/** A device event from the page's event stream (`device.online`, `device.updated`, …). */
export interface DeviceLiveEvent {
  type: string;
  payload: Record<string, unknown>;
}

/** Where the list hears device events; returns the unsubscribe. */
export interface DeviceLiveSource {
  subscribe(listener: (event: DeviceLiveEvent) => void): () => void;
}

/** Row fields a live event may change in place. */
type LivePatch = Partial<Pick<DeviceRow, 'status' | 'lastSeenAt' | 'agentVersion'>>;

const deviceRowName = (row: DeviceRow) => row.displayName || row.hostname;

/** Actions that skip rows by status; the page is handed only the rows they apply to. */
const STATUS_GATED_ACTIONS: ReadonlySet<string> = new Set(['wake', 'maintenance-off', 'restore', 'permanent-delete']);

/** Fields whose change can move a row in or out of the page, or within it. */
const STATUS_FIELDS: ReadonlySet<string> = new Set(['status', 'lastSeenAt']);
const STATUS_SORT_KEYS: ReadonlySet<string> = new Set(['status', 'lastSeen']);

function filterUses(group: FilterConditionGroup | undefined, fields: ReadonlySet<string>): boolean {
  if (!group) return false;
  return group.conditions.some((condition) =>
    'conditions' in condition ? filterUses(condition as FilterConditionGroup, fields) : fields.has(condition.field),
  );
}

/** Whether a status change can move rows of this query (it filters or sorts on status). */
export function statusMovesRows(query: DeviceListQuery | null | undefined): boolean {
  if (!query) return false;
  return filterUses(query.filter, STATUS_FIELDS) || (query.sort !== undefined && STATUS_SORT_KEYS.has(query.sort.key));
}

/**
 * The part of a query that decides which rows match: not their order, their page
 * or the fields and projections read. (What a page's own projections are asked
 * for is part of the list's `sourceKey`.)
 */
function rowSetKey(query: DeviceListQuery): string {
  const { page: _page, pageSize: _pageSize, sort: _sort, includeTotal: _includeTotal, fields: _fields, include: _include, ...rows } = query;
  return JSON.stringify(rows);
}

/** A read that never answers, only ends. */
function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const end = () => reject(new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) end();
    else signal.addEventListener('abort', end, { once: true });
  });
}

/** The query, total and row ids of the page the list shows. */
type ShownPage = { query: DeviceListQuery; total: number | null; rowIds: string[] };

/** A page's handler for a confirmed "all matching" selection. */
export type DeviceMatchingHandler = (id: DeviceBulkActionId, targets: ResolvedMatchingTargets) => void | Promise<void>;

export interface DeviceListViewProps {
  /** Preference key; also picks which old local settings seed it. */
  listId?: string;
  /** Prefix of the list's hash keys; set when the page has another list or tab state. */
  hashPrefix?: string;
  /** Accessible name of the table; defaults to "Devices". */
  label?: string;
  context: DeviceListContext;
  /**
   * Groups the list is fixed to: only their members are listed (`scope.groupIds`),
   * whatever group the URL names. A group's member list sets it.
   */
  scopeGroupIds?: readonly string[];
  /** A locked filter: ANDed with the user's filter and shown as a chip. */
  preset?: {
    filter: FilterConditionGroup;
    label: string;
    /**
     * The filter "Open in Devices" carries when the preset's own field exists only
     * with a projection the Devices page does not read (a catalog equivalent).
     * Null when the catalog has no equivalent: the list then offers no link. A
     * function decides by the user's own filter, which the link carries as well.
     */
    openInDevicesFilter?: FilterConditionGroup | null | ((userFilter: FilterConditionGroup | null) => FilterConditionGroup | null);
    /** Set by a page that can drop the filter: its chip then has a remove button. */
    onRemove?(): void;
  };
  /**
   * The rows themselves, for a list bounded by construction and below one page
   * (a device's linked profiles): no server read, and no filter toolbar, class
   * segment, Open in Devices or export. Columns are limited to `defaultColumns`
   * and `extraColumns`.
   */
  staticRows?: DeviceRow[];
  /** Projections read with each page (`software`); the preset's and the extra columns' fields need them. */
  include?: DeviceListQuery['include'];
  /**
   * The family of device facts the page is about (`security`): its columns and
   * filters are offered whatever the server says about facts, and its projection
   * is always read. "Open in Devices" then shows the same columns there.
   */
  ownFacts?: DeviceFactFamily;
  /**
   * Columns the page adds to the standard set, after the standard ones. One
   * with a standard column's id takes that column's place.
   */
  extraColumns?: ListColumn<DeviceRow>[];
  /** The order until the user picks one; the server's natural order when absent. */
  defaultSort?: NonNullable<DeviceListQuery['sort']>;
  /**
   * Filter fields of the projections in `include`, offered beside the catalog's.
   * Only this list can read them: a filter that uses one is neither previewed
   * nor saved as a device group.
   */
  filterFields?: readonly FilterFieldDefinition[];
  /** The page's one-click filters, in place of the standard ones. */
  quickFilters?: readonly QuickFilter[];
  /** One handler per action the page supports; an action without one is left out. */
  handlers: Partial<Record<DeviceActionId, DeviceRowsHandler>>;
  /**
   * Runs an action on a confirmed "all matching" selection: the list resolves
   * the selection on the server, shows what it will run on, and hands the ids
   * here. Without it an action on such a selection only says it is not available.
   */
  onMatchingTargets?: DeviceMatchingHandler;
  /** What the page adds to the confirmation of an action on "all matching". */
  matchingNote?: (actionId: string) => ReactNode;
  /**
   * Page-specific actions, added after the standard ones. An id the standard set uses is ignored.
   * One whose id is a page-only bulk action id (`DEVICE_PAGE_BULK_ACTION_IDS`) runs on ticked
   * rows through its own `run`, and on "all matching" through the server's resolution, the
   * confirmation and `onMatchingTargets`, with the limits of `DEVICE_BULK_ACTIONS`.
   */
  pageActions?: DeviceAction[];
  /**
   * The list is about agent devices only (the security pages: manual and network
   * assets have no readings): the class segment is not drawn and the class is
   * always `agent`, whatever the URL names (#14434).
   */
  agentOnly?: boolean;
  /** The class the list opens on when the URL names none; agents when unset (#14565). A class in the URL wins. */
  defaultClass?: DeviceListClass;
  /** `ENABLE_ENDPOINT_MESSAGING`. */
  messagingEnabled: boolean;
  /** What the empty list says to do next (Devices: add a device). */
  emptyState?: ReactNode;
  includeDecommissioned?: boolean;
  /**
   * False for a list whose rows take no standard bulk action (quarantined
   * devices): no row checkboxes, "select all matching" or bulk bar. Row
   * actions and "export all matching" stay.
   */
  rowSelection?: boolean;
  /**
   * What is ticked, each time it changes, and null once the list is gone or shows
   * no rows to tick (a denial). For a form around the list that must not leave
   * ticked rows behind. Not told for `staticRows`.
   */
  onSelectionChange?: (selection: ListToolbarSelection | null) => void;
  /** Value pickers and the software search of the filter toolbar. */
  toolbarOptions?: Pick<DeviceFilterToolbarProps, 'orgs' | 'sites' | 'groups' | 'softwareOptions' | 'softwareFailed' | 'onSoftwareSearch'>;
  /** Review a reviewed device group the list is filtered to (the Devices page). */
  groupReview?: boolean;
  /** Drawn at the end of the toolbar row (the Devices page's list and grid toggle). */
  toolbarEnd?: ReactNode;
  effectiveAgentVersionByOrgId?: Record<string, string | null>;
  /** A change reads the list again. */
  refreshKey?: number;
  /**
   * Device events: a status or agent version change of a row on the page is
   * patched in place; an event that can move rows (a new device, or a status
   * change while the list filters or sorts on status) offers a refresh
   * instead of moving rows under the pointer.
   */
  liveEvents?: DeviceLiveSource;
  /** Gives a network asset the menu it has in Discovery, in place of the page's actions. */
  networkAssetActions?: boolean;
  /** Draws each row of the page as a card instead of the table (the grid view). */
  gridCard?: (row: DeviceRow) => ReactNode;
  /**
   * Opens a manual row from its name, by click or by Enter (#14531): the
   * Devices page opens its edit dialog. Without it a manual row's name is
   * plain text. Network rows always link to their network page.
   */
  onOpenManualRow?: (row: DeviceRow) => void;
  /**
   * Draws the boot profiles of a multi-boot machine together, as the
   * "Collapse linked inactive profiles" setting says (#14464): offline
   * profiles may be folded out of sight. Default false, so a list about
   * particular devices (patch compliance, quarantine, findings, security
   * pages) never hides one; only the Devices page and an organization's
   * Devices list turn it on, as the earlier list drew groups only there.
   * On those lists a VM host also says how many of its guests are not on the
   * page (#14585); elsewhere a fixed filter leaves most guests out.
   */
  multibootGroups?: boolean;
  /** Each page of rows as it arrives, and rows ticked again from pages not read (`selectionStore`), so the page's handlers know the rows they act on. */
  onRowsLoaded?: (rows: DeviceRow[]) => void;
  /** Columns drawn until the account chooses its own; defaults to the Devices page set. */
  defaultColumns?: readonly string[];
  /** The list is, or stops being, a permission denial (the page drops its own actions meanwhile). */
  onAccessDenied?: (denied: boolean) => void;
  /** Ticks devices again when the person comes back to the list (the Devices page, #15675). */
  selectionStore?: ListSelectionStore<DeviceRow, DeviceListQuery>;
  testId?: string;
}

const NO_FILTER_FIELDS: readonly FilterFieldDefinition[] = [];

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

const LEGACY_LIST_IDS: ReadonlySet<string> = new Set([DEVICES_LIST_ID, ORG_DEVICES_LIST_ID]);

/** Filter fields an org-pinned list leaves out: every row is that organization's. */
const ORG_SCOPED_HIDDEN_FIELDS: readonly string[] = ['orgId'];

/**
 * Fields the preset pins to one value (a top-level `equals` in an AND group):
 * every row has that value, so a filter on the field says nothing or matches
 * nothing (Offline on a list pinned to Online, #14316).
 */
export function presetPinnedFields(preset: FilterConditionGroup | null): string[] {
  if (!preset || preset.operator !== 'AND') return [];
  const fields: string[] = [];
  for (const cond of preset.conditions) {
    if ('conditions' in cond || cond.operator !== 'equals') continue;
    if (!fields.includes(cond.field)) fields.push(cond.field);
  }
  return fields;
}

const CATALOG_KEYS: ReadonlySet<string> = new Set(V2_FILTER_FIELDS.map((field) => field.key));

/**
 * Whether a page's own filter can be part of a group's rule: every field in it, at
 * any depth, is the device catalog's or a custom field. Not asked of the fields the
 * page offers: a page can lock its list by a field that it does not offer. A
 * device fact can be one too, once the server takes it in rules (`factInRules`).
 */
function canBeGroupRule(filter: FilterConditionGroup, factInRules: (condition: FilterCondition) => boolean): boolean {
  return filter.conditions.every((entry) => {
    if ('conditions' in entry) return canBeGroupRule(entry as FilterConditionGroup, factInRules);
    const condition = entry as FilterCondition;
    return CATALOG_KEYS.has(condition.field) || condition.field.startsWith('custom.') || factInRules(condition);
  });
}

const NO_LIST_FILTER: ListGroupState = { filter: null, groupIds: [] };

const LIST_CLASSES: readonly DeviceListClass[] = ['agent', 'network', 'manual', 'all'];

/** The class the list shows: the URL's, else the host's default (the page opens on Agent, #5874). */
export function listClassFromHash(hash: string, hashPrefix?: string, defaultClass: DeviceListClass = 'agent'): DeviceListClass {
  return knownClass(parseListHash(hash, { hashPrefix }).cls, defaultClass);
}

function knownClass(cls: string | null, defaultClass: DeviceListClass): DeviceListClass {
  return cls && (LIST_CLASSES as readonly string[]).includes(cls) ? (cls as DeviceListClass) : defaultClass;
}

/**
 * The query without a sort the class cannot take: class `all` orders only by
 * the columns the three classes share, and an asset class by its own few, so
 * a sort carried over from the agent list falls back to the natural order
 * instead of a 400.
 */
export function withClassSort(
  query: DeviceListQuery,
  sortAllowed: (cls: DeviceListClass, key: string) => boolean = deviceListSortKeyAllowed,
): DeviceListQuery {
  if (!query.sort || sortAllowed(query.class, query.sort.key)) return query;
  const { sort: _dropped, ...rest } = query;
  return rest;
}

/**
 * Columns the class cannot sort by lose their sort control and say why. The
 * test is the shared list of keys each class accepts, which the API's sort
 * maps are typed by (agents: every key but the asset-only columns).
 */
function columnsForClass(
  columns: ListColumn<DeviceRow>[],
  sortAllowed: (key: string) => boolean,
  reason: string,
): ListColumn<DeviceRow>[] {
  return columns.map((col) =>
    col.sortKey && !sortAllowed(col.sortKey)
      ? { ...col, sortKey: undefined, sortDisabledReason: reason }
      : col,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Seeds this account's list settings from what the current Devices page stored
 * locally, once: server settings first, then this account's local copy, then
 * the old keys. Runs before the list reads its settings.
 */
function seedLegacyPreferences(userId: string | undefined, listId: string): void {
  if (!userId || !LEGACY_LIST_IDS.has(listId) || typeof window === 'undefined') return;
  // The account may hold newer ones: not before it was read (`seedWhenRead`).
  if (useAuthStore.getState().preferencesUnread) return;
  const lists = (useAuthStore.getState().user?.preferences as { lists?: unknown } | undefined)?.lists;
  if (isRecord(lists) && lists[listId] !== undefined) return;
  const key = listPreferencesStorageKey(userId, listId);
  try {
    if (window.localStorage.getItem(key) !== null) return;
  } catch {
    return;
  }
  const legacy = takeLegacyDeviceListPreferences(listId as typeof DEVICES_LIST_ID | typeof ORG_DEVICES_LIST_ID);
  if (!legacy) return;
  try {
    window.localStorage.setItem(key, JSON.stringify(legacy));
  } catch {
    // Storage refused: the list starts from its defaults.
  }
}

/**
 * `/devices` with the preset, the user's filter and search, the groups that narrow this list, and removed
 * devices when it shows them: never more devices than the list shows.
 * From a page about a family of facts, with that family's columns and its class of devices.
 */
export function openInDevicesHref(
  preset: FilterConditionGroup | null,
  filter: FilterConditionGroup | null,
  search: string,
  showRemoved = false,
  showFacts?: DeviceFactFamily,
  groupIds: readonly string[] = [],
): string {
  // As the list sends it (`toDeviceListQuery`): a row still being built is no part of it.
  const combined = combinePresetFilter(preset, filter && withoutIncompleteConditions(filter)) ?? null;
  const hash = writeListHash('', { ...EMPTY_LIST_HASH_STATE, filter: combined, search, groupIds: [...groupIds], ...(showFacts ? { cls: 'agent' } : {}) });
  const withFacts = showFacts ? writeHashKeys(hash, { [SHOW_FACTS_KEY]: [showFacts] }, []) : hash;
  return `/devices${withRemovedInHash(withFacts, showRemoved)}`;
}

/** Tells the page what is ticked. Drawn in the toolbar, which is where the list hands its selection out. */
function SelectionReport({ selection, onChange }: { selection: ListToolbarSelection; onChange: (selection: ListToolbarSelection | null) => void }) {
  const latest = useRef({ selection, onChange });
  latest.current = { selection, onChange };
  const key = JSON.stringify(selection);
  useEffect(() => latest.current.onChange(latest.current.selection), [key]);
  useEffect(() => () => latest.current.onChange(null), []);
  return null;
}

export function DeviceListView(props: DeviceListViewProps) {
  const {
    listId = DEVICES_LIST_ID,
    hashPrefix,
    context,
    scopeGroupIds,
    preset,
    handlers: pageHandlers,
    pageActions,
    messagingEnabled,
    emptyState,
    includeDecommissioned = false,
    agentOnly = false,
    defaultClass = 'agent',
    rowSelection = true,
    onSelectionChange,
    include: pageInclude,
    ownFacts,
    extraColumns,
    defaultSort,
    filterFields = NO_FILTER_FIELDS,
    quickFilters,
    staticRows,
    toolbarOptions,
    toolbarEnd,
    groupReview = false,
    effectiveAgentVersionByOrgId,
    refreshKey = 0,
    onRowsLoaded,
    onMatchingTargets,
    matchingNote,
    gridCard,
    networkAssetActions = false,
    onOpenManualRow,
    multibootGroups = false,
    liveEvents,
    defaultColumns = DEVICE_LIST_DEFAULT_COLUMNS,
    onAccessDenied,
    selectionStore,
    testId = 'devices-list-v2',
  } = props;
  const { t } = useTranslation('devices');
  const label = props.label ?? t('deviceListV2.label');

  // Old hash keys and old local settings are adopted before the list's first
  // render reads either (the list adopts the hash in its own layout effect).
  // They belong to the two Devices lists only: another list (a group's members,
  // several of them on one page) neither reads nor writes the old keys.
  const legacyList = LEGACY_LIST_IDS.has(listId);
  const [ready, setReady] = useState(false);
  useIsomorphicLayoutEffect(() => {
    if (legacyList) adoptLegacyDeviceHash({ prefix: hashPrefix });
    // A list fixed to groups ignores a group the URL names; drop it so the list
    // does not count it as a filter of the user's ("no match", Clear filters).
    if (scopeGroupIds?.length) {
      const hash = window.location.hash;
      const named = parseListHash(hash, { hashPrefix });
      if (named.groupIds.length > 0) {
        const next = writeListHash(hash, { ...named, groupIds: [] }, { hashPrefix });
        replaceUrl(`${window.location.pathname}${window.location.search}${next}`);
      }
    }
    seedLegacyPreferences(useAuthStore.getState().user?.id, listId);
    setReady(true);
    if (!legacyList) return undefined;
    // An account read later: the store tells this before it renders the list with the answer.
    const seedWhenRead = useAuthStore.subscribe((s, before) => {
      if (before.preferencesUnread && !s.preferencesUnread) seedLegacyPreferences(s.user?.id, listId);
    });
    // An old link can also be followed while the list is open. In the capture
    // phase, so the keys are the new ones when the list's own listener reads them.
    const adopt = () => adoptLegacyDeviceHash({ prefix: hashPrefix });
    window.addEventListener('hashchange', adopt, true);
    return () => {
      seedWhenRead();
      window.removeEventListener('hashchange', adopt, true);
    };
  }, [legacyList, listId, hashPrefix]);

  // The class the list shows, read from the URL the list writes.
  const [listClass, setListClass] = useState<DeviceListClass>(defaultClass);
  // The filter the list shows, read the same way: a reviewed group it names is reviewed here.
  const [shownFilter, setShownFilter] = useState<ListGroupState>(NO_LIST_FILTER);

  // Rows the list has shown, by row id, so an action on ticked rows can hand
  // the page the rows themselves (a ticked row's page may be gone).
  const seenRows = useRef(new Map<string, DeviceRow>());
  const [pageDeviceIds, setPageDeviceIds] = useState<string[]>([]);
  const onRowsLoadedRef = useRef(onRowsLoaded);
  onRowsLoadedRef.current = onRowsLoaded;

  // The server's count of each class for the current filter; a page turn that
  // reuses the total keeps the last counts. Keyed by `listKey`, below.
  const [classCountsFor, setClassCountsFor] = useState<{ key: string; counts: Record<DeviceRowClass, number> } | null>(null);

  // Live changes to rows on the page, by device id, until the page is read again.
  const [livePatches, setLivePatches] = useState<Record<string, LivePatch>>({});
  // The merged row of each patch, so an event gives a new row only to its own device.
  const patchedRows = useRef(new WeakMap<LivePatch, { row: DeviceRow; patched: DeviceRow }>());
  const liveRow = useMemo(() => {
    if (Object.keys(livePatches).length === 0) return undefined;
    return (row: DeviceRow): DeviceRow => {
      const patch = row.class === 'agent' ? livePatches[row.id] : undefined;
      if (!patch) return row;
      const kept = patchedRows.current.get(patch);
      if (kept?.row === row) return kept.patched;
      const patched = { ...row, ...patch };
      patchedRows.current.set(patch, { row, patched });
      return patched;
    };
  }, [livePatches]);
  // A live event that can move rows: offer a refresh rather than reflowing.
  const [listChanged, setListChanged] = useState(false);
  const [hasSelection, setHasSelection] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  // Read again in place: the rows, the page, the scroll and an open menu stay.
  const refreshToken = refreshKey + reloadKey;
  // Rows that lose their tick while every other one stays.
  const [settledRows, setSettledRows] = useState<SettledRows<DeviceListQuery> | null>(null);
  const [nextSelection, setNextSelection] = useState<{ snapshot: unknown } | null>(null);
  /** What the last action was run on; `bulk` when that was the selection itself. */
  const acted = useRef<{ ids: readonly string[]; bulk: boolean; query?: DeviceListQuery } | null>(null);
  /** The page as last read, by which a read of the same page knows which rows are gone. */
  const lastRead = useRef<{ key: string; total: number | null; rowIds: string[] } | null>(null);
  // A read that failed with nothing to show in its place. A quiet re-read only follows a page that
  // is there, so the next refresh builds the list again, which reads it.
  const nothingRead = useRef(false);
  const [rebuilt, setRebuilt] = useState(0);
  const firstToken = useRef(refreshToken);
  // Before paint: no frame shows the rows ticked beside the result of their action.
  useIsomorphicLayoutEffect(() => {
    if (firstToken.current === refreshToken) return;
    firstToken.current = refreshToken;
    if (nothingRead.current) {
      nothingRead.current = false;
      // The list that is built takes the newest from the store by itself, and not what an earlier action left.
      setNextSelection(null);
      setRebuilt((n) => n + 1);
    } else {
      // What the action left undone stays ticked; a list that is built again asks for it by itself.
      const snapshot = selectionStore?.takeNext?.() ?? null;
      if (snapshot !== null) {
        acted.current = null;
        setNextSelection({ snapshot });
        return;
      }
    }
    // The list is read again after an action on the ticked rows: they are done with.
    const done = acted.current;
    if (!done?.bulk) return;
    acted.current = null;
    setSettledRows({ rowIds: done.ids, ...(done.query ? { matching: { query: done.query, whole: true } } : {}) });
  }, [refreshToken]);
  const refreshAfterChange = () => {
    setListChanged(false);
    setLivePatches({});
    setReloadKey((k) => k + 1);
  };
  const review = useDeviceListReview({
    enabled: groupReview,
    shown: shownFilter,
    groups: toolbarOptions?.groups as ReadonlyArray<{ id: string; name: string; orgId?: string | null }> | undefined,
    context,
    onChanged: refreshAfterChange,
  });
  const reviewRef = useRef(review);
  reviewRef.current = review;

  // The device facts the server offers, beside the page's own columns and fields (#15690).
  const facts = useListFacts({
    listId, hashPrefix, staticRows: staticRows !== undefined, reviewing: review.active, include: pageInclude, ownFacts, extraColumns, filterFields,
    defaultSort, refreshed: `${refreshKey}:${reloadKey}`,
  });
  const { include, forQuery, forExport, noteShown, onRequest, supports: supportsFacts, sortAllowed } = facts;
  // The query carries the whole filter, and the server names a field it cannot read; but it leaves out a
  // condition without a value, so a link with one holds the list, as does one with a fact the server did not
  // name. The bar gets the same rule.
  const noValue = t('common:filterBar.noValue');
  const supports = useMemo<FilterSupports>(() => {
    const complete = completeConditionsOnly(noValue);
    return (group) => {
      const refused = [complete(group), supportsFacts(group)].flatMap((answer) => (answer.ok ? [] : answer.unsupported));
      return refused.length === 0 ? { ok: true } : { ok: false, unsupported: refused };
    };
  }, [noValue, supportsFacts]);

  // The list's own URL changes are read back for its class and reviewed filter.
  useEffect(() => {
    if (!ready || typeof window === 'undefined') return undefined;
    const sync = () => {
      setListClass(agentOnly ? 'agent' : listClassFromHash(window.location.hash, hashPrefix, defaultClass));
      if (groupReview) {
        const { filter, unreadableFilter, groupIds: named } = parseListHash(window.location.hash, { hashPrefix });
        // A held list shows no group to review.
        const held = unreadableFilter !== undefined || (filter !== null && !supports(filter).ok);
        const next = held ? NO_LIST_FILTER : { filter, groupIds: named };
        setShownFilter((prev) => (JSON.stringify([prev.filter, prev.groupIds]) === JSON.stringify([next.filter, next.groupIds]) ? prev : next));
      }
    };
    sync();
    window.addEventListener(URL_CHANGE_EVENT, sync);
    window.addEventListener('hashchange', sync);
    return () => {
      window.removeEventListener(URL_CHANGE_EVENT, sync);
      window.removeEventListener('hashchange', sync);
    };
  }, [ready, hashPrefix, groupReview, agentOnly, defaultClass, supports]);

  // The page as last read, for the link groups it does not settle (#14316).
  const [loadedRows, setLoadedRows] = useState<DeviceRow[] | null>(null);
  // Link groups drawn together within the page: guest VMs under their VM host
  // (#14460), the boot profiles of a multi-boot machine (#14464).
  const linkGroups = useLinkGroupLayout({ testId, grid: gridCard !== undefined, multiboot: multibootGroups, rows: staticRows ?? loadedRows, liveRow });
  const onLinkedStatus = linkGroups.onStatus;
  const attentionShown = useRef(false);
  // The visible columns, for the CSV export.
  const visibleColumns = useRef<string[]>([]);
  // The query, total and row ids of the page shown, for the CSV export. Keyed by `listKey`, below.
  const [shownPageFor, setShownPageFor] = useState<ShownPage & { key: string } | null>(null);
  const presetFilter = preset?.filter ?? null;
  const sourceKey = JSON.stringify([include ?? null, presetFilter, includeDecommissioned]);
  const contextKey = `${context.scope}:${context.orgId ?? ''}`;
  // The page and class counts belong to the organization and source they were
  // read for: while another one loads, the last ones are not shown (#14506).
  const listKey = JSON.stringify([contextKey, sourceKey]);
  const shownPage = shownPageFor?.key === listKey ? shownPageFor : null;
  const classCounts = classCountsFor?.key === listKey ? classCountsFor.counts : null;
  // Stable across renders while the ids are the same, so the source is not rebuilt.
  const scopeGroupKey = scopeGroupIds?.join(',') ?? '';
  const fixedGroupIds = useMemo(() => (scopeGroupKey ? scopeGroupKey.split(',') : undefined), [scopeGroupKey]);

  // Ticks that come back can be of pages not read now: an action finds their rows here, and the page
  // is told of them as of any row. A row that was read meanwhile is newer and stays.
  const listSelectionStore = useMemo<typeof selectionStore>(() => selectionStore && {
    ...selectionStore,
    onRestored: (snapshot) => {
      const unread = snapshot.mode === 'ids' ? snapshot.rows.map(({ row }) => row).filter((row) => !seenRows.current.has(row.rowId)) : [];
      for (const row of unread) seenRows.current.set(row.rowId, row);
      if (unread.length > 0) onRowsLoadedRef.current?.(unread);
      selectionStore.onRestored?.(snapshot);
    },
  }, [selectionStore]);

  // Static rows are every row the list holds: the page's handlers and actions read them as loaded.
  useEffect(() => {
    if (!staticRows) return;
    for (const row of staticRows) seenRows.current.set(row.rowId, row);
    onRowsLoadedRef.current?.(staticRows);
  }, [staticRows]);
  // The query for a list state: the source sends it, and the export checks the shown page against it.
  const toQuery = useCallback(
    (state: ListQueryState): DeviceListQuery => {
      const query = toDeviceListQuery(agentOnly ? { ...state, cls: 'agent' } : { ...state, cls: state.cls ?? defaultClass }, context, { preset: presetFilter, includeDecommissioned, include, groupIds: fixedGroupIds });
      const reviewed = reviewRef.current.applyTo(query, { filter: state.filter, groupIds: state.groupIds ?? [] });
      return forQuery(withClassSort(reviewed, sortAllowed), state.columns);
    },
    [context, presetFilter, includeDecommissioned, include, fixedGroupIds, agentOnly, defaultClass, forQuery, sortAllowed],
  );
  const source = useMemo<ListSource<DeviceRow, DeviceListQuery>>(
    () => staticRows ? { kind: 'static', rows: staticRows } : ({
      kind: 'server',
      supports,
      toServerQuery: (state) => {
        attentionShown.current = state.columns?.includes('attention') ?? false;
        visibleColumns.current = state.columns ?? [];
        noteShown(visibleColumns.current);
        return toQuery(state);
      },
      load: async (query, signal) => {
        // Not sent: once the server has said which facts it knows, or is given up on, the list asks
        // with another query, which ends this one.
        if (waitsForFacts(query)) return untilAborted(signal);
        onRequest(query);
        const { includeTotal: _includeTotal, ...asked } = query;
        const readKey = JSON.stringify([listKey, asked]);
        const page = await loadDevicePage(query, signal).catch((err: unknown) => {
          // After a refusal the list reads by itself at the next refresh.
          if (!(signal && wasReplaced(signal)) && lastRead.current?.key !== readKey && loadErrorFromThrown(err)?.retryable) {
            lastRead.current = null;
            nothingRead.current = true;
          }
          throw err;
        });
        // A superseded read is not on screen.
        const current = !signal?.aborted;
        if (current) reviewRef.current.onRows(query, page.rows);
        if (current) setLoadedRows(page.rows);
        if (current) {
          nothingRead.current = false;
          const rowIds = page.rows.map((row) => row.rowId);
          const before = lastRead.current?.key === readKey ? lastRead.current : null;
          lastRead.current = { key: readKey, total: page.total ?? before?.total ?? null, rowIds };
          const gone = before ? goneRows(before, { total: page.total, rowIds, page: query.page }, acted.current?.ids ?? []) : [];
          if (gone.length > 0) setSettledRows({ rowIds: gone });
        }
        if (current && page.classCounts) {
          setClassCountsFor({ key: listKey, counts: page.classCounts as Record<DeviceRowClass, number> });
        }
        for (const row of page.rows) seenRows.current.set(row.rowId, row);
        // The server's rows are newer than any live change to them.
        setLivePatches((prev) => {
          if (Object.keys(prev).length === 0) return prev;
          const next = { ...prev };
          for (const row of page.rows) delete next[row.id];
          return next;
        });
        if (current) {
          setShownPageFor((prev) => ({
            key: listKey,
            query,
            // A page turn that reuses the total keeps the last one, of this list only.
            total: page.total ?? (prev?.key === listKey ? prev.total : null),
            rowIds: page.rows.map((row) => row.rowId),
          }));
        }
        // The attention counts are read only for a page that shows the column.
        setPageDeviceIds(attentionShown.current ? page.rows.filter((row) => row.class === 'agent').map((row) => row.id) : []);
        onRowsLoadedRef.current?.(page.rows);
        return page;
      },
    }),
    [toQuery, staticRows, listKey, supports, onRequest, noteShown],
  );

  const attention = useDeviceAttentionCounts(pageDeviceIds, pageDeviceIds.length > 0);
  // The list's organization, when it is scoped to one, is where its filter
  // options and custom field columns come from (#14214).
  const switcherOrgId = useOrgStore((s) => s.currentOrgId);
  const optionsOrgId = listOptionsOrgId(context, switcherOrgId);
  const customFields = useCustomFieldDefinitionsFor(optionsOrgId);
  // Columns are built again only when a manual opener appears or goes, not on each new callback.
  const onOpenManualRowRef = useRef(onOpenManualRow);
  onOpenManualRowRef.current = onOpenManualRow;
  const opensManualRows = onOpenManualRow !== undefined;
  const openManualRow = useMemo(
    () => (opensManualRows ? (row: DeviceRow) => onOpenManualRowRef.current?.(row) : undefined),
    [opensManualRows],
  );
  const deviceColumns = useDeviceColumns({ attention, customFields, effectiveAgentVersionByOrgId, onOpenManualRow: openManualRow });
  const sortNotForClass = t('deviceListV2.classes.sortNotForClass');
  // A sort the class shown cannot take leaves the URL too, not only the query
  // (`withClassSort`); a saved one stays saved for the classes that take it.
  const sortAllowedForClass = useCallback((key: string) => sortAllowed(listClass, key), [listClass, sortAllowed]);
  const orgScoped = context.scope === 'org';
  const hiddenFields = useMemo(() => {
    const fields = [...(orgScoped ? ORG_SCOPED_HIDDEN_FIELDS : []), ...presetPinnedFields(presetFilter), ...facts.hiddenFields];
    return fields.length > 0 ? fields : undefined;
  }, [orgScoped, presetFilter, facts.hiddenFields]);
  const organizationHidden = t('deviceListV2.columns.organizationHidden');
  const columns = useMemo(() => {
    const own = new Map(extraColumns?.map((col) => [col.id, col]));
    const standardIds = new Set(deviceColumns.map((col) => col.id));
    const all = [
      ...deviceColumns.map((col) => own.get(col.id) ?? col),
      ...(extraColumns ?? []).filter((col) => !standardIds.has(col.id)),
      ...review.columns,
      ...facts.columns,
    ];
    // Static rows carry only the page's fields: offer only its columns.
    const offered = staticRows
      ? all.filter((col) => defaultColumns.includes(col.id) || extraColumns?.some((extra) => extra.id === col.id))
      : all;
    const forClass = columnsForClass(offered, sortAllowedForClass, sortNotForClass);
    // The Organization column follows the list's own scope, not the header switcher
    // the column reads by default: every row of an org-scoped list is one org's, so
    // it is off; a list of every organization (a partner-wide group's members, with
    // one organization in the switcher) spans them, so it is on (#14316).
    const organizationAvailable: NonNullable<ListColumn<DeviceRow>['available']> = orgScoped
      ? () => ({ reason: organizationHidden })
      : () => true;
    return forClass.map((col) => (col.id === 'organization' ? { ...col, available: organizationAvailable } : col));
  }, [deviceColumns, extraColumns, review.columns, facts.columns, staticRows, defaultColumns, sortAllowedForClass, sortNotForClass, orgScoped, organizationHidden]);

  const { can, permissions } = usePermissions();
  const startChat = useStartChat();
  const canStartChat = useCanStartChat();
  // ObjectList computes availability synchronously. The dialog checks recipients on open.
  const handlers: DeviceListViewProps['handlers'] = {
    ...pageHandlers,
    [START_CHAT_ACTION_ID]: canStartChat
      ? ([row]) => startChat.open(startChatDeviceFrom(row))
      : undefined,
  };

  // Handlers are read when an action runs, so a page passing a new object each
  // render does not rebuild the actions; the set of ids does.
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const handlerIds = (Object.keys(handlers) as DeviceActionId[]).filter((id) => handlers[id]).sort();
  const handlerKey = handlerIds.join(',');

  const onMatchingTargetsRef = useRef(onMatchingTargets);
  onMatchingTargetsRef.current = onMatchingTargets;
  const hasMatchingHandler = onMatchingTargets !== undefined || review.active;

  // An "all matching" selection resolved for one action, waiting for the user's confirm.
  const [pendingMatching, setPendingMatching] = useState<{
    action: DeviceAction;
    resolution: MatchingResolution;
    /** Set for a review decision, which this list sends itself. */
    decision: MatchingDecision | null;
    /**
     * #13204: a restart whose set has a device the list read as Windows, or
     * one it never read (OS not known): the confirm shows the BitLocker box.
     */
    bitLockerBoxVisible: boolean;
    /** The box, ticked. A new pending selection starts unticked. */
    skipBitLockerSuspend: boolean;
  } | null>(null);
  const matchingSeq = useRef(0);
  /** What is selected now, as the list last drew it. */
  const selectionNow = useRef<ListToolbarApi['selection'] | null>(null);
  // A group decision is asked about the group on screen: it goes when the list moves to another.
  useEffect(() => setPendingMatching((prev) => (prev?.decision ? null : prev)), [review.selectionKey]);
  // Another organization, or other projection arguments: an answer still on its
  // way, or waiting for the user's confirm, is of the set being left.
  useEffect(() => {
    matchingSeq.current += 1;
    setPendingMatching(null);
  }, [contextKey, sourceKey]);
  // The same for another filter, search, class or groups. An answer on its way
  // is still read first: a group decision says why it is not asked any more.
  const listSetSeq = useRef(0);
  useListSetChange(
    () => {
      listSetSeq.current += 1;
      setPendingMatching(null);
    },
    { hashPrefix },
  );
  // And for another review state, which the list narrows by outside its filter.
  useEffect(() => {
    listSetSeq.current += 1;
    setPendingMatching(null);
  }, [review.narrowKey]);

  const resolveMatching = async (action: DeviceAction, query: DeviceListQuery, excluded: string[]) => {
    // A review decision is this list's own; any other action needs the page's handler.
    if (!isMatchingBulkAction(action.id)
      || (!onMatchingTargetsRef.current && DEVICE_BULK_ACTIONS[action.id].admissionStates === undefined)) {
      showToast({ type: 'warning', message: t('deviceListV2.matchingNotAvailable') });
      return;
    }
    const seq = ++matchingSeq.current;
    const listSet = listSetSeq.current;
    let resolution: MatchingResolution;
    try {
      resolution = await resolveMatchingTargets(query, excluded, action.id);
    } catch (err) {
      console.error(`[devices] resolving the matching selection for "${action.id}" failed`, err);
      if (seq !== matchingSeq.current) return;
      showToast({ type: 'error', message: err instanceof Error && err.message ? err.message : t('deviceListV2.matching.requestFailed') });
      return;
    }
    if (seq !== matchingSeq.current) return;
    const decision = reviewRef.current.matchingDecision(action.id, query, resolution);
    if (decision === 'outdated' || listSet !== listSetSeq.current) return;
    // Rows ticked or unticked meanwhile: these ids are of another selection, so it is resolved again.
    const now = selectionNow.current;
    if (now?.mode !== 'matching') return;
    if ([...now.excluded].sort().join() !== [...excluded].sort().join()) {
      await resolveMatchingRef.current(action, query, now.excluded);
      return;
    }
    let bitLockerBoxVisible = false;
    if (decision === null && isRestartAction(action.id)) {
      const osById = new Map<string, string | null>();
      for (const row of seenRows.current.values()) if (row.class === 'agent') osById.set(row.id, row.os);
      bitLockerBoxVisible = restartReachesWindows(resolution.eligibleIds.map((id) => osById.get(id)));
    }
    setPendingMatching({ action, resolution, decision, bitLockerBoxVisible, skipBitLockerSuspend: false });
  };
  const resolveMatchingRef = useRef(resolveMatching);
  resolveMatchingRef.current = resolveMatching;

  const confirmMatching = async () => {
    const pending = pendingMatching;
    setPendingMatching(null);
    if (pending?.decision) {
      await pending.decision.decide();
      return;
    }
    const handler = onMatchingTargetsRef.current;
    if (!pending || !handler || !isMatchingBulkAction(pending.action.id)) return;
    const { resolution } = pending;
    const ids = new Set(resolution.eligibleIds);
    const classes: readonly DeviceRowClass[] = DEVICE_BULK_ACTIONS[pending.action.id].classes;
    const knownRows: DeviceRow[] = [];
    for (const row of seenRows.current.values()) {
      if (classes.includes(row.class) && ids.has(row.id)) knownRows.push(row);
    }
    await handler(pending.action.id, {
      deviceIds: resolution.eligibleIds,
      knownRows,
      ...(resolution.moveFacts ? { moveFacts: resolution.moveFacts } : {}),
      ...restartBitLockerAnswer(pending.bitLockerBoxVisible, pending.skipBitLockerSuspend),
    });
  };

  const onMatchingPreflight = useMemo(
    () =>
      hasMatchingHandler
        ? (list: ObjectAction<DeviceRow, DeviceListQuery>[], query: DeviceListQuery, excluded: string[]) =>
            preflightMatchingTargets(query, excluded, list.map((a) => a.id))
        : undefined,
    [hasMatchingHandler],
  );

  /** Keeps what an action was run on, for the read that follows it: the ticked rows, or one row by its own menu. */
  const noteRun = useCallback((targets: ActionTargets<DeviceListQuery>) => {
    if (targets.mode === 'matching') {
      acted.current = { ids: [], bulk: true, query: targets.query };
      return;
    }
    const ticked = selectionNow.current?.mode === 'ids' ? selectionNow.current.rowIds : [];
    acted.current = { ids: targets.ids, bulk: targets.ids.length === ticked.length && targets.ids.every((id) => ticked.includes(id)) };
  }, []);

  const actions = useMemo<ObjectAction<DeviceRow, DeviceListQuery>[]>(() => {
    const byId = new Map<string, DeviceAction>();
    const wrap = (id: DeviceActionId) => async (targets: ActionTargets<DeviceListQuery>) => {
      if (targets.mode !== 'ids') {
        const action = byId.get(id);
        if (action) await resolveMatchingRef.current(action, targets.query, targets.excluded);
        return;
      }
      const resolved = targets.ids
        .map((rowId) => seenRows.current.get(rowId))
        .filter((row): row is DeviceRow => row !== undefined);
      const handler = handlersRef.current[id];
      // These actions skip rows by status: the page gets the rows
      // the menu counted as eligible, so its dialog and request match the menu (#14307).
      const rows = STATUS_GATED_ACTIONS.has(id)
        ? resolved.filter((row) => byId.get(id)?.appliesTo(row) === true)
        : resolved;
      if (!handler || resolved.length !== targets.ids.length) {
        // Every ticked row was read by this list and every offered action has a
        // handler, so this is a fault: say so rather than doing nothing.
        console.error(`[devices] action "${id}" could not resolve its rows or handler`, {
          ticked: targets.ids.length,
          resolved: resolved.length,
          hasHandler: Boolean(handler),
        });
        showToast({ type: 'error', message: t('common:list.actionFailed') });
        return;
      }
      if (rows.length === 0) {
        // The menu counted the rows as they were when ticked; they were read again since.
        showToast({ type: 'warning', message: t('common:list.bulk.noneEligible', { action: byId.get(id)?.label ?? '' }) });
        return;
      }
      await handler(rows);
    };
    const wrapped: Partial<Record<DeviceActionId, (targets: ActionTargets<DeviceListQuery>) => Promise<void>>> = {};
    for (const id of handlerKey ? (handlerKey.split(',') as DeviceActionId[]) : []) wrapped[id] = wrap(id);
    const standard = buildDeviceActions({ t, can, handlers: wrapped, messagingEnabled });
    for (const action of standard) byId.set(action.id, action);
    const taken = new Set<string>(standard.map((a) => a.id));
    const extra = [...review.actions, ...(pageActions ?? [])]
      .filter((a) => {
        if (!taken.has(a.id)) return true;
        if (import.meta.env.DEV) console.warn(`[devices] page action "${a.id}" uses a standard action's id and is ignored.`);
        return false;
      })
      .map((a): DeviceAction => {
        if (!isDevicePageBulkActionId(a.id)) return a;
        const { sameOrg: _sameOrg, ...rest } = a;
        const limits = DEVICE_BULK_ACTIONS[a.id];
        const action: DeviceAction = {
          ...rest,
          permission: devicePageActionPermission(a.id),
          minTargets: limits.minTargets,
          maxTargets: limits.maxTargets,
          matching: limits.matching,
          ...(limits.sameOrg ? { sameOrg: true } : {}),
          run: async (targets, rows) => {
            if (targets.mode === 'ids') return a.run(targets, rows);
            await resolveMatchingRef.current(action, targets.query, targets.excluded);
          },
        };
        return action;
      });
    // Reviewing is what the list is open for then: its decisions come first.
    const reviewIds = new Set(review.actions.map((a) => a.id));
    // A row has one inline place and the first primary action takes it: the page's own before Connect.
    const leads = (a: DeviceAction) => a.primary === true && !a.surfaces.includes('bulk');
    const own = extra.filter((a) => !reviewIds.has(a.id));
    const ordered = [...extra.filter((a) => reviewIds.has(a.id)), ...own.filter(leads), ...standard, ...own.filter((a) => !leads(a))];
    return ordered.map((action): DeviceAction => ({
      ...action,
      run: (targets, rows) => {
        noteRun(targets);
        return action.run(targets, rows);
      },
    }));
    // `can` is rebuilt every render; `permissions` is what it reads.
  }, [t, permissions, handlerKey, messagingEnabled, pageActions, review.actions]);

  // Ticking rows still feeds Export selection, so a user who may run no bulk
  // action keeps the checkboxes and the bar says why it offers nothing. A list
  // whose page offers no bulk action at all has no row selection (#13852): a
  // bar with nothing in it helps nobody, and the permissions are not why.
  const pageOffersBulk = useMemo(() => {
    const present: Partial<Record<DeviceActionId, () => Promise<void>>> = {};
    for (const id of handlerKey ? (handlerKey.split(',') as DeviceActionId[]) : []) present[id] = async () => undefined;
    const offered = [...buildDeviceActions({ t, can: () => true, handlers: present, messagingEnabled }), ...review.actions, ...(pageActions ?? [])];
    return offered.some((a) => a.surfaces.includes('bulk'));
  }, [t, handlerKey, messagingEnabled, pageActions, review.actions]);
  const selectable = rowSelection && pageOffersBulk;
  const canRunBulk = actions.some((a) => {
    if (!a.surfaces.includes('bulk')) return false;
    if (!a.permission) return true;
    const [resource, action] = a.permission.split(':') as [PermissionResource, PermissionAction];
    return can(resource, action);
  });

  // Device events. Read through refs so a new page or query does not resubscribe.
  const shownPageRef = useRef(shownPage);
  shownPageRef.current = shownPage;
  useEffect(() => {
    if (!liveEvents) return undefined;
    return liveEvents.subscribe((event) => {
      const deviceId = typeof event.payload.deviceId === 'string' ? event.payload.deviceId : null;
      if (!deviceId) return;
      const shown = shownPageRef.current;
      const onPage = shown?.rowIds.includes(`agent:${deviceId}`) ?? false;
      if (event.type === 'device.enrolled') {
        setListChanged(true);
        return;
      }
      if (event.type === 'device.online' || event.type === 'device.offline') {
        const status =
          typeof event.payload.status === 'string' ? event.payload.status : event.type === 'device.online' ? 'online' : 'offline';
        onLinkedStatus(deviceId, status);
        if (onPage) {
          // Coming online is a heartbeat now; going offline is the absence of
          // one, so Last Seen keeps the last heartbeat (#14049).
          const seen: LivePatch = event.type === 'device.online' ? { lastSeenAt: new Date().toISOString() } : {};
          setLivePatches((prev) => ({ ...prev, [deviceId]: { ...prev[deviceId], status, ...seen } }));
        }
        if (statusMovesRows(shown?.query)) setListChanged(true);
        return;
      }
      if (event.type === 'device.updated' && onPage) {
        const fields = Array.isArray(event.payload.fields) ? event.payload.fields : [];
        if (fields.includes('agentVersion') && typeof event.payload.agentVersion === 'string') {
          const agentVersion = event.payload.agentVersion;
          setLivePatches((prev) => ({ ...prev, [deviceId]: { ...prev[deviceId], agentVersion } }));
        }
      }
    });
  }, [liveEvents, onLinkedStatus]);

  // One export at a time: a second click while one downloads does nothing.
  const [exporting, setExporting] = useState(false);
  // The shown page while the list's controls still ask for its rows. While
  // another class, filter, search or group selection loads, there is none, as
  // while another organization or source loads (#14506). A page turn or a sort
  // keeps the rows: All matching stays, and This page is the page still drawn.
  const exportablePage = (api: ListToolbarApi): ShownPage | null => {
    // A held list shows no rows, and one still loading shows those of another filter.
    if (!shownPage || api.held || !api.rowsCurrent) return null;
    const asked = toQuery({
      filter: api.filter,
      search: api.search,
      cls: api.cls ?? undefined,
      groupIds: api.groupIds.length > 0 ? api.groupIds : undefined,
      sort: null,
      page: 1,
      pageSize: shownPage.query.pageSize,
    });
    return rowSetKey(asked) === rowSetKey(shownPage.query) ? shownPage : null;
  };
  const runExport = async (page: ShownPage, rowIds: string[] | undefined) => {
    if (exporting) return;
    setExporting(true);
    // The rows shown may have been read before a fact's column was: the file's query names what its columns need.
    const query = forExport(page.query, visibleColumns.current);
    const { columns, projectionColumns, omitted } = exportPlan(visibleColumns.current, [...(extraColumns ?? []), ...facts.columns], {
      projectionColumns: facts.exportColumnLimit,
      projections: new Set(query.include?.map((entry) => entry.name)),
    });
    try {
      await downloadDeviceListCsv({ query, columns, projectionColumns, ...(rowIds ? { rowIds } : {}) });
      if (omitted.length > 0) {
        showToast({ type: 'warning', message: t('deviceListV2.export.omitted', { columns: omitted.join(', ') }) });
      }
    } catch (err) {
      console.error('[devices] the CSV export failed', err);
      showToast({ type: 'error', message: err instanceof Error && err.message ? err.message : t('deviceListV2.export.failed') });
    } finally {
      setExporting(false);
    }
  };

  // Rows folded out of view (collapsed guests, folded profiles) are in "This page" exports and "all matching" (#14316).
  const foldedNote = (count: number): string => t('deviceListV2.foldedOutOfView', { count, formatted: formatNumber(count) });

  const exportItems = (api: ListToolbarApi): ActionMenuItem[] => {
    const page = exportablePage(api);
    if (!page) return [];
    const total = page.total;
    const sel = api.selection;
    let selectionItem: ActionMenuItem;
    if (sel.mode === 'ids') {
      selectionItem = {
        id: 'selection',
        label: t('deviceListV2.export.selection', { formatted: formatNumber(sel.rowIds.length) }),
        disabled: sel.rowIds.length === 0,
        description: sel.rowIds.length === 0 ? t('deviceListV2.export.selectionEmpty') : undefined,
        onSelect: () => void runExport(page, sel.rowIds),
        testId: `${testId}-export-selection`,
      };
    } else {
      // "All matching" with rows unticked since cannot be sent as a query.
      const blocked =
        sel.excluded.length > 0
          ? t('deviceListV2.export.selectionExcluded')
          : sel.total > DEVICE_LIST_EXPORT_MAX_ROWS
            ? t('deviceListV2.export.tooMany', { max: formatNumber(DEVICE_LIST_EXPORT_MAX_ROWS) })
            : null;
      selectionItem = {
        id: 'selection',
        label: t('deviceListV2.export.selection', { formatted: formatNumber(sel.total - sel.excluded.length) }),
        disabled: blocked !== null,
        description: blocked ?? undefined,
        onSelect: () => void runExport(page, undefined),
        testId: `${testId}-export-selection`,
      };
    }
    const matchingBlocked =
      total === null
        ? t('deviceListV2.export.totalUnknown')
        : total === 0
          ? t('deviceListV2.export.nothing')
          : total > DEVICE_LIST_EXPORT_MAX_ROWS
          ? t('deviceListV2.export.tooMany', { max: formatNumber(DEVICE_LIST_EXPORT_MAX_ROWS) })
          : null;
    return [
      {
        id: 'page',
        label: t('deviceListV2.export.page'),
        disabled: page.rowIds.length === 0,
        // The file holds every row of the page: say so when some are folded out of view (#14316).
        description: linkGroups.hiddenCount() > 0 ? foldedNote(linkGroups.hiddenCount()) : undefined,
        onSelect: () => void runExport(page, page.rowIds),
        testId: `${testId}-export-page`,
      },
      // A list without row selection has no selection to export.
      ...(selectable ? [selectionItem] : []),
      {
        id: 'matching',
        label: t('deviceListV2.export.matching', { formatted: formatNumber(total ?? 0) }),
        disabled: matchingBlocked !== null,
        description: matchingBlocked ?? undefined,
        onSelect: () => void runExport(page, undefined),
        testId: `${testId}-export-matching`,
      },
    ];
  };

  // The class segment appears once there is more than agents to choose from,
  // or the list already shows another class (so the choice stays undoable).
  const networkCount = ENABLE_NETWORK_DEVICES_IN_LIST ? (classCounts?.network ?? 0) : 0;
  const showClassSegment =
    !agentOnly && classCounts !== null && (networkCount > 0 || classCounts.manual > 0 || listClass !== 'agent');

  // What narrows the list beside the person's filter, as part of the rule Save as
  // group makes. Groups the list is fixed to, or that the address names, narrow it
  // outside every filter, so such a list has no rule.
  const pageRuleOf = (named: readonly string[]): PageRule | null => {
    const own = preset && preset.filter.conditions.length > 0 ? preset : null;
    if (own && !canBeGroupRule(own.filter, facts.inRules)) return { label: own.label, filter: null };
    const groupIds = fixedGroupIds ?? named;
    if (groupIds.length > 0) {
      const names = groupIds.map((id) => toolbarOptions?.groups?.find((group) => group.id === id)?.name ?? t('filterAddDropdown.fields.groupId'));
      return { label: [...new Set(names)].join(', '), filter: null };
    }
    return own && { label: own.label, filter: own.filter };
  };

  // Where "Open in Devices" leads: the page's own filter and the person's, on a list that can
  // show both. A page about a family of facts has the link without a filter of its own too.
  const devicesHref = (api: ListToolbarApi): string | null => {
    // While held, the link would open the preset without the user's filter.
    if (api.held || preset?.openInDevicesFilter === null || (ownFacts ? !facts.ownNamed : !preset)) return null;
    const named = preset?.openInDevicesFilter;
    const own = typeof named === 'function' ? named(api.filter) : named ?? preset?.filter ?? null;
    if (preset && own === null) return null;
    if (!facts.devicesPageTakes(own) || !facts.devicesPageTakes(api.filter)) return null;
    return openInDevicesHref(own, api.filter, api.search, includeDecommissioned, facts.ownNamed, fixedGroupIds ?? api.groupIds);
  };

  const toolbar = (api: ListToolbarApi) => {
    selectionNow.current = api.selection;
    return staticRows ? toolbarEnd : filterToolbar(api);
  };
  const filterToolbar = (api: ListToolbarApi) => (
    <>
      <SelectionReport
        selection={api.selection}
        onChange={(selection) => { setHasSelection(selection !== null && (selection.mode === 'matching' || selection.rowIds.length > 0)); onSelectionChange?.(selection); }}
      />
      {showClassSegment && classCounts && !api.held && (
        <DeviceClassSegment
          value={listClass}
          counts={{
            all: classCounts.agent + networkCount + classCounts.manual,
            agent: classCounts.agent,
            network: networkCount,
            manual: classCounts.manual,
          }}
          onChange={(next) => api.setClass(next)}
        />
      )}
      {/* The bar itself is the row's item: it wraps to its own line and shrinks (#14049, #14316). */}
      <div className="contents" data-testid={`${testId}-filters`}>
        <DeviceFilterToolbar
          value={api.filter}
          onChange={api.setFilter}
          listFilters={{ search: api.search }}
          onListFiltersChange={(next) => api.setSearch(next.search)}
          hiddenFields={hiddenFields}
          quickFilters={quickFilters}
          unreadable={api.unreadable}
          unreadableFilter={api.unreadableFilter}
          listKey={contextKey}
          deviceClass={agentOnly ? 'agent' : knownClass(api.cls, defaultClass)}
          pageRule={pageRuleOf(api.groupIds)}
          supports={supports}
          rowsCurrent={api.rowsCurrent && !api.held}
          presetChip={preset ? { label: preset.label, testId: `${testId}-preset`, onRemove: preset.onRemove } : undefined}
          {...toolbarOptions}
        />
      </div>
      {devicesHref(api) !== null && (
        <a
          href={devicesHref(api)!}
          className="text-sm font-medium text-primary underline-offset-2 hover:underline"
          data-testid={`${testId}-open-in-devices`}
        >
          {t('deviceListV2.openInDevices')}
        </a>
      )}
      {exportablePage(api) && (
        <ActionMenu
          label={t('deviceListV2.export.label')}
          items={exportItems(api).map((item) => (exporting ? { ...item, disabled: true } : item))}
          testId={`${testId}-export`}
          triggerClassName="inline-flex h-9 items-center gap-1.5 rounded-md border bg-background px-3 text-sm font-medium hover:bg-muted"
          trigger={
            <>
              <Download className="h-4 w-4" aria-hidden="true" />
              {t('deviceListV2.export.label')}
            </>
          }
        />
      )}
      {toolbarEnd}
    </>
  );

  if (!ready) return null;

  const permits = (permission: string) => {
    const [resource, action] = permission.split(':') as [PermissionResource, PermissionAction];
    return can(resource, action);
  };
  // Without a network asset on the page the list decides as ever whether it has a column for actions.
  const hasOwnRowActions = networkAssetActions && (shownPage?.rowIds.some((id) => id.startsWith('network:')) ?? false);
  /** The end of a row where network assets have their own menu; every other row keeps the list's. */
  const rowActions = (row: DeviceRow): ReactNode => {
    const name = row.displayName || row.hostname;
    if (row.class === 'network') {
      return (
        <NetworkAssetRowActions
          asset={{ id: row.id, name, ipAddress: row.lanIp }}
          webPages={knownWebPages(row)}
          onChanged={refreshAfterChange}
        />
      );
    }
    if (visibleRowActions(actions, row, permits).length === 0) return null;
    return (
      <RowActions
        row={row}
        rowId={deviceRowId(row)}
        rowLabel={name}
        actions={actions}
        permits={permits}
        getRowFacts={review.factsOf}
        testId={testId}
      />
    );
  };

  const renderGrid = (rows: DeviceRow[], selection?: BodyRowSelection<DeviceRow>) => {
    if (!gridCard) return null;
    // Beside the card, not in it: a press anywhere on the card opens the device.
    const card = (row: DeviceRow) => (selection ? (
      <div className="flex gap-2">
        <div className="pt-4">{selection.box(row)}</div>
        <div className={cn('min-w-0 flex-1 rounded-lg', selection.isTicked(row) && TICKED_CARD_CLASS)}>{gridCard(row)}</div>
      </div>
    ) : gridCard(row));
    // Columns wide enough for a name beside the card's Connect button and menu, never wider than the page.
    return (
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4" data-testid={`${testId}-grid`}>
        {rows.map((row) => {
          const parts = linkGroups.gridParts(row.id);
          if (parts === undefined) return <div key={row.rowId} className="contents" data-focus-row={row.rowId}>{card(row)}</div>;
          // A VM host carries its guests' toggle; a grouped device follows its
          // group's lead, with a small caption naming it (#14460, #14464, #14506).
          return (
            <div key={row.rowId} className="space-y-1" data-focus-row={row.rowId}>
              {parts.above}
              {card(row)}
              {parts.below}
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <ListOptionsOrgContext.Provider value={optionsOrgId}>
    <PageFilterFieldsContext.Provider value={facts.fields}>
    <FactInRulesContext.Provider value={facts.inRules}>
    {startChat.dialog}
    {review.dialog}
    {review.bar}
    <ObjectList<DeviceRow, DeviceListQuery>
      key={rebuilt}
      refreshToken={refreshToken}
      settledRows={settledRows}
      nextSelection={nextSelection}
      listId={listId}
      hashPrefix={hashPrefix}
      label={label}
      object={t('common:stateParts.objects.devices')}
      columns={columns}
      defaultColumns={defaultColumns as string[]}
      visitColumns={facts.visitColumns}
      source={source}
      getRowId={deviceRowId}
      getRowLabel={deviceRowName}
      getRowFacts={review.factsOf}
      narrowKey={review.narrowKey}
      selectionKey={review.selectionKey}
      rowSelection={selectable}
      bulkEmptyHint={canRunBulk ? undefined : t('devices:deviceListV2.actions.reasons.noBulkAccess')}
      // Reviewing, every decision is a button (it leads the actions, below); other lists keep the bar's default.
      bulkInlineCount={review.actions.length > 0 ? review.actions.length : undefined}
      actions={actions}
      toolbar={toolbar}
      // The bar draws the preset; a list of given rows has no bar.
      presetChip={preset && staticRows ? { label: preset.label } : undefined}
      states={emptyState ? { empty: emptyState } : undefined}
      defaultSort={defaultSort}
      sortAllowed={staticRows ? undefined : sortAllowedForClass}
      sourceKey={sourceKey}
      onMatchingPreflight={onMatchingPreflight}
      onForbiddenChange={onAccessDenied}
      selectionStore={listSelectionStore}
      liveRow={liveRow}
      // Enter on a row opens the device, as clicking its name does (#13863), on every class (#14531).
      openRowOnEnter
      arrangeRows={linkGroups.arrangeRows}
      // The fold is drawn here, so "all matching" (the server's) includes folded rows; "select page" does not.
      hiddenMatchingNote={foldedNote}
      renderBody={gridCard ? renderGrid : undefined}
      renderRowActions={hasOwnRowActions ? rowActions : undefined}
      testId={testId}
    />
    {listChanged && (
      // Below the list and sticky to the viewport bottom, so the rows above never move.
      // On a phone the bar of a selection lies at the lower edge: it then stands above that bar.
      <div className={`pointer-events-none sticky bottom-4 z-10 mt-3 flex justify-center ${hasSelection ? 'max-sm:bottom-40' : ''}`}>
        <div
          role="status"
          className="pointer-events-auto inline-flex items-center gap-3 rounded-full border bg-card px-4 py-2 text-sm shadow-lg"
          data-testid={`${testId}-changed`}
        >
          <span>{t('deviceListV2.live.changed')}</span>
          <button
            type="button"
            className="font-medium text-primary underline-offset-2 hover:underline"
            onClick={refreshAfterChange}
            data-testid={`${testId}-changed-refresh`}
          >
            {t('deviceListV2.live.refresh')}
          </button>
        </div>
      </div>
    )}
    {pendingMatching && (
      <MatchingConfirmDialog
        action={pendingMatching.action}
        resolution={pendingMatching.resolution}
        title={pendingMatching.decision?.title}
        effect={pendingMatching.decision?.message}
        onClose={() => setPendingMatching(null)}
        onConfirm={() => void confirmMatching()}
        testId={`${testId}-matching`}
      >
        {matchingNote?.(pendingMatching.action.id)}
        {pendingMatching.bitLockerBoxVisible ? (
          <RestartBitLockerChoiceBox
            visible
            checked={pendingMatching.skipBitLockerSuspend}
            onChange={(checked) => setPendingMatching((prev) => prev && { ...prev, skipBitLockerSuspend: checked })}
          />
        ) : null}
      </MatchingConfirmDialog>
    )}
    </FactInRulesContext.Provider>
    </PageFilterFieldsContext.Provider>
    </ListOptionsOrgContext.Provider>
  );
}
