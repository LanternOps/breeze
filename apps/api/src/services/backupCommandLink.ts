import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db';
import { backupJobs, deviceCommands } from '../db/schema';
import { PG_UUID_REGEX } from '../utils/uuid';
import { commandIncarnationIsCurrentCondition } from './commandIncarnation';
import { QUEUED_BACKUP_WORKLOAD_COMMAND_TYPES } from './commandTypes';

/**
 * The link between a backup command and the backup_jobs row it was sent for.
 *
 * A scheduled backup is dispatched under the job's own id. An on-demand SQL
 * Server or Hyper-V backup has a device_commands row of its own, and the job
 * is named in that row's payload: everything the agent sends about it carries
 * the command id.
 */

/** The job a backup command's payload names: `jobId`, or `backupJobId` from the AI tools. */
export function backupJobIdFromCommandPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  for (const key of ['jobId', 'backupJobId'] as const) {
    const value = (payload as Record<string, unknown>)[key];
    // A non-uuid would abort the lookup with 22P02, not merely miss.
    if (typeof value === 'string' && PG_UUID_REGEX.test(value)) return value;
  }
  return null;
}

/**
 * The backup job a command was sent for, or null. The job must belong to the
 * command's own device: a payload that names another device's job links to
 * nothing.
 */
export async function findBackupJobOfCommand(
  command: { deviceId: string; payload: unknown },
): Promise<{ id: string; deviceId: string } | null> {
  const jobId = backupJobIdFromCommandPayload(command.payload);
  if (!jobId) return null;
  const [job] = await db
    .select({ id: backupJobs.id, deviceId: backupJobs.deviceId })
    .from(backupJobs)
    .where(and(eq(backupJobs.id, jobId), eq(backupJobs.deviceId, command.deviceId)))
    .limit(1);
  return job ?? null;
}

/**
 * Same, from the command id alone. Only the two backup types that have a
 * command row, sent to the current install of the device. The caller still has
 * to check that the job's device is the one it is talking to.
 */
export async function findBackupJobIdByCommandId(commandId: string): Promise<string | null> {
  const [command] = await db
    .select({ deviceId: deviceCommands.deviceId, payload: deviceCommands.payload })
    .from(deviceCommands)
    .where(and(
      eq(deviceCommands.id, commandId),
      inArray(deviceCommands.type, [...QUEUED_BACKUP_WORKLOAD_COMMAND_TYPES]),
      eq(deviceCommands.targetRole, 'agent'),
      commandIncarnationIsCurrentCondition(),
    ))
    .limit(1);
  if (!command) return null;
  return (await findBackupJobOfCommand(command))?.id ?? null;
}
