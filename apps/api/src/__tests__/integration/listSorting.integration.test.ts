/**
 * `sort` and `order` of GET /api-keys, GET /orgs/organizations/:id/contacts and
 * GET /ai/admin/sessions on real rows: where empty values stand, what equal
 * values do at the edge of a page, and that upper and lower case do not count
 * are answers of PostgreSQL, not of a mocked query.
 */
import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { aiSessions, apiKeys, contacts } from '../../db/schema';
import { aiRoutes } from '../../routes/ai';
import { apiKeyRoutes } from '../../routes/apiKeys';
import { orgRoutes } from '../../routes/orgs';
import { createIntegrationTestClient, createOrganization, createUser, type IntegrationTestClient } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
/** One moment for every row, so that only the chosen column and the id decide. */
const AT = new Date('2026-10-01T10:00:00.000Z');
const at = (day: number) => new Date(Date.UTC(2026, 9, day));

let admin: IntegrationTestClient;
beforeEach(async () => {
  const app = new Hono().route('/api-keys', apiKeyRoutes).route('/orgs', orgRoutes).route('/ai', aiRoutes);
  admin = await createIntegrationTestClient(app, { scope: 'partner', sessionWithSecondFactor: true });
});

async function rows(path: string): Promise<Array<{ id: string } & Record<string, unknown>>> {
  const res = await admin.get(path);
  expect(res.status, path).toBe(200);
  return (await res.json() as { data: Array<{ id: string }> }).data;
}
const status = async (path: string) => (await admin.get(path)).status;

/** Ids of every page of two, in the order they came. */
async function walk(pathOf: (page: number) => string): Promise<string[]> {
  const ids: string[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const part = await rows(pathOf(page));
    ids.push(...part.map((row) => row.id));
    if (part.length < 2) return ids;
  }
  throw new Error('the pages do not end');
}
/** uuid order of PostgreSQL: the bytes, which is the order of the lower-case text. */
const up = (ids: string[]) => [...ids].sort((a, b) => (a < b ? -1 : 1));
const down = (ids: string[]) => up(ids).reverse();

describe('GET /api-keys', () => {
  async function key(name: string, extra: Partial<typeof apiKeys.$inferInsert> = {}) {
    const [row] = await getTestDb().insert(apiKeys).values({
      orgId: admin.env.organization.id, name, keyHash: randomUUID(), keyPrefix: `brz_${randomUUID().slice(0, 8)}`,
      createdBy: admin.env.user.id, createdAt: AT, ...extra,
    }).returning({ id: apiKeys.id });
    return row!.id;
  }

  runDb('without sort stays newest first, then by id, with the same fields', async () => {
    const same = [await key('b'), await key('a')];
    const newest = await key('c', { createdAt: at(20) });
    const answer = await admin.get('/api-keys');
    const body = await answer.json() as { data: Array<Record<string, unknown>> } & Record<string, unknown>;
    expect(body.data.map((row) => row.id)).toEqual([newest, ...down(same)]);
    expect(Object.keys(body)).toEqual(['data', 'pagination', 'mcpToolListDefault', 'isAdmin']);
    expect(Object.keys(body.data[0]!)).toEqual(['id', 'orgId', 'orgName', 'name', 'keyPrefix', 'scopes', 'expiresAt', 'lastUsedAt', 'usageCount', 'rateLimit',
      'createdBy', 'createdAt', 'updatedAt', 'status', 'source', 'principalType', 'mcpDomains', 'mcpToolListMode', 'mcpToolListModeEffective']);
  });

  runDb('pages through equal and empty values in both directions without a row twice or missing', async () => {
    const [early, same, never] = [
      await key('early', { lastUsedAt: at(1) }),
      [await key('x', { lastUsedAt: at(5) }), await key('y', { lastUsedAt: at(5) }), await key('z', { lastUsedAt: at(5) })],
      [await key('n1'), await key('n2'), await key('n3')],
    ];
    const walked = (order: string) => walk((page) => `/api-keys?sort=lastUsedAt&order=${order}&limit=2&page=${page}`);
    expect(await walked('asc')).toEqual([early, ...down(same), ...down(never)]);
    expect(await walked('desc')).toEqual([...down(same), early, ...down(never)]);
  });

  runDb('sorts every offered column: names without regard to case, and the status that is shown', async () => {
    const other = await createOrganization({ partnerId: admin.env.partner.id, name: 'aaa first' });
    const a = await key('alpha', { orgId: other.id, keyPrefix: 'brz_cccccccc', expiresAt: at(3), createdAt: at(9), status: 'revoked' });
    // Stored as active, and past its date: shown, and sorted, as expired.
    const b = await key('Bravo', { keyPrefix: 'brz_aaaaaaaa', expiresAt: new Date('2020-01-01T00:00:00Z'), createdAt: at(7) });
    const c = await key('charlie', { keyPrefix: 'brz_bbbbbbbb', createdAt: at(8), lastUsedAt: at(2) });
    const order = async (query: string) => (await rows(`/api-keys?${query}`)).map((row) => ({ [a]: 'a', [b]: 'b', [c]: 'c' })[row.id]).join('');
    expect(await order('sort=name')).toBe('abc');
    expect(await order('sort=name&order=desc')).toBe('cba');
    expect((await order('sort=organization'))[0]).toBe('a');
    expect(await order('sort=keyPrefix')).toBe('bca');
    expect(await order('sort=createdAt')).toBe('bca');
    expect(await order('sort=expiresAt')).toBe('bac');
    expect(await order('sort=expiresAt&order=desc')).toBe('abc');
    expect((await order('sort=lastUsedAt&order=desc'))[0]).toBe('c');
    expect(await order('sort=status')).toBe('cba');
  });

  runDb('refuses a name or a direction that is not on the list', async () => {
    expect(await status('/api-keys?sort=keyHash')).toBe(400);
    expect(await status('/api-keys?sort=name&order=up')).toBe(400);
  });
});

