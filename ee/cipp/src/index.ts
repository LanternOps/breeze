import { Hono } from 'hono';
import type { BreezeExtensionV1, ExtensionRegistrar, ExtensionRuntimeContext } from './hostTypes';
import { z } from 'zod';

/**
 * CIPP integration (ee/cipp).
 *
 * One connection per org: the CIPP API app registration (client_id,
 * client_secret in server.secrets.v1, tenant_id, api_scope) + base URL.
 * Auth is an Entra ID bearer token via client_credentials grant; the
 * CIPP-API at {base_url}/api/<Name> maps each path onto a PowerShell
 * entrypoint (case-sensitive).
 *
 * Sync reads CIPP-API tenants/users, writes them into Breeze contacts
 * (via contact_external_links, system='cipp') with rich fields,
 * filtered to licensed or privileged users (active or inactive).
 * Tech controls post to /api/<command>. Cadence: separate, definable,
 * default 1h.
 */

const connectionBody = z.object({
  baseUrl: z.string().url(),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  tenantId: z.string().min(1),
  apiScope: z.string().min(1),
  syncIntervalMinutes: z.number().int().min(10).max(1440).default(60),
  importFilter: z.object({ licensed: z.boolean().default(true), privileged: z.boolean().default(true) }).default({}),
});

type CippConnection = {
  base_url: string;
  client_id: string | null;
  client_secret_encrypted: string | null;
  tenant_id: string | null;
  api_scope: string | null;
  import_filter: { licensed: boolean; privileged: boolean };
};

// In-memory bearer-token cache: tenant_id -> { token, expiresAt }.
const tokenCache = new Map<string, { token: string; expiresAt: number }>();

