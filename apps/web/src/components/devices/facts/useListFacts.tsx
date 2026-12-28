/**
 * The device facts of one device list (#15690): the columns, filter fields and
 * sorts the server offers this person, and what each request names for them.
 * `DeviceListView` mounts it. A list that uses no fact asks for nothing more
 * than before; one whose address or saved columns name a fact waits for the
 * server's answer, for `FACTS_WAIT_MS` at most.
 */
import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  DEVICE_FACT_FAMILIES,
  deviceFactField,
  deviceListSortKeyAllowed,
  type DeviceFactFamily,
  type DeviceListClass,
  type DeviceListQuery,
  type FilterCondition,
  type FilterConditionGroup,
} from '@breeze/shared';
import type { DeviceRow } from '../../../lib/deviceList/types';
import { parseHashGrammar } from '../../../lib/hashParams';
import { useHashState } from '../../../lib/useHashState';
import { useAuthStore } from '../../../stores/auth';
import type { FilterSupport } from '../../shared/filter/types';
import type { ListColumn } from '../../shared/list/types';
import { listPreferencesStorageKey } from '../../shared/list/useListPreferences';
import type { PageFilterField } from '../pageFilterFields';
import {
  factFamilyOfSort,
  factFilterFields,
  factInRules,
  factLimits,
  factsNamed,
  factsOffered,
  filterNeedsUnnamedFact,
  pageInclude,
  projectionOf,
  supportsFacts,
  usedFactFamilies,
  withFactInclude,
  type FactOffer,
} from './factRequest';
import { DEVICE_FACT_COLUMNS, factFamilyLabel } from './index';
import { useDeviceFacts } from './useDeviceFacts';

/** `show=<family>[,<family>]` in the address switches on the family's default columns for one visit. */
export const SHOW_FACTS_KEY = 'show';

/** Lists about the devices' own state in one process, not about what they report: no facts there. */
const LISTS_WITHOUT_FACTS: ReadonlySet<string> = new Set(['quarantine', 'admission']);

/** A query the list may not send yet: it uses a fact and the server has not said whether it knows it. */
type WaitingQuery = DeviceListQuery & { waitsForFacts?: true };
export const waitsForFacts = (query: DeviceListQuery): boolean => (query as WaitingQuery).waitsForFacts === true;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The columns this person saved as shown for the list, read as the list itself reads them: this browser's copy first. */
function savedColumnIds(userId: string | undefined, listId: string): ReadonlySet<string> {
  if (!userId || typeof window === 'undefined') return new Set();
  let stored: unknown;
  try {
    const local = window.localStorage.getItem(listPreferencesStorageKey(userId, listId));
    if (local !== null) stored = JSON.parse(local);
  } catch {
    return new Set();
  }
  if (stored === undefined) {
    const lists = (useAuthStore.getState().user?.preferences as { lists?: unknown } | undefined)?.lists;
    stored = isRecord(lists) ? lists[listId] : undefined;
  }
  const columns = isRecord(stored) && Array.isArray(stored.columns) ? stored.columns : [];
  return new Set(columns.flatMap((col) => (isRecord(col) && typeof col.id === 'string' && col.visible === true ? [col.id] : [])));
}

/** A fact's cell: a dash on a row that is no agent, and no answer yet on a row read before the column was shown. */
function factCell(col: ListColumn<DeviceRow>, projection: string, loading: string): ListColumn<DeviceRow>['cell'] {
  return (row) => {
    if (row.class !== 'agent') return <span className="text-muted-foreground">-</span>;
    if (row.projections?.[projection] === undefined) {
      return (
        <span className="text-muted-foreground" data-testid="device-fact-loading">
          <span aria-hidden="true">…</span>
          <span className="sr-only">{loading}</span>
        </span>
      );
    }
    return col.cell(row);
  };
}

