/**
 * The Antivirus page's part of the shared device list: its default columns and
 * order, quick filters and tiles. The columns and filter fields are those of
 * every device list (`devices/facts/security.tsx`).
 * Plan: docs/superpowers/plans/web-ui/2026-12-11-shared-list-component.md, W6b item 3.
 */
import type { TFunction } from 'i18next';
import type { DeviceListAntivirusState, DeviceListCountsRequest, FilterCondition } from '@breeze/shared';
import type { DeviceListContext } from '../../lib/deviceList/deviceListClient';
import type { QuickFilter } from '../devices/DeviceFilterToolbar';
import { ANTIVIRUS_PROVIDERS } from './antivirusProviders';
import { NOT_REPORTED_CONDITION, osQuickFilters, quickFilter } from './securityDeviceList';
import { MAX_TILES_PER_REQUEST, securityTilesRequest, type TileConditions } from './securityTiles';

// Keys are namespace-qualified (`security:`) so the key-usage guard resolves them;
// this module has no useTranslation() of its own.
type T = TFunction<'security'>;

/** Preference key of the list. */
export const ANTIVIRUS_LIST_ID = 'security.antivirus';

/**
 * Healthiest first: protected, unknown, unprotected (#14548). The status is the
 * antivirus-only one (real-time protection and active threats), so firewall,
 * encryption and the device's state never move it. Devices that sent no
 * security report come after them, in either direction.
 */
export const ANTIVIRUS_DEFAULT_SORT = { key: 'securityStatus.antivirusStatus', dir: 'asc' } as const;

export const ANTIVIRUS_DEFAULT_COLUMNS: readonly string[] = [
  'hostname',
  'os',
  'antivirusProvider',
  'antivirusStatus',
  'antivirusRealTime',
];

function stateLabel(t: T, state: DeviceListAntivirusState): string {
  switch (state) {
    case 'protected': return t('security:securityAntivirusPage.protected');
    case 'unprotected': return t('security:securityAntivirusPage.unprotected');
    case 'unknown': return t('security:securityAntivirusPage.statusUnknown');
  }
}

/** A provider's display name: failed collection (`unknown`) is localized; the rest are product names (#8538). */
export function providerLabel(t: T, provider: { id: string; name: string }): string {
  return provider.id === 'unknown' ? t('security:securityAntivirusPage.unknown') : provider.name;
}

/** The status quick filter's condition, which its tile counts too. */
const statusIs = (state: DeviceListAntivirusState): FilterCondition => ({ field: 'securityStatus.antivirusStatus', operator: 'equals', value: state });

/** The status and OS selects, as one-click filters. */
export function antivirusQuickFilters(t: T): QuickFilter[] {
  return [
    ...(['protected', 'unprotected', 'unknown'] as const).map((state) =>
      quickFilter(`status-${state}`, stateLabel(t, state), statusIs(state)),
    ),
    ...osQuickFilters({
      windows: t('security:securityAntivirusPage.windows'),
      macos: t('security:securityAntivirusPage.macos'),
      linux: t('security:securityAntivirusPage.linux'),
    }),
  ];
}

/**
 * The tiles (#13852), one counts request: the list's total and the condition
 * of each status quick filter and of "Not reported", so each tile is the list's
 * total under that filter and the four partition the list.
 */
export const ANTIVIRUS_TILES = {
  total: null,
  protected: statusIs('protected'),
  unprotected: statusIs('unprotected'),
  unknown: statusIs('unknown'),
  notReported: NOT_REPORTED_CONDITION,
} satisfies TileConditions<string>;

/**
 * The provider breakdown: one count per provider the filter takes, in requests
 * of at most 8, keyed by position (a count key takes no `_`). A device with no
 * security report has no provider and is in none.
 */
export function antivirusProviderRequests(context: DeviceListContext): Array<{ request: DeviceListCountsRequest; providers: Record<string, string> }> {
  const out: Array<{ request: DeviceListCountsRequest; providers: Record<string, string> }> = [];
  for (let i = 0; i < ANTIVIRUS_PROVIDERS.length; i += MAX_TILES_PER_REQUEST) {
    const chunk = ANTIVIRUS_PROVIDERS.slice(i, i + MAX_TILES_PER_REQUEST);
    const providers = Object.fromEntries(chunk.map((provider, j) => [`provider${i + j}`, provider.id]));
    const tiles = Object.fromEntries(Object.entries(providers).map(([key, id]): [string, FilterCondition] =>
      [key, { field: 'securityStatus.provider', operator: 'equals', value: id }]));
    out.push({ request: securityTilesRequest(context, tiles), providers });
  }
  return out;
}
