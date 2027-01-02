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
import { authMiddleware, withAuthDbAccessContext, requireMfa, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { PERMISSIONS } from '../services/permissions';
import { writeRouteAudit } from '../services/auditEvents';
import { cippIntegrations } from '../db/schema';
import {
  computeTenantCounts,
  fetchFilteredUsers,
  listCippIntegrationsForPartner,
  listCippTenantMappings,
  syncCippIntegration,
} from '../services/cippSyncService';
import { buildCippTenantSuggestions, CippMapRefusedError, mapCippTenant, mapCippTenantsBulk } from '../services/cippCompanyMapping';
import { cippUrl, encryptCippSecret, fetchCippList, getCippToken, type CippConnection } from '../services/cippClient';
import { safeFetch } from '../services/urlSafety';

export const cippRoutes = new Hono();

const readAuth = (c: { get: (key: string) => unknown }) => c.get('auth') as AuthContext;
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
  importContacts: z.boolean().optional(),
  autoConfirmContacts: z.boolean().optional(),
  autoConfirmDomains: z.boolean().optional(),
  entraClientId: z.string().min(1).optional(),
  entraClientSecret: z.string().min(1).optional(),
  entraTenantId: z.string().min(1).optional(),
  entraEnabled: z.boolean().optional(),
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
    sql`SELECT id, name, base_url, client_id, client_secret_encrypted, tenant_id, api_scope, sync_interval_minutes, user_import_filter, is_active, import_contacts,
        auto_confirm_contacts, auto_confirm_domains, entra_client_id, entra_client_secret_encrypted, entra_tenant_id, entra_enabled, last_sync_at, last_sync_status, last_sync_error
      FROM cipp_integrations WHERE partner_id = ${partnerId}`,
  );
  const row = (rows as unknown as Array<Record<string, unknown>>)[0];
  return row;
}

cippRoutes.get(
  '/connection',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  async (c) => {
    const auth = readAuth(c);
    const conn = await withAuthDbAccessContext(auth, () => fetchConnection(readPartner(c as never)));
    if (!conn) return c.json({ connected: false });
    const { client_secret_encrypted: _secret, entra_client_secret_encrypted: _entraSecret, ...safe } = conn as Record<string, unknown>;
    // api_scope is always api://<client_id>/.default (CIPP docs) — derive it
    // from the client id instead of trusting a stale stored value.
    if (typeof safe.client_id === 'string' && safe.client_id) {
      safe.api_scope = `api://${safe.client_id}/.default`;
    }
    return c.json({
      connected: true,
      ...safe,
      hasClientId: Boolean(conn.client_id),
      hasClientSecret: Boolean(conn.client_secret_encrypted),
      hasEntraClientId: Boolean(conn.entra_client_id),
      hasEntraClientSecret: Boolean(conn.entra_client_secret_encrypted),
    });
  },
);