describe('GET /orgs/organizations/:id/contacts', () => {
  async function contact(name: string | null, extra: Partial<typeof contacts.$inferInsert> = {}) {
    const [row] = await getTestDb().insert(contacts).values({
      orgId: admin.env.organization.id, name, phone: '555', roles: [], createdAt: AT, ...extra,
    }).returning({ id: contacts.id });
    return row!.id;
  }
  const path = (query: string) => `/orgs/organizations/${admin.env.organization.id}/contacts?${query}`;

  runDb('without sort stays by name, then the oldest, then by id', async () => {
    const same = [await contact('Same'), await contact('Same')];
    const older = await contact('Same', { createdAt: new Date('2026-01-01T00:00:00Z') });
    const res = await admin.get(path(''));
    const body = await res.json() as { data: Array<{ id: string }> };
    expect(body.data.map((row) => row.id)).toEqual([older, ...up(same)]);
    expect(Object.keys(body)).toEqual(['data', 'pagination']);
  });

  runDb('pages through equal and empty values in both directions, and the total stays', async () => {
    const [first, same, none] = [
      await contact('n', { title: 'Accountant' }),
      // Upper and lower case do not count, so the three are equal.
      [await contact('n', { title: 'owner' }), await contact('n', { title: 'Owner' }), await contact('n', { title: 'OWNER' })],
      [await contact('n'), await contact('n', { title: '' }), await contact('n')],
    ];
    const walked = (order: string) => walk((page) => path(`sort=title&order=${order}&limit=2&page=${page}`));
    expect(await walked('asc')).toEqual([first, ...up(same), ...up(none)]);
    expect(await walked('desc')).toEqual([...up(same), first, ...up(none)]);
    expect(await (await admin.get(path('sort=title&limit=2'))).json()).toMatchObject({ pagination: { page: 1, limit: 2, total: 7 } });
  });

  runDb('sorts by name and e-mail without regard to case, inside the filter', async () => {
    const a = await contact('alpha', { email: 'Zoe@acme.test', roles: ['billing'] });
    const b = await contact('Bravo', { email: 'bob@acme.test', roles: ['billing'] });
    const c = await contact('charlie', { email: 'Cy@acme.test', roles: ['billing'] });
    await contact(null, { email: 'aaa@acme.test' });
    const order = async (query: string) => (await rows(path(`role=billing&${query}`))).map((row) => ({ [a]: 'a', [b]: 'b', [c]: 'c' })[row.id]).join('');
    expect(await order('sort=name')).toBe('abc');
    expect(await order('sort=name&order=desc')).toBe('cba');
    expect(await order('sort=email')).toBe('bca');
    expect((await rows(path('sort=name&order=desc'))).at(-1)).toMatchObject({ name: null });
  });

  runDb('refuses a name or a direction that is not on the list', async () => {
    expect(await status(path('sort=notes'))).toBe(400);
    expect(await status(path('sort=name&order=up'))).toBe(400);
  });
});

