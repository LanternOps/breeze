/**
 * "Issue & send" through the real router, on real Postgres, with the request
 * transaction authMiddleware opens. issueInvoice locks the invoice row on its
 * own connection, so a write to that row by the request beforehand makes the
 * request wait for itself. Service tests and mocked route tests cannot see that.
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sendEmail = vi.hoisted(() => vi.fn());
vi.mock('../../services/email', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/email')>(),
  getEmailService: () => ({ sendEmail }),
}));
vi.mock('../../services/invoiceEvents', () => ({ emitInvoiceEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../jobs/invoiceWorker', () => ({ enqueueInvoicePdfRender: vi.fn().mockResolvedValue(undefined) }));

import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { invoiceLines, invoices, organizations, partners } from '../../db/schema';
import { invoiceRoutes } from '../../routes/invoices';
import { createIntegrationTestClient } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
/** Well under the idle limit that ends a request waiting for itself. */
const ANSWER_WITHIN_MS = 8_000;

async function fixture(opts: { partnerDefault?: boolean; draftChoice?: boolean; visibleLine?: boolean } = {}) {
  const app = new Hono();
  app.route('/invoices', invoiceRoutes);
  const client = await createIntegrationTestClient(app, { scope: 'partner' });
  const { partner, organization } = client.env;
  const tdb = getTestDb();
  await tdb.update(partners).set({ invoiceDeviceAppendix: opts.partnerDefault ?? false }).where(eq(partners.id, partner.id));
  await tdb.update(organizations).set({ billingContact: { email: 'billing@example.test' } }).where(eq(organizations.id, organization.id));
  const [inv] = await tdb.insert(invoices).values({
    partnerId: partner.id, orgId: organization.id, status: 'draft', currencyCode: 'USD',
    deviceAppendix: opts.draftChoice ?? null,
  }).returning({ id: invoices.id });
  await tdb.insert(invoiceLines).values({
    invoiceId: inv!.id, orgId: organization.id, sourceType: 'manual', name: 'Consulting', description: 'Consulting',
    quantity: '1', unitPrice: '100.00', taxable: false, customerVisible: opts.visibleLine ?? true, lineTotal: '100.00', sortOrder: 0,
  });
  const read = async () => (await tdb.select().from(invoices).where(eq(invoices.id, inv!.id)))[0]!;
  const send = async (body?: unknown) => {
    let timer!: ReturnType<typeof setTimeout>;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${ANSWER_WITHIN_MS} ms`)), ANSWER_WITHIN_MS);
    });
    try { return await Promise.race([client.post(`/invoices/${inv!.id}/send`, body), late]); }
    finally { clearTimeout(timer); }
  };
  return { read, send };
}

describe('POST /invoices/:id/send with the device appendix choice (real PostgreSQL, request transaction)', () => {
  beforeEach(() => { sendEmail.mockReset().mockResolvedValue(undefined); });

  runDb.each([
    { name: 'box on, partner default off', partnerDefault: false, body: { includeDeviceAppendix: true }, stored: true },
    { name: 'box off, partner default on', partnerDefault: true, body: { includeDeviceAppendix: false }, stored: false },
    { name: 'box unchanged (sent as the default)', partnerDefault: true, body: { includeDeviceAppendix: true }, stored: true },
    { name: 'no choice in the request', partnerDefault: true, body: {}, stored: true },
  ])('$name: answered, issued, mailed and stored', async ({ partnerDefault, body, stored }) => {
    const f = await fixture({ partnerDefault });
    const res = await f.send(body);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ emailed: true, invoice: { status: 'sent', deviceAppendix: stored } });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0]![0]).toMatchObject({ to: ['billing@example.test'], purpose: 'invoice.sent' });
    const row = await f.read();
    expect(row).toMatchObject({ status: 'sent', deviceAppendix: stored });
    expect(row.invoiceNumber).toBeTruthy();
    expect(row.sentAt).not.toBeNull();
  }, 60_000);

  runDb('the choice in the request wins over the one stored on the draft', async () => {
    const f = await fixture({ draftChoice: true });
    expect((await f.send({ includeDeviceAppendix: false })).status).toBe(200);
    expect((await f.read()).deviceAppendix).toBe(false);
  }, 60_000);

  runDb('a refused issue stores nothing and mails nothing', async () => {
    const f = await fixture({ visibleLine: false });
    const res = await f.send({ includeDeviceAppendix: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'NO_VISIBLE_LINES' });
    expect(await f.read()).toMatchObject({ status: 'draft', deviceAppendix: null, invoiceNumber: null, sentAt: null });
    expect(sendEmail).not.toHaveBeenCalled();
  }, 60_000);

  runDb('409 for an invoice that is already issued: the choice is refused, nothing changes and nothing is mailed again', async () => {
    const f = await fixture();
    expect((await f.send({})).status).toBe(200);
    sendEmail.mockClear();
    const before = await f.read();
    const res = await f.send({ includeDeviceAppendix: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'INVOICE_ALREADY_ISSUED' });
    expect(await f.read()).toEqual(before);
    expect(sendEmail).not.toHaveBeenCalled();
  }, 60_000);
});
