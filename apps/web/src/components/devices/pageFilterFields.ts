/**
 * Filter fields only the page's own list can read: a projection's fields
 * (`patch.failed`), which `POST /devices/query` takes when the request includes
 * the projection, and nothing else does. The list provides them to its filter
 * controls here, so they are offered beside the device filter catalog without
 * reaching another list on the page, a filter preview or a device group.
 */
import { createContext, useContext, useMemo } from 'react';
import { type FilterCondition, type FilterConditionGroup, type FilterFieldDefinition } from '@breeze/shared';
import { familyOfField } from './facts/pageFields';
import { V2_FILTER_FIELDS, getAllFilterFields, getFieldDef } from './filterFields';

const CATALOG_KEYS = new Set(V2_FILTER_FIELDS.map((field) => field.key));

/** A field the page's list offers beside the catalog's. */
export type PageFilterField = FilterFieldDefinition & {
  /** A group's rule can hold it too (a device fact, #15690): it is previewed and saved like a catalog field. */
  inRules?: boolean;
};

const NONE: readonly PageFilterField[] = [];

export const PageFilterFieldsContext = createContext<readonly PageFilterField[]>(NONE);

type FactInRules = (condition: FilterCondition) => boolean;

/**
 * Whether a group's rule can hold a condition on a device fact, as the server
 * told this list. Null outside a device list, where nothing was asked.
 */
export const FactInRulesContext = createContext<FactInRules | null>(null);

/**
 * Whether the group has, at any depth, a condition that only the page's list
 * can evaluate: one on `fields`, or on a device fact that rules do not take. A
 * link can name a fact the list has no field for, so facts, and the page fields
 * of their families, are asked about by their key (`factInRules`), not by what
 * is offered.
 */
export function filterUsesFields(
  group: FilterConditionGroup | null | undefined,
  fields: readonly PageFilterField[],
  factInRules: FactInRules | null = null,
): boolean {
  if (!group || (fields.length === 0 && !factInRules)) return false;
  return group.conditions.some((condition) => {
    if ('conditions' in condition) return filterUsesFields(condition, fields, factInRules);
    if (factInRules && familyOfField(condition.field)) return !factInRules(condition);
    return fields.some((field) => field.key === condition.field && !field.inRules);
  });
}

export interface FilterFieldLookup {
  /** The page's fields, then the catalog's and the custom ones. */
  all(): FilterFieldDefinition[];
  get(key: string): FilterFieldDefinition | undefined;
  /** The page's own definition of the field, when it is one of the page's. */
  pageField(key: string): FilterFieldDefinition | undefined;
  /** Whether only this list can evaluate the filter. */
  usesPageFields(group: FilterConditionGroup | null | undefined): boolean;
  /**
   * Whether the field's label is looked up under the filter controls' locale
   * keys. Only the device catalog's fields are; a page's field and a custom
   * field carry the label to show (a page's is already translated).
   */
  translatesLabel(key: string): boolean;
}

/** The fields a filter control offers and labels. Reads the custom fields live, as `getFieldDef` does. */
export function useFilterFieldLookup(): FilterFieldLookup {
  const fields = useContext(PageFilterFieldsContext);
  const factInRules = useContext(FactInRulesContext);
  return useMemo(() => {
    const pageField = (key: string) => fields.find((field) => field.key === key);
    return {
      all: () => (fields.length > 0 ? [...fields, ...getAllFilterFields()] : getAllFilterFields()),
      get: (key) => pageField(key) ?? getFieldDef(key),
      pageField,
      usesPageFields: (group) => filterUsesFields(group, fields, factInRules),
      translatesLabel: (key) => !pageField(key) && CATALOG_KEYS.has(key),
    };
  }, [fields, factInRules]);
}
