/**
 * The projections a `POST /devices/query` request includes, checked and bound
 * to their args before any statement runs (feature #13852, contract C2). Every
 * refusal is INVALID_LIST_QUERY at the `include` entry's path.
 *
 * What the list statements take from here:
 * - `filterFields`: the leaf compilers the filter may use for this request;
 * - `sortKeys`: the extra sort keys, each with the join its value reads;
 * - `joins` and `columns`: the page statement's outer joins and select-list
 *   entries, read for the page's rows only. The count statement takes none of
 *   them: a projection adds no row and no read.
 * - `argChecks`: the read checks the included projections' args need (a
 *   `patch` ring), run in the request's first read with the groups' check.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { DeviceListProjectionRequest } from '@breeze/shared';
import { invalidListQuery } from '../errors';
import { DEVICE_LIST_PROJECTIONS, type DeviceListArgsCheck } from './index';

export type ProjectionLeafCompiler = (operator: string, value: unknown) => SQL;

export interface CompiledDeviceListProjections {
  names: string[];
  filterFields: ReadonlyMap<string, ProjectionLeafCompiler>;
  sortKeys: Readonly<Record<string, { expr: SQL; lateralJoin: SQL }>>;
  joins: SQL[];
  columns: SQL[];
  argChecks: DeviceListArgsCheck[];
}

const columnAlias = (name: string): string => `proj_${name}`;

/** A select key as a SQL literal; keys are code, never request input. */
function selectKeyLiteral(key: string): string {
  if (!/^[a-zA-Z][a-zA-Z0-9]*$/.test(key)) throw new Error(`Projection select key must be a plain identifier: ${key}`);
  return `'${key}'`;
}

export function compileDeviceListProjections(
  include: readonly DeviceListProjectionRequest[] | undefined,
): CompiledDeviceListProjections {
  const compiled: CompiledDeviceListProjections & {
    filterFields: Map<string, ProjectionLeafCompiler>;
    sortKeys: Record<string, { expr: SQL; lateralJoin: SQL }>;
  } = { names: [], filterFields: new Map(), sortKeys: {}, joins: [], columns: [], argChecks: [] };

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
    const args: unknown = parsedArgs.data;
    const lateralJoin = projection.lateral(args);

    compiled.names.push(projection.name);
    compiled.joins.push(lateralJoin);
    const fields = Object.entries(projection.select).map(([key, value]) => sql`${sql.raw(selectKeyLiteral(key))}, ${value}`);
    compiled.columns.push(sql`jsonb_build_object(${sql.join(fields, sql`, `)}) AS ${sql.identifier(columnAlias(projection.name))}`);
    for (const [key, expr] of Object.entries(projection.sortKeys ?? {})) {
      compiled.sortKeys[key] = { expr, lateralJoin };
    }
    for (const [field, definition] of Object.entries(projection.filterFields ?? {})) {
      compiled.filterFields.set(field, (operator, value) => definition.compile(operator, value, args));
    }
    const check = projection.verifyArgs?.(args);
    if (check) compiled.argChecks.push(check);
  });
  return compiled;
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
