/**
 * EDR W05.1 (#8169): one live mapping per vendor tenant, against real Postgres.
 *
 * Two connections of one partner can both reach the same vendor tenant (a
 * partner key and that customer's own key). Each has its own `edr_tenants` row,
 * so without the guard the two rows could be mapped to two different orgs and
 * one customer's endpoints and detections would show under another customer.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { edrConnections, edrTenants, organizations } from '../../db/schema';
import { autoMapEdrTenants, listNameSuggestions, remapEdrTenant } from '../../services/edrProviders/mapping';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type MappingRow = { org_id: string | null; mapping_source: string | null };

const mappingOf = async (tenantId: string): Promise<MappingRow> => {
  const rows = (await getTestDb().execute(sql`
    SELECT org_id, mapping_source FROM edr_tenants WHERE id = ${tenantId}::uuid
  `)) as unknown as MappingRow[];
  return rows[0]!;
};

const newPartner = () => withSystemDbAccessContext(async () => {
  const partner = await createPartner();
  const orgX = await createOrganization({ partnerId: partner.id });
  const orgY = await createOrganization({ partnerId: partner.id });
  return { partnerId: partner.id, orgX: orgX.id, orgY: orgY.id };
});

const addConnection = (partnerId: string, name: string, o: { provider?: string; isActive?: boolean } = {}) =>
  withSystemDbAccessContext(async () => {
    const provider = o.provider ?? 'bitdefender';
    const [row] = await db.insert(edrConnections).values({
      partnerId,
      provider,
      name: `${name} ${randomUUID().slice(0, 6)}`,
      credentialsEncrypted: 'enc:test',
      vendorRootId: 'root-1',
      vendorRootType: 'partner',
      isActive: o.isActive ?? true,
    }).returning({ id: edrConnections.id, name: edrConnections.name });
    return { id: row!.id, name: row!.name, partnerId, provider };
  });

const addTenant = (
  connection: { id: string; partnerId: string },
  vendorTenantId: string,
  o: { vendorTenantName?: string; vendorExternalCode?: string } = {},
) => withSystemDbAccessContext(async () => {
  const [row] = await db.insert(edrTenants).values({
    connectionId: connection.id,
    partnerId: connection.partnerId,
    vendorTenantId,
    vendorTenantName: o.vendorTenantName ?? 'Example Customer',
    vendorTenantType: 'company',
    vendorExternalCode: o.vendorExternalCode ?? null,
  }).returning({ id: edrTenants.id });
  return row!.id;
});

/** One mapping in its own transaction on its own pool connection, as the route runs it. */
const map = (partnerId: string, tenantId: string, orgId: string | null) =>
  withSystemDbAccessContext(() => remapEdrTenant(db as never, { partnerId, userId: null }, tenantId, orgId));

/** Partner P with connections A and B that both list vendor tenant V. */
async function seedShared() {
  const p = await newPartner();
  const a = await addConnection(p.partnerId, 'Partner key');
  const b = await addConnection(p.partnerId, 'Customer key');
  const vendorTenantId = `company-${randomUUID()}`;
  return { ...p, a, b, vendorTenantId, tenantA: await addTenant(a, vendorTenantId), tenantB: await addTenant(b, vendorTenantId) };
}

