// A stand-in for the server's side of the patches list: it searches, filters,
// sorts and pages the rows of a test as GET /patches?view=catalog does.
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import type { Patch } from './PatchList';
import { normalizePatch } from './patchHelpers';
import { PATCH_SEVERITIES, PATCH_SOURCES, listedStatus, matchesPatchFilter, sourceIs } from './patchListFilterQuery';
import { withCondition } from '../shared/filter/filterGroup';

type Raw = Record<string, unknown>;
type Entry = FilterConditionGroup['conditions'][number];

const CATALOG_URL = /^((?:\/update-rings\/[^/]+)?\/patches\?view=catalog(?:&held=indefinitely)?)&limit=/;
export const isCatalogUrl = (url: string): boolean => CATALOG_URL.test(url);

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
  const list = CATALOG_URL.exec(url)?.[1];
  if (!list) return answer(url);
  const response = await answer(list);
  if (!response.ok) return response;
  const body = await response.json() as { data?: unknown; pagination?: unknown } | null;
  // One that is no list of rows, or that is a page already, goes through.
  if (!Array.isArray(body?.data) || body.pagination) return json(body);
  const params = new URLSearchParams(url.slice(url.indexOf('?')));
  const filter = params.get('filter');
  for (const status of filter?.match(/"value":"[a-z_]+"/g) ?? []) {
    if (status === '"value":"declined"' || status === '"value":"unrated"') return new Response('{"error":"Validation failed"}', { status: 400 });
  }
  return json(catalogPage(body.data as Raw[], (row) => normalizePatch(row, 0), {
    search: params.get('search') ?? '',
    filter: filter ? asPageFilter(JSON.parse(filter) as FilterConditionGroup) as FilterConditionGroup : null,
    sortBy: params.get('sortBy'),
    sortDir: params.get('sortDir'),
    page: Number(params.get('page') ?? 1),
    limit: Number(params.get('limit')),
  }));
}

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
