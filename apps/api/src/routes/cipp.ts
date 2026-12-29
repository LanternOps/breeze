/**
 * Native CIPP integration routes: /api/v1/cipp
 *
 * Partner-scoped, modeled on the Pax8 integration (apps/api/src/routes/pax8.ts).
 * The extension engine is deprecated — this file is the integration's home.
 * A partner owns one CIPP connection; each Breeze org maps to one CIPP
 * tenant through cipp_tenant_mappings (the client mapper).
 */
import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { sql } from 'drizzle-orm';
import { db } from '../db';
import { authMiddleware, requireMfa, requirePermission, requireScope } from '../middleware/auth';
import { PERMISSIONS } from '../services/permissions';
import { cippIntegrations } from '../db/schema';
import {
  listCippIntegrationsForPartner,
  listCippTenantMappings,
  syncCippIntegration,
} from '../services/cippSyncService';
import {
  buildCippTenantSuggestions,
  CippMapRefusedError,
  mapCippTenant,
  mapCippTenantsBulk,
} from '../services/cippCompanyMapping';
import { cippUrl, encryptCippSecret, fetchCippList, getCippToken, type CippConnection } from '../services/cippClient';

export const cippRoutes = new Hono();

const readPartner = (c: { get: (key: string) => unknown }) => (c.get('auth') as { partnerId: string }).partnerId;
const readOrg = (c: { get: (key: string) => unknown }) => (c.get('auth') as { orgId: string }).orgId;

const connectionSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  baseUrl: z.string().url().optional(),
  clientId: z.string().min(1).optional(),
  clientSecret: z.string().min(1).optional(),
  tenantId: z.string().min(1).optional(),
  apiScope: z.string().min(1).optional(),
  syncIntervalMinutes: z.number().int().min(10).max(1440).optional(),
  isActive: z.boolean().optional(),
  userImportFilter: z
    .object({
      preset: z.string().min(1),
    })
    .or(
      z.object({
        mode: z.literal('custom'),
        includeGuests: z.boolean(),
        enabledOnly: z.boolean(),
        licensedOnly: z.boolean(),
        privilegedOnly: z.boolean(),
        licensedOrPrivileged: z.boolean(),
      }),
    )
    .optional(),
});

async function fetchConnection(partnerId: string) {
  const rows = await db.execute(
    sql`SELECT id, base_url, client_id, client_secret_encrypted, tenant_id, api_scope, sync_interval_minutes, user_import_filter, is_active
      FROM cipp_integrations WHERE partner_id = ${partnerId}`,
  );
  const row = (rows as unknown as Array<Record<string, unknown>>)[0];
  return row;
}

cippRoutes.get(
  '/connection',
  authMiddleware,
  requireScope('partner', 'user'),
  requireMfa(),
  async (c) => {
    const conn = await fetchConnection(readPartner(c as never));
    if (!conn) return c.json({ connected: false });
    const { client_secret_encrypted: _secret, ...safe } = conn as Record<string, unknown>;
    return c.json({ connected: true, ...safe, hasClientSecret: Boolean(conn.client_secret_encrypted) });
  },
);

