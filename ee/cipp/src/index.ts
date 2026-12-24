import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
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

function rowsOf(res: unknown): Array<Record<string, unknown>> {
  return Array.isArray(res) ? (res as Array<Record<string, unknown>>) : [];
}

async function fetchConnection(context: ExtensionRuntimeContext, orgId: string): Promise<CippConnection | null> {
  const rows = rowsOf(await context.db.execute(sql`SELECT base_url, client_id, client_secret_encrypted, tenant_id, api_scope, import_filter FROM cipp_connections WHERE org_id = ${orgId}`));
  return (rows[0] as CippConnection) ?? null;
}

/** Sync one org's CIPP tenants + users. Shared by the manual route and
 *  the hourly job. Throws on missing connection. */
async function runCippSync(
  context: ExtensionRuntimeContext,
  orgId: string,
): Promise<{ ok: boolean; tenants_seen: number; users_seen: number; users_imported: number }> {
  const conn = await fetchConnection(context, orgId);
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
      const linkRows = rowsOf(await context.db.execute(sql`SELECT contact_id FROM contact_external_links WHERE org_id = ${orgId} AND system = 'cipp' AND external_id = ${upn || String(u.id ?? '')}`));
      if (linkRows.length > 0) {
        await context.db.execute(sql`UPDATE contacts SET name = ${[values.given_name, values.surname].filter(Boolean).join(' ') || email}, email = ${email}, department = ${values.department}, company = ${values.company},
             office_location = ${values.office_location}, preferred_language = ${values.preferred_language}, about = ${values.about}, active = ${values.active}, licensed = ${values.licensed},
             privileged = ${values.privileged}, employee_id = ${values.employee_id}, updated_at = now() WHERE id = ${linkRows[0].contact_id as string}`);
      } else {
        const inserted = rowsOf(await context.db.execute(sql`INSERT INTO contacts (org_id, name, email, department, company, office_location,
             preferred_language, about, active, licensed, privileged, employee_id)
           VALUES (${orgId}, ${[values.given_name, values.surname].filter(Boolean).join(' ') || email}, ${email}, ${values.department}, ${values.company},
             ${values.office_location}, ${values.preferred_language}, ${values.about}, ${values.active}, ${values.licensed},
             ${values.privileged}, ${values.employee_id})
           RETURNING id`));
        const newId = (inserted[0]?.id as string) ?? null;
        if (newId) {
          await context.db.execute(sql`INSERT INTO contact_external_links (org_id, system, external_id, contact_id) VALUES (${orgId}, 'cipp', ${upn || String(u.id ?? '')}, ${newId}) ON CONFLICT DO NOTHING`);
        }
      }
    }
    await context.db.execute(sql`INSERT INTO cipp_tenant_links (org_id, tenant_id, tenant_domain) VALUES (${orgId}, ${tenantId}, ${domain || null}) ON CONFLICT (org_id, tenant_id) DO UPDATE SET tenant_domain = EXCLUDED.tenant_domain, updated_at = now()`);
  }
  await context.db.execute(sql`INSERT INTO cipp_sync_runs (org_id, kind, users_imported) VALUES (${orgId}, 'users', ${usersImported})`);
  context.log('info', `cipp sync: ${tenants.length} tenants, ${usersImported}/${usersSeen} users (licensed|privileged)`);
  return { ok: true, tenants_seen: tenants.length, users_seen: usersSeen, users_imported: usersImported };
}

/** Fetch a CIPP list, tolerating 500 (CIPP returns 500 on empty result sets for some tenants). */
async function fetchCippList(conn: { base_url: string }, path: string, token: string): Promise<Array<Record<string, unknown>>> {
  try {
    return (await fetchJson(cippUrl(conn.base_url, path), token)) as Array<Record<string, unknown>>;
  } catch (err) {
    if (err instanceof Error && err.message.includes(' -> 500')) return [];
    throw err;
  }
}

