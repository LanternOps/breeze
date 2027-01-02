// A stand-in for the server's side of the patches list: it searches, filters,
// sorts and pages the rows of a test as GET /patches?view=catalog does.
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import type { Patch } from './PatchList';
import { normalizePatch } from './patchHelpers';
import { PATCH_SEVERITIES, PATCH_SOURCES, listedStatus, sourceIs } from './patchListFilterQuery';
import { isGroup, withCondition } from '../shared/filter/filterGroup';

type Raw = Record<string, unknown>;
type Entry = FilterConditionGroup['conditions'][number];

const CATALOG_URL = /^((?:\/update-rings\/[^/]+)?\/patches\?view=catalog(?:&held=indefinitely)?)&limit=/;
/** A page of the list. */
export const isCatalogUrl = (url: string): boolean => CATALOG_URL.test(url);
const SELECTION_URL = /^((?:\/update-rings\/[^/]+)?\/patches\?view=catalog(?:&held=indefinitely)?)&rows=selection/;
/** The list in one answer, for a selection. */
export const isSelectionUrl = (url: string): boolean => SELECTION_URL.test(url);

/** What each field of the filter reads of a patch. */
const valueIn: Record<string, (patch: Patch) => string> = {
  severity: (patch) => patch.severity,
  status: listedStatus,
  // A row holds the name it shows ("macOS").
  os: (patch) => patch.os.toLowerCase(),
  source: (patch) => patch.source,
};
/** Whether the server would list the patch under `filter`, in the page's words. What it does on a real database: patchCatalogView.integration.test.ts. */
function matchesPatchFilter(patch: Patch, filter: FilterConditionGroup | null): boolean {
  if (filter === null || filter.conditions.length === 0) return true;
  const meets = (entry: Entry): boolean => {
    if (isGroup(entry)) return matchesPatchFilter(patch, entry);
    const value = valueIn[entry.field]!(patch);
    const found = (Array.isArray(entry.value) ? (entry.value as unknown[]) : [entry.value]).includes(value);
    return entry.operator === 'equals' || entry.operator === 'in' ? found : !found;
  };
  return filter.operator === 'OR' ? filter.conditions.some(meets) : filter.conditions.every(meets);
}

const FIELD_OF: Record<string, string> = { approvalStatus: 'status' };
const VALUE_OF: Record<string, string> = { rejected: 'declined' };
/** The API's words turned into the page's. An operating system that is not known has one word in both. */
const asPageFilter = (entry: Entry): Entry => {
  if ('conditions' in entry) return { ...entry, conditions: entry.conditions.map(asPageFilter) };
  const word = (value: unknown) => (entry.field === 'severity' && value === 'unknown' ? 'unrated' : VALUE_OF[String(value)] ?? value);
  return { ...entry, field: FIELD_OF[entry.field] ?? entry.field, value: Array.isArray(entry.value) ? entry.value.map(word) : word(entry.value) } as FilterCondition;
};

const text = (patch: Patch): string =>
  [patch.title, patch.packageId, patch.externalId, patch.vendor, ...(patch.cveIds ?? []), patch.description].filter(Boolean).join('\n').toLowerCase();

const STATUS_ORDER = ['pending', 'deferred', 'approved', 'declined'];
const sortValue: Record<string, (patch: Patch) => string | number | null> = {
  title: (patch) => patch.title.toLowerCase(),
  source: (patch) => patch.source,
  os: (patch) => (patch.os === 'Unknown' ? null : patch.os.toLowerCase()),
  severity: (patch) => (patch.severity === 'unrated' ? null : PATCH_SEVERITIES.indexOf(patch.severity)),
  releaseDate: (patch) => patch.releaseDate || null,
  approvalStatus: (patch) => STATUS_ORDER.indexOf(listedStatus(patch)),
};

export interface CatalogQuery {
  search?: string;
  filter?: FilterConditionGroup | null;
  sortBy?: string | null;
  sortDir?: string | null;
  page: number;
  limit: number;
}

