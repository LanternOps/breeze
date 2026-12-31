/**
 * The numbers of the analytics page equal the Devices list their links open
 * (#15505), against real Postgres as `breeze_app` through the real auth
 * middleware: `GET /analytics/os-distribution` per type and version, and the
 * weeks of `GET /analytics/executive-summary`, each beside the total of
 * `POST /devices/query` under the filter the link carries
 * (`apps/web/src/components/dashboard/dashboardLinks.ts`).
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { devices, organizationUsers } from '../../db/schema';
import { analyticsRoutes } from '../../routes/analytics';
import { deviceRoutes } from '../../routes/devices';
import { clearPermissionCache } from '../../services/permissions';
import { createSite, setupTestEnvironment, type TestEnvironment } from './db-utils';

const app = new Hono().route('/analytics', analyticsRoutes).route('/devices', deviceRoutes);

const read = async (response: Response) => {
  const body = await response.json() as any;
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body;
};
const get = async (env: TestEnvironment, path: string) =>
  read(await app.request(`/analytics${path}`, { headers: { Authorization: `Bearer ${env.token}` } }));
const listed = async (env: TestEnvironment, conditions: unknown[], includeDecommissioned = false): Promise<number> =>
  (await read(await app.request('/devices/query', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      scope: {}, class: 'agent', page: 1, pageSize: 200, includeDecommissioned,
      filter: { operator: 'AND', conditions },
    }),
  }))).pagination.total;

const DAY = 24 * 60 * 60 * 1000;
/** The Monday 00:00 UTC two weeks before this week's: a whole week inside the twelve. */
function wholeWeek(): Date {
  const now = new Date();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return new Date(today - ((now.getUTCDay() + 6) % 7) * DAY - 14 * DAY);
}

it('each operating system and each week counts the devices its link lists', async () => {
  const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: [{ resource: 'devices', action: 'read' }] });
  const hidden = await createSite({ orgId: env.organization.id, name: 'hidden-site' });
  const start = wholeWeek();
  const next = new Date(start.getTime() + 7 * DAY);
  const lastMicrosecond = new Date(next.getTime() - 1).toISOString().replace('.999Z', '.999999Z');

  const add = async (enrolledAt: string, over: Partial<typeof devices.$inferInsert> = {}) => {
    const id = randomUUID();
    await getTestDb().insert(devices).values({
      id, agentId: id, hostname: `link-${id.slice(0, 8)}`, orgId: env.organization.id, siteId: env.site.id,
      osType: 'windows', osVersion: '11', status: 'online', architecture: 'amd64', agentVersion: '1.0.0', ...over,
    });
    // As text, so the microseconds reach the column.
    await getTestDb().execute(sql`UPDATE devices SET enrolled_at = ${enrolledAt}::timestamp WHERE id = ${id}`);
  };
  await add(new Date(start.getTime() - 1).toISOString(), { osVersion: '10' });
  await add(start.toISOString());
  await add(lastMicrosecond, { status: 'decommissioned' });
  await add(lastMicrosecond, { osType: 'linux', osVersion: ' 11' });
  await add(next.toISOString(), { osVersion: '11 Pro' });
  await add(start.toISOString(), { isEphemeral: true });
  await add(start.toISOString(), { siteId: hidden.id });

  const compare = async () => {
    const systems = await get(env, '/os-distribution') as Array<{ value: number; osType: string; osVersion: string }>;
    for (const { value, osType, osVersion } of systems) {
      expect(await listed(env, [
        { field: 'osType', operator: 'equals', value: osType },
        { field: 'osVersion', operator: 'equals', value: osVersion },
      ]), `${osType}|${osVersion}`).toBe(value);
    }
    const weeks = (await get(env, '/executive-summary')).data.trendData as Array<{ timestamp: string; value: number }>;
    for (const { timestamp, value } of weeks) {
      // The page reads the day of the label as UTC, whatever zone it names.
      expect(timestamp).toMatch(/^\d{4}-\d{2}-\d{2}[T ]00:00:00(\.0+)?(Z|\+00(:?00)?)?$/);
      const from = new Date(`${timestamp.slice(0, 10)}T00:00:00.000Z`);
      const to = new Date(from.getTime() + 7 * DAY - 1).toISOString().replace('.999Z', '.999999Z');
      expect(await listed(env, [
        { field: 'enrolledAt', operator: 'between', value: { from: from.toISOString(), to } },
      ], true), timestamp).toBe(value);
    }
    return { systems: systems.map((row) => row.value).sort(), weeks: weeks.map((row) => row.value) };
  };

  // Windows 11 is on both sites; the ends of the week fall in one week each.
  expect(await compare()).toEqual({ systems: [1, 1, 1, 2], weeks: [1, 4, 1] });

  await getTestDb().update(organizationUsers).set({ siteIds: [env.site.id] }).where(eq(organizationUsers.userId, env.user.id));
  await clearPermissionCache(env.user.id);
  expect(await compare()).toEqual({ systems: [1, 1, 1, 1], weeks: [1, 3, 1] });
});
