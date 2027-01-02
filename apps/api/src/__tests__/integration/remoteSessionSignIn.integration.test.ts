/**
 * A live remote session ends when the sign-in it was opened from ends, decided
 * from PostgreSQL alone. Every "sign-out" here commits only the durable part
 * (`revokeAllSessionsForTerminalLogout`) and never writes the Redis cutoff, so
 * a pass cannot come from Redis.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withSystemDbAccessContext } from '../../db';
import { devices, remoteSessions, tunnelSessions, users } from '../../db/schema';
import { revalidateTunnelSession } from '../../routes/tunnelWs';
import { advanceUserEpochs } from '../../services/authLifecycle';
import { createRemoteSession } from '../../services/remoteSessionCreate';
import {
  authorizeLiveRemoteSessionAccess,
  authorizeRemoteSessionContinuation,
  revalidateRemoteWsAuthority,
} from '../../services/remoteWsAuthorization';
import { revokeAllSessionsForTerminalLogout } from '../../services/terminalLogout';
import { revokeAllUserTokens } from '../../services/tokenRevocation';
import { setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL && !!process.env.REDIS_URL);

async function technicianWithDevice() {
  const env = await setupTestEnvironment({
    rolePermissions: [
      { resource: 'remote', action: 'access' },
      { resource: 'devices', action: 'execute' },
    ],
  });
  const [device] = await getTestDb().insert(devices).values({
    orgId: env.organization.id,
    siteId: env.site.id,
    agentId: `sign-in-${randomUUID()}`,
    hostname: 'synthetic-sign-in',
    osType: 'linux',
    osVersion: 'test',
    architecture: 'x64',
    agentVersion: 'test',
    status: 'online',
  }).returning({ id: devices.id });
  return { env, deviceId: device!.id, userId: env.user.id, orgId: env.organization.id };
}

type Technician = Awaited<ReturnType<typeof technicianWithDevice>>;

/** The durable half of a sign-out. The Redis cutoff is deliberately not written. */
function signOutInPostgresOnly(userId: string) {
  return getTestDb().transaction((tx) => revokeAllSessionsForTerminalLogout(tx as never, userId));
}

async function openRemote(t: Technician, type: 'terminal' | 'desktop') {
  const session = await withSystemDbAccessContext(() => createRemoteSession('remote', {
    deviceId: t.deviceId, orgId: t.orgId, userId: t.userId, type,
  }));
  await getTestDb().update(remoteSessions).set({ status: 'active' }).where(eq(remoteSessions.id, session.id));
  return { sessionId: session.id, sessionType: type, userId: t.userId };
}

async function openTunnel(t: Technician, type: 'vnc' | 'proxy') {
  const session = await withSystemDbAccessContext(() => createRemoteSession('tunnel', {
    deviceId: t.deviceId, orgId: t.orgId, userId: t.userId, type, status: 'active',
    targetHost: '127.0.0.1', targetPort: 5900,
  }));
  return { tunnelId: session.id, conn: { userId: t.userId, deviceId: t.deviceId, tunnelType: type } };
}

