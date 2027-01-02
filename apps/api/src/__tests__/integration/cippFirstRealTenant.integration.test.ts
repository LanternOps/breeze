/**
 * CIPP first real tenant mapping + one end-to-end sync proof.
 *
 * Proves the flow the client mapper depends on:
 *   1. A first sync discovers the tenant (unmapped row, org_id NULL).
 *   2. Mapping the tenant to a Breeze org, then a second sync, imports
 *      that tenant's groups / licenses / devices / MFA / users into the
 *      org — and the mapping survives the re-sync instead of being reset.
 *   3. A second sync is idempotent: every deep table's ON CONFLICT
 *      upsert now has a unique index to infer against (this is what the
 *      2027-03-03-120100 migration adds; before it, every row in
 *      cipp_groups / cipp_licenses / cipp_devices / cipp_mfa errored).
 *   4. One org, one CIPP tenant: a second tenant claiming the same org
 *      is refused, and the bulk mapper refuses duplicate orgs.
 *
 * The CIPP API is stubbed at `fetch`: token endpoint first, then the
 * per-tenant list endpoints keyed by `tenantFilter`.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { sql } from 'drizzle-orm';
import { getTestDb } from './setup';
import { partners, organizations } from '../../db/schema';
import { cippIntegrations } from '../../db/schema/cipp';
import { encryptCippSecret } from '../../services/cippClient';
import { mapCippTenant, mapCippTenantsBulk, CippMapRefusedError } from '../../services/cippCompanyMapping';
import { syncCippIntegration } from '../../services/cippSyncService';

const TENANT_ACME = '11111111-1111-1111-1111-111111111111';
const TENANT_GLOBEX = '22222222-2222-2222-2222-222222222222';
const TENANT_DUPE = '33333333-3333-3333-3333-333333333333';

const originalFetch = globalThis.fetch;

function cippResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

/**
 * Seed fresh fixtures for ONE test. The harness `beforeEach` in setup.ts
 * TRUNCATEs partners/organizations (CASCADE) before every test, so
 * fixtures inserted in `beforeAll` would be gone before the first test
 * runs. Seed inside each test instead.
 */
async function seed(): Promise<{ partnerId: string; orgAcmeId: string; orgGlobexId: string; integrationId: string }> {
  const tdb = getTestDb();
  const sfx = `${Date.now()}-${Math.floor(performance.now())}-${Math.random().toString(36).slice(2, 8)}`;
  const [partner] = await tdb
    .insert(partners)
    .values({ name: 'CIPP Proof Partner', slug: `cipp-proof-${sfx}`, type: 'msp', plan: 'pro', status: 'active' })
    .returning({ id: partners.id });
  const partnerId = partner!.id;

  const [orgAcme] = await tdb
    .insert(organizations)
    .values({ currencyCode: 'USD', partnerId, name: 'Acme Manufacturing', slug: `acme-${sfx}`, type: 'customer', status: 'active' })
    .returning({ id: organizations.id });
  const orgAcmeId = orgAcme!.id;
  const [orgGlobex] = await tdb
    .insert(organizations)
    .values({ currencyCode: 'USD', partnerId, name: 'Globex', slug: `globex-${sfx}`, type: 'customer', status: 'active' })
    .returning({ id: organizations.id });
  const orgGlobexId = orgGlobex!.id;

  const [integration] = await tdb
    .insert(cippIntegrations)
    .values({
      partnerId,
      name: 'CIPP',
      baseUrl: 'https://cipp.example',
      clientId: 'test-client-id',
      clientSecretEncrypted: encryptCippSecret('test-client-secret')!,
      tenantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      apiScope: 'https://graph.microsoft.com/.default',
      syncIntervalMinutes: 60,
      userImportFilter: { preset: 'active-enabled-licensed' },
      isActive: true,
    })
    .returning({ id: cippIntegrations.id });
  return { partnerId, orgAcmeId, orgGlobexId, integrationId: integration!.id };
}

