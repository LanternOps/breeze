/**
 * Microsoft 365 connection management for the Breeze identity tools.
 *
 * One connection per org. The app client secret is an admin god-key: it is
 * encrypted at rest (secretCrypto), validated by a live Graph call before it is
 * stored (fail-closed), and NEVER returned by any read endpoint.
 *
 * Gated by M365_ENABLED (whole group 404s when off) and by ORGS_WRITE + MFA on
 * mutations, mirroring the Google Workspace connection routes.
 */

import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { db } from '../db';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from '../services/siteCeilingAccess';
import { m365Connections } from '../db/schema/m365';
import { authMiddleware, requireMfa, requirePermission } from '../middleware/auth';
import { writeRouteAudit } from '../services/auditEvents';
import { captureException } from '../services/sentry';
import { decryptForColumn, encryptSecret } from '../services/secretCrypto';
import { resolveScopedOrgId } from './c2c/helpers';
import { PERMISSIONS } from '../services/permissions';
import { M365_ENABLED } from '../config/env';
import { acquireClientCredentialsToken, testGraphAccess, isM365TenantId } from '../services/c2cM365';

import { credentialIdentityChanged } from '../services/credentialOriginBinding';
import { managedOrgRefusal } from '../services/unassignedPool/protectedOrg';
export const m365Routes = new Hono();

const requireOrgsRead = requirePermission(PERMISSIONS.ORGS_READ.resource, PERMISSIONS.ORGS_READ.action);
const requireOrgsWrite = requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action);

const legacyDirectForOrg = (orgId: string) =>
  and(eq(m365Connections.orgId, orgId), eq(m365Connections.profile, 'legacy-direct'));

// Every endpoint requires an authenticated session (populates c.get('auth') for
// the requirePermission / requireMfa guards below). Without this the guards see
// no auth context and reject every request with 401.
m365Routes.use('*', authMiddleware);

// Only the singular legacy-direct surface is dark unless its feature flag is
// on. The customer-graph-read routes have their own onboarding gate.
m365Routes.use('/connection', async (c, next) => {
  if (!M365_ENABLED) return c.json({ error: 'Microsoft 365 integration is not enabled' }, 404);
  await next();
});

const connectSchema = z.object({
  tenantId: z.string().min(1).max(64),
  clientId: z.string().min(1).max(64),
  // Azure AD app client secret. Validated by a live Graph call, then encrypted.
  // Left out: keep the stored secret.
  clientSecret: z.string().min(1).max(2048).optional(),
});

/** The stored secret in the clear, or null when it cannot be read. */
function readStoredSecret(row: typeof m365Connections.$inferSelect): string | null {
  try {
    return decryptForColumn('m365_connections', 'client_secret', row.clientSecret);
  } catch (err) {
    console.error('[m365] stored client secret could not be read', err instanceof Error ? err.message : err);
    return null;
  }
}

