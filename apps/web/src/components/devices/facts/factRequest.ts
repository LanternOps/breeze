/**
 * What a device list sends for the facts it uses (#15690). Pure: the server's
 * answer, the page's own projections and what the list shows, sorts by and
 * filters by decide which projections one request names. Older servers know the
 * projections but not the facts, so a request that uses a fact always names its
 * projection, and never more of them than the server takes.
 */
import {
  DEVICE_FACTS,
  deviceFactFamilyOf,
  deviceFactField,
  type DeviceFactFamily,
  type DeviceFactField,
  type DeviceFactsAnswer,
  type DeviceListQuery,
  type FilterCondition,
  type FilterConditionGroup,
  type FilterFieldDefinition,
  type FilterOperator,
} from '@breeze/shared';
import type { FilterSupport } from '../../shared/filter/types';
import type { PageFilterField } from '../pageFilterFields';
import { familyOfField, familyOfSort, pageFieldOf, pageFieldsOf } from './pageFields';
import type { DeviceFactColumns } from './types';

/** What every server takes: the limits of the release before the facts. */
export const DEFAULT_FACT_LIMITS: DeviceFactsAnswer['limits'] = { projections: 3, exportProjectionColumns: 24, classAllSort: false };

type Include = NonNullable<DeviceListQuery['include']>;

/** What one list may use of the facts. */
export interface FactOffer {
  /** Null while the server has not said, and when it named none. */
  answer: DeviceFactsAnswer | null;
  /** The page's own family, offered without an answer. */
  own?: DeviceFactFamily;
}

export const projectionOf = (family: DeviceFactFamily): string => DEVICE_FACTS[family].projection;
export const factLimits = ({ answer }: FactOffer): DeviceFactsAnswer['limits'] => answer?.limits ?? DEFAULT_FACT_LIMITS;
/** The server says that lists take the family's facts. */
export const factsNamed = ({ answer }: FactOffer, family: DeviceFactFamily): boolean => answer?.families[family]?.list === true;
export const factsOffered = (offer: FactOffer, family: DeviceFactFamily): boolean => offer.own === family || factsNamed(offer, family);

export function filterConditions(group: FilterConditionGroup | null | undefined): FilterCondition[] {
  return (group?.conditions ?? []).flatMap((entry) =>
    'conditions' in entry ? filterConditions(entry as FilterConditionGroup) : [entry as FilterCondition]);
}

/** Whether a filter names a fact, or a page field of its family, that the server did not name to this caller. */
export function filterNeedsUnnamedFact(group: FilterConditionGroup | null | undefined, offer: FactOffer): boolean {
  return filterConditions(group).some(({ field }) => {
    const family = familyOfField(field);
    return family !== undefined && !factsNamed(offer, family);
  });
}

/** The families a list uses, those it cannot do without first: its filter's, its sort's, its columns'. */
export function usedFactFamilies(use: {
  filter?: FilterConditionGroup | null;
  sortKey?: string;
  columnFamilies?: readonly DeviceFactFamily[];
}): DeviceFactFamily[] {
  const named = [
    ...filterConditions(use.filter).map(({ field }) => familyOfField(field)),
    familyOfSort(use.sortKey),
    ...(use.columnFamilies ?? []),
  ];
  return [...new Set(named.filter((family): family is DeviceFactFamily => family !== undefined))];
}

/** The families among `families` that fit beside `base` under the limit, and those left out. One already in `base` always fits. */
export function fitFactFamilies(
  base: ReadonlySet<string>,
  families: readonly DeviceFactFamily[],
  limit: number,
): { fit: DeviceFactFamily[]; left: DeviceFactFamily[] } {
  const names = new Set(base);
  const fit: DeviceFactFamily[] = [];
  const left: DeviceFactFamily[] = [];
  for (const family of families) {
    if (!names.has(projectionOf(family)) && names.size >= limit) {
      left.push(family);
      continue;
    }
    names.add(projectionOf(family));
    fit.push(family);
  }
  return { fit, left };
}

const namesOf = (include: Include | undefined): Set<string> => new Set((include ?? []).map((entry) => entry.name));

/** The page's own `include` with its own family's projection in it, once. Unchanged when it needs nothing. */
export function pageInclude(include: Include | undefined, own: DeviceFactFamily | undefined): Include | undefined {
  if (!own || namesOf(include).has(projectionOf(own))) return include;
  return [...(include ?? []), { name: projectionOf(own), args: {} }];
}

/**
 * The query with the projections of the facts it uses, and no other fact's: a
 * query that uses none is returned as it is. `page` names the projections the
 * page always reads; they are neither dropped nor named twice. A sort whose
 * projection does not fit is dropped, as the server would refuse it.
 */
