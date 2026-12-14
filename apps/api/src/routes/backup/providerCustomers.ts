import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { zValidator } from '../../lib/validation';
import { db } from '../../db';
import { backupProviderConnections, backupProviderCustomers, organizations } from '../../db/schema';
import { requireMfa, requirePermission, requireScope } from '../../middleware/auth';
import { PERMISSIONS } from '../../services/permissions';
import { writeRouteAudit } from '../../services/auditEvents';
import {
  AcceptSuggestionError,
  acceptCustomerSuggestions,
  RemapCustomerError,
  remapCustomer,
} from '../../services/backupProviders/mapping';
import {
  buildBackupCustomerSuggestions,
  restrictSuggestionsToOrgs,
  type BackupCustomerSuggestion,
} from '../../services/backupProviders/customerSuggestions';
import { loadMappableOrgs } from '../../services/mappableOrgs';
import { isGateFailure, requireProviderPartnerAdmin, resolveProviderPartnerId } from './providerAccess';

export const backupProviderCustomerRoutes = new Hono();

const connectionIdParamSchema = z.object({ id: z.string().guid() });
const customerIdParamSchema = z.object({ id: z.string().guid() });

/**
 * `orgId` is REQUIRED as a key and nullable as a value. `{}` and
 * `{ orgId: null }` must not mean the same thing: the first is a malformed
 * request, the second a deliberate "leave this customer unmapped", which stamps
 * `manual_unmapped` and is never undone by auto-mapping.
 */
const mappingSchema = z.object({ orgId: z.string().guid().nullable() });

export type CustomerCountState = 'ready' | 'pending_sync' | 'last_sync_failed';

/**
 * A refreshed row has last_seen_at = the sync's `now`, which precedes the
 * connection's last_sync_at (written after persist) by the persist duration.
 * Anything older than this margin was not refreshed by the last sync.
 */
const REFRESH_MARGIN_MS = 10 * 60_000;

/**
 * Tells a real zero from a count that is not current yet, using only columns
 * that already exist (#12934):
 * - pending_sync: never synced, or touched after the last sync finished (a
 *   remap resets the count to 0 and bumps updated_at until the next sync).
 * - last_sync_failed: the last successful sync did not refresh this row
 *   (the customer was skipped: access denied or unavailable). Customers the
 *   vendor removed are deleted by the sync, so they never show up here. Not
 *   keyed on last_sync_error: the sync's "running" marker clears it.
 */
export function deriveCountState(
  customer: { lastSeenAt: Date | null; updatedAt: Date },
  connection: { lastSyncAt: Date | null },
): CustomerCountState {
  if (!customer.lastSeenAt || !connection.lastSyncAt) return 'pending_sync';
  const syncedAt = connection.lastSyncAt.getTime();
  if (customer.updatedAt.getTime() > syncedAt) return 'pending_sync';
  if (customer.lastSeenAt.getTime() < syncedAt - REFRESH_MARGIN_MS) return 'last_sync_failed';
  return 'ready';
}

/** Accept-one and accept-all. Only the ids travel; the server recomputes each match. */
const acceptSuggestionsSchema = z.object({
  items: z.array(z.object({
    customerId: z.string().guid(),
    orgId: z.string().guid(),
  }))
    .min(1)
    .max(200)
    .refine((items) => new Set(items.map((item) => item.customerId)).size === items.length, 'Duplicate customer'),
});

// ---------------------------------------------------------------------------
// GET /backup/providers/connections/:id/customers
// ---------------------------------------------------------------------------
backupProviderCustomerRoutes.get(
  '/connections/:id/customers',
  requireScope('partner', 'system'),
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  zValidator('param', connectionIdParamSchema),
  async (c) => {
    const { id } = c.req.valid('param');
    const auth = c.get('auth');
    const gate = resolveProviderPartnerId(auth);
    if (isGateFailure(gate)) return c.json({ error: gate.error }, gate.status);

    const [connection] = await db
      .select({
        id: backupProviderConnections.id,
        lastSyncAt: backupProviderConnections.lastSyncAt,
      })
      .from(backupProviderConnections)
      .where(and(
        eq(backupProviderConnections.id, id),
        eq(backupProviderConnections.partnerId, gate.partnerId),
      ))
      .limit(1);
    if (!connection) return c.json({ error: 'Backup provider connection not found' }, 404);

    const rows = await db
      .select({
        id: backupProviderCustomers.id,
        vendorCustomerId: backupProviderCustomers.vendorCustomerId,
        vendorCustomerName: backupProviderCustomers.vendorCustomerName,
        vendorLevel: backupProviderCustomers.vendorLevel,
        vendorExternalCode: backupProviderCustomers.vendorExternalCode,
        orgId: backupProviderCustomers.orgId,
        orgName: organizations.name,
        mappingSource: backupProviderCustomers.mappingSource,
        deviceCount: backupProviderCustomers.deviceCount,
        lastSeenAt: backupProviderCustomers.lastSeenAt,
        updatedAt: backupProviderCustomers.updatedAt,
      })
      .from(backupProviderCustomers)
      .leftJoin(organizations, eq(backupProviderCustomers.orgId, organizations.id))
      .where(eq(backupProviderCustomers.connectionId, id))
      .orderBy(backupProviderCustomers.vendorCustomerName);

    // Name-match suggestions (#12933), read-only. Only a caller who may accept
    // one gets them: they are built from every mappable org of the partner, so
    // a partner user restricted to some orgs must not see them. The match runs
    // on the full partner pool (so ambiguity is honest), then any suggestion
    // naming an org the caller cannot reach is dropped.
    let suggestions = new Map<string, BackupCustomerSuggestion>();
    if (!isGateFailure(requireProviderPartnerAdmin(auth))) {
      const orgs = await loadMappableOrgs(db, gate.partnerId);
      suggestions = restrictSuggestionsToOrgs(
        buildBackupCustomerSuggestions(rows, orgs),
        (orgId) => auth.canAccessOrg(orgId),
      );
    }

    // The unmapped summary is load-bearing, not decoration: devices under an
    // unmapped customer are NOT stored (spec D8), so without this a
    // partner-wide view silently implies complete vendor coverage.
    const unmapped = rows.filter((row) => row.orgId === null);
    const data = rows.map(({ updatedAt, ...row }) => ({
      ...row,
      countState: deriveCountState({ lastSeenAt: row.lastSeenAt, updatedAt }, connection),
    }));
    return c.json({
      data: data.map((row) => ({ ...row, suggestion: suggestions.get(row.id) ?? null })),
      summary: {
        customers: rows.length,
        unmappedCustomers: unmapped.length,
        unmappedDeviceCount: unmapped.reduce((sum, row) => sum + (row.deviceCount ?? 0), 0),
        suggestedCustomers: [...suggestions.values()].filter((s) => s.status === 'match').length,
      },
    });
  },
);

