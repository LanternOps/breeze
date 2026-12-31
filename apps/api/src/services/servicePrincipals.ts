import { randomBytes, createHash } from 'crypto';
import { and, desc, eq, gt, isNull, or } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { apiKeys, servicePrincipals } from '../db/schema';
import { createAuditLogAsync } from './auditService';
import { apiKeyCreatorBelongsToOrg, isApiKeyCreatorActiveMember } from './apiKeyAuthorization';

/**
 * SR2-15: service-principal lifecycle service.
 *
 * A service principal is an explicit, opt-in, org-owned non-human identity
 * (`service_principals`). It exists so automation owned by an off-boarded
 * human can be migrated onto a first-class identity instead of silently
 * surviving on a dead human's live permissions (the human-key path in
 * `apiKeyAuthorization.ts` denies once the creator loses membership — a
 * service principal is the deliberate, audited escape hatch when the
 * automation itself is meant to keep running).
 *
 * Every mutation here runs inside the caller's already-established request
 * DB context (routes/servicePrincipals.ts is mounted behind `authMiddleware`,
 * which opens `withDbAccessContext` for the whole dispatch) — these functions
 * do not open their own DB context.
 */

export type ServicePrincipal = typeof servicePrincipals.$inferSelect;
export type ServicePrincipalApiKey = typeof apiKeys.$inferSelect;
/**
 * The moved key, without its hash (as the other key routes answer). `key` is
 * set only when an administrator took the key over: the new secret, returned
 * this once, as key creation and rotation do.
 */
export type MigratedServicePrincipalKey = Omit<ServicePrincipalApiKey, 'keyHash'> & { key?: string };

export class ServicePrincipalNotFoundError extends Error {
  constructor(principalId: string) {
    super(`Service principal not found: ${principalId}`);
    this.name = 'ServicePrincipalNotFoundError';
  }
}

export class ApiKeyNotFoundError extends Error {
  constructor(keyId: string) {
    super(`API key not found: ${keyId}`);
    this.name = 'ApiKeyNotFoundError';
  }
}

/**
 * The caller may move the key, but it cannot be moved onto this service
 * principal: it is revoked or expired, or already belongs to a service
 * principal (for an administrator's takeover: to another one).
 */
export class ApiKeyNotMigratableError extends Error {
  constructor() {
    super('Only an active human API key can be moved to a service principal');
    this.name = 'ApiKeyNotMigratableError';
  }
}

// Mirrors routes/apiKeys.ts's generateApiKey (identical brz_-prefix + SHA-256
// hash scheme). Duplicated locally rather than cross-imported from a route
// file — the same duplication already exists between routes/apiKeys.ts and
// middleware/apiKeyAuth.ts for hashApiKey, so this matches established
// convention for this exact helper rather than introducing a new shared
// module or a service→route import.
function generateApiKey(): { fullKey: string; keyPrefix: string; keyHash: string } {
  const randomPart = randomBytes(32).toString('base64url').slice(0, 32);
  const fullKey = `brz_${randomPart}`;
  const keyPrefix = fullKey.slice(0, 12);
  const keyHash = createHash('sha256').update(fullKey).digest('hex');
  return { fullKey, keyPrefix, keyHash };
}

export async function createServicePrincipal(input: {
  orgId: string;
  name: string;
  scopes: string[];
  createdBy: string;
}): Promise<ServicePrincipal> {
  const [row] = await db
    .insert(servicePrincipals)
    .values({
      orgId: input.orgId,
      name: input.name,
      scopes: input.scopes,
      status: 'active',
      createdBy: input.createdBy,
    })
    .returning();

  if (!row) {
    throw new Error('Failed to create service principal');
  }

  createAuditLogAsync({
    orgId: row.orgId,
    actorId: input.createdBy,
    action: 'service_principal.create',
    resourceType: 'service_principal',
    resourceId: row.id,
    resourceName: row.name,
    details: { scopes: row.scopes },
    result: 'success',
  });

  return row;
}

/**
 * Mint a NEW api_keys row bound to `principalId` (principalType='service')
 * and revoke any prior ACTIVE key for that principal. Returns the raw key
 * exactly once — same "shown only on mint/rotate" contract as
 * routes/apiKeys.ts. The revoke-then-mint ordering means there is never a
 * window where two keys are simultaneously active for one principal.
 */
