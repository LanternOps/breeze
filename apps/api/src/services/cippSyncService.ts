import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import {
  cippIntegrations,
  cippTenantMappings,
  m365Connections,
} from '../db/schema';
import {
  cippUrl,
  decryptCippSecret,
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
      db.execute(sql`SELECT id, partner_id, base_url, client_id, client_secret_encrypted, tenant_id, api_scope, user_import_filter, is_active, import_contacts,
            auto_confirm_contacts, auto_confirm_domains, entra_client_id, entra_client_secret_encrypted, entra_tenant_id, entra_enabled
        FROM cipp_integrations WHERE id = ${integrationId}`),
    ),
  );
  const row = rowsOf(rows)[0];
  if (!row) throw new Error(`CIPP integration not found: ${integrationId}`);
  return row as unknown as CippConnection & {
    id: string;
    partner_id: string;
    user_import_filter: unknown;
    import_contacts: boolean;
    auto_confirm_contacts: boolean;
    auto_confirm_domains: boolean;
    entra_client_id: string | null;
    entra_client_secret_encrypted: string | null;
    entra_tenant_id: string | null;
    entra_enabled: boolean;
  };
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

/**
 * Whether the org already has a live direct M365 Graph (customer-graph-read)
 * connection. When it does, the CIPP user import is redundant for that org —
 * CIPP still syncs the deep data (groups, licenses, devices, MFA).
 * `active`/`degraded` are the live set; `pending-consent`/`verifying` rows
 * exist before anyone has actually consented.
 */
