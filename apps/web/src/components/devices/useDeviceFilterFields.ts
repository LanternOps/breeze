import { useContext, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import { V2_FILTER_FIELDS, customFieldToFilterField, fieldCategoryLabel } from './filterFields';
import { PageFilterFieldsContext } from './pageFilterFields';
import { useListCustomFieldDefinitions } from './useListCustomFieldDefinitions';

/**
 * What a device list can be filtered by, as the filter bar takes it: the page's
 * own fields, the device catalog and the custom fields of the list's
 * organization. The catalog's labels are translated here; a page's field and a
 * custom one carry the label to show. The page's definition of a key wins.
 */
export function useDeviceFilterFields(): readonly FilterFieldDefinition[] {
  const { t } = useTranslation('devices');
  const pageFields = useContext(PageFilterFieldsContext);
  const definitions = useListCustomFieldDefinitions();
  return useMemo(() => {
    const category = (field: FilterFieldDefinition): FilterFieldDefinition => ({
      ...field,
      categoryLabel:
        field.categoryLabel ??
        t(/* i18n-dynamic */ `filterAddDropdown.categories.${field.category}`, { defaultValue: fieldCategoryLabel(field.category) }),
    });
    const catalog = V2_FILTER_FIELDS.map((field) =>
      category({ ...field, label: t(/* i18n-dynamic */ `filterAddDropdown.fields.${field.key}`, { defaultValue: field.label }) }),
    );
    const own = new Set(pageFields.map((field) => field.key));
    return [
      ...pageFields.map(category),
      ...[...catalog, ...definitions.map((def) => category(customFieldToFilterField(def)))].filter((field) => !own.has(field.key)),
    ];
  }, [t, pageFields, definitions]);
}
