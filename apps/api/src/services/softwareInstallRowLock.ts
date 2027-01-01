/**
 * The deployment result row of a `software_install` command, locked before the
 * command. Every path takes the two in this order, so that no two of them can
 * wait for each other. A path that already holds the command asks with
 * `skipLocked` and never waits.
 *
 * It reads and locks `deployment_results` only. The deployment is not joined: a
 * device can answer after it moved to another organization, and the deployment
 * stays in the old one.
 */
import { asc, inArray, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { db } from '../db';
import { deploymentResults, deviceCommands } from '../db/schema';
import { PG_UUID_REGEX } from '../utils/uuid';
import { CommandTypes } from './commandTypes';

type DbExecutor = Pick<typeof db, 'select'>;

/** A result row, as the one that locked it reads it. */
export interface InstallRow {
  id: string;
  status: string;
  retryCount: number;
  deviceCommandId: string | null;
  windowNextCheckAt: Date | null;
  windowWaitUntil: Date | null;
  cancelRequestedAt: Date | null;
}

export type InstallRowLock =
  /** Not a software_install, or no deployment in the payload, or no row. */
  | { kind: 'none' }
  /** Only with `skipLocked`: another transaction holds the row. */
  | { kind: 'busy' }
  | { kind: 'locked'; row: InstallRow };

const NONE: InstallRowLock = { kind: 'none' };
const BUSY: InstallRowLock = { kind: 'busy' };

/** A row of a `policy_window` deployment: `window_wait_until` is set when the row is made and never emptied. */
export function isPolicyWindowRow(row: { windowWaitUntil: Date | null }): boolean {
  return row.windowWaitUntil !== null;
}

/** The deployment an install command belongs to, or null when it can have no result row. */
export function deploymentIdOfInstall(command: { type: string; payload: unknown }): string | null {
  if (command.type !== CommandTypes.SOFTWARE_INSTALL) return null;
  const deploymentId = (command.payload as { deploymentId?: unknown } | null | undefined)?.deploymentId;
  return typeof deploymentId === 'string' && PG_UUID_REGEX.test(deploymentId) ? deploymentId.toLowerCase() : null;
}

/** Reads the command without a lock, finds the row by the payload's deployment and the command's device, locks the row. */
export async function lockInstallRowOfCommand(
  tx: DbExecutor,
  commandId: string,
  opts: { skipLocked?: boolean } = {},
): Promise<InstallRowLock> {
  return (await lockInstallRowsOfCommands(tx, [commandId], opts)).get(commandId) ?? NONE;
}

/**
 * The same for many commands: one statement, `ORDER BY deployment_results.id`.
 * Every given id is in the answer, spelled as it was given: an agent may send its
 * id in upper case, and the database answers in lower case.
 */
export async function lockInstallRowsOfCommands(
  tx: DbExecutor,
  commandIds: readonly string[],
  opts: { skipLocked?: boolean } = {},
): Promise<Map<string, InstallRowLock>> {
  const locks = new Map<string, InstallRowLock>(commandIds.map((id) => [id, NONE]));
  if (locks.size === 0) return locks;

  const commands = await tx
    .select({ id: deviceCommands.id, type: deviceCommands.type, deviceId: deviceCommands.deviceId, payload: deviceCommands.payload })
    .from(deviceCommands)
    .where(inArray(deviceCommands.id, [...locks.keys()]));
  const installs = commands.flatMap(({ id, deviceId, ...command }) => {
    const deploymentId = deploymentIdOfInstall(command);
    return deploymentId ? [{ id, deploymentId, deviceId }] : [];
  });
  if (installs.length === 0) return locks;

  // The pair, never the deployment alone: a row belongs to the device of the command.
  const rows = await lockInstallRowsWhere(tx, rowsOf(installs), opts);
  const locked = new Map<string, InstallRowLock>();
  for (const { deploymentId, deviceId, ...row } of rows) {
    const key = pairKey(deploymentId, deviceId);
    if (!locked.has(key)) locked.set(key, { kind: 'locked', row });
  }

  const missing = installs.filter((install) => !locked.has(pairKey(install.deploymentId, install.deviceId)));
  if (opts.skipLocked && missing.length > 0) {
    // Skipped, or not there at all? A plain read sees a row that is locked.
    const there = await tx
      .select({ deploymentId: deploymentResults.deploymentId, deviceId: deploymentResults.deviceId })
      .from(deploymentResults)
      .where(rowsOf(missing));
    for (const { deploymentId, deviceId } of there) locked.set(pairKey(deploymentId, deviceId), BUSY);
  }

  const pairOf = new Map(installs.map(({ id, deploymentId, deviceId }) => [id, pairKey(deploymentId, deviceId)]));
  for (const given of locks.keys()) {
    const lock = locked.get(pairOf.get(given.toLowerCase()) ?? '');
    if (lock) locks.set(given, lock);
  }
  return locks;
}

/** The one statement that locks result rows: those that match `where`, in the order of their ids. */
export async function lockInstallRowsWhere(
  tx: DbExecutor,
  where: SQL | undefined,
  opts: { skipLocked?: boolean } = {},
): Promise<Array<InstallRow & { deploymentId: string; deviceId: string }>> {
  return tx
    .select({
      id: deploymentResults.id,
      deploymentId: deploymentResults.deploymentId,
      deviceId: deploymentResults.deviceId,
      status: deploymentResults.status,
      retryCount: deploymentResults.retryCount,
      deviceCommandId: deploymentResults.deviceCommandId,
      windowNextCheckAt: deploymentResults.windowNextCheckAt,
      windowWaitUntil: deploymentResults.windowWaitUntil,
      cancelRequestedAt: deploymentResults.cancelRequestedAt,
    })
    .from(deploymentResults)
    .where(where)
    // Postgres sorts first, then locks row by row in this order.
    .orderBy(asc(deploymentResults.id))
    .for('update', opts.skipLocked ? { skipLocked: true } : {});
}

/**
 * `column` is one of these ids. One parameter, however many there are: a
 * statement takes at most 65,535.
 */
export function isOneOf(column: AnyPgColumn, ids: readonly string[]): SQL {
  return sql`${column} IN (SELECT wanted.id::uuid FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb) AS wanted(id))`;
}

const pairKey = (deploymentId: string, deviceId: string): string => `${deploymentId}:${deviceId}`;

/** The rows of these pairs. One parameter, however many there are. */
function rowsOf(pairs: ReadonlyArray<{ deploymentId: string; deviceId: string }>): SQL {
  const list = JSON.stringify(pairs.map(({ deploymentId, deviceId }) => ({ deployment_id: deploymentId, device_id: deviceId })));
  return sql`(${deploymentResults.deploymentId}, ${deploymentResults.deviceId}) IN (
    SELECT wanted.deployment_id, wanted.device_id
    FROM jsonb_to_recordset(${list}::jsonb) AS wanted(deployment_id uuid, device_id uuid)
  )`;
}