/** What the server answers for one page of `rows`. */
export function catalogPage<Row>(rows: readonly Row[], toPatch: (row: Row) => Patch, query: CatalogQuery) {
  const read = rows.map((row) => ({ row, patch: toPatch(row) }));
  const wanted = (query.search ?? '').trim().toLowerCase();
  const found = read.filter(({ patch }) => text(patch).includes(wanted));
  const filter = query.filter ?? null;
  const matching = found.filter(({ patch }) => matchesPatchFilter(patch, filter));
  const valueOf = query.sortBy ? sortValue[query.sortBy] : undefined;
  if (valueOf) {
    const dir = query.sortDir === 'desc' ? -1 : 1;
    matching.sort((a, b) => {
      const [x, y] = [valueOf(a.patch), valueOf(b.patch)];
      if (x === y) return 0;
      if (x === null) return 1;
      if (y === null) return -1;
      return (x < y ? -1 : 1) * dir;
    });
  }
  const from = (query.page - 1) * query.limit;
  return {
    data: matching.slice(from, from + query.limit).map(({ row }) => row),
    counts: Object.fromEntries(PATCH_SOURCES.map((source) => {
      const chosen = withCondition(filter, sourceIs(source), () => true);
      return [source, found.filter(({ patch }) => matchesPatchFilter(patch, chosen)).length];
    })) as Record<string, number>,
    pagination: { page: query.page, limit: query.limit, total: matching.length, catalogTotal: rows.length },
  };
}

const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 });

/**
 * The answer to `url`. For the patches list, `answer` is asked for the list
 * alone (`/patches?view=catalog`) and gives all its rows; what comes back is the
 * page of them that `url` names. Any other request goes to `answer` as it is.
 */
export async function answerCatalog(url: string, answer: (url: string) => Promise<Response> | Response): Promise<Response> {
  const selection = isSelectionUrl(url);
  const list = (selection ? SELECTION_URL : CATALOG_URL).exec(url)?.[1];
  if (!list) return answer(url);
  const response = await answer(list);
  if (!response.ok) return response;
  const body = await response.json() as { data?: unknown; pagination?: unknown } | null;
  // One that is no list of rows, or that is a page already, goes through.
  if (!Array.isArray(body?.data) || body.pagination) return json(body);
  const params = new URLSearchParams(url.slice(url.indexOf('?')));
  const filter = params.get('filter');
  // The API knows neither word, and takes no value twice in a list as long as all of them.
  if (filter && /"(declined|unrated)"/.test(filter)) return new Response('{"error":"Validation failed"}', { status: 400 });
  const all = body.data as Raw[];
  // A row that says nothing of its devices counts as needed.
  const rows = params.get('needed') === 'true' ? all.filter((row) => row.outstandingDeviceCount !== 0) : all;
  const page = catalogPage(rows, (row) => normalizePatch(row, 0), {
    search: params.get('search') ?? '',
    filter: filter ? asPageFilter(JSON.parse(filter) as FilterConditionGroup) as FilterConditionGroup : null,
    sortBy: params.get('sortBy'),
    sortDir: params.get('sortDir'),
    page: Number(params.get('page') ?? 1),
    limit: selection ? Math.max(1, rows.length) : Number(params.get('limit')),
  });
  page.pagination.catalogTotal = all.length;
  return json(selection ? selectionOf(page.data) : page);
}

/** The server's answer to `rows=selection`: of each row only what a selection needs. */
export const selectionOf = (rows: readonly Raw[], truncated = false) => ({
  data: rows.map(({ id, title, source, version, externalId, approvalStatus, approvedByRing, deferUntil }) =>
    ({ id, title, source, version: version ?? null, externalId, approvalStatus, approvedByRing, deferUntil: deferUntil ?? null })),
  total: rows.length,
  truncated,
});

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
/** The part of a mocked `fetchWithAuth` that is used here. */
interface FetchMock { mockImplementation(handler: Fetch): unknown; mock: { calls: unknown[][] } }

/** The mock, with every implementation it is given served through `answerCatalog`. */
export const withCatalog = <Mock extends object>(mock: Mock): Mock =>
  new Proxy(mock, {
    get: (target, key) => (key !== 'mockImplementation'
      ? Reflect.get(target, key)
      : (handler: Fetch) => (target as unknown as FetchMock).mockImplementation((input, init) => answerCatalog(String(input), (url) => handler(url, init)))),
  });

/** The lists that were read, in order, each without its page, search, filter and order. */
export const listsRead = (mock: object): string[] =>
  (mock as FetchMock).mock.calls.flatMap(([url]) => CATALOG_URL.exec(String(url))?.[1] ?? []);