export class ServicePrincipalMcpDomainsConflictError extends Error {
  constructor() {
    super('The principal has several active keys whose MCP tool areas do not overlap; revoke the extra keys, then rotate.');
    this.name = 'ServicePrincipalMcpDomainsConflictError';
  }
}

/**
 * The narrowest of several stored `mcp_domains` values: `null` (unrestricted)
 * loses to any restricted set and restricted sets intersect. An empty
 * intersection is not storable (the CHECK forbids `[]`) and any pick would be
 * wider than one of the inputs, so it refuses instead (fail closed). Only
 * reachable with several active keys at once, which revoke-then-mint avoids.
 */
function narrowestMcpDomains(values: Array<string[] | null>): string[] | null {
  const restricted = values.filter((v): v is string[] => v !== null);
  if (restricted.length === 0) return null;
  const [first, ...rest] = restricted;
  const intersection = first!.filter((d) => rest.every((r) => r.includes(d)));
  if (intersection.length === 0) throw new ServicePrincipalMcpDomainsConflictError();
  return intersection;
}

export async function rotateServicePrincipalKey(
  principalId: string,
  actorId: string,
): Promise<{ apiKeyId: string; key: string; keyPrefix: string }> {
  const [principal] = await db
    .select()
    .from(servicePrincipals)
    .where(eq(servicePrincipals.id, principalId))
    .limit(1);

  if (!principal) {
    throw new ServicePrincipalNotFoundError(principalId);
  }

  // B-W02 (#6156): carry MCP tool domains into the replacement so rotation
  // never widens a restricted key. Source: the active key(s) — the narrowest
  // if there are several — else the most recent key (a revoked restricted key
  // followed by a rotate must not come back unrestricted). Only a principal
  // that never had a key mints an unrestricted one.
  const priorKeys = await db
    .select({ mcpDomains: apiKeys.mcpDomains, mcpToolListMode: apiKeys.mcpToolListMode, status: apiKeys.status })
    .from(apiKeys)
    .where(eq(apiKeys.principalId, principalId))
    .orderBy(desc(apiKeys.createdAt), desc(apiKeys.id));
  const activePrior = priorKeys.filter((k) => k.status === 'active');
  const carriedMcpDomains = narrowestMcpDomains(
    (activePrior.length > 0 ? activePrior : priorKeys.slice(0, 1)).map((k) => k.mcpDomains ?? null),
  );
  // #12429: the tool list mode is one value with nothing to intersect, so the
  // most recent active key's is kept exactly (else the most recent key's); a
  // principal that never had a key mints one that inherits.
  const carriedMcpToolListMode = (activePrior[0] ?? priorKeys[0])?.mcpToolListMode ?? null;

  await db
    .update(apiKeys)
    .set({ status: 'revoked', updatedAt: new Date() })
    .where(and(eq(apiKeys.principalId, principalId), eq(apiKeys.status, 'active')));

  const { fullKey, keyPrefix, keyHash } = generateApiKey();

  const [newKey] = await db
    .insert(apiKeys)
    .values({
      orgId: principal.orgId,
      name: `${principal.name} (service key)`,
      keyHash,
      keyPrefix,
      scopes: principal.scopes,
      mcpDomains: carriedMcpDomains,
      mcpToolListMode: carriedMcpToolListMode,
      createdBy: actorId,
      status: 'active',
      principalType: 'service',
      principalId: principal.id,
    })
    .returning();

  if (!newKey) {
    throw new Error('Failed to mint service principal key');
  }

  createAuditLogAsync({
    orgId: principal.orgId,
    actorId,
    action: 'service_principal.rotate_key',
    resourceType: 'service_principal',
    resourceId: principal.id,
    resourceName: principal.name,
    // NEVER log the raw key or its hash — prefix only.
    details: { newKeyId: newKey.id, newKeyPrefix: newKey.keyPrefix },
    result: 'success',
  });

  return { apiKeyId: newKey.id, key: fullKey, keyPrefix: newKey.keyPrefix };
}

/**
 * Disable a principal (status='disabled') and cascade-revoke every active
 * key bound to it. This is the disable-cascade gate that
 * `authorizeServicePrincipalKey` relies on: a disabled principal denies at
 * auth time regardless, but revoking the keys here means a re-enable (were
 * one ever added) never silently resurrects old credentials.
 */
