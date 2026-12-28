/**
 * Native CIPP integration routes: /api/v1/cipp
 *
 * First-class routes (not an extension): standard auth chain, reading the
 * cipp_* tables the hourly sync job maintains. The extension engine is
 * deprecated — this file is the integration's home; the extension keeps
 * only the sync job + tables.
 */
import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { sql } from 'drizzle-orm';
import { db } from '../db';
import { authMiddleware, requireMfa, requirePermission, requireScope } from '../middleware/auth';
import { PERMISSIONS } from '../services/permissions';
import { decryptForColumn, encryptSecret } from '../services/secretCrypto';
import { runCippSync } from '@breeze/ext-cipp';

export const cippRoutes = new Hono();

const read = (c: { get: (key: string) => unknown }) => (c.get('auth') as { orgId: string }).orgId;

function rowsOf(res: unknown): Array<Record<string, unknown>> {
  return Array.isArray(res) ? (res as Array<Record<string, unknown>>) : [];
}

async function fetchConnection(orgId: string) {
  const rows = rowsOf(await db.execute(sql`SELECT base_url, client_id, client_secret_encrypted, tenant_id, api_scope, import_filter FROM cipp_connections WHERE org_id = ${orgId}`));
  return rows[0] as Record<string, unknown> | undefined;
}

async function cippToken(conn: Record<string, unknown>): Promise<string> {
  const secret = conn.client_secret_encrypted
    ? decryptForColumn('cipp_connections', 'client_secret_encrypted', String(conn.client_secret_encrypted)) ?? ''
    : '';
  if (!conn.client_id || !conn.tenant_id || !conn.api_scope || !secret) {
    throw new Error('cipp connection incomplete (client_id / tenant_id / api_scope / client_secret)');
  }
  const res = await fetch(`https://login.microsoftonline.com/${conn.tenant_id}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: String(conn.client_id),
      client_secret: secret,
      scope: String(conn.api_scope),
    }),
  });
  if (!res.ok) throw new Error(`cipp token request -> ${res.status}`);
  const body = (await res.json()) as { access_token: string };
  return body.access_token;
}

function cippUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/$/, '')}${path}`;
}

async function fetchJson(url: string, token: string): Promise<unknown> {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`CIPP ${url} -> ${res.status}`);
  return res.json();
}

/* Connection */
cippRoutes.get(
  '/connection',
  authMiddleware,
  requireScope('org', 'user'),
  requireMfa(),
  async (c) => {
    const conn = await fetchConnection(read(c as never));
    if (!conn) return c.json({ connected: false });
    const { client_secret_encrypted: _secret, ...safe } = conn;
    return c.json({ connected: true, ...safe });
  },
);

const connectionSchema = z.object({
  baseUrl: z.string().min(1),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  tenantId: z.string().min(1),
  apiScope: z.string().min(1),
  importFilter: z.object({ licensed: z.boolean(), privileged: z.boolean() }).optional(),
});

