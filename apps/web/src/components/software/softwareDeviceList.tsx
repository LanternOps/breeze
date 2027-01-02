/**
 * What the Software Inventory drawer gives the shared device list: the
 * application's `software` projection, the locked "installed" preset, the
 * Version column and the hash keys of the drawer's open state.
 * Plan: docs/superpowers/plans/web-ui/2026-12-11-shared-list-component.md, W4b.
 */
import type { DeviceListSoftwareProjection, FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';
import { i18n } from '@/lib/i18n';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { EMPTY_LIST_HASH_STATE, parseListHash, writeListHash } from '../shared/list/useListHashState';
import type { ListColumn } from '../shared/list/types';
import type { DeviceRow } from '../../lib/deviceList/types';
import type { DeviceAction } from '../devices/list/deviceActions';
import type { TFunction } from 'i18next';
import { SOFTWARE_REMOVAL_COLUMN_ID, softwareRemovalFilterFields } from './removal/removalColumn';

/** Preference key of the drawer's list. */
export const SOFTWARE_APP_DEVICES_LIST_ID = 'software.app-devices';

/** The sort key and column id of the application's version on a device. */
export const SOFTWARE_VERSION_COLUMN_ID = 'software.app.version';

export const SOFTWARE_APP_DEVICES_DEFAULT_COLUMNS: readonly string[] = [
  'hostname',
  'organization',
  'status',
  SOFTWARE_VERSION_COLUMN_ID,
  SOFTWARE_REMOVAL_COLUMN_ID,
  'lastSeen',
];

/**
 * Page actions the drawer adds to the standard set: Remove from devices
 * (`software-remove`, #8959) on the row menu and the bulk bar. The list gives a
 * page-only bulk action id its permission (`devices.execute`), limits and the
 * "all matching" resolution; `onRemove` gets the ticked row ids.
 */
export function softwareAppDevicesPageActions(onRemove: (rowIds: string[]) => void): DeviceAction[] {
  const agentOnly = () => ({ reason: i18n.t('devices:deviceList.agentOnlyBulkAction') });
  return [{
    id: 'software-remove',
    label: i18n.t('policies:software.removal.action'),
    appliesTo: (row) => (row.class === 'agent' ? true : agentOnly()),
    appliesToFacts: (facts) => (facts.class === 'agent' ? true : agentOnly()),
    visibleFor: (row) => row.class === 'agent',
    surfaces: ['row', 'bulk'],
    run: async (targets) => {
      if (targets.mode === 'ids' && targets.ids.length > 0) onRemove(targets.ids);
    },
  }];
}

/** The projection request for one application; an absent vendor matches only installations that report none. */
export function softwareInclude(name: string, vendor: string | null | undefined) {
  return [{ name: 'software', args: { name, vendor: vendor ?? '' } }];
}

/**
 * The drawer's locked filter and the filter "Open in Devices" carries. The
 * Devices page does not read the projection, so the link uses the catalog's
 * software fields for the same application.
 */
export function softwareInstalledPreset(name: string, vendor: string | null | undefined, siteId?: string) {
  const filter: FilterConditionGroup = {
    operator: 'AND',
    conditions: [{ field: 'software.app.installed', operator: 'equals', value: true }],
  };
  // The catalog has no "vendor is empty" match, so for an application that reports no vendor the link is a superset.
  const catalog: FilterConditionGroup['conditions'] = [{ field: 'software.installed', operator: 'equals', value: name }];
  if (vendor) catalog.push({ field: 'software.vendor', operator: 'equals', value: vendor });
  // The inventory on one site (#14521): the drawer and its Devices link list that site's devices only.
  if (siteId) {
    filter.conditions.push({ field: 'siteId', operator: 'equals', value: siteId });
    catalog.push({ field: 'siteId', operator: 'equals', value: siteId });
  }
  return {
    filter,
    label: i18n.t('policies:software.deviceDrawer.devicesWith', { name }),
    openInDevicesFilter: { operator: 'AND', conditions: catalog } as FilterConditionGroup,
  };
}

/** The fields only the drawer's projections know; the Devices page cannot read a filter that has one. */
const isProjectionField = (field: string) => field.startsWith('software.app.') || field.startsWith('softwareRemoval.');

/** Whether the filter names a field that the Devices page does not have, at any depth. */
export function hasProjectionField(filter: FilterConditionGroup | null): boolean {
  return (filter?.conditions ?? []).some((node) =>
    'conditions' in node ? hasProjectionField(node) : isProjectionField(node.field));
}

/** The versions of the application on the device, highest first. */
export function softwareVersions(row: DeviceRow): string[] {
  const software = row.projections?.software as DeviceListSoftwareProjection | undefined;
  return Array.isArray(software?.versions) ? software.versions : [];
}

export function softwareVersionColumn(): ListColumn<DeviceRow> {
  return {
    id: SOFTWARE_VERSION_COLUMN_ID,
    label: i18n.t('policies:software.deviceDrawer.version'),
    sortKey: SOFTWARE_VERSION_COLUMN_ID,
    defaultVisible: true,
    card: 'field',
    testId: 'device-col-software-app-version',
    cell: (row) => {
      const versions = softwareVersions(row);
      return (
        <span className="text-muted-foreground">{versions.length > 0 ? versions.join(', ') : '-'}</span>
      );
    },
    exportProjection: { projection: 'software', field: 'versions' },
    exportValue: (row) => softwareVersions(row).join(', ') || null,
  };
}

/** The version as a filter of the drawer's list, named so that one set by a link can be read and taken out. */
function softwareVersionFilterField(): FilterFieldDefinition {
  return {
    key: SOFTWARE_VERSION_COLUMN_ID,
    label: i18n.t('policies:software.deviceDrawer.version'),
    category: 'software',
    type: 'string',
    operators: ['equals'],
  };
}

/** What the filter bar of an application's devices offers. */
export function applicationDeviceFilterFields(t: TFunction<'policies'>): FilterFieldDefinition[] {
  return [softwareVersionFilterField(), ...softwareRemovalFilterFields(t)];
}

const MAX_VERSION_LENGTH = 100;

/** What the server's version filter compares: the leading numbers without trailing zeros, else the text. */
function versionKey(version: string): string {
  const numbers = /^v?(\d+(?:\.\d+)*)/i.exec(version.trim())?.[1];
  if (numbers === undefined) return version.trim().toLowerCase();
  return numbers.split('.').map((part) => part.replace(/^0+(?=\d)/, '')).join('.').replace(/(\.0)+$/, '');
}

/**
 * The versions of a title that open the devices counted for them. Two versions the
 * filter takes for one would open the devices of both, and "Unknown" is the server's
 * word for a version that was not reported.
 */
export function versionsWithDeviceList(versions: readonly { version: string }[]): Set<string> {
  const seen = new Map<string, number>();
  for (const { version } of versions) seen.set(versionKey(version), (seen.get(versionKey(version)) ?? 0) + 1);
  return new Set(
    versions
      .map(({ version }) => version)
      .filter((v) => v !== 'Unknown' && v.trim() !== '' && v.length <= MAX_VERSION_LENGTH && seen.get(versionKey(v)) === 1),
  );
}

/** The drawer's open state in the page hash: `#inventory&app=<name>&vendor=<vendor>`. */
export interface DrawerHashState {
  name: string;
  vendor: string | null;
}

const TABS = ['inventory', 'policies'] as const;

export function readDrawerHash(hash: string): DrawerHashState | null {
  const { params } = parseHashGrammar(hash, TABS);
  const name = params.app?.join(',') ?? '';
  if (!name) return null;
  return { name, vendor: params.vendor?.join(',') || null };
}

/** The hash with the inventory as its tab when it names none, so the page reads the link back as the inventory. */
function onInventoryTab(hash: string): string {
  const raw = hash.replace(/^#/, '');
  if (parseHashGrammar(hash, TABS).tab !== null) return hash;
  return raw ? `#inventory&${raw}` : '#inventory';
}

/** The hash with the drawer opened on `state` (or closed on null); every other key stays. */
export function writeDrawerHash(currentHash: string, state: DrawerHashState | null): string {
  return writeHashKeys(
    onInventoryTab(currentHash),
    { app: state ? [state.name] : null, vendor: state?.vendor ? [state.vendor] : null },
    TABS,
  );
}

/** The hash prefix of the drawer's device list. */
export const SOFTWARE_APP_DEVICES_HASH_PREFIX = 'devices';

/**
 * The drawer's filter after a removal is confirmed: the devices whose latest
 * removal of the title is queued (offline devices wait for a check-in),
 * running or failed. It is not scoped to one run: right after a confirm it
 * shows that run's devices plus any earlier run's devices still in one of
 * these states.
 */
export function removalProgressFilter(): FilterConditionGroup {
  return {
    operator: 'AND',
    conditions: [{ field: 'softwareRemoval.status', operator: 'in', value: ['queued', 'running', 'failed'] }],
  };
}

/** The hash with the drawer open on `state` and its list on the first page of `filter`; every other key stays. */
function filteredDrawerHash(currentHash: string, state: DrawerHashState, filter: FilterConditionGroup): string {
  const opened = writeDrawerHash(currentHash, state);
  const opts = { hashPrefix: SOFTWARE_APP_DEVICES_HASH_PREFIX };
  return writeListHash(opened, { ...parseListHash(opened, opts), filter, page: 1 }, opts);
}

/** The hash with the drawer open on `state` and its list filtered to the removal in progress; every other key stays. */
export function removalProgressHash(currentHash: string, state: DrawerHashState): string {
  return filteredDrawerHash(currentHash, state, removalProgressFilter());
}

/** The hash with the drawer open on the devices that have this version of the application; every other key stays. */
export function versionDevicesHash(currentHash: string, state: DrawerHashState, version: string): string {
  return filteredDrawerHash(currentHash, state, {
    operator: 'AND',
    conditions: [{ field: SOFTWARE_VERSION_COLUMN_ID, operator: 'equals', value: version }],
  });
}

/** The drawer's list keys (`devices.` prefix) go with it when it closes. */
const LIST_KEYS = ['filters', 'group', 'q', 'sort', 'page', 'size', 'class'].map((k) => `devices.${k}`);

/** The hash with the drawer and its list's keys removed; every other key stays. */
export function closeDrawerHash(currentHash: string): string {
  // The old Devices keys (`filtersV2`, `deviceClass`) are not listed: only the Devices lists write them.
  const owned: Record<string, string[] | null> = { app: null, vendor: null };
  for (const key of LIST_KEYS) owned[key] = null;
  return writeHashKeys(currentHash, owned, TABS);
}

/**
 * The site key in the inventory hash (`#inventory&site=<id>`, #14521), exactly
 * as spelled, or null when there is none. Not shape-checked here: a malformed
 * key must reach the site resolver and show "not found", never fall back to the
 * unfiltered list.
 */
export function readSiteHash(hash: string): string | null {
  return parseHashGrammar(hash, TABS).params.site?.join(',') || null;
}

/** The hash (no leading `#`) with the site and the page, a place in the rows of that site, removed; the tab, the drawer and every other key stay. */
export function withoutSiteHash(hash: string): string {
  const base = parseHashGrammar(hash, TABS).tab === null ? `#inventory&${hash.replace(/^#/, '')}` : hash;
  return writeHashKeys(base, { site: null, page: null }, TABS).replace(/^#/, '');
}

/** The inventory to come back to from another tab: its site, filter, search, sort and page, with no application open. */
export function inventoryTabHash(hash: string): string {
  return closeDrawerHash(onInventoryTab(hash));
}

/**
 * What of the inventory hash (no leading `#`) stays when the header switches the
 * organization: a status, a name and a sort mean the same in every one. The page
 * number and the open application belong to the list before.
 */
export function inventoryHashAcrossOrgSwitch(hash: string): string {
  const site = readSiteHash(hash);
  const { filter, unreadableFilter, search, sort, pageSize } = parseListHash(hash);
  return writeListHash(`#${site ? inventorySiteHash(site) : 'inventory'}`, {
    ...EMPTY_LIST_HASH_STATE, filter, unreadableFilter, search, sort, pageSize,
  }).replace(/^#/, '');
}

/** The inventory on one site (no leading `#`). */
export function inventorySiteHash(siteId: string): string {
  return writeHashKeys('#inventory', { site: [siteId] }, TABS).replace(/^#/, '');
}
