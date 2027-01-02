import './setup';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { invoices, invoiceLines } from '../../db/schema/invoices';
import { quotes } from '../../db/schema/quotes';
import { createPartner, createOrganization } from './db-utils';
import { invoiceDerivedTitleSql } from '../../routes/portal/invoices';

// The portal invoice list derives a human title from a raw correlated subselect.
// Its unit test pins the SOURCE (`invoices.id` written by hand); this pins the
// BEHAVIOUR against real Postgres, where the bare-`"id"` rendering the unit test
// guards against would correlate the subquery with itself and return NULL for
// every row — exactly the all-null regression that shipped once.
const runDb = it.runIf(!!process.env.DATABASE_URL);

async function titleOf(invoiceId: string): Promise<string | null> {
  const [row] = await withSystemDbAccessContext(() =>
    db.select({ title: invoiceDerivedTitleSql }).from(invoices).where(eq(invoices.id, invoiceId))
  );
  return row?.title ?? null;
}

describe('portal invoice derived title', () => {
  runDb('newest converted proposal wins, else first customer-visible line, else NULL', async () => {
    const fx = await withSystemDbAccessContext(async () => {
      const partner = await createPartner();
      const org = await createOrganization({ partnerId: partner.id });
      const base = { partnerId: partner.id, orgId: org.id, currencyCode: 'USD' as const };

      const [fromQuote] = await db.insert(invoices).values({ ...base, status: 'sent' }).returning({ id: invoices.id });
      const [fromLine] = await db.insert(invoices).values({ ...base, status: 'sent' }).returning({ id: invoices.id });
      const [bare] = await db.insert(invoices).values({ ...base, status: 'sent' }).returning({ id: invoices.id });

      // Two proposals converted into the same invoice: the newer title must win.
      await db.insert(quotes).values({ ...base, status: 'converted', title: 'Older proposal', convertedInvoiceId: fromQuote!.id, createdAt: new Date('2026-01-01') });
      await db.insert(quotes).values({ ...base, status: 'converted', title: 'Managed IT — August', convertedInvoiceId: fromQuote!.id, createdAt: new Date('2026-02-01') });
      // A hidden line must not name the invoice; the first VISIBLE line by sort order does.
      await db.insert(invoiceLines).values([
        { invoiceId: fromLine!.id, orgId: org.id, sourceType: 'manual', name: 'Internal adjustment', quantity: '1', unitPrice: '0', customerVisible: false, sortOrder: 0 },
        { invoiceId: fromLine!.id, orgId: org.id, sourceType: 'manual', name: 'Support retainer', quantity: '1', unitPrice: '100', customerVisible: true, sortOrder: 1 },
        { invoiceId: fromLine!.id, orgId: org.id, sourceType: 'manual', name: 'Onboarding', quantity: '1', unitPrice: '50', customerVisible: true, sortOrder: 2 },
      ]);
      return { fromQuote: fromQuote!.id, fromLine: fromLine!.id, bare: bare!.id };
    });

    expect(await titleOf(fx.fromQuote)).toBe('Managed IT — August');
    expect(await titleOf(fx.fromLine)).toBe('Support retainer');
    expect(await titleOf(fx.bare)).toBeNull();
  });

  runDb('a reissued invoice keeps the title of the proposal, through every reissue of the same organization', async () => {
    const fx = await withSystemDbAccessContext(async () => {
      const partner = await createPartner();
      const org = await createOrganization({ partnerId: partner.id });
      const other = await createOrganization({ partnerId: partner.id });
      const base = { partnerId: partner.id, orgId: org.id, currencyCode: 'USD' as const };
      const invoice = async (v: Partial<typeof invoices.$inferInsert> = {}) =>
        (await db.insert(invoices).values({ ...base, status: 'sent', ...v }).returning({ id: invoices.id }))[0]!.id;

      const first = await invoice({ status: 'void' });
      const second = await invoice({ status: 'void', replacesInvoiceId: first });
      const third = await invoice({ replacesInvoiceId: second });
      await db.insert(quotes).values({ ...base, status: 'converted', title: 'Office move', convertedInvoiceId: first });
      // The line does not win over the proposal behind the invoice.
      await db.insert(invoiceLines).values({ invoiceId: third, orgId: org.id, sourceType: 'manual', name: 'Cabling', quantity: '1', unitPrice: '10', customerVisible: true, sortOrder: 0 });

      // A proposal of its own wins over a newer one behind the invoice it replaces.
      const own = await invoice({ replacesInvoiceId: first });
      await db.insert(quotes).values({ ...base, status: 'converted', title: 'Own proposal', convertedInvoiceId: own, createdAt: new Date('2026-01-01') });

      // Another organization ends the chain, as it does for the live invoice of a quote.
      const foreign = await invoice({ orgId: other.id, status: 'void' });
      await db.insert(quotes).values({ ...base, orgId: other.id, status: 'converted', title: 'Of somebody else', convertedInvoiceId: foreign });
      const astray = await invoice({ replacesInvoiceId: foreign });

      // A chain that closes on itself ends too.
      const loop = await invoice({ status: 'void' });
      const looped = await invoice({ replacesInvoiceId: loop });
      await db.update(invoices).set({ replacesInvoiceId: looped }).where(eq(invoices.id, loop));
      return { first, second, third, own, astray, looped };
    });

    expect(await titleOf(fx.first)).toBe('Office move');
    expect(await titleOf(fx.second)).toBe('Office move');
    expect(await titleOf(fx.third)).toBe('Office move');
    expect(await titleOf(fx.own)).toBe('Own proposal');
    expect(await titleOf(fx.astray)).toBeNull();
    expect(await titleOf(fx.looped)).toBeNull();
  });
});
