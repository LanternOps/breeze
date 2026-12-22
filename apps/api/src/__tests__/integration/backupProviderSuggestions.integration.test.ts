import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';

// The accept path queues a follow-up sync after the write. The queue is not
// what these tests are about, so it is stubbed; everything else is real.
vi.mock('../../jobs/backupProviderSync', () => ({
  enqueueBackupProviderSync: vi.fn(async () => 'job-test'),
}));

import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { backupProviderConnections, backupProviderCustomers } from '../../db/schema';
import { createOrganization, createPartner, createUser } from './db-utils';
import { loadMappableOrgs } from '../../services/mappableOrgs';
import { buildBackupCustomerSuggestions } from '../../services/backupProviders/customerSuggestions';
import { AcceptSuggestionError, acceptCustomerSuggestions } from '../../services/backupProviders/mapping';

const runDb = it.runIf(!!process.env.DATABASE_URL);

/**
 * Partner A: a connection, orgs "Acme Inc", "Globex LLC", "Globex Corp", and
 * unmapped customers "ACME", "Globex", "Initech". Partner B: an org named
 * exactly "Initech". Each test seeds fresh partners, so the matcher (which
 * only ever sees one partner's orgs) never sees another test's rows.
 */
async function seed() {
  return withSystemDbAccessContext(async () => {
    const partnerA = await createPartner();
    const partnerB = await createPartner();
    const acme = await createOrganization({ partnerId: partnerA.id, name: 'Acme Inc' });
    const globexLlc = await createOrganization({ partnerId: partnerA.id, name: 'Globex LLC' });
    const globexCorp = await createOrganization({ partnerId: partnerA.id, name: 'Globex Corp' });
    const initechB = await createOrganization({ partnerId: partnerB.id, name: 'Initech' });
    const user = await createUser({
      partnerId: partnerA.id,
      orgId: acme.id,
      email: `bp-suggest-${randomUUID()}@example.com`,
    });

    const [connection] = await db.insert(backupProviderConnections).values({
      partnerId: partnerA.id,
      provider: 'dropsuite',
      name: 'Dropsuite A',
      credentialsEncrypted: 'enc:test',
      vendorRootId: '1000',
      vendorRootName: 'Root',
    }).returning({ id: backupProviderConnections.id });

    const insertCustomer = async (vendorCustomerName: string) => {
      const [row] = await db.insert(backupProviderCustomers).values({
        connectionId: connection!.id,
        partnerId: partnerA.id,
        vendorCustomerId: `vc-${randomUUID().slice(0, 8)}`,
        vendorCustomerName,
      }).returning({ id: backupProviderCustomers.id });
      return row!.id;
    };

    const customers = {
      acme: await insertCustomer('ACME'),
      globex: await insertCustomer('Globex'),
      initech: await insertCustomer('Initech'),
    };

    const partnerAContext: DbAccessContext = {
      scope: 'partner',
      orgId: null,
      accessibleOrgIds: [acme.id, globexLlc.id, globexCorp.id],
      accessiblePartnerIds: [partnerA.id],
      userId: user.id,
    };

    return {
      partnerA, partnerB, acme, globexLlc, globexCorp, initechB,
      connectionId: connection!.id, customers, partnerAContext,
    };
  });
}

type Fixture = Awaited<ReturnType<typeof seed>>;

async function suggestionsFor(f: Fixture) {
  return withDbAccessContext(f.partnerAContext, async () => {
    const rows = await db
      .select({
        id: backupProviderCustomers.id,
        vendorCustomerName: backupProviderCustomers.vendorCustomerName,
        vendorExternalCode: backupProviderCustomers.vendorExternalCode,
        orgId: backupProviderCustomers.orgId,
        mappingSource: backupProviderCustomers.mappingSource,
      })
      .from(backupProviderCustomers)
      .where(eq(backupProviderCustomers.connectionId, f.connectionId));
    return buildBackupCustomerSuggestions(rows, await loadMappableOrgs(db, f.partnerA.id));
  });
}

async function accept(f: Fixture, items: Array<{ customerId: string; orgId: string }>) {
  return withDbAccessContext(f.partnerAContext, () =>
    acceptCustomerSuggestions({ connectionId: f.connectionId, partnerId: f.partnerA.id, items }));
}

async function refusal(f: Fixture, items: Array<{ customerId: string; orgId: string }>): Promise<string> {
  try {
    await accept(f, items);
  } catch (error) {
    if (error instanceof AcceptSuggestionError) return error.code;
    throw error;
  }
  return 'ACCEPTED';
}

async function customerRow(id: string) {
  const [row] = await withSystemDbAccessContext(() => db
    .select({ orgId: backupProviderCustomers.orgId, mappingSource: backupProviderCustomers.mappingSource })
    .from(backupProviderCustomers)
    .where(eq(backupProviderCustomers.id, id)));
  return row;
}

