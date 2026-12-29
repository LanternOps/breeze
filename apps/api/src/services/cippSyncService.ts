import { sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import {
  cippIntegrations,
  cippTenantMappings,
} from '../db/schema';
import {
  cippUrl,
  fetchCippList,
  fetchJson,
  getCippToken,
  matchesUserImportFilter,
  rowsOf,
  tenantFilterOf,
  toIso,
  type CippConnection,
} from './cippClient';
import { ensureCippCustomFields, setCippCustomFieldValue } from './cippCustomFields';

export type CippSyncResult = {
  ok: boolean;
  tenantsSeen: number;
  usersSeen: number;
  usersImported: number;
  groups: number;
  licenses: number;
  devices: number;
  mfa: number;
};

async function loadIntegration(integrationId: string) {
  const rows = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db.execute(sql`SELECT id, partner_id, base_url, client_id, client_secret_encrypted, tenant_id, api_scope, user_import_filter, is_active
        FROM cipp_integrations WHERE id = ${integrationId}`),
    ),
  );
  const row = rowsOf(rows)[0];
  if (!row) throw new Error(`CIPP integration not found: ${integrationId}`);
  return row as unknown as CippConnection & { id: string; partner_id: string; user_import_filter: unknown };
}

async function loadMappings(integrationId: string, partnerId: string) {
  const rows = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db.execute(sql`SELECT id, cipp_tenant_id, cipp_tenant_domain, org_id, ignored
        FROM cipp_tenant_mappings WHERE integration_id = ${integrationId} AND partner_id = ${partnerId}`),
    ),
  );
  return rowsOf(rows);
}

async function importUsersForTenant(
  integrationId: string,
  orgId: string,
  tenantId: string,
  q: string,
  conn: CippConnection,
  token: string,
  filter: unknown,
  adminUpns: Set<string>,
  mfaByUpn: Map<string, Record<string, unknown>>,
): Promise<{ usersSeen: number; usersImported: number }> {
  const users = (await fetchJson(cippUrl(conn.base_url, `/api/ListUsers?${q}`), token)) as Array<Record<string, unknown>>;
  let usersSeen = 0;
  let usersImported = 0;
  await ensureCippCustomFields(orgId);
  for (const u of users) {
    usersSeen += 1;
    const licensed = Array.isArray(u.assignedLicenses) && u.assignedLicenses.length > 0;
    const privileged = adminUpns.has(String(u.userPrincipalName ?? '').toLowerCase());
    if (!matchesUserImportFilter(filter, u, privileged, licensed)) continue;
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
      title: String(u.jobTitle ?? ''),
      employee_type: String(u.employeeType ?? ''),
      employee_id: String(u.onPremisesImmutableId ?? ''),
      active: u.accountEnabled === true,
      licensed,
      privileged,
    };
    const hireDate = toIso(u.employeeHireDate ?? u.employeeHireDateTime);
    const linkRows = rowsOf(
      await db.execute(sql`SELECT contact_id FROM contact_external_links WHERE org_id = ${orgId} AND system = 'cipp' AND external_id = ${upn || String(u.id ?? '')}`),
    );
    let contactId: string | null = null;
    if (linkRows.length > 0) {
      contactId = linkRows[0].contact_id as string;
      await db.execute(sql`UPDATE contacts SET name = ${[values.given_name, values.surname].filter(Boolean).join(' ') || email}, email = ${email}, department = ${values.department}, company = ${values.company},
            office_location = ${values.office_location}, preferred_language = ${values.preferred_language}, about = ${values.about}, title = ${values.title},
            employee_type = ${values.employee_type}, employee_id = ${values.employee_id}, hire_date = ${hireDate}, active = ${values.active}, licensed = ${values.licensed},
            privileged = ${values.privileged}, updated_at = now() WHERE id = ${contactId}`);
    } else {
      const inserted = rowsOf(
        await db.execute(sql`INSERT INTO contacts (org_id, name, email, department, company, office_location,
              preferred_language, about, title, employee_type, employee_id, hire_date, active, licensed, privileged)
            VALUES (${orgId}, ${[values.given_name, values.surname].filter(Boolean).join(' ') || email}, ${email}, ${values.department}, ${values.company},
              ${values.office_location}, ${values.preferred_language}, ${values.about}, ${values.title}, ${values.employee_type}, ${values.employee_id}, ${hireDate}, ${values.active}, ${values.licensed}, ${values.privileged})
            RETURNING id`),
      );
      contactId = (inserted[0]?.id as string) ?? null;
      if (contactId) {
        await db.execute(sql`INSERT INTO contact_external_links (org_id, system, external_id, contact_id) VALUES (${orgId}, 'cipp', ${upn || String(u.id ?? '')}, ${contactId}) ON CONFLICT DO NOTHING`);
      }
    }
    if (contactId) {
      const mfaRow = mfaByUpn.get(upn.toLowerCase());
      await setCippCustomFieldValue(orgId, contactId, 'cipp_user_id', String(u.id ?? '') || null);
      await setCippCustomFieldValue(orgId, contactId, 'cipp_user_type', String(u.userType ?? u.user_type ?? '') || null);
      await setCippCustomFieldValue(orgId, contactId, 'cipp_usage_location', String(u.usageLocation ?? '') || null);
      await setCippCustomFieldValue(orgId, contactId, 'cipp_licenses', Array.isArray(u.assignedLicenses) ? u.assignedLicenses.map(String).join(', ') : null);
      await setCippCustomFieldValue(orgId, contactId, 'cipp_mfa_enabled', mfaRow?.MFARegistration === true);
      await setCippCustomFieldValue(orgId, contactId, 'cipp_is_admin', privileged);
    }
  }
  return { usersSeen, usersImported };
}