cippRoutes.put(
  '/connection',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  zValidator('json', connectionSchema),
  async (c) => {
    const auth = readAuth(c);
    const partnerId = readPartner(c as never);
    const body = c.req.valid('json');
    const existing = await withAuthDbAccessContext(auth, () => fetchConnection(partnerId));
    const existingRow = existing as Record<string, unknown> | undefined;
    const hasExisting = Boolean(existingRow);
    const required = [
      ['baseUrl', 'base_url'],
      ['clientId', 'client_id'],
      ['tenantId', 'tenant_id'],
    ] as const;
    for (const [bodyKey, rowKey] of required) {
      if (!body[bodyKey] && !existingRow?.[rowKey]) {
        return c.json({ error: `${bodyKey} is required` }, 400);
      }
    }
    // CIPP docs: the API scope is always api://<client_id>/.default. Derive
    // it from the effective client id — never ask the user to type it, and
    // ignore any submitted apiScope so a changed client id can't leave a
    // stale scope behind.
    const baseUrlRaw = body.baseUrl ?? (existingRow?.base_url as string | undefined);
    // Callers address the API as <base>/api/... (see cippUrl); accept a
    // pasted .../api host and store the bare host, so no double /api.
    let baseUrl = baseUrlRaw;
    while (baseUrl && baseUrl.endsWith('/')) baseUrl = baseUrl.slice(0, -1);
    if (baseUrl && baseUrl.endsWith('/api')) baseUrl = baseUrl.slice(0, -4);
    const clientId = body.clientId ?? (existingRow?.client_id as string | undefined);
    const tenantId = body.tenantId ?? (existingRow?.tenant_id as string | undefined);
    const apiScope = clientId ? `api://${clientId}/.default` : (existingRow?.api_scope as string | undefined);
    const syncIntervalMinutes = body.syncIntervalMinutes ?? (existingRow?.sync_interval_minutes as number | undefined) ?? 60;
    const importContacts = body.importContacts ?? (existingRow?.import_contacts as boolean | undefined) ?? false;
    const autoConfirmContacts = body.autoConfirmContacts ?? (existingRow?.auto_confirm_contacts as boolean | undefined) ?? true;
    const autoConfirmDomains = body.autoConfirmDomains ?? (existingRow?.auto_confirm_domains as boolean | undefined) ?? true;
    const entraClientId = body.entraClientId ?? (existingRow?.entra_client_id as string | undefined);
    const entraTenantId = body.entraTenantId ?? (existingRow?.entra_tenant_id as string | undefined);
    const entraEnabled = body.entraEnabled ?? (existingRow?.entra_enabled as boolean | undefined) ?? false;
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
    let entraClientSecretEncrypted: string | null;
    if (body.entraClientSecret) {
      entraClientSecretEncrypted = encryptCippSecret(body.entraClientSecret);
      if (!entraClientSecretEncrypted) return c.json({ error: 'Failed to encrypt CIPP Entra App client secret' }, 500);
    } else if (existingRow?.entra_client_secret_encrypted) {
      entraClientSecretEncrypted = existingRow.entra_client_secret_encrypted as string;
    } else {
      entraClientSecretEncrypted = null;
    }
    const name = body.name ?? (existingRow?.name as string | undefined) ?? 'CIPP';
    await withAuthDbAccessContext(auth, () => db.execute(sql`  INSERT INTO cipp_integrations (partner_id, name, base_url, client_id, client_secret_encrypted, tenant_id, api_scope, sync_interval_minutes, user_import_filter, is_active, import_contacts,
          auto_confirm_contacts, auto_confirm_domains, entra_client_id, entra_client_secret_encrypted, entra_tenant_id, entra_enabled)
      VALUES (${partnerId}, ${name}, ${baseUrl}, ${clientId}, ${clientSecretEncrypted}, ${tenantId}, ${apiScope}, ${syncIntervalMinutes}, ${JSON.stringify(userImportFilter)}, ${isActive}, ${importContacts},
        ${autoConfirmContacts}, ${autoConfirmDomains}, ${entraClientId}, ${entraClientSecretEncrypted}, ${entraTenantId}, ${entraEnabled})
      ON CONFLICT (partner_id) DO UPDATE SET name = EXCLUDED.name, base_url = EXCLUDED.base_url, client_id = EXCLUDED.client_id,
        client_secret_encrypted = EXCLUDED.client_secret_encrypted, tenant_id = EXCLUDED.tenant_id,
        api_scope = EXCLUDED.api_scope, sync_interval_minutes = EXCLUDED.sync_interval_minutes, import_contacts = EXCLUDED.import_contacts,
        user_import_filter = EXCLUDED.user_import_filter, is_active = EXCLUDED.is_active,
        auto_confirm_contacts = EXCLUDED.auto_confirm_contacts, auto_confirm_domains = EXCLUDED.auto_confirm_domains,
        entra_client_id = EXCLUDED.entra_client_id, entra_client_secret_encrypted = EXCLUDED.entra_client_secret_encrypted,
        entra_tenant_id = EXCLUDED.entra_tenant_id, entra_enabled = EXCLUDED.entra_enabled, updated_at = now()`));
    writeRouteAudit(c, {
      action: 'cipp.connection.update',
      resourceName: 'cipp_integration',
      resourceType: 'integration',
      orgId: null,
      details: { partnerId, hasExisting },
    });
    return c.json({ ok: true });
  },
);

