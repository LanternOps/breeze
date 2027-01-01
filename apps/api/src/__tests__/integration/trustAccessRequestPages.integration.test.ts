// The inbox of trust page access requests, page by page: order, total and search against the real database, and
// that a page shows a caller exactly the organizations the whole list shows them.
import './setup';

import { beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { getTestDb } from './setup';
import { withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { ensureTrustPage } from '../../services/trustPage/publication';
import { listAccessRequests, pageAccessRequests, type AccessRequestPageQuery } from '../../services/trustPage/access/requests';

type Status = 'pending_verification' | 'pending_approval' | 'approved' | 'denied' | 'revoked';
interface Org { partnerId: string; orgId: string; userId: string; pageId: string }
const NOW = new Date('2026-11-01T00:00:00Z');

async function seedOrg(): Promise<Org> {
  const t = getTestDb();
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const one = async (query: ReturnType<typeof sql>) => ((await t.execute(query)) as unknown as Array<{ id: string }>)[0]!.id;
  const partnerId = await one(sql`INSERT INTO partners (name, slug, status, trust_state) VALUES ('Northwind IT', ${`pages-${suffix}`}, 'active', 'trusted') RETURNING id`);
  const userId = await one(sql`INSERT INTO users (partner_id, email, name, status) VALUES (${partnerId}, ${`pages-${suffix}@example.com`}, 'Pages Admin', 'active') RETURNING id`);
  const orgId = await one(sql`INSERT INTO organizations (partner_id, name, slug, status, currency_code) VALUES (${partnerId}, 'Acme Dental', ${`acme-${suffix}`}, 'active', 'USD') RETURNING id`);
  const page = await withSystemDbAccessContext(() => ensureTrustPage(orgId, userId));
  return { partnerId, orgId, userId, pageId: page.id };
}

async function seedRequest(org: Org, n: number, status: Status, over: { name?: string; company?: string; createdAt?: string; grantExpiresAt?: string; updatedAt?: string } = {}) {
  const createdAt = over.createdAt ?? new Date(Date.UTC(2026, 9, 1, 0, n)).toISOString();
  await getTestDb().execute(sql`INSERT INTO trust_page_access_requests
    (trust_page_id, org_id, requester_email, requester_name, requester_company, purpose, status, email_verified_at, decided_at, granted_document_ids, grant_expires_at, created_at, updated_at)
    VALUES (${org.pageId}, ${org.orgId}, ${`r${n}@ins.example`}, ${over.name ?? `Name ${n}`}, ${over.company ?? 'Example Insurance'}, 'Underwriting review',
      ${status}, ${status === 'pending_verification' ? null : createdAt}::timestamptz, ${status.startsWith('pending') ? null : createdAt}::timestamptz,
      ${status === 'approved' ? sql`ARRAY[gen_random_uuid()]` : sql`NULL`}, ${over.grantExpiresAt ?? null}::timestamptz, ${createdAt}::timestamptz, ${over.updatedAt ?? createdAt}::timestamptz)`);
}

const partnerOf = (org: Org): DbAccessContext => ({ scope: 'partner', orgId: null, accessibleOrgIds: [org.orgId], accessiblePartnerIds: [org.partnerId], userId: org.userId });
const read = (org: Org, query: Partial<AccessRequestPageQuery> = {}, as: DbAccessContext = partnerOf(org)) =>
  withDbAccessContext(as, () => pageAccessRequests(org.orgId, { limit: 50, offset: 0, ...query }, NOW));
const names = (answer: Awaited<ReturnType<typeof pageAccessRequests>>) => answer.requests.map((r) => r.requesterName);

describe('pages of trust access requests (real DB)', () => {
  let org: Org;
  beforeEach(async () => { org = await seedOrg(); });

  it('holds more than 100: each request is on one page, and every page names the same total', async () => {
    // All of one moment: only the id tells them apart.
    for (let n = 0; n < 120; n += 1) await seedRequest(org, n, 'denied', { createdAt: '2026-10-01T00:00:00Z' });
    const pages = [await read(org), await read(org, { offset: 50 }), await read(org, { offset: 100 })];
    expect(pages.map((p) => p.requests.length)).toEqual([50, 50, 20]);
    expect(pages.map((p) => p.total)).toEqual([120, 120, 120]);
    expect(new Set(pages.flatMap((p) => p.requests.map((r) => r.id))).size).toBe(120);
  });

  it('puts the open requests first, then the newest, whatever their age', async () => {
    await seedRequest(org, 1, 'pending_approval');
    await seedRequest(org, 2, 'pending_verification');
    await seedRequest(org, 3, 'approved', { grantExpiresAt: '2026-11-05T00:00:00Z' });
    await seedRequest(org, 4, 'pending_approval');
    await seedRequest(org, 5, 'denied');
    expect(names(await read(org))).toEqual(['Name 4', 'Name 1', 'Name 2', 'Name 5', 'Name 3']);
  });

  it('sorts all of them by a chosen column, and by when they lapse as the row says it', async () => {
    await seedRequest(org, 1, 'approved', { name: 'beta', grantExpiresAt: '2026-11-05T00:00:00Z' });
    await seedRequest(org, 2, 'approved', { name: 'Alpha', grantExpiresAt: '2026-11-03T00:00:00Z' });
    await seedRequest(org, 3, 'pending_verification', { name: 'gamma', updatedAt: '2026-11-03T12:00:00Z' });
    await seedRequest(org, 4, 'denied', { name: 'delta' });
    expect(names(await read(org, { sort: 'requester' }))).toEqual(['Alpha', 'beta', 'delta', 'gamma']);
    for (const order of ['asc', 'desc'] as const) {
      const shown = (await read(org, { sort: 'expires', order })).requests;
      const times = shown.slice(0, 3).map((r) => Date.parse(r.expiresAt!));
      expect(times).toEqual([...times].sort((a, b) => (order === 'asc' ? a - b : b - a)));
      expect(shown[3]!.expiresAt).toBeNull();
    }
    expect((await read(org, { sort: 'status', order: 'desc' })).requests[0]!.status).toBe('denied');
  });

  it('counts what the search and the status match, and takes % as a letter', async () => {
    await seedRequest(org, 1, 'pending_approval', { company: '100% Cover' });
    await seedRequest(org, 2, 'denied', { company: '100 Cover' });
    await seedRequest(org, 3, 'denied', { name: 'Somebody else' });
    expect(await read(org, { search: '100%' })).toMatchObject({ total: 1, requests: [{ requesterName: 'Name 1' }] });
    expect(await read(org, { search: 'R3@INS', limit: 1 })).toMatchObject({ total: 1 });
    expect(await read(org, { search: 'cover', status: 'denied' })).toMatchObject({ total: 1, requests: [{ requesterName: 'Name 2' }] });
  });

  it('shows each kind of caller what the whole list shows them', async () => {
    const other = await seedOrg();
    await seedRequest(org, 1, 'pending_approval');
    await seedRequest(other, 2, 'pending_approval');
    const callers: Array<[DbAccessContext, number]> = [
      [partnerOf(org), 1],
      [partnerOf(other), 0],
      [{ scope: 'organization', orgId: other.orgId, accessibleOrgIds: [other.orgId], accessiblePartnerIds: [], userId: other.userId }, 0],
      [{ scope: 'system', orgId: null, accessibleOrgIds: null, accessiblePartnerIds: null, userId: null } as DbAccessContext, 1],
    ];
    for (const [caller, seen] of callers) {
      const page = await read(org, {}, caller);
      const whole = await withDbAccessContext(caller, () => listAccessRequests(org.orgId, undefined, NOW));
      expect(page.total).toBe(seen);
      expect(page.requests).toEqual(whole);
      expect(page.requests).toHaveLength(seen);
    }
  });
});
