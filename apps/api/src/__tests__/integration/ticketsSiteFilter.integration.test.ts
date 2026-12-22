/**
 * `GET /tickets?siteId=` (#14528): tickets on this site's devices, through
 * the production auth middleware and the unprivileged application role.
 * Fixture writes use the privileged integration connection.
 *
 * Fixture: two partners; two sites (A, B) in partner 1's organization; a
 * ticket per site, a device-less ticket, and a ticket in partner 2. The
 * organization user's site allowlist is changed per case.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { getTestDb } from './setup';
import { createSite, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { devices, organizationUsers, tickets } from '../../db/schema';
import { ticketsRoutes } from '../../routes/tickets';
import { clearPermissionCache } from '../../services/permissions';

const runDb = it.runIf(!!process.env.DATABASE_URL);

function app(): Hono {
  return new Hono().route('/tickets', ticketsRoutes);
}

async function setSiteCeiling(env: TestEnvironment, siteIds: string[] | null): Promise<void> {
  await getTestDb()
    .update(organizationUsers)
    .set({ siteIds })
    .where(and(
      eq(organizationUsers.userId, env.user.id),
      eq(organizationUsers.orgId, env.organization.id),
    ));
  await clearPermissionCache(env.user.id);
}

async function insertDevice(orgId: string, siteId: string, label: string): Promise<string> {
  const suffix = randomUUID().slice(0, 8);
  const [row] = await getTestDb().insert(devices).values({
    orgId, siteId, agentId: `tsf-${label}-${suffix}`, hostname: `tsf-${label}-${suffix}`,
    osType: 'linux', osVersion: '1', architecture: 'x64', agentVersion: '1', status: 'online',
  }).returning({ id: devices.id });
  return row!.id;
}

async function insertTicket(env: Pick<TestEnvironment, 'partner' | 'organization'>, subject: string, deviceId: string | null): Promise<string> {
  const [row] = await getTestDb().insert(tickets).values({
    orgId: env.organization.id, partnerId: env.partner.id, ticketNumber: `TSF-${randomUUID()}`,
    subject, source: 'manual', deviceId,
  }).returning({ id: tickets.id });
  return row!.id;
}

async function listIds(env: TestEnvironment, query: string): Promise<{ status: number; ids: string[]; total?: number }> {
  const res = await app().request(`/tickets?${query}`, {
    headers: { Authorization: `Bearer ${env.token}` },
  });
  if (res.status !== 200) return { status: res.status, ids: [] };
  const body = await res.json() as { data: { id: string }[]; pagination: { total: number } };
  return { status: 200, ids: body.data.map((t) => t.id).sort(), total: body.pagination.total };
}

describe('GET /tickets?siteId — tickets on this site\'s devices (breeze_app)', () => {
  runDb('filters by the device\'s current site, inside the site\'s organization only', async () => {
    const env = await setupTestEnvironment({
      scope: 'organization',
      rolePermissions: [{ resource: 'tickets', action: 'read' }],
    });
    const other = await setupTestEnvironment({ scope: 'partner' });
    const siteA = env.site;
    const siteB = await createSite({ orgId: env.organization.id, name: 'Site B' });

    const deviceA = await insertDevice(env.organization.id, siteA.id, 'a');
    const deviceB = await insertDevice(env.organization.id, siteB.id, 'b');
    const otherDevice = await insertDevice(other.organization.id, other.site.id, 'other');

    const ticketA = await insertTicket(env, 'on site A', deviceA);
    const ticketB = await insertTicket(env, 'on site B', deviceB);
    const deviceless = await insertTicket(env, 'no device', null);
    const otherTicket = await insertTicket(other, 'partner 2', otherDevice);
    const sorted = (...ids: string[]) => [...ids].sort();

    // Unrestricted organization user.
    await setSiteCeiling(env, null);
    const onA = await listIds(env, `siteId=${siteA.id}`);
    expect(onA.status).toBe(200);
    expect(onA.ids).toEqual([ticketA]);
    expect(onA.total).toBe(1);
    expect((await listIds(env, `siteId=${siteB.id}`)).ids).toEqual([ticketB]);
    // Without the filter the device-less ticket is listed.
    expect((await listIds(env, '')).ids).toEqual(sorted(ticketA, ticketB, deviceless));

    // Membership follows the device's current site.
    await getTestDb().update(devices).set({ siteId: siteA.id }).where(eq(devices.id, deviceB));
    expect((await listIds(env, `siteId=${siteA.id}`)).ids).toEqual(sorted(ticketA, ticketB));
    expect((await listIds(env, `siteId=${siteB.id}`)).ids).toEqual([]);
    await getTestDb().update(devices).set({ siteId: siteB.id }).where(eq(devices.id, deviceB));

    // Partner 2's site is not visible to partner 1's user, and the reverse.
    expect((await listIds(env, `siteId=${other.site.id}`)).status).toBe(404);
    expect((await listIds(other, `siteId=${siteA.id}`)).status).toBe(404);
    // Partner 2's own site lists only its own ticket; partner 1 rows never appear.
    expect((await listIds(other, `siteId=${other.site.id}`)).ids).toEqual([otherTicket]);
    // An unknown site id is a 404 as well.
    expect((await listIds(env, `siteId=${randomUUID()}`)).status).toBe(404);
    // A non-uuid is a 400.
    expect((await listIds(env, 'siteId=not-a-uuid')).status).toBe(400);
  });

  runDb('a site-restricted user gets 403 outside the allowlist, and the device-less rule holds without siteId', async () => {
    const env = await setupTestEnvironment({
      scope: 'organization',
      rolePermissions: [{ resource: 'tickets', action: 'read' }],
    });
    const siteA = env.site;
    const siteB = await createSite({ orgId: env.organization.id, name: 'Site B' });
    const ticketA = await insertTicket(env, 'on site A', await insertDevice(env.organization.id, siteA.id, 'a'));
    await insertTicket(env, 'on site B', await insertDevice(env.organization.id, siteB.id, 'b'));
    const deviceless = await insertTicket(env, 'no device', null);

    await setSiteCeiling(env, [siteA.id]);
    expect((await listIds(env, `siteId=${siteA.id}`)).ids).toEqual([ticketA]);
    expect((await listIds(env, `siteId=${siteB.id}`)).status).toBe(403);
    // Without siteId the restricted reader keeps device-less tickets (unchanged rule).
    expect((await listIds(env, '')).ids).toEqual([ticketA, deviceless].sort());

    // An empty allowlist: any siteId is refused; without it only device-less tickets.
    await setSiteCeiling(env, []);
    expect((await listIds(env, `siteId=${siteA.id}`)).status).toBe(403);
    expect((await listIds(env, `siteId=${siteB.id}`)).status).toBe(403);
    expect((await listIds(env, '')).ids).toEqual([deviceless]);
  });
});
