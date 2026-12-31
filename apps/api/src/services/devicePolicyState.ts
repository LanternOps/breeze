import { count, eq, inArray, lte, sql } from 'drizzle-orm';
import { db } from '../db';
import { deviceConfigState, deviceRegistryState } from '../db/schema';
import { sqlTextArray } from '../db/sqlValues';
import {
  DEVICE_POLICY_STATE_ROW_LIMIT,
  POLICY_STATE_CONFIG_FILE_PATH_MAX_LENGTH,
  POLICY_STATE_CONFIG_KEY_MAX_LENGTH,
  POLICY_STATE_CONFIG_VALUE_MAX_LENGTH,
  POLICY_STATE_REGISTRY_PATH_MAX_LENGTH,
  POLICY_STATE_REGISTRY_VALUE_DATA_MAX_LENGTH,
  POLICY_STATE_REGISTRY_VALUE_NAME_MAX_LENGTH,
  POLICY_STATE_REGISTRY_VALUE_TYPE_MAX_LENGTH,
} from '../routes/agents/policyStateLimits';
import { storablePolicyRegistryValue } from '../routes/agents/policyProbeSafety';
import { loadCollectedPolicyStateProbes } from './policyStateProbes';

/**
 * The registry and config values an agent reports for compliance rules
 * (`device_registry_state`, `device_config_state`). Rows are keyed on the
 * device and on strings the agent sends, so every write goes through here,
 * where what one device can store is bounded per entry and per device:
 *
 * - Per entry: an entry whose path or name is over its length limit is
 *   dropped (the server never asks for such a value, so nothing reads it). A
 *   value over its limit is stored cut short and marked `valueTruncated`;
 *   policy evaluation reports a rule that compares such a value as not
 *   assessed. One long value never costs the device the rest of its report.
 * - Per device: a write takes a per-device, per-table transaction lock first,
 *   so concurrent requests from one device run one after another.
 * - A replace (a complete collection) deletes the device's rows and writes at
 *   most DEVICE_POLICY_STATE_ROW_LIMIT (the request schema caps entries).
 * - A merge (a partial collection) always stores every entry it carries:
 *   updates to names the device holds and new names alike. When that takes the
 *   device over the limit, rows that are not in this report make room: first
 *   rows the device's org no longer asks its agents for (policy evaluation
 *   reports their rules as not collected, so nothing reads them), then the
 *   least recently reported. A device that holds more than the limit (rows
 *   stored before the limit existed) comes down to it on its next write.
 */
export { DEVICE_POLICY_STATE_ROW_LIMIT };

type DeviceRef = { id: string; orgId: string };

export type RegistryStateRow = {
  registryPath: string;
  valueName: string;
  valueData: string | null;
  valueType: string | null;
  collectedAt: Date;
};

export type ConfigStateRow = {
  filePath: string;
  configKey: string;
  configValue: string | null;
  collectedAt: Date;
};

export type PolicyStateWriteResult =
  /**
   * `count`: entries stored. `truncated`: of those, values stored cut short.
   * `dropped`: entries not stored because a path or name was over its limit.
   * `evicted`: rows not in this report removed to keep the device at the limit.
   */
  | { ok: true; count: number; truncated: number; dropped: number; evicted: number }
  /** More entries in one request than a device may hold; nothing was written. */
  | { ok: false; limit: number; incoming: number };

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Last entry wins for a key repeated within one request. */
function dedupeByKey<T>(rows: T[], keyOf: (row: T) => [string, string]): T[] {
  const byKey = new Map<string, T>();
  for (const row of rows) {
    const [a, b] = keyOf(row);
    byKey.set(`${a}\u0000${b}`, row);
  }
  return [...byKey.values()];
}

/**
 * The first `max` UTF-16 units of `value`, one fewer when the cut would split
 * a surrogate pair, so the stored text is always valid.
 */
