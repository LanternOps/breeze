/**
 * The device list (feature #13852, plan W2c): the shared `ObjectList` core with
 * the device preset (W2b's client, columns and actions) and the Devices filter
 * toolbar. Every page that lists devices mounts this component.
 *
 * - Rows come from `POST /devices/query`, read one page at a time. This wave
 *   reads agents only; the class segment arrives with the server's classes.
 * - A `preset` is a locked filter ANDed with the user's (preset first), shown
 *   as a chip, with an "Open in Devices" link that carries both.
 * - Actions are W2b's registry; `run` hands the page's handler the ticked rows.
 *   `pageActions` are added after the standard ones and cannot replace one.
 * - Links and settings from the current Devices page carry over: the old hash
 *   keys are adopted before the first request and the new keys are written to
 *   the old ones too (C8); the old local column and page-size settings seed this
 *   account's list settings once, when it has none on the server or locally.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { DeviceListQuery, FilterConditionGroup } from '@breeze/shared';
import { ObjectList, type ListToolbarApi } from '../../shared/list/ObjectList';
import type { ActionTargets, ListSource, ObjectAction } from '../../shared/list/types';
import { EMPTY_LIST_HASH_STATE, writeListHash } from '../../shared/list/useListHashState';
import { listPreferencesStorageKey } from '../../shared/list/useListPreferences';
import { showToast } from '../../shared/Toast';
import {
  combinePresetFilter,
  deviceRowId,
  loadDevicePage,
  toDeviceListQuery,
  type DeviceListContext,
} from '../../../lib/deviceList/deviceListClient';
import type { DeviceRow } from '../../../lib/deviceList/types';
import { usePermissions } from '../../../lib/permissions';
import { URL_CHANGE_EVENT, replaceUrl } from '../../../lib/replaceUrl';
import { useAuthStore } from '../../../stores/auth';
import { useCustomFieldDefinitionsStore } from '../../../stores/customFieldDefinitions';
import { DeviceFilterToolbar, type DeviceFilterToolbarProps } from '../DeviceFilterToolbar';
import { useDeviceAttentionCounts } from '../deviceAttentionCounts';
import { buildDeviceActions, deviceRowFacts, type DeviceAction, type DeviceActionId } from './deviceActions';
import { DEVICE_LIST_DEFAULT_COLUMNS, useDeviceColumns } from './deviceColumns';
import { adoptLegacyDeviceHash, mirrorLegacyDeviceHash } from './legacyHash';
import { DEVICES_LIST_ID, ORG_DEVICES_LIST_ID, takeLegacyDeviceListPreferences } from './legacyStorage';

/** A page's handler for one action: the ticked rows it applies to. */
export type DeviceRowsHandler = (rows: DeviceRow[]) => void | Promise<void>;

export interface DeviceListViewProps {
  /** Preference key; also picks which old local settings seed it. */
  listId?: string;
  /** Prefix of the list's hash keys; set when the page has another list or tab state. */
  hashPrefix?: string;
  /** Accessible name of the table; defaults to "Devices". */
  label?: string;
  context: DeviceListContext;
  /** A locked filter: ANDed with the user's filter and shown as a chip. */
  preset?: { filter: FilterConditionGroup; label: string };
  /** One handler per action the page supports; an action without one is left out. */
  handlers: Partial<Record<DeviceActionId, DeviceRowsHandler>>;
  /** Page-specific actions, added after the standard ones. An id the standard set uses is ignored. */
  pageActions?: DeviceAction[];
  /** `ENABLE_ENDPOINT_MESSAGING`. */
  messagingEnabled: boolean;
  /** What the empty list says to do next (Devices: add a device). */
  emptyState?: ReactNode;
  includeDecommissioned?: boolean;
  /** Value pickers and the software search of the filter toolbar. */
  toolbarOptions?: Pick<DeviceFilterToolbarProps, 'orgs' | 'sites' | 'groups' | 'softwareOptions' | 'onSoftwareSearch'>;
  /** Drawn at the end of the toolbar row (the Devices page's list and grid toggle). */
  toolbarEnd?: ReactNode;
  effectiveAgentVersionByOrgId?: Record<string, string | null>;
  /** A change reads the list again. */
  refreshKey?: number;
  /** Each page of rows as it arrives, so the page's handlers know the rows they act on. */
  onRowsLoaded?: (rows: DeviceRow[]) => void;
  testId?: string;
}

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