export async function syncCippIntegration(integrationId: string): Promise<CippSyncResult> {
  const integration = await loadIntegration(integrationId);
  const conn: CippConnection = {
    base_url: integration.base_url,
    client_id: integration.client_id,
    client_secret_encrypted: integration.client_secret_encrypted,
    tenant_id: integration.tenant_id,
    api_scope: integration.api_scope,
    import_filter: integration.user_import_filter,
  };
  if (!conn.base_url || !conn.client_id || !conn.tenant_id || !conn.api_scope || !conn.client_secret_encrypted) {
    throw new Error('CIPP connection incomplete (base_url / client_id / tenant_id / api_scope / client_secret)');
  }
  const token = await getCippToken(conn);
  const mappings = await loadMappings(integrationId, integration.partner_id);
  const orgByTenantId = new Map<string, string>();
  for (const m of mappings) {
    if (m.org_id && !m.ignored) orgByTenantId.set(String(m.cipp_tenant_id), String(m.org_id));
  }

  const tenants = (await fetchJson(cippUrl(conn.base_url, '/api/ListTenants'), token)) as Array<Record<string, unknown>>;
  const result: CippSyncResult = { ok: true, tenantsSeen: tenants.length, usersSeen: 0, usersImported: 0, groups: 0, licenses: 0, devices: 0, mfa: 0 };

  // The writes below touch FORCE-RLS tables (contacts, custom_field_definitions,
  // contact_custom_field_values) as well as the un-RLSed cipp_* tables, so run
  // them under a system context — bare-pool writes under breeze_app would
  // silently match 0 rows / trip RLS on the first contact write.
  return runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      for (const t of tenants) {
    const { domain, tenantId } = tenantFilterOf(t);
    if (!domain && !tenantId) continue;
    const filterParam = domain || tenantId;
    const q = `tenantFilter=${encodeURIComponent(filterParam)}`;
    const orgId = tenantId ? orgByTenantId.get(tenantId) : undefined;

    // Refresh the tenant mapping (unmapped until a human pins an org).
    await db.execute(sql`INSERT INTO cipp_tenant_mappings
        (integration_id, partner_id, cipp_tenant_id, cipp_tenant_domain, cipp_tenant_name, org_id, last_seen_at)
      VALUES (${integrationId}, ${integration.partner_id}, ${tenantId}, ${domain || null}, ${String(t.displayName ?? t.tenantName ?? '') || null}, ${orgId ?? null}, now())
      ON CONFLICT (integration_id, cipp_tenant_id)
      DO UPDATE SET cipp_tenant_domain = EXCLUDED.cipp_tenant_domain, cipp_tenant_name = EXCLUDED.cipp_tenant_name, last_seen_at = now()`);
    if (!orgId) continue;

    const mfaRows = await fetchCippList(conn, `/api/ListMFAUsers?${q}`, token);
    const adminUpns = new Set(
      mfaRows.filter((m) => m.IsAdmin === true || m.isAdmin === true).map((m) => String(m.UPN ?? m.upn ?? m.userPrincipalName ?? '').toLowerCase()),
    );
    const mfaByUpn = new Map<string, Record<string, unknown>>();
    for (const m of mfaRows) {
      result.mfa += 1;
      const upn = String(m.UPN ?? m.upn ?? m.userPrincipalName ?? '');
      mfaByUpn.set(upn.toLowerCase(), m);
      await db.execute(sql`INSERT INTO cipp_mfa (integration_id, org_id, tenant_id, upn, display_name, mfa_enabled, is_admin, methods)
        VALUES (${integrationId}, ${orgId}, ${tenantId}, ${upn}, ${m.DisplayName ? String(m.DisplayName) : null},
          ${m.MFARegistration === true}, ${m.isAdmin === true || m.IsAdmin === true}, ${JSON.stringify(Array.isArray(m.MFAMethods) ? m.MFAMethods : [])})
        ON CONFLICT (org_id, tenant_id, upn) DO UPDATE SET display_name = EXCLUDED.display_name, mfa_enabled = EXCLUDED.mfa_enabled,
          is_admin = EXCLUDED.is_admin, methods = EXCLUDED.methods, synced_at = now()`);
    }

    const userResult = await importUsersForTenant(integrationId, orgId, tenantId, q, conn, token, integration.user_import_filter, adminUpns, mfaByUpn);
    result.usersSeen += userResult.usersSeen;
    result.usersImported += userResult.usersImported;

    const gs = await fetchCippList(conn, `/api/ListGroups?${q}`, token);
    for (const g of gs) {
      result.groups += 1;
      await db.execute(sql`INSERT INTO cipp_groups (integration_id, org_id, tenant_id, group_id, display_name, description, group_types, visibility, membership_rule, created_on, updated_on)
        VALUES (${integrationId}, ${orgId}, ${tenantId}, ${String(g.id ?? '')}, ${String(g.displayName ?? '')}, ${g.description ? String(g.description) : null},
          ${JSON.stringify(Array.isArray(g.groupTypes) ? g.groupTypes : [])}, ${g.visibility ? String(g.visibility) : null},
          ${g.membershipRule ? String(g.membershipRule) : null}, ${toIso(g.createdDateTime)}, ${toIso(g.updatedDateTime)})
        ON CONFLICT (org_id, tenant_id, group_id) DO UPDATE SET display_name = EXCLUDED.display_name, description = EXCLUDED.description,
          group_types = EXCLUDED.group_types, visibility = EXCLUDED.visibility, membership_rule = EXCLUDED.membership_rule,
          created_on = EXCLUDED.created_on, updated_on = EXCLUDED.updated_on, synced_at = now()`);
    }

    const ls = await fetchCippList(conn, `/api/ListLicenses?${q}`, token);
    for (const l of ls) {
      result.licenses += 1;
      await db.execute(sql`INSERT INTO cipp_licenses (integration_id, org_id, tenant_id, sku_id, sku_part_number, consumed, available)
        VALUES (${integrationId}, ${orgId}, ${tenantId}, ${String(l.sku ?? l.skuId ?? l.sku_id ?? '')}, ${l.skuPartNumber ? String(l.skuPartNumber) : null},
          ${typeof l.consumed === 'number' ? l.consumed : null}, ${typeof l.available === 'number' ? l.available : null})
        ON CONFLICT (org_id, tenant_id, sku_id) DO UPDATE SET sku_part_number = EXCLUDED.sku_part_number,
          consumed = EXCLUDED.consumed, available = EXCLUDED.available, synced_at = now()`);
    }

    const ds = await fetchCippList(conn, `/api/ListDevices?${q}`, token);
    for (const d of ds) {
      result.devices += 1;
      await db.execute(sql`INSERT INTO cipp_devices (integration_id, org_id, tenant_id, device_id, display_name, trust_type, compliance_state, operating_system, os_version, model, manufacturer, enrollment_state)
        VALUES (${integrationId}, ${orgId}, ${tenantId}, ${String(d.id ?? '')}, ${d.displayName ? String(d.displayName) : null},
          ${d.trustType ? String(d.trustType) : null}, ${d.complianceState ? String(d.complianceState) : null},
          ${d.operatingSystem ? String(d.operatingSystem) : null}, ${d.osVersion ? String(d.osVersion) : null},
          ${d.model ? String(d.model) : null}, ${d.manufacturer ? String(d.manufacturer) : null},
          ${d.enrollmentState ? String(d.enrollmentState) : null})
        ON CONFLICT (org_id, tenant_id, device_id) DO UPDATE SET display_name = EXCLUDED.display_name,
          trust_type = EXCLUDED.trust_type, compliance_state = EXCLUDED.compliance_state,
          operating_system = EXCLUDED.operating_system, os_version = EXCLUDED.os_version,
          model = EXCLUDED.model, manufacturer = EXCLUDED.manufacturer,
          enrollment_state = EXCLUDED.enrollment_state, synced_at = now()`);
    }
  }

  await db.execute(sql`UPDATE cipp_integrations SET last_sync_at = now(), last_sync_status = 'ok', last_sync_error = null, updated_at = now() WHERE id = ${integrationId}`);
      return result;
    }),
  );
}

