import './setup';

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getTestDb } from './setup';
import { setupTestEnvironment } from './db-utils';
import { devices, tunnelSessions } from '../../db/schema';

const { consumeWsTicketMock, sendCommandMock } = vi.hoisted(() => ({
  consumeWsTicketMock: vi.fn(),
  sendCommandMock: vi.fn(),
}));

vi.mock('../../services/remoteSessionAuth', () => ({ consumeWsTicket: consumeWsTicketMock }));
vi.mock('../../services/agentCommandAwait', () => ({ sendCommandToAgentAwaitResult: sendCommandMock }));
vi.mock('../../routes/agentWs', () => ({ isAgentConnected: vi.fn(() => true) }));
vi.mock('../../services/remoteAccessPolicy', () => ({ checkRemoteAccess: vi.fn(async () => ({ allowed: true })) }));
vi.mock('../../services/clientIp', () => ({ getTrustedClientIp: vi.fn(() => '203.0.113.10') }));

import { tunnelHttpRoutes } from '../../routes/tunnelHttp';

const runDb = it.runIf(!!process.env.DATABASE_URL);
type SessionFields = Partial<typeof tunnelSessions.$inferInsert>;

const app = new Hono().route('/api/v1/tunnel-http', tunnelHttpRoutes);
const answered = {
  status: 'completed',
  stdout: JSON.stringify({ status: 200, headers: { 'content-type': ['text/plain'] }, bodyB64: Buffer.from('ok').toString('base64') }),
};
const failed = (error: string) => ({ status: 'failed', error });

async function openSession() {
  const env = await setupTestEnvironment({ scope: 'organization' });
  const [device] = await getTestDb().insert(devices).values({
    orgId: env.organization.id, siteId: env.site.id, agentId: `tunnel-target-${randomUUID()}`, hostname: 'bridge',
    osType: 'linux', osVersion: 'test', architecture: 'x86_64', agentVersion: 'test', status: 'online', enrolledAt: new Date(),
  }).returning();
  const [session] = await getTestDb().insert(tunnelSessions).values({
    orgId: env.organization.id, userId: env.user.id, deviceId: device!.id, type: 'proxy', status: 'active',
    targetHost: '10.0.0.50', targetPort: 443, scheme: 'https',
  }).returning();
  const id = session!.id;
  let cookie = '';
  let page = '';
  /** What a new ticket does: "Try again" and a reload in the frame, or a new tab. */
  const enter = async (dest: 'iframe' | 'document' = 'iframe') => {
    consumeWsTicketMock.mockResolvedValueOnce({
      ok: true, sessionId: id, sessionType: 'tunnel-http', userId: env.user.id, expiresAt: Date.now() + 60_000,
    });
    const entered = await app.request(`/api/v1/tunnel-http/${id}/?__bzt=synthetic-ticket`, { headers: { 'sec-fetch-dest': dest } });
    cookie = entered.headers.get('set-cookie')!.match(/(bz_tunnel_[^=]+=[^;]+)/)![1]!;
    page = entered.headers.get('location')!;
    return entered;
  };
  await enter();

  const row = async () => {
    const [current] = await getTestDb()
      .select({ status: tunnelSessions.status, errorMessage: tunnelSessions.errorMessage })
      .from(tunnelSessions).where(eq(tunnelSessions.id, id));
    return current!;
  };
  const set = (values: SessionFields) => getTestDb().update(tunnelSessions).set(values).where(eq(tunnelSessions.id, id));
  /** One request; `during` runs while the agent is asked, after every gate. */
  const request = async (result: unknown, dest: string, during?: () => Promise<unknown>) => {
    sendCommandMock.mockImplementationOnce(async () => {
      await during?.();
      return result;
    });
    return app.request(page, { headers: { cookie, 'sec-fetch-dest': dest } });
  };
  return { row, set, request, enter };
}

describe('what the device did, on the tunnel session row (real PostgreSQL)', () => {
  beforeEach(() => vi.clearAllMocks());

  runDb('a failed page stores its code and leaves the session open; an answered page clears it', async () => {
    const { row, request } = await openSession();
    expect((await request(failed('target_timeout'), 'iframe')).status).toBe(503);
    expect(await row()).toEqual({ status: 'active', errorMessage: 'target_timeout' });
    // The last page is the one that counts.
    expect((await request(failed('target_refused'), 'iframe')).status).toBe(503);
    expect(await row()).toEqual({ status: 'active', errorMessage: 'target_refused' });
    // A part of a page changes nothing, whatever became of it.
    await request(failed('target_timeout'), 'image');
    await request(answered, 'script');
    expect(await row()).toEqual({ status: 'active', errorMessage: 'target_refused' });

    expect((await request(answered, 'iframe')).status).toBe(200);
    expect(await row()).toEqual({ status: 'active', errorMessage: null });
  });

  runDb('a new ticket starts without the code of the attempt before, so an agent failure is not told as the device\'s', async () => {
    const { row, set, request, enter } = await openSession();
    await request(failed('target_refused'), 'iframe');
    expect((await enter()).status).toBe(302);
    expect(await row()).toEqual({ status: 'active', errorMessage: null });
    expect((await request(failed('timeout waiting for agent command result'), 'iframe')).status).toBe(503);
    expect(await row()).toEqual({ status: 'active', errorMessage: null });
    // Any other reason stays.
    await set({ errorMessage: 'something else' });
    await enter();
    expect(await row()).toEqual({ status: 'active', errorMessage: 'something else' });
  });

  runDb('a tab\'s ticket leaves the code of the frame, and its pages change nothing', async () => {
    const { row, request, enter } = await openSession();
    await request(failed('target_refused'), 'iframe');
    await enter('document');
    await request(answered, 'document');
    await request(failed('target_timeout'), 'document');
    await request(failed('target_timeout'), 'iframe');
    expect(await row()).toEqual({ status: 'active', errorMessage: 'target_refused' });
  });

  runDb('an answer clears a code that was stored after the request had read the row', async () => {
    const { row, set, request } = await openSession();
    await request(answered, 'iframe', () => set({ errorMessage: 'target_timeout' }));
    expect(await row()).toEqual({ status: 'active', errorMessage: null });
  });

  runDb('never writes over how a session ended, also when it ends while the device is asked', async () => {
    const { row, set, request } = await openSession();
    await request(failed('target_timeout'), 'iframe', () => set({ status: 'disconnected', errorMessage: null }));
    expect(await row()).toEqual({ status: 'disconnected', errorMessage: null });

    await set({ status: 'active', errorMessage: 'target_refused' });
    await request(answered, 'iframe', () => set({ status: 'disconnected', errorMessage: 'agent_moved' }));
    expect(await row()).toEqual({ status: 'disconnected', errorMessage: 'agent_moved' });
  });

  runDb('never writes over another reason on an open session', async () => {
    const { row, set, request } = await openSession();
    await set({ errorMessage: 'something else' });
    await request(failed('target_timeout'), 'iframe');
    await request(answered, 'iframe');
    expect(await row()).toEqual({ status: 'active', errorMessage: 'something else' });
  });
});
