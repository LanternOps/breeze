import { eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { db } from '../../db';
import { devices } from '../../db/schema';
import { withAuthDbAccessContext, type AuthContext } from '../../middleware/auth';
import type { CommandResult } from '../../services/commandQueue';
import type { ResilienceOperation, ResilienceResourceRef } from '../../services/resilienceSiteAuthorization';
import { deviceTenantAcceptsCommand, tenantInactiveRefusalResponse } from '../../services/tenantWorkEligibility';
import { authorizeRouteResilienceResources } from './resilienceAuthorization';

/**
 * What the SQL Server and Hyper-V routes share when they wait for a device
 * without a request transaction (middleware/selfManagedDbContextRoutes.ts).
 */

/** The code of a 500 that says the command did not succeed. Without a code, a 5xx reads as "not known" on the pages. */
export const COMMAND_FAILED_CODE = 'command_failed';

/**
 * True when nobody can say what the device did: no answer in time, the agent
 * lost the helper that ran the command (its texts are in
 * agent/internal/sessionbroker) and that can go on without it, or the outcome
 * comes from the server and not from the device (`CommandProvenance`).
 */
export function isUnanswered(result: CommandResult): boolean {
  if (result.status === 'timeout') return true;
  return result.status === 'failed' && (
    result.provenance === 'server_outcome'
    || /session closed while waiting for response|sessionbroker: command timed out/.test(result.error ?? '')
  );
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
