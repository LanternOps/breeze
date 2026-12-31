/**
 * The Antivirus page's part of the shared device list: provider, status and
 * real-time protection columns, their filter fields and quick filters.
 * Plan: docs/superpowers/plans/web-ui/2026-12-11-shared-list-component.md, W6b item 3.
 */
import type { TFunction } from 'i18next';
import type { DeviceListAntivirusState, DeviceListCountsRequest, FilterCondition, FilterFieldDefinition } from '@breeze/shared';
import type { DeviceListContext } from '../../lib/deviceList/deviceListClient';
import type { DeviceRow } from '../../lib/deviceList/types';
import type { QuickFilter } from '../devices/DeviceFilterToolbar';
import type { ListColumn } from '../shared/list/types';
import { ANTIVIRUS_PROVIDERS } from './antivirusProviders';
import { Blank, NOT_REPORTED_CONDITION, Pill, osQuickFilters, quickFilter, securityFilterField, securityReportFilterField, securityStatusOf, type PillTone } from './securityDeviceList';
import { MAX_TILES_PER_REQUEST, securityTilesRequest, type TileConditions } from './securityTiles';

// Keys are namespace-qualified (`security:`) so the key-usage guard resolves them;
// this module has no useTranslation() of its own.
type T = TFunction<'security'>;

/** Preference key of the list. */
export const ANTIVIRUS_LIST_ID = 'security.antivirus';

/**
 * Healthiest first: protected, unknown, unprotected (#14548). The status is the
 * antivirus-only one (real-time protection and active threats), so firewall,
 * encryption and the device's state never move it. The ascending order of the
 * projection's `securityStatus.antivirusStatus` sort key is exactly this, with
 * the devices that sent no security report after them, in either direction.
 */
export const ANTIVIRUS_STATES: readonly DeviceListAntivirusState[] = ['protected', 'unknown', 'unprotected'];
export const ANTIVIRUS_DEFAULT_SORT = { key: 'securityStatus.antivirusStatus', dir: 'asc' } as const;

export const ANTIVIRUS_DEFAULT_COLUMNS: readonly string[] = [
  'hostname',
  'os',
  'antivirusProvider',
  'antivirusStatus',
  'antivirusRealTime',
];

const STATE_TONE: Record<DeviceListAntivirusState, PillTone> = {
  protected: 'green',
  unprotected: 'red',
  unknown: 'slate',
};

function stateLabel(t: T, state: DeviceListAntivirusState): string {
  switch (state) {
    case 'protected': return t('security:securityAntivirusPage.protected');
    case 'unprotected': return t('security:securityAntivirusPage.unprotected');
    case 'unknown': return t('security:securityAntivirusPage.statusUnknown');
  }
}

/** The marker beside the status of a device that is offline or updating; the status itself is its last one. */
function deviceStateLabel(t: T, status: string): string | null {
  if (status === 'offline') return t('security:securityAntivirusPage.offline');
  if (status === 'updating') return t('security:securityAntivirusPage.updating');
  return null;
}

/** A provider's display name: failed collection (`unknown`) is localized; the rest are product names (#8538). */
export function providerLabel(t: T, provider: { id: string; name: string }): string {
  return provider.id === 'unknown' ? t('security:securityAntivirusPage.unknown') : provider.name;
}

/** Provider, status and real-time protection, sorted on the server by the projection's keys. */
export function antivirusColumns(t: T): ListColumn<DeviceRow>[] {
  return [
    {
      id: 'antivirusProvider',
      label: t('security:securityAntivirusPage.provider'),
      sortKey: 'securityStatus.provider',
      card: 'field',
      testId: 'device-col-antivirusProvider',
      exportProjection: { projection: 'securityStatus', field: 'provider' },
      exportValue: (row) => {
        const provider = securityStatusOf(row)?.provider;
        return provider ? providerLabel(t, provider) : null;
      },
      cell: (row) => {
        const provider = securityStatusOf(row)?.provider;
        // A device with no security report has no provider, never "Other" (#13852).
        if (!provider) return <Blank testId={`antivirus-provider-${row.id}`} />;
        return <span className="text-sm" data-testid={`antivirus-provider-${row.id}`}>{providerLabel(t, provider)}</span>;
      },
    },
    {
      id: 'antivirusStatus',
      label: t('security:securityAntivirusPage.status'),
      sortKey: 'securityStatus.antivirusStatus',
      card: 'subtitle',
      testId: 'device-col-antivirusStatus',
      exportProjection: { projection: 'securityStatus', field: 'antivirusStatus' },
      exportValue: (row) => securityStatusOf(row)?.antivirusStatus ?? null,
      cell: (row) => {
        const status = securityStatusOf(row)?.antivirusStatus;
        if (!status) return <Blank testId={`antivirus-status-${row.id}`} />;
        const marker = deviceStateLabel(t, row.status);
        return (
          <span className="inline-flex items-center gap-1.5">
            <Pill tone={STATE_TONE[status] ?? 'slate'} testId={`antivirus-status-${row.id}`}>{stateLabel(t, status)}</Pill>
            {marker && (
              <span className="text-xs text-muted-foreground" data-testid={`antivirus-device-state-${row.id}`}>{marker}</span>
            )}
          </span>
        );
      },
    },
    {
      id: 'antivirusRealTime',
      label: t('security:securityAntivirusPage.realTime'),
      sortKey: 'securityStatus.realTimeProtection',
      card: 'field',
      testId: 'device-col-antivirusRealTime',
      exportProjection: { projection: 'securityStatus', field: 'realTimeProtection' },
      exportValue: (row) => {
        const on = securityStatusOf(row)?.realTimeProtection;
        return on === undefined || on === null ? null : String(on);
      },
      cell: (row) => {
        const on = securityStatusOf(row)?.realTimeProtection;
        const testId = `antivirus-realtime-${row.id}`;
        // A reading the device did not give stays blank, never "Inactive" (#8252).
        if (on === true) return <span className="text-sm text-success-ink" data-testid={testId}>{t('security:securityAntivirusPage.active')}</span>;
        if (on === false) return <span className="text-sm text-destructive-ink" data-testid={testId}>{t('security:securityAntivirusPage.inactive')}</span>;
        return <Blank testId={testId} />;
      },
    },
  ];
}

/** Provider (every id the server takes), status and real-time protection. */
export function antivirusFilterFields(t: T): FilterFieldDefinition[] {
  return [
    securityFilterField('provider', t('security:securityAntivirusPage.provider'), {
      values: ANTIVIRUS_PROVIDERS.map((p) => p.id),
      labels: Object.fromEntries(ANTIVIRUS_PROVIDERS.map((p) => [p.id, providerLabel(t, p)])),
    }),
    securityFilterField('antivirusStatus', t('security:securityAntivirusPage.status'), {
      values: ANTIVIRUS_STATES,
      labels: Object.fromEntries(ANTIVIRUS_STATES.map((state) => [state, stateLabel(t, state)])),
    }),
    securityFilterField('realTimeProtection', t('security:securityAntivirusPage.realTime'), 'boolean'),
    securityReportFilterField(t),
  ];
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