export interface ListFacts {
  /** The families' columns, those the page brings itself left out. */
  columns: ListColumn<DeviceRow>[];
  /** The page's own fields, then the facts'. */
  fields: readonly PageFilterField[];
  /** Columns `show=` in the address names. */
  visitColumns: readonly string[];
  /** The page's projections, its own family's included. */
  include: DeviceListQuery['include'];
  /** The query with the projections of the facts it uses; one the list may not send yet is marked (`waitsForFacts`). */
  forQuery(query: DeviceListQuery, shownColumns: readonly string[] | undefined): DeviceListQuery;
  /** Notes the projections of the request on its way: with no room left, the other families say why they are off. */
  onRequest(query: DeviceListQuery): void;
  supports(group: FilterConditionGroup): FilterSupport;
  sortAllowed(cls: DeviceListClass, key: string): boolean;
  /** Whether a group's rule can hold the condition. */
  inRules(condition: FilterCondition): boolean;
  /** The Devices page can show this filter: it names no fact that the server did not name. */
  devicesPageTakes(filter: FilterConditionGroup | null | undefined): boolean;
  /** The page's own family, when the server names it: the Devices page has its columns. */
  ownNamed: DeviceFactFamily | undefined;
  exportColumnLimit: number;
}

export function useListFacts({ listId, hashPrefix, staticRows, reviewing, include, ownFacts, extraColumns, filterFields }: {
  listId: string;
  hashPrefix: string | undefined;
  staticRows: boolean;
  /** The list is a device group's review list now. */
  reviewing: boolean;
  include: DeviceListQuery['include'];
  ownFacts: DeviceFactFamily | undefined;
  extraColumns: readonly ListColumn<DeviceRow>[] | undefined;
  filterFields: readonly PageFilterField[];
}): ListFacts {
  const { t: translate } = useTranslation(['devices', 'factsSecurity', 'factsOnedrive']);
  const t = translate as unknown as TFunction;
  // A full device list offers facts; one of given rows, quarantined devices or a review does not.
  const full = !staticRows && !include?.some((entry) => LISTS_WITHOUT_FACTS.has(entry.name));
  const { waiting: asked, answer: given } = useDeviceFacts(full);
  const waiting = asked && !reviewing;
  const answer = reviewing ? null : given;
  const offer = useMemo<FactOffer>(() => ({ answer, own: full ? ownFacts : undefined }), [answer, full, ownFacts]);

  const ownInclude = useMemo(() => pageInclude(include, full ? ownFacts : undefined), [include, full, ownFacts]);
  const pageKey = JSON.stringify((ownInclude ?? []).map((entry) => entry.name));
  const page = useMemo<ReadonlySet<string>>(() => new Set(JSON.parse(pageKey) as string[]), [pageKey]);

  const userId = useAuthStore((s) => s.user?.id);
  const saved = useMemo(() => savedColumnIds(userId, listId), [userId, listId]);
  const showKey = hashPrefix ? `${hashPrefix}.${SHOW_FACTS_KEY}` : SHOW_FACTS_KEY;
  // The key stays in the address, so a copied link shows the same columns.
  const [shown] = useHashState('', (hash) => parseHashGrammar(hash, []).params[showKey]?.join(','));
  const visitColumns = useMemo(() => {
    const named = new Set(shown.split(','));
    return full ? DEVICE_FACT_FAMILIES.filter((family) => named.has(family)).flatMap((family) => DEVICE_FACT_COLUMNS[family].defaultColumns) : [];
  }, [full, shown]);

  // The projections of the last request sent, by which a family that no longer fits says so.
  const [requested, setRequested] = useState('[]');
  const onRequest = useCallback((query: DeviceListQuery) => setRequested(JSON.stringify((query.include ?? []).map((entry) => entry.name))), []);

  const limitReason = t('devices:deviceListV2.columns.factsLimit');
  const loading = t('common:states.loading');
  const { columns, familyOfColumn } = useMemo(() => {
    const own = new Set(extraColumns?.map((col) => col.id));
    const families = new Map<string, DeviceFactFamily>();
    if (!full) return { columns: [], familyOfColumn: families };
    const taken = new Set([...page, ...(JSON.parse(requested) as string[])]);
    const all = DEVICE_FACT_FAMILIES.flatMap((family) => {
      const projection = projectionOf(family);
      const chooserGroup = { id: family, label: factFamilyLabel(family, t) };
      const room = taken.has(projection) || taken.size < factLimits(offer).projections;
      return DEVICE_FACT_COLUMNS[family].columns(t).filter((col) => !own.has(col.id)).map((col): ListColumn<DeviceRow> => {
        families.set(col.id, family);
        return {
          ...col,
          chooserGroup,
          cell: factCell(col, projection, loading),
          // Registered whatever the server says, so a saved choice survives; offered only when it names the family.
          available: () => {
            if (waiting && offer.own !== family) return saved.has(col.id) || visitColumns.includes(col.id);
            if (!factsOffered(offer, family)) return false;
            return room ? true : { reason: limitReason };
          },
        };
      });
    });
    return { columns: all, familyOfColumn: families };
  }, [full, extraColumns, requested, page, offer, waiting, saved, visitColumns, limitReason, loading, t]);

  const fields = useMemo<readonly PageFilterField[]>(() => {
    if (!full) return filterFields;
    const own = new Set(filterFields.map((field) => field.key));
    const facts = DEVICE_FACT_FAMILIES.flatMap((family) =>
      factFilterFields(family, offer, DEVICE_FACT_COLUMNS[family].filterLabels(t), factFamilyLabel(family, t))).filter((field) => !own.has(field.key));
    return facts.length > 0 ? [...filterFields, ...facts] : filterFields;
  }, [full, filterFields, offer, t]);

  const forQuery = useCallback(
    (query: DeviceListQuery, shownColumns: readonly string[] | undefined): DeviceListQuery => {
      if (!full) return query;
      const columnFamilies = (shownColumns ?? []).flatMap((id) => familyOfColumn.get(id) ?? []);
      const needsAnswer = waiting
        && usedFactFamilies({ filter: query.filter, sortKey: query.sort?.key, columnFamilies }).some((family) => !page.has(projectionOf(family)));
      if (needsAnswer) return { ...query, waitsForFacts: true } as WaitingQuery;
      return withFactInclude(query, { page, columnFamilies, offer });
    },
    [full, familyOfColumn, waiting, page, offer],
  );

  const supports = useCallback(
    (group: FilterConditionGroup): FilterSupport => {
      if (!full || waiting) return { ok: true };
      return supportsFacts(group, {
        page,
        offer,
        unknown: (key) => t('common:filterBar.unknownField', {
          field: fields.find((field) => field.key === key)?.label ?? deviceFactField(key)?.label ?? key,
        }),
        full: limitReason,
      });
    },
    [full, waiting, page, offer, fields, limitReason, t],
  );

  const sortAllowed = useCallback(
    (cls: DeviceListClass, key: string): boolean => {
      const family = full ? factFamilyOfSort(key) : undefined;
      if (family && !page.has(projectionOf(family))) {
        // Kept until the server has said: the request waits as well.
        if (waiting) return deviceListSortKeyAllowed(cls, key, { factSorts: true });
        if (!factsOffered(offer, family)) return false;
      }
      return deviceListSortKeyAllowed(cls, key, { factSorts: factLimits(offer).classAllSort });
    },
    [full, page, waiting, offer],
  );

  return {
    columns,
    fields,
    visitColumns,
    include: ownInclude,
    forQuery,
    onRequest,
    supports,
    sortAllowed,
    inRules: (condition) => factInRules(condition, offer),
    devicesPageTakes: (filter) => !filterNeedsUnnamedFact(filter, offer),
    ownNamed: offer.own && factsNamed(offer, offer.own) ? offer.own : undefined,
    exportColumnLimit: factLimits(offer).exportProjectionColumns,
  };
}