cippRoutes.post(
  '/connection/test',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  async (c) => {
    const auth = readAuth(c);
    const conn = await withAuthDbAccessContext(auth, () => fetchConnection(readPartner(c as never)));
    if (!conn) return c.json({ error: 'No CIPP connection' }, 404);
    try {
      const token = await getCippToken(conn as unknown as CippConnection);
      const tenants = await fetchCippList(conn as { base_url: string }, '/api/ListTenants', token);
      // Record the attempt so the connection card shows the test result.
      try {
        await withAuthDbAccessContext(auth, () => db.execute(
          sql`UPDATE cipp_integrations SET last_sync_at = now(), last_sync_status = 'ok', last_sync_error = null, updated_at = now() WHERE id = ${String((conn as Record<string, unknown>).id)}`,
        ));
      } catch {
        // best-effort: the 200 below is what the caller needs
      }
      writeRouteAudit(c, {
        action: 'cipp.connection.test',
        resourceName: 'cipp_integration',
        resourceType: 'integration',
        orgId: null,
        details: { tenantCount: tenants.length },
      });
      return c.json({ ok: true, tenants: tenants.length });
    } catch (err) {
      // Record the attempt so the connection card stops showing a stale
      // 'ok' (or 'never') after a failed test.
      try {
        await withAuthDbAccessContext(auth, () => db.execute(
          sql`UPDATE cipp_integrations SET last_sync_at = now(), last_sync_status = 'error', last_sync_error = ${err instanceof Error ? err.message : String(err)}, updated_at = now() WHERE id = ${String((conn as Record<string, unknown>).id)}`,
        ));
      } catch {
        // best-effort: the 502 below is what the caller needs
      }
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 502);
    }
  },
);

cippRoutes.get(
  '/integrations',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  async (c) => {
    const rows = await listCippIntegrationsForPartner(readPartner(c as never));
    return c.json(rows);
  },
);

cippRoutes.post(
  '/sync',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  async (c) => {
    const auth = readAuth(c);
    const conn = await withAuthDbAccessContext(auth, () => fetchConnection(readPartner(c as never)));
    if (!conn) return c.json({ error: 'No CIPP connection' }, 404);
    if (!(conn as Record<string, unknown>).is_active) return c.json({ error: 'CIPP connection is disabled' }, 409);
    let tenantId: string | undefined;
    try {
      const body = (await c.req.json()) as { tenantId?: string };
      if (typeof body.tenantId === 'string' && body.tenantId.trim()) tenantId = body.tenantId.trim();
    } catch { /* no body: sync all tenants */ }
    try {
      const result = await syncCippIntegration(String((conn as Record<string, unknown>).id), tenantId);
      writeRouteAudit(c, {
        action: 'cipp.sync',
        resourceName: 'cipp_integration',
        resourceType: 'integration',
        orgId: null,
        details: { tenantId: tenantId ?? 'all', result },
      });
      return c.json(result);
    } catch (err) {
      // Record the attempt so the connection card stops showing a stale
      // 'ok' (or 'never') after a failed sync.
      const causeChain: string[] = [];
      let cur: unknown = err;
      while (cur instanceof Error && causeChain.length < 5) {
        causeChain.push(cur.message);
        cur = (cur as { cause?: unknown }).cause;
      }
      try {
        await withAuthDbAccessContext(auth, () => db.execute(
          sql`UPDATE cipp_integrations SET last_sync_at = now(), last_sync_status = 'error', last_sync_error = ${causeChain.join(' | ')}, updated_at = now() WHERE id = ${String((conn as Record<string, unknown>).id)}`,
        ));
      } catch {
        // best-effort: the 502 below is what the caller needs
      }
      return c.json({ error: err instanceof Error ? err.message : String(err), cause: causeChain }, 502);
    }
  },
);