beforeAll(async () => {
  globalThis.fetch = (async (input: unknown, init?: Record<string, unknown>) => {
    const url = String(input);
    if (url.includes('/oauth2/v2.0/token')) {
      return cippResponse({ access_token: 'test-token', expires_in: 3600 });
    }
    if (url.includes('/api/ListTenants')) {
      return cippResponse([
        { customerId: TENANT_ACME, defaultDomainName: 'acme.onmicrosoft.com', displayName: 'Acme' },
        { customerId: TENANT_GLOBEX, defaultDomainName: 'globex.onmicrosoft.com', displayName: 'Globex' },
      ]);
    }
    if (url.includes('/api/ListMFAUsers')) {
      return cippResponse([
        { UPN: 'ada@acme.onmicrosoft.com', DisplayName: 'Ada Lovelace', MFARegistration: true, IsAdmin: true, MFAMethods: ['push'] },
      ]);
    }
    if (url.includes('/api/ListUsers')) {
      return cippResponse([
        {
          id: 'user-1',
          userPrincipalName: 'ada@acme.onmicrosoft.com',
          mail: 'ada@acme.onmicrosoft.com',
          givenName: 'Ada',
          surname: 'Lovelace',
          userType: 'Member',
          accountEnabled: true,
          assignedLicenses: ['sku-1'],
        },
      ]);
    }
    if (url.includes('/api/ListGroups')) {
      return cippResponse([{ id: 'group-1', displayName: 'Acme Staff', groupTypes: ['Unified'] }]);
    }
    if (url.includes('/api/ListLicenses')) {
      return cippResponse([{ sku: 'sku-1', skuPartNumber: 'acme-plan', consumed: 3, available: 2 }]);
    }
    if (url.includes('/api/ListDevices')) {
      return cippResponse([{ id: 'device-1', displayName: 'ACME-LAPTOP-1' }]);
    }
    return cippResponse([]);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

describe('CIPP first real tenant mapping + end-to-end sync', () => {
  it('discovers, maps, then syncs one tenant into its org, idempotently', async () => {
    const { partnerId, orgAcmeId, orgGlobexId, integrationId } = await seed();
    const first = await syncCippIntegration(integrationId);
    expect(first.tenantsSeen).toBe(2);
    expect(first.groups).toBe(0);
    expect(first.licenses).toBe(0);

    const discovered = await getTestDb().execute(
      sql`SELECT cipp_tenant_id, org_id, cipp_tenant_domain FROM cipp_tenant_mappings WHERE integration_id = ${integrationId} AND cipp_tenant_id = ${TENANT_ACME}`,
    );
    const row = (discovered as unknown as Array<Record<string, unknown>>)[0]!;
    expect(row.cipp_tenant_domain).toBe('acme.onmicrosoft.com');
    expect(row.org_id).toBeNull();

    // The first real mapping: org -> CIPP tenant.
    const mapped = await mapCippTenant(integrationId, partnerId, TENANT_ACME, orgAcmeId, false);
    expect(mapped).toEqual({ cippTenantId: TENANT_ACME, orgId: orgAcmeId, ignored: false });

    // Refuse a second tenant claiming the same org (one org, one tenant).
    await expect(mapCippTenant(integrationId, partnerId, TENANT_GLOBEX, orgAcmeId, false)).rejects.toBeInstanceOf(CippMapRefusedError);
    // Refuse an org from the wrong partner.
    await expect(mapCippTenant(integrationId, '00000000-0000-0000-0000-000000000000', TENANT_ACME, orgAcmeId, false)).rejects.toBeInstanceOf(CippMapRefusedError);

    const second = await syncCippIntegration(integrationId);
    expect(second.groups).toBe(1);
    expect(second.licenses).toBe(1);
    expect(second.devices).toBe(1);
    expect(second.mfa).toBe(1);
    expect(second.usersImported).toBe(1);

    const afterSecond = await getTestDb().execute(
      sql`SELECT org_id FROM cipp_tenant_mappings WHERE integration_id = ${integrationId} AND cipp_tenant_id = ${TENANT_ACME}`,
    );
    expect((afterSecond as unknown as Array<Record<string, unknown>>)[0]!.org_id).toBe(orgAcmeId);

    // Idempotency: a third sync updates in place, not duplicates.
    const third = await syncCippIntegration(integrationId);
    expect(third.groups).toBe(1);
    const groups = await getTestDb().execute(sql`SELECT count(*)::int AS n FROM cipp_groups WHERE org_id = ${orgAcmeId}`);
    expect((groups as unknown as Array<Record<string, unknown>>)[0]!.n).toBe(1);
    const licenses = await getTestDb().execute(sql`SELECT count(*)::int AS n FROM cipp_licenses WHERE org_id = ${orgAcmeId}`);
    expect((licenses as unknown as Array<Record<string, unknown>>)[0]!.n).toBe(1);
  });

  it('maps a batch of tenants, refusing duplicate orgs', async () => {
    const { partnerId, orgGlobexId, integrationId } = await seed();
    // Discover the tenants first — mapCippTenant needs a discovered row.
    await syncCippIntegration(integrationId);
    const results = await mapCippTenantsBulk({
      integrationId,
      partnerId,
      items: [{ cippTenantId: TENANT_GLOBEX, orgId: orgGlobexId }],
    });
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({ cippTenantId: TENANT_GLOBEX, orgId: orgGlobexId, ignored: false });

    await expect(
      mapCippTenantsBulk({
        integrationId,
        partnerId,
        items: [
          { cippTenantId: TENANT_GLOBEX, orgId: orgGlobexId },
          { cippTenantId: TENANT_DUPE, orgId: orgGlobexId },
        ],
      }),
    ).rejects.toBeInstanceOf(CippMapRefusedError);
  });
});
