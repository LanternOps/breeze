/**
 * What GET /invoices/:id says beside the invoice itself, over the real route,
 * real Postgres and the unprivileged app role.
 */
import './setup';
import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';

const who = vi.hoisted(() => ({ auth: null as unknown }));
vi.mock('../../middleware/auth', async (original) => ({
  ...await original<object>(),
  requireScope: () => async (_c: unknown, next: () => Promise<void>) => next(),
  requirePermission: () => async (_c: unknown, next: () => Promise<void>) => next(),
}));

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { accountingConnections, accountingEntityMappings } from '../../db/schema';
import { dbAccessContextFromAuth, type AuthContext } from '../../middleware/auth';
import { invoiceCrudRoutes } from '../../routes/invoices/invoices';
import { createManualInvoice } from '../../services/invoiceService';
import { seedGateOrg, type GateOrgFixture } from './multiCurrencyWave6GateFixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const sys = <T,>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);
const authOf = (f: GateOrgFixture) => ({
  user: { id: f.userId, email: 't@example.com', name: 'T' }, scope: 'partner', partnerId: f.partnerId, orgId: null,
  accessibleOrgIds: [f.orgId], orgCondition: () => undefined, canAccessOrg: (id: string) => id === f.orgId,
}) as unknown as AuthContext;
const app = new Hono();
app.use('*', async (c, next) => {
  c.set('auth' as never, who.auth as never);
  c.set('permissions' as never, { permissions: [{ resource: '*', action: '*' }] } as never);
  await withDbAccessContext(dbAccessContextFromAuth(who.auth as AuthContext), next);
});
app.route('/', invoiceCrudRoutes);

async function draft() {
  const f = await seedGateOrg('USD');
  who.auth = authOf(f);
  const inv = await sys(() => createManualInvoice({ orgId: f.orgId }, f.actor));
  return { f, id: inv.id };
}

describe('GET /invoices/:id', () => {
  runDb('says whether the invoice is in a connected accounting', async () => {
    const { f, id } = await draft();
    const [conn] = await sys(() => db.insert(accountingConnections).values({ partnerId: f.partnerId, provider: 'quickbooks', status: 'connected' } as never).returning());
    const [map] = await sys(() => db.insert(accountingEntityMappings).values({
      integrationId: conn!.id, partnerId: f.partnerId, breezeEntityType: 'invoice', breezeEntityId: id, remoteEntityType: 'Invoice', syncStatus: 'pending',
    } as never).returning());
    const inBooks = async () => (await (await app.request(`/${id}`)).json()).data.accountingSync?.inBooks;
    expect(await inBooks()).toBe(false);
    await sys(() => db.update(accountingEntityMappings).set({ remoteEntityId: '77', syncStatus: 'synced', lastSyncedAt: new Date() }).where(eq(accountingEntityMappings.id, map!.id)));
    expect(await inBooks()).toBe(true);
    await sys(() => db.update(accountingConnections).set({ status: 'disconnected' }).where(eq(accountingConnections.id, conn!.id)));
    expect(await inBooks()).toBe(false);
  });
});