async function hasDirectM365Connection(orgId: string): Promise<boolean> {
  const rows = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({ id: m365Connections.id })
        .from(m365Connections)
        .where(
          and(
            eq(m365Connections.orgId, orgId),
            eq(m365Connections.profile, 'customer-graph-read'),
            inArray(m365Connections.status, ['active', 'degraded']),
          ),
        )
        .limit(1),
    ),
  );
  return rows.length > 0;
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
  autoConfirm: boolean,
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
    // CIPP ListUsers returns `photo` as a URL or base64 bytes; only a URL
    // fits the object-storage `photo_url` column (never inline bytes).
    const photoUrl = typeof u.photo === 'string' && /^https?:\/\//.test(u.photo) ? u.photo : null;
    const linkRows = rowsOf(
      await db.execute(sql`SELECT contact_id FROM contact_external_links WHERE org_id = ${orgId} AND system = 'cipp' AND external_id = ${upn || String(u.id ?? '')}`),
    );
    let contactId: string | null = null;
    if (linkRows.length > 0) {
      contactId = linkRows[0]?.contact_id as string;
    } else if (email) {
      // Fallback: match an existing contact by email (case-insensitive)
      // before creating a duplicate. The link insert below then pins the
      // UPN -> contact mapping for next runs.
      const emailRows = rowsOf(
        await db.execute(sql`SELECT id FROM contacts WHERE org_id = ${orgId} AND lower(email) = lower(${email}) LIMIT 1`),
      );
      if (emailRows.length > 0) contactId = emailRows[0]?.id as string;
    }
    if (contactId) {
      // Compose the optional photo_url assignment as a sql Fragment so the
      // literal ", photo_url = " stays in the SQL text; a nested template
      // literal would fold it into the parameter value and break the scan.
      const photoFrag = photoUrl ? sql`, photo_url = ${photoUrl}` : sql``;
      // auto_confirm_contacts: CIPP-added contacts are confirmed on arrival;
      // COALESCE never overwrites a confirmation a human already made.
      const confirmFrag = autoConfirm ? sql`, requester_confirmed_at = COALESCE(requester_confirmed_at, now())` : sql``;
      await db.execute(sql`UPDATE contacts SET name = ${[values.given_name, values.surname].filter(Boolean).join(' ') || email}, email = ${email}, department = ${values.department}, company = ${values.company},
            office_location = ${values.office_location}, preferred_language = ${values.preferred_language}, about = ${values.about}, title = ${values.title},
            employee_type = ${values.employee_type}, employee_id = ${values.employee_id}, hire_date = ${hireDate}, active = ${values.active}, licensed = ${values.licensed},
            privileged = ${values.privileged}, updated_at = now()${photoFrag}${confirmFrag} WHERE id = ${contactId}`);
      await db.execute(sql`INSERT INTO contact_external_links (org_id, system, external_id, contact_id) VALUES (${orgId}, 'cipp', ${upn || String(u.id ?? '')}, ${contactId}) ON CONFLICT DO NOTHING`);
    } else {
      const confirmCol = autoConfirm ? sql`, requester_confirmed_at` : sql``;
      const confirmVal = autoConfirm ? sql`, now()` : sql``;
      const inserted = rowsOf(
        await db.execute(sql`INSERT INTO contacts (org_id, name, email, department, company, office_location,
              preferred_language, about, title, employee_type, employee_id, hire_date, active, licensed, privileged, photo_url${confirmCol})
            VALUES (${orgId}, ${[values.given_name, values.surname].filter(Boolean).join(' ') || email}, ${email}, ${values.department}, ${values.company},
              ${values.office_location}, ${values.preferred_language}, ${values.about}, ${values.title}, ${values.employee_type}, ${values.employee_id}, ${hireDate}, ${values.active}, ${values.licensed}, ${values.privileged}, ${photoUrl}${confirmVal})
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

/**
 * Count a CIPP tenant's users/devices without writing anything.
 * totalUsers = every ListUsers row; importCount = rows the given filter
 * would import (same predicate the sync uses); deviceCount = ListDevices rows.
 * Used by the Company Mapping table (Users / Import / Devices columns).
 */
export async function computeTenantCounts(
  conn: CippConnection,
  token: string,
  q: string,
  filter: unknown,
): Promise<{ totalUsers: number; importCount: number; deviceCount: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const [users, mfaRows, devices] = await Promise.all([
      fetchJson(cippUrl(conn.base_url, `/api/ListUsers?${q}`), token, controller.signal) as Promise<Array<Record<string, unknown>>>,
      fetchCippList(conn, `/api/ListMFAUsers?${q}`, token, controller.signal),
      fetchCippList(conn, `/api/ListDevices?${q}`, token, controller.signal),
    ]);
    return countsFromRows(users, mfaRows, devices, filter);
  } finally {
    clearTimeout(timer);
  }
}
/**
 * Shared count computation: totalUsers = every ListUsers row; importCount =
 * rows the filter imports (same predicate the sync uses); deviceCount =
 * ListDevices rows.
 */
function countsFromRows(
  users: Array<Record<string, unknown>>,
  mfaRows: Array<Record<string, unknown>>,
  devices: Array<Record<string, unknown>>,
  filter: unknown,
): { totalUsers: number; importCount: number; deviceCount: number } {
  const adminUpns = new Set(
    mfaRows.filter((m) => m.IsAdmin === true || m.isAdmin === true).map((m) => String(m.UPN ?? m.upn ?? m.userPrincipalName ?? '').toLowerCase()),
  );
  let importCount = 0;
  for (const u of users) {
    const licensed = Array.isArray(u.assignedLicenses) && u.assignedLicenses.length > 0;
    const privileged = adminUpns.has(String(u.userPrincipalName ?? '').toLowerCase());
    if (matchesUserImportFilter(filter, u, privileged, licensed)) importCount += 1;
  }
  return { totalUsers: users.length, importCount, deviceCount: devices.length };
}

/**
 * The users the given filter would import for a CIPP tenant, for the
 * Import-count popup. Read-only: nothing is written.
 */
export async function fetchFilteredUsers(
  conn: CippConnection,
  token: string,
  q: string,
  filter: unknown,
): Promise<
  Array<{
    id: string | null;
    displayName: string | null;
    userPrincipalName: string | null;
    accountEnabled: boolean;
    licensed: boolean;
    privileged: boolean;
    userType: string | null;
  }>
> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  let users: Array<Record<string, unknown>>;
  let mfaRows: Array<Record<string, unknown>>;
  try {
    [users, mfaRows] = await Promise.all([
      fetchJson(cippUrl(conn.base_url, `/api/ListUsers?${q}`), token, controller.signal) as Promise<Array<Record<string, unknown>>>,
      fetchCippList(conn, `/api/ListMFAUsers?${q}`, token, controller.signal),
    ]);
  } finally {
    clearTimeout(timer);
  }
  const adminUpns = new Set(
    mfaRows.filter((m) => m.IsAdmin === true || m.isAdmin === true).map((m) => String(m.UPN ?? m.upn ?? m.userPrincipalName ?? '').toLowerCase()),
  );
  const out: Array<{
    id: string | null;
    displayName: string | null;
    userPrincipalName: string | null;
    accountEnabled: boolean;
    licensed: boolean;
    privileged: boolean;
    userType: string | null;
  }> = [];
  for (const u of users) {
    const licensed = Array.isArray(u.assignedLicenses) && u.assignedLicenses.length > 0;
    const privileged = adminUpns.has(String(u.userPrincipalName ?? '').toLowerCase());
    if (!matchesUserImportFilter(filter, u, privileged, licensed)) continue;
    out.push({
      id: u.id != null ? String(u.id) : null,
      displayName: u.displayName != null ? String(u.displayName) : null,
      userPrincipalName: u.userPrincipalName != null ? String(u.userPrincipalName) : null,
      accountEnabled: u.accountEnabled === true,
      licensed,
      privileged,
      userType: u.userType != null ? String(u.userType) : null,
    });
  }
  return out;
}

export async function syncCippIntegration(integrationId: string, onlyTenantId?: string): Promise<CippSyncResult> {
  // System scope: the worker's interval path holds no request context, and
  // every write below targets tenant-scoped tables, so a bare execute is
  // rejected by RLS ("new row violates row-level security policy", #1375).
  // The route path holds a request context; runOutsideDbContext steps out of
  // it so the sync writes in system scope either way.
  return runOutsideDbContext(() =>
    withSystemDbAccessContext(() => syncCippIntegrationScoped(integrationId, onlyTenantId), 'cipp-sync'),
  );
}

async function syncCippIntegrationScoped(integrationId: string, onlyTenantId?: string): Promise<CippSyncResult> {
  const integration = await loadIntegration(integrationId);
  const conn: CippConnection = {
    base_url: integration.base_url,
    client_id: integration.client_id,
    client_secret_encrypted: integration.client_secret_encrypted,
    tenant_id: integration.tenant_id,
    api_scope: integration.api_scope || (integration.client_id ? `api://${integration.client_id}/.default` : null),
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
  // The shared CIPP-SAM app's secret lives in the vault (AKV); the row carries
  // vault_ref + credential_version and no inline secret. When the deployment
  // has no graph-read vault ref configured there is nothing to point at, so
  // the connection write is skipped once (logged) and the tenant sync continues.
  let connectionWriteSkipped = false;

  for (const t of tenants) {
    const { domain, tenantId } = tenantFilterOf(t);
    if (onlyTenantId && tenantId !== onlyTenantId) continue;
    if (!domain && !tenantId) continue;
    const filterParam = domain || tenantId;
    const q = `tenantFilter=${encodeURIComponent(filterParam)}`;
    const orgId = tenantId ? orgByTenantId.get(tenantId) : undefined;

    // Refresh the tenant mapping (unmapped until a human pins an org).
    await db.execute(sql`INSERT INTO cipp_tenant_mappings
        (integration_id, partner_id, cipp_tenant_id, cipp_tenant_domain, cipp_tenant_name, org_id, last_seen_at, cipp_delegated_privilege_status, cipp_excluded)
      VALUES (${integrationId}, ${integration.partner_id}, ${tenantId}, ${domain || null}, ${String(t.displayName ?? t.tenantName ?? '') || null}, ${orgId ?? null}, now(), ${String(t.delegatedPrivilegeStatus ?? '') || null}, ${String(t.Excluded ?? '').toLowerCase() === 'yes'})
      ON CONFLICT (integration_id, cipp_tenant_id)
      DO UPDATE SET cipp_tenant_domain = EXCLUDED.cipp_tenant_domain, cipp_tenant_name = EXCLUDED.cipp_tenant_name, last_seen_at = now(),
        cipp_delegated_privilege_status = EXCLUDED.cipp_delegated_privilege_status, cipp_excluded = EXCLUDED.cipp_excluded`);

    // CIPP Entra App integration: when enabled and the mapping has an org,
    // populate m365_connections so the native Graph code can read from that
    // tenant. The row must satisfy m365_connections' contract.
    //
    // Two credential shapes, and the vault is NOT the only one. The shared
    // CIPP-SAM app's secret can live in the vault (AKV), in which case the row
    // carries vault_ref + credential_version and no inline secret. But the
    // integration already carries its own sealed Entra secret, and a deployment
    // with no vault ref configured would otherwise skip the write entirely and
    // leave graph read dark for every mapped org — which is what happened here.
    // So: vault ref when configured, otherwise the integration's own secret
    // sealed under auth_mode 'client-secret-legacy' (the stored-only mode that
    // exists for exactly this case), and only skip when there is neither.
    //
    // The inline branch must write profile/credential_domain 'legacy-direct',
    // not 'customer-graph-read': m365_connections_credential_location_check
    // only allows a non-null client_secret with a null vault_ref on the
    // legacy-direct profile, and every other reader of a raw secret
    // (m365DirectGraph, aiToolsM365, callerTarget) selects on that profile too.
    // Writing 'customer-graph-read' here made the insert fail the check and the
    // connection never landed.
    if (integration.entra_enabled && orgId && integration.entra_client_id) {
      const vaultRef = process.env.M365_CUSTOMER_GRAPH_READ_VAULT_REF?.trim() || '';
      const credentialVersion = process.env.M365_CUSTOMER_GRAPH_READ_CREDENTIAL_VERSION?.trim() || '';
      const inlineSecret = vaultRef || credentialVersion
        ? null
        : decryptCippSecret(integration.entra_client_secret_encrypted);

      // Side write, not part of the tenant's row sync. It runs outside the held
      // transaction so a failure here cannot abort it and leave the NEXT insert
      // reporting the abort instead of its own error — the customer_email_domains
      // comment below names the same trap, and this one cost the whole job.
      await runOutsideDbContext(() =>
        withSystemDbAccessContext(async () => {
          if (vaultRef && credentialVersion) {
            try {
              await db.execute(sql`INSERT INTO m365_connections
              (org_id, tenant_id, client_id, client_secret, profile, auth_mode, credential_domain, vault_ref, credential_version, status, created_at, updated_at)
            VALUES (${orgId}, ${tenantId}, ${integration.entra_client_id}, NULL, 'customer-graph-read', 'application-certificate', 'customer-graph-read', ${vaultRef}, ${credentialVersion}, 'active', now(), now())
            ON CONFLICT (org_id, profile)
            DO UPDATE SET tenant_id = EXCLUDED.tenant_id, client_id = EXCLUDED.client_id, vault_ref = EXCLUDED.vault_ref,
              credential_version = EXCLUDED.credential_version, status = 'active', updated_at = now()`);
            } catch (error) {
              // Never let the connection write kill the tenant's sync (domains,
              // contacts, MFA, groups, licenses, devices still land).
              console.error(`[cipp-sync] m365_connections upsert failed for org ${orgId}:`, error);
            }
          } else if (inlineSecret) {
            try {
              await db.execute(sql`INSERT INTO m365_connections
              (org_id, tenant_id, client_id, client_secret, profile, auth_mode, credential_domain, vault_ref, credential_version, status, created_at, updated_at)
            VALUES (${orgId}, ${tenantId}, ${integration.entra_client_id}, ${inlineSecret}, 'legacy-direct', 'client-secret-legacy', 'legacy-direct', NULL, NULL, 'active', now(), now())
            ON CONFLICT (org_id, profile)
            DO UPDATE SET tenant_id = EXCLUDED.tenant_id, client_id = EXCLUDED.client_id, client_secret = EXCLUDED.client_secret,
              auth_mode = EXCLUDED.auth_mode, status = 'active', updated_at = now()`);
            } catch (error) {
              console.error(`[cipp-sync] m365_connections upsert failed for org ${orgId}:`, error);
            }
          }
        }),
      );

      if (!vaultRef && !credentialVersion && !inlineSecret && !connectionWriteSkipped) {
        connectionWriteSkipped = true;
        console.warn('[cipp-sync] m365_connections not populated: no M365_CUSTOMER_GRAPH_READ_VAULT_REF / _CREDENTIAL_VERSION and no sealed Entra client secret on the integration');
      }
    }
    if (orgId) {
      // Org domains from ListTenants: default + initial domain + any listed domains.
      const domainSet = new Set<string>();
      if (domain) domainSet.add(domain.toLowerCase());
      const initial = String(t.initialDomainName ?? '').trim().toLowerCase();
      if (initial) domainSet.add(initial);
      const extra = t.domains;
      if (Array.isArray(extra)) {
        for (const d of extra) {
          const v = String(d ?? '').trim().toLowerCase();
          if (v && v !== 'partnertenan') domainSet.add(v);
        }
      } else if (typeof extra === 'string' && extra.trim()) {
        for (const part of extra.split(/[\s,]+/)) {
          const v = part.trim().toLowerCase();
          if (v && v !== 'partnertenan') domainSet.add(v);
        }
      }
      // Native domains: one row per domain in customer_email_domains (the
      // Settings -> Domains tab reads this table, not a column on organizations).
      await runOutsideDbContext(() =>
        withSystemDbAccessContext(async () => {
          for (const d of [...domainSet].sort()) {
            await db.execute(
              sql`INSERT INTO customer_email_domains (partner_id, org_id, domain, auto_create_contact, is_active, created_at, updated_at)
                VALUES (${integration.partner_id}, ${orgId}, ${d}, true, true, now(), now())
                ON CONFLICT (partner_id, domain) DO NOTHING`,
            );
            // auto_confirm_domains: the CIPP sync proves the domain through its
            // own backend, so the row lands verified (method 'cipp'). Another
            // org already holding the verification leaves it declared.
            if (integration.auto_confirm_domains) {
              try {
                await db.execute(
                  sql`UPDATE customer_email_domains
                    SET verified_at = now(), verified_method = 'cipp',
                        verified_evidence = jsonb_build_object('via', 'cipp', 'tenantId', ${tenantId}::text, 'integrationId', ${integrationId}::text),
                        last_checked_at = now(), last_passed_at = now(), last_check_status = 'pass', check_failures = 0, updated_at = now()
                    WHERE partner_id = ${integration.partner_id} AND domain = ${d} AND verified_at IS NULL
                      AND NOT EXISTS (SELECT 1 FROM customer_email_domains o
                        WHERE lower(o.domain) = lower(${d}) AND o.verified_at IS NOT NULL AND o.id <> customer_email_domains.id)`,
                );
              } catch (err) {
                // A concurrent verifier won the unique index; leave it declared.
                // Log rather than swallow silently — a swallowed error here aborts
                // the transaction and the NEXT domain's insert reports the abort,
                // masking this one (that cost hours on 2026-12-30).
                console.warn('[cipp-sync] domain auto-confirm update failed for', d, ':', String(err));
              }
            }
          }
        }),
      );
    }
    if (!orgId) continue;

    const mfaByUpn = new Map<string, Record<string, unknown>>();
    const mfaRows = await fetchCippList(conn, `/api/ListMFAUsers?${q}`, token);
    const adminUpns = new Set(
      mfaRows.filter((m) => m.IsAdmin === true || m.isAdmin === true).map((m) => String(m.UPN ?? m.upn ?? m.userPrincipalName ?? '').toLowerCase()),
    );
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

    if (integration.import_contacts && !(await hasDirectM365Connection(orgId))) {
      const userResult = await importUsersForTenant(integrationId, orgId, tenantId, q, conn, token, integration.user_import_filter, adminUpns, integration.auto_confirm_contacts, mfaByUpn);
      result.usersSeen += userResult.usersSeen;
      result.usersImported += userResult.usersImported;
    }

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
      await db.execute(sql`INSERT INTO cipp_licenses (integration_id, org_id, tenant_id, sku, sku_part_number, consumed, available)
        VALUES (${integrationId}, ${orgId}, ${tenantId}, ${String(l.sku ?? l.skuId ?? l.sku_id ?? '')}, ${l.skuPartNumber ? String(l.skuPartNumber) : null},
          ${typeof l.consumed === 'number' ? l.consumed : 0}, ${typeof l.available === 'number' ? l.available : 0})
        ON CONFLICT (org_id, tenant_id, sku) DO UPDATE SET sku_part_number = EXCLUDED.sku_part_number,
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
          cippDelegatedPrivilegeStatus: cippTenantMappings.cippDelegatedPrivilegeStatus,
          cippExcluded: cippTenantMappings.cippExcluded,
          orgId: cippTenantMappings.orgId,
          ignored: cippTenantMappings.ignored,
          source: cippTenantMappings.source,
          lastSeenAt: cippTenantMappings.lastSeenAt,
        })
        .from(cippTenantMappings)
        .where(sql`${cippTenantMappings.integrationId} = ${integrationId} AND ${cippTenantMappings.partnerId} = ${partnerId}`)
        .orderBy(asc(sql`LOWER(COALESCE(${cippTenantMappings.cippTenantName}, ${cippTenantMappings.cippTenantDomain}, ${cippTenantMappings.cippTenantId}))`), asc(cippTenantMappings.cippTenantId)),
    ),
  );
}
