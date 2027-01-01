/**
 * Pax8 is disconnected and connected again, through the real routes on real
 * PostgreSQL as the unprivileged role: what is erased, what stays, what an
 * order on its way does to it, and what a sync that was running leaves behind.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/pax8Disconnect.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import {
  auditLogs,
  contractLines,
  contracts,
  pax8CompanyMappings,
  pax8ContractLineLinks,
  pax8Integrations,
  pax8OrderLines,
  pax8Orders,
  pax8SubscriptionSnapshots,
} from '../../db/schema';
import { processPax8SyncIntegration } from '../../jobs/pax8SyncWorker';
import { pax8Routes } from '../../routes/pax8';
import { pax8OrderRoutes } from '../../routes/pax8Orders';
import { createAccessToken } from '../../services/jwt';
import { createPax8OrderSubmitService } from '../../services/pax8OrderSubmit';
import { pax8OrderSubmitRepository } from '../../services/pax8OrderSubmitRepository';
import { syncPax8Integration } from '../../services/pax8SyncService';
import { encryptSecret } from '../../services/secretCrypto';
import { createOrganization, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const queue = vi.hoisted(() => ({ enqueue: vi.fn(async () => 'job-1') }));
vi.mock('../../jobs/pax8SyncWorker', async (original) => ({
  ...await original<typeof import('../../jobs/pax8SyncWorker')>(),
  enqueuePax8Sync: queue.enqueue,
}));

const runDb = it.runIf(!!process.env.DATABASE_URL);
const DISCONNECT = '/pax8/integration/disconnect';

const READY_COMPANY_METADATA = {
  contacts: [{ types: [
    { type: 'Admin', primary: true },
    { type: 'Billing', primary: true },
    { type: 'Technical', primary: true },
  ] }],
};

/** How many requests wait for a row somebody else holds. */
async function waiting(): Promise<number> {
  const rows = await getTestDb().execute<{ n: number }>(sql`
    select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
  return Number([...rows][0]!.n);
}

async function fixture() {
  const env = await setupTestEnvironment({ scope: 'partner' });
  const secondOrg = await createOrganization({ partnerId: env.partner.id });
  const testDb = getTestDb();
  const [integration] = await testDb.insert(pax8Integrations).values({
    partnerId: env.partner.id,
    name: 'Production Pax8',
    clientIdEncrypted: encryptSecret('old-client')!,
    clientSecretEncrypted: encryptSecret('old-secret')!,
    accessTokenEncrypted: encryptSecret('old-token'),
    accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
    webhookSecretEncrypted: encryptSecret('old-hook'),
    apiBaseUrl: 'https://api.pax8.example.test/v1',
    tokenUrl: 'https://token.pax8.example.test/token',
    lastSyncStatus: 'success',
  }).returning();
  const row = integration!;
  const base = { integrationId: row.id, partnerId: env.partner.id };
  // Two companies of one customer, one of another, one ignored, one unmapped: two customers.
  await testDb.insert(pax8CompanyMappings).values([
    { ...base, pax8CompanyId: 'co-1', pax8CompanyName: 'One', orgId: env.organization.id },
    { ...base, pax8CompanyId: 'co-2', pax8CompanyName: 'Two', orgId: env.organization.id },
    { ...base, pax8CompanyId: 'co-3', pax8CompanyName: 'Three', orgId: secondOrg.id },
    { ...base, pax8CompanyId: 'co-4', pax8CompanyName: 'Four', orgId: null, ignored: true },
    { ...base, pax8CompanyId: 'co-5', pax8CompanyName: 'Five', orgId: null },
  ]);
  const [snapshot] = await testDb.insert(pax8SubscriptionSnapshots).values({
    ...base, pax8CompanyId: 'co-1', pax8SubscriptionId: 'sub-1', orgId: env.organization.id, quantity: '3.00', quantityKnown: true,
  }).returning();
  const [contract] = await testDb.insert(contracts).values({
    partnerId: env.partner.id, orgId: env.organization.id, name: 'Contract', intervalMonths: 1, startDate: '2026-10-01', currencyCode: 'USD',
  }).returning();
  const [line] = await testDb.insert(contractLines).values({
    contractId: contract!.id, orgId: env.organization.id, lineType: 'manual', description: 'Seats', unitPrice: '12.00', manualQuantity: '3.00',
  }).returning();
  await testDb.insert(pax8ContractLineLinks).values({
    ...base, orgId: env.organization.id, subscriptionSnapshotId: snapshot!.id, contractLineId: line!.id, syncEnabled: true,
  });
  const [order] = await testDb.insert(pax8Orders).values({
    ...base, orgId: env.organization.id, pax8CompanyId: 'co-1', status: 'completed', dedupeKey: `test:${randomUUID()}`,
  }).returning();
  const [orderLine] = await testDb.insert(pax8OrderLines).values({
    orderId: order!.id, partnerId: env.partner.id, orgId: env.organization.id,
    action: 'change_quantity', submitState: 'succeeded', targetSubscriptionId: 'sub-1', quantity: '3.00',
  }).returning();

  const token = await createAccessToken({
    sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: null, partnerId: env.partner.id,
    scope: 'partner', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  const app = new Hono().route('/pax8', pax8Routes).route('/pax8', pax8OrderRoutes);
  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as any };
  };
  const stored = async () => (await testDb.select().from(pax8Integrations).where(eq(pax8Integrations.partnerId, env.partner.id)));
  const kept = async () => ({
    mappings: await testDb.select().from(pax8CompanyMappings).where(eq(pax8CompanyMappings.integrationId, row.id)).orderBy(pax8CompanyMappings.pax8CompanyId),
    subscriptions: await testDb.select().from(pax8SubscriptionSnapshots).where(eq(pax8SubscriptionSnapshots.integrationId, row.id)),
    links: await testDb.select().from(pax8ContractLineLinks).where(eq(pax8ContractLineLinks.integrationId, row.id)),
    orders: await testDb.select().from(pax8Orders).where(eq(pax8Orders.integrationId, row.id)),
    lines: await testDb.select().from(pax8OrderLines).where(eq(pax8OrderLines.orderId, order!.id)),
  });
  return { env, row, order: order!, orderLine: orderLine!, send, stored, kept };
}

describe('Pax8 disconnect (real PostgreSQL)', () => {
  runDb('erases the credentials, keeps every row, and goes on where it was after connecting again', async () => {
    const { env, row, send, stored, kept } = await fixture();
    const before = await kept();

    expect(await send('POST', DISCONNECT)).toEqual({ status: 200, body: { success: true, changed: true } });

    const [off] = await stored();
    expect(off).toMatchObject({
      id: row.id, isActive: false, clientIdEncrypted: '', clientSecretEncrypted: '',
      accessTokenEncrypted: null, accessTokenExpiresAt: null, webhookSecretEncrypted: null,
    });
    expect(await kept()).toEqual(before);
    expect((await send('GET', '/pax8/integration')).body).toEqual({
      data: null,
      disconnected: { name: 'Production Pax8', mappedOrganizations: 2, linkedSubscriptions: 1 },
    });

    // A second disconnect changes nothing, also not the time of the row.
    expect(await send('POST', DISCONNECT)).toEqual({ status: 200, body: { success: true, changed: false } });
    expect(await stored()).toEqual([off]);
    await vi.waitFor(async () => {
      const audits = (await getTestDb().select().from(auditLogs).where(eq(auditLogs.resourceId, row.id)))
        .filter((entry) => entry.action === 'pax8.integration.disconnect');
      expect(audits).toHaveLength(1);
      expect(JSON.stringify(audits)).not.toMatch(/old-client|old-secret|enc:/);
    });

    queue.enqueue.mockClear();
    const again = await send('POST', '/pax8/integration', { name: 'Pax8 again', clientId: 'new-client', clientSecret: 'new-secret' });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body).toMatchObject({ id: row.id, isActive: true, lastSyncStatus: null, hasWebhookSecret: false });
    expect(queue.enqueue).toHaveBeenCalledWith(row.id);
    const rows = await stored();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ apiBaseUrl: row.apiBaseUrl, tokenUrl: row.tokenUrl, webhookSecretEncrypted: null });
    expect(await kept()).toEqual(before);
    expect((await send('GET', '/pax8/companies')).body.data).toHaveLength(5);
    expect(env.partner.id).toBe(rows[0]!.partnerId);
  });

  runDb.each([
    ['is being sent', 'submitting', 'pending'],
    ['has no answer yet', 'submitting', 'in_flight'],
    ['was sent without an answer', 'partially_failed', 'needs_reconcile'],
  ])('is refused while an order %s, and nothing changes', async (_name, status, submitState) => {
    const { env, row, order, orderLine, send, stored } = await fixture();
    await getTestDb().update(pax8Orders).set({ status }).where(eq(pax8Orders.id, order.id));
    await getTestDb().update(pax8OrderLines).set({ submitState }).where(eq(pax8OrderLines.id, orderLine.id));

    const refused = await send('POST', DISCONNECT);

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'PAX8_ORDER_OPEN', openOrders: 1, orderId: order.id, orgId: env.organization.id, organizationName: env.organization.name,
    });
    expect(await stored()).toEqual([row]);
  });

  runDb('stages no order, and says that Pax8 is not connected', async () => {
    const { env, order, orderLine, send, kept } = await fixture();
    // A draft with a new subscription: its product check comes before the one of the connection.
    await getTestDb().update(pax8Orders).set({ status: 'draft', source: 'direct' }).where(eq(pax8Orders.id, order.id));
    await getTestDb().update(pax8OrderLines)
      .set({ submitState: 'pending', action: 'new_subscription', pax8ProductId: 'product-1', billingTerm: 'Monthly', targetSubscriptionId: null })
      .where(eq(pax8OrderLines.id, orderLine.id));
    await send('POST', DISCONNECT);
    const before = await kept();
    const notConnected = { code: 'PAX8_NOT_CONNECTED', error: expect.stringContaining('Pax8 is not connected') };

    expect(await send('POST', '/pax8/orders', { orgId: env.organization.id })).toEqual({ status: 409, body: notConnected });
    for (const action of ['preflight', 'submit']) {
      expect(await send('POST', `/pax8/orders/${order.id}/${action}`), action).toEqual({ status: 409, body: notConnected });
    }
    expect(await send('POST', '/pax8/sync', {})).toEqual({ status: 404, body: notConnected });
    expect(await send('POST', '/pax8/integration/test', {})).toEqual({ status: 404, body: notConnected });
    expect((await send('GET', `/pax8/orders?orgId=${env.organization.id}`)).body.data).toHaveLength(1);
    expect(await kept()).toEqual(before);
  });

  runDb('a sync that was running writes nothing any more, and a waiting one ends without an error', async () => {
    const { row, send, stored, kept } = await fixture();
    const before = await kept();
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let begin!: () => void;
    const started = new Promise<void>((resolve) => { begin = resolve; });
    const fetchImpl = (async () => {
      begin();
      await released;
      return new Response(JSON.stringify({ content: [], page: { totalPages: 1 } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const running = syncPax8Integration(row.id, fetchImpl).then(() => 'finished', (error: Error) => error.message);
    await started;
    expect((await send('POST', DISCONNECT)).status).toBe(200);
    const off = await stored();
    release();

    expect(await running).toMatch(/configuration changed/);
    expect(await stored()).toEqual(off);
    expect(await kept()).toEqual(before);
    await expect(processPax8SyncIntegration(row.id)).resolves.toEqual({ skipped: 'not_connected' });
    expect(await stored()).toEqual(off);
  });

  runDb('of two people who connect at the same moment one gets the connection, the other an answer', async () => {
    const { row, send, stored } = await fixture();
    await send('POST', DISCONNECT);
    const body = { name: 'Pax8', clientId: 'new-client', clientSecret: 'new-secret' };
    let both!: Promise<Array<Awaited<ReturnType<typeof send>>>>;
    // The row is held until both requests have found no connection and wait for it.
    await getTestDb().transaction(async (tx) => {
      await tx.select().from(pax8Integrations).where(eq(pax8Integrations.id, row.id)).for('update');
      both = Promise.all([send('POST', '/pax8/integration', body), send('POST', '/pax8/integration', body)]);
      await vi.waitFor(async () => expect(await waiting()).toBe(2), { timeout: 5000 });
    });
    const answers = await both;
    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 409]);
    expect(await stored()).toEqual([expect.objectContaining({ id: row.id, isActive: true })]);
  });

  runDb('an order that is claimed while the disconnect goes through sends nothing and can be ordered again', async () => {
    const { env, row, order, orderLine, stored } = await fixture();
    await getTestDb().update(pax8CompanyMappings)
      .set({ status: 'Active', metadata: READY_COMPANY_METADATA })
      .where(eq(pax8CompanyMappings.pax8CompanyId, 'co-1'));
    await getTestDb().update(pax8CompanyMappings).set({ orgId: null }).where(eq(pax8CompanyMappings.pax8CompanyId, 'co-2'));
    await getTestDb().update(pax8Orders).set({ status: 'ready', source: 'quote' }).where(eq(pax8Orders.id, order.id));
    const [contractLine] = await getTestDb().select().from(pax8ContractLineLinks).where(eq(pax8ContractLineLinks.integrationId, row.id));
    await getTestDb().update(pax8OrderLines)
      .set({ submitState: 'pending', action: 'cancel', quantity: null, contractLineId: contractLine!.contractLineId })
      .where(eq(pax8OrderLines.id, orderLine.id));
    const reached = vi.fn();
    const service = createPax8OrderSubmitService({
      repository: {
        ...pax8OrderSubmitRepository,
        // The disconnect looked for open orders just before this claim was stored.
        createClient: async (bundle) => {
          await getTestDb().update(pax8Integrations)
            .set({ isActive: false, clientIdEncrypted: '', clientSecretEncrypted: '' })
            .where(eq(pax8Integrations.id, row.id));
          const client = await pax8OrderSubmitRepository.createClient(bundle);
          reached();
          return client;
        },
      },
      runOutsideDbContext: (fn) => fn(),
    });

    const result = await service.submitOrder({ partnerId: env.partner.id, orderId: order.id, actorUserId: env.user.id, mode: { kind: 'rest' } });

    expect(result).toMatchObject({ kind: 'refused', refusalCode: 'INTEGRATION_CHANGED' });
    const [after] = await getTestDb().select().from(pax8Orders).where(eq(pax8Orders.id, order.id));
    expect(after!.status).toBe('ready');
    expect(reached).not.toHaveBeenCalled();
    expect((await stored())[0]!.isActive).toBe(false);
  });

  runDb('an edit and a disconnect at the same moment never leave a credential on an inactive connection', async () => {
    const { send, stored } = await fixture();
    await Promise.all([send('POST', '/pax8/integration', { name: 'Renamed' }), send('POST', DISCONNECT)]);
    expect(await stored()).toEqual([expect.objectContaining({ isActive: false, clientIdEncrypted: '', clientSecretEncrypted: '' })]);
  });
});
