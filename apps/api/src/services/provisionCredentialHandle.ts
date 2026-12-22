import { randomBytes } from 'node:crypto';
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import { db, hasDbAccessContext, runAfterDbContextCommit, withDbTransaction, withSystemDbAccessContext } from '../db';
import { devices, provisionCredentialHandles } from '../db/schema';
import { envInt } from '../utils/envInt';
import { CLEARED_AGENT_CREDENTIALS, sha256Hex } from './agentCredentialHashes';
import { ANONYMOUS_ACTOR_ID } from './auditEvents';
import { createAuditLogAsync } from './auditService';

/**
 * Canonical shape of a provision credential-handle token: 64 chars of
 * lowercase hex (32 bytes / 256 bits of CSPRNG entropy). The token IS the
 * bearer credential for the one-time fetch, so it must be unguessable.
 * Used by both the generator and the route-side input validator.
 */
export const PROVISION_HANDLE_TOKEN_PATTERN = /^[a-f0-9]{64}$/;

/** Generates a 64-char hex provision credential-handle token (256 bits). */
export function generateProvisionHandleToken(): string {
  return randomBytes(32).toString('hex');
}

/**
 * TTL for a freshly-issued provision credential handle. Short by design —
 * the admin provisions and immediately fetches the blob in the same flow.
 * Tunable via env for testing; production default is 5 minutes.
 */
export function provisionHandleExpiresAt(): Date {
  const ttlMin = envInt('PROVISION_HANDLE_TTL_MINUTES', 5);
  return new Date(Date.now() + ttlMin * 60 * 1000);
}

/** The fields of a handle row that retiring it needs. */
export interface RetirableProvisionCredentialHandle {
  id: string;
  deviceId: string;
  credentials: unknown;
}

/** The user whose fetch of an expired handle retires it. */
export interface ProvisionCredentialHandleRetiringUser {
  userId: string;
}

/**
 * What retired a handle: the scheduled sweep, which acts as the system, or a
 * user's fetch of an expired handle, which is recorded as that user's action.
 */
type RetireOrigin =
  | { via: 'sweep' }
  | { via: 'expired_fetch'; userId: string };

function mintedAgentToken(credentials: unknown): string | null {
  if (!credentials || typeof credentials !== 'object') return null;
  const token = (credentials as Record<string, unknown>).auth_token;
  return typeof token === 'string' && token.length > 0 ? token : null;
}

/**
 * Retire the credentials a handle was minted with on the device it was minted
 * for, when that device is still pending (never connected) and still carries
 * exactly those credentials. A device that has since connected, or whose
 * credentials were replaced, is left alone. Uses the ambient `db`.
 * A cleared device gets one audit row, written only once the outermost
 * transaction commits, so an operator can see why the pending device can no
 * longer connect: the sweep's row names the system on a schedule, an expired
 * fetch's row names the fetching user. Returns whether a device row was
 * changed.
 */
async function retirePendingDeviceCredentials(
  deviceId: string,
  credentials: unknown,
  origin: RetireOrigin,
): Promise<boolean> {
  const token = mintedAgentToken(credentials);
  if (!token) return false;
  const rows = await db
    .update(devices)
    .set({ ...CLEARED_AGENT_CREDENTIALS, updatedAt: new Date() })
    .where(
      and(
        eq(devices.id, deviceId),
        eq(devices.status, 'pending'),
        eq(devices.agentTokenHash, sha256Hex(token)),
      ),
    )
    .returning({ id: devices.id, orgId: devices.orgId, hostname: devices.hostname });
  const cleared = rows[0];
  if (!cleared) return false;
  const actor = origin.via === 'sweep'
    ? { actorType: 'system' as const, actorId: ANONYMOUS_ACTOR_ID, initiatedBy: 'schedule' as const }
    : { actorType: 'user' as const, actorId: origin.userId, initiatedBy: 'manual' as const };
  runAfterDbContextCommit('provisionCredentialHandle.retire.audit', () => createAuditLogAsync({
    orgId: cleared.orgId,
    ...actor,
    action: 'device.provision.credentials_retired',
    resourceType: 'device',
    resourceId: cleared.id,
    resourceName: cleared.hostname,
    details: { reason: 'credential_link_expired_unfetched', via: origin.via },
    result: 'success',
  }));
  return true;
}