async function getCippToken(
  context: ExtensionRuntimeContext,
  conn: CippConnection,
): Promise<string> {
  const cached = conn.tenant_id ? tokenCache.get(conn.tenant_id) : undefined;
  if (cached && Date.now() < cached.expiresAt - 60_000) return cached.token;
  const secret = conn.client_secret_encrypted
    ? context.secrets.decryptForColumn('cipp_connections', 'client_secret_encrypted', conn.client_secret_encrypted)
    : null;
  if (!conn.client_id || !conn.tenant_id || !conn.api_scope || !secret) {
    throw new Error('cipp connection incomplete (client_id / tenant_id / api_scope / client_secret)');
  }
  const res = await fetch(`https://login.microsoftonline.com/${conn.tenant_id}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: conn.client_id,
      client_secret: secret,
      scope: conn.api_scope,
    }),
  });
  if (!res.ok) throw new Error(`cipp token request -> ${res.status}`);
  const body = (await res.json()) as { access_token: string; expires_in: number };
  if (conn.tenant_id) tokenCache.set(conn.tenant_id, { token: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 });
  return body.access_token;
}

async function fetchJson(url: string, token: string): Promise<unknown> {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`CIPP ${url} -> ${res.status}`);
  return res.json();
}

function cippUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/$/, '')}${path}`;
}

/** Sync one org's CIPP tenants + users. Shared by the manual route and
 *  the hourly job. Throws on missing connection. */
async function runCippSync(
  context: ExtensionRuntimeContext,
  orgId: string,
): Promise<{ ok: boolean; tenants_seen: number; users_seen: number; users_imported: number }> {
  const conn = await context.db.query<CippConnection>(
    'SELECT base_url, client_id, client_secret_encrypted, tenant_id, api_scope, import_filter FROM cipp_connections WHERE org_id = $1',
    [orgId],
  );
  if (!conn) throw new Error('no connection');
  const token = await getCippToken(context, conn);

  const tenants = (await fetchJson(cippUrl(conn.base_url, '/api/ListTenants'), token)) as Array<Record<string, unknown>>;
  let usersSeen = 0;
  let usersImported = 0;
  for (const t of tenants) {
    const domain = String(t.defaultDomainName ?? t.initialDomainName ?? '');
    const tenantId = String(t.customerId ?? t.RowKey ?? '');
    if (!domain && !tenantId) continue;
    const filter = domain || tenantId;
    const users = (await fetchJson(cippUrl(conn.base_url, `/api/ListUsers?tenantFilter=${encodeURIComponent(filter)}`), token)) as Array<Record<string, unknown>>;
    const mfa = (await fetchJson(cippUrl(conn.base_url, `/api/ListMFAUsers?tenantFilter=${encodeURIComponent(filter)}`), token)) as Array<Record<string, unknown>>;
    const adminUpns = new Set(
      mfa.filter((m) => m.IsAdmin === true || m.isAdmin === true).map((m) => String(m.UPN ?? m.upn ?? m.userPrincipalName ?? '').toLowerCase()),
    );
    for (const u of users) {
      usersSeen += 1;
      const licensed = Array.isArray(u.assignedLicenses) && u.assignedLicenses.length > 0;
      const privileged = adminUpns.has(String(u.userPrincipalName ?? '').toLowerCase());
      const keep = (conn.import_filter.licensed && licensed) || (conn.import_filter.privileged && privileged);
      if (!keep) continue;
      usersImported += 1;
      const upn = String(u.userPrincipalName ?? '');
      const email = String(u.mail ?? upn);
      const values = {
        given_name: String(u.givenName ?? ''),
        surname: String(u.surname ?? ''),
        department: String(u.department ?? ''),
        company: String(u.companyName ?? ''),
        office_location: String(u.officeLocation ?? ''),
        preferred_language: String(u.preferredLanguage ?? ''),
        about: String(u.aboutMe ?? ''),
        active: u.accountEnabled === true,
        licensed,
        privileged,
        employee_id: String(u.onPremisesImmutableId ?? ''),
      };
      const link = await context.db.query<{ contact_id: string }>(
        'SELECT contact_id FROM contact_external_links WHERE org_id = $1 AND system = $2 AND external_id = $3',
        [orgId, 'cipp', upn || String(u.id ?? '')],
      );
      if (link) {
        await context.db.execute(
          `UPDATE contacts SET email = $2, first_name = $3, last_name = $4, department = $5, company = $6,
             office_location = $7, preferred_language = $8, about = $9, active = $10, licensed = $11,
             privileged = $12, employee_id = $13, updated_at = now() WHERE id = $1`,
          [link.contact_id, email, values.given_name, values.surname, values.department, values.company,
            values.office_location, values.preferred_language, values.about, values.active, values.licensed,
            values.privileged, values.employee_id],
        );
      } else {
        const inserted = await context.db.execute<{ id: string }>(
          `INSERT INTO contacts (org_id, email, first_name, last_name, department, company, office_location,
             preferred_language, about, active, licensed, privileged, employee_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           RETURNING id`,
          [orgId, email, values.given_name, values.surname, values.department, values.company,
            values.office_location, values.preferred_language, values.about, values.active, values.licensed,
            values.privileged, values.employee_id],
        );
        const newId = Array.isArray(inserted) && inserted[0] ? inserted[0].id : null;
        if (newId) {
          await context.db.execute(
            'INSERT INTO contact_external_links (org_id, system, external_id, contact_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
            [orgId, 'cipp', upn || String(u.id ?? ''), newId],
          );
        }
      }
    }
    await context.db.execute(
      'INSERT INTO cipp_tenant_links (org_id, tenant_id, tenant_domain) VALUES ($1, $2, $3) ON CONFLICT (org_id, tenant_id) DO UPDATE SET tenant_domain = EXCLUDED.tenant_domain, updated_at = now()',
      [orgId, tenantId, domain || null],
    );
  }
  await context.db.execute(
    'INSERT INTO cipp_sync_runs (org_id, kind, users_imported) VALUES ($1, $2, $3)',
    [orgId, 'users', usersImported],
  );
  context.log('info', `cipp sync: ${tenants.length} tenants, ${usersImported}/${usersSeen} users (licensed|privileged)`);
  return { ok: true, tenants_seen: tenants.length, users_seen: usersSeen, users_imported: usersImported };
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
    const orgId = c.get('auth' as never).orgId as string;
    const encrypted = context.secrets.encryptForColumn('cipp_connections', 'client_secret_encrypted', body.clientSecret);
    await context.db.execute(
      `INSERT INTO cipp_connections (org_id, base_url, client_id, client_secret_encrypted, tenant_id, api_scope, sync_interval_minutes, import_filter)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (org_id) DO UPDATE SET base_url = EXCLUDED.base_url, client_id = EXCLUDED.client_id,
         client_secret_encrypted = EXCLUDED.client_secret_encrypted, tenant_id = EXCLUDED.tenant_id,
         api_scope = EXCLUDED.api_scope, sync_interval_minutes = EXCLUDED.sync_interval_minutes,
         import_filter = EXCLUDED.import_filter, updated_at = now()`,
      [orgId, body.baseUrl, body.clientId, encrypted, body.tenantId, body.apiScope, body.syncIntervalMinutes, JSON.stringify(body.importFilter)],
    );
    context.audit({ action: 'cipp.connection.set', org_id: orgId, base_url: body.baseUrl });
    return c.json({ ok: true });
  });

  app.post('/connection/test', async (c) => {
    const body = connectionBody.parse(await c.req.json());
    const conn: CippConnection = {
      base_url: body.baseUrl,
      client_id: body.clientId,
      client_secret_encrypted: context.secrets.encryptForColumn('cipp_connections', 'client_secret_encrypted', body.clientSecret),
      tenant_id: body.tenantId,
      api_scope: body.apiScope,
      import_filter: body.importFilter,
    };
    const token = await getCippToken(context, conn);
    const tenants = (await fetchJson(cippUrl(body.baseUrl, '/api/ListTenants'), token)) as unknown[];
    return c.json({ ok: true, tenants: tenants.length });
  });

  app.post('/sync', async (c) => {
    const orgId = c.get('auth' as never).orgId as string;
    return c.json(await runCippSync(context, orgId));
  });

  app.post('/controls/execute', async (c) => {
    const body = z.object({
      tenantFilter: z.string().min(1),
      command: z.string().min(1),
      params: z.record(z.string(), z.unknown()).default({}),
    }).parse(await c.req.json());
    const orgId = c.get('auth' as never).orgId as string;
    const conn = await context.db.query<CippConnection>(
      'SELECT base_url, client_id, client_secret_encrypted, tenant_id, api_scope, import_filter FROM cipp_connections WHERE org_id = $1',
      [orgId],
    );
    if (!conn) return c.json({ error: 'no connection' }, 404);
    const token = await getCippToken(context, conn);
    const res = await fetch(cippUrl(conn.base_url, `/api/${body.command}`), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body.params, tenantFilter: body.tenantFilter }),
    });
    const result = await res.json().catch(() => null);
    await context.db.execute(
      'INSERT INTO cipp_tech_commands (org_id, tenant_id, command, params, status, result) VALUES ($1, $2, $3, $4, $5, $6)',
      [orgId, body.tenantFilter, body.command, JSON.stringify(body.params), res.ok ? 'ok' : `http-${res.status}`, JSON.stringify(result)],
    );
    return c.json({ ok: res.ok, status: res.status, result });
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
