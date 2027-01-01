/**
 * #14375 — a Lock for an offline device waits 15 minutes, then expires.
 *
 * Owner ruling: a lock is only useful now. Through the REAL single and bulk
 * command routes and the REAL claim path the agent uses, this proves:
 *   - the queued row carries a delivery deadline 15 minutes out;
 *   - a device that reconnects at 14 minutes is handed the lock;
 *   - a device that reconnects at 16 minutes is NOT, and never will be;
 *   - the reaper then records the lock as expired and never sent;
 *   - a lock queued for a supported device is rechecked when it is delivered,
 *     in both delivery paths (the heartbeat claim and the WebSocket push
 *     claim): if the device's agent was rolled back below the minimum, or the
 *     device now runs an OS Lock does not support, the lock is not sent and
 *     the row records why.
 *
 * Run with `DB_CONTEXTLESS_WRITE_STRICT=true`, as CI sets it.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/lockOfflineExpiry.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { getTestDb } from './setup';
import { authMiddleware } from '../../middleware/auth';
import { deviceRoutes } from '../../routes/devices';
import { deviceCommands, devices } from '../../db/schema';
import { withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { claimPendingCommandForDelivery, claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import { reapStaleDeviceCommands } from '../../jobs/staleCommandReaper';
import { LOCK_MIN_AGENT_VERSION } from '../../services/deviceLock';
import { setupTestEnvironment, type TestEnvironment, deviceAgentId } from './db-utils';

const AGENT_CAPS = { peripheralPolicyProtocolVersion: 2, rollbackProtocolVersion: 1, pamLifetimeProtocolVersion: 2 } as const;
const MINUTE = 60 * 1000;

function buildApp(): Hono {
  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/devices', deviceRoutes);
  return app;
}

describe('#14375 — an offline Lock waits 15 minutes, then expires (real routes, real claim)', () => {
  let app: Hono;
  let env: TestEnvironment;
  let token: string;

  async function seedOfflineDevice(): Promise<string> {
    const [row] = await getTestDb()
      .insert(devices)
      .values({
        orgId: env.organization.id,
        siteId: env.site.id,
        agentId: `agent-14375-${randomUUID()}`,
        hostname: `DESK-${randomUUID().slice(0, 6)}`,
        osType: 'windows',
        osVersion: '11',
        architecture: 'x86_64',
        agentVersion: LOCK_MIN_AGENT_VERSION,
        status: 'offline',
        enrolledAt: new Date(),
      })
      .returning({ id: devices.id });
    if (!row) throw new Error('seedOfflineDevice: no row');
    return row.id;
  }

  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  const lockRow = async (deviceId: string) => {
    const [row] = await getTestDb()
      .select()
      .from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'lock')));
    if (!row) throw new Error('no lock row');
    return row;
  };

  /** The lock was queued `minutes` ago. The claim compares its deadline with the clock of the database, so the row moves, not `Date`. */
  const minutesPass = (row: typeof deviceCommands.$inferSelect, minutes: number) =>
    getTestDb().update(deviceCommands).set({
      createdAt: new Date(row.createdAt.getTime() - minutes * MINUTE),
      deliverBy: new Date(row.deliverBy!.getTime() - minutes * MINUTE),
    }).where(eq(deviceCommands.id, row.id));

  /** The device comes back online and its agent claims its queue. */
  const reconnectAndClaim = async (deviceId: string) => {
    await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, deviceId));
    return withDbAccessContext(
      {
        scope: 'organization',
        orgId: env.organization.id,
        accessibleOrgIds: [env.organization.id],
        accessiblePartnerIds: [],
        currentPartnerId: env.partner.id,
      },
      async () => claimPendingCommandsForDevice({ deviceId, agentId: await deviceAgentId(deviceId), installIncarnation: 1 }, 10, 'agent', undefined, { ...AGENT_CAPS }),
    );
  };

  /**
   * The WebSocket push path: the server claims one row to push it to the
   * agent's socket (dispatchDeviceCommand / executeCommand). Called as they
   * call it: outside any request context; it opens its own system context.
   */
  const pushClaim = async (deviceId: string, commandId: string) => {
    await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, deviceId));
    return claimPendingCommandForDelivery(commandId);
  };

  /** The same installation, now reporting another agent version or OS. */
  const setDevice = (deviceId: string, values: { agentVersion?: string; osType?: 'windows' | 'macos' | 'linux' }) =>
    getTestDb().update(devices).set(values).where(eq(devices.id, deviceId));

  /** Queue a lock for one offline device through the single or the bulk route. */
  const queueLock = async (via: 'single' | 'bulk', deviceId: string) => {
    const res = via === 'single'
      ? await post(`/devices/${deviceId}/commands`, { type: 'lock' })
      : await post('/devices/bulk/commands', { deviceIds: [deviceId], type: 'lock' });
    expect(res.status).toBe(201);
    const body = await res.json();
    if (via === 'bulk') expect(body.queuedOffline).toEqual([deviceId]);
    else expect(body).toMatchObject({ type: 'lock', delivery: 'queued_offline' });
    return lockRow(deviceId);
  };

  beforeEach(async () => {
    app = buildApp();
    env = await setupTestEnvironment({ scope: 'organization' });
    const payload: Omit<TokenPayload, 'type'> = {
      sub: env.user.id,
      email: env.user.email,
      roleId: env.role.id,
      orgId: env.organization.id,
      partnerId: env.partner.id,
      scope: 'organization',
      mfa: true,
      aep: 1,
      mep: 1,
      sid: randomUUID(),
    };
    token = await createAccessToken(payload);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  for (const via of ['single', 'bulk'] as const) {
    it(`${via}: queued with a 15-minute deadline, and claimed when the device reconnects at 14 minutes`, async () => {
      const deviceId = await seedOfflineDevice();
      const before = Date.now();
      const row = await queueLock(via, deviceId);
      expect(row.status).toBe('pending');
      const deliverBy = row.deliverBy!.getTime();
      expect(deliverBy).toBeGreaterThanOrEqual(before + 15 * MINUTE);
      expect(deliverBy).toBeLessThanOrEqual(Date.now() + 15 * MINUTE);

      await minutesPass(row, 14);
      expect((await reconnectAndClaim(deviceId)).map((c) => c.id)).toContain(row.id);
      expect((await lockRow(deviceId)).status).toBe('sent');
    });

    it(`${via}: a device that reconnects at 16 minutes never receives it, and the history says it expired`, async () => {
      const deviceId = await seedOfflineDevice();
      const row = await queueLock(via, deviceId);

      await minutesPass(row, 16);
      expect((await reconnectAndClaim(deviceId)).map((c) => c.id)).not.toContain(row.id);
      expect((await lockRow(deviceId)).status).toBe('pending');

      // The reaper takes it: terminal, never sent, worded as expired. Called as
      // the worker calls each pass (runStaleCommandReaperCycle): in the system
      // DB access context.
      await withSystemDbAccessContext(reapStaleDeviceCommands);
      const reaped = await lockRow(deviceId);
      expect(reaped.status).toBe('failed');
      expect(reaped.executedAt).toBeNull();
      expect(reaped.result).toMatchObject({ reason: 'not_delivered_before_deadline', clock: 'delivery' });
      expect((reaped.result as { error: string }).error).toMatch(/^Lock expired: the device did not reconnect before .+, so the lock was never sent$/);

      // Still never handed over on a later reconnect.
      expect((await reconnectAndClaim(deviceId)).map((c) => c.id)).not.toContain(row.id);
    });

    it(`${via}, push path: a supported device is handed the lock when the server pushes it`, async () => {
      const deviceId = await seedOfflineDevice();
      const row = await queueLock(via, deviceId);
      vi.useFakeTimers({ toFake: ['Date'], now: row.createdAt.getTime() + 5 * MINUTE });
      expect(await pushClaim(deviceId, row.id)).toMatchObject({ status: 'claimed' });
      expect((await lockRow(deviceId)).status).toBe('sent');
    });

    for (const path of ['heartbeat', 'push'] as const) {
      it(`${via}, ${path} path: an agent rolled back below the minimum before it reconnects is not sent the lock, and the history says why`, async () => {
        const deviceId = await seedOfflineDevice();
        const row = await queueLock(via, deviceId);
        expect(row.status).toBe('pending');

        // Same installation (install incarnation unchanged), older agent.
        await setDevice(deviceId, { agentVersion: '0.133.9' });
        vi.useFakeTimers({ toFake: ['Date'], now: row.createdAt.getTime() + 5 * MINUTE });

        if (path === 'heartbeat') {
          expect((await reconnectAndClaim(deviceId)).map((c) => c.id)).not.toContain(row.id);
        } else {
          expect(await pushClaim(deviceId, row.id)).toMatchObject({ status: 'cancelled', reason: 'lock_no_longer_supported' });
        }

        const cancelled = await lockRow(deviceId);
        expect(cancelled.status).toBe('cancelled');
        expect(cancelled.executedAt).toBeNull();
        expect(cancelled.result).toMatchObject({
          status: 'cancelled',
          reason: 'lock_no_longer_supported',
          cancelledBy: 'claim_eligibility',
          detail: { skipReason: 'lockAgentUpgrade', agentVersion: '0.133.9', minAgentVersion: LOCK_MIN_AGENT_VERSION },
        });
        expect((cancelled.result as { error: string }).error).toBe(
          `Lock cancelled: the device's agent no longer supports Lock (agent 0.133.9; Lock needs ${LOCK_MIN_AGENT_VERSION} or later), so the lock was never sent.`,
        );

        // Not handed over later either, even after the agent is updated again.
        await setDevice(deviceId, { agentVersion: LOCK_MIN_AGENT_VERSION });
        expect((await reconnectAndClaim(deviceId)).map((c) => c.id)).not.toContain(row.id);
        expect((await lockRow(deviceId)).status).toBe('cancelled');
      });
    }
  }

  it('heartbeat path: a device that now reports macOS is not sent the lock, and the history says why', async () => {
    const deviceId = await seedOfflineDevice();
    const row = await queueLock('single', deviceId);
    await setDevice(deviceId, { osType: 'macos' });
    vi.useFakeTimers({ toFake: ['Date'], now: row.createdAt.getTime() + 5 * MINUTE });
    expect((await reconnectAndClaim(deviceId)).map((c) => c.id)).not.toContain(row.id);
    const cancelled = await lockRow(deviceId);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.result).toMatchObject({ reason: 'lock_no_longer_supported', detail: { skipReason: 'lockMacos', osType: 'macos' } });
    expect((cancelled.result as { error: string }).error).toBe(
      'Lock cancelled: the device now runs macOS, where Lock is not supported, so the lock was never sent.',
    );
  });
});
