/**
 * `GET /devices/:id/alerts` says until when an alert is suppressed, in the form
 * that `GET /alerts` uses. Both are read here for the same alerts: a
 * suppression with an end, one without an end, and an alert that is not
 * suppressed. The last two both have no time; only the status tells them apart.
 */
import './setup';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { alerts } from '../../db/schema';
import { alertRoutes } from '../../routes/alerts';
import { deviceRoutes } from '../../routes/devices';
import { createDevice, createIntegrationTestClient } from './db-utils';
import { getTestDb } from './setup';

const app = new Hono().route('/alerts', alertRoutes).route('/devices', deviceRoutes);

it.runIf(!!process.env.DATABASE_URL)('sends the same suppressedUntil as the alert list', async () => {
  const client = await createIntegrationTestClient(app);
  const { organization, site } = client.env;
  const device = await createDevice({ orgId: organization.id, siteId: site.id });
  const until = new Date('2027-05-01T08:30:00.000Z');
  const base = { orgId: organization.id, deviceId: device.id, severity: 'high' as const };
  await getTestDb().insert(alerts).values([
    { ...base, title: 'until a time', status: 'suppressed', suppressedUntil: until },
    { ...base, title: 'forever', status: 'suppressed', suppressedUntil: null },
    { ...base, title: 'open', status: 'active' },
  ]);

  const read = async (path: string) => {
    const res = await client.get(path);
    expect(res.status, await res.clone().text()).toBe(200);
    const { data } = await res.json() as { data: Array<{ title: string; status: string; suppressedUntil?: string | null }> };
    return Object.fromEntries(data.map((alert) => [alert.title, [alert.status, alert.suppressedUntil]]));
  };
  const onDevice = await read(`/devices/${device.id}/alerts`);
  expect(onDevice).toEqual({
    'until a time': ['suppressed', until.toISOString()],
    forever: ['suppressed', null],
    open: ['active', null],
  });
  expect(onDevice).toEqual(await read(`/alerts?deviceId=${device.id}&orgId=${organization.id}`));
});