export function truncatePolicyStateValue(value: string, max: number): string {
  if (value.length <= max) return value;
  const last = value.charCodeAt(max - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

function boundValue(value: string | null, max: number): { value: string | null; truncated: boolean } {
  if (value === null || value.length <= max) return { value, truncated: false };
  return { value: truncatePolicyStateValue(value, max), truncated: true };
}

async function lockDeviceTable(tx: Tx, kind: 'registry' | 'config', deviceId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`device_policy_state:${kind}:${deviceId}`}, 0))`);
}

type TableSpec = {
  kind: 'registry' | 'config';
  table: typeof deviceRegistryState | typeof deviceConfigState;
  /** SQL names of the two key columns, for the eviction statement. */
  tableName: string;
  pathColumn: string;
  nameColumn: string;
};

const REGISTRY_SPEC: TableSpec = {
  kind: 'registry',
  table: deviceRegistryState,
  tableName: 'device_registry_state',
  pathColumn: 'registry_path',
  nameColumn: 'value_name',
};

const CONFIG_SPEC: TableSpec = {
  kind: 'config',
  table: deviceConfigState,
  tableName: 'device_config_state',
  pathColumn: 'file_path',
  nameColumn: 'config_key',
};

/**
 * After a merge, bring the device back to the row limit. Removes only rows
 * whose key is not in `reported`: first those the org no longer asks for,
 * then the least recently reported. Runs under the device's lock.
 */
async function evictBeyondLimit(
  tx: Tx,
  spec: TableSpec,
  device: DeviceRef,
  reported: Array<[string, string]>,
): Promise<number> {
  const [heldRow] = await tx
    .select({ held: count() })
    .from(spec.table)
    .where(eq(spec.table.deviceId, device.id));
  const excess = Number(heldRow?.held ?? 0) - DEVICE_POLICY_STATE_ROW_LIMIT;
  if (excess <= 0) return 0;

  const probes = await loadCollectedPolicyStateProbes(device.orgId);
  const asked = [...(spec.kind === 'registry' ? probes.registry : probes.config)];
  const table = sql.identifier(spec.tableName);
  const path = sql.identifier(spec.pathColumn);
  const name = sql.identifier(spec.nameColumn);
  // Probe keys are `lower(trim(path))::lower(trim(name))` (policyStateProbes.ts).
  const removed = await tx.execute(sql`
    DELETE FROM ${table}
    WHERE device_id = ${device.id}
      AND (${path}, ${name}) IN (
        SELECT ${path}, ${name} FROM ${table}
        WHERE device_id = ${device.id}
          AND (${path}, ${name}) NOT IN (
            SELECT * FROM unnest(${sqlTextArray(reported.map(([p]) => p))}, ${sqlTextArray(reported.map(([, n]) => n))})
          )
        ORDER BY (lower(btrim(${path})) || '::' || lower(btrim(${name}))) = ANY(${sqlTextArray(asked)}) ASC,
          updated_at ASC
        LIMIT ${excess}
      )
    RETURNING 1
  `);
  return Array.isArray(removed) ? removed.length : Number((removed as { count?: number }).count ?? 0);
}

async function writeRows<Row>(
  spec: TableSpec,
  device: DeviceRef,
  rows: Row[],
  keyOf: (row: Row) => [string, string],
  replace: boolean,
  upsert: (tx: Tx, rows: Row[], now: Date) => Promise<void>,
  counts: { truncated: number; dropped: number },
): Promise<PolicyStateWriteResult> {
  if (rows.length > DEVICE_POLICY_STATE_ROW_LIMIT) {
    return { ok: false, limit: DEVICE_POLICY_STATE_ROW_LIMIT, incoming: rows.length };
  }
  const done = (stored: number, evicted: number): PolicyStateWriteResult =>
    ({ ok: true, count: stored, truncated: counts.truncated, dropped: counts.dropped, evicted });
  // A merge with nothing in it changes nothing.
  if (!replace && rows.length === 0) return done(0, 0);

  return db.transaction(async (tx): Promise<PolicyStateWriteResult> => {
    await lockDeviceTable(tx, spec.kind, device.id);
    if (replace) {
      await tx.delete(spec.table).where(eq(spec.table.deviceId, device.id));
    }
    if (rows.length > 0) await upsert(tx, rows, new Date());
    const evicted = replace ? 0 : await evictBeyondLimit(tx, spec, device, rows.map(keyOf));
    return done(rows.length, evicted);
  });
}

export async function writeDeviceRegistryState(
  device: DeviceRef,
  rows: RegistryStateRow[],
  replace: boolean,
): Promise<PolicyStateWriteResult> {
  const counts = { truncated: 0, dropped: 0 };
  const bounded = dedupeByKey(rows, (row) => [row.registryPath, row.valueName]).flatMap((row) => {
    if (row.registryPath.length > POLICY_STATE_REGISTRY_PATH_MAX_LENGTH
      || row.valueName.length > POLICY_STATE_REGISTRY_VALUE_NAME_MAX_LENGTH) {
      counts.dropped += 1;
      return [];
    }
    // A value known to hold a secret is kept only as its match key, keyed whole.
    const data = boundValue(
      storablePolicyRegistryValue(device.orgId, row.registryPath, row.valueName, row.valueData),
      POLICY_STATE_REGISTRY_VALUE_DATA_MAX_LENGTH,
    );
    if (data.truncated) counts.truncated += 1;
    return [{
      ...row,
      valueData: data.value,
      valueTruncated: data.truncated,
      // No rule reads the type; one longer than the column is not stored.
      valueType: row.valueType !== null && row.valueType.length > POLICY_STATE_REGISTRY_VALUE_TYPE_MAX_LENGTH
        ? null
        : row.valueType,
    }];
  });

  return writeRows(REGISTRY_SPEC, device, bounded, (row) => [row.registryPath, row.valueName], replace,
    async (tx, unique, now) => {
      await tx
        .insert(deviceRegistryState)
        .values(unique.map((row) => ({ ...row, deviceId: device.id, orgId: device.orgId, updatedAt: now })))
        .onConflictDoUpdate({
          target: [deviceRegistryState.deviceId, deviceRegistryState.registryPath, deviceRegistryState.valueName],
          set: {
            valueData: sql`excluded.value_data`,
            valueType: sql`excluded.value_type`,
            valueTruncated: sql`excluded.value_truncated`,
            collectedAt: sql`excluded.collected_at`,
            updatedAt: now,
          },
        });
    }, counts);
}

export async function writeDeviceConfigState(
  device: DeviceRef,
  rows: ConfigStateRow[],
  replace: boolean,
): Promise<PolicyStateWriteResult> {
  const counts = { truncated: 0, dropped: 0 };
  const bounded = dedupeByKey(rows, (row) => [row.filePath, row.configKey]).flatMap((row) => {
    if (row.filePath.length > POLICY_STATE_CONFIG_FILE_PATH_MAX_LENGTH
      || row.configKey.length > POLICY_STATE_CONFIG_KEY_MAX_LENGTH) {
      counts.dropped += 1;
      return [];
    }
    const value = boundValue(row.configValue, POLICY_STATE_CONFIG_VALUE_MAX_LENGTH);
    if (value.truncated) counts.truncated += 1;
    return [{ ...row, configValue: value.value, valueTruncated: value.truncated }];
  });

  return writeRows(CONFIG_SPEC, device, bounded, (row) => [row.filePath, row.configKey], replace,
    async (tx, unique, now) => {
      await tx
        .insert(deviceConfigState)
        .values(unique.map((row) => ({ ...row, deviceId: device.id, orgId: device.orgId, updatedAt: now })))
        .onConflictDoUpdate({
          target: [deviceConfigState.deviceId, deviceConfigState.filePath, deviceConfigState.configKey],
          set: {
            configValue: sql`excluded.config_value`,
            valueTruncated: sql`excluded.value_truncated`,
            collectedAt: sql`excluded.collected_at`,
            updatedAt: now,
          },
        });
    }, counts);
}

/**
 * Registry state for policy evaluation: each device's most recently updated
 * rows, at most DEVICE_POLICY_STATE_ROW_LIMIT per device. Only a device that
 * holds more than the limit (rows stored before the limit existed) is cut,
 * and it keeps its newest rows, which are the ones its agent last reported.
 * Each row's `stateRowsCut` says whether its device was cut, so a value
 * missing from the rows read is not taken as absent.
 */
export function registryStateRowsQuery(deviceIds: string[]) {
  const ranked = db
    .select({
      deviceId: deviceRegistryState.deviceId,
      registryPath: deviceRegistryState.registryPath,
      valueName: deviceRegistryState.valueName,
      valueData: deviceRegistryState.valueData,
      valueType: deviceRegistryState.valueType,
      valueTruncated: deviceRegistryState.valueTruncated,
      stateRowsCut: sql<boolean>`count(*) over (partition by ${deviceRegistryState.deviceId}) > ${sql.raw(String(DEVICE_POLICY_STATE_ROW_LIMIT))}`.as('state_rows_cut'),
      stateRank: sql<number>`row_number() over (partition by ${deviceRegistryState.deviceId} order by ${deviceRegistryState.updatedAt} desc)`.as('state_rank'),
    })
    .from(deviceRegistryState)
    .where(inArray(deviceRegistryState.deviceId, deviceIds))
    .as('ranked_registry_state');
  return db
    .select({
      deviceId: ranked.deviceId,
      registryPath: ranked.registryPath,
      valueName: ranked.valueName,
      valueData: ranked.valueData,
      valueType: ranked.valueType,
      valueTruncated: ranked.valueTruncated,
      stateRowsCut: ranked.stateRowsCut,
    })
    .from(ranked)
    .where(lte(ranked.stateRank, DEVICE_POLICY_STATE_ROW_LIMIT));
}

/** Config state for policy evaluation, bounded as {@link registryStateRowsQuery}. */
export function configStateRowsQuery(deviceIds: string[]) {
  const ranked = db
    .select({
      deviceId: deviceConfigState.deviceId,
      filePath: deviceConfigState.filePath,
      configKey: deviceConfigState.configKey,
      configValue: deviceConfigState.configValue,
      valueTruncated: deviceConfigState.valueTruncated,
      stateRowsCut: sql<boolean>`count(*) over (partition by ${deviceConfigState.deviceId}) > ${sql.raw(String(DEVICE_POLICY_STATE_ROW_LIMIT))}`.as('state_rows_cut'),
      stateRank: sql<number>`row_number() over (partition by ${deviceConfigState.deviceId} order by ${deviceConfigState.updatedAt} desc)`.as('state_rank'),
    })
    .from(deviceConfigState)
    .where(inArray(deviceConfigState.deviceId, deviceIds))
    .as('ranked_config_state');
  return db
    .select({
      deviceId: ranked.deviceId,
      filePath: ranked.filePath,
      configKey: ranked.configKey,
      configValue: ranked.configValue,
      valueTruncated: ranked.valueTruncated,
      stateRowsCut: ranked.stateRowsCut,
    })
    .from(ranked)
    .where(lte(ranked.stateRank, DEVICE_POLICY_STATE_ROW_LIMIT));
}

export async function loadDeviceRegistryStateRows(deviceIds: string[]) {
  if (deviceIds.length === 0) return [];
  return registryStateRowsQuery(deviceIds);
}

export async function loadDeviceConfigStateRows(deviceIds: string[]) {
  if (deviceIds.length === 0) return [];
  return configStateRowsQuery(deviceIds);
}