// ---------------------------------------------------------------------------
// PUT /backup/providers/customers/:id/mapping
// ---------------------------------------------------------------------------
backupProviderCustomerRoutes.put(
  '/customers/:id/mapping',
  requireScope('partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  zValidator('param', customerIdParamSchema),
  zValidator('json', mappingSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const { orgId } = c.req.valid('json');
    const gate = requireProviderPartnerAdmin(auth);
    if (isGateFailure(gate)) return c.json({ error: gate.error }, gate.status);

    try {
      // Atomic: resolve the customer's alerts, delete its device + ledger rows,
      // update the mapping, enqueue a sync. Nothing stays visible to the old
      // org until the next poll.
      const result = await remapCustomer(id, orgId, {
        userId: auth.user?.id ?? null,
        partnerId: gate.partnerId,
      });

      writeRouteAudit(c, {
        orgId,
        action: orgId ? 'backup_provider.customer.map' : 'backup_provider.customer.unmap',
        resourceType: 'backup_provider_customer',
        resourceId: id,
        details: {
          partnerId: gate.partnerId,
          connectionId: result.connectionId,
          mappingSource: result.mappingSource,
          deletedDevices: result.deletedDevices,
          resolvedAlerts: result.resolvedAlerts,
        },
      });

      return c.json({ data: result });
    } catch (error) {
      if (error instanceof RemapCustomerError) {
        return c.json({ error: error.message }, error.code === 'NOT_FOUND' ? 404 : 422);
      }
      throw error;
    }
  },
);

// ---------------------------------------------------------------------------
// POST /backup/providers/connections/:id/customers/accept-suggestions
// ---------------------------------------------------------------------------
backupProviderCustomerRoutes.post(
  '/connections/:id/customers/accept-suggestions',
  requireScope('partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  zValidator('param', connectionIdParamSchema),
  zValidator('json', acceptSuggestionsSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const { items } = c.req.valid('json');
    // Same gate as a manual map: full partner org access.
    const gate = requireProviderPartnerAdmin(auth);
    if (isGateFailure(gate)) return c.json({ error: gate.error }, gate.status);

    // Every target is authorized before anything is read for writing.
    const denied = items.filter((item) => !auth.canAccessOrg(item.orgId)).map((item) => item.customerId);
    if (denied.length > 0) {
      return c.json({ error: 'Access to target organization denied', customerIds: denied }, 403);
    }

    const [connection] = await db
      .select({ id: backupProviderConnections.id })
      .from(backupProviderConnections)
      .where(and(
        eq(backupProviderConnections.id, id),
        eq(backupProviderConnections.partnerId, gate.partnerId),
      ))
      .limit(1);
    if (!connection) return c.json({ error: 'Backup provider connection not found' }, 404);

    let outcome: Awaited<ReturnType<typeof acceptCustomerSuggestions>>;
    try {
      // The service runs in its own savepoint, so a refusal is answered here
      // instead of failing the request transaction on commit.
      outcome = await acceptCustomerSuggestions({ connectionId: connection.id, partnerId: gate.partnerId, items });
    } catch (error) {
      if (error instanceof AcceptSuggestionError) {
        return c.json({ error: error.message, code: error.code, customerIds: error.customerIds }, error.status);
      }
      throw error;
    }

    for (const accepted of outcome.accepted) {
      writeRouteAudit(c, {
        orgId: accepted.orgId,
        action: 'backup_provider.customer.map',
        resourceType: 'backup_provider_customer',
        resourceId: accepted.customerId,
        details: {
          partnerId: gate.partnerId,
          connectionId: connection.id,
          mappingSource: 'manual',
          previousOrgId: null,
          source: 'suggestion',
          matchTier: accepted.matchTier,
          matchKey: accepted.matchKey,
        },
      });
    }

    return c.json({ data: { mapped: outcome.accepted.length, syncJobId: outcome.syncJobId } });
  },
);
