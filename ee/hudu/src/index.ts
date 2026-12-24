import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { BreezeExtensionV1, ExtensionRegistrar, ExtensionRuntimeContext } from './hostTypes';

/**
 * Hudu integration (ee/hudu).
 *
 * One connection per org: Hudu base URL + API key (server.secrets.v1).
 * Companies/contacts/assets/docs/passwords surface natively in Breeze:
 * docs and passwords are metadata-mirrored and fetched on demand (never
 * cached bodies/values) — security by design, not by hope.
 */

const connectionBody = z.object({
  baseUrl: z.string().url(),
  apiKey: z.string().min(8),
  syncIntervalMinutes: z.number().int().min(10).max(1440).default(60),
});

async function fetchJson(url: string, apiKey: string): Promise<unknown> {
  const res = await fetch(url, { headers: { 'X-Api-Key': apiKey, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Hudu ${url} -> ${res.status}`);
  return res.json();
}

/** Normalize a Hudu base URL: Vault stores it as `https://host/api/v1`,
 *  but the extension also accepts a bare host. */
function huduUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/$/, '');
  return base.endsWith('/api/v1') ? `${base}${path}` : `${base}/api/v1${path}`;
}

function rowsOf(res: unknown): Array<Record<string, unknown>> {
  return Array.isArray(res) ? (res as Array<Record<string, unknown>>) : [];
}

/** Sync one org's Hudu companies (metadata mirror). Shared by the manual
 *  route and the hourly job. Throws on missing connection. */
async function runHuduSync(
  context: ExtensionRuntimeContext,
  orgId: string,
): Promise<{ ok: boolean; companies_seen: number }> {
  const connRows = rowsOf(await context.db.execute(sql`SELECT base_url, api_key_encrypted FROM hudu_connections WHERE org_id = ${orgId}`));
  const conn = connRows[0] as { base_url: string; api_key_encrypted: string | null } | undefined;
  if (!conn) throw new Error('no connection');
  const apiKey = conn.api_key_encrypted ? context.secrets.decryptForColumn('hudu_connections', 'api_key_encrypted', conn.api_key_encrypted) : '';
  const companies = ((await fetchJson(huduUrl(conn.base_url, '/companies'), apiKey)) as { companies?: Array<Record<string, unknown>> }).companies ?? [];
  for (const co of companies) {
    await context.db.execute(sql`INSERT INTO hudu_company_links (org_id, company_id, company_name) VALUES (${orgId}, ${String(co.id)}, ${String(co.name ?? '')}) ON CONFLICT (org_id, company_id) DO UPDATE SET company_name = EXCLUDED.company_name, updated_at = now()`);
  }
  await context.db.execute(sql`INSERT INTO hudu_sync_runs (org_id, kind, companies_seen) VALUES (${orgId}, 'companies', ${companies.length})`);
  return { ok: true, companies_seen: companies.length };
}

/** Deep sync: Hudu articles (KB), password metadata, assets, procedures.
 *  Secrets are NEVER cached — values fetched on demand via /passwords/:id/reveal. */
async function runHuduDeepSync(
  context: ExtensionRuntimeContext,
  orgId: string,
): Promise<{ ok: boolean; articles: number; passwords: number; assets: number; procedures: number }> {
  const connRows = rowsOf(await context.db.execute(sql`SELECT base_url, api_key_encrypted FROM hudu_connections WHERE org_id = ${orgId}`));
  const conn = connRows[0] as { base_url: string; api_key_encrypted: string | null } | undefined;
  if (!conn) throw new Error('no connection');
  const apiKey = conn.api_key_encrypted ? context.secrets.decryptForColumn('hudu_connections', 'api_key_encrypted', conn.api_key_encrypted) : '';

  const unwrap = (res: unknown, key: string): Array<Record<string, unknown>> => {
    const data = res as { [k: string]: unknown };
    return Array.isArray(data[key]) ? (data[key] as Array<Record<string, unknown>>) : [];
  };

  const articles = unwrap(await fetchJson(huduUrl(conn.base_url, '/articles'), apiKey), 'articles');
  for (const a of articles) {
    await context.db.execute(sql`INSERT INTO hudu_doc_cache (org_id, hudu_doc_id, name, company_id, archived)
      VALUES (${orgId}, ${String(a.id ?? '')}, ${String(a.name ?? '')}, ${a.company_id ? String(a.company_id) : null}, ${a.archived === true})
      ON CONFLICT (org_id, hudu_doc_id) DO UPDATE SET name = EXCLUDED.name, company_id = EXCLUDED.company_id, archived = EXCLUDED.archived, updated_at = now()`);
  }

  const passwords = unwrap(await fetchJson(huduUrl(conn.base_url, '/asset_passwords'), apiKey), 'asset_passwords');
  for (const p of passwords) {
    await context.db.execute(sql`INSERT INTO hudu_password_cache (org_id, hudu_password_id, name, username, url, company_id, archived)
      VALUES (${orgId}, ${String(p.id ?? '')}, ${String(p.name ?? '')}, ${p.username ? String(p.username) : null},
        ${p.login_url ? String(p.login_url) : null}, ${p.company_id ? String(p.company_id) : null}, ${p.archived === true})
      ON CONFLICT (org_id, hudu_password_id) DO UPDATE SET name = EXCLUDED.name, username = EXCLUDED.username,
        url = EXCLUDED.url, company_id = EXCLUDED.company_id, archived = EXCLUDED.archived, updated_at = now()`);
  }

  const assets = unwrap(await fetchJson(huduUrl(conn.base_url, '/assets'), apiKey), 'assets');
  for (const a of assets) {
    await context.db.execute(sql`INSERT INTO hudu_asset_cache (org_id, hudu_asset_id, name, company_id, archived)
      VALUES (${orgId}, ${String(a.id ?? '')}, ${String(a.name ?? '')}, ${a.company_id ? String(a.company_id) : null}, ${a.archived === true})
      ON CONFLICT (org_id, hudu_asset_id) DO UPDATE SET name = EXCLUDED.name, company_id = EXCLUDED.company_id, archived = EXCLUDED.archived, updated_at = now()`);
  }

  const procedures = unwrap(await fetchJson(huduUrl(conn.base_url, '/procedures'), apiKey), 'procedures');
  for (const p of procedures) {
    await context.db.execute(sql`INSERT INTO hudu_procedure_cache (org_id, hudu_procedure_id, name, company_id, archived)
      VALUES (${orgId}, ${String(p.id ?? '')}, ${String(p.name ?? '')}, ${p.company_id ? String(p.company_id) : null}, ${p.archived === true})
      ON CONFLICT (org_id, hudu_procedure_id) DO UPDATE SET name = EXCLUDED.name, company_id = EXCLUDED.company_id, archived = EXCLUDED.archived, updated_at = now()`);
  }

  await context.db.execute(sql`INSERT INTO hudu_sync_runs (org_id, kind, docs_imported, passwords_imported) VALUES (${orgId}, 'full', ${articles.length}, ${passwords.length})`);
  context.log('info', `hudu deep sync: ${articles.length} articles, ${passwords.length} passwords, ${assets.length} assets, ${procedures.length} procedures`);
  return { ok: true, articles: articles.length, passwords: passwords.length, assets: assets.length, procedures: procedures.length };
}

function createRoutes(context: ExtensionRuntimeContext) {
  const app = new Hono();

  app.get('/connection', async (c) => {
    const orgId = c.get('auth' as never).orgId as string;
    const rows = rowsOf(await context.db.execute(sql`SELECT org_id, base_url, status FROM hudu_connections WHERE org_id = ${orgId}`));
    return c.json(rows);
  });

  app.put('/connection', async (c) => {
    const body = connectionBody.parse(await c.req.json());
    const orgId = c.get('auth' as never).orgId as string;
    const encrypted = context.secrets.encryptForColumn('hudu_connections', 'api_key_encrypted', body.apiKey);
    await context.db.execute(sql`INSERT INTO hudu_connections (org_id, base_url, api_key_encrypted, sync_interval_minutes)
       VALUES (${orgId}, ${body.baseUrl}, ${encrypted}, ${body.syncIntervalMinutes})
       ON CONFLICT (org_id) DO UPDATE SET base_url = EXCLUDED.base_url,
         api_key_encrypted = EXCLUDED.api_key_encrypted, sync_interval_minutes = EXCLUDED.sync_interval_minutes,
         updated_at = now()`);
    context.audit({ action: 'hudu.connection.set', org_id: orgId, base_url: body.baseUrl });
    return c.json({ ok: true });
  });

  app.post('/connection/test', async (c) => {
    const body = z.object({ baseUrl: z.string().url(), apiKey: z.string().min(1) }).parse(await c.req.json());
    const companies = ((await fetchJson(huduUrl(body.baseUrl, '/companies'), body.apiKey)) as { companies?: unknown[] }).companies ?? [];
    return c.json({ ok: true, companies: companies.length });
  });

  app.get('/docs', async (c) => {
    const orgId = c.get('auth' as never).orgId as string;
    const rows = rowsOf(await context.db.execute(sql`SELECT id, hudu_doc_id, name, company_id FROM hudu_doc_cache WHERE org_id = ${orgId} ORDER BY updated_at DESC LIMIT 200`));
    return c.json(rows);
  });

  app.get('/passwords', async (c) => {
    const orgId = c.get('auth' as never).orgId as string;
    const rows = rowsOf(await context.db.execute(sql`SELECT id, hudu_password_id, name, username, url FROM hudu_password_cache WHERE org_id = ${orgId} ORDER BY updated_at DESC LIMIT 200`));
    return c.json(rows);
  });

  app.post('/sync', async (c) => {
    const orgId = c.get('auth' as never).orgId as string;
    return c.json(await runHuduSync(context, orgId));
  });

  app.post('/sync/deep', async (c) => {
    const orgId = c.get('auth' as never).orgId as string;
    return c.json(await runHuduDeepSync(context, orgId));
  });

  app.get('/assets', async (c) => {
    const orgId = c.get('auth' as never).orgId as string;
    const rows = rowsOf(await context.db.execute(sql`SELECT id, hudu_asset_id, name, company_id, archived, updated_at FROM hudu_asset_cache WHERE org_id = ${orgId} ORDER BY updated_at DESC LIMIT 200`));
    return c.json(rows);
  });

  app.get('/procedures', async (c) => {
    const orgId = c.get('auth' as never).orgId as string;
    const rows = rowsOf(await context.db.execute(sql`SELECT id, hudu_procedure_id, name, company_id, archived, updated_at FROM hudu_procedure_cache WHERE org_id = ${orgId} ORDER BY updated_at DESC LIMIT 200`));
    return c.json(rows);
  });

  /** Reveal one password on demand (never cached): fetch from Hudu live. */
  app.get('/passwords/:id/reveal', async (c) => {
    const orgId = c.get('auth' as never).orgId as string;
    const id = c.req.param('id');
    const connRows = rowsOf(await context.db.execute(sql`SELECT base_url, api_key_encrypted FROM hudu_connections WHERE org_id = ${orgId}`));
    const conn = connRows[0] as { base_url: string; api_key_encrypted: string | null } | undefined;
    if (!conn) return c.json({ error: 'no connection' }, 404);
    const apiKey = conn.api_key_encrypted ? context.secrets.decryptForColumn('hudu_connections', 'api_key_encrypted', conn.api_key_encrypted) : '';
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

  return app;
}

const huduExtension: BreezeExtensionV1 = {
  register(registrar: ExtensionRegistrar, context: ExtensionRuntimeContext) {
    registrar.mountRoute(createRoutes(context));
    registrar.registerJob({
      name: 'hudu-sync',
      cron: '0 * * * *',
      handler: async () => {
        const rows = rowsOf(await context.db.execute(sql`SELECT org_id FROM hudu_connections WHERE status = 'active'`));
        for (const row of rows) {
          try {
            await runHuduSync(context, row.org_id as string);
          } catch (err) {
            context.log('warn', `hudu-sync failed for org ${row.org_id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      },
    });
    registrar.registerJob({
      name: 'hudu-deep-sync',
      cron: '0 * * * *',
      handler: async () => {
        const rows = rowsOf(await context.db.execute(sql`SELECT org_id FROM hudu_connections WHERE status = 'active'`));
        for (const row of rows) {
          try {
            await runHuduDeepSync(context, row.org_id as string);
          } catch (err) {
            context.log('warn', `hudu-deep-sync failed for org ${row.org_id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      },
    });
    context.log('info', 'hudu extension registered');
  },
};

export default huduExtension;
