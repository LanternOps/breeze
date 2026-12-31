import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { Queue } from 'bullmq';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { quotes } from '../../db/schema/quotes';
import { createOrganization, createPartner } from './db-utils';
import { addManualLine, createQuote } from '../../services/quoteService';
import { resendQuote, sendQuote } from '../../services/quoteLifecycle';
import { processQuoteSendJob, scheduleQuoteSend } from '../../jobs/quoteSendQueue';
import { runQuoteReaperPass } from '../../jobs/quoteExpiryReaper';
import { getBullMQConnection } from '../../services/redis';
import type { QuoteActor } from '../../services/quoteTypes';

/**
 * #15344: a quote whose send never finished shows a failure that staff can see,
 * and nothing is mailed again by itself. Real Postgres, real Redis, the real
 * send pipeline; only the mail transport is a mock.
 */
const { sendEmail } = vi.hoisted(() => ({ sendEmail: vi.fn(async () => {}) }));
vi.mock('../../services/email', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/email')>(),
  getEmailService: () => ({ sendEmail }),
}));

const MINUTE = 60_000;
interface Fixture { quoteId: string; actor: QuoteActor; ctx: DbAccessContext }

async function draftQuote(): Promise<Fixture> {
  const { partner, org } = await withSystemDbAccessContext(async () => {
    const p = await createPartner();
    return { partner: p, org: await createOrganization({ partnerId: p.id }) };
  });
  const actor: QuoteActor = { userId: null, partnerId: partner.id, accessibleOrgIds: null };
  const ctx: DbAccessContext = {
    scope: 'partner', orgId: null, accessibleOrgIds: [org.id], accessiblePartnerIds: [partner.id], userId: null,
  };
  const quote = await withDbAccessContext(ctx, () => createQuote({ orgId: org.id, currencyCode: 'USD' }, actor));
  await withDbAccessContext(ctx, () => addManualLine(quote.id, {
    sourceType: 'manual', description: 'Managed services', quantity: 1, unitPrice: 100, taxable: false,
    customerVisible: true, recurrence: 'one_time', depositEligible: false,
  }, actor));
  return { quoteId: quote.id, actor, ctx };
}
const read = async (id: string) => (await withSystemDbAccessContext(() => db.select().from(quotes).where(eq(quotes.id, id))))[0]!;
const inMinutes = (n: number) => new Date(Date.now() + n * MINUTE);
const TO = { to: ['buyer@customer.example'] };

beforeEach(() => { sendEmail.mockReset(); sendEmail.mockImplementation(async () => {}); });

