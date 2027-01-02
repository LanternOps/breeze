/**
 * Restoring a quarantined threat against real PostgreSQL, with the production
 * auth middleware and the unprivileged application role: which stored place of
 * the file the queued command carries, that nothing is queued when it is not
 * known or the agent is too old, and which threats a result changes. The place
 * comes from the threat itself and from nowhere else. The agent version is read
 * again when the command is delivered, on both delivery paths.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts --maxWorkers 1 \
 *     src/__tests__/integration/threatRestore.integration.test.ts
 */
import './setup';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';

import { withDbAccessContext, type DbAccessContext } from '../../db';
import { deviceCommands, devices, securityThreats } from '../../db/schema';
import { claimPendingCommandForDelivery, claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { handleSecurityCommandResult } from '../../routes/agents/helpers';
import { securityRoutes } from '../../routes/security';
import { createDevice, deviceAgentId, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const EXECUTE = [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'execute' }];
const DETECTED_AT = new Date('2026-12-01T10:00:00Z');

describe('threat restore (real PostgreSQL, breeze_app)', () => {
  let env: TestEnvironment;
  let deviceId: string;
  let otherDeviceId: string;

  beforeEach(async () => {
    env = await setupTestEnvironment({ scope: 'organization', rolePermissions: EXECUTE, sessionWithSecondFactor: true });
    deviceId = await seedDevice();
    otherDeviceId = await seedDevice();
  });

  async function seedDevice(agentVersion = '0.134.0') {
    const { id } = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
    await getTestDb().update(devices).set({ agentVersion }).where(eq(devices.id, id));
    return id;
  }

  async function seedThreat(over: Partial<typeof securityThreats.$inferInsert> = {}) {
    const [row] = await getTestDb().insert(securityThreats).values({
      orgId: env.organization.id,
      deviceId,
      provider: 'breeze',
      threatName: 'EICAR',
      severity: 'high',
      status: 'quarantined',
      filePath: '/home/ana/x.com',
      detectedAt: DETECTED_AT,
      ...over,
    }).returning({ id: securityThreats.id });
    return row!.id;
  }

  const threat = async (id: string) => (await getTestDb().select().from(securityThreats).where(eq(securityThreats.id, id)))[0]!;
  const restores = () => getTestDb().select().from(deviceCommands).where(eq(deviceCommands.type, 'security_threat_restore'));

  function restore(id: string) {
    const app = new Hono();
    app.route('/security', securityRoutes);
    return app.request(`/security/threats/${id}/restore`, { method: 'POST', headers: { Authorization: `Bearer ${env.token}` } });
  }

  async function expectRefused(id: string, code: string) {
    const res = await restore(id);
    expect(res.status, await res.clone().text()).toBe(409);
    expect((await res.json()).code).toBe(code);
    expect(await restores()).toEqual([]);
  }

  /** A command result as the device's own agent delivers it. */
  function report(type: string, threatId: string, stdout: unknown, over: { payload?: object; result?: object } = {}) {
    const context: DbAccessContext = {
      scope: 'organization',
      orgId: env.organization.id,
      accessibleOrgIds: [env.organization.id],
      accessiblePartnerIds: [env.partner.id],
      currentPartnerId: env.partner.id,
    };
    const command = { id: '00000000-0000-4000-8000-000000000001', deviceId, type, payload: { threatId, ...over.payload }, status: 'sent' };
    return withDbAccessContext(context, () =>
      handleSecurityCommandResult(command as never, { status: 'completed', stdout: JSON.stringify(stdout), ...over.result } as never));
  }

  it('quarantine, restore, and the threat after it', async () => {
    const id = await seedThreat({ status: 'detected', details: { ruleName: 'eicar' } });
    await report('security_threat_quarantine', id, { path: '/home/ana/x.com', quarantinedTo: '/var/lib/breeze/quarantine/x.com-1.bqz' });
    expect(await threat(id)).toMatchObject({
      status: 'quarantined', details: { ruleName: 'eicar', quarantinedTo: '/var/lib/breeze/quarantine/x.com-1.bqz' },
    });

    const res = await restore(id);
    expect(res.status, await res.clone().text()).toBe(200);
    const queued = await restores();
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      deviceId,
      status: 'pending',
      payload: {
        threatId: id, quarantinedPath: '/var/lib/breeze/quarantine/x.com-1.bqz', originalPath: '/home/ana/x.com',
      },
    });
    // Queued only: the threat changes when the device has reported.
    expect((await threat(id)).status).toBe('quarantined');

    await report('security_threat_restore', id, { status: 'restored' });
    expect(await threat(id)).toMatchObject({ status: 'allowed', details: { ruleName: 'eicar' } });
    expect((await threat(id)).details).not.toHaveProperty('quarantinedTo');
  });

  it('a threat without details gets them from the quarantine result', async () => {
    const id = await seedThreat({ status: 'detected', details: null });
    await report('security_threat_quarantine', id, { quarantinedTo: '/q/x-1.bqz' });
    expect((await threat(id)).details).toEqual({ quarantinedTo: '/q/x-1.bqz' });
  });

  it('only another threat, or a command, has a place: 409 and nothing queued', async () => {
    const id = await seedThreat();
    await seedThreat({ details: { quarantinedTo: '/q/other-threat.bqz' } });
    await seedThreat({ deviceId: otherDeviceId, details: { quarantinedTo: '/q/other-device.bqz' } });
    await getTestDb().insert(deviceCommands).values({
      deviceId,
      submittedOrgId: env.organization.id,
      type: 'security_threat_quarantine',
      payload: { threatId: id, path: '/home/ana/x.com' },
      status: 'completed',
      completedAt: DETECTED_AT,
      result: { status: 'completed', stdout: JSON.stringify({ quarantinedTo: '/q/command.bqz' }) },
    });
    await expectRefused(id, 'QUARANTINED_FILE_LOCATION_UNKNOWN');
  });

  it.each(['0.133.0', ''])('an agent of version "%s": 409 and nothing queued', async (version) => {
    deviceId = await seedDevice(version);
    await expectRefused(await seedThreat({ details: { quarantinedTo: '/q/x.bqz' } }), 'RESTORE_AGENT_UPDATE_REQUIRED');
  });

  it('two threats of one file change together; the same place on another device, and another place, do not', async () => {
    const details = { ruleName: 'r', quarantinedTo: '/q/one.bqz' };
    const id = await seedThreat({ details });
    const sameFile = await seedThreat({ details });
    const left = [
      await seedThreat({ details, deviceId: otherDeviceId }),
      await seedThreat({ details: { quarantinedTo: '/q/two.bqz' } }),
      await seedThreat({ details: null }),
      await seedThreat({ details, status: 'removed' }),
    ];
    const before = await Promise.all(left.map(threat));

    await report('security_threat_restore', id, { status: 'restored' }, { payload: { quarantinedPath: '/q/one.bqz' } });
    for (const changed of [id, sameFile]) {
      expect(await threat(changed)).toMatchObject({ status: 'allowed', details: { ruleName: 'r' } });
      expect((await threat(changed)).details).toEqual({ ruleName: 'r' });
    }
    expect(await Promise.all(left.map(threat))).toEqual(before);
  });

  it('a restore that fails keeps the threat and notes the reason, until one works', async () => {
    const details = { ruleName: 'r', quarantinedTo: '/q/one.bqz' };
    const id = await seedThreat({ details });
    const error = 'there is already a file at /home/ana/x.com';
    await report('security_threat_restore', id, null, { result: { status: 'failed', stdout: '', error } });
    expect(await threat(id)).toMatchObject({
      status: 'quarantined', details: { ...details, lastActionFailure: { action: 'restore', error, at: expect.any(String) } },
    });

    const bare = await seedThreat({ status: 'detected', details: null });
    await report('security_threat_quarantine', bare, null, { result: { status: 'failed', stdout: '', error: 'no' } });
    expect(await threat(bare)).toMatchObject({ status: 'detected', details: { lastActionFailure: { action: 'quarantine', error: 'no' } } });

    await report('security_threat_restore', id, { status: 'restored' }, { payload: { quarantinedPath: '/q/one.bqz' } });
    expect(await threat(id)).toMatchObject({ status: 'allowed' });
    expect((await threat(id)).details).toEqual({ ruleName: 'r' });
  });

  /** The two ways a queued command reaches the agent: its own claim, and the server's push. */
  const deliver = {
    heartbeat: (deviceId: string, _commandId: string) => withDbAccessContext(
      {
        scope: 'organization',
        orgId: env.organization.id,
        accessibleOrgIds: [env.organization.id],
        accessiblePartnerIds: [],
        currentPartnerId: env.partner.id,
      },
      async () => (await claimPendingCommandsForDevice({ deviceId, agentId: await deviceAgentId(deviceId), installIncarnation: 1 }, 10)).map((c) => c.id),
    ),
    push: async (_deviceId: string, commandId: string) => {
      const claim = await claimPendingCommandForDelivery(commandId);
      return claim.status === 'claimed' ? [commandId] : [];
    },
  };

  it.each(['heartbeat', 'push'] as const)('%s: a restore goes only to an agent that still has the version it needs, and the threat says why not', async (path) => {
    const details = { ruleName: 'r', quarantinedTo: '/q/one.bqz' };
    const id = await seedThreat({ details });
    const elsewhere = await seedThreat({ details, deviceId: otherDeviceId });
    const beside = await seedThreat({ details: { quarantinedTo: '/q/two.bqz' } });
    expect((await restore(id)).status).toBe(200);
    const [queued] = await restores();
    await getTestDb().update(devices).set({ agentVersion: '0.133.9' }).where(eq(devices.id, deviceId));

    expect(await deliver[path](deviceId, queued!.id)).toEqual([]);
    const [cancelled] = await restores();
    expect(cancelled).toMatchObject({ status: 'cancelled', executedAt: null, result: { reason: 'threat_restore_not_supported' } });
    const { error } = cancelled!.result as { error: string };
    expect(error).toContain('needs Breeze agent 0.134.0 or later, and this device now runs 0.133.9');
    expect(await threat(id)).toMatchObject({
      status: 'quarantined', details: { ...details, lastActionFailure: { action: 'restore', error, at: expect.any(String) } },
    });
    expect((await threat(elsewhere)).details).toEqual(details);
    expect((await threat(beside)).details).toEqual({ quarantinedTo: '/q/two.bqz' });

    // With the agent updated, a new restore is sent.
    await getTestDb().update(devices).set({ agentVersion: '0.134.0' }).where(eq(devices.id, deviceId));
    expect((await restore(id)).status).toBe(200);
    const again = (await restores()).find((c) => c.status === 'pending')!;
    expect(await deliver[path](deviceId, again.id)).toEqual([again.id]);
  });

  it.each(['heartbeat', 'push'] as const)('%s: the reason is written only on a threat of the device that the command is for', async (path) => {
    const details = { ruleName: 'r', quarantinedTo: '/q/one.bqz' };
    const elsewhere = await seedThreat({ details, deviceId: otherDeviceId });
    expect((await restore(await seedThreat({ details }))).status).toBe(200);
    const [queued] = await restores();
    await getTestDb().update(deviceCommands)
      .set({ payload: { ...(queued!.payload as object), threatId: elsewhere } }).where(eq(deviceCommands.id, queued!.id));
    // The other device has commands of its own.
    await getTestDb().insert(deviceCommands).values({
      deviceId: otherDeviceId, submittedOrgId: env.organization.id, type: 'security_scan', payload: {}, status: 'completed', completedAt: DETECTED_AT,
    });
    await getTestDb().update(devices).set({ agentVersion: '0.133.9' }).where(eq(devices.id, deviceId));

    expect(await deliver[path](deviceId, queued!.id)).toEqual([]);
    expect(await restores()).toMatchObject([{ status: 'cancelled' }]);
    expect((await threat(elsewhere)).details).toEqual(details);
  });

  it('a threat that is not in quarantine: 409 and nothing queued', async () => {
    const id = await seedThreat({ status: 'allowed', details: { quarantinedTo: '/q/x.bqz' } });
    await expectRefused(id, 'THREAT_NOT_QUARANTINED');
  });

  it('a session without MFA: 403 and nothing queued', async () => {
    env = await setupTestEnvironment({ scope: 'organization', rolePermissions: EXECUTE });
    deviceId = await seedDevice();
    const id = await seedThreat({ details: { quarantinedTo: '/q/x.bqz' } });
    const res = await restore(id);
    expect(res.status).toBe(403);
    expect(await getTestDb().select().from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'security_threat_restore')))).toEqual([]);
  });
});
