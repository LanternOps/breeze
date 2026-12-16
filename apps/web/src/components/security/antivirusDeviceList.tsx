/**
 * The Antivirus page's part of the shared device list: provider, status and
 * real-time protection columns, their filter fields and quick filters.
 * Plan: docs/superpowers/plans/web-ui/2026-12-11-shared-list-component.md, W6b item 3.
 */
import type { TFunction } from 'i18next';
import type { DeviceListSecurityState, FilterFieldDefinition } from '@breeze/shared';
import type { DeviceRow } from '../../lib/deviceList/types';
import type { QuickFilter } from '../devices/DeviceFilterToolbar';
import type { ListColumn } from '../shared/list/types';
import { ANTIVIRUS_PROVIDERS } from './antivirusProviders';
import { Blank, Pill, osQuickFilters, quickFilter, securityFilterField, securityStatusOf, type PillTone } from './securityDeviceList';

// Keys are namespace-qualified (`security:`) so the key-usage guard resolves them;
// this module has no useTranslation() of its own.
type T = TFunction<'security'>;

/** Preference key of the list. */
export const ANTIVIRUS_LIST_ID = 'security.antivirus';

/**
 * Healthiest first: protected, offline, at risk, unprotected. The ascending
 * order of the projection's `securityStatus.status` sort key is exactly this.
 */
export const ANTIVIRUS_STATES: readonly DeviceListSecurityState[] = ['protected', 'offline', 'at_risk', 'unprotected'];
export const ANTIVIRUS_DEFAULT_SORT = { key: 'securityStatus.status', dir: 'asc' } as const;

export const ANTIVIRUS_DEFAULT_COLUMNS: readonly string[] = [
  'hostname',
  'os',
  'antivirusProvider',
  'antivirusStatus',
  'antivirusRealTime',
];

const STATE_TONE: Record<DeviceListSecurityState, PillTone> = {
  protected: 'green',
  at_risk: 'amber',
  unprotected: 'red',
  offline: 'slate',
};

function stateLabel(t: T, state: DeviceListSecurityState): string {
  switch (state) {
    case 'protected': return t('security:securityAntivirusPage.protected');
    case 'at_risk': return t('security:securityAntivirusPage.atRisk');
    case 'unprotected': return t('security:securityAntivirusPage.unprotected');
    case 'offline': return t('security:securityAntivirusPage.offline');
  }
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
        if (!provider) return <Blank />;
        return <span className="text-sm" data-testid={`antivirus-provider-${row.id}`}>{providerLabel(t, provider)}</span>;
      },
    },
    {
      id: 'antivirusStatus',
      label: t('security:securityAntivirusPage.status'),
      sortKey: 'securityStatus.status',
      card: 'subtitle',
      testId: 'device-col-antivirusStatus',
      exportProjection: { projection: 'securityStatus', field: 'status' },
      exportValue: (row) => securityStatusOf(row)?.status ?? null,
      cell: (row) => {
        const status = securityStatusOf(row)?.status;
        if (!status) return <Blank />;
        return <Pill tone={STATE_TONE[status] ?? 'slate'} testId={`antivirus-status-${row.id}`}>{stateLabel(t, status)}</Pill>;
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
        if (on === true) return <span className="text-sm text-emerald-600" data-testid={testId}>{t('security:securityAntivirusPage.active')}</span>;
        if (on === false) return <span className="text-sm text-red-600" data-testid={testId}>{t('security:securityAntivirusPage.inactive')}</span>;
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
    securityFilterField('status', t('security:securityAntivirusPage.status'), {
      values: ANTIVIRUS_STATES,
      labels: Object.fromEntries(ANTIVIRUS_STATES.map((state) => [state, stateLabel(t, state)])),
    }),
    securityFilterField('realTimeProtection', t('security:securityAntivirusPage.realTime'), 'boolean'),
  ];
}

/** The status and OS selects, as one-click filters. */
export function antivirusQuickFilters(t: T): QuickFilter[] {
  return [
    ...(['protected', 'at_risk', 'unprotected', 'offline'] as const).map((state) =>
      quickFilter(`status-${state}`, stateLabel(t, state), { field: 'securityStatus.status', operator: 'equals', value: state }),
    ),
    ...osQuickFilters({
      windows: t('security:securityAntivirusPage.windows'),
      macos: t('security:securityAntivirusPage.macos'),
      linux: t('security:securityAntivirusPage.linux'),
    }),
  ];
}
