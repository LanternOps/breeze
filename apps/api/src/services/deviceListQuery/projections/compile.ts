/**
 * The projections a `POST /devices/query` request includes, checked and bound
 * to their args before any statement runs (feature #13852, contract C2). Every
 * refusal is INVALID_LIST_QUERY at the `include` entry's path.
 *
 * What the list statements take from here:
 * - `filterFields`: the leaf compilers the filter may use for this request;
 * - `filterReads`: by filter field, the join its condition reads; fields of one
 *   projection have the same join (the same object), which the filter adds once;
 * - `sortKeys`: the extra sort keys, each with the join its value reads, or
 *   the statement that reads it over the matching devices;
 * - `joins` and `columns`: the page statement's outer joins and select-list
 *   entries, read for the page's agent rows only. The count statement takes
 *   none of them: a projection adds no row and no read.
 * - `empty`: the value a row with none of the projection's data carries (every
 *   network and manual row, feature #13852 W3a1);
 * - `deviceReportedFields`: the filter fields whose values devices report about
 *   themselves, for the targets' confirmation (contract C7);
 * - `argChecks`: the read checks the included projections' args need (a
 *   `patch` ring), run in the request's first read with the groups' check;
 * - `argResolvers`: the included projections whose args must be read before
 *   their SQL is known (`admission`); `run.ts` runs them and compiles again
 *   with the answers (`resolved`);
 * - `review`: the group review list an included projection reads, if any.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { DeviceListProjectionRequest, DeviceListQueryInput } from '@breeze/shared';
import { invalidListQuery } from '../errors';
import type { DeviceListAuth, DeviceListPermissions } from '../scope';
import { DEVICE_LIST_PROJECTIONS, type DeviceListArgsCheck, type DeviceListReview } from './index';

export type ProjectionLeafCompiler = (operator: string, value: unknown) => SQL;

/** What a sort key's value reads: the projection's lateral, or `candidateKeys`, a `SELECT id, sort_value` over `list_candidates` (`../candidates.ts`). */
export type CompiledProjectionSortKey = {
  /** The value's SQL type, for a typed blank in the union's asset branches; absent: class `all` refuses the key. */
  type?: string;
} & (
  | { expr: SQL; lateralJoin: SQL; candidateKeys?: undefined }
  | { candidateKeys: SQL }
);

/** One projection's `resolveArgs`, bound to its parsed args. */
export interface DeviceListArgsResolver {
  name: string;
  resolve(auth: DeviceListAuth, permissions: DeviceListPermissions, scope: DeviceListQueryInput['scope']): Promise<unknown>;
}

/** Resolved args by projection name; they never come from the request body. */
export type ResolvedProjectionArgs = ReadonlyMap<string, unknown>;

export interface CompiledDeviceListProjections {
  names: string[];
  filterFields: ReadonlyMap<string, ProjectionLeafCompiler>;
  filterReads: ReadonlyMap<string, SQL>;
  sortKeys: Readonly<Record<string, CompiledProjectionSortKey>>;
  joins: SQL[];
  columns: SQL[];
  empty: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  deviceReportedFields: ReadonlySet<string>;
  argChecks: DeviceListArgsCheck[];
  argResolvers: DeviceListArgsResolver[];
  review: DeviceListReview | null;
}

const columnAlias = (name: string): string => `proj_${name}`;

/** A select key as a SQL literal; keys are code, never request input. */
function selectKeyLiteral(key: string): string {
  if (!/^[a-zA-Z][a-zA-Z0-9]*$/.test(key)) throw new Error(`Projection select key must be a plain identifier: ${key}`);
  return `'${key}'`;
}

