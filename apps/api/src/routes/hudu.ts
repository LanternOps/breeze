/**
 * Native Hudu integration routes: /api/v1/hudu
 *
 * First-class routes (not an extension): standard auth chain, reading the
 * hudu_* tables the hourly sync job maintains. The extension engine is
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
import { runHuduSync } from '@breeze/ext-hudu';

export const huduRoutes = new Hono();

const read = (c: { get: (key: string) => unknown }) => (c.get('auth') as { orgId: string }).orgId;

function rowsOf(res: unknown): Array<Record<string, unknown>> {
  return Array.isArray(res) ? (res as Array<Record<string, unknown>>) : [];
}

function huduUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/$/, '');
  return base.endsWith('/api/v1') ? `${base}${path}` : `${base}/api/v1${path}`;
}

async function fetchJson(url: string, apiKey: string): Promise<unknown> {
  const res = await fetch(url, { headers: { 'X-API-KEY': apiKey, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Hudu ${url} -> ${res.status}`);
  return res.json();
}

async function fetchConnection(orgId: string) {
  const rows = rowsOf(await db.execute(sql`SELECT base_url, api_key_encrypted FROM hudu_connections WHERE org_id = ${orgId}`));
  return rows[0] as { base_url: string; api_key_encrypted: string | null } | undefined;
}

/* Connection */
huduRoutes.get(
  '/connection',
  authMiddleware,
  requireScope('org', 'user'),
  requireMfa(),
  async (c) => {
    const conn = await fetchConnection(read(c as never));
    if (!conn) return c.json({ connected: false });
    return c.json({ connected: true, baseUrl: conn.base_url });
  },
);

const connectionSchema = z.object({
  baseUrl: z.string().url(),
  apiKey: z.string().min(1),
});

huduRoutes.put(
  '/connection',
  authMiddleware,
  requireScope('org', 'user'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  zValidator('json', connectionSchema),
  async (c) => {
    const orgId = read(c as never);
    const body = c.req.valid('json');
    const enc = encryptSecret(body.apiKey, { aad: 'hudu_connections.api_key_encrypted' }) ?? '';
    await db.execute(sql`INSERT INTO hudu_connections (org_id, base_url, api_key_encrypted, status)
      VALUES (${orgId}, ${body.baseUrl}, ${enc}, 'active')
      ON CONFLICT (org_id) DO UPDATE SET base_url = EXCLUDED.base_url, api_key_encrypted = EXCLUDED.api_key_encrypted, status = 'active', updated_at = now()`);
    return c.json({ ok: true });
  },
);

huduRoutes.post(
  '/connection/test',
  authMiddleware,
  requireScope('org', 'user'),
  requireMfa(),
  zValidator('json', connectionSchema),
  async (c) => {
    const body = c.req.valid('json');
    const companies = ((await fetchJson(huduUrl(body.baseUrl, '/companies'), body.apiKey)) as { companies?: unknown[] }).companies ?? [];
    return c.json({ ok: true, companies: companies.length });
  },
);

/* Data reads (sync-maintained tables) */
huduRoutes.get('/docs', authMiddleware, requireScope('org', 'user'), requireMfa(), async (c) => {
  const rows = rowsOf(await db.execute(sql`SELECT id, hudu_doc_id, name, company_id FROM hudu_doc_cache WHERE org_id = ${read(c as never)} ORDER BY updated_at DESC LIMIT 200`));
  return c.json(rows);
});

huduRoutes.get('/passwords', authMiddleware, requireScope('org', 'user'), requireMfa(), async (c) => {
  const rows = rowsOf(await db.execute(sql`SELECT id, hudu_password_id, name, username, url FROM hudu_password_cache WHERE org_id = ${read(c as never)} ORDER BY updated_at DESC LIMIT 200`));
  return c.json(rows);
});

huduRoutes.get('/assets', authMiddleware, requireScope('org', 'user'), requireMfa(), async (c) => {
  const rows = rowsOf(await db.execute(sql`SELECT id, hudu_asset_id, name, company_id, archived, updated_at FROM hudu_asset_cache WHERE org_id = ${read(c as never)} ORDER BY updated_at DESC LIMIT 200`));
  return c.json(rows);
});

huduRoutes.get('/procedures', authMiddleware, requireScope('org', 'user'), requireMfa(), async (c) => {
  const rows = rowsOf(await db.execute(sql`SELECT id, hudu_procedure_id, name, company_id, archived, updated_at FROM hudu_procedure_cache WHERE org_id = ${read(c as never)} ORDER BY updated_at DESC LIMIT 200`));
  return c.json(rows);
});

/** Reveal one password on demand (never cached): fetch from Hudu live. */
huduRoutes.get('/passwords/:id/reveal', authMiddleware, requireScope('org', 'user'), requireMfa(), async (c) => {
  const orgId = read(c as never);
  const id = c.req.param('id');
  const conn = await fetchConnection(orgId);
  if (!conn) return c.json({ error: 'no connection' }, 404);
  const apiKey = conn.api_key_encrypted ? decryptForColumn('hudu_connections', 'api_key_encrypted', conn.api_key_encrypted) ?? '' : '';
  const res = (await fetchJson(huduUrl(conn.base_url, `/asset_passwords/${id}`), apiKey)) as Record<string, unknown>;
  const p = (res.asset_password as Record<string, unknown> | undefined) ?? res;
  return c.json({
    id: p.id,
    name: p.name,
    username: p.username,
    password: p.password,
    otp_secret: p.otp_secret,
    login_url: p.login_url,
    company_id: p.company_id,
  });
});

/* Manual sync (hourly job is the extension's; this is the on-demand one) */
huduRoutes.post(
  '/sync',
  authMiddleware,
  requireScope('org', 'user'),
  requireMfa(),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  async (c) => {
    const orgId = read(c as never);
    return c.json(await runHuduSync({
      db: db as never,
      secrets: {
        encryptForColumn: (table: string, column: string, plaintext: string) =>
          encryptSecret(plaintext, { aad: `${table}.${column}` }) ?? '',
        decryptForColumn: (table: string, column: string, ciphertext: string) =>
          decryptForColumn(table, column, ciphertext) ?? '',
      },
      audit: async () => {},
      log: (_level: string, _message: string) => {},
    } as never, orgId));
  },
);