/**
 * Retire one handle that will never be delivered: delete it and retire the
 * pending device credentials it carries, so neither the stored blob nor a
 * copy of it taken earlier stays a usable device credential. A handle that was
 * already consumed was delivered, so only its row is deleted: the device may
 * still be on its way to its first connection with those credentials. A
 * handle that is already gone was settled by whoever deleted it (a fetch that
 * consumed it, the sweep, or another expired fetch), so nothing more is done.
 * `user` is the user whose fetch found the handle expired; the audit row of a
 * clearing names them. Uses the ambient `db`; the caller provides the context
 * (and a savepoint if it catches).
 */
export async function retireProvisionCredentialHandle(
  handle: RetirableProvisionCredentialHandle,
  user: ProvisionCredentialHandleRetiringUser,
): Promise<void> {
  const [deleted] = await db
    .delete(provisionCredentialHandles)
    .where(eq(provisionCredentialHandles.id, handle.id))
    .returning({ consumedAt: provisionCredentialHandles.consumedAt });
  if (!deleted || deleted.consumedAt) return;
  await retirePendingDeviceCredentials(handle.deviceId, handle.credentials, {
    via: 'expired_fetch',
    userId: user.userId,
  });
}

export interface ProvisionCredentialHandleSweepResult {
  handlesDeleted: number;
  deviceCredentialsCleared: number;
}

/**
 * Delete every expired provisioning credential handle and retire the pending
 * device credentials it was minted with, unless the handle was consumed
 * (delivered), as `retireProvisionCredentialHandle` does for one. Runs in
 * batches, oldest expiry first.
 * A handle a concurrent fetch holds is skipped (`SKIP LOCKED`), not waited
 * for: that fetch either consumes and deletes it or leaves it for the next
 * run. Run with no DB context held (the scheduled job), each batch commits in
 * its own system-scope transaction, so its locks are released and its audit
 * writes start when it commits rather than when the whole run ends. Run
 * inside a context, each batch is a savepoint of that context's transaction.
 */
export async function sweepExpiredProvisionCredentialHandles(
  options: { batchSize?: number; maxBatches?: number } = {},
): Promise<ProvisionCredentialHandleSweepResult> {
  const batchSize = options.batchSize ?? 200;
  const maxBatches = options.maxBatches ?? 50;
  const result: ProvisionCredentialHandleSweepResult = { handlesDeleted: 0, deviceCredentialsCleared: 0 };

  const inOwnTransaction = <T>(fn: () => Promise<T>): Promise<T> => (hasDbAccessContext()
    ? withDbTransaction(fn)
    : withSystemDbAccessContext(fn, 'provisionCredentialHandle.sweepBatch'));
  for (let batch = 0; batch < maxBatches; batch++) {
    const deleted = await inOwnTransaction(async () => {
      const expired = db
        .select({ id: provisionCredentialHandles.id })
        .from(provisionCredentialHandles)
        .where(lt(provisionCredentialHandles.expiresAt, sql`now()`))
        .orderBy(provisionCredentialHandles.expiresAt)
        .limit(batchSize)
        .for('update', { skipLocked: true });
      const rows = await db
        .delete(provisionCredentialHandles)
        .where(inArray(provisionCredentialHandles.id, expired))
        .returning({
          id: provisionCredentialHandles.id,
          deviceId: provisionCredentialHandles.deviceId,
          credentials: provisionCredentialHandles.credentials,
          consumedAt: provisionCredentialHandles.consumedAt,
        });
      let cleared = 0;
      for (const row of rows) {
        if (row.consumedAt) continue;
        if (await retirePendingDeviceCredentials(row.deviceId, row.credentials, { via: 'sweep' })) cleared++;
      }
      return { count: rows.length, cleared };
    });
    result.handlesDeleted += deleted.count;
    result.deviceCredentialsCleared += deleted.cleared;
    if (deleted.count < batchSize) break;
  }
  return result;
}
