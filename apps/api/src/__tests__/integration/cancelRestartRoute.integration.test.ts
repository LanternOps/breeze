/**
 * #12848: POST /devices/:id/cancel-restart against real Postgres: the queued
 * row, its audit entry, and what leaves no row behind.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';
import { auditLogs, deviceCommands, devices } from '../../db/schema';
import { authMiddleware } from '../../middleware/auth';
import { deviceRoutes } from '../../routes/devices';
import { createAccessToken } from '../../services/jwt';
import { setupTestEnvironment, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';

describe('POST /devices/:id/cancel-restart (#12848)', () => {
  let env: TestEnvironment;
  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/devices', deviceRoutes);

  beforeEach(async () => { env = await setupTestEnvironment({ scope: 'organization' }); });

  async function device(of: TestEnvironment, status: 'online' | 'offline'): Promise<string> {
    const [row] = await getTestDb().insert(devices).values({
      orgId: of.organization.id, siteId: of.site.id, agentId: `agent-${randomUUID()}`, hostname: 'PC-1', osType: 'windows', osVersion: '11',
      architecture: 'x86_64', agentVersion: '0.130.0', status, enrolledAt: new Date(), rebootScheduledAt: new Date(Date.now() + 600_000), rebootSource: 'patch_job',
    }).returning({ id: devices.id });
    return row!.id;
  }
  async function cancel(id: string) {
    const token = await createAccessToken({
      sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: env.organization.id, partnerId: env.partner.id,
      scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
    });
    return app.request(`/devices/${id}/cancel-restart`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  }
  const commands = (id: string) => getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, id));

  it('queues one cancel_reboot for an online device and records it', async () => {
    const id = await device(env, 'online');
    const res = await cancel(id);
    expect(res.status).toBe(201);
    const rows = await commands(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'cancel_reboot', createdBy: env.user.id });
    await expect.poll(async () => (await getTestDb().select({ details: auditLogs.details }).from(auditLogs)
      .where(and(eq(auditLogs.resourceId, id), eq(auditLogs.action, 'agent.command.cancel_reboot'))))[0]?.details)
      .toMatchObject({ commandId: rows[0]!.id, rebootSource: 'patch_job' });
  });

  it('leaves nothing waiting for an offline device, and does not find the device of another tenant', async () => {
    const offline = await device(env, 'offline');
    const res = await cancel(offline);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('DEVICE_OFFLINE');
    const foreign = await device(await setupTestEnvironment({ scope: 'organization' }), 'online');
    expect((await cancel(foreign)).status).toBe(404);
    expect([...await commands(offline), ...await commands(foreign)]).toEqual([]);
  });
});