describe('backup provider customer suggestions (#12933)', () => {
  runDb('never suggests another partner’s org, even on an exact name', async () => {
    const f = await seed();
    const suggestions = await suggestionsFor(f);
    expect(suggestions.has(f.customers.initech)).toBe(false);
    for (const s of suggestions.values()) {
      const orgIds = s.status === 'ambiguous' ? s.candidates.map((c) => c.orgId) : [s.orgId];
      expect(orgIds).not.toContain(f.initechB.id);
    }
    // Asking for partner B's orgs from partner A's context returns nothing:
    // forced RLS is the floor under the loader's partner filter.
    const leaked = await withDbAccessContext(f.partnerAContext, () => loadMappableOrgs(db, f.partnerB.id));
    expect(leaked).toEqual([]);
  });

  runDb('refuses to accept an org outside the connection’s partner and writes nothing', async () => {
    const f = await seed();
    expect(await refusal(f, [{ customerId: f.customers.initech, orgId: f.initechB.id }])).toBe('NOT_SUGGESTED');
    expect(await customerRow(f.customers.initech)).toEqual({ orgId: null, mappingSource: null });
  });

  runDb('offers no auto-selected org when two orgs match, and refuses to accept either', async () => {
    const f = await seed();
    const s = (await suggestionsFor(f)).get(f.customers.globex);
    expect(s?.status).toBe('ambiguous');
    expect(s).not.toHaveProperty('orgId');
    expect(await refusal(f, [{ customerId: f.customers.globex, orgId: f.globexLlc.id }])).toBe('NOT_SUGGESTED');
    expect(await refusal(f, [{ customerId: f.customers.globex, orgId: f.globexCorp.id }])).toBe('NOT_SUGGESTED');
    expect(await customerRow(f.customers.globex)).toEqual({ orgId: null, mappingSource: null });
  });

  runDb('maps a suggested match as a manual mapping, then refuses the customer as already mapped', async () => {
    const f = await seed();
    expect((await suggestionsFor(f)).get(f.customers.acme)).toMatchObject({ status: 'match', orgId: f.acme.id });

    const result = await accept(f, [{ customerId: f.customers.acme, orgId: f.acme.id }]);
    expect(result.accepted).toEqual([
      { customerId: f.customers.acme, orgId: f.acme.id, matchTier: 'normalized', matchKey: 'acme' },
    ]);
    expect(await customerRow(f.customers.acme)).toEqual({ orgId: f.acme.id, mappingSource: 'manual' });

    // A replay, or a second tab, can never move a mapped customer.
    expect(await refusal(f, [{ customerId: f.customers.acme, orgId: f.acme.id }])).toBe('ALREADY_MAPPED');
  });

  runDb('refuses both customers when two of them reach one org (contested)', async () => {
    const f = await seed();
    const [second] = await withSystemDbAccessContext(() => db.insert(backupProviderCustomers).values({
      connectionId: f.connectionId,
      partnerId: f.partnerA.id,
      vendorCustomerId: `vc-${randomUUID().slice(0, 8)}`,
      vendorCustomerName: 'Acme Inc.',
    }).returning({ id: backupProviderCustomers.id }));
    const suggestions = await suggestionsFor(f);
    expect(suggestions.get(f.customers.acme)?.status).toBe('contested');
    expect(suggestions.get(second!.id)?.status).toBe('contested');
    expect(await refusal(f, [{ customerId: f.customers.acme, orgId: f.acme.id }])).toBe('NOT_SUGGESTED');
    expect(await refusal(f, [{ customerId: second!.id, orgId: f.acme.id }])).toBe('NOT_SUGGESTED');
  });

  runDb('refuses a customer someone chose to keep unmapped', async () => {
    const f = await seed();
    await withSystemDbAccessContext(() => db.update(backupProviderCustomers)
      .set({ mappingSource: 'manual_unmapped' })
      .where(eq(backupProviderCustomers.id, f.customers.acme)));
    expect((await suggestionsFor(f)).has(f.customers.acme)).toBe(false);
    expect(await refusal(f, [{ customerId: f.customers.acme, orgId: f.acme.id }])).toBe('NOT_SUGGESTED');
    expect(await customerRow(f.customers.acme)).toEqual({ orgId: null, mappingSource: 'manual_unmapped' });
  });

  runDb('refuses the whole batch when one item is not a current suggestion', async () => {
    const f = await seed();
    expect(await refusal(f, [
      { customerId: f.customers.acme, orgId: f.acme.id },
      { customerId: f.customers.globex, orgId: f.globexLlc.id },
    ])).toBe('NOT_SUGGESTED');
    // The valid item was not written either.
    expect(await customerRow(f.customers.acme)).toEqual({ orgId: null, mappingSource: null });
  });
});
