/**
 * Google Workspace connection management for the Breeze identity tools.
 *
 * One connection per org. The service-account key is a domain god-key: it is
 * encrypted at rest (secretCrypto), validated by a live Directory call before
 * it is stored (fail-closed), and NEVER returned by any read endpoint.
 *
 * Gated by GOOGLE_WORKSPACE_ENABLED (whole group 404s when off) and by
 * ORGS_WRITE + MFA on mutations, mirroring the c2c connection routes.
 */

import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { db } from '../db';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from '../services/siteCeilingAccess';
import { googleWorkspaceConnections } from '../db/schema/google';
import { authMiddleware, withAuthDbAccessContext, requireMfa, requirePermission } from '../middleware/auth';
import { writeRouteAudit } from '../services/auditEvents';
import { captureException } from '../services/sentry';
import { decryptForColumn, encryptSecret } from '../services/secretCrypto';
import { resolveScopedOrgId } from './c2c/helpers';
import { PERMISSIONS } from '../services/permissions';
import { GOOGLE_WORKSPACE_ENABLED } from '../config/env';
import { getDirectoryClient, parseServiceAccountKey, normalizeGoogleError } from '../services/googleClient';

import { credentialIdentityChanged } from '../services/credentialOriginBinding';
import { managedOrgRefusal } from '../services/unassignedPool/protectedOrg';
export const googleRoutes = new Hono();

const requireOrgsRead = requirePermission(PERMISSIONS.ORGS_READ.resource, PERMISSIONS.ORGS_READ.action);
const requireOrgsWrite = requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action);

// Every endpoint requires an authenticated session (populates c.get('auth') for
// the requirePermission / requireMfa guards below). Without this the guards see
// no auth context and reject every request with 401.
googleRoutes.use('*', authMiddleware);

// Whole group is dark unless the feature flag is on.
googleRoutes.use('*', async (c, next) => {
  if (!GOOGLE_WORKSPACE_ENABLED) return c.json({ error: 'Google Workspace integration is not enabled' }, 404);
  await next();
});

const connectSchema = z.object({
  customerDomain: z.string().min(1).max(253),
  adminEmail: z.string().email().max(320),
  // Full service-account JSON (the file Google gives you). Validated + a live
  // Directory call is made before it is stored. Left out: keep the stored key.
  serviceAccountKey: z.string().min(1).max(16384).optional(),
});

/** The stored key in the clear, or null when it cannot be read. */
function readStoredKey(row: typeof googleWorkspaceConnections.$inferSelect): string | null {
  try {
    return decryptForColumn('google_workspace_connections', 'service_account_key', row.serviceAccountKey);
  } catch (err) {
    console.error('[google] stored service-account key could not be read', err instanceof Error ? err.message : err);
    return null;
  }
}