describe('a live remote session follows the sign-in it was opened from', () => {
  runDb.each(['terminal', 'desktop'] as const)('ends an open %s after a sign-out Redis never heard of', async (type) => {
    const technician = await technicianWithDevice();
    const subject = await openRemote(technician, type);
    await expect(revalidateRemoteWsAuthority(subject)).resolves.toEqual({ ok: true });

    await signOutInPostgresOnly(technician.userId);

    await expect(revalidateRemoteWsAuthority(subject)).resolves.toEqual({
      ok: false, status: 403, reason: 'credential_revoked',
    });
    // The viewer token's own way in (tickets, polls) follows the same rule.
    await expect(authorizeLiveRemoteSessionAccess(subject)).resolves.toMatchObject({
      ok: false, status: 403, reason: 'credential_revoked',
    });
  });

  runDb.each(['vnc', 'proxy'] as const)('ends an open %s tunnel after a sign-out Redis never heard of', async (type) => {
    const technician = await technicianWithDevice();
    const { tunnelId, conn } = await openTunnel(technician, type);
    await expect(revalidateTunnelSession(tunnelId, conn)).resolves.toEqual({ ok: true });

    await signOutInPostgresOnly(technician.userId);

    await expect(revalidateTunnelSession(tunnelId, conn)).resolves.toEqual({
      ok: false, reason: 'credential_revoked',
    });
    // Every proxied request and every new ticket asks the same question.
    await expect(authorizeRemoteSessionContinuation({
      sessionId: tunnelId, sessionType: 'tunnel', userId: technician.userId,
    })).resolves.toMatchObject({ ok: false, reason: 'credential_revoked' });
  });

  runDb('refuses a session whose own sign-in ended while it was being created', async () => {
    const technician = await technicianWithDevice();
    const [{ authEpoch, mfaEpoch } = { authEpoch: 0, mfaEpoch: 0 }] = await getTestDb()
      .select({ authEpoch: users.authEpoch, mfaEpoch: users.mfaEpoch })
      .from(users).where(eq(users.id, technician.userId));
    // The request carries a token from before; the sign-out commits first.
    await signOutInPostgresOnly(technician.userId);
    const session = await withSystemDbAccessContext(() => createRemoteSession('remote', {
      deviceId: technician.deviceId, orgId: technician.orgId, userId: technician.userId, type: 'terminal',
      authEpochSnapshot: authEpoch, mfaEpochSnapshot: mfaEpoch,
    }));
    await expect(revalidateRemoteWsAuthority({
      sessionId: session.id, sessionType: 'terminal', userId: technician.userId,
    })).resolves.toMatchObject({ ok: false, reason: 'credential_revoked' });
  });

  runDb('a row without a record is judged by the Redis cutoff', async () => {
    const technician = await technicianWithDevice();
    const [row] = await getTestDb().insert(remoteSessions).values({
      deviceId: technician.deviceId, orgId: technician.orgId, userId: technician.userId,
      type: 'terminal', status: 'active', createdAt: new Date(Date.now() - 60_000),
    }).returning({ id: remoteSessions.id, authEpochSnapshot: remoteSessions.authEpochSnapshot });
    expect(row!.authEpochSnapshot).toBeNull();
    const subject = { sessionId: row!.id, sessionType: 'terminal' as const, userId: technician.userId };
    await expect(revalidateRemoteWsAuthority(subject)).resolves.toEqual({ ok: true });

    await revokeAllUserTokens(technician.userId);
    await expect(revalidateRemoteWsAuthority(subject)).resolves.toMatchObject({
      ok: false, reason: 'credential_revoked',
    });
  });

  runDb('ends an open terminal and an open tunnel after a factor change Redis never heard of', async () => {
    const technician = await technicianWithDevice();
    const terminal = await openRemote(technician, 'terminal');
    const { tunnelId, conn } = await openTunnel(technician, 'vnc');

    await getTestDb().transaction((tx) => advanceUserEpochs(tx as never, technician.userId, { mfa: true }));

    await expect(revalidateRemoteWsAuthority(terminal)).resolves.toMatchObject({ ok: false, reason: 'credential_revoked' });
    await expect(revalidateTunnelSession(tunnelId, conn)).resolves.toEqual({ ok: false, reason: 'credential_revoked' });
  });

  runDb('leaves a colleague and a session opened after the next sign-in alone', async () => {
    const [technician, colleague] = [await technicianWithDevice(), await technicianWithDevice()];
    const colleagueSession = await openRemote(colleague, 'terminal');

    await signOutInPostgresOnly(technician.userId);
    const after = await openRemote(technician, 'terminal');

    await expect(revalidateRemoteWsAuthority(after)).resolves.toEqual({ ok: true });
    await expect(revalidateRemoteWsAuthority(colleagueSession)).resolves.toEqual({ ok: true });
  });
});
