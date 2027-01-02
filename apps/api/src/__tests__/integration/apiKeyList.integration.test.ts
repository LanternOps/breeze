/**
 * The search, the status and the expiry date of GET /api-keys on real rows: a
 * mocked query says nothing about which column a filter reads.
 */
import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { apiKeys, servicePrincipals } from '../../db/schema';
import { apiKeyRoutes } from '../../routes/apiKeys';
import { createIntegrationTestClient, createOrganization, createPartner, createUser, type IntegrationTestClient } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const DAY = 24 * 3600_000;

let admin: IntegrationTestClient;

async function key(name: string, extra: Partial<typeof apiKeys.$inferInsert> = {}) {
  const [row] = await getTestDb().insert(apiKeys).values({
    orgId: admin.env.organization.id,
    name,
    keyHash: randomUUID(),
    keyPrefix: `brz_${randomUUID().slice(0, 8)}`,
    createdBy: admin.env.user.id,
    ...extra,
  }).returning({ id: apiKeys.id });
  return row!.id;
}

async function list(query: string) {
  const res = await admin.get(`/api-keys?${query}`);
  expect(res.status).toBe(200);
  const body = await res.json() as { data: Array<{ id: string; name: string; status: string; orgName: string; principalType: string }>; pagination: { total: number } };
  return { names: body.data.map((k) => k.name).sort(), rows: body.data, total: body.pagination.total };
}

describe('GET /api-keys filters', () => {
  beforeEach(async () => {
    const app = new Hono();
    app.route('/api-keys', apiKeyRoutes);
    admin = await createIntegrationTestClient(app, { scope: 'partner', sessionWithSecondFactor: true });
  });

  runDb('searches the name and the prefix literally, over every page and only in the tenant', async () => {
    await key('Backup 50%_job');
    await key('Backup 50 jobs');
    await key('By prefix', { keyPrefix: 'brz_Zz9Qx1' });
    const elsewhere = await createPartner();
    const foreignOrg = await createOrganization({ partnerId: elsewhere.id });
    const foreignUser = await createUser({ partnerId: elsewhere.id, orgId: null });
    await key('Backup foreign', { orgId: foreignOrg.id, createdBy: foreignUser.id });

    expect(await list('search=backup')).toMatchObject({ names: ['Backup 50 jobs', 'Backup 50%_job'], total: 2 });
    expect((await list(`search=${encodeURIComponent('50%_')}`)).names).toEqual(['Backup 50%_job']);
    expect((await list('search=zz9q')).names).toEqual(['By prefix']);
    expect(await list('search=backup&limit=1&page=2')).toMatchObject({ rows: [expect.anything()], total: 2 });
    expect((await list('search=backup')).rows[0]!.orgName).toBe(admin.env.organization.name);
  });

  runDb('says which keys belong to a service principal, in the list and in the details', async () => {
    const [principal] = await getTestDb().insert(servicePrincipals).values({
      orgId: admin.env.organization.id, name: 'Nightly export', createdBy: admin.env.user.id,
    }).returning({ id: servicePrincipals.id });
    await key('Own');
    const serviceId = await key('Of the principal', { principalType: 'service', principalId: principal!.id });

    expect(Object.fromEntries((await list('status=active')).rows.map((k) => [k.name, k.principalType])))
      .toEqual({ Own: 'human', 'Of the principal': 'service' });
    expect(await (await admin.get(`/api-keys/${serviceId}`)).json()).toMatchObject({ principalType: 'service' });
  });

  runDb('lets the expiry date decide between active and expired, as the details do', async () => {
    const past = new Date(Date.now() - DAY);
    const pastId = await key('Past date', { expiresAt: past });
    await key('Stored expired', { status: 'expired', expiresAt: past });
    await key('Revoked and past', { status: 'revoked', expiresAt: past });
    await key('Future date', { expiresAt: new Date(Date.now() + DAY) });
    await key('No date');

    expect(await list('status=expired')).toMatchObject({ names: ['Past date', 'Stored expired'], total: 2 });
    expect(await list('status=active')).toMatchObject({ names: ['Future date', 'No date'], total: 2 });
    expect(await list('status=revoked')).toMatchObject({ names: ['Revoked and past'], total: 1 });
    expect((await list('status=expired&search=past')).names).toEqual(['Past date']);

    const shown = Object.fromEntries((await list('')).rows.map((k) => [k.name, k.status]));
    expect(shown).toEqual({ 'Past date': 'expired', 'Stored expired': 'expired', 'Revoked and past': 'revoked', 'Future date': 'active', 'No date': 'active' });
    expect(await (await admin.get(`/api-keys/${pastId}`)).json()).toMatchObject({ status: 'expired' });
  });
});