export function compileDeviceListProjections(
  include: readonly DeviceListProjectionRequest[] | undefined,
  resolved: ResolvedProjectionArgs = new Map(),
): CompiledDeviceListProjections {
  const compiled: CompiledDeviceListProjections & {
    filterFields: Map<string, ProjectionLeafCompiler>;
    filterReads: Map<string, SQL>;
    sortKeys: Record<string, CompiledProjectionSortKey>;
    empty: Record<string, Readonly<Record<string, unknown>>>;
    deviceReportedFields: Set<string>;
  } = {
    names: [], filterFields: new Map(), filterReads: new Map(), sortKeys: {}, joins: [], columns: [],
    empty: {}, deviceReportedFields: new Set(), argChecks: [], argResolvers: [], review: null,
  };

  (include ?? []).forEach((request, index) => {
    if (!Object.prototype.hasOwnProperty.call(DEVICE_LIST_PROJECTIONS, request.name)) {
      throw invalidListQuery(`Unknown projection: ${request.name}`, ['include', index, 'name']);
    }
    if (compiled.names.includes(request.name)) {
      throw invalidListQuery(`Projection ${request.name} is included more than once`, ['include', index, 'name']);
    }
    const projection = DEVICE_LIST_PROJECTIONS[request.name]!;
    const parsedArgs = projection.argsSchema.safeParse(request.args);
    if (!parsedArgs.success) {
      throw invalidListQuery(
        `Invalid args for projection ${request.name}: ${parsedArgs.error.issues[0]?.message ?? 'invalid'}`,
        ['include', index, 'args'],
      );
    }
    const args: unknown = resolved.has(projection.name) ? resolved.get(projection.name) : parsedArgs.data;
    const lateralJoin = projection.lateral(args);

    compiled.names.push(projection.name);
    compiled.joins.push(lateralJoin);
    const fields = Object.entries(projection.select).map(([key, value]) => sql`${sql.raw(selectKeyLiteral(key))}, ${value}`);
    compiled.columns.push(sql`jsonb_build_object(${sql.join(fields, sql`, `)}) AS ${sql.identifier(columnAlias(projection.name))}`);
    compiled.empty[projection.name] = projection.empty;
    const typed = (key: string) => {
      const type = projection.sortKeyTypes?.[key];
      return type ? { type: sqlTypeName(type) } : {};
    };
    for (const [key, expr] of Object.entries(projection.sortKeys ?? {})) {
      compiled.sortKeys[key] = { expr, lateralJoin, ...typed(key) };
    }
    for (const [key, values] of Object.entries(projection.candidateSortKeys ?? {})) {
      compiled.sortKeys[key] = { candidateKeys: values(args), ...typed(key) };
    }
    const filterRead = projection.filterRead?.(args);
    for (const [field, definition] of Object.entries(projection.filterFields ?? {})) {
      compiled.filterFields.set(field, (operator, value) => definition.compile(operator, value, args));
      if (definition.sharedRead) {
        if (!filterRead) throw new Error(`Projection filter field ${field} shares a read its projection does not have`);
        compiled.filterReads.set(field, filterRead);
      }
      if (definition.deviceReported) compiled.deviceReportedFields.add(field);
    }
    const check = projection.verifyArgs?.(args);
    if (check) compiled.argChecks.push(check);
    if (projection.resolveArgs) {
      compiled.argResolvers.push({
        name: projection.name,
        resolve: (auth, permissions, scope) => projection.resolveArgs!(parsedArgs.data, auth, permissions, scope),
      });
    }
    if (projection.review) compiled.review = projection.review(args);
  });
  return compiled;
}

/** A sort key's SQL type as written raw into a cast; types are code, never request input. */
function sqlTypeName(type: string): string {
  if (!/^[a-z][a-z0-9_ ]*(\[\])?$/.test(type)) throw new Error(`Projection sort key type must be a plain SQL type: ${type}`);
  return type;
}

/** `, <col>, <col>`: the included projections' select-list entries, empty when none. */
export function projectionColumns(projections: Pick<CompiledDeviceListProjections, 'columns'>): SQL {
  return projections.columns.length > 0 ? sql`, ${sql.join(projections.columns, sql`, `)}` : sql``;
}

/**
 * `projections` of a row with none of the projections' data (a network or
 * manual row): each included projection's empty value, a fresh copy per row.
 */
export function emptyProjections(names: readonly string[], empty: CompiledDeviceListProjections['empty']): Record<string, unknown> | undefined {
  if (names.length === 0) return undefined;
  const out: Record<string, unknown> = {};
  for (const name of names) {
    const value = empty[name];
    if (value === undefined) throw new Error(`projection empty value missing: ${name}`);
    out[name] = structuredClone(value);
  }
  return out;
}

/** `projections` of one page row: each included projection's value under its name. */
export function readProjections(row: Record<string, unknown>, names: readonly string[]): Record<string, unknown> | undefined {
  if (names.length === 0) return undefined;
  const out: Record<string, unknown> = {};
  for (const name of names) {
    const value = row[columnAlias(name)];
    // The lateral always yields a row, so the column is never SQL NULL; a
    // missing one means the page statement lost it, which is our fault.
    if (value === undefined) throw new Error(`projection column missing: ${columnAlias(name)}`);
    out[name] = typeof value === 'string' ? JSON.parse(value) : value;
  }
  return out;
}
