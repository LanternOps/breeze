/**
 * Which facts of a device a write changed, so that only the groups using them
 * are worked out again. Both reads go through the projection the device list
 * shows, so "changed" means what the list shows.
 */
import { isDeepStrictEqual } from 'node:util';
import { sql } from 'drizzle-orm';
import { deviceFactField } from '@breeze/shared';
import { db } from '../../db';
import { devices } from '../../db/schema';
import type { DeviceListProjection } from '../deviceListQuery/projections';

/** A device's values by fact key (`onedrive.signedIn`); empty when there is no such device. */
export type FactValues = Readonly<Record<string, unknown>>;

const REPORTED = 'reported';

/**
 * The values of one device: `names` of the projection's `select` (`signedIn`)
 * and always `reported`, which `changedFactFields` needs to tell a device
 * without a report from a report without the value. Runs on the ambient `db`,
 * inside the caller's context and transaction.
 */
export async function readFactValues(
  projection: Pick<DeviceListProjection, 'name' | 'argsSchema' | 'lateral' | 'select'>,
  names: readonly string[],
  deviceId: string,
): Promise<FactValues> {
  const selected = [...new Set([REPORTED, ...names])];
  const pairs = selected.map((name) => {
    if (!Object.hasOwn(projection.select, name)) throw new Error(`Projection ${projection.name} does not have the value ${name}`);
    return sql`${sql.raw(`'${name}'`)}, ${projection.select[name]!}`;
  });
  const rows = await db.execute<{ fact_values: Record<string, unknown> | string }>(sql`
    SELECT jsonb_build_object(${sql.join(pairs, sql`, `)}) AS fact_values
      FROM ${devices}
      ${projection.lateral(projection.argsSchema.parse(undefined))}
     WHERE ${devices.id} = ${deviceId}`);
  const stored = rows[0]?.fact_values;
  if (stored === undefined) return {};
  const values = typeof stored === 'string' ? JSON.parse(stored) as Record<string, unknown> : stored;
  return Object.fromEntries(selected.map((name) => [`${projection.name}.${name}`, values[name] ?? null]));
}

/**
 * The keys whose answer differs between two reads of one device, made with the
 * same names. When the device's first report arrives, or its report goes away,
 * that is every fact the report holds, a value it left out included: "is
 * unknown" and "is not" match a report without the value and never a device
 * without a report. A fact that is known without a report is named only when
 * its own value changed.
 */
export function changedFactFields(before: FactValues, after: FactValues): string[] {
  return Object.keys(after).filter((key) => {
    if (!isDeepStrictEqual(before[key], after[key])) return true;
    const reported = `${key.slice(0, key.indexOf('.'))}.${REPORTED}`;
    return before[reported] !== after[reported] && !deviceFactField(key)?.alwaysKnown;
  });
}
