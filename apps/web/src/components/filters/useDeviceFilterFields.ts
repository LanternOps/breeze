// The device filter field catalog for a FilterBuilder: FILTER_FIELDS (the
// static catalog, mirroring the backend filterEngine) plus every org/partner
// custom field definition as a `custom.<key>` field (#6594, #8843). The filter
// engine synthesises `custom.<key>` fields at evaluation time; a builder given
// only FILTER_FIELDS / DEFAULT_FILTER_FIELDS cannot offer them.
//
// Used by DeviceFilterBar and the device-group rule builder (DeviceGroupsPage).
// DeviceTargetSelector, ScriptExecutionModal and
// ReportBuilder still pass DEFAULT_FILTER_FIELDS.
//
// Definitions come from the shared custom field definitions store: consumers
// share one GET /custom-fields (re-attempted on the next mount after an error).
//
// `orgId` reads one organization's definitions instead of the switcher's: a
// form that writes to an organization other than the switcher's (#14310).
import { useMemo } from 'react';
import type { FilterFieldDefinition } from '@breeze/shared';
import { FILTER_FIELDS } from './filterFields';
import { customFieldToFilterField } from '../devices/filterFields';
import { useCustomFieldDefinitionsFor } from '../devices/useListCustomFieldDefinitions';

export function useDeviceFilterFields(orgId: string | null = null): FilterFieldDefinition[] {
  const definitions = useCustomFieldDefinitionsFor(orgId);

  return useMemo(
    () =>
      definitions.length > 0
        ? [...FILTER_FIELDS, ...definitions.map(customFieldToFilterField)]
        : FILTER_FIELDS,
    [definitions]
  );
}
