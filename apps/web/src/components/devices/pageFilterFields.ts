/**
 * Filter fields only the page's own list can read: a projection's fields
 * (`patch.failed`), which `POST /devices/query` takes when the request includes
 * the projection, and nothing else does. The list provides them to its filter
 * controls here, so they are offered beside the device filter catalog without
 * reaching another list on the page, a filter preview or a device group.
 */
import { createContext, useContext, useMemo } from 'react';
import type { FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';
import { getAllFilterFields, getFieldDef } from './filterFields';

const NONE: readonly FilterFieldDefinition[] = [];

export const PageFilterFieldsContext = createContext<readonly FilterFieldDefinition[]>(NONE);

/** Whether the group names one of `fields` at any depth. */
export function filterUsesFields(
  group: FilterConditionGroup | null | undefined,
  fields: readonly FilterFieldDefinition[],
): boolean {
  if (!group || fields.length === 0) return false;
  return group.conditions.some((condition) =>
    'conditions' in condition
      ? filterUsesFields(condition, fields)
      : fields.some((field) => field.key === condition.field),
  );
}

export interface FilterFieldLookup {
  /** The page's fields, then the catalog's and the custom ones. */
  all(): FilterFieldDefinition[];
  get(key: string): FilterFieldDefinition | undefined;
  /** The page's own definition of the field, when it is one of the page's. */
  pageField(key: string): FilterFieldDefinition | undefined;
  /** Whether only this list can evaluate the filter. */
  usesPageFields(group: FilterConditionGroup | null | undefined): boolean;
}

/** The fields a filter control offers and labels. Reads the custom fields live, as `getFieldDef` does. */
export function useFilterFieldLookup(): FilterFieldLookup {
  const fields = useContext(PageFilterFieldsContext);
  return useMemo(() => {
    const pageField = (key: string) => fields.find((field) => field.key === key);
    return {
      all: () => (fields.length > 0 ? [...fields, ...getAllFilterFields()] : getAllFilterFields()),
      get: (key) => pageField(key) ?? getFieldDef(key),
      pageField,
      usesPageFields: (group) => filterUsesFields(group, fields),
    };
  }, [fields]);
}