const LEGACY_LIST_IDS: ReadonlySet<string> = new Set([DEVICES_LIST_ID, ORG_DEVICES_LIST_ID]);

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

/** `/devices` with the preset and the user's filter and search, in the new keys and the old one. */
export function openInDevicesHref(
  preset: FilterConditionGroup,
  filter: FilterConditionGroup | null,
  search: string,
): string {
  const combined = combinePresetFilter(preset, filter) ?? null;
  const hash = writeListHash('', { ...EMPTY_LIST_HASH_STATE, filter: combined, search });
  const both = mirrorLegacyDeviceHash(hash) ?? hash;
  return `/devices${both}`;
}

export function DeviceListView(props: DeviceListViewProps) {
  const {
    listId = DEVICES_LIST_ID,
    hashPrefix,
    context,
    preset,
    handlers,
    pageActions,
    messagingEnabled,
    emptyState,
    includeDecommissioned = false,
    toolbarOptions,
    toolbarEnd,
    effectiveAgentVersionByOrgId,
    refreshKey = 0,
    onRowsLoaded,
    testId = 'devices-list-v2',
  } = props;
  const { t } = useTranslation('devices');
  const label = props.label ?? t('deviceListV2.label');

  // Old hash keys and old local settings are adopted before the list's first
  // render reads either (the list adopts the hash in its own layout effect).
  const [ready, setReady] = useState(false);
  useIsomorphicLayoutEffect(() => {
    adoptLegacyDeviceHash({ prefix: hashPrefix });
    seedLegacyPreferences(useAuthStore.getState().user?.id, listId);
    setReady(true);
    // Once per mount: later hash changes are the list's own.
  }, []);

  // Every URL change the list makes is written to the old keys too.
  useEffect(() => {
    if (!ready || typeof window === 'undefined') return undefined;
    const sync = () => {
      const next = mirrorLegacyDeviceHash(window.location.hash, { prefix: hashPrefix });
      if (next !== null) replaceUrl(`${window.location.pathname}${window.location.search}${next}`);
    };
    sync();
    window.addEventListener(URL_CHANGE_EVENT, sync);
    window.addEventListener('hashchange', sync);
    return () => {
      window.removeEventListener(URL_CHANGE_EVENT, sync);
      window.removeEventListener('hashchange', sync);
    };
  }, [ready, hashPrefix]);

  // Rows the list has shown, by row id, so an action on ticked rows can hand
  // the page the rows themselves (a ticked row's page may be gone).
  const seenRows = useRef(new Map<string, DeviceRow>());
  const [pageDeviceIds, setPageDeviceIds] = useState<string[]>([]);
  const onRowsLoadedRef = useRef(onRowsLoaded);
  onRowsLoadedRef.current = onRowsLoaded;

  const presetFilter = preset?.filter ?? null;
  const source = useMemo<ListSource<DeviceRow, DeviceListQuery>>(
    () => ({
      kind: 'server',
      // This wave reads agents only: a class in the URL is not sent.
      toServerQuery: (state) =>
        toDeviceListQuery({ ...state, cls: undefined }, context, { preset: presetFilter, includeDecommissioned }),
      load: async (query, signal) => {
        const page = await loadDevicePage(query, signal);
        for (const row of page.rows) seenRows.current.set(row.rowId, row);
        setPageDeviceIds(page.rows.map((row) => row.id));
        onRowsLoadedRef.current?.(page.rows);
        return page;
      },
    }),
    [context, presetFilter, includeDecommissioned],
  );

  const attention = useDeviceAttentionCounts(pageDeviceIds, pageDeviceIds.length > 0);
  const customFields = useCustomFieldDefinitionsStore((s) => s.definitions);
  const fetchCustomFields = useCustomFieldDefinitionsStore((s) => s.fetchCustomFieldDefinitions);
  useEffect(() => {
    void fetchCustomFields();
  }, [fetchCustomFields]);
  const columns = useDeviceColumns({ attention, customFields, effectiveAgentVersionByOrgId });

  // Handlers are read when an action runs, so a page passing a new object each
  // render does not rebuild the actions; the set of ids does.
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const handlerIds = (Object.keys(handlers) as DeviceActionId[]).filter((id) => handlers[id]).sort();
  const handlerKey = handlerIds.join(',');
  const { can, permissions } = usePermissions();

  const actions = useMemo<ObjectAction<DeviceRow, DeviceListQuery>[]>(() => {
    const wrap = (id: DeviceActionId) => async (targets: ActionTargets<DeviceListQuery>) => {
      if (targets.mode !== 'ids') {
        showToast({ type: 'warning', message: t('deviceListV2.matchingNotAvailable') });
        return;
      }
      const rows = targets.ids
        .map((rowId) => seenRows.current.get(rowId))
        .filter((row): row is DeviceRow => row !== undefined);
      const handler = handlersRef.current[id];
      if (!handler || rows.length !== targets.ids.length) {
        // Every ticked row was read by this list and every offered action has a
        // handler, so this is a fault: say so rather than doing nothing.
        console.error(`[devices] action "${id}" could not resolve its rows or handler`, {
          ticked: targets.ids.length,
          resolved: rows.length,
          hasHandler: Boolean(handler),
        });
        showToast({ type: 'error', message: t('common:list.actionFailed') });
        return;
      }
      await handler(rows);
    };
    const wrapped: Partial<Record<DeviceActionId, (targets: ActionTargets<DeviceListQuery>) => Promise<void>>> = {};
    for (const id of handlerKey ? (handlerKey.split(',') as DeviceActionId[]) : []) wrapped[id] = wrap(id);
    const standard = buildDeviceActions({ t, can, handlers: wrapped, messagingEnabled });
    const taken = new Set(standard.map((a) => a.id));
    const extra = (pageActions ?? []).filter((a) => {
      if (!taken.has(a.id)) return true;
      if (import.meta.env.DEV) console.warn(`[devices] page action "${a.id}" uses a standard action's id and is ignored.`);
      return false;
    });
    return [...standard, ...extra];
    // `can` is rebuilt every render; `permissions` is what it reads.
  }, [t, permissions, handlerKey, messagingEnabled, pageActions]);

  const toolbar = (api: ListToolbarApi) => (
    <>
      <DeviceFilterToolbar
        value={api.filter}
        onChange={api.setFilter}
        listFilters={{ search: api.search }}
        onListFiltersChange={(next) => api.setSearch(next.search)}
        {...toolbarOptions}
      />
      {preset && (
        <a
          href={openInDevicesHref(preset.filter, api.filter, api.search)}
          className="text-sm font-medium text-primary underline-offset-2 hover:underline"
          data-testid={`${testId}-open-in-devices`}
        >
          {t('deviceListV2.openInDevices')}
        </a>
      )}
      {toolbarEnd}
    </>
  );

  if (!ready) return null;

  return (
    <ObjectList<DeviceRow, DeviceListQuery>
      key={refreshKey}
      listId={listId}
      hashPrefix={hashPrefix}
      label={label}
      columns={columns}
      defaultColumns={DEVICE_LIST_DEFAULT_COLUMNS as string[]}
      source={source}
      getRowId={deviceRowId}
      getRowLabel={(row) => row.displayName || row.hostname}
      getRowFacts={deviceRowFacts}
      actions={actions}
      toolbar={toolbar}
      presetChip={preset ? { label: preset.label } : undefined}
      states={emptyState ? { empty: emptyState } : undefined}
      testId={testId}
    />
  );
}
