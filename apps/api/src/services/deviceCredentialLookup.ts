/**
 * Device lookups by a presented bearer token's hash, for the routes that take
 * a device credential before any device is known: the agent certificate
 * renewal routes (routes/agents/mtls.ts) and every Breeze Helper route
 * (middleware/helperAuth.ts).
 *
 * Both run in system context with the hash as the only predicate, so each
 * lookup must be served by an index on the hash columns it names
 * (2027-02-15-100000-device-token-hash-indexes.sql). The query builders are
 * exported so the index contract test plans exactly these queries.
 *
 * Callers meter the source before calling (services/credentialLookupSourceLimit.ts).
 */
import { eq, or } from 'drizzle-orm';
import { db } from '../db';
import { devices, organizations } from '../db/schema';

/**
 * The device whose CURRENT or PREVIOUS agent token hashes to `tokenHash`.
 * Each arm is served by its own partial index; the planner combines them with
 * a BitmapOr. Run it inside a system DB context.
 */
export function agentBearerDeviceLookup(tokenHash: string) {
  return db
    .select({
      id: devices.id,
      orgId: devices.orgId,
      agentId: devices.agentId,
      hostname: devices.hostname,
      status: devices.status,
      agentTokenHash: devices.agentTokenHash,
      previousTokenHash: devices.previousTokenHash,
      previousTokenExpiresAt: devices.previousTokenExpiresAt,
      agentTokenSuspendedAt: devices.agentTokenSuspendedAt,
      mtlsCertExpiresAt: devices.mtlsCertExpiresAt,
      mtlsCertCfId: devices.mtlsCertCfId,
      mtlsCertSerialNumber: devices.mtlsCertSerialNumber,
      mtlsRenewalRequestedSerial: devices.mtlsRenewalRequestedSerial,
      organizationType: organizations.type,
    })
    .from(devices)
    .leftJoin(organizations, eq(organizations.id, devices.orgId))
    .where(or(eq(devices.agentTokenHash, tokenHash), eq(devices.previousTokenHash, tokenHash)))
    .limit(1);
}

/**
 * The device columns the helper routes read, for the bearer lookup below and
 * for the per-person Assist token lookup in middleware/helperAuth.ts (which
 * finds the device by the principal's bound device id, not by a hash).
 */
export const helperDeviceColumns = {
  id: devices.id,
  agentId: devices.agentId,
  ownershipEpoch: devices.ownershipEpoch,
  orgId: devices.orgId,
  siteId: devices.siteId,
  hostname: devices.hostname,
  osType: devices.osType,
  osVersion: devices.osVersion,
  agentVersion: devices.agentVersion,
  assistIdentityEnforcedAt: devices.assistIdentityEnforcedAt,
  // With the stamp above, decides whether GET /helper/config offers requests
  // on the device credential (services/assistRequests/availability.ts).
  assistPrincipalProtocolVersion: devices.assistPrincipalProtocolVersion,
  helperTokenHash: devices.helperTokenHash,
  previousHelperTokenHash: devices.previousHelperTokenHash,
  previousHelperTokenExpiresAt: devices.previousHelperTokenExpiresAt,
  pendingHelperTokenHash: devices.pendingHelperTokenHash,
  pendingTokenExpiresAt: devices.pendingTokenExpiresAt,
  status: devices.status,
  agentTokenSuspendedAt: devices.agentTokenSuspendedAt,
  partnerId: organizations.partnerId,
  // Pre-assignment: a device parked in a holding org is refused by the caller.
  organizationType: organizations.type,
};

/**
 * The device whose current, previous or staged (pending) helper token hashes
 * to `tokenHash`. Issue #2621: the staged helper credential must be findable
 * too, otherwise a helper holding the persisted-but-unconfirmed token 401s.
 * Each arm is served by its own partial index. Run it inside a system DB
 * context.
 */
export function helperBearerDeviceLookup(tokenHash: string) {
  return db
    .select(helperDeviceColumns)
    .from(devices)
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .where(
      or(
        eq(devices.helperTokenHash, tokenHash),
        eq(devices.previousHelperTokenHash, tokenHash),
        eq(devices.pendingHelperTokenHash, tokenHash)
      )
    )
    .limit(1);
}