describe('GET /ai/admin/sessions', () => {
  async function session(extra: Partial<typeof aiSessions.$inferInsert> = {}) {
    const [row] = await getTestDb().insert(aiSessions).values({
      orgId: admin.env.organization.id, userId: admin.env.user.id, type: 'general', model: 'claude-x', createdAt: AT, ...extra,
    }).returning({ id: aiSessions.id });
    return row!.id;
  }
  const path = (query: string) => `/ai/admin/sessions?orgId=${admin.env.organization.id}&${query}`;

  runDb('without sort stays newest first, then by id', async () => {
    const same = [await session(), await session()];
    const newest = await session({ createdAt: at(20) });
    expect((await rows(path(''))).map((row) => row.id)).toEqual([newest, ...down(same)]);
  });

  runDb('pages through equal and empty values in both directions without a row twice or missing', async () => {
    const [first, same, none] = [
      await session({ title: 'Answer' }),
      [await session({ title: 'printer' }), await session({ title: 'Printer' }), await session({ title: 'PRINTER' })],
      [await session(), await session(), await session()],
    ];
    const walked = (order: string) => walk((page) => path(`sort=title&order=${order}&limit=2&offset=${(page - 1) * 2}`));
    expect(await walked('asc')).toEqual([first, ...down(same), ...down(none)]);
    expect(await walked('desc')).toEqual([...down(same), first, ...down(none)]);
  });

  runDb('sorts every offered column, and inside the flagged ones', async () => {
    const a = await session({ model: 'Alpha', turnCount: 3, totalCostCents: 20, status: 'closed', createdAt: at(2), flaggedAt: at(6) });
    const b = await session({ model: 'bravo', turnCount: 1, totalCostCents: 30, status: 'active', createdAt: at(3), flaggedAt: at(5) });
    const c = await session({ model: 'Charlie', turnCount: 20, totalCostCents: 3, status: 'expired', createdAt: at(1) });
    const order = async (query: string) => (await rows(path(query))).map((row) => ({ [a]: 'a', [b]: 'b', [c]: 'c' })[row.id]).join('');
    expect(await order('sort=model')).toBe('abc');
    expect(await order('sort=turns')).toBe('bac');
    expect(await order('sort=cost&order=desc')).toBe('bac');
    expect(await order('sort=status')).toBe('bac');
    expect(await order('sort=createdAt')).toBe('cab');
    expect(await order('sort=flaggedAt')).toBe('bac');
    expect(await order('sort=flaggedAt&order=desc')).toBe('abc');
    expect(await order('sort=turns&order=desc&flagged=true')).toBe('ab');
  });

  runDb('the place of a title that is not shown says nothing about it: it stands with the empty ones', async () => {
    const app = new Hono().route('/ai', aiRoutes);
    const orgAdmin = await createIntegrationTestClient(app, { scope: 'organization', sessionWithSecondFactor: true });
    const orgId = orgAdmin.env.organization.id;
    const staff = await createUser({ partnerId: orgAdmin.env.partner.id, orgId: null });
    const own = await session({ orgId, userId: orgAdmin.env.user.id, title: 'middle' });
    const hidden = [await session({ orgId, userId: staff.id, title: 'aaa' }), await session({ orgId, userId: staff.id, title: 'zzz' })];
    for (const order of ['asc', 'desc']) {
      const res = await orgAdmin.get(`/ai/admin/sessions?sort=title&order=${order}`);
      const data = (await res.json() as { data: Array<{ id: string; title: string | null }> }).data;
      expect(data.map((row) => [row.id, row.title])).toEqual([[own, 'middle'], ...down(hidden).map((id) => [id, null])]);
    }
  });

  runDb('refuses a name or a direction that is not on the list', async () => {
    expect(await status(path('sort=flagReason'))).toBe(400);
    expect(await status(path('sort=title&order=up'))).toBe(400);
  });
});
