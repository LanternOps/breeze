// The vaults of the Vault tab: how a row is read, and what the list can be
// filtered by. Every vault of the organization is in the browser.
import type { TFunction } from 'i18next';
import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';
import type { FilterSupports, QuickFilter } from '../shared/filter/types';
import type { ListQueryState } from '../shared/list/types';
import { writeListHash, EMPTY_LIST_HASH_STATE } from '../shared/list/useListHashState';
import { asksForKnownValues, meetsValueFilter, valueFilterSupports } from './valueFilter';

type T = TFunction<'backup'>;

const VAULT_TYPES = ['local', 'usb', 'smb'] as const;
export type VaultType = (typeof VAULT_TYPES)[number];

/** What the Status column says: an inactive vault does not sync, whatever its last sync was. */
const VAULT_STATES = ['syncing', 'completed', 'failed', 'never', 'inactive'] as const;
export type VaultState = (typeof VAULT_STATES)[number];

export type Vault = {
  id: string;
  deviceId: string;
  /** The device by name, or the start of its id. Empty when the vault names none. */
  deviceLabel: string;
  deviceHostname: string | null;
  vaultPath: string;
  type: VaultType;
  state: VaultState;
  lastSyncAt: string | null;
  sizeBytes: number | null;
  retentionCount: number | null;
  active: boolean;
  lastSyncError: string | null;
};

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const number = (value: unknown): number | null => (typeof value === 'number' ? value : null);

function syncState(raw: unknown): VaultState {
  const status = `${raw ?? ''}`.toLowerCase();
  if (status === 'pending' || status === 'running') return 'syncing';
  return status === 'completed' || status === 'failed' ? status : 'never';
}

export function readVault(item: unknown): Vault {
  const raw = item as Record<string, unknown>;
  const active = raw.isActive !== false;
  const deviceId = String(raw.deviceId ?? '');
  return {
    id: String(raw.id ?? ''),
    deviceId,
    deviceLabel: text(raw.deviceName) ?? deviceId.slice(0, 8),
    deviceHostname: text(raw.deviceHostname),
    vaultPath: String(raw.vaultPath ?? ''),
    type: raw.vaultType === 'smb' || raw.vaultType === 'usb' ? raw.vaultType : 'local',
    state: active ? syncState(raw.lastSyncStatus) : 'inactive',
    lastSyncAt: text(raw.lastSyncAt),
    sizeBytes: number(raw.syncSizeBytes) ?? number(raw.sizeBytes),
    retentionCount: number(raw.retentionCount),
    active,
    lastSyncError: text(raw.lastSyncError),
  };
}

export const vaultStateLabels = (t: T): Record<VaultState, string> => ({
  syncing: t('backup:vaultDashboard.state.syncing'),
  completed: t('backup:vaultDashboard.state.completed'),
  failed: t('backup:vaultDashboard.state.failed'),
  never: t('backup:vaultDashboard.state.never'),
  inactive: t('backup:vaultDashboard.inactive'),
});

export const vaultTypeLabels = (t: T): Record<VaultType, string> => ({
  local: t('backup:deviceVaultStatus.types.local'),
  usb: t('backup:deviceVaultStatus.types.usb'),
  smb: t('backup:vaultDashboard.smbUnsupported'),
});

export function vaultFilterFields(t: T): FilterFieldDefinition[] {
  const own = { category: 'vault', categoryLabel: t('backup:vaultDashboard.localVaults'), type: 'enum' as const, operators: ['equals' as const, 'in' as const] };
  return [
    { ...own, key: 'status', label: t('backup:vaultDashboard.status'), enumValues: [...VAULT_STATES], enumLabels: vaultStateLabels(t) },
    { ...own, key: 'type', label: t('backup:vaultDashboard.type'), enumValues: [...VAULT_TYPES], enumLabels: vaultTypeLabels(t) },
  ];
}

const statusIs = (value: VaultState): FilterCondition => ({ field: 'status', operator: 'equals', value });

export function vaultQuickFilters(t: T): QuickFilter[] {
  const labels = vaultStateLabels(t);
  return (['failed', 'inactive'] as const).map((id) => ({ id, label: labels[id], condition: statusIs(id) }));
}

const isOneOf = (known: readonly unknown[]) => (value: unknown): boolean => known.includes(value);

export const vaultFilterSupports = (reason: string): FilterSupports => valueFilterSupports(
  (condition) => (condition.field === 'status' && asksForKnownValues(condition, isOneOf(VAULT_STATES)))
    || (condition.field === 'type' && asksForKnownValues(condition, isOneOf(VAULT_TYPES))),
  reason,
);

/** Whether the vault is in the list. The search looks in its device and its path. */
export function matchesVault(vault: Vault, { filter, search }: Pick<ListQueryState, 'filter' | 'search'>): boolean {
  const query = search.trim().toLowerCase();
  if (query !== '' && ![vault.deviceLabel, vault.deviceHostname ?? '', vault.vaultPath].some((part) => part.toLowerCase().includes(query))) return false;
  return filter === null || meetsValueFilter(filter, (field) => (field === 'status' ? vault.state : vault.type));
}

/** The address of the Vault tab with every vault, or with those in one state. */
export function vaultListHash(state?: VaultState): string {
  const filter: FilterConditionGroup | null = state ? { operator: 'AND', conditions: [statusIs(state)] } : null;
  return writeListHash('#vault', { ...EMPTY_LIST_HASH_STATE, filter });
}
