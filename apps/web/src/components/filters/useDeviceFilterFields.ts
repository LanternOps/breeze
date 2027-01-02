// The device filter field catalog for a FilterBuilder: FILTER_FIELDS (the
// static catalog, mirroring the backend filterEngine) plus every org/partner
// custom field definition as a `custom.<key>` field (#6594, #8843). The filter
// engine synthesises `custom.<key>` fields at evaluation time; a builder given
// only FILTER_FIELDS / DEFAULT_FILTER_FIELDS cannot offer them.
//
// Used by the device-group rule builder (DeviceGroupsPage).
// DeviceTargetSelector, ScriptExecutionModal and
// ReportBuilder still pass DEFAULT_FILTER_FIELDS.
//
// Definitions come from the shared custom field definitions store: consumers
// share one GET /custom-fields (re-attempted on the next mount after an error).
//
// `orgId` reads one organization's definitions instead of the switcher's: a
// form that writes to an organization other than the switcher's (#14310).
//
// The device facts (security, OneDrive, #15690) are offered once the server
// takes them in groups (`group` in its answer), with the operators a rule can
// hold. `alsoName` is a stored rule: the facts it holds are named whatever the
// server says, so the rule never reads as raw keys.
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  DEVICE_FACT_FAMILIES,
  DEVICE_FACTS,
  deviceFactField,
  type DeviceFactFamily,
  type DeviceFactsAnswer,
  type FilterConditionGroup,
  type FilterFieldDefinition,
} from '@breeze/shared';
import { FILTER_FIELDS } from './filterFields';
import { customFieldToFilterField } from '../devices/filterFields';
import { useCustomFieldDefinitionsFor } from '../devices/useListCustomFieldDefinitions';
import { DEFAULT_FACT_LIMITS, factFilterFields, filterConditions, usedFactFamilies } from '../devices/facts/factRequest';
import { DEVICE_FACT_COLUMNS, factFamilyLabel } from '../devices/facts/index';
import { useDeviceFacts } from '../devices/facts/useDeviceFacts';

/** The family's fields as a group's rule takes them, whatever this server says. */
function ruleFields(family: DeviceFactFamily, t: TFunction): FilterFieldDefinition[] {
  const answer: DeviceFactsAnswer = { families: { [family]: { list: true, group: true } }, searchAlso: [], limits: DEFAULT_FACT_LIMITS };
  return factFilterFields(family, { answer }, DEVICE_FACT_COLUMNS[family].filterLabels(t), factFamilyLabel(family, t))
    .map(({ inRules: _inRules, ...field }) => ({ ...field, operators: [...(deviceFactField(field.key)?.groupOperators ?? field.operators)] }));
}

export function useDeviceFilterFields(
  orgId: string | null = null,
  { alsoName }: { alsoName?: FilterConditionGroup | null } = {},
): FilterFieldDefinition[] {
  const definitions = useCustomFieldDefinitionsFor(orgId);
  const { t: translate } = useTranslation(['factsSecurity', 'factsOnedrive']);
  const t = translate as unknown as TFunction;
  const { answer } = useDeviceFacts();
  // By name, so an equal rule built again on each render keeps the list.
  const named = usedFactFamilies({ filter: alsoName }).length > 0
    ? [...new Set(filterConditions(alsoName).map(({ field }) => field))].sort().join('\n')
    : '';

  return useMemo(() => {
    const names = new Set(named.split('\n'));
    const facts = DEVICE_FACT_FAMILIES.flatMap((family) => {
      const open = DEVICE_FACTS[family].groupUse && answer?.families[family]?.group === true;
      return ruleFields(family, t).filter((field) => open || names.has(field.key));
    });
    return definitions.length > 0 || facts.length > 0
      ? [...FILTER_FIELDS, ...facts, ...definitions.map(customFieldToFilterField)]
      : FILTER_FIELDS;
  }, [definitions, answer, named, t]);
}
