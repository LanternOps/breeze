import { eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { db } from '../../db';
import { backupJobs, devices } from '../../db/schema';
import { withAuthDbAccessContext, type AuthContext } from '../../middleware/auth';
import { writeRouteAudit, type RouteAuditInput } from '../../services/auditEvents';
import type { CommandResult } from '../../services/commandQueue';
import type { ResilienceOperation, ResilienceResourceRef } from '../../services/resilienceSiteAuthorization';
import { deviceTenantAcceptsCommand, tenantInactiveRefusalResponse } from '../../services/tenantWorkEligibility';
import { classifyCommandFailure } from '../systemTools/fileBrowserHelpers';
import { authorizeRouteResilienceResources } from './resilienceAuthorization';

/**
 * What the SQL Server and Hyper-V routes share when they wait for a device
 * without a request transaction (middleware/selfManagedDbContextRoutes.ts).
 */

/** The code of a 500 that says the command did not succeed. Without a code, a 5xx reads as "not known" on the pages. */
export const COMMAND_FAILED_CODE = 'command_failed';

/**
 * True when nobody can say what the device did, so that it is not told as a
 * failure. Decided where the other device routes decide it
 * (`classifyCommandFailure`), plus one text of these commands: the agent lost
 * the helper that ran it (agent/internal/sessionbroker), which can go on alone.
 */
export function isUnanswered(result: CommandResult): boolean {
  if (result.status === 'completed' || result.neverSent) return false;
  return classifyCommandFailure(result, { mutating: true }).unverified === true
    || /session closed while waiting for response/.test(result.error ?? '');
}

/** The device answered, and its backup is recorded as failed for this reason. */
export class BackupRefusedError extends Error {}

/** The command never left the server and is closed, so it cannot run any more. */
export function commandNotSent(c: Context): Response {
  return c.json({ error: 'The command was never sent to the device, so it did not run', code: 'command_not_sent' }, 503);
}

/**
 * Records how a command ended that did not succeed. The entry written with the
 * command says only "dispatched", and it switches off the general entry of the
 * request (index.ts). When there is no command that general one is written, so
 * nothing is recorded here.
 */
export function auditUnsuccessful(c: Context, result: CommandResult, event: Omit<RouteAuditInput, 'result'>): void {
  if (result.status === 'completed' || result.provenance === 'no_row') return;
  const [outcome, code] = result.neverSent ? ['failure', 'command_not_sent'] as const
    : isUnanswered(result) ? ['dispatched', 'command_timeout'] as const
      : ['failure', COMMAND_FAILED_CODE] as const;
  writeRouteAudit(c, { ...event, result: outcome, details: { ...event.details, code } });
}

/**
 * Why a backup the device called completed was refused when it was recorded, or
 * null. The stored job says so, not the answer: the command's own result is
 * recorded first, and it is what the refusal was written for. Runs in the
 * caller's DB context.
 */
export async function refusedBackupReason(jobId: string): Promise<string | null> {
  const [job] = await db.select({ status: backupJobs.status, errorLog: backupJobs.errorLog })
    .from(backupJobs).where(eq(backupJobs.id, jobId)).limit(1);
  return job?.status === 'failed' ? job.errorLog || 'The backup was not recorded as a restore point' : null;
}

/**
 * Stores what a device answered, in a short transaction of its own. The wait
 * before it can be long, so everything the first transaction checked is read
 * again: `store` runs only when the caller may still act on these resources in
 * this organization and the organization is active. Otherwise nothing is stored
 * and the caller gets the answer that the first check gives.
 */
export async function storeAfterDeviceWait<T>(
  c: Context,
  auth: AuthContext,
  input: {
    orgId: string;
    deviceId: string;
    commandType: string;
    refs: readonly ResilienceResourceRef[];
    operation: ResilienceOperation;
  },
  store: () => Promise<T>,
): Promise<{ response: Response } | { stored: T }> {
  // Reads on a connection of its own, so not inside the transaction below.
  const tenantActive = await deviceTenantAcceptsCommand({ deviceId: input.deviceId, commandType: input.commandType });

  return withAuthDbAccessContext(auth, async () => {
    // A move to another organization locks the device row (services/deviceOrgMove).
    // With this lock it is either over, and the check below sees it, or it
    // starts after the result is stored and takes the result along.
    await db.select({ id: devices.id }).from(devices).where(eq(devices.id, input.deviceId)).for('key share');
    const authorization = await authorizeRouteResilienceResources(c, input.orgId, input.refs, input.operation);
    if (!authorization.ok) return { response: authorization.response };
    if (!tenantActive) return { response: tenantInactiveRefusalResponse(c) };
    return { stored: await store() };
  });
}
