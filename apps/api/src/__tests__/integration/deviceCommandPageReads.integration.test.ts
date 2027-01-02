/**
 * What the device page's command list and patch history read of
 * `device_commands`, on real Postgres: the device's own rows, however many
 * commands the rest of the fleet has had. The statements are the ones the
 * routes sent, planned again here.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/deviceCommandPageReads.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => [] as Array<{ query: string; params: unknown[] }>);
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<{ default: (...args: unknown[]) => unknown }>();
  const original = actual.default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) => original(url, {
    ...options,
    ...(options?.connection?.application_name === 'breeze-api'
      ? { debug: (_connection: number, query: string, params: unknown[]) => { sent.push({ query, params }); } }
      : {}),
  });
  return { ...actual, default: Object.assign(wrapped, original) };
});

import { deviceCommands, devices } from '../../db/schema';
import { authMiddleware } from '../../middleware/auth';
import { deviceRoutes } from '../../routes/devices';
import { createAccessToken } from '../../services/jwt';
import { setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const client = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
afterAll(() => client.end({ timeout: 5 }));

type Plan = { 'Node Type': string; 'Relation Name'?: string; Plans?: Plan[] };

/** The node type of each table read of `device_commands` in the plan of a statement. */
async function readsOf({ query, params }: { query: string; params: unknown[] }): Promise<string[]> {
  const [row] = await client.unsafe(`EXPLAIN (FORMAT JSON) ${query}`, params as never[]);
  const visit = (node: Plan): string[] => [
    ...(node['Relation Name'] === 'device_commands' ? [node['Node Type']] : []),
    ...(node.Plans ?? []).flatMap(visit),
  ];
  return visit((row!['QUERY PLAN'] as [{ Plan: Plan }])[0].Plan);
}

it.each([
  ['commands?limit=100', 'data'],
  ['patches/history?limit=100', 'history'],
])('GET /devices/:id/%s reads only the commands of the device, newest first', async (path, list) => {
  const env = await setupTestEnvironment({ scope: 'partner' });
  const addDevice = async () => (await getTestDb().insert(devices).values({
    orgId: env.organization.id,
    siteId: env.site.id,
    agentId: `page-reads-${randomUUID()}`,
    hostname: 'page-reads',
    osType: 'windows',
    osVersion: '11',
    architecture: 'x86_64',
    agentVersion: '0.0.0-test',
  }).returning({ id: devices.id }))[0]!.id;
  const [deviceId, otherId] = [await addDevice(), await addDevice()];

  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
  // Two share a created_at, so the id has to settle their order.
  const own = await getTestDb().insert(deviceCommands).values([1, 2, 2, 3].map((minute) => ({
    deviceId, type: 'patch_scan', status: 'completed', createdAt: at(minute), submittedOrgId: env.organization.id,
  }))).returning({ id: deviceCommands.id, createdAt: deviceCommands.createdAt });
  await getTestDb().execute(sql`
    INSERT INTO device_commands (device_id, type, payload, status)
    SELECT ${otherId}::uuid, 'patch_scan', '{}', 'completed' FROM generate_series(1, 20000)`);
  await getTestDb().execute(sql`ANALYZE device_commands`);

  const token = await createAccessToken({
    sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: null, partnerId: env.partner.id,
    scope: 'partner', mfa: true, aep: 1, mep: 1, sid: `it-${randomUUID()}`,
  });
  const app = new Hono().use('*', authMiddleware).route('/devices', deviceRoutes);
  sent.length = 0;
  const res = await app.request(`/devices/${deviceId}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status, await res.clone().text()).toBe(200);

  const body = (await res.json()) as Record<string, Array<{ id: string }>>;
  const newestFirst = own.sort((a, b) => +b.createdAt - +a.createdAt || (a.id < b.id ? 1 : -1)).map(({ id }) => id);
  expect(body[list]!.map(({ id }) => id)).toEqual(newestFirst);

  const statements = sent.filter(({ query }) => /^select\b.*\bfrom "device_commands"/s.test(query));
  expect(statements).toHaveLength(2); // the count and the page
  const reads = (await Promise.all(statements.map(readsOf))).flat();
  expect(reads.length).toBeGreaterThanOrEqual(2);
  expect(reads).not.toContain('Seq Scan');
});