function toConnectionResponse(row: typeof googleWorkspaceConnections.$inferSelect) {
  // Never include service_account_key.
  return {
    customerDomain: row.customerDomain,
    adminEmail: row.adminEmail,
    serviceAccountEmail: row.serviceAccountEmail,
    status: row.status,
    lastVerifiedAt: row.lastVerifiedAt,
    // The regular check after the save: 'failed' means that the connection no
    // longer works, 'unavailable' that the check itself could not run.
    lastProbeStatus: row.lastProbeStatus ?? null,
    lastProbeError: row.lastProbeError ?? null,
    lastProbeAt: row.lastProbeAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// ── Get connection status ─────────────────────────────────────────────────────
googleRoutes.get('/connection', requireOrgsRead, async (c) => {
  const auth = c.get('auth');
  const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
  if (!orgId) return c.json({ error: 'orgId is required for this scope' }, 400);

  const [row] = await db
    .select()
    .from(googleWorkspaceConnections)
    .where(eq(googleWorkspaceConnections.orgId, orgId))
    .limit(1);

  if (!row) return c.json({ connected: false });
  return c.json({ connected: true, ...toConnectionResponse(row) });
});

// ── Create / replace connection ───────────────────────────────────────────────
googleRoutes.post(
  '/connection',
  requireOrgsWrite,
  requireMfa(),
  zValidator('json', connectSchema),
  async (c) => {
    const auth = c.get('auth');
    // Org-wide governance: this connection IS the organization's whole
    // Workspace customer (the domain-wide-delegation service account behind
    // every mutating google_* tool) — no per-site slice exists to narrow a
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

    // No key in the request: the stored one stays, and is what the live check
    // below runs with. It belongs to the stored domain, admin and client, so
    // another one of these needs the key again.
    const keyRequired = () => c.json({
      error: 'Paste the service-account key: it is required for a new connection and for another domain, admin email or service account',
      code: 'KEY_REQUIRED',
      field: 'serviceAccountKey',
    }, 400);
    let stored: typeof googleWorkspaceConnections.$inferSelect | null = null;
    let serviceAccountKey = payload.serviceAccountKey;
    if (serviceAccountKey === undefined) {
      [stored = null] = await withAuthDbAccessContext(auth, () => db
        .select()
        .from(googleWorkspaceConnections)
        .where(eq(googleWorkspaceConnections.orgId, orgId))
        .limit(1));
      if (!stored || credentialIdentityChanged(stored, payload, ['customerDomain', 'adminEmail'])) return keyRequired();
      const storedKey = readStoredKey(stored);
      if (!storedKey) {
        return c.json({ error: 'The stored service-account key could not be read. Paste the key again.', code: 'STORED_KEY_UNREADABLE', field: 'serviceAccountKey' }, 400);
      }
      serviceAccountKey = storedKey;
    }

    // Validate the key JSON + extract the service-account email.
    let serviceAccountEmail: string;
    try {
      serviceAccountEmail = parseServiceAccountKey(serviceAccountKey).client_email;
    } catch (err) {
      const norm = normalizeGoogleError(err);
      return c.json({ error: norm.message }, 400);
    }
    if (stored && credentialIdentityChanged(stored, { serviceAccountEmail }, ['serviceAccountEmail'])) return keyRequired();

    // Fail-closed: prove the key + domain-wide delegation actually work before
    // storing, by reading the admin user via the Directory API. This also
    // surfaces a misconfigured DWD grant immediately with a clear message.
    try {
      const dir = getDirectoryClient(serviceAccountKey, payload.adminEmail);
      await dir.users.get({ userKey: payload.adminEmail });
    } catch (err) {
      const norm = normalizeGoogleError(err);
      return c.json(
        {
          error: `Could not verify the Google connection: ${norm.message}`,
          hint: 'Confirm domain-wide delegation is authorized for this service account and that the admin email is a super-admin in the domain.',
        },
        400,
      );
    }

    const now = new Date();
    const verified = {
      customerDomain: payload.customerDomain,
      adminEmail: payload.adminEmail,
      serviceAccountEmail,
      status: 'active',
      lastVerifiedAt: now,
      // The live Directory call above just verified it: clear any failed
      // connection-health probe so the incident resolves (spec §3, W4).
      lastProbeAt: now,
      lastProbeStatus: 'ok',
      lastProbeError: null,
      updatedAt: now,
    } as const;

    let row: typeof googleWorkspaceConnections.$inferSelect | undefined;
    if (stored) {
      // Only the row the check ran with: the key column is not written.
      const kept = stored;
      [row] = await withAuthDbAccessContext(auth, () => db
        .update(googleWorkspaceConnections)
        .set(verified)
        .where(and(
          eq(googleWorkspaceConnections.id, kept.id),
          eq(googleWorkspaceConnections.orgId, orgId),
          eq(googleWorkspaceConnections.serviceAccountKey, kept.serviceAccountKey),
        ))
        .returning());
      if (!row) {
        return c.json({ error: 'The connection was changed while it was being verified. Reload and try again.', code: 'CONNECTION_CHANGED' }, 409);
      }
    } else {
      const encryptedKey = encryptSecret(serviceAccountKey);
      if (!encryptedKey) return c.json({ error: 'Failed to encrypt the service-account key' }, 500);
      [row] = await withAuthDbAccessContext(auth, () => db
        .insert(googleWorkspaceConnections)
        .values({
          ...verified,
          orgId,
          serviceAccountKey: encryptedKey,
          createdBy: auth.user?.id ?? null,
          createdAt: now,
        })
        .onConflictDoUpdate({
          target: googleWorkspaceConnections.orgId,
          set: { ...verified, serviceAccountKey: encryptedKey },
        })
        .returning());
    }

    if (!row) {
      captureException(new Error('google_workspace_connection upsert returned no row'), c);
      return c.json({ error: 'Failed to save connection' }, 500);
    }

    writeRouteAudit(c, {
      orgId,
      action: 'google.connection.upsert',
      resourceType: 'google_workspace_connection',
      resourceId: row.id,
      resourceName: row.customerDomain,
      details: { serviceAccountEmail, adminEmail: row.adminEmail },
    });

    return c.json({ connected: true, ...toConnectionResponse(row) }, 201);
  },
);

// ── Delete connection ─────────────────────────────────────────────────────────
googleRoutes.delete('/connection', requireOrgsWrite, requireMfa(), async (c) => {
  const auth = c.get('auth');
  // Org-wide governance: this connection IS the organization's whole
  // Workspace customer (the domain-wide-delegation service account behind
  // every mutating google_* tool) — no per-site slice exists to narrow a
  // site-restricted caller to. `organizations:write` + MFA are not enough
  // (services/siteCeilingAccess.ts, contract-site-ceiling-gate).
  if (!canMutateOrgWideGovernance(auth)) {
    return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
  }
  const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
  if (!orgId) return c.json({ error: 'orgId is required for this scope' }, 400);

  const [row] = await db
    .delete(googleWorkspaceConnections)
    .where(eq(googleWorkspaceConnections.orgId, orgId))
    .returning();

  if (!row) return c.json({ error: 'No Google connection to delete' }, 404);

  writeRouteAudit(c, {
    orgId,
    action: 'google.connection.delete',
    resourceType: 'google_workspace_connection',
    resourceId: row.id,
    resourceName: row.customerDomain,
  });

  return c.json({ connected: false });
});
