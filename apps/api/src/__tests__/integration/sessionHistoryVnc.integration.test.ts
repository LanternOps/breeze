/**
 * #15024: a desktop session that the viewer switched to VNC is one entry in the
 * session history, with the time on VNC and the way it really ended.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { devices, remoteSessions, tunnelSessions } from '../../db/schema';
import { remoteRoutes } from '../../routes/remote';
import { tunnelRoutes } from '../../routes/tunnels';
import { terminateDeviceRemoteSessions } from '../../services/remoteSessionTeardown';
import { createIntegrationTestClient } from './db-utils';
import { getTestDb } from './setup';

const app = new Hono().route('/remote', remoteRoutes).route('/tunnels', tunnelRoutes);
const at = (minute: number) => new Date(Date.UTC(2026, 11, 22, 10, minute));
type Row = {
  id: string; status: string; endReason: string | null; startedAt: string | null; endedAt: string | null;
  durationSeconds: number | null; vncSeconds: number | null; errorMessage: string | null;
};

async function seed() {
  const client = await createIntegrationTestClient(app, {
    scope: 'organization', sessionWithSecondFactor: true, rolePermissions: [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'execute' }, { resource: 'remote', action: 'access' }],
  });
  const { organization, site, user } = client.env;
  const [device] = await getTestDb().insert(devices).values({
    orgId: organization.id, siteId: site.id, agentId: randomUUID(), hostname: 'mac-1', status: 'online',
    osType: 'macos', osVersion: 'test', architecture: 'x86_64', agentVersion: 'test',
  }).returning({ id: devices.id });
  const owner = { orgId: organization.id, deviceId: device!.id, userId: user.id };
  /** WebRTC from 10:00 to 10:05, ended as a dropped peer. */
  const desktop = async (values: Partial<typeof remoteSessions.$inferInsert> = {}) => {
    const [row] = await getTestDb().insert(remoteSessions).values({
      ...owner, type: 'desktop', status: 'disconnected', startedAt: at(0), endedAt: at(5), endReason: 'peer_disconnected', ...values,
    }).returning({ id: remoteSessions.id });
    return row!.id;
  };
  const vnc = async (remoteSessionId: string | null, values: Partial<typeof tunnelSessions.$inferInsert>) => {
    const [row] = await getTestDb().insert(tunnelSessions).values({
      ...owner, type: 'vnc', status: 'disconnected', targetHost: '127.0.0.1', targetPort: 5900, remoteSessionId, ...values,
    }).returning({ id: tunnelSessions.id });
    return row!.id;
  };
  const close = async (tunnelId: string) => expect((await client.delete(`/tunnels/${tunnelId}`)).status).toBe(200);
  const history = async (query = '') => {
    const response = await client.get(`/remote/sessions/history${query}`);
    expect(response.status).toBe(200);
    return await response.json() as { data: Row[]; stats: Record<string, number> };
  };
  return { deviceId: device!.id, organization, desktop, vnc, close, history };
}

