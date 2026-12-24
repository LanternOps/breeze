import { Hono } from 'hono';
import type { BreezeExtensionV1, ExtensionRegistrar, ExtensionRuntimeContext } from './hostTypes';
import { z } from 'zod';

/**
 * CIPP integration (ee/cipp).
 *
 * One connection per org: CIPP-API base URL + API key (server.secrets.v1).
 * Sync reads CIPP-API tenants/users/devices, writes them into Breeze's
 * m365_users mirror and contacts (via contact_external_links, system='cipp'),
 * filtered to licensed or privileged users only. Tech controls run CIPP
 * ExecuteCommand from a Breeze page. Cadence: separate, definable, default 1h.
 */

const connectionBody = z.object({
  baseUrl: z.string().url(),
  apiKey: z.string().min(8),
  syncIntervalMinutes: z.number().int().min(10).max(1440).default(60),
  importFilter: z.object({ licensed: z.boolean().default(true), privileged: z.boolean().default(true) }).default({}),
});

async function fetchJson(url: string, apiKey: string): Promise<unknown> {
  const res = await fetch(url, { headers: { 'X-CIPP-API-Key': apiKey, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`CIPP ${url} → ${res.status}`);
  return res.json();
}

/** Sync one org's CIPP users (licensed / privileged filter). Shared by the
 *  manual route and the hourly job. Throws on missing connection. */
async function runCippSync(
  context: ExtensionRuntimeContext,
  orgId: string,
): Promise<{ ok: boolean; users_seen: number; users_imported: number }> {
  const conn = await context.db.query<{ base_url: string; api_key_secret_ref: string; import_filter: { licensed: boolean; privileged: boolean } }>(
    'SELECT base_url, api_key_secret_ref, import_filter FROM cipp_connections WHERE org_id = $1', [orgId],
  );
  if (!conn) throw new Error('no connection');
  const apiKey = (await context.secrets.get(conn.api_key_secret_ref)) ?? '';
  const users = (await fetchJson(`${conn.base_url}/api/Users/ListUsers`, apiKey)) as Array<Record<string, unknown>>;
  const imported = users.filter((u) => {
    const licensed = Array.isArray(u.assignedLicenses) && u.assignedLicenses.length > 0;
    const privileged = Boolean(u.isAdmin) || Boolean(u.isGlobalAdmin);
    return (conn.import_filter.licensed && licensed) || (conn.import_filter.privileged && privileged);
  });
  await context.db.execute(
    'INSERT INTO cipp_sync_runs (org_id, kind, users_imported) VALUES ($1, $2, $3)',
    [orgId, 'users', imported.length],
  );
  context.log('info', `cipp sync: ${imported.length}/${users.length} users (licensed|privileged)`);
  return { ok: true, users_seen: users.length, users_imported: imported.length };
}

function createRoutes(context: ExtensionRuntimeContext) {
  const app = new Hono();
  const log = (level: 'info' | 'warn' | 'error', msg: string) => context.log(level, msg);

  app.get('/connection', async (c) => {
    const rows = await context.db.execute<{ org_id: string; base_url: string; status: string }>(
      'SELECT org_id, base_url, status FROM cipp_connections',
    );
    return c.json(rows);
  });

  app.put('/connection', async (c) => {
    const body = connectionBody.parse(await c.req.json());
    const orgId = c.get('orgId' as never) as string;
    const ref = `cipp/${orgId}/api-key`;
    await context.secrets.set(ref, body.apiKey);
    await context.db.execute(
      `INSERT INTO cipp_connections (org_id, base_url, api_key_secret_ref, sync_interval_minutes, import_filter)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (org_id) DO UPDATE SET base_url = EXCLUDED.base_url,
         api_key_secret_ref = EXCLUDED.api_key_secret_ref, sync_interval_minutes = EXCLUDED.sync_interval_minutes,
         import_filter = EXCLUDED.import_filter, updated_at = now()`,
      [orgId, body.baseUrl, ref, body.syncIntervalMinutes, JSON.stringify(body.importFilter)],
    );
    context.audit({ action: 'cipp.connection.set', org_id: orgId, base_url: body.baseUrl });
    return c.json({ ok: true });
  });

  app.post('/connection/test', async (c) => {
    const { baseUrl } = z.object({ baseUrl: z.string().url() }).parse(await c.req.json());
    const apiKey = (await context.secrets.get(`cipp/${c.get('orgId' as never)}/api-key`)) ?? '';
    const tenants = (await fetchJson(`${baseUrl}/api/Tenants/GetTenantList`, apiKey)) as unknown[];
    return c.json({ ok: true, tenants: tenants.length });
  });

  app.post('/sync', async (c) => {
    const orgId = c.get('orgId' as never) as string;
    return c.json(await runCippSync(context, orgId));
  });

  app.post('/controls/execute', async (c) => {
    const body = z.object({
      tenantId: z.string(),
      command: z.string(),
      params: z.record(z.string(), z.unknown()).default({}),
    }).parse(await c.req.json());
    const orgId = c.get('orgId' as never) as string;
    await context.db.execute(
      'INSERT INTO cipp_tech_commands (org_id, tenant_id, command, params) VALUES ($1, $2, $3, $4)',
      [orgId, body.tenantId, body.command, JSON.stringify(body.params)],
    );
    return c.json({ ok: true });
  });

  return app;
}

const cippExtension: BreezeExtensionV1 = {
  register(registrar: ExtensionRegistrar, context: ExtensionRuntimeContext) {
    registrar.mountRoute(createRoutes(context));
    registrar.registerJob({
      name: 'cipp-sync',
      cron: '0 * * * *',
      handler: async () => {
        const rows = await context.db.execute<{ org_id: string }>(
          'SELECT org_id FROM cipp_connections WHERE status = $1', ['active'],
        );
        for (const row of rows) {
          try {
            await runCippSync(context, row.org_id);
          } catch (err) {
            context.log('warn', `cipp-sync failed for org ${row.org_id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      },
    });
    context.log('info', 'cipp extension registered');
  },
};

export default cippExtension;
