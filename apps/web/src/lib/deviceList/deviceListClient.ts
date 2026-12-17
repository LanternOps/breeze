/**
 * Client for the server-side device list: turns the list's query state into a
 * `POST /devices/query` body and maps the response (or failure) back for the list.
 */
import { isDeviceListSortKey } from '@breeze/shared';
import type { DeviceListClass, DeviceListCountsRequest, FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { NO_VALUE_OPERATORS } from '@/components/devices/filterMigration';
import { throwIfNotOk } from '@/lib/httpError';
import type { ListLoadError, ListQueryState, ListSource, Page } from '@/components/shared/list/types';
import { i18n } from '@/lib/i18n';
import { fetchWithAuth } from '@/stores/auth';
import type { DeviceListPage, DeviceListQuery, DeviceRow } from './types';

/** Which organizations the list reads: every one the caller may reach, or one. */
export type DeviceListContext = { scope: 'all'; orgId?: null } | { scope: 'org'; orgId: string };

export interface DeviceListQueryOptions {
  preset?: FilterConditionGroup | null;
  includeDecommissioned?: boolean;
  siteIds?: string[];
  /**
   * Groups the list is fixed to (a group's member list): sent as `scope.groupIds`
   * in place of any group the list state names, so the list never reads beyond them.
   */
  groupIds?: readonly string[];
  /** Projections the page reads with its rows (`software`); a preset or column that needs one names it. */
  include?: DeviceListQuery['include'];
}

const CLASSES: readonly string[] = ['agent', 'network', 'manual', 'all'];
const MIN_SEARCH = 2;
const MAX_SEARCH = 100;

const isEmptyGroup = (g: FilterConditionGroup | null | undefined): g is null | undefined =>
  !g || g.conditions.length === 0;

const isBlank = (v: unknown): boolean =>
  v === null || v === undefined || (typeof v === 'string' && v.trim() === '') ||
  (typeof v === 'number' && Number.isNaN(v));

/**
 * Whether a condition says anything yet. A value-less operator always does; a
 * blank text, an empty list, a software condition without a name or a range
 * with a blank end does not (#14308). Numbers and booleans, 0 and false
 * included, are values.
 */
function conditionIsComplete(c: FilterCondition): boolean {
  if (NO_VALUE_OPERATORS.includes(c.operator)) return true;
  const v = c.value as unknown;
  if (Array.isArray(v)) return v.length > 0;
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    const o = v as Record<string, unknown>;
    if ('name' in o) return !isBlank(o.name);
    return ['from', 'to', 'amount', 'unit'].every((k) => !(k in o) || !isBlank(o[k]));
  }
  return !isBlank(v);
}

/**
 * The group without its unfinished conditions (a half-built row of the
 * Advanced builder); null when nothing is left, so the list keeps asking the
 * question it last asked instead of an empty or invalid one (#14308).
 */
export function withoutIncompleteConditions(group: FilterConditionGroup): FilterConditionGroup | null {
  const conditions: FilterConditionGroup['conditions'] = [];
  for (const c of group.conditions) {
    if ('conditions' in c) {
      const inner = withoutIncompleteConditions(c);
      if (inner) conditions.push(inner);
    } else if (conditionIsComplete(c)) conditions.push(c);
  }
  return conditions.length > 0 ? { ...group, conditions } : null;
}

/** An AND group contributes its conditions; any other group is one condition. */
const andParts = (g: FilterConditionGroup): FilterConditionGroup['conditions'] =>
  g.operator === 'AND' ? g.conditions : [g];

/**
 * The preset filter ANDed with the user's, preset first; undefined when both
 * are empty. AND groups are merged rather than nested, so combining adds no
 * level against the list's depth limit.
 */
export function combinePresetFilter(
  preset: FilterConditionGroup | null | undefined,
  user: FilterConditionGroup | null | undefined,
): FilterConditionGroup | undefined {
  const hasPreset = !isEmptyGroup(preset);
  const hasUser = !isEmptyGroup(user);
  if (hasPreset && hasUser) return { operator: 'AND', conditions: [...andParts(preset), ...andParts(user)] };
  if (hasPreset) return preset;
  if (hasUser) return user;
  return undefined;
}

export function toDeviceListQuery(
  state: ListQueryState,
  ctx: DeviceListContext,
  opts: DeviceListQueryOptions = {},
): DeviceListQuery {
  const scope: DeviceListQuery['scope'] = {};
  if (ctx.scope === 'org') scope.orgIds = [ctx.orgId];
  if (opts.groupIds?.length) scope.groupIds = [...opts.groupIds];
  else if (state.groupIds?.length) scope.groupIds = state.groupIds;
  if (opts.siteIds?.length) scope.siteIds = opts.siteIds;

  const query: DeviceListQuery = {
    scope,
    class: state.cls && CLASSES.includes(state.cls) ? (state.cls as DeviceListClass) : 'agent',
    page: state.page,
    pageSize: state.pageSize,
  };

  const filter = combinePresetFilter(opts.preset, state.filter && withoutIncompleteConditions(state.filter));
  if (filter) query.filter = filter;

  const search = state.search.trim();
  if (search.length >= MIN_SEARCH) query.search = search.slice(0, MAX_SEARCH);

  if (state.sort && isDeviceListSortKey(state.sort.key)) {
    query.sort = { key: state.sort.key, dir: state.sort.dir };
  }
  if (state.includeTotal === false) query.includeTotal = false;
  if (opts.includeDecommissioned) query.includeDecommissioned = true;
  if (opts.include?.length) query.include = opts.include;

  const fields: NonNullable<DeviceListQuery['fields']> = [];
  if (state.columns?.includes('diskUsage')) fields.push('disks');
  if (state.columns?.includes('warranty')) fields.push('warranty');
  if (state.columns?.some((id) => id.startsWith('custom.'))) fields.push('customFields');
  if (fields.length) query.fields = fields;

  return query;
}