describe('the session history of a session that went on over VNC (#15024)', () => {
  it('has one entry with the whole time and the last end', async () => {
    const t = await seed();
    const id = await t.desktop();
    await t.vnc(id, { startedAt: at(6), endedAt: at(8), endReason: 'connection_lost' });
    await t.vnc(id, { startedAt: at(10), endedAt: at(20), endReason: 'viewer_closed' });
    const { data, stats } = await t.history();
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      id, status: 'disconnected', endReason: 'viewer_closed', endedAt: at(20).toISOString(), durationSeconds: 1200, vncSeconds: 720,
    });
    expect(stats).toMatchObject({ totalSessions: 1, totalDurationSeconds: 1200, avgDurationSeconds: 1200 });
  });

  it('stays active while the VNC part is open', async () => {
    const t = await seed();
    await t.vnc(await t.desktop({ durationSeconds: 300, errorMessage: 'peer gone' }), { status: 'active', startedAt: at(6) });
    expect((await t.history()).data[0]).toMatchObject({
      status: 'active', endReason: null, endedAt: null, durationSeconds: null, vncSeconds: null, errorMessage: null,
    });
  });

  it('counts as ended at an unknown time when nothing ended the VNC part for a day', async () => {
    const t = await seed();
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
    await t.vnc(await t.desktop({ durationSeconds: 300 }), { status: 'active', startedAt: hoursAgo(25), createdAt: hoursAgo(25) });
    const { data, stats } = await t.history();
    expect(data[0]).toMatchObject({ status: 'disconnected', endReason: null, endedAt: null, durationSeconds: null, vncSeconds: null });
    expect(stats).toMatchObject({ totalSessions: 1, totalDurationSeconds: 0 });
  });

  it('keeps the end of a tunnel that is closed again from a stale list, and ends an open one', async () => {
    const t = await seed();
    const ended = await t.vnc(await t.desktop(), { startedAt: at(6), endedAt: at(8), endReason: 'connection_lost', errorMessage: 'Relay send failed' });
    await t.close(ended);
    expect((await t.history()).data[0]).toMatchObject({
      endReason: 'connection_lost', endedAt: at(8).toISOString(), durationSeconds: 480, errorMessage: 'Relay send failed',
    });
    const open = await t.vnc(await t.desktop({ createdAt: new Date(Date.now() + 1000) }), { status: 'active', startedAt: at(6) });
    await t.close(open);
    expect((await t.history()).data[0]).toMatchObject({ status: 'disconnected', endReason: 'operator_ended' });
  });

  it('leaves a session alone that never was on VNC, or whose VNC never started', async () => {
    const t = await seed();
    await t.desktop({ durationSeconds: 300, endReason: 'operator_ended' });
    await t.vnc(null, { startedAt: at(0), endedAt: at(30), endReason: 'viewer_closed' });
    const failed = await t.desktop({ createdAt: at(0) });
    await t.vnc(failed, { status: 'failed', endedAt: at(7), endReason: 'start_failed' });
    const { data } = await t.history();
    expect(data).toHaveLength(2);
    expect(data.find((row) => row.id !== failed)).toMatchObject({ endReason: 'operator_ended', durationSeconds: 300, vncSeconds: null });
    expect(data.find((row) => row.id === failed)).toMatchObject({
      endReason: 'peer_disconnected', endedAt: at(5).toISOString(), durationSeconds: null, vncSeconds: null,
    });
  });

  it('sorts by the whole duration, filters by status, and finds one session (#15037)', async () => {
    const t = await seed();
    const short = await t.desktop({ durationSeconds: 300 });
    const long = await t.desktop();
    await t.vnc(long, { startedAt: at(6), endedAt: at(20), endReason: 'viewer_closed' });
    const none = await t.desktop({ status: 'failed', startedAt: null, endReason: 'never_connected' });
    const ids = async (query: string) => (await t.history(query)).data.map((row) => row.id);
    expect(await ids('?sort=duration&dir=desc')).toEqual([long, short, none]);
    expect(await ids('?sort=duration&dir=asc')).toEqual([short, long, none]);
    expect((await ids('?sort=started&dir=asc')).at(-1)).toBe(none);
    expect(await ids('?sort=device&dir=asc')).toHaveLength(3);
    expect(await ids('?status=failed')).toEqual([none]);
    const one = await t.history(`?sessionId=${short}`);
    expect(one).toMatchObject({
      data: [{ id: short, device: { orgId: t.organization.id, orgName: t.organization.name } }], stats: { totalSessions: 1 },
    });
  });

  it('leaves a session that goes on over VNC out of the list of the disconnected ones', async () => {
    const t = await seed();
    const ended = await t.desktop();
    await t.vnc(ended, { startedAt: at(6), endedAt: at(8) });
    await t.vnc(await t.desktop(), { status: 'active', startedAt: at(6) });
    const { data, stats } = await t.history('?status=disconnected');
    expect(data.map((row) => row.id)).toEqual([ended]);
    expect(stats).toMatchObject({ totalSessions: 1 });
    expect((await t.history()).data).toHaveLength(2);
  });

  it('says that the device was removed when that ended the VNC part', async () => {
    const t = await seed();
    await t.vnc(await t.desktop(), { status: 'active', startedAt: at(6) });
    await terminateDeviceRemoteSessions(t.deviceId);
    expect((await t.history()).data[0]).toMatchObject({ status: 'disconnected', endReason: 'device_removed' });
  });
});
