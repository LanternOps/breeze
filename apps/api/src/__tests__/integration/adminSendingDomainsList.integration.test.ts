/**
 * The pages, the order, the search and the total of the platform administrators'
 * list of sending domains, read from real Postgres inside a request context of
 * one partner, as the route reads it.
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inArray } from 'drizzle-orm';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { partnerSendingDomains } from '../../db/schema';
import { listAllSendingDomains, pageAllSendingDomains, type AdminSendingDomainPage } from '../../services/emailDomains/sendingDomainService';
import { createPartner } from './db-utils';

const SYSTEM_CTX: DbAccessContext = { scope: 'system', orgId: null, accessibleOrgIds: null, accessiblePartnerIds: null, userId: null };

describe('pageAllSendingDomains', () => {
  let tag: string;
  let alpha: string;
  let beta: string;

  /** As the route reads it: from within the request context of a person of one partner. */
  const page = (opts: Partial<AdminSendingDomainPage> = {}) => withDbAccessContext(
    { scope: 'partner', orgId: null, accessibleOrgIds: [], accessiblePartnerIds: [alpha], userId: null, currentPartnerId: alpha },
    () => pageAllSendingDomains({ limit: 50, offset: 0, search: tag, ...opts }),
  );
  const names = async (opts?: Partial<AdminSendingDomainPage>) => (await page(opts)).data.map((row) => row.domain.replace(`-${tag}.test`, ''));

  beforeEach(async () => {
    tag = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    alpha = (await createPartner({ name: `alpha ${tag}` })).id;
    beta = (await createPartner({ name: `Beta ${tag}` })).id;
    // All changed at the same moment: without the id as the last key the pages could repeat a row.
    const statusChangedAt = new Date('2026-09-01T00:00:00Z');
    const row = (partnerId: string, name: string, status: 'verified' | 'suspended' | 'pending') =>
      ({ partnerId, domain: `${name}-${tag}.test`, provider: 'fake', providerManaged: true, status, statusChangedAt } as const);
    await withDbAccessContext(SYSTEM_CTX, () => db.insert(partnerSendingDomains).values([
      row(beta, 'a', 'verified'), row(alpha, 'c', 'suspended'), row(beta, 'b', 'pending'), row(alpha, 'e', 'verified'), row(alpha, 'd', 'verified'),
    ]));
  });

  afterEach(async () => {
    await withDbAccessContext(SYSTEM_CTX, () => db.delete(partnerSendingDomains).where(inArray(partnerSendingDomains.partnerId, [alpha, beta])));
  });

  it('walks every domain once over the pages, in the order of the list without pages', async () => {
    const seen: string[] = [];
    for (const offset of [0, 2, 4]) {
      const { data, total } = await page({ limit: 2, offset });
      expect(total).toBe(5);
      seen.push(...data.map((row) => row.id));
    }
    expect(new Set(seen).size).toBe(5);
    const whole = (await listAllSendingDomains({ limit: 200 })).filter((row) => row.domain.includes(tag)).map((row) => row.id);
    expect(seen).toEqual(whole);
  });

  it('a page past the end is empty and still says how many there are', async () => {
    expect(await page({ offset: 50 })).toEqual({ data: [], total: 5 });
  });

  it('orders by domain, by partner without regard to case, and by status', async () => {
    expect(await names({ sort: 'domain' })).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(await names({ sort: 'domain', order: 'desc' })).toEqual(['e', 'd', 'c', 'b', 'a']);
    expect((await page({ sort: 'partner' })).data.map((row) => row.partnerId)).toEqual([alpha, alpha, alpha, beta, beta]);
    expect((await page({ sort: 'status' })).data.map((row) => row.status)).toEqual(['pending', 'suspended', 'verified', 'verified', 'verified']);
  });

  it('finds by part of the domain or of the partner, and counts what it found', async () => {
    expect(await page({ search: `BETA ${tag}`, sort: 'domain' })).toMatchObject({ total: 2, data: [{ partnerId: beta }, { partnerId: beta }] });
    expect(await page({ search: `C-${tag}` })).toMatchObject({ total: 1, data: [{ partnerId: alpha }] });
    expect(await page({ search: `beta ${tag}`, limit: 1 })).toMatchObject({ total: 2, data: [{}] });
  });

  it('takes a percent sign and an underscore as they are', async () => {
    expect((await page({ search: `%${tag}` })).total).toBe(0);
    expect((await page({ search: `_-${tag}` })).total).toBe(0);
  });
});
