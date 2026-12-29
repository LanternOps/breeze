/**
 * Native Weavestream documentation integration routes: /api/v1/weavestream
 *
 * Partner-scoped, modeled on the CIPP integration (apps/api/src/routes/cipp.ts)
 * and the Pax8 integration (apps/api/src/routes/pax8.ts).
 * A partner owns one Weavestream connection; each Breeze org maps to one
 * Weavestream company through weavestream_company_mappings (the client
 * mapper). If a Breeze org has no Weavestream company yet, the mapper can
 * create it on demand (POST /companies/create) and then map it.
 */
import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { sql } from 'drizzle-orm';
import { db } from '../db';
import { authMiddleware, requireMfa, requirePermission, requireScope } from '../middleware/auth';
import { PERMISSIONS } from '../services/permissions';
import {
  createWeavestreamCompany,
  decryptWeavestreamApiKey,
  encryptWeavestreamApiKey,
  listWeavestreamCompanies,
  normalizeWeavestreamBaseUrl,
  testWeavestreamConnection,
} from '../services/weavestreamClient';

export const weavestreamRoutes = new Hono();

const readPartner = (c: { get: (key: string) => unknown }) => (c.get('auth') as { partnerId: string }).partnerId;

const connectionSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  baseUrl: z.string().url().optional(),
  apiKey: z.string().min(1).optional(),
  isActive: z.boolean().optional(),
});

async function fetchConnection(partnerId: string) {
  const rows = await db.execute(
    sql`SELECT id, partner_id, name, base_url, api_key_encrypted, is_active, last_sync_at, last_sync_status, last_sync_error, created_at, updated_at
      FROM weavestream_integrations WHERE partner_id = ${partnerId}`,
  );
  return (rows as unknown as Array<Record<string, unknown>>)[0];
}

weavestreamRoutes.get(
  '/connection',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  async (c) => {
    const conn = await fetchConnection(readPartner(c as never));
    if (!conn) return c.json({ connected: false });
    const { api_key_encrypted: _key, ...safe } = conn as Record<string, unknown>;
    return c.json({ connected: true, ...safe, hasApiKey: Boolean(conn.api_key_encrypted) });
  },
);

weavestreamRoutes.put(
  '/connection',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  zValidator('json', connectionSchema),
  async (c) => {
    const partnerId = readPartner(c as never);
    const body = c.req.valid('json');
    const existing = await fetchConnection(partnerId);
    const existingRow = existing as Record<string, unknown> | undefined;

    const baseUrlRaw = body.baseUrl ?? (existingRow?.base_url as string | undefined);
    if (!baseUrlRaw) return c.json({ error: 'baseUrl is required' }, 400);
    const baseUrl = normalizeWeavestreamBaseUrl(baseUrlRaw);

    let apiKeyEncrypted: string | null;
    if (body.apiKey) {
      apiKeyEncrypted = encryptWeavestreamApiKey(body.apiKey);
      if (!apiKeyEncrypted) return c.json({ error: 'Failed to encrypt Weavestream API key' }, 500);
    } else if (existingRow?.api_key_encrypted) {
      apiKeyEncrypted = existingRow.api_key_encrypted as string;
    } else {
      return c.json({ error: 'apiKey is required' }, 400);
    }

    const name = body.name ?? (existingRow?.name as string | undefined) ?? 'Weavestream';
    const isActive = body.isActive ?? (existingRow?.is_active as boolean | undefined) ?? true;

    await db.execute(sql`INSERT INTO weavestream_integrations (partner_id, name, base_url, api_key_encrypted, is_active)
      VALUES (${partnerId}, ${name}, ${baseUrl}, ${apiKeyEncrypted}, ${isActive})
      ON CONFLICT (partner_id) DO UPDATE SET name = EXCLUDED.name, base_url = EXCLUDED.base_url,
        api_key_encrypted = EXCLUDED.api_key_encrypted, is_active = EXCLUDED.is_active, updated_at = now()`);
    return c.json({ ok: true });
  },
);

weavestreamRoutes.post(
  '/connection/test',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  async (c) => {
    const conn = await fetchConnection(readPartner(c as never));
    if (!conn) return c.json({ error: 'No Weavestream connection' }, 404);
    const apiKey = decryptWeavestreamApiKey(conn.api_key_encrypted as string | null);
    if (!apiKey) return c.json({ error: 'Weavestream API key missing or undecryptable' }, 409);
    try {
      const result = await testWeavestreamConnection(conn.base_url as string, apiKey);
      await db.execute(
        sql`UPDATE weavestream_integrations SET last_sync_at = now(), last_sync_status = 'ok', last_sync_error = NULL, updated_at = now()
          WHERE id = ${conn.id as string}`,
      );
      return c.json({ ok: true, companies: result.companies.length });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await db.execute(
        sql`UPDATE weavestream_integrations SET last_sync_at = now(), last_sync_status = 'error', last_sync_error = ${message}, updated_at = now()
          WHERE id = ${conn.id as string}`,
      );
      return c.json({ ok: false, error: message }, 502);
    }
  },
);

