/**
 * Delivery-time re-check of a deployment's install.
 *
 * Cancelling a deployment ends the commands that still wait. One that is just
 * being sent is left alone, since it may already have reached the device. When
 * that delivery then fails, the command goes back to waiting, after the cancel
 * looked. So the claim asks once more whether the deployment still wants the
 * install on this device.
 *
 * The result row is found by what the command itself carries: the link to the
 * command (`device_command_id`) is written only after the first push. Both claim
 * legs can read it: a result follows its device's organization, which is the
 * agent's own on the heartbeat, and the push runs in system scope. A failed read
 * throws, and the claim then holds the command.
 */
import { and, eq } from 'drizzle-orm';
import { deploymentResults } from '../db/schema';
import { PG_UUID_REGEX } from '../utils/uuid';
import type { CommandRevalidationCancel, CommandRevalidationReader, CommandRevalidationRow } from './commandClaimEligibility';

const DEPLOYMENT_CANCELLED = {
  cancel: 'deployment_cancelled',
  detail: {},
  error: 'Install not sent: its deployment was cancelled before the device received it.',
} as const satisfies CommandRevalidationCancel;

export async function cancelledDeploymentRefusal(
  reader: CommandRevalidationReader,
  row: CommandRevalidationRow,
): Promise<CommandRevalidationCancel | null> {
  const deploymentId = (row.payload as { deploymentId?: unknown } | null)?.deploymentId;
  if (typeof deploymentId !== 'string' || !PG_UUID_REGEX.test(deploymentId)) return null;
  const [cancelled] = await reader
    .select({ id: deploymentResults.id })
    .from(deploymentResults)
    .where(and(
      eq(deploymentResults.deploymentId, deploymentId),
      eq(deploymentResults.deviceId, row.deviceId),
      eq(deploymentResults.status, 'cancelled'),
    ))
    .limit(1);
  return cancelled ? DEPLOYMENT_CANCELLED : null;
}