describe('one live mapping per vendor tenant', () => {
  runDb('(a) the second connection is refused whatever org it targets, and nothing is written', async () => {
    const fx = await seedShared();
    await map(fx.partnerId, fx.tenantA, fx.orgX);

    for (const target of [fx.orgY, fx.orgX]) {
      await expect(map(fx.partnerId, fx.tenantB, target)).rejects.toMatchObject({
        code: 'tenant_mapped_elsewhere',
        other: { tenantId: fx.tenantA, connectionId: fx.a.id, connectionName: fx.a.name },
      });
      expect(await mappingOf(fx.tenantB)).toEqual({ org_id: null, mapping_source: null });
    }
    // The holder itself is not blocked by its own mapping: confirm and remap both work.
    await map(fx.partnerId, fx.tenantA, fx.orgX);
    await map(fx.partnerId, fx.tenantA, fx.orgY);
    expect(await mappingOf(fx.tenantA)).toEqual({ org_id: fx.orgY, mapping_source: 'manual' });
  });

  runDb('(a2) under a partner request context the guard sees the holder, even one mapped to an org the caller cannot see', async () => {
    const fx = await seedShared();
    await map(fx.partnerId, fx.tenantA, fx.orgX);
    const partnerContext: DbAccessContext = {
      scope: 'partner',
      orgId: null,
      // orgX, where the holder is mapped, is out of reach (an inactive org, say).
      accessibleOrgIds: [fx.orgY],
      accessiblePartnerIds: [fx.partnerId],
      userId: null,
    };
    await expect(withDbAccessContext(partnerContext, () =>
      remapEdrTenant(db as never, { partnerId: fx.partnerId, userId: null }, fx.tenantB, fx.orgY),
    )).rejects.toMatchObject({ code: 'tenant_mapped_elsewhere' });
  });

  runDb('(b) unmapping the first connection frees the vendor tenant; unmapping is never refused', async () => {
    const fx = await seedShared();
    await map(fx.partnerId, fx.tenantA, fx.orgX);
    await map(fx.partnerId, fx.tenantB, null);
    expect(await mappingOf(fx.tenantB)).toEqual({ org_id: null, mapping_source: 'manual_unmapped' });

    await map(fx.partnerId, fx.tenantA, null);
    await map(fx.partnerId, fx.tenantB, fx.orgY);
    expect(await mappingOf(fx.tenantB)).toEqual({ org_id: fx.orgY, mapping_source: 'manual' });
  });

  runDb('(c) two concurrent mappings through two connections: exactly one commits', async () => {
    // Repeated: without the lock both checks can pass before either commits, but not on every run.
    for (let round = 0; round < 5; round += 1) {
      const fx = await seedShared();
      const settled = await Promise.allSettled([
        map(fx.partnerId, fx.tenantA, fx.orgX),
        map(fx.partnerId, fx.tenantB, fx.orgY),
      ]);
      const refused = settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected');
      expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect(refused[0]!.reason).toMatchObject({ code: 'tenant_mapped_elsewhere' });
      const mapped = [await mappingOf(fx.tenantA), await mappingOf(fx.tenantB)].filter((r) => r.org_id !== null);
      expect(mapped).toHaveLength(1);
    }
  });

  runDb('(c2) the second mapping waits for an OPEN first one, then sees it (the lock, not luck)', async () => {
    const fx = await seedShared();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let written!: () => void;
    const firstWritten = new Promise<void>((resolve) => { written = resolve; });

    const first = withSystemDbAccessContext(async () => {
      await remapEdrTenant(db as never, { partnerId: fx.partnerId, userId: null }, fx.tenantA, fx.orgX);
      written();
      await gate; // the mapping is written but NOT committed
    });
    await firstWritten;

    let secondSettled = false;
    const second = map(fx.partnerId, fx.tenantB, fx.orgY)
      .then(() => 'mapped' as const, (error: { code?: string }) => error.code ?? 'other')
      .finally(() => { secondSettled = true; });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(secondSettled).toBe(false);
    } finally {
      release();
    }
    await first;
    expect(await second).toBe('tenant_mapped_elsewhere');
    expect((await mappingOf(fx.tenantB)).org_id).toBeNull();
  });

  runDb('(d) auto-map: the vendor tenant is mapped once; the other connection reports it as skipped', async () => {
    const p = await newPartner();
    const a = await addConnection(p.partnerId, 'Partner key');
    const b = await addConnection(p.partnerId, 'Customer key');
    const shared = `company-${randomUUID()}`;
    const tenantA = await addTenant(a, shared, { vendorExternalCode: p.orgX });
    const tenantB = await addTenant(b, shared, { vendorExternalCode: p.orgX });
    // B also lists a tenant nobody else has: a claimed decision must not cost it its mapping.
    const ownB = await addTenant(b, `company-${randomUUID()}`, { vendorExternalCode: p.orgY });
    const autoMap = (conn: typeof a) => withSystemDbAccessContext(() => autoMapEdrTenants(db as never, conn));

    expect(await autoMap(a)).toMatchObject({ mapped: 1, skippedClaimed: 0 });
    expect(await autoMap(b)).toMatchObject({ mapped: 1, skippedClaimed: 1 });
    expect(await mappingOf(tenantA)).toEqual({ org_id: p.orgX, mapping_source: 'auto_external_code' });
    // Left undecided, so it auto-maps once the other connection lets go.
    expect(await mappingOf(tenantB)).toEqual({ org_id: null, mapping_source: null });
    expect(await mappingOf(ownB)).toEqual({ org_id: p.orgY, mapping_source: 'auto_external_code' });
  });

  runDb('(d1b) a taken vendor tenant does not hold its org back from the connection\'s other tenant', async () => {
    const p = await newPartner();
    const a = await addConnection(p.partnerId, 'Partner key');
    const b = await addConnection(p.partnerId, 'Customer key');
    const shared = `company-${randomUUID()}`;
    await map(p.partnerId, await addTenant(a, shared), p.orgY);
    const taken = await addTenant(b, shared, { vendorExternalCode: p.orgX });
    const other = await addTenant(b, `company-${randomUUID()}`, { vendorExternalCode: p.orgX });
    expect(await withSystemDbAccessContext(() => autoMapEdrTenants(db as never, b))).toMatchObject({ mapped: 1, skippedClaimed: 1 });
    expect((await mappingOf(taken)).org_id).toBeNull();
    expect((await mappingOf(other)).org_id).toBe(p.orgX);
  });

  runDb('(d2) two concurrent auto-maps over the same tenants in opposite order: no deadlock, each mapped once', async () => {
    for (let round = 0; round < 5; round += 1) {
      const p = await newPartner();
      const a = await addConnection(p.partnerId, 'Partner key');
      const b = await addConnection(p.partnerId, 'Customer key');
      const [v1, v2] = [`company-${randomUUID()}`, `company-${randomUUID()}`];
      const ids = [
        await addTenant(a, v1!, { vendorExternalCode: p.orgX }),
        await addTenant(a, v2!, { vendorExternalCode: p.orgY }),
        await addTenant(b, v2!, { vendorExternalCode: p.orgY }),
        await addTenant(b, v1!, { vendorExternalCode: p.orgX }),
      ];
      const [ra, rb] = await Promise.all([a, b].map((conn) =>
        withSystemDbAccessContext(() => autoMapEdrTenants(db as never, conn))));
      expect(ra!.mapped + rb!.mapped).toBe(2);
      expect(ra!.skippedClaimed + rb!.skippedClaimed).toBe(2);
      const mapped = (await Promise.all(ids.map(mappingOf))).filter((r) => r.org_id !== null);
      expect(mapped).toHaveLength(2);
    }
  });

  runDb('(d3) a name suggestion is not offered while another connection maps the tenant, and comes back when it lets go', async () => {
    const p = await newPartner();
    const a = await addConnection(p.partnerId, 'Partner key');
    const b = await addConnection(p.partnerId, 'Customer key');
    const [org] = await withSystemDbAccessContext(() =>
      db.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, p.orgX)));
    const shared = `company-${randomUUID()}`;
    const tenantA = await addTenant(a, shared, { vendorTenantName: org!.name });
    const tenantB = await addTenant(b, shared, { vendorTenantName: org!.name });
    // As the page asks: under the partner's request context.
    const suggestions = () => withDbAccessContext(
      { scope: 'partner', orgId: null, accessibleOrgIds: [p.orgX, p.orgY], accessiblePartnerIds: [p.partnerId], userId: null },
      () => listNameSuggestions(db as never, b.id),
    );

    expect(await suggestions()).toEqual([{ tenantId: tenantB, orgId: p.orgX }]);
    await map(p.partnerId, tenantA, p.orgY);
    expect(await suggestions()).toEqual([]); // Apply would answer 409
    await map(p.partnerId, tenantA, null);
    expect(await suggestions()).toEqual([{ tenantId: tenantB, orgId: p.orgX }]);
  });

  runDb('(e) another partner, or another vendor, with the same vendor id maps freely', async () => {
    const fx = await seedShared();
    await map(fx.partnerId, fx.tenantA, fx.orgX);

    const q = await newPartner();
    const qTenant = await addTenant(await addConnection(q.partnerId, 'Other partner'), fx.vendorTenantId);
    await map(q.partnerId, qTenant, q.orgX);
    expect((await mappingOf(qTenant)).org_id).toBe(q.orgX);

    const emsisoft = await addConnection(fx.partnerId, 'Other vendor', { provider: 'emsisoft' });
    const otherVendor = await addTenant(emsisoft, fx.vendorTenantId);
    await map(fx.partnerId, otherVendor, fx.orgY);
    expect((await mappingOf(otherVendor)).org_id).toBe(fx.orgY);
  });

  runDb('(f) a mapping held by a disabled connection or a vanished vendor tenant still blocks', async () => {
    const disabled = await seedShared();
    await map(disabled.partnerId, disabled.tenantA, disabled.orgX);
    await getTestDb().execute(sql`UPDATE edr_connections SET is_active = false WHERE id = ${disabled.a.id}::uuid`);
    await expect(map(disabled.partnerId, disabled.tenantB, disabled.orgY)).rejects.toMatchObject({ code: 'tenant_mapped_elsewhere' });

    const gone = await seedShared();
    await map(gone.partnerId, gone.tenantA, gone.orgX);
    await getTestDb().execute(sql`UPDATE edr_tenants SET vendor_missing_since = now() WHERE id = ${gone.tenantA}::uuid`);
    await expect(map(gone.partnerId, gone.tenantB, gone.orgY)).rejects.toMatchObject({ code: 'tenant_mapped_elsewhere' });
  });
});