cippRoutes.put(
  '/connection',
  authMiddleware,
  requireScope('org', 'user'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  zValidator('json', connectionSchema),
  async (c) => {
    const orgId = read(c as never);
    const body = c.req.valid('json');
    const enc = encryptSecret(body.clientSecret, { aad: 'cipp_connections.client_secret_encrypted' }) ?? '';
    await db.execute(sql`INSERT INTO cipp_connections (org_id, base_url, client_id, client_secret_encrypted, tenant_id, api_scope, import_filter)
      VALUES (${orgId}, ${body.baseUrl}, ${body.clientId}, ${enc}, ${body.tenantId}, ${body.apiScope}, ${JSON.stringify(body.importFilter ?? { licensed: true, privileged: true })})
      ON CONFLICT (org_id) DO UPDATE SET base_url = EXCLUDED.base_url, client_id = EXCLUDED.client_id,
        client_secret_encrypted = EXCLUDED.client_secret_encrypted, tenant_id = EXCLUDED.tenant_id,
        api_scope = EXCLUDED.api_scope, import_filter = EXCLUDED.import_filter, updated_at = now()`);
    return c.json({ ok: true });
  },
);

cippRoutes.post(
  '/connection/test',
  authMiddleware,
  requireScope('org', 'user'),
  requireMfa(),
  async (c) => {
    const conn = await fetchConnection(read(c as never));
    if (!conn) return c.json({ ok: false, error: 'no connection' }, 400);
    try {
      const token = await cippToken(conn);
      const tenants = (await fetchJson(cippUrl(String(conn.base_url), '/api/ListTenants'), token)) as unknown[];
      return c.json({ ok: true, tenants: Array.isArray(tenants) ? tenants.length : 0 });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  },
);

/* Data reads (sync-maintained tables) */
cippRoutes.get('/tenants', authMiddleware, requireScope('org', 'user'), requireMfa(), async (c) => {
  const rows = rowsOf(await db.execute(sql`SELECT * FROM cipp_tenant_links WHERE org_id = ${read(c as never)} ORDER BY tenant_domain LIMIT 500`));
  return c.json({ tenants: rows });
});

cippRoutes.get('/groups', authMiddleware, requireScope('org', 'user'), requireMfa(), async (c) => {
  const rows = rowsOf(await db.execute(sql`SELECT * FROM cipp_groups WHERE org_id = ${read(c as never)} ORDER BY synced_at DESC LIMIT 500`));
  return c.json({ groups: rows });
});

cippRoutes.get('/licenses', authMiddleware, requireScope('org', 'user'), requireMfa(), async (c) => {
  const rows = rowsOf(await db.execute(sql`SELECT * FROM cipp_licenses WHERE org_id = ${read(c as never)} ORDER BY synced_at DESC LIMIT 500`));
  return c.json({ licenses: rows });
});

cippRoutes.get('/devices', authMiddleware, requireScope('org', 'user'), requireMfa(), async (c) => {
  const rows = rowsOf(await db.execute(sql`SELECT * FROM cipp_devices WHERE org_id = ${read(c as never)} ORDER BY synced_at DESC LIMIT 500`));
  return c.json({ devices: rows });
});

cippRoutes.get('/mfa', authMiddleware, requireScope('org', 'user'), requireMfa(), async (c) => {
  const rows = rowsOf(await db.execute(sql`SELECT * FROM cipp_mfa WHERE org_id = ${read(c as never)} ORDER BY synced_at DESC LIMIT 500`));
  return c.json({ mfa: rows });
});

/* Client mapping: organization -> CIPP tenant -> Hudu company */
cippRoutes.get('/client-mappings', authMiddleware, requireScope('org', 'user'), requireMfa(), async (c) => {
  const orgId = read(c as never);
  const auto = rowsOf(await db.execute(sql`SELECT t.tenant_id AS cipp_tenant_id, t.tenant_domain AS cipp_tenant_domain, h.company_id AS hudu_company_id, h.company_name AS hudu_company_name, h.domain AS hudu_company_domain, 'domain' AS source FROM cipp_tenant_links t JOIN hudu_company_links h ON h.org_id = t.org_id AND lower(h.domain) = lower(t.tenant_domain) WHERE t.org_id = ${orgId} AND t.tenant_domain IS NOT NULL AND h.domain IS NOT NULL ORDER BY t.tenant_domain LIMIT 500`));
  const pins = rowsOf(await db.execute(sql`SELECT cipp_tenant_id, cipp_tenant_domain, hudu_company_id, hudu_company_name, source, created_at FROM cipp_client_mappings WHERE org_id = ${orgId} ORDER BY created_at DESC LIMIT 500`));
  return c.json({ auto, pins });
});

const pinSchema = z.object({
  cippTenantId: z.string().min(1),
  cippTenantDomain: z.string().min(1).optional(),
  huduCompanyId: z.string().min(1),
  huduCompanyName: z.string().min(1).optional(),
});

cippRoutes.post(
  '/client-mappings',
  authMiddleware,
  requireScope('org', 'user'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  zValidator('json', pinSchema),
  async (c) => {
    const orgId = read(c as never);
    const body = c.req.valid('json');
    await db.execute(sql`INSERT INTO cipp_client_mappings (org_id, cipp_tenant_id, cipp_tenant_domain, hudu_company_id, hudu_company_name, source)
      VALUES (${orgId}, ${body.cippTenantId}, ${body.cippTenantDomain ?? null}, ${body.huduCompanyId}, ${body.huduCompanyName ?? null}, 'manual')
      ON CONFLICT (org_id, cipp_tenant_id, hudu_company_id) DO UPDATE SET cipp_tenant_domain = EXCLUDED.cipp_tenant_domain, hudu_company_name = EXCLUDED.hudu_company_name, updated_at = now()`);
    return c.json({ ok: true });
  },
);

/* Tech controls */
cippRoutes.get('/controls', authMiddleware, requireScope('org', 'user'), requireMfa(), async (c) => {
  const orgId = read(c as never);
  const rows = rowsOf(await db.execute(sql`SELECT * FROM cipp_tech_commands WHERE org_id = ${orgId} ORDER BY created_at DESC LIMIT 200`));
  return c.json({ commands: rows });
});

const executeSchema = z.object({
  command: z.string().min(1),
  tenantFilter: z.string().min(1),
  payload: z.record(z.string(), z.unknown()).default({}),
});

cippRoutes.post(
  '/controls/execute',
  authMiddleware,
  requireScope('org', 'user'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  zValidator('json', executeSchema),
  async (c) => {
    const orgId = read(c as never);
    const body = c.req.valid('json');
    const conn = await fetchConnection(orgId);
    if (!conn) return c.json({ ok: false, error: 'no connection' }, 400);
    const token = await cippToken(conn);
    const res = await fetch(cippUrl(String(conn.base_url), `/api/${body.command}?tenantFilter=${encodeURIComponent(body.tenantFilter)}`), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body.payload),
    });
    const result = await res.text();
    await db.execute(sql`INSERT INTO cipp_tech_commands (org_id, command, tenant_filter, payload, response, status)
      VALUES (${orgId}, ${body.command}, ${body.tenantFilter}, ${JSON.stringify(body.payload)}, ${result}, ${res.ok ? 'ok' : 'error'})`);
    return c.json({ ok: res.ok, status: res.status, response: result }, res.ok ? 200 : 502);
  },
);

/* Manual sync (hourly job is the extension's; this is the on-demand one) */
cippRoutes.post(
  '/sync',
  authMiddleware,
  requireScope('org', 'user'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  async (c) => {
    const orgId = read(c as never);
    const result = await runCippSync({
      db: db as never,
      secrets: {
        encryptForColumn: (table: string, column: string, plaintext: string) =>
          encryptSecret(plaintext, { aad: `${table}.${column}` }) ?? '',
        decryptForColumn: (table: string, column: string, ciphertext: string) =>
          decryptForColumn(table, column, ciphertext) ?? '',
      },
      audit: async () => {},
      log: (_level: string, _message: string) => {},
    } as never, orgId);
    return c.json(result);
  },
);