describe('a scheduled send whose job is gone', () => {
  async function scheduledWithoutJob() {
    const fx = await draftQuote();
    await withDbAccessContext(fx.ctx, () => scheduleQuoteSend(fx.quoteId, fx.actor, TO, 30_000));
    const jobId = (await read(fx.quoteId)).sendJobId!;
    const queue = new Queue('quote-send', { connection: getBullMQConnection() });
    try { await queue.remove(jobId); } finally { await queue.close(); }
    return { ...fx, jobId };
  }

  it('becomes "scheduled send failed", stays a draft, and is not mailed', async () => {
    const fx = await scheduledWithoutJob();
    // Not yet: the send time plus the margin has not passed.
    await runQuoteReaperPass(inMinutes(10));
    expect(await read(fx.quoteId)).toMatchObject({ status: 'draft', sendEmailReason: null, sendJobId: fx.jobId });

    await runQuoteReaperPass(inMinutes(16));
    expect(await read(fx.quoteId)).toMatchObject({
      status: 'draft', sendEmailReason: 'schedule_failed', sendJobId: null, sendScheduledAt: null,
    });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('is not sent by a job that turns up later, and a person can send it again', async () => {
    const fx = await scheduledWithoutJob();
    await runQuoteReaperPass(inMinutes(16));
    await processQuoteSendJob({ quoteId: fx.quoteId, jobId: fx.jobId, actor: fx.actor, emailOpts: TO });
    expect(sendEmail).not.toHaveBeenCalled();
    expect((await read(fx.quoteId)).status).toBe('draft');

    const sent = await withDbAccessContext(fx.ctx, () => sendQuote(fx.quoteId, fx.actor, TO));
    await sent.deliverEmail();
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(await read(fx.quoteId)).toMatchObject({ status: 'sent', sendEmailReason: null, sendEmailPendingSince: null });
  });

  it('leaves a newer schedule alone', async () => {
    const fx = await scheduledWithoutJob();
    await withDbAccessContext(fx.ctx, () => scheduleQuoteSend(fx.quoteId, fx.actor, TO, 16 * MINUTE));
    const before = await read(fx.quoteId);
    await runQuoteReaperPass(inMinutes(20));
    expect(await read(fx.quoteId)).toMatchObject({ sendJobId: before.sendJobId, sendEmailReason: null });
  });
});

describe('a send that stopped between "sent" and the email', () => {
  /** The transaction committed, then the server stopped: nobody runs the deferred email. */
  async function stopped() {
    const fx = await draftQuote();
    const sent = await withDbAccessContext(fx.ctx, () => sendQuote(fx.quoteId, fx.actor, TO));
    return { ...fx, sent };
  }

  it('shows that the email is unconfirmed after 15 minutes, and mails nothing by itself', async () => {
    const fx = await stopped();
    expect((await read(fx.quoteId)).sendEmailPendingSince).toBeInstanceOf(Date);
    await runQuoteReaperPass(inMinutes(10));
    expect(await read(fx.quoteId)).toMatchObject({ status: 'sent', sendEmailReason: null });

    await runQuoteReaperPass(inMinutes(16));
    await runQuoteReaperPass(inMinutes(31));
    expect(await read(fx.quoteId)).toMatchObject({
      status: 'sent', sendEmailReason: 'send_unconfirmed', sendEmailPendingSince: null,
    });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('the scheduled job that runs a second time does not mail again', async () => {
    const fx = await draftQuote();
    await withDbAccessContext(fx.ctx, () => scheduleQuoteSend(fx.quoteId, fx.actor, TO, 30_000));
    const jobId = (await read(fx.quoteId)).sendJobId!;
    const data = { quoteId: fx.quoteId, jobId, actor: fx.actor, emailOpts: TO };
    await processQuoteSendJob(data);
    await processQuoteSendJob(data);
    await runQuoteReaperPass(inMinutes(31));
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(await read(fx.quoteId)).toMatchObject({ status: 'sent', sendEmailReason: null, sendEmailPendingSince: null });
  });

  it('a re-send clears it', async () => {
    const fx = await stopped();
    await runQuoteReaperPass(inMinutes(16));
    const again = await withDbAccessContext(fx.ctx, () => resendQuote(fx.quoteId, fx.actor, TO));
    await again.deliverEmail();
    expect(await read(fx.quoteId)).toMatchObject({ sendEmailReason: null, sendEmailPendingSince: null });
  });

  it('says nothing when the customer has opened the quote already', async () => {
    const fx = await stopped();
    await withSystemDbAccessContext(() => db.update(quotes).set({ status: 'viewed' }).where(eq(quotes.id, fx.quoteId)));
    await runQuoteReaperPass(inMinutes(16));
    expect(await read(fx.quoteId)).toMatchObject({ status: 'viewed', sendEmailReason: null, sendEmailPendingSince: null });
  });

  it('a normal send leaves no mark, and a known failure keeps its own reason', async () => {
    const good = await stopped();
    const delivery = await good.sent.deliverEmail();
    expect(delivery.quote.sendEmailPendingSince).toBeNull();
    const bad = await stopped();
    sendEmail.mockRejectedValueOnce(new Error('smtp down'));
    await bad.sent.deliverEmail();
    await runQuoteReaperPass(inMinutes(16));
    expect(await read(good.quoteId)).toMatchObject({ sendEmailReason: null, sendEmailPendingSince: null });
    expect(await read(bad.quoteId)).toMatchObject({ sendEmailReason: 'send_failed', sendEmailPendingSince: null });
  });
});