export function withFactInclude(
  query: DeviceListQuery,
  args: { page: ReadonlySet<string>; columnFamilies: readonly DeviceFactFamily[]; offer: FactOffer },
): DeviceListQuery {
  const { page, columnFamilies, offer } = args;
  const facts = new Set<string>(Object.values(DEVICE_FACTS).map((definition) => definition.projection));
  const kept = (query.include ?? []).filter((entry) => page.has(entry.name) || !facts.has(entry.name));
  const base = namesOf(kept);
  const used = usedFactFamilies({ filter: query.filter, sortKey: query.sort?.key, columnFamilies });
  const { fit } = fitFactFamilies(base, used.filter((family) => base.has(projectionOf(family)) || factsOffered(offer, family)), factLimits(offer).projections);
  const include = [...kept, ...fit.map(projectionOf).filter((name) => !base.has(name)).map((name) => ({ name, args: {} }))];

  const { include: _include, sort, ...rest } = query;
  const sortFamily = familyOfSort(sort?.key);
  const names = namesOf(include);
  return {
    ...rest,
    ...(sort && (sortFamily === undefined || names.has(projectionOf(sortFamily))) ? { sort } : {}),
    ...(include.length > 0 ? { include } : {}),
  };
}

/**
 * Whether the list can be asked for this filter: a fact needs its projection,
 * so one that the server did not name, or that no longer fits, holds the list.
 * It is never dropped: the list would then show more devices.
 */
export function supportsFacts(
  group: FilterConditionGroup,
  args: { page: ReadonlySet<string>; offer: FactOffer; unknown(field: string): string; full: string },
): FilterSupport {
  const { page, offer } = args;
  const { left } = fitFactFamilies(page, usedFactFamilies({ filter: group }), factLimits(offer).projections);
  const unsupported: Array<{ path: number[]; reason: string }> = [];
  const walk = (node: FilterConditionGroup, path: number[]) =>
    node.conditions.forEach((entry, index) => {
      const at = [...path, index];
      if ('conditions' in entry) {
        walk(entry as FilterConditionGroup, at);
        return;
      }
      const family = familyOfField(entry.field);
      if (family === undefined || page.has(projectionOf(family))) return;
      if (!factsOffered(offer, family)) unsupported.push({ path: at, reason: args.unknown(entry.field) });
      else if (left.includes(family)) unsupported.push({ path: at, reason: args.full });
    });
  walk(group, []);
  return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
}

/**
 * The filter fields of an offered family: its facts, then its page fields, which no rule holds and which the
 * list offers only while it reads the projection (`ListFacts.hiddenFields`). Operators that older servers
 * refuse wait until the server names the family.
 */
export function factFilterFields(
  family: DeviceFactFamily,
  offer: FactOffer,
  labels: ReturnType<DeviceFactColumns['filterLabels']>,
  categoryLabel: string,
): PageFilterField[] {
  if (!factsOffered(offer, family)) return [];
  const named = factsNamed(offer, family);
  const inRules = DEVICE_FACTS[family].groupUse && offer.answer?.families[family]?.group === true;
  const define = ({ key, type, values }: Pick<DeviceFactField, 'key' | 'type' | 'values'>, operators: readonly FilterOperator[]): FilterFieldDefinition[] => {
    const words = labels[key];
    if (!words) return [];
    return [{
      key,
      label: words.label,
      category: `facts.${family}`,
      categoryLabel,
      type,
      operators: [...operators],
      ...(values ? { enumValues: [...values] } : {}),
      ...(words.values ? { enumLabels: words.values } : {}),
    }];
  };
  return [
    ...DEVICE_FACTS[family].fields.filter(({ key }) => !pageFieldOf(key)).flatMap((fact) =>
      define(fact, fact.operators.filter((operator) => named || !fact.newOperators?.includes(operator)))
        .map((definition): PageFilterField => ({ ...definition, ...(inRules ? { inRules } : {}) }))),
    ...pageFieldsOf(family).flatMap((field) => define(field, field.operators)),
  ];
}

/** Whether a group's rule can hold the condition: a fact whose family groups take, compared as a group can; never a page field. */
export function factInRules(condition: FilterCondition, { answer }: FactOffer): boolean {
  if (pageFieldOf(condition.field)) return false;
  const family = deviceFactFamilyOf(condition.field);
  const fact = deviceFactField(condition.field);
  if (!family || !fact || !DEVICE_FACTS[family].groupUse || answer?.families[family]?.group !== true) return false;
  return (fact.groupOperators ?? fact.operators).includes(condition.operator);
}
