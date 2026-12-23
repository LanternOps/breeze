import { useContext, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import { V2_FILTER_FIELDS, customFieldToFilterField, fieldCategoryLabel } from './filterFields';
import { PageFilterFieldsContext } from './pageFilterFields';
import { useListCustomFieldDefinitions } from './useListCustomFieldDefinitions';

const withCategory = (t: TFunction<'devices'>, field: FilterFieldDefinition): FilterFieldDefinition => ({
  ...field,
  categoryLabel:
    field.categoryLabel ??
    t(/* i18n-dynamic */ `filterAddDropdown.categories.${field.category}`, { defaultValue: fieldCategoryLabel(field.category) }),
});

const deviceCatalogFields = (t: TFunction<'devices'>): FilterFieldDefinition[] =>
  V2_FILTER_FIELDS.map((field) =>
    withCategory(t, { ...field, label: t(/* i18n-dynamic */ `filterAddDropdown.fields.${field.key}`, { defaultValue: field.label }) }),
  );

/**
 * What a device list can be filtered by, as the filter bar takes it: the page's
 * own fields, the device catalog and the custom fields of the list's
 * organization. The catalog's labels are translated here; a page's field and a
 * custom one carry the label to show. The page's definition of a key wins.
 * The custom fields take a request; `customFields` false leaves them out.
 */
export function useDeviceFilterFields({ customFields = true }: { customFields?: boolean } = {}): FilterFieldDefinition[] {
  const { t } = useTranslation('devices');
  const pageFields = useContext(PageFilterFieldsContext);
  const definitions = useListCustomFieldDefinitions(customFields);
  return useMemo(() => {
    const own = new Set(pageFields.map((field) => field.key));
    return [
      ...pageFields.map((field) => withCategory(t, field)),
      ...[...deviceCatalogFields(t), ...definitions.map((def) => withCategory(t, customFieldToFilterField(def)))].filter((field) => !own.has(field.key)),
    ];
  }, [t, pageFields, definitions]);
}