export async function disableServicePrincipal(
  principalId: string,
  actorId: string,
): Promise<ServicePrincipal> {
  const [updated] = await db
    .update(servicePrincipals)
    .set({ status: 'disabled', updatedAt: new Date(), lastUpdatedBy: actorId })
    .where(eq(servicePrincipals.id, principalId))
    .returning();

  if (!updated) {
    throw new ServicePrincipalNotFoundError(principalId);
  }

  await db
    .update(apiKeys)
    .set({ status: 'revoked', updatedAt: new Date() })
    .where(and(eq(apiKeys.principalId, principalId), eq(apiKeys.status, 'active')));

  createAuditLogAsync({
    orgId: updated.orgId,
    actorId,
    action: 'service_principal.disable',
    resourceType: 'service_principal',
    resourceId: updated.id,
    resourceName: updated.name,
    result: 'success',
  });

  return updated;
}

/**
 * Re-point an EXISTING human `api_keys` row onto an explicit service
 * principal — flipping `principal_type` from 'human' to 'service' and
 * setting `principal_id`. This is the ONLY mutation in the codebase that
 * flips principal_type; it is deliberately never automatic (see the module
 * docstring) and is gated at the route layer on an org-admin permission —
 * never reachable from the auth path itself.
 *
 * The key's stored scopes are re-clamped to the INTERSECTION with the
 * principal's current scopes: migrating a key that was minted with broader
 * human-delegated scopes must not hand the principal authority it was never
 * explicitly granted. (`authorizeServicePrincipalKey` would reject the
 * un-intersected scopes on the very next request anyway — clamping here
 * avoids leaving the key transiently broken.)
 *
 * When the creator moves their own key it keeps its secret and its creator.
 * When an administrator takes over the key of a creator who has left, the
 * key keeps its id, name and scopes but gets a new secret and the
 * administrator as its creator (whose permissions it then acts with over
 * MCP); the creator's copy of the old secret stops working. A key already on
 * this principal is taken over the same way once the user recorded as its
 * creator (an earlier adopter, or whoever rotated it) has left: its tools are
 * refused until then (services/aiGuardrails.ts).
 */