cippRoutes.put(
  '/connection',
  authMiddleware,
  requireScope('partner', 'user'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  zValidator('json', connectionSchema),
  async (c) => {
    const partnerId = readPartner(c as never);
    const body = c.req.valid('json');
    const existing = await fetchConnection(partnerId);
    const existingRow = existing as Record<string, unknown> | undefined;
    const hasExisting = Boolean(existingRow);
    const required = [
      ['baseUrl', 'base_url'],
      ['clientId', 'client_id'],
      ['tenantId', 'tenant_id'],
      ['apiScope', 'api_scope'],
    ] as const;
    for (const [bodyKey, rowKey] of required) {
      if (!body[bodyKey] && !existingRow?.[rowKey]) {
        return c.json({ error: `${bodyKey} is required` }, 400);
      }
    }
    const baseUrl = body.baseUrl ?? (existingRow?.base_url as string | undefined);
    const clientId = body.clientId ?? (existingRow?.client_id as string | undefined);
    const tenantId = body.tenantId ?? (existingRow?.tenant_id as string | undefined);
    const apiScope = body.apiScope ?? (existingRow?.api_scope as string | undefined);
    const syncIntervalMinutes = body.syncIntervalMinutes ?? (existingRow?.sync_interval_minutes as number | undefined) ?? 60;
    const userImportFilter = body.userImportFilter ?? (existingRow?.user_import_filter as unknown) ?? { preset: 'active-enabled-licensed' };
    const isActive = body.isActive ?? (existingRow?.is_active as boolean | undefined) ?? true;
    let clientSecretEncrypted: string | null;
    if (body.clientSecret) {
      clientSecretEncrypted = encryptCippSecret(body.clientSecret);
      if (!clientSecretEncrypted) return c.json({ error: 'Failed to encrypt CIPP client secret' }, 500);
    } else if (existingRow?.client_secret_encrypted) {
      clientSecretEncrypted = existingRow.client_secret_encrypted as string;
    } else {
      return c.json({ error: 'clientSecret is required' }, 400);
    }
    const name = body.name ?? (existingRow?.name as string | undefined) ?? 'CIPP';
    await db.execute(sql`INSERT INTO cipp_integrations (partner_id, name, base_url, client_id, client_secret_encrypted, tenant_id, api_scope, sync_interval_minutes, user_import_filter, is_active)
      VALUES (${partnerId}, ${name}, ${baseUrl}, ${clientId}, ${clientSecretEncrypted}, ${tenantId}, ${apiScope}, ${syncIntervalMinutes}, ${JSON.stringify(userImportFilter)}, ${isActive})
      ON CONFLICT (partner_id) DO UPDATE SET name = EXCLUDED.name, base_url = EXCLUDED.base_url, client_id = EXCLUDED.client_id,
        client_secret_encrypted = EXCLUDED.client_secret_encrypted, tenant_id = EXCLUDED.tenant_id,
        api_scope = EXCLUDED.api_scope, sync_interval_minutes = EXCLUDED.sync_interval_minutes,
        user_import_filter = EXCLUDED.user_import_filter, is_active = EXCLUDED.is_active, updated_at = now()`);
    return c.json({ ok: true });
  },
);

cippRoutes.post(
  '/connection/test',
  authMiddleware,
  requireScope('partner', 'user'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  async (c) => {
    const conn = await fetchConnection(readPartner(c as never));
    if (!conn) return c.json({ error: 'No CIPP connection' }, 404);
    try {
      const token = await getCippToken(conn as unknown as CippConnection);
      const tenants = await fetchCippList(conn as { base_url: string }, '/api/ListTenants', token);
      return c.json({ ok: true, tenants: tenants.length });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 502);
    }
  },
);

cippRoutes.get(
  '/integrations',
  authMiddleware,
  requireScope('partner', 'user'),
  requireMfa(),
  async (c) => {
    const rows = await listCippIntegrationsForPartner(readPartner(c as never));
    return c.json(rows);
  },
);

cippRoutes.post(
  '/sync',
  authMiddleware,
  requireScope('partner', 'user'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  async (c) => {
    const conn = await fetchConnection(readPartner(c as never));
    if (!conn) return c.json({ error: 'No CIPP connection' }, 404);
    if (!(conn as Record<string, unknown>).is_active) return c.json({ error: 'CIPP connection is disabled' }, 409);
    try {
      const result = await syncCippIntegration(String((conn as Record<string, unknown>).id));
      return c.json(result);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  },
);

cippRoutes.get(
  '/tenants',
  authMiddleware,
  requireScope('partner', 'user'),
  requireMfa(),
  async (c) => {
    const conn = await fetchConnection(readPartner(c as never));
    if (!conn) return c.json({ error: 'No CIPP connection' }, 404);
    const mappings = await listCippTenantMappings(String((conn as Record<string, unknown>).id), readPartner(c as never));
    return c.json({ mappings });
  },
);

cippRoutes.post(
  '/tenants/mappings/suggestions',
  authMiddleware,
  requireScope('partner', 'user'),
  requireMfa(),
  async (c) => {
    const conn = await fetchConnection(readPartner(c as never));
    if (!conn) return c.json({ error: 'No CIPP connection' }, 404);
    const { suggestions, tenants, orgs } = await buildCippTenantSuggestions(
      String((conn as Record<string, unknown>).id),
      readPartner(c as never),
    );
    return c.json({ suggestions, tenants, orgs });
  },
);

cippRoutes.post(
  '/tenants/mappings',
  authMiddleware,
  requireScope('partner', 'user'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  async (c) => {
    const body = (await c.req.json()) as { cippTenantId?: string; orgId?: string | null; ignored?: boolean };
    const conn = await fetchConnection(readPartner(c as never));
    if (!conn) return c.json({ error: 'No CIPP connection' }, 404);
    if (!body.cippTenantId) return c.json({ error: 'cippTenantId required' }, 400);
    try {
      const mapped = await mapCippTenant(
        String((conn as Record<string, unknown>).id),
        readPartner(c as never),
        body.cippTenantId,
        body.orgId ?? null,
        body.ignored ?? false,
      );
      return c.json({ success: true, data: mapped });
    } catch (err) {
      if (err instanceof CippMapRefusedError) {
        return c.json({ success: false, error: err.message }, 400);
      }
      throw err;
    }
  },
);

cippRoutes.post(
  '/tenants/mappings/bulk',
  authMiddleware,
  requireScope('partner', 'user'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      mappings?: Array<{ cippTenantId?: unknown; orgId?: unknown }>;
    } | null;
    if (!body?.mappings || body.mappings.length === 0) {
      return c.json({ success: false, error: 'mappings must be a non-empty array' }, 400);
    }
    if (body.mappings.some((m) => typeof m.cippTenantId !== 'string' || typeof m.orgId !== 'string')) {
      return c.json({ success: false, error: 'Each mapping needs cippTenantId and orgId' }, 400);
    }
    const conn = await fetchConnection(readPartner(c as never));
    if (!conn) return c.json({ error: 'No CIPP connection' }, 404);
    try {
      const mapped = await mapCippTenantsBulk({
        integrationId: String((conn as Record<string, unknown>).id),
        partnerId: readPartner(c as never),
        items: body.mappings.map((m) => ({ cippTenantId: m.cippTenantId as string, orgId: m.orgId as string })),
      });
      return c.json({ success: true, data: mapped });
    } catch (err) {
      if (err instanceof CippMapRefusedError) {
        return c.json({ success: false, error: err.message }, 400);
      }
      throw err;
    }
  },
);

cippRoutes.get(
  '/orgs/:orgId/data',
  authMiddleware,
  requireScope('partner', 'user'),
  requireMfa(),
  async (c) => {
    const orgId = c.req.param('orgId');
    const [groups, licenses, devices, mfa, users] = await Promise.all([
      db.execute(sql`SELECT * FROM cipp_groups WHERE org_id = ${orgId}`),
      db.execute(sql`SELECT * FROM cipp_licenses WHERE org_id = ${orgId}`),
      db.execute(sql`SELECT * FROM cipp_devices WHERE org_id = ${orgId}`),
      db.execute(sql`SELECT * FROM cipp_mfa WHERE org_id = ${orgId}`),
      db.execute(sql`SELECT c.* FROM contacts c JOIN contact_external_links l ON l.contact_id = c.id WHERE c.org_id = ${orgId} AND l.system = 'cipp' ORDER BY c.name`),
    ]);
    return c.json({ groups, licenses, devices, mfa, users });
  },
);

cippRoutes.get(
  '/orgs/:orgId/domains',
  authMiddleware,
  requireScope('partner', 'user'),
  requireMfa(),
  async (c) => {
    const partnerId = readPartner(c as never);
    const orgId = c.req.param('orgId');
    const conn = await fetchConnection(partnerId);
    if (!conn) return c.json({ error: 'No CIPP connection' }, 404);
    const mappingRows = await db.execute(
      sql`SELECT cipp_tenant_id, cipp_tenant_domain FROM cipp_tenant_mappings WHERE partner_id = ${partnerId} AND org_id = ${orgId} AND ignored = false`,
    );
    const mapping = (mappingRows as unknown as Array<Record<string, unknown>>)[0];
    if (!mapping) return c.json({ error: 'No CIPP tenant mapped to this client' }, 404);
    const tenantFilter = String(mapping.cipp_tenant_domain ?? mapping.cipp_tenant_id);
    try {
      const token = await getCippToken(conn as unknown as CippConnection);
      const domains = await fetchCippList(conn as { base_url: string }, `/api/ListDomains?tenantFilter=${encodeURIComponent(tenantFilter)}`, token);
      return c.json({ domains });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  },
);

cippRoutes.post(
  '/controls/execute',
  authMiddleware,
  requireScope('partner', 'user'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  async (c) => {
    const body = (await c.req.json()) as { command?: string; tenantId?: string; orgId?: string; params?: Record<string, unknown> };
    if (!body.command) return c.json({ error: 'command required' }, 400);
    const partnerId = readPartner(c as never);
    const conn = await fetchConnection(partnerId);
    if (!conn) return c.json({ error: 'No CIPP connection' }, 404);
    let tenantFilter = body.tenantId;
    const orgId = body.orgId ?? readOrg(c as never);
    if (!tenantFilter) {
      const mappingRows = await db.execute(
        sql`SELECT cipp_tenant_id, cipp_tenant_domain FROM cipp_tenant_mappings WHERE partner_id = ${partnerId} AND org_id = ${orgId} AND ignored = false`,
      );
      const mapping = (mappingRows as unknown as Array<Record<string, unknown>>)[0];
      if (!mapping) return c.json({ error: 'No CIPP tenant mapped to this client' }, 404);
      tenantFilter = String(mapping.cipp_tenant_domain ?? mapping.cipp_tenant_id);
    }
    try {
      const token = await getCippToken(conn as unknown as CippConnection);
      const payload = { ...(body.params ?? {}) };
      if (payload.tenantFilter === undefined) payload.tenantFilter = tenantFilter;
      const res = await fetch(cippUrl(conn.base_url as string, `/api/${body.command}`), {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) return c.json({ ok: false, error: `CIPP ${res.status}`, status: res.status }, 502);
      const result = await res.json();
      await db.execute(
        sql`INSERT INTO cipp_tech_commands (integration_id, org_id, tenant_id, command, status, finished_at)
          VALUES (${String((conn as Record<string, unknown>).id)}, ${orgId}, ${tenantFilter}, ${body.command}, 'success', now())`,
      );
      return c.json({ ok: true, command: body.command, tenantId: tenantFilter, result });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  },
);

// Re-exported for the worker / tests.
export { cippIntegrations };