/** Deep sync: per tenant, pull groups / licenses / devices / MFA and upsert.
 *  Shared by the manual route and the hourly job. */
async function runCippDeepSync(
  context: ExtensionRuntimeContext,
  orgId: string,
): Promise<{ ok: boolean; groups: number; licenses: number; devices: number; mfa: number }> {
  const conn = await fetchConnection(context, orgId);
  if (!conn) throw new Error('no connection');
  const token = await getCippToken(context, conn);
  const tenants = (await fetchJson(cippUrl(conn.base_url, '/api/ListTenants'), token)) as Array<Record<string, unknown>>;
  let groups = 0, licenses = 0, devices = 0, mfa = 0;
  for (const t of tenants) {
    const domain = String(t.defaultDomainName ?? t.initialDomainName ?? '');
    const tenantId = String(t.customerId ?? t.RowKey ?? '');
    if (!domain && !tenantId) continue;
    const filter = domain || tenantId;
    const gs = await fetchCippList(conn, `/api/ListGroups?tenantFilter=${encodeURIComponent(filter)}`, token);
    for (const g of gs) {
      groups += 1;
      await context.db.execute(sql`INSERT INTO cipp_groups (org_id, tenant_id, group_id, display_name, description, group_types, visibility, membership_rule, created_on, updated_on)
        VALUES (${orgId}, ${tenantId}, ${String(g.id ?? '')}, ${String(g.displayName ?? '')}, ${g.description ? String(g.description) : null},
          ${JSON.stringify(Array.isArray(g.groupTypes) ? g.groupTypes : [])}, ${g.visibility ? String(g.visibility) : null},
          ${g.membershipRule ? String(g.membershipRule) : null}, ${g.createdDateTime ? new Date(String(g.createdDateTime)).toISOString() : null}, null)
        ON CONFLICT (org_id, tenant_id, group_id) DO UPDATE SET display_name = EXCLUDED.display_name, description = EXCLUDED.description,
          group_types = EXCLUDED.group_types, visibility = EXCLUDED.visibility, membership_rule = EXCLUDED.membership_rule, synced_at = now()`);
    }
    const ls = await fetchCippList(conn, `/api/ListLicenses?tenantFilter=${encodeURIComponent(filter)}`, token);
    for (const l of ls) {
      licenses += 1;
      await context.db.execute(sql`INSERT INTO cipp_licenses (org_id, tenant_id, sku, consumed, available, prepaid, state)
        VALUES (${orgId}, ${tenantId}, ${String(l.skuPartNumber ?? l.License ?? '')}, ${Number(l.CountUsed ?? 0)}, ${Number(l.CountAvailable ?? 0)},
          ${Number((l as Record<string, unknown>).TotalLicenses ?? 0)}, ${l.state ? String(l.state) : null})
        ON CONFLICT (org_id, tenant_id, sku) DO UPDATE SET consumed = EXCLUDED.consumed, available = EXCLUDED.available,
          prepaid = EXCLUDED.prepaid, state = EXCLUDED.state, synced_at = now()`);
    }
    const ds = await fetchCippList(conn, `/api/ListDevices?tenantFilter=${encodeURIComponent(filter)}`, token);
    for (const d of ds) {
      devices += 1;
      await context.db.execute(sql`INSERT INTO cipp_devices (org_id, tenant_id, device_id, display_name, operating_system, trust_type, compliance_state, enrollment_date, azure_ad_device_id)
        VALUES (${orgId}, ${tenantId}, ${String(d.id ?? '')}, ${String(d.deviceName ?? '')}, ${d.operatingSystem ? String(d.operatingSystem) : null},
          ${d.trustType ? String(d.trustType) : null}, ${d.complianceState ? String(d.complianceState) : null},
          ${d.enrolledDateTime ? new Date(String(d.enrolledDateTime)).toISOString() : null}, ${d.azureADDeviceId ? String(d.azureADDeviceId) : null})
        ON CONFLICT (org_id, tenant_id, device_id) DO UPDATE SET display_name = EXCLUDED.display_name,
          operating_system = EXCLUDED.operating_system, trust_type = EXCLUDED.trust_type, compliance_state = EXCLUDED.compliance_state,
          enrollment_date = EXCLUDED.enrollment_date, azure_ad_device_id = EXCLUDED.azure_ad_device_id, synced_at = now()`);
    }
    const ms = await fetchCippList(conn, `/api/ListMFAUsers?tenantFilter=${encodeURIComponent(filter)}`, token);
    for (const m of ms) {
      mfa += 1;
      await context.db.execute(sql`INSERT INTO cipp_mfa (org_id, tenant_id, upn, display_name, mfa_enabled, is_admin, methods)
        VALUES (${orgId}, ${tenantId}, ${String(m.UPN ?? '')}, ${m.DisplayName ? String(m.DisplayName) : null},
          ${m.MFARegistration === true}, ${m.isAdmin === true || m.IsAdmin === true}, ${JSON.stringify(Array.isArray(m.MFAMethods) ? m.MFAMethods : [])})
        ON CONFLICT (org_id, tenant_id, upn) DO UPDATE SET display_name = EXCLUDED.display_name, mfa_enabled = EXCLUDED.mfa_enabled,
          is_admin = EXCLUDED.is_admin, methods = EXCLUDED.methods, synced_at = now()`);
    }
  }
  context.log('info', `cipp deep sync: ${groups} groups, ${licenses} licenses, ${devices} devices, ${mfa} mfa`);
  return { ok: true, groups, licenses, devices, mfa };
}

