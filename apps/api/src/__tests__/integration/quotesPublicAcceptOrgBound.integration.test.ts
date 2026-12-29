/**
 * Public quote accept is bound to the organizations its link resolves to.
 *
 * The accept link names a quote and the organization it was sent under. The
 * route walks that organization's merge history to the set of organizations
 * the quote may live under now, and accepts only a quote inside that set:
 *   1. a link for organization A that names a quote of organization B (same
 *      partner, no merge between them) answers 404 and changes nothing;
 *   2. the honest accept, link and quote in the same organization, converts;
 *   3. a link minted before its organization merged away still accepts the
 *      quote now living under the surviving organization.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { quotes, quoteLines, orgMergeEvents, invoices } from '../../db/schema';
import { createPartner, createOrganization } from './db-utils';
import { createQuoteAcceptToken } from '../../services/quoteAcceptToken';
import { quotesPublicRoutes } from '../../routes/quotesPublic';

const runDb = it.runIf(!!process.env.DATABASE_URL);

function app() {
  const a = new Hono();
  a.route('/quotes/public', quotesPublicRoutes); // mirrors index.ts mount
  return a;
}

const postJson = (path: string, body: unknown) =>
  app().request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function seedTwoOrgs() {
  return withSystemDbAccessContext(async () => {
    const partner = await createPartner();
    const orgA = await createOrganization({ partnerId: partner.id });
    const orgB = await createOrganization({ partnerId: partner.id });
    return { partnerId: partner.id, orgA: orgA.id, orgB: orgB.id };
  });
}

async function seedSentQuote(partnerId: string, orgId: string) {
  return withSystemDbAccessContext(async () => {
    const [q] = await db.insert(quotes).values({
      partnerId, orgId, currencyCode: 'USD', status: 'sent', quoteNumber: 'BOUND-2026-0001',
    }).returning({ id: quotes.id });
    await db.insert(quoteLines).values({
      quoteId: q!.id, orgId, sourceType: 'manual', description: 'Setup',
      quantity: '1', unitPrice: '250.00', lineTotal: '250.00',
      recurrence: 'one_time', taxable: false, customerVisible: true, sortOrder: 0,
    });
    return q!.id;
  });
}

const readQuote = async (quoteId: string) =>
  (await withSystemDbAccessContext(() => db.select().from(quotes).where(eq(quotes.id, quoteId))))[0]!;

describe('public quote accept — organization bound (real database)', () => {
  runDb('a link for organization A cannot accept a quote of organization B: 404, quote unchanged', async () => {
    const { partnerId, orgA, orgB } = await seedTwoOrgs();
    const quoteId = await seedSentQuote(partnerId, orgB);
    const { token } = await createQuoteAcceptToken({ quoteId, orgId: orgA, partnerId });
    const before = await readQuote(quoteId);

    const res = await postJson(`/quotes/public/${token}/accept`, { signerName: 'Wrong Org Wanda' });

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'QUOTE_NOT_FOUND' });
    const after = await readQuote(quoteId);
    expect(after.status).toBe('sent');
    expect(after.convertedInvoiceId).toBeNull();
    expect(after.publicResponseJti).toBeNull();
    expect(after.publicResponseConsumedAt).toBeNull();
    expect(after.updatedAt).toEqual(before.updatedAt);
    const issued = await withSystemDbAccessContext(() => db.select({ id: invoices.id }).from(invoices).where(eq(invoices.orgId, orgB)));
    expect(issued).toHaveLength(0);
  });

  runDb('the honest accept, link and quote in the same organization, converts the quote', async () => {
    const { partnerId, orgA } = await seedTwoOrgs();
    const quoteId = await seedSentQuote(partnerId, orgA);
    const { token } = await createQuoteAcceptToken({ quoteId, orgId: orgA, partnerId });

    const res = await postJson(`/quotes/public/${token}/accept`, { signerName: 'Prospect Pat' });

    expect(res.status).toBe(200);
    const after = await readQuote(quoteId);
    expect(after.status).toBe('converted');
    expect(after.convertedInvoiceId).toBeTruthy();
    expect(after.publicResponseOutcome).toBe('accepted');
  });

  runDb('a link minted before its organization merged away still accepts the quote under the survivor', async () => {
    const { partnerId, orgA, orgB } = await seedTwoOrgs();
    // The merge (A -> B) already re-parented the quote; the link still names A.
    const quoteId = await seedSentQuote(partnerId, orgB);
    await withSystemDbAccessContext(() => db.insert(orgMergeEvents).values({
      partnerId, loserOrgId: orgA, loserOrgName: 'Org A (merged)', survivorOrgId: orgB, summary: {},
    }));
    const { token } = await createQuoteAcceptToken({ quoteId, orgId: orgA, partnerId });

    const res = await postJson(`/quotes/public/${token}/accept`, { signerName: 'Merged Mel' });

    expect(res.status).toBe(200);
    const after = await readQuote(quoteId);
    expect(after.status).toBe('converted');
    expect(after.orgId).toBe(orgB);
  });
});