cippRoutes.get(
  '/tenants',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  async (c) => {
    const conn = await withAuthDbAccessContext(readAuth(c), () => fetchConnection(readPartner(c as never)));
    if (!conn) return c.json({ error: 'No CIPP connection' }, 404);
    const mappings = await listCippTenantMappings(String((conn as Record<string, unknown>).id), readPartner(c as never));
    return c.json({ mappings });
  },
);

cippRoutes.post(
  '/tenants/mappings/suggestions',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  async (c) => {
    const conn = await withAuthDbAccessContext(readAuth(c), () => fetchConnection(readPartner(c as never)));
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
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  async (c) => {
    const body = (await c.req.json()) as { cippTenantId?: string; orgId?: string | null; ignored?: boolean };
    const conn = await withAuthDbAccessContext(readAuth(c), () => fetchConnection(readPartner(c as never)));
    if (!conn) return c.json({ error: 'No CIPP connection' }, 404);
    if (!body.cippTenantId) return c.json({ error: 'cippTenantId required' }, 400);
    await mapCippTenant(
      String((conn as Record<string, unknown>).id),
      readPartner(c as never),
      body.cippTenantId,
      body.orgId ?? null,
      body.ignored ?? false,
    );
    writeRouteAudit(c, {
      action: 'cipp.tenant.mapping',
      resourceName: 'cipp_tenant_mapping',
      resourceType: 'mapping',
      orgId: body.orgId ?? null,
      details: { cippTenantId: body.cippTenantId, orgId: body.orgId, ignored: body.ignored ?? false },
    });
    return c.json({ ok: true });
  },
);

cippRoutes.post(
  '/tenants/mappings/bulk',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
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
    const conn = await withAuthDbAccessContext(readAuth(c), () => fetchConnection(readPartner(c as never)));
    if (!conn) return c.json({ success: false, error: 'No CIPP connection' }, 404);
    try {
      const mapped = await mapCippTenantsBulk({
        integrationId: String((conn as Record<string, unknown>).id),
        partnerId: readPartner(c as never),
        items: body.mappings.map((m) => ({ cippTenantId: m.cippTenantId as string, orgId: m.orgId as string })),
      });
      writeRouteAudit(c, {
        action: 'cipp.tenant.mapping.bulk',
        resourceName: 'cipp_tenant_mapping',
        resourceType: 'mapping',
        orgId: null,
        details: { count: mapped.length ?? 0 },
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
  '/tenants/mappings/validate',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  async (c) => {
    const partnerId = readPartner(c as never);
    const conn = await withAuthDbAccessContext(readAuth(c), () => fetchConnection(partnerId));
    if (!conn) return c.json({ error: 'No CIPP connection' }, 404);
    const integrationId = String((conn as Record<string, unknown>).id);
    const entraEnabled = Boolean((conn as Record<string, unknown>).entra_enabled);
    const mappings = await listCippTenantMappings(integrationId, partnerId);
    const mapped = mappings.filter((m) => m.orgId && !m.ignored);
    const results: Array<{
      cippTenantId: string;
      orgId: string | null;
      hasM365Connection: boolean;
      tenantId: string | null;
    }> = [];
    for (const m of mapped) {
      const connRows = await withAuthDbAccessContext(readAuth(c), () => db.execute(
        sql`SELECT tenant_id FROM m365_connections WHERE org_id = ${m.orgId} AND profile = 'customer-graph-read' LIMIT 1`,
      ));
      const connRow = (connRows as unknown as Array<Record<string, unknown>>)[0];
      results.push({
        cippTenantId: String(m.cippTenantId),
        orgId: m.orgId ?? null,
        hasM365Connection: Boolean(connRow),
        tenantId: connRow ? String(connRow.tenant_id ?? '') : null,
      });
    }
    return c.json({ entraEnabled, total: mapped.length, withConnections: results.filter((r) => r.hasM365Connection).length, results });
  },
);

cippRoutes.get(
  '/tenants/counts',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  async (c) => {
    const partnerId = readPartner(c as never);
    const conn = await withAuthDbAccessContext(readAuth(c), () => fetchConnection(partnerId));
    if (!conn) return c.json({ error: 'No CIPP connection' }, 404);
    // Preview a filter change without saving: ?preset=... or ?mode=custom
    // with the five custom flags. No params uses the saved connection filter.
    const preset = c.req.query('preset');
    const mode = c.req.query('mode');
    let filter: unknown;
    if (mode === 'custom') {
      filter = {
        mode: 'custom',
        includeGuests: c.req.query('includeGuests') !== 'false',
        enabledOnly: c.req.query('enabledOnly') === 'true',
        licensedOnly: c.req.query('licensedOnly') === 'true',
        privilegedOnly: c.req.query('privilegedOnly') === 'true',
        licensedOrPrivileged: c.req.query('licensedOrPrivileged') === 'true',
      };
    } else if (preset) {
      filter = { preset };
    } else {
      filter = ((conn as Record<string, unknown>).user_import_filter as unknown) ?? { preset: 'active-enabled-licensed' };
    }
    let token: string;
    try {
      token = await getCippToken(conn as unknown as CippConnection);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
    const mappings = await listCippTenantMappings(String((conn as Record<string, unknown>).id), partnerId);
    // All tenants in parallel (each does its own 3-call Promise.all with a
    // per-tenant timeout) — a slow tenant never blocks the rest.
    const settled = await Promise.allSettled(
      mappings.map(async (m) => {
        const q = `tenantFilter=${encodeURIComponent(String(m.cippTenantDomain ?? m.cippTenantId))}`;
        const countsFor = await computeTenantCounts(conn as unknown as CippConnection, token, q, filter);
        return { cippTenantId: String(m.cippTenantId), ...countsFor };
      }),
    );
    const counts: Array<{ cippTenantId: string; totalUsers: number | null; importCount: number | null; deviceCount: number | null }> =
      settled.map((result, i) =>
        result.status === 'fulfilled'
          ? result.value
          : { cippTenantId: String(mappings[i]?.cippTenantId ?? ''), totalUsers: null, importCount: null, deviceCount: null },
      );
    return c.json({ counts });
  },
);

cippRoutes.post(
  '/tenants/:cippTenantId/preview',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  async (c) => {
    const partnerId = readPartner(c as never);
    const cippTenantId = c.req.param('cippTenantId');
    const conn = await withAuthDbAccessContext(readAuth(c), () => fetchConnection(partnerId));
    if (!conn) return c.json({ error: 'No CIPP connection' }, 404);
    let body: { userImportFilter?: unknown } = {};
    try {
      body = (await c.req.json()) as { userImportFilter?: unknown };
    } catch {
      // body is optional; fall back to the saved filter
    }
    const filter = body.userImportFilter ?? ((conn as Record<string, unknown>).user_import_filter as unknown) ?? { preset: 'active-enabled-licensed' };
    const mappings = await listCippTenantMappings(String((conn as Record<string, unknown>).id), partnerId);
    const mapping = mappings.find((m) => String(m.cippTenantId) === cippTenantId);
    if (!mapping) return c.json({ error: 'CIPP tenant not in this partner' }, 404);
    const q = `tenantFilter=${encodeURIComponent(String(mapping.cippTenantDomain ?? mapping.cippTenantId))}`;
    try {
      const token = await getCippToken(conn as unknown as CippConnection);
      const users = await fetchFilteredUsers(conn as unknown as CippConnection, token, q, filter);
      return c.json({ users });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  },
);

cippRoutes.get(
  '/orgs/:orgId/data',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  async (c) => {
    const auth = readAuth(c);
    const orgId = c.req.param('orgId');
    const [groups, licenses, devices, mfa, users] = await withAuthDbAccessContext(auth, () => Promise.all([
      db.execute(sql`SELECT * FROM cipp_groups WHERE org_id = ${orgId}`),
      db.execute(sql`SELECT * FROM cipp_licenses WHERE org_id = ${orgId}`),
      db.execute(sql`SELECT * FROM cipp_devices WHERE org_id = ${orgId}`),
      db.execute(sql`SELECT * FROM cipp_mfa WHERE org_id = ${orgId}`),
      db.execute(sql`SELECT c.* FROM contacts c JOIN contact_external_links l ON l.contact_id = c.id WHERE c.org_id = ${orgId} AND l.system = 'cipp' ORDER BY c.name`),
    ]));
    return c.json({ groups, licenses, devices, mfa, users });
  },
);

cippRoutes.get(
  '/orgs/:orgId/domains',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  async (c) => {
    const auth = readAuth(c);
    const partnerId = readPartner(c as never);
    const orgId = c.req.param('orgId');
    const conn = await withAuthDbAccessContext(auth, () => fetchConnection(partnerId));
    if (!conn) return c.json({ error: 'No CIPP connection' }, 404);
    const mappingRows = await withAuthDbAccessContext(auth, () => db.execute(
      sql`SELECT cipp_tenant_id, cipp_tenant_domain FROM cipp_tenant_mappings WHERE partner_id = ${partnerId} AND org_id = ${orgId} AND ignored = false`,
    ));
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
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  async (c) => {
    const auth = readAuth(c);
    const body = (await c.req.json()) as { command?: string; tenantId?: string; orgId?: string; params?: Record<string, unknown> };
    if (!body.command) return c.json({ error: 'command required' }, 400);
    const partnerId = readPartner(c as never);
    const conn = await withAuthDbAccessContext(auth, () => fetchConnection(partnerId));
    if (!conn) return c.json({ error: 'No CIPP connection' }, 404);
    let tenantFilter = body.tenantId;
    const orgId = body.orgId ?? readOrg(c as never);
    if (!tenantFilter) {
      const mappingRows = await withAuthDbAccessContext(auth, () => db.execute(
        sql`SELECT cipp_tenant_id, cipp_tenant_domain FROM cipp_tenant_mappings WHERE partner_id = ${partnerId} AND org_id = ${orgId} AND ignored = false`,
      ));
      const mapping = (mappingRows as unknown as Array<Record<string, unknown>>)[0];
      if (!mapping) return c.json({ error: 'No CIPP tenant mapped to this client' }, 404);
      tenantFilter = String(mapping.cipp_tenant_domain ?? mapping.cipp_tenant_id);
    }
    try {
      const token = await getCippToken(conn as unknown as CippConnection);
      const payload = { ...(body.params ?? {}) };
      if (payload.tenantFilter === undefined) payload.tenantFilter = tenantFilter;
      const res = await safeFetch(cippUrl(conn.base_url as string, `/api/${body.command}`), {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) return c.json({ ok: false, error: `CIPP ${res.status}`, status: res.status }, 502);
      const result = await res.json();
      await withAuthDbAccessContext(auth, () => db.execute(
        sql`INSERT INTO cipp_tech_commands (integration_id, org_id, tenant_id, command, status, finished_at)
          VALUES (${String((conn as Record<string, unknown>).id)}, ${orgId}, ${tenantFilter}, ${body.command}, 'success', now())`,
      ));
      writeRouteAudit(c, {
        action: 'cipp.control.execute',
        resourceName: 'cipp_tech_command',
        resourceType: 'command',
        orgId,
        details: { command: body.command, tenantId: tenantFilter, orgId },
      });
      return c.json({ ok: true, command: body.command, tenantId: tenantFilter, result });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  },
);

// Re-exported for the worker / tests.
export { cippIntegrations };
