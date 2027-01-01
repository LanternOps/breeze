import './setup';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { quotes, quoteAcceptances, quoteRecipients } from '../../db/schema/quotes';
import { invoices } from '../../db/schema/invoices';
import { createPartner, createOrganization } from './db-utils';
import { createQuote, addManualLine } from '../../services/quoteService';
import { sendQuote } from '../../services/quoteLifecycle';
import { acceptQuote } from '../../services/quoteAcceptService';
import { quoteRoutes as portalQuoteRoutes } from '../../routes/portal/quotes';

// These exercise the SERVICE layer the portal routes call. The portal middleware
// (routes/portal/auth.ts) establishes an ORGANIZATION scope with NO partner access
// (accessiblePartnerIds: []) — the create/send side is the MSP's (system) and only
// accept/decline/pay run under the portal user's scope.
const runDb = it.runIf(!!process.env.DATABASE_URL);

describe('portal quotes (org-scoped)', () => {
  runDb('portal accept records the portal user identity as signer + converts (system sub-context)', async () => {
    const fx = await withSystemDbAccessContext(async () => {
      const partner = await createPartner(); const org = await createOrganization({ partnerId: partner.id });
      return { partnerId: partner.id, orgId: org.id };
    });
    const actor = { userId: null, partnerId: fx.partnerId, accessibleOrgIds: [fx.orgId] };
    // MSP side (create + send) runs in system scope, mirroring the dashboard.
    const created = await withSystemDbAccessContext(() => createQuote({ orgId: fx.orgId, currencyCode: 'USD' }, actor));
    await withSystemDbAccessContext(() => addManualLine(created.id, { sourceType: 'manual', description: 'Setup', quantity: 1, unitPrice: 100, taxable: false, customerVisible: true, recurrence: 'one_time' } as any, actor));
    await withSystemDbAccessContext(() => sendQuote(created.id, actor));

    // Regression guard (#1483 review): acceptQuote auto-issues the converted invoice,
    // which writes the partner-axis partner_invoice_sequences counter. The real portal
    // context has NO partner access, so a BARE call under that scope rolls back on an
    // RLS WITH CHECK violation — the handler MUST escape to a system sub-context.
    const portalCtx: DbAccessContext = { scope: 'organization', orgId: fx.orgId, accessibleOrgIds: [fx.orgId], accessiblePartnerIds: [], userId: null };
    await expect(
      withDbAccessContext(portalCtx, () => acceptQuote({ quoteId: created.id, signerName: 'Bare' }))
    ).rejects.toThrow();
    const [stillSent] = await withSystemDbAccessContext(() => db.select().from(quotes).where(eq(quotes.id, created.id)));
    expect(stillSent!.status).toBe('sent'); // the failed attempt rolled back — no orphan invoice/acceptance
    const orphans = await withSystemDbAccessContext(() => db.select({ id: invoices.id }).from(invoices).where(eq(invoices.orgId, fx.orgId)));
    expect(orphans).toHaveLength(0);

    // The real portal handler wraps acceptQuote in runOutsideDbContext(withSystemDbAccessContext(...)).
    const res = await withSystemDbAccessContext(() => acceptQuote({ quoteId: created.id, signerName: 'Portal Pat', signerEmail: 'pat@org.example' }));
    const [acc] = await withSystemDbAccessContext(() => db.select().from(quoteAcceptances).where(eq(quoteAcceptances.id, res.acceptanceId)));
    expect(acc!.signerName).toBe('Portal Pat');
    const [q] = await withSystemDbAccessContext(() => db.select().from(quotes).where(eq(quotes.id, created.id)));
    expect(q!.status).toBe('converted');
  });

  runDb('another org cannot read this org quote (RLS hides it under portal scope)', async () => {
    const fx = await withSystemDbAccessContext(async () => {
      const pA = await createPartner(); const oA = await createOrganization({ partnerId: pA.id });
      const pB = await createPartner(); const oB = await createOrganization({ partnerId: pB.id });
      const [qA] = await db.insert(quotes).values({ partnerId: pA.id, orgId: oA.id, currencyCode: 'USD', status: 'sent' }).returning({ id: quotes.id });
      return { orgB: oB.id, quoteA: qA!.id };
    });
    // Real portal scope: org-only, no partner access.
    const ctxB: DbAccessContext = { scope: 'organization', orgId: fx.orgB, accessibleOrgIds: [fx.orgB], accessiblePartnerIds: [], userId: null };
    const visible = await withDbAccessContext(ctxB, () => db.select({ id: quotes.id }).from(quotes).where(eq(quotes.id, fx.quoteA)));
    expect(visible).toHaveLength(0);
  });

  // Through the real routes, in the org-scoped context the portal auth gives
  // them: quote_recipients must be readable there, or nobody could ever sign.
  function portalApp(orgId: string, email: string) {
    const ctx: DbAccessContext = { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null };
    const a = new Hono();
    a.use('*', async (c, next) => {
      c.set('portalAuth', {
        user: { id: 'pu1', orgId, email, name: 'Customer', contactId: null, receiveNotifications: true, status: 'active' },
        token: 't', authMethod: 'bearer', timezone: 'UTC',
      });
      return withDbAccessContext(ctx, () => next());
    });
    a.route('/portal', portalQuoteRoutes);
    return a;
  }

  runDb.each([
    ['only monthly lines', ['monthly'], false],
    ['monthly and one-time lines', ['monthly', 'one_time'], true],
  ] as const)('%s: the page says who may accept, and the acceptance says whether an invoice went out', async (_label, recurrences, issued) => {
    const fx = await withSystemDbAccessContext(async () => {
      const partner = await createPartner(); const org = await createOrganization({ partnerId: partner.id });
      return { partnerId: partner.id, orgId: org.id };
    });
    const actor = { userId: null, partnerId: fx.partnerId, accessibleOrgIds: [fx.orgId] };
    const created = await withSystemDbAccessContext(() => createQuote({ orgId: fx.orgId, currencyCode: 'USD' }, actor));
    for (const recurrence of recurrences) {
      await withSystemDbAccessContext(() => addManualLine(created.id, { sourceType: 'manual', description: recurrence, quantity: 1, unitPrice: 100, taxable: false, customerVisible: true, recurrence } as any, actor));
    }
    await withSystemDbAccessContext(() => sendQuote(created.id, actor));
    await withSystemDbAccessContext(() => db.insert(quoteRecipients).values({ quoteId: created.id, orgId: fx.orgId, email: 'buyer@example.com' }));
    const url = `/portal/quotes/${created.id}`;
    const accept = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ signerName: 'Customer' }) };

    const colleague = portalApp(fx.orgId, 'colleague@example.com');
    const colleaguePage = await colleague.request(url);
    expect(colleaguePage.status).toBe(200);
    expect((await colleaguePage.json()).data.canAccept).toBe(false);
    expect((await colleague.request(`${url}/accept`, accept)).status).toBe(403);

    const buyer = portalApp(fx.orgId, 'Buyer@Example.com');
    expect((await (await buyer.request(url)).json()).data.canAccept).toBe(true);
    const accepted = await buyer.request(`${url}/accept`, accept);
    expect(accepted.status).toBe(200);
    const { data } = await accepted.json();
    expect(data).toMatchObject({ status: 'converted', invoiceIssued: issued });

    // What the flag stands for: whether the customer can open that invoice.
    const [invoice] = await withSystemDbAccessContext(() => db.select({ status: invoices.status }).from(invoices).where(eq(invoices.id, data.invoiceId)));
    expect(invoice!.status).toBe(issued ? 'sent' : 'draft');
  });

  runDb('the list: pages with a total, newest first, every person of the customer, never a draft or another customer', async () => {
    const fx = await withSystemDbAccessContext(async () => {
      const partner = await createPartner();
      const org = await createOrganization({ partnerId: partner.id });
      const other = await createOrganization({ partnerId: partner.id });
      const row = (orgId: string, title: string, over: Partial<typeof quotes.$inferInsert> = {}) => ({
        partnerId: partner.id, orgId, currencyCode: 'USD', status: 'sent' as const, title,
        issueDate: '2026-09-01', createdAt: new Date('2026-09-01T10:00:00Z'), ...over,
      });
      // 103 of one day and one moment: only the id tells their order.
      const same = await db.insert(quotes)
        .values(Array.from({ length: 103 }, (_, n) => row(org.id, `same ${n}`))).returning({ id: quotes.id });
      const [newest] = await db.insert(quotes).values(row(org.id, 'newest', { issueDate: '2026-10-01' })).returning({ id: quotes.id });
      await db.insert(quotes).values([
        row(org.id, 'draft', { status: 'draft', issueDate: '2026-11-01' }),
        row(other.id, 'of another customer', { issueDate: '2026-11-02' }),
      ]);
      await db.insert(quoteRecipients).values({ quoteId: newest!.id, orgId: org.id, email: 'buyer@example.com' });
      const ids = same.map((q) => q.id).sort().reverse();
      return { orgId: org.id, otherId: other.id, expected: [newest!.id, ...ids] };
    });
    const list = async (orgId: string, email: string, query: string) => {
      const res = await portalApp(orgId, email).request(`/portal/quotes${query}`);
      expect(res.status).toBe(200);
      return res.json();
    };
    const idsOf = (body: { data: { id: string }[] }) => body.data.map((q) => q.id);

    // The recipient and a colleague see the same list: who may sign is a question for the page.
    for (const email of ['buyer@example.com', 'colleague@example.com']) {
      const first = await list(fx.orgId, email, '?page=1&limit=100');
      const second = await list(fx.orgId, email, '?page=2&limit=100');
      expect(first.pagination).toEqual({ page: 1, limit: 100, total: 104 });
      expect(second.pagination).toEqual({ page: 2, limit: 100, total: 104 });
      expect(idsOf(first)).toEqual(fx.expected.slice(0, 100));
      expect(idsOf(second)).toEqual(fx.expected.slice(100));
    }
    const past = await list(fx.orgId, 'buyer@example.com', '?page=3&limit=100');
    expect(past).toEqual({ data: [], pagination: { page: 3, limit: 100, total: 104 } });
    // The most a page gives, and what the other lists give when nothing is asked for.
    expect((await list(fx.orgId, 'buyer@example.com', '?limit=500')).pagination.limit).toBe(100);
    expect((await list(fx.orgId, 'buyer@example.com', '')).pagination).toEqual({ page: 1, limit: 50, total: 104 });

    const others = await list(fx.otherId, 'buyer@example.com', '?page=1&limit=100');
    expect(others.data.map((q: { title: string }) => q.title)).toEqual(['of another customer']);
    expect(others.pagination.total).toBe(1);
  });
});