export async function migrateHumanKeyToServicePrincipal(
  keyId: string,
  principalId: string,
  actorId: string,
): Promise<MigratedServicePrincipalKey> {
  const [principal] = await db
    .select()
    .from(servicePrincipals)
    .where(eq(servicePrincipals.id, principalId))
    .limit(1);

  if (!principal) {
    throw new ServicePrincipalNotFoundError(principalId);
  }

  const [existingKey] = await db.select().from(apiKeys).where(eq(apiKeys.id, keyId)).limit(1);

  if (!existingKey) {
    throw new ApiKeyNotFoundError(keyId);
  }

  if (existingKey.orgId !== principal.orgId) {
    throw new Error('Cannot migrate an API key to a service principal in a different organization');
  }

  // Who may move the key: its creator, or, once the creator no longer belongs
  // to the key's organization, an administrator of that organization (the
  // route requires orgs:write and an MFA session for every caller). A live
  // colleague's key is refused exactly like a key that does not exist.
  const keyCreatorId = existingKey.createdBy;
  const isTakeover = keyCreatorId !== actorId;
  if (isTakeover) {
    const keyCreatorStillMember = await isApiKeyCreatorActiveMember({
      createdBy: keyCreatorId,
      orgId: existingKey.orgId,
    });
    if (keyCreatorStillMember) {
      throw new ApiKeyNotFoundError(keyId);
    }
  }

  const now = new Date();
  const movable = { keyCreatorId, principalId: principal.id, isTakeover, now };
  if (!isMovableKey(existingKey, movable)) {
    throw new ApiKeyNotMigratableError();
  }

  const principalScopeSet = new Set(principal.scopes ?? []);
  const clampedScopes = (existingKey.scopes ?? []).filter((scope) => principalScopeSet.has(scope));
  const move = {
    principalType: 'service' as const,
    principalId: principal.id,
    scopes: clampedScopes,
    updatedAt: now,
  };

  let migrated: ServicePrincipalApiKey | undefined;
  let newSecret: string | undefined;
  if (!isTakeover) {
    [migrated] = await db
      .update(apiKeys)
      .set(move)
      .where(guardedMoveCondition(keyId, movable))
      .returning();
  } else {
    const minted = generateApiKey();
    // The row lock, the membership re-check and the write share one
    // transaction, so a creator who is back by the time the key is held keeps
    // it, and of two takeovers only the first writes (the second then finds a
    // service key). System scope: the re-check must see a user who has left,
    // which the caller's scope may not. The caller has already read the key
    // and the principal under its own scope; the writes are pinned to them.
    migrated = await runOutsideDbContext(() =>
      withSystemDbAccessContext(async () => {
        const [held] = await db
          .select()
          .from(apiKeys)
          .where(and(eq(apiKeys.id, keyId), eq(apiKeys.orgId, principal.orgId)))
          .limit(1)
          .for('update');
        if (!held || !isMovableKey(held, movable)) {
          throw new ApiKeyNotMigratableError();
        }
        if (await apiKeyCreatorBelongsToOrg({ createdBy: keyCreatorId, orgId: held.orgId })) {
          throw new ApiKeyNotFoundError(keyId);
        }
        const [row] = await db
          .update(apiKeys)
          .set({
            ...move,
            keyHash: minted.keyHash,
            keyPrefix: minted.keyPrefix,
            createdBy: actorId,
            // A snapshot of the departed creator's sign-in state means
            // nothing for the new creator; a minted service key has none.
            creatorAuthEpoch: null,
            creatorMfaEpoch: null,
            creatorCredentialEpoch: null,
          })
          .where(guardedMoveCondition(keyId, movable))
          .returning();
        return row;
      }),
    );
    newSecret = minted.fullKey;
  }

  if (!migrated) {
    throw new ApiKeyNotMigratableError();
  }

  createAuditLogAsync({
    orgId: migrated.orgId,
    actorId,
    action: 'service_principal.migrate_key',
    resourceType: 'api_key',
    resourceId: migrated.id,
    resourceName: migrated.name,
    // NEVER log the raw key or its hash — prefix only.
    details: {
      principalId: principal.id,
      previousPrincipalType: existingKey.principalType,
      clampedScopes,
      keyCreatorId,
      // null: the caller created the key; false: taken over after the
      // creator left the organization.
      keyCreatorStillMember: isTakeover ? false : null,
      secretReplaced: isTakeover,
      ...(isTakeover ? { previousKeyPrefix: existingKey.keyPrefix, newKeyPrefix: migrated.keyPrefix } : {}),
    },
    result: 'success',
  });

  const { keyHash: _keyHash, ...withoutHash } = migrated;
  return newSecret ? { ...withoutHash, key: newSecret } : withoutHash;
}

type MoveConditions = { keyCreatorId: string; principalId: string; isTakeover: boolean; now: Date };

/**
 * Only a live key, still the creator's, may be moved: a human key, or, for an
 * administrator's takeover, a key already on this principal.
 */
function isMovableKey(
  key: Pick<ServicePrincipalApiKey, 'status' | 'expiresAt' | 'principalType' | 'principalId' | 'createdBy'>,
  { keyCreatorId, principalId, isTakeover, now }: MoveConditions,
): boolean {
  const onThisPrincipal = key.principalType === 'service' && key.principalId === principalId;
  return (
    key.status === 'active' &&
    (key.expiresAt === null || key.expiresAt > now) &&
    (key.principalType === 'human' || (isTakeover && onThisPrincipal)) &&
    key.createdBy === keyCreatorId
  );
}

/**
 * The same conditions again on the write, so a key revoked or expired between
 * the read and the write is not revived onto the principal.
 */
function guardedMoveCondition(keyId: string, { keyCreatorId, principalId, isTakeover, now }: MoveConditions) {
  const humanKey = eq(apiKeys.principalType, 'human');
  return and(
    eq(apiKeys.id, keyId),
    eq(apiKeys.status, 'active'),
    isTakeover
      ? or(humanKey, and(eq(apiKeys.principalType, 'service'), eq(apiKeys.principalId, principalId)))
      : humanKey,
    eq(apiKeys.createdBy, keyCreatorId),
    or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, now)),
  );
}
