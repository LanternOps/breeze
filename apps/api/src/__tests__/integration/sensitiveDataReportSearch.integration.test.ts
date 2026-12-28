/**
 * GET /sensitive-data/report?search= against the real database: real sign-in
 * check, permissions and row security. No mocks.
 */
import './setup';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { devices, sensitiveDataFindings, sensitiveDataScans } from '../../db/schema';
import { sensitiveDataRoutes } from '../../routes/sensitiveData';
import { getTestDb } from './setup';
import { request, siteFixture } from './siteHttpFixtures';

const app = new Hono();
app.route('/sensitive-data', sensitiveDataRoutes);

const id = (n: number) => `77777777-7777-4777-8777-${String(n).padStart(12, '0')}`;

async function fixture() {
  const f = await siteFixture();
  const db = getTestDb();
  await db.update(devices).set({ displayName: 'Front Desk 100%' }).where(eq(devices.id, f.allowed.id));
  const add = async (device: { id: string; orgId: string }, rows: Array<{ n: number; path: string; day: number; risk?: string }>) => {
    const [scan] = await db.insert(sensitiveDataScans).values({ orgId: device.orgId, deviceId: device.id, status: 'completed' }).returning();
    await db.insert(sensitiveDataFindings).values(rows.map((row) => ({
      id: id(row.n), orgId: device.orgId, deviceId: device.id, scanId: scan!.id, filePath: row.path,
      dataType: 'pci', patternId: 'credit_card', risk: row.risk ?? 'high',
      remediationMetadata: { note: 'only-in-metadata' },
      lastSeenAt: new Date(Date.UTC(2026, 0, row.day)),
    })));
  };
  await add(f.allowed, [
    { n: 1, path: 'C:\\Payroll\\march_2026.xlsx', day: 1 },
    // Seen at the same moment: the id decides.
    { n: 2, path: 'C:\\payroll\\april.xlsx', day: 2 },
    { n: 3, path: 'D:\\PAYROLL\\may.xlsx', day: 2, risk: 'low' },
    { n: 4, path: 'C:\\other\\notes.txt', day: 3 },
  ]);
  await add(f.hidden, [{ n: 5, path: 'C:\\payroll\\hidden.xlsx', day: 4 }]);
  await add(f.foreign, [{ n: 6, path: 'C:\\payroll\\foreign.xlsx', day: 5 }]);
  const grants = [{ resource: 'devices', action: 'read' }];
  const near = await f.actor([f.allowedSite.id], grants);
  const nowhere = await f.actor([], grants);
  const everywhere = await f.actor(null, grants);
  const read = async (token: string, query: Record<string, string>) => {
    const res = await request(app, token, 'GET', `/sensitive-data/report?${new URLSearchParams(query)}`);
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const body = JSON.parse(text) as { data: Array<{ id: string }>; pagination: { total: number; totalPages: number; page: number; limit: number } };
    return { ids: body.data.map((row) => row.id), pagination: body.pagination };
  };
  return { near: near.token, nowhere: nowhere.token, everywhere: everywhere.token, read };
}

it('searches, orders and pages inside the organization and the sites of the person', async () => {
  const f = await fixture();

  // Any case; the newest first, then the id. The other site and the other organization have such a file too.
  expect(await f.read(f.near, { search: ' payroll ' })).toEqual({
    ids: [id(3), id(2), id(1)],
    pagination: { page: 1, limit: 50, total: 3, totalPages: 1 },
  });
  expect(await f.read(f.near, { search: 'payroll', limit: '2' })).toEqual({
    ids: [id(3), id(2)],
    pagination: { page: 1, limit: 2, total: 3, totalPages: 2 },
  });
  expect((await f.read(f.near, { search: 'payroll', limit: '2', page: '2' })).ids).toEqual([id(1)]);
  expect((await f.read(f.near, { search: 'payroll', risk: 'high' })).pagination.total).toBe(2);
  expect((await f.read(f.everywhere, { search: 'payroll' })).ids).toEqual([id(5), id(3), id(2), id(1)]);
  expect((await f.read(f.nowhere, { search: 'payroll' })).pagination.total).toBe(0);
});

it('finds a device by either name and takes the wildcards of LIKE as plain characters', async () => {
  const f = await fixture();
  const total = async (search: string) => (await f.read(f.everywhere, { search })).pagination.total;

  expect(await total('front desk')).toBe(4);
  expect(await total('VISIBLE-fix')).toBe(4);
  expect(await total('hidden-fixture')).toBe(1);
  expect(await total('%')).toBe(4);
  expect(await total('_')).toBe(1);
  expect(await total('payroll\\m')).toBe(2);
  // Not a field of the search.
  for (const text of ['only-in-metadata', 'credit_card', 'foreign']) expect(await total(text), text).toBe(0);
  // Without a text: all rows, as before.
  expect((await f.read(f.near, {})).ids).toEqual([id(4), id(3), id(2), id(1)]);
});
