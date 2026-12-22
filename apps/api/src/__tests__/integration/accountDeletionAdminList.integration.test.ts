/**
 * The admin list of account deletion requests pages over the requests the
 * caller can act on, not over all of them: a page is full while more exist,
 * and `total` counts what the pages hold.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { getTestDb } from './setup';
import { assignUserToOrganization, assignUserToPartner, createOrganization, createPartner, createRole } from './db-utils';
import { accountDeletionRequests, users } from '../../db/schema';

const caller = vi.hoisted(() => ({ auth: null as unknown }));
vi.mock('../../middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../middleware/auth')>()),
  authMiddleware: async (c: any, next: any) => {
    c.set('auth', caller.auth);
    await next();
  },
  requirePermission: () => async (_c: any, next: any) => next(),
}));

import { accountDeletionAdminRoutes } from '../../routes/auth/accountDeletion';

const DAY = 24 * 60 * 60_000;
let mine: { partnerId: string; requestIds: string[] };

/** A partner with `count` members who each made a request, the first one newest, at `newest`. */
async function seedPartner(count: number, newest: number) {
  const tdb = getTestDb();
  const partner = await createPartner();
  const role = await createRole({ scope: 'partner', partnerId: partner!.id });
  const members = await tdb
    .insert(users)
    .values(Array.from({ length: count }, (_, i) => ({
      partnerId: partner!.id, email: `m${i}-${partner!.id}@example.test`, name: `Member ${i}`, status: 'active' as const,
    })))
    .returning({ id: users.id });
  for (const member of members) await assignUserToPartner(member.id, partner!.id, role!.id);
  const rows = await tdb
    .insert(accountDeletionRequests)
    .values(members.map((member, i) => ({
      userId: member.id, requestedAt: new Date(newest - i * 1000), processBy: new Date(newest + 30 * DAY),
    })))
    .returning({ id: accountDeletionRequests.id });
  return { partnerId: partner!.id, requestIds: rows.map((row) => row.id) };
}

async function list(query: string) {
  const res = await accountDeletionAdminRoutes.request(`/account-deletion-requests?${query}`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { requests: Array<{ requestId: string }>; total: number };
  return { ids: body.requests.map((r) => r.requestId), total: body.total };
}

beforeEach(async () => {
  const now = Date.now();
  mine = await seedPartner(3, now - DAY);
  // Newer requests of another partner, enough to fill whole pages.
  await seedPartner(4, now);
  caller.auth = { scope: 'partner', partnerId: mine.partnerId, accessibleOrgIds: [], user: { id: 'admin' } };
});

describe('GET /admin/account-deletion-requests', () => {
  it('fills each page from the requests in reach and counts them', async () => {
    expect(await list('limit=2&offset=0')).toEqual({ ids: mine.requestIds.slice(0, 2), total: 3 });
    expect(await list('limit=2&offset=2')).toEqual({ ids: mine.requestIds.slice(2), total: 3 });
  });

  it('counts only the status that was asked for', async () => {
    expect(await list('status=cancelled')).toEqual({ ids: [], total: 0 });
  });

  it('an administrator with nobody in reach gets an empty list', async () => {
    caller.auth = { scope: 'organization', partnerId: null, accessibleOrgIds: [], user: { id: 'admin' } };
    expect(await list('limit=2')).toEqual({ ids: [], total: 0 });
  });

  it('reaches the members of accessible organizations once each, and of no other organization', async () => {
    const tdb = getTestDb();
    const { partnerId, requestIds } = mine;
    const [org, otherOrg] = [await createOrganization({ partnerId }), await createOrganization({ partnerId })];
    const orgRole = await createRole({ scope: 'organization', orgId: org!.id });
    const member = async (orgId: string, email: string) => {
      const [user] = await tdb.insert(users).values({ partnerId, orgId, email, name: email, status: 'active' }).returning({ id: users.id });
      await assignUserToOrganization(user!.id, orgId, orgRole!.id);
      const [request] = await tdb
        .insert(accountDeletionRequests)
        .values({ userId: user!.id, orgId, requestedAt: new Date(), processBy: new Date(Date.now() + 30 * DAY) })
        .returning({ id: accountDeletionRequests.id });
      return { userId: user!.id, requestId: request!.id };
    };
    const inOrg = await member(org!.id, 'in-org@example.test');
    await member(otherOrg!.id, 'other-org@example.test');

    caller.auth = { scope: 'organization', partnerId: null, accessibleOrgIds: [org!.id], user: { id: 'admin' } };
    expect(await list('limit=10')).toEqual({ ids: [inOrg.requestId], total: 1 });

    // Reachable through the partner and through the organization: listed once.
    const partnerRole = await createRole({ scope: 'partner', partnerId });
    await assignUserToPartner(inOrg.userId, partnerId, partnerRole!.id);
    caller.auth = { scope: 'partner', partnerId, accessibleOrgIds: [org!.id], user: { id: 'admin' } };
    expect(await list('limit=10')).toEqual({ ids: [inOrg.requestId, ...requestIds], total: 4 });
  });

  it('system scope pages over every request', async () => {
    caller.auth = { scope: 'system', partnerId: null, accessibleOrgIds: [], user: { id: 'admin' } };
    const page = await list('limit=5&offset=5');
    expect(page.total).toBe(7);
    expect(page.ids).toEqual(mine.requestIds.slice(1));
  });
});