function toConnectionResponse(row: typeof m365Connections.$inferSelect) {
  // Never include client_secret.
  return {
    tenantId: row.tenantId,
    clientId: row.clientId,
    displayName: row.displayName,
    status: row.status,
    lastVerifiedAt: row.lastVerifiedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// ── Get connection status ─────────────────────────────────────────────────────
m365Routes.get('/connection', requireOrgsRead, async (c) => {
  const auth = c.get('auth');
  const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
  if (!orgId) return c.json({ error: 'orgId is required for this scope' }, 400);

  const [row] = await db
    .select()
    .from(m365Connections)
    .where(legacyDirectForOrg(orgId))
    .limit(1);

  if (!row) return c.json({ connected: false });
  return c.json({ connected: true, ...toConnectionResponse(row) });
});

// ── Create / replace connection ───────────────────────────────────────────────
m365Routes.post(
  '/connection',
  requireOrgsWrite,
  requireMfa(),
  zValidator('json', connectSchema),
  async (c) => {
    const auth = c.get('auth');
    // Org-wide governance: this connection IS the organization's whole
    // identity tenant — there is no per-site slice of it to narrow a
    // site-restricted caller to. `organizations:write` + MFA are not enough
    // (services/siteCeilingAccess.ts, contract-site-ceiling-gate).
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) return c.json({ error: 'orgId is required for this scope' }, 400);
    // Neither Breeze-managed org is a target: canAccessOrg is true for the
    // holding org under system scope, and the Quick Support org is in every
    // partner member's accessible set.
    const managedOrg = await managedOrgRefusal(orgId);
    if (managedOrg) return c.json(managedOrg, 409);
    const payload = c.req.valid('json');

    // Tenant id must be a canonical Entra tenant GUID (the M365TenantId brand
    // acquireClientCredentialsToken now requires). Reject domain-form / malformed
    // ids here, before they reach the token URL.
    const tenantId = payload.tenantId;
    if (!isM365TenantId(tenantId)) {
      return c.json(
        {
          error: 'tenantId must be a Microsoft 365 tenant GUID',
          hint: 'Use the Directory (tenant) ID (a GUID) from the Entra app registration Overview, not the contoso.onmicrosoft.com domain.',
        },
        400,
      );
    }

    // No secret in the request: the stored one stays, and is what the live
    // check below runs with. It belongs to the stored tenant and app
    // registration, so another one of either needs its own.
    let stored: typeof m365Connections.$inferSelect | null = null;
    let clientSecret = payload.clientSecret;
    if (clientSecret === undefined) {
      [stored = null] = await db.select().from(m365Connections).where(legacyDirectForOrg(orgId)).limit(1);
      if (!stored || credentialIdentityChanged(stored, payload, ['tenantId', 'clientId'])) {
        return c.json({
          error: 'Enter the client secret: it is required for a new connection and for another tenant or app registration',
          code: 'SECRET_REQUIRED',
          field: 'clientSecret',
        }, 400);
      }
      const storedSecret = readStoredSecret(stored);
      if (!storedSecret) {
        return c.json({ error: 'The stored client secret could not be read. Enter the secret again.', code: 'STORED_SECRET_UNREADABLE', field: 'clientSecret' }, 400);
      }
      clientSecret = storedSecret;
    }

    // Fail-closed: prove the app credentials work before storing, by acquiring a
    // client-credentials token and making a live Graph call. Surfaces a bad
    // secret or missing admin consent immediately with a clear message.
    let displayName: string | null = null;
    try {
      const token = await acquireClientCredentialsToken({
        tenantId,
        clientId: payload.clientId,
        clientSecret,
      });
      const graphTest = await testGraphAccess(token.accessToken);
      if (!graphTest.ok) {
        return c.json(
          {
            error: `Could not verify the Microsoft 365 connection: ${graphTest.error ?? 'Graph access failed'}`,
            hint: 'Confirm the app registration has admin consent for the required Graph application permissions and that the tenant/client id and secret are correct.',
          },
          400,
        );
      }
      displayName = graphTest.orgDisplayName ?? null;
    } catch (err) {
      return c.json(
        {
          error: `Could not verify the Microsoft 365 connection: ${err instanceof Error ? err.message : 'token acquisition failed'}`,
          hint: 'Confirm the tenant id, client id, and client secret are correct and the app has admin consent.',
        },
        400,
      );
    }

    const now = new Date();
    const verified = {
      tenantId: payload.tenantId,
      clientId: payload.clientId,
      displayName,
      status: 'active',
      lastVerifiedAt: now,
      updatedAt: now,
    } as const;

    let row: typeof m365Connections.$inferSelect | undefined;
    if (stored?.clientSecret) {
      // Only the row the check ran with: the secret column is not written.
      [row] = await db
        .update(m365Connections)
        .set(verified)
        .where(and(
          eq(m365Connections.id, stored.id),
          legacyDirectForOrg(orgId),
          eq(m365Connections.clientSecret, stored.clientSecret),
        ))
        .returning();
      if (!row) {
        return c.json({ error: 'The connection was changed while it was being verified. Reload and try again.', code: 'CONNECTION_CHANGED' }, 409);
      }
    } else {
      const encryptedSecret = encryptSecret(clientSecret);
      if (!encryptedSecret) return c.json({ error: 'Failed to encrypt the client secret' }, 500);
      [row] = await db
        .insert(m365Connections)
        .values({
          ...verified,
          orgId,
          clientSecret: encryptedSecret,
          profile: 'legacy-direct',
          authMode: 'client-secret-legacy',
          credentialDomain: 'legacy-direct',
          vaultRef: null,
          credentialVersion: null,
          permissionManifestVersion: 0,
          observedGrants: [],
          createdBy: auth.user?.id ?? null,
          createdAt: now,
        })
        .onConflictDoUpdate({
          target: [m365Connections.orgId, m365Connections.profile],
          set: { ...verified, clientSecret: encryptedSecret },
        })
        .returning();
    }

    if (!row) {
      captureException(new Error('m365_connection upsert returned no row'), c);
      return c.json({ error: 'Failed to save connection' }, 500);
    }

    writeRouteAudit(c, {
      orgId,
      action: 'm365.connection.upsert',
      resourceType: 'm365_connection',
      resourceId: row.id,
      resourceName: row.tenantId,
      details: { tenantId: row.tenantId, clientId: row.clientId },
    });

    return c.json({ connected: true, ...toConnectionResponse(row) }, 201);
  },
);

// ── Delete connection ─────────────────────────────────────────────────────────
m365Routes.delete('/connection', requireOrgsWrite, requireMfa(), async (c) => {
  const auth = c.get('auth');
  // Org-wide governance: this connection IS the organization's whole
  // identity tenant — there is no per-site slice of it to narrow a
  // site-restricted caller to. `organizations:write` + MFA are not enough
  // (services/siteCeilingAccess.ts, contract-site-ceiling-gate).
  if (!canMutateOrgWideGovernance(auth)) {
    return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
  }
  const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
  if (!orgId) return c.json({ error: 'orgId is required for this scope' }, 400);

  const [row] = await db
    .delete(m365Connections)
    .where(legacyDirectForOrg(orgId))
    .returning();

  if (row) {
    writeRouteAudit(c, {
      orgId,
      action: 'm365.connection.delete',
      resourceType: 'm365_connection',
      resourceId: row.id,
      resourceName: row.tenantId,
    });
  }

  return c.json({ connected: false });
});