export class DeviceListLoadError extends Error implements ListLoadError {
  readonly kind: ListLoadError['kind'];
  readonly status?: number;
  readonly code?: string;
  readonly refused?: 'sort';

  constructor(
    kind: ListLoadError['kind'],
    message: string,
    extra: { status?: number; code?: string; refused?: 'sort'; cause?: unknown } = {},
  ) {
    super(message, extra.cause === undefined ? undefined : { cause: extra.cause });
    this.name = 'DeviceListLoadError';
    this.kind = kind;
    this.status = extra.status;
    this.code = extra.code;
    if (extra.refused) this.refused = extra.refused;
  }
}

function kindForStatus(status: number): ListLoadError['kind'] {
  if (status === 403) return 'forbidden';
  if (status === 503) return 'timeout';
  if (status === 400 || status === 404) return 'invalid';
  return 'network';
}

function fallbackMessage(kind: ListLoadError['kind']): string {
  switch (kind) {
    case 'forbidden':
      return i18n.t('devices:deviceListV2.loadError.forbidden');
    case 'timeout':
      return i18n.t('devices:deviceListV2.loadError.timeout');
    case 'invalid':
      return i18n.t('devices:deviceListV2.loadError.invalid');
    default:
      return i18n.t('devices:deviceListV2.loadError.network');
  }
}

const isAbort = (err: unknown, signal: AbortSignal): boolean =>
  signal.aborted || (err instanceof Error && err.name === 'AbortError');

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function isPageBody(body: unknown): body is DeviceListPage {
  if (!body || typeof body !== 'object') return false;
  const b = body as { data?: unknown; pagination?: unknown };
  return Array.isArray(b.data) && !!b.pagination && typeof b.pagination === 'object';
}

export async function loadDevicePage(query: DeviceListQuery, signal: AbortSignal): Promise<Page<DeviceRow>> {
  let res: Response;
  try {
    res = await fetchWithAuth('/devices/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(query),
      signal,
      skipOrgIdInjection: true, // the org scope is in the body
    });
  } catch (err) {
    if (isAbort(err, signal)) throw err;
    throw new DeviceListLoadError('network', fallbackMessage('network'), { cause: err });
  }

  const body = await readJson(res);
  // An abort while the body was read surfaces as an abort, not as a bad page.
  if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');

  if (!res.ok) {
    const kind = kindForStatus(res.status);
    const err = (body ?? {}) as { error?: unknown; code?: unknown; details?: { path?: unknown } };
    // INVALID_LIST_QUERY at `sort` (a key the class or the request cannot take): the list falls back to its default order.
    const refusedSort =
      res.status === 400 && Array.isArray(err.details?.path) && err.details.path[0] === 'sort';
    throw new DeviceListLoadError(
      kind,
      typeof err.error === 'string' && err.error ? err.error : fallbackMessage(kind),
      {
        status: res.status,
        code: typeof err.code === 'string' ? err.code : undefined,
        ...(refusedSort ? { refused: 'sort' as const } : {}),
      },
    );
  }

  if (!isPageBody(body)) {
    throw new DeviceListLoadError('network', fallbackMessage('network'), { status: res.status });
  }
  const page: Page<DeviceRow> = {
    rows: body.data as DeviceRow[],
    total: typeof body.pagination.total === 'number' ? body.pagination.total : null,
  };
  if (body.classCounts) page.classCounts = body.classCounts;
  return page;
}

/**
 * `POST /devices/query/counts`: each count over the list's matching set for
 * `request.query`, by key. Throws an `HttpError` for a refused answer (a 403
 * stays a 403) and an Error for an answer without every count.
 */
export async function loadDeviceListCounts(
  request: DeviceListCountsRequest,
  signal: AbortSignal,
): Promise<Record<string, number>> {
  const res = await fetchWithAuth('/devices/query/counts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal,
    skipOrgIdInjection: true, // the org scope is in the body
  });
  throwIfNotOk(res);
  const counts = ((await readJson(res)) as { counts?: Record<string, unknown> } | null)?.counts;
  const out: Record<string, number> = {};
  for (const { key } of request.counts) {
    const value = counts?.[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`The device counts answer has no count for ${key}`);
    out[key] = value;
  }
  return out;
}

export function createDeviceListSource(
  opts: { context: DeviceListContext } & DeviceListQueryOptions,
): ListSource<DeviceRow, DeviceListQuery> {
  return {
    kind: 'server',
    toServerQuery: (s) => toDeviceListQuery(s, opts.context, opts),
    load: loadDevicePage,
  };
}

export const deviceRowId = (row: DeviceRow): string => row.rowId;
