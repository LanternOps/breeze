// The filter fields of Printers. The browser holds every printer, so what they
// mean is `matchesPrinterRow` in printerRows.ts.
import type { TFunction } from 'i18next';
import type { FilterConditionGroup, FilterFieldDefinition, PrinterState } from '@breeze/shared';
import type { ProfileNamesState } from '../discovery/profileNames';
import type { FilterSupports } from '../shared/filter/types';
import {
  networkAssetFilterSupports,
  ownField,
  placeFields,
  ruleChoices,
  withHeldChoices,
  type NetworkAssetFilterChoices,
} from './networkAssetFilters';

/** The organizations (null with one) and sites of the printers in the answer. */
export type PrinterFilterChoices = Pick<NetworkAssetFilterChoices, 'organizations' | 'sites'>;

export function printerFields(t: TFunction, choices: PrinterFilterChoices): FilterFieldDefinition[] {
  const states: Record<PrinterState, string> = {
    critical: t('monitoring:severities.critical'),
    low: t('monitoring:severities.low'),
    not_reporting: t('monitoring:printers.state.notReporting'),
    no_supply_data: t('monitoring:printers.state.noSupplyData'),
    ok: t('patches:patchComplianceView.status.ok'),
    not_monitored: t('monitoring:printers.state.notMonitored'),
  };
  return [
    { ...ownField(t, 'printerState'), label: t('networkAssets:filters.printerState'), type: 'enum', ...ruleChoices('printerState', (v) => states[v as PrinterState]) },
    { ...ownField(t, 'runsOutWithinDays'), label: t('networkAssets:filters.runsOutWithin'), type: 'number' },
    ...placeFields(t, choices),
    { ...ownField(t, 'model'), label: t('networkAssets:columns.model'), type: 'string' },
  ];
}

/** The fields of the filter bar: what the page can choose from, and what the filter names besides. */
export function printerFilterFields(
  t: TFunction,
  choices: PrinterFilterChoices,
  filter: FilterConditionGroup | null,
  names?: ProfileNamesState,
): FilterFieldDefinition[] {
  return withHeldChoices(t, printerFields(t, choices), filter, names);
}

export const printerSupports: FilterSupports = networkAssetFilterSupports('printers');