export async function listCippIntegrationsForPartner(partnerId: string) {
  return runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({
          id: cippIntegrations.id,
          name: cippIntegrations.name,
          baseUrl: cippIntegrations.baseUrl,
          clientId: cippIntegrations.clientId,
          tenantId: cippIntegrations.tenantId,
          apiScope: cippIntegrations.apiScope,
          syncIntervalMinutes: cippIntegrations.syncIntervalMinutes,
          userImportFilter: cippIntegrations.userImportFilter,
          isActive: cippIntegrations.isActive,
          lastSyncAt: cippIntegrations.lastSyncAt,
          lastSyncStatus: cippIntegrations.lastSyncStatus,
          lastSyncError: cippIntegrations.lastSyncError,
          createdAt: cippIntegrations.createdAt,
          updatedAt: cippIntegrations.updatedAt,
        })
        .from(cippIntegrations)
        .where(sql`${cippIntegrations.partnerId} = ${partnerId}`),
    ),
  );
}

export async function listCippTenantMappings(integrationId: string, partnerId: string) {
  return runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({
          id: cippTenantMappings.id,
          integrationId: cippTenantMappings.integrationId,
          cippTenantId: cippTenantMappings.cippTenantId,
          cippTenantDomain: cippTenantMappings.cippTenantDomain,
          cippTenantName: cippTenantMappings.cippTenantName,
          orgId: cippTenantMappings.orgId,
          ignored: cippTenantMappings.ignored,
          source: cippTenantMappings.source,
          lastSeenAt: cippTenantMappings.lastSeenAt,
        })
        .from(cippTenantMappings)
        .where(sql`${cippTenantMappings.integrationId} = ${integrationId} AND ${cippTenantMappings.partnerId} = ${partnerId}`),
    ),
  );
}