function createRoutes(context: ExtensionRuntimeContext) {
  const app = new Hono();

  app.get('/connection', async (c) => {
    const orgId = c.get('auth' as never).orgId as string;
    const rows = rowsOf(await context.db.execute(sql`SELECT org_id, base_url, status FROM cipp_connections WHERE org_id = ${orgId}`));
    return c.json(rows);
  });

  app.put('/connection', async (c) => {
    const body = connectionBody.parse(await c.req.json());
    const orgId = c.get('auth' as never).orgId as string;
    const encrypted = context.secrets.encryptForColumn('cipp_connections', 'client_secret_encrypted', body.clientSecret);
    await context.db.execute(sql`INSERT INTO cipp_connections (org_id, base_url, client_id, client_secret_encrypted, tenant_id, api_scope, sync_interval_minutes, import_filter)
       VALUES (${orgId}, ${body.baseUrl}, ${body.clientId}, ${encrypted}, ${body.tenantId}, ${body.apiScope}, ${body.syncIntervalMinutes}, ${JSON.stringify(body.importFilter)})
       ON CONFLICT (org_id) DO UPDATE SET base_url = EXCLUDED.base_url, client_id = EXCLUDED.client_id,
         client_secret_encrypted = EXCLUDED.client_secret_encrypted, tenant_id = EXCLUDED.tenant_id,
         api_scope = EXCLUDED.api_scope, sync_interval_minutes = EXCLUDED.sync_interval_minutes,
         import_filter = EXCLUDED.import_filter, updated_at = now()`);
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

  app.post('/sync/deep', async (c) => {
    const orgId = c.get('auth' as never).orgId as string;
    return c.json(await runCippDeepSync(context, orgId));
  });

  app.get('/groups', async (c) => {
    const orgId = c.get('auth' as never).orgId as string;
    const tenantId = c.req.query('tenant_id') ?? '';
    const rows = rowsOf(await context.db.execute(sql`SELECT tenant_id, group_id, display_name, description, group_types, visibility, membership_rule, created_on, synced_at FROM cipp_groups WHERE org_id = ${orgId} ${tenantId ? sql`AND tenant_id = ${tenantId}` : sql``} ORDER BY display_name LIMIT 500`));
    return c.json(rows);
  });

  app.get('/licenses', async (c) => {
    const orgId = c.get('auth' as never).orgId as string;
    const tenantId = c.req.query('tenant_id') ?? '';
    const rows = rowsOf(await context.db.execute(sql`SELECT tenant_id, sku, consumed, available, prepaid, state, synced_at FROM cipp_licenses WHERE org_id = ${orgId} ${tenantId ? sql`AND tenant_id = ${tenantId}` : sql``} ORDER BY sku LIMIT 500`));
    return c.json(rows);
  });

  app.get('/devices', async (c) => {
    const orgId = c.get('auth' as never).orgId as string;
    const tenantId = c.req.query('tenant_id') ?? '';
    const rows = rowsOf(await context.db.execute(sql`SELECT tenant_id, device_id, display_name, operating_system, trust_type, compliance_state, enrollment_date, azure_ad_device_id, synced_at FROM cipp_devices WHERE org_id = ${orgId} ${tenantId ? sql`AND tenant_id = ${tenantId}` : sql``} ORDER BY display_name LIMIT 500`));
    return c.json(rows);
  });

  app.get('/mfa', async (c) => {
    const orgId = c.get('auth' as never).orgId as string;
    const tenantId = c.req.query('tenant_id') ?? '';
    const rows = rowsOf(await context.db.execute(sql`SELECT tenant_id, upn, display_name, mfa_enabled, is_admin, methods, synced_at FROM cipp_mfa WHERE org_id = ${orgId} ${tenantId ? sql`AND tenant_id = ${tenantId}` : sql``} ORDER BY upn LIMIT 500`));
    return c.json(rows);
  });

  app.get('/controls', async (c) => {
    const orgId = c.get('auth' as never).orgId as string;
    const rows = rowsOf(await context.db.execute(sql`SELECT id, tenant_id, command, params, status, result, created_at FROM cipp_tech_commands WHERE org_id = ${orgId} ORDER BY created_at DESC LIMIT 100`));
    return c.json(rows);
  });

  app.post('/controls/execute', async (c) => {
    const body = z.object({
      tenantFilter: z.string().min(1).optional(),
      command: z.string().min(1),
      params: z.record(z.string(), z.unknown()).default({}),
    }).parse(await c.req.json());
    const orgId = c.get('auth' as never).orgId as string;
    const conn = await fetchConnection(context, orgId);
    if (!conn) return c.json({ error: 'no connection' }, 404);
    const tenantFilter = body.tenantFilter ?? String(body.params.tenantFilter ?? '');
    const token = await getCippToken(context, conn);
    const res = await fetch(cippUrl(conn.base_url, `/api/${body.command}`), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body.params, tenantFilter }),
    });
    const result = await res.json().catch(() => null);
    await context.db.execute(sql`INSERT INTO cipp_tech_commands (org_id, tenant_id, command, params, status, result) VALUES (${orgId}, ${tenantFilter}, ${body.command}, ${JSON.stringify(body.params)}, ${res.ok ? 'ok' : `http-${res.status}`}, ${JSON.stringify(result)})`);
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
        const rows = rowsOf(await context.db.execute(sql`SELECT org_id FROM cipp_connections WHERE status = 'active'`));
        for (const row of rows) {
          try {
            await runCippSync(context, row.org_id as string);
          } catch (err) {
            context.log('warn', `cipp-sync failed for org ${row.org_id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      },
    });
    registrar.registerJob({
      name: 'cipp-deep-sync',
      cron: '0 * * * *',
      handler: async () => {
        const rows = rowsOf(await context.db.execute(sql`SELECT org_id FROM cipp_connections WHERE status = 'active'`));
        for (const row of rows) {
          try {
            await runCippDeepSync(context, row.org_id as string);
          } catch (err) {
            context.log('warn', `cipp-deep-sync failed for org ${row.org_id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      },
    });
    context.log('info', 'cipp extension registered');
  },
};

export default cippExtension;