weavestreamRoutes.get(
  '/companies',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  async (c) => {
    const conn = await fetchConnection(readPartner(c as never));
    if (!conn) return c.json({ error: 'No Weavestream connection' }, 404);
    const apiKey = decryptWeavestreamApiKey(conn.api_key_encrypted as string | null);
    if (!apiKey) return c.json({ error: 'Weavestream API key missing or undecryptable' }, 409);
    try {
      const companies = await listWeavestreamCompanies(conn.base_url as string, apiKey);
      return c.json({ companies });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  },
);

weavestreamRoutes.post(
  '/companies/create',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  async (c) => {
    const partnerId = readPartner(c as never);
    const body = (await c.req.json()) as { name?: string; slug?: string; type?: string; notes?: string; orgId?: string | null };
    if (!body.name) return c.json({ error: 'name is required' }, 400);
    const conn = await fetchConnection(partnerId);
    if (!conn) return c.json({ error: 'No Weavestream connection' }, 404);
    const apiKey = decryptWeavestreamApiKey(conn.api_key_encrypted as string | null);
    if (!apiKey) return c.json({ error: 'Weavestream API key missing or undecryptable' }, 409);
    try {
      const created = await createWeavestreamCompany(conn.base_url as string, apiKey, {
        name: body.name,
        slug: body.slug,
        type: body.type,
        notes: body.notes,
      });
      const companyId = String(created.id ?? created.companyId ?? '');
      const companyName = String(created.name ?? body.name);
      if (companyId) {
        await db.execute(
          sql`INSERT INTO weavestream_company_mappings (integration_id, partner_id, weavestream_company_id, weavestream_company_name, org_id, ignored, source, last_seen_at)
            VALUES (${conn.id as string}, ${partnerId}, ${companyId}, ${companyName}, ${body.orgId ?? null}, false, 'created', now())
            ON CONFLICT (integration_id, weavestream_company_id) DO UPDATE SET
              weavestream_company_name = EXCLUDED.weavestream_company_name,
              org_id = EXCLUDED.org_id, ignored = false, source = 'created', last_seen_at = now(), updated_at = now()`,
        );
      }
      return c.json({ ok: true, company: created });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  },
);

weavestreamRoutes.get(
  '/mappings',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  async (c) => {
    const partnerId = readPartner(c as never);
    const conn = await fetchConnection(partnerId);
    if (!conn) return c.json({ error: 'No Weavestream connection' }, 404);
    const rows = await db.execute(
      sql`SELECT id, integration_id, partner_id, weavestream_company_id, weavestream_company_name, org_id, ignored, source, last_seen_at, created_at, updated_at
        FROM weavestream_company_mappings WHERE partner_id = ${partnerId} AND integration_id = ${conn.id as string}
        ORDER BY weavestream_company_name NULLS LAST, weavestream_company_id`,
    );
    return c.json({ mappings: rows });
  },
);

weavestreamRoutes.post(
  '/mappings',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  async (c) => {
    const partnerId = readPartner(c as never);
    const body = (await c.req.json()) as {
      weavestreamCompanyId?: string;
      weavestreamCompanyName?: string;
      orgId?: string | null;
      ignored?: boolean;
    };
    if (!body.weavestreamCompanyId) return c.json({ error: 'weavestreamCompanyId required' }, 400);
    const conn = await fetchConnection(partnerId);
    if (!conn) return c.json({ error: 'No Weavestream connection' }, 404);
    await db.execute(
      sql`INSERT INTO weavestream_company_mappings (integration_id, partner_id, weavestream_company_id, weavestream_company_name, org_id, ignored, source, last_seen_at)
        VALUES (${conn.id as string}, ${partnerId}, ${body.weavestreamCompanyId}, ${body.weavestreamCompanyName ?? null}, ${body.orgId ?? null}, ${body.ignored ?? false}, 'manual', now())
        ON CONFLICT (integration_id, weavestream_company_id) DO UPDATE SET
          weavestream_company_name = EXCLUDED.weavestream_company_name,
          org_id = EXCLUDED.org_id, ignored = EXCLUDED.ignored, last_seen_at = now(), updated_at = now()`,
    );
    return c.json({ ok: true });
  },
);

weavestreamRoutes.post(
  '/sync',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  async (c) => {
    const partnerId = readPartner(c as never);
    const conn = await fetchConnection(partnerId);
    if (!conn) return c.json({ error: 'No Weavestream connection' }, 404);
    if (!(conn as Record<string, unknown>).is_active) return c.json({ error: 'Weavestream connection is disabled' }, 409);
    const apiKey = decryptWeavestreamApiKey(conn.api_key_encrypted as string | null);
    if (!apiKey) return c.json({ error: 'Weavestream API key missing or undecryptable' }, 409);
    try {
      const companies = await listWeavestreamCompanies(conn.base_url as string, apiKey);
      let discovered = 0;
      for (const company of companies) {
        const companyId = String(company.id ?? '');
        if (!companyId) continue;
        const companyName = typeof company.name === 'string' ? company.name : null;
        await db.execute(
          sql`INSERT INTO weavestream_company_mappings (integration_id, partner_id, weavestream_company_id, weavestream_company_name, ignored, source, last_seen_at)
            VALUES (${conn.id as string}, ${partnerId}, ${companyId}, ${companyName}, false, 'discovered', now())
            ON CONFLICT (integration_id, weavestream_company_id) DO UPDATE SET
              weavestream_company_name = EXCLUDED.weavestream_company_name, last_seen_at = now(), updated_at = now()`,
        );
        discovered++;
      }
      await db.execute(
        sql`UPDATE weavestream_integrations SET last_sync_at = now(), last_sync_status = 'ok', last_sync_error = NULL, updated_at = now()
          WHERE id = ${conn.id as string}`,
      );
      return c.json({ ok: true, companies: discovered });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await db.execute(
        sql`UPDATE weavestream_integrations SET last_sync_at = now(), last_sync_status = 'error', last_sync_error = ${message}, updated_at = now()
          WHERE id = ${conn.id as string}`,
      );
      return c.json({ error: message }, 502);
    }
  },
);
