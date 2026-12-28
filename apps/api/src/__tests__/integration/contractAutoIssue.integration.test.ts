/**
 * #15344: the invoice of an auto-issue contract is issued and mailed on a later
 * pass when the first try does not get that far. Real Postgres and the real
 * billing, issue, PDF and send code; the mail transport is a mock, and the
 * first try is stopped where a test asks for it.
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, hasDbAccessContext, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  billingNoticeOutbox, contractBillingPeriods, contractLines, contracts, invoiceAutopaySchedules, invoiceLines, invoices,
  orgAutopayConsents, orgAutopayEnrollments, orgPaymentMethods, organizations, partners, stripeConnectAccounts, userNotifications,
} from '../../db/schema';
import { createOrganization, createPartner, createUser } from './db-utils';
import { encryptSecret } from '../../services/secretCrypto';
import { EmailSendHeldError, EmailTransportError } from '../../services/email';

const h = vi.hoisted(() => ({
  sendEmail: vi.fn(async (_mail: Record<string, unknown>) => {}),
  /** 'before': the server stops before the issue. 'after': it stops right after the issue committed. */
  stop: null as null | 'before' | 'after',
  issueCalls: 0,
  /** Runs right before the real issue: somebody else is faster. */
  beforeIssue: null as null | (() => Promise<unknown>),
}));
vi.mock('../../services/email', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/email')>(),
  getEmailService: () => ({ sendEmail: h.sendEmail }),
}));
const captureException = vi.hoisted(() => vi.fn());
vi.mock('../../services/sentry', async (importOriginal) => ({ ...await importOriginal<typeof import('../../services/sentry')>(), captureException }));
vi.mock('../../services/invoiceService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/invoiceService')>();
  return {
    ...actual,
    issueInvoice: async (...args: Parameters<typeof actual.issueInvoice>) => {
      h.issueCalls++;
      if (h.stop === 'before') throw new Error('stopped before the issue');
      await h.beforeIssue?.();
      const issued = await actual.issueInvoice(...args);
      if (h.stop === 'after') throw new Error('stopped after the issue');
      return issued;
    },
  };
});
// The production split of middleware/auth.ts: a self-managed route gets no request transaction, every other one does.
const signedIn = vi.hoisted(() => ({ as: null as null | { partnerId: string; orgId: string; userId: string } }));
vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>();
  const { withDbAccessContext } = await import('../../db');
  const { isSelfManagedDbContextRoute } = await import('../../middleware/selfManagedDbContextRoutes');
  return {
    ...actual,
    authMiddleware: (c: any, next: any) => {
      const s = signedIn.as!;
      const auth = { scope: 'partner' as const, partnerId: s.partnerId, orgId: null, accessibleOrgIds: [s.orgId], user: { id: s.userId } };
      c.set('auth', { ...auth, canAccessOrg: (id: string) => id === s.orgId });
      if (isSelfManagedDbContextRoute(c.req.method, c.req.path)) return next();
      return withDbAccessContext(actual.buildDbAccessContext({ ...auth, userId: s.userId }), () => next());
    },
    requirePermission: () => (_c: any, next: any) => next(),
  };
});
import { Hono } from 'hono';
import { contractRoutes } from '../../routes/contracts';
import { invoiceRoutes } from '../../routes/invoices';
import { setInvoiceAutopayExcluded } from '../../services/autopay/invoiceControls';
import { getTestDb } from './setup';
import { runContractBillingSweep } from '../../jobs/contractWorker';
import { drainContractAutoIssues, generateDueInvoiceAndOweIssue } from '../../services/contractAutoIssue';
import { deleteDraftInvoice, issueInvoice, updateInvoice, voidInvoice } from '../../services/invoiceService';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DUE = new Date('2026-07-01T06:00:00Z');
const system = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);

async function fixture(opts: { autoIssue?: boolean } = {}) {
  return system(async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    await db.update(organizations).set({ billingContact: { email: 'billing@example.test' } }).where(eq(organizations.id, org.id));
    const staff = await createUser({ partnerId: partner.id, withMembership: true });
    const [contract] = await db.insert(contracts).values({
      partnerId: partner.id, orgId: org.id, name: 'Managed services', status: 'active', billingTiming: 'advance', intervalMonths: 1,
      startDate: '2026-07-01', nextBillingAt: '2026-07-01', autoIssue: opts.autoIssue ?? true, currencyCode: 'USD', createdBy: staff.id,
    }).returning();
    await db.insert(contractLines).values({
      contractId: contract!.id, orgId: org.id, lineType: 'flat', description: 'Monthly fee', unitPrice: '300.00', taxable: false,
    });
    return { partner, org, staff, contract: contract!, actor: { userId: staff.id, partnerId: partner.id, accessibleOrgIds: [org.id] } };
  });
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function state(f: Fixture) {
  return system(async () => {
    const [period] = await db.select().from(contractBillingPeriods).where(eq(contractBillingPeriods.contractId, f.contract.id));
    const all = await db.select().from(invoices).where(eq(invoices.orgId, f.org.id));
    const told = await db.select().from(userNotifications).where(eq(userNotifications.userId, f.staff.id));
    const [sequence] = await db.execute<{ counter: number }>(
      sql`SELECT counter FROM partner_invoice_sequences WHERE partner_id = ${f.partner.id}`) as unknown as Array<{ counter: number }>;
    return { period: period!, invoices: all, invoice: all[0]!, told, numbersUsed: Number(sequence?.counter ?? 0) };
  });
}
/** Bill the contract with a first try that does not finish. */
async function billAndStop(f: Fixture, stop: 'before' | 'after' | 'mail') {
  if (stop === 'mail') h.sendEmail.mockRejectedValueOnce(refusal());
  else h.stop = stop;
  try { expect(await runContractBillingSweep(DUE)).toMatchObject({ billed: 1, failed: 0 }); } finally { h.stop = null; }
}
const later = (ms: number) => new Date(Date.now() + ms);
/** The mail server said no: nothing was sent. */
const refusal = () => new EmailTransportError('451 try later', { transport: 'smtp', smtpResponseCode: 451 });
/** No answer: the mail may have gone out. */
const noAnswer = () => new EmailTransportError('Timeout', { transport: 'smtp' });
/** Passes at the time of each next try, for `ms`. */
async function drainFor(ms: number) {
  for (let at = 10 * MINUTE; at <= ms; at += 30 * MINUTE) await drainContractAutoIssues(later(at));
}

beforeEach(() => {
  h.stop = null; h.issueCalls = 0; h.beforeIssue = null;
  h.sendEmail.mockReset(); h.sendEmail.mockImplementation(async () => {});
  captureException.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('the first try works', () => {
  it('issues, mails, and leaves nothing to do', async () => {
    const f = await fixture();
    await runContractBillingSweep(DUE);
    await drainContractAutoIssues(later(HOUR));
    const s = await state(f);
    expect(s.invoice).toMatchObject({ status: 'sent' });
    expect(s.invoice.sentAt).toBeInstanceOf(Date);
    expect(s.period).toMatchObject({ autoIssueState: 'done', autoIssueLastError: null });
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    expect(h.issueCalls).toBe(1);
  });
  it('a contract without automatic issue owes nothing', async () => {
    const f = await fixture({ autoIssue: false });
    await runContractBillingSweep(DUE);
    await drainContractAutoIssues(later(HOUR));
    const s = await state(f);
    expect(s.invoice.status).toBe('draft');
    expect(s.period.autoIssueState).toBeNull();
    expect(h.sendEmail).not.toHaveBeenCalled();
  });
});

describe('billed by hand (POST /contracts/:id/generate)', () => {
  const generate = async (f: Fixture, as: Fixture = f) => {
    signedIn.as = { partnerId: as.partner.id, orgId: as.org.id, userId: as.staff.id };
    const app = new Hono().route('/api/v1/contracts', contractRoutes);
    return app.request(`/api/v1/contracts/${f.contract.id}/generate`, { method: 'POST' });
  };
  it('issues and mails with no transaction open, and says so', async () => {
    const f = await fixture();
    let open: number | null = null;
    h.sendEmail.mockImplementation(async () => {
      const [row] = await getTestDb().execute(sql`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND state LIKE 'idle in transaction%'`) as unknown as Array<{ n: number }>;
      open = row!.n;
    });
    const res = await generate(f);
    expect(res.status).toBe(200);
    expect((await res.json() as { data: unknown }).data).toMatchObject({ generated: true, emailSent: true });
    expect(open).toBe(0);
    expect((await state(f)).invoice).toMatchObject({ status: 'sent', sentAt: expect.any(Date) });
  });
  it('another partner cannot bill the contract', async () => {
    const f = await fixture();
    expect((await generate(f, await fixture())).status).toBe(404);
    expect((await state(f)).invoices).toHaveLength(0);
  });
});

describe('staff email the invoice while Breeze still owes it', () => {
  const post = async (f: Fixture, what: 'send' | 'resend') => {
    signedIn.as = { partnerId: f.partner.id, orgId: f.org.id, userId: f.staff.id };
    const { invoice } = await state(f);
    const res = await new Hono().route('/api/v1/invoices', invoiceRoutes).request(`/api/v1/invoices/${invoice.id}/${what}`, { method: 'POST' });
    return { status: res.status, body: await res.json() as { code?: string; error?: string; data?: { emailed: boolean } } };
  };
  it('one mail: the pass leaves the invoice to them from then on', async () => {
    const f = await fixture();
    await billAndStop(f, 'mail');
    h.sendEmail.mockClear();
    expect(await post(f, 'send')).toMatchObject({ status: 200, body: { data: { emailed: true } } });
    await drainFor(4 * HOUR);
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    expect((await state(f)).period).toMatchObject({ autoIssueState: 'left' });
    expect((await state(f)).told).toHaveLength(0);
  });
  it('while the mail of the pass is on its way they are told to wait, and nothing is sent twice', async () => {
    const f = await fixture();
    await billAndStop(f, 'mail');
    h.sendEmail.mockClear();
    let release!: () => void;
    h.sendEmail.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const pass = drainContractAutoIssues(later(10 * MINUTE));
    await vi.waitFor(() => expect(h.sendEmail).toHaveBeenCalledTimes(1), 10_000);
    for (const what of ['send', 'resend'] as const) expect(await post(f, what)).toMatchObject({ status: 409, body: { code: 'EMAIL_IN_PROGRESS' } });
    release(); await pass;
    // It arrived: "send" says so, and "re-send" is the way to a second copy.
    expect(await post(f, 'send')).toMatchObject({ status: 409, body: { code: 'ALREADY_EMAILED' } });
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    expect(await post(f, 'resend')).toMatchObject({ status: 200, body: { data: { emailed: true } } });
    expect(h.sendEmail).toHaveBeenCalledTimes(2);
  });
  it('their mail is refused: they are told, and Breeze goes on trying', async () => {
    const f = await fixture();
    await billAndStop(f, 'mail');
    h.sendEmail.mockClear();
    h.sendEmail.mockRejectedValueOnce(refusal());
    const res = await post(f, 'send');
    expect(res).toMatchObject({ status: 409, body: { code: 'EMAIL_REFUSED_RETRYING' } });
    expect(res.body.error).toContain('goes on trying to email it to the billing contact');
    expect((await state(f)).invoice.sentAt).toBeNull();
    expect((await state(f)).period).toMatchObject({ autoIssueState: 'pending' });
    await drainContractAutoIssues(later(30 * MINUTE));
    expect(h.sendEmail).toHaveBeenCalledTimes(2);
    expect((await state(f)).invoice.sentAt).toBeInstanceOf(Date);
  });
  it.each(['send', 'resend'] as const)('their %s of an invoice that they issued themselves is refused: Breeze goes on trying all the same', async (what) => {
    const f = await fixture();
    await billAndStop(f, 'before');
    const { invoice } = await state(f);
    await system(() => db.update(invoices).set({ notes: 'Edited by staff', updatedAt: new Date() }).where(eq(invoices.id, invoice.id)));
    if (what === 'resend') await system(() => issueInvoice(invoice.id, f.actor));
    h.sendEmail.mockRejectedValueOnce(refusal());
    const res = await post(f, what);
    if (what === 'send') expect(res).toMatchObject({ status: 409, body: { code: 'EMAIL_REFUSED_RETRYING' } });
    else expect(res).toMatchObject({ status: 200, body: { data: { emailed: false, reason: 'send_failed', refused: true } } });
    await drainContractAutoIssues(later(30 * MINUTE));
    expect((await state(f)).invoice).toMatchObject({ status: 'sent', sentAt: expect.any(Date), notes: 'Edited by staff' });
    expect(h.sendEmail).toHaveBeenCalledTimes(2);
  });
  it('somebody of another partner cannot reach the hand-over', async () => {
    const f = await fixture();
    await billAndStop(f, 'mail');
    const other = await fixture();
    const before = (await state(f)).period;
    signedIn.as = { partnerId: other.partner.id, orgId: other.org.id, userId: other.staff.id };
    const app = new Hono().route('/api/v1/invoices', invoiceRoutes);
    for (const what of ['send', 'resend']) {
      expect((await app.request(`/api/v1/invoices/${(await state(f)).invoice.id}/${what}`, { method: 'POST' })).status).toBe(404);
    }
    expect((await state(f)).period).toEqual(before);
  });
  it('their mail may have arrived: they are told that, and Breeze does not send another one', async () => {
    const f = await fixture();
    await billAndStop(f, 'mail');
    h.sendEmail.mockClear();
    h.sendEmail.mockRejectedValueOnce(noAnswer());
    const res = await post(f, 'send');
    expect(res).toMatchObject({ status: 500, body: { code: 'EMAIL_UNCONFIRMED' } });
    expect(res.body.error).toContain('may have received it');
    await drainFor(4 * HOUR);
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
  });
  it.each(['send', 'resend'] as const)('their mail went out, and something after it failed (%s): no second mail', async (what) => {
    const f = await fixture();
    await billAndStop(f, 'mail');
    h.sendEmail.mockClear();
    // Every write to an invoice, and every read of one, fails once the mail is out.
    const admin = getTestDb();
    h.sendEmail.mockImplementationOnce(async () => {
      if (what === 'send') await admin.execute(sql.raw(`CREATE OR REPLACE FUNCTION test_no_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no write'; END $$;
        CREATE TRIGGER test_no_write BEFORE UPDATE ON invoices FOR EACH ROW EXECUTE FUNCTION test_no_write();`));
    });
    try {
      const res = await post(f, what).catch(() => ({ status: 500 }));
      expect(res.status).toBe(what === 'send' ? 500 : 200);
    } finally { await admin.execute(sql.raw('DROP TRIGGER IF EXISTS test_no_write ON invoices; DROP FUNCTION IF EXISTS test_no_write();')); }
    expect((await state(f)).period).toMatchObject({ autoIssueState: 'left' });
    await drainFor(4 * HOUR);
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
  });
  it('their re-send had nobody to go to: the pass still owes the email', async () => {
    const f = await fixture();
    await billAndStop(f, 'mail');
    h.sendEmail.mockClear();
    const [org] = await system(() => db.select().from(organizations).where(eq(organizations.id, f.org.id)));
    await system(() => db.update(organizations).set({ billingContact: null }).where(eq(organizations.id, f.org.id)));
    expect(await post(f, 'resend')).toMatchObject({ status: 200, body: { data: { emailed: false, reason: 'no_billing_contact' } } });
    expect((await state(f)).period).toMatchObject({ autoIssueState: 'pending' });
    await system(() => db.update(organizations).set({ billingContact: org!.billingContact }).where(eq(organizations.id, f.org.id)));
    await drainContractAutoIssues(later(30 * MINUTE));
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
  });
  it('a send that fails before the mail gives the draft back to the pass', async () => {
    const f = await fixture();
    await billAndStop(f, 'before');
    const visible = (customerVisible: boolean) => system(() => db.update(invoiceLines).set({ customerVisible }).where(eq(invoiceLines.orgId, f.org.id)));
    await visible(false);
    expect(await post(f, 'send')).toMatchObject({ status: 409, body: { code: 'NO_VISIBLE_LINES' } });
    await visible(true);
    expect((await state(f)).period).toMatchObject({ autoIssueState: 'pending' });
    await drainContractAutoIssues(later(30 * MINUTE));
    expect((await state(f)).invoice).toMatchObject({ status: 'sent', sentAt: expect.any(Date) });
  });
});

describe('a later pass finishes it', () => {
  it('the worker stopped before the issue: issued and mailed once', async () => {
    const f = await fixture();
    await billAndStop(f, 'before');
    expect((await state(f)).invoice).toMatchObject({ status: 'draft', invoiceNumber: null });

    // Too early: the backoff has not ended.
    await drainContractAutoIssues();
    expect((await state(f)).invoice.status).toBe('draft');

    await drainContractAutoIssues(later(10 * MINUTE));
    await drainContractAutoIssues(later(HOUR));
    const s = await state(f);
    expect(s.invoice.status).toBe('sent');
    expect(s.invoice.invoiceNumber).toBeTruthy();
    expect(s.invoice.sentAt).toBeInstanceOf(Date);
    expect(s.period.autoIssueState).toBe('done');
    expect(s.invoices).toHaveLength(1);
    expect(s.numbersUsed).toBe(1);
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
  });

  it.each(['after', 'mail'] as const)('the invoice was issued but not mailed (%s): mailed, not issued again', async (stop) => {
    const f = await fixture();
    await billAndStop(f, stop);
    const first = await state(f);
    expect(first.invoice).toMatchObject({ status: 'sent', sentAt: null });
    expect(first.period.autoIssuedAt).toBeInstanceOf(Date);
    h.issueCalls = 0; h.sendEmail.mockClear();

    await drainContractAutoIssues(later(10 * MINUTE));
    await drainContractAutoIssues(later(HOUR));
    const s = await state(f);
    expect(h.issueCalls).toBe(0);
    expect(s.invoice).toMatchObject({
      invoiceNumber: first.invoice.invoiceNumber, issueDate: first.invoice.issueDate, dueDate: first.invoice.dueDate, status: 'sent',
    });
    expect(s.invoice.sentAt).toBeInstanceOf(Date);
    expect(s.numbersUsed).toBe(1);
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
  });

  it('the process stopped right after billing, before the first try: a pass takes over, not at once', async () => {
    const f = await fixture();
    await system(() => generateDueInvoiceAndOweIssue(f.contract.id, DUE));
    expect((await state(f)).period).toMatchObject({ autoIssueState: 'pending', autoIssueAttempts: 0 });
    await drainContractAutoIssues();
    expect((await state(f)).invoice.status).toBe('draft');
    await drainContractAutoIssues(later(6 * MINUTE));
    const s = await state(f);
    expect(s.invoice.status).toBe('sent');
    expect(s.numbersUsed).toBe(1);
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
  });

  it.each(['mailed', 'paid'] as const)('the process stopped before it noted the end, and the invoice is %s: nothing is sent again', async (how) => {
    const f = await fixture();
    await runContractBillingSweep(DUE);
    await system(async () => {
      await db.update(contractBillingPeriods).set({ autoIssueState: 'pending', autoIssueNextAttemptAt: new Date() })
        .where(eq(contractBillingPeriods.contractId, f.contract.id));
      if (how === 'paid') await db.update(invoices).set({ status: 'paid', sentAt: null }).where(eq(invoices.orgId, f.org.id));
    });
    h.issueCalls = 0; h.sendEmail.mockClear();
    await drainContractAutoIssues(later(MINUTE));
    expect(h.issueCalls).toBe(0);
    expect(h.sendEmail).not.toHaveBeenCalled();
    expect((await state(f)).period.autoIssueState).toBe('done');
  });

  it('a mail failure is reported once, however often it repeats', async () => {
    const f = await fixture();
    await billAndStop(f, 'mail');
    h.sendEmail.mockRejectedValue(refusal());
    await drainContractAutoIssues(later(10 * MINUTE));
    await drainContractAutoIssues(later(HOUR));
    expect((await state(f)).period).toMatchObject({ autoIssueState: 'pending', autoIssueLastError: 'The email failed' });
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it('two passes at once issue once and mail once', async () => {
    const f = await fixture();
    await billAndStop(f, 'before');
    h.issueCalls = 0;
    await Promise.all([drainContractAutoIssues(later(10 * MINUTE)), drainContractAutoIssues(later(10 * MINUTE))]);
    const s = await state(f);
    expect(h.issueCalls).toBe(1);
    expect(s.numbersUsed).toBe(1);
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
  });

  it('a pass that stopped with the row in hand is replaced after its lease', async () => {
    const f = await fixture();
    await billAndStop(f, 'before');
    // Claimed, then nothing: the process is gone.
    await system(() => db.update(contractBillingPeriods).set({ autoIssueAttempts: 2, autoIssueNextAttemptAt: later(15 * MINUTE) })
      .where(eq(contractBillingPeriods.contractId, f.contract.id)));
    await drainContractAutoIssues(later(14 * MINUTE));
    expect((await state(f)).invoice.status).toBe('draft');
    await drainContractAutoIssues(later(16 * MINUTE));
    expect((await state(f)).invoice.status).toBe('sent');
  });

  it('waits longer after each failure', async () => {
    const f = await fixture();
    await billAndStop(f, 'before');
    h.stop = 'before';
    const waits: number[] = [];
    let now = later(10 * MINUTE);
    for (let i = 0; i < 9; i++) {
      await drainContractAutoIssues(now);
      const next = (await state(f)).period.autoIssueNextAttemptAt!;
      waits.push(Math.round((next.getTime() - now.getTime()) / MINUTE));
      now = next;
    }
    expect(waits).toEqual([10, 20, 40, 80, 160, 320, 360, 360, 360]);
  });
});

describe('a mail that may have arrived', () => {
  it('no answer from the mail server: one more mail, then staff are told', async () => {
    const f = await fixture();
    h.sendEmail.mockImplementation(async () => { throw noAnswer(); });
    await runContractBillingSweep(DUE);
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    expect((await state(f)).told).toHaveLength(0);
    await drainFor(24 * HOUR);
    expect(h.sendEmail).toHaveBeenCalledTimes(2);
    const s = await state(f);
    expect(s.invoice).toMatchObject({ status: 'sent', sentAt: null });
    expect(s.period.autoIssueState).toBe('failed');
    expect(s.told).toHaveLength(1);
    expect(s.told[0]!.message).toContain('could not confirm');
    expect(s.numbersUsed).toBe(1);
  });

  it('a process that stops while it sends, every time: two mails at most, and no transaction is open', async () => {
    const f = await fixture();
    const seen: Array<{ inContext: boolean; unconfirmed: number }> = [];
    h.sendEmail.mockImplementation(async () => {
      const inContext = hasDbAccessContext();
      const [p] = await system(() => db.select().from(contractBillingPeriods).where(eq(contractBillingPeriods.contractId, f.contract.id)));
      seen.push({ inContext, unconfirmed: p!.autoIssueUnconfirmedMails });
      await new Promise(() => {}); // the process is gone
    });
    const reached = (mails: number) => vi.waitFor(() => expect(seen).toHaveLength(mails), 10_000);
    void runContractBillingSweep(DUE);
    await reached(1);
    // The lease still holds.
    await drainContractAutoIssues(later(10 * MINUTE));
    expect(seen).toHaveLength(1);
    void drainContractAutoIssues(later(20 * MINUTE));
    await reached(2);
    await drainFor(24 * HOUR);
    // Counted and committed before each mail left.
    expect(seen).toEqual([{ inContext: false, unconfirmed: 1 }, { inContext: false, unconfirmed: 2 }]);
    const s = await state(f);
    expect(s.period.autoIssueState).toBe('failed');
    expect(s.told).toHaveLength(1);
    expect(s.told[0]!.message).toContain('may have received it');
  });

  it('refusals are repeated for as long as the invoice is owed, and do not use up the one repeat', async () => {
    const f = await fixture();
    h.sendEmail.mockImplementation(async () => { throw refusal(); });
    await runContractBillingSweep(DUE);
    await drainFor(24 * HOUR);
    const tries = h.sendEmail.mock.calls.length;
    expect(tries).toBeGreaterThan(5);
    expect((await state(f)).period).toMatchObject({ autoIssueState: 'pending', autoIssueUnconfirmedMails: 0 });
    h.sendEmail.mockImplementationOnce(async () => { throw noAnswer(); });
    await drainContractAutoIssues(later(31 * HOUR));
    h.sendEmail.mockImplementation(async () => {});
    await drainContractAutoIssues(later(38 * HOUR));
    await drainContractAutoIssues(later(60 * HOUR));
    const s = await state(f);
    expect(h.sendEmail).toHaveBeenCalledTimes(tries + 2);
    expect(s.period.autoIssueState).toBe('done');
    expect(s.invoice.sentAt).toBeInstanceOf(Date);
    expect(s.told).toHaveLength(0);
  });

  it('a held mail waits for its own time and does not count', async () => {
    const f = await fixture();
    const retryAt = later(5 * HOUR);
    h.sendEmail.mockImplementationOnce(async () => {
      throw new EmailSendHeldError({ reason: 'domain_suspended', partnerId: f.partner.id, purpose: 'invoice.sent', retryAt });
    });
    await runContractBillingSweep(DUE);
    expect((await state(f)).period).toMatchObject({ autoIssueUnconfirmedMails: 0, autoIssueNextAttemptAt: retryAt });
    await drainContractAutoIssues(later(4 * HOUR));
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    await drainContractAutoIssues(later(5 * HOUR + MINUTE));
    expect(h.sendEmail).toHaveBeenCalledTimes(2);
    expect((await state(f)).period.autoIssueState).toBe('done');
  });

  it('a pass stops at the first failure of the mail server, and goes on with the others in the next one', async () => {
    const all = [await fixture(), await fixture(), await fixture()];
    h.stop = 'after';
    await runContractBillingSweep(DUE);
    h.stop = null;
    h.sendEmail.mockClear();
    h.sendEmail.mockImplementation(async () => { throw refusal(); });
    expect(await drainContractAutoIssues(later(10 * MINUTE))).toEqual({ done: 0, retry: 1, failed: 0 });
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    h.sendEmail.mockImplementation(async () => {});
    expect(await drainContractAutoIssues(later(11 * MINUTE))).toEqual({ done: 2, retry: 0, failed: 0 });
    await drainContractAutoIssues(later(HOUR));
    for (const f of all) expect((await state(f)).invoice.sentAt).toBeInstanceOf(Date);
  });
});

describe('the contract was stopped in the meantime', () => {
  const setStatus = (f: Fixture, status: 'paused' | 'cancelled' | 'expired') => runOutsideDbContext(() => system(() =>
    db.update(contracts).set({ status, nextBillingAt: null }).where(eq(contracts.id, f.contract.id))));
  it.each(['paused', 'cancelled'] as const)('%s before the pass: the draft waits, and staff are told', async (status) => {
    const f = await fixture();
    await billAndStop(f, 'before');
    h.issueCalls = 0; captureException.mockClear();
    await setStatus(f, status);
    await drainFor(4 * HOUR);
    const s = await state(f);
    expect(h.issueCalls).toBe(0);
    expect(h.sendEmail).not.toHaveBeenCalled();
    expect(s.invoice.status).toBe('draft');
    expect(s.told).toHaveLength(1);
    expect(s.told[0]).toMatchObject({ link: `/billing/invoices/${s.invoice.id}` });
    expect(s.told[0]!.message).toContain(`the contract is ${status}`);
    expect(captureException).not.toHaveBeenCalled();
  });
  it('cancelled while the pass is on its way: read again under the draft lock', async () => {
    const f = await fixture();
    await billAndStop(f, 'before');
    h.beforeIssue = async () => { h.beforeIssue = null; await setStatus(f, 'cancelled'); };
    await drainContractAutoIssues(later(10 * MINUTE));
    const s = await state(f);
    expect(s.invoice).toMatchObject({ status: 'draft', invoiceNumber: null });
    expect(s.numbersUsed).toBe(0);
    expect(h.sendEmail).not.toHaveBeenCalled();
    expect(s.told).toHaveLength(1);
  });
  it('cancelled after the issue, before the mail: not mailed, and staff are told', async () => {
    const f = await fixture();
    await billAndStop(f, 'mail');
    h.sendEmail.mockClear();
    await setStatus(f, 'cancelled');
    await drainFor(4 * HOUR);
    const s = await state(f);
    expect(h.sendEmail).not.toHaveBeenCalled();
    expect(s.invoice).toMatchObject({ status: 'sent', sentAt: null });
    expect(s.told).toHaveLength(1);
  });
  it('cancelled after a mail that may have arrived: staff are told so, not that nothing was sent', async () => {
    const f = await fixture();
    h.sendEmail.mockImplementationOnce(async () => { throw noAnswer(); });
    await runContractBillingSweep(DUE);
    await setStatus(f, 'cancelled');
    await drainFor(4 * HOUR);
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    const { told } = await state(f);
    expect(told).toHaveLength(1);
    expect(told[0]!.message).toContain('may have received it');
    expect(told[0]!.message).not.toContain('did not email');
  });
  it('expired is not stopped: the last invoice of a term is issued and mailed', async () => {
    const f = await fixture();
    await billAndStop(f, 'before');
    await setStatus(f, 'expired');
    await drainContractAutoIssues(later(10 * MINUTE));
    expect((await state(f)).invoice).toMatchObject({ status: 'sent', sentAt: expect.any(Date) });
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
  });
});

describe('billing is switched off, or the organization is archived', () => {
  const billing = (f: Fixture, billingEnabled: boolean) => runOutsideDbContext(() => system(() =>
    db.update(partners).set({ billingEnabled }).where(eq(partners.id, f.partner.id))));
  const orgStatus = (f: Fixture, status: 'active' | 'archived' | 'suspended' | 'churned') => runOutsideDbContext(() => system(() =>
    db.update(organizations).set({ status }).where(eq(organizations.id, f.org.id))));
  it.each(['billing', 'organization'] as const)('%s off for a while: issued and mailed when it is back', async (what) => {
    const f = await fixture();
    await billAndStop(f, 'before');
    captureException.mockClear();
    const set = (on: boolean) => what === 'billing' ? billing(f, on) : orgStatus(f, on ? 'active' : 'archived');
    await set(false);
    await drainFor(4 * HOUR);
    expect((await state(f)).invoice.status).toBe('draft');
    expect((await state(f)).told).toHaveLength(0);
    await set(true);
    await drainContractAutoIssues(later(5 * HOUR));
    const s = await state(f);
    expect(s.invoice).toMatchObject({ status: 'sent', sentAt: expect.any(Date) });
    expect(s.period.autoIssueState).toBe('done');
    expect(s.told).toHaveLength(0);
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    expect(captureException).not.toHaveBeenCalled();
  });
  it('switched off while the pass is on its way: the same', async () => {
    const f = await fixture();
    await billAndStop(f, 'before');
    captureException.mockClear();
    h.beforeIssue = async () => { h.beforeIssue = null; await billing(f, false); };
    await drainContractAutoIssues(later(10 * MINUTE));
    expect(await state(f)).toMatchObject({ invoice: { status: 'draft' }, period: { autoIssueState: 'pending' } });
    await billing(f, true);
    await drainContractAutoIssues(later(20 * MINUTE));
    expect((await state(f)).invoice.status).toBe('sent');
    expect(captureException).not.toHaveBeenCalled();
  });
  it('still off after three days: staff are told, and nothing is issued', async () => {
    const f = await fixture();
    await billAndStop(f, 'before');
    await billing(f, false);
    await drainContractAutoIssues(later(72 * HOUR + MINUTE));
    await billing(f, true);
    await drainContractAutoIssues(later(80 * HOUR));
    const s = await state(f);
    expect(s.invoice.status).toBe('draft');
    expect(s.told).toHaveLength(1);
    expect(s.told[0]!.message).toContain('billing is switched off');
  });
  it('waiting invoices do not take the places of others', async () => {
    const waiting = [];
    for (let i = 0; i < 6; i++) waiting.push(await fixture());
    const ready = await fixture();
    h.stop = 'before'; await runContractBillingSweep(DUE); h.stop = null;
    for (const f of waiting) await billing(f, false);
    await system(() => db.update(contractBillingPeriods).set({ autoIssueNextAttemptAt: later(9 * MINUTE) })
      .where(eq(contractBillingPeriods.contractId, ready.contract.id)));
    await drainContractAutoIssues(later(10 * MINUTE));
    expect((await state(ready)).invoice.status).toBe('sent');
  });
  it.each(['suspended', 'churned'] as const)('a %s organization is billed by the daily run, so a later pass finishes its invoice too', async (status) => {
    const f = await fixture();
    await orgStatus(f, status);
    await billAndStop(f, 'before');
    await drainContractAutoIssues(later(10 * MINUTE));
    expect((await state(f)).invoice).toMatchObject({ status: 'sent', sentAt: expect.any(Date) });
  });
});

describe('staff acted in the meantime', () => {
  const settled = async (f: Fixture) => {
    h.issueCalls = 0; h.sendEmail.mockClear();
    await drainContractAutoIssues(later(10 * MINUTE));
    await drainContractAutoIssues(later(HOUR));
    expect(h.issueCalls).toBe(0);
    expect(h.sendEmail).not.toHaveBeenCalled();
    const s = await state(f);
    expect(s.told).toHaveLength(0);
    return s;
  };
  it('an edited draft stays a draft', async () => {
    const f = await fixture();
    await billAndStop(f, 'before');
    const { invoice } = await state(f);
    await system(() => updateInvoice(invoice.id, { notes: 'Check with the customer first' }, f.actor));
    const s = await settled(f);
    expect(s.invoice.status).toBe('draft');
    expect(s.period.autoIssueState).toBe('left');
  });
  it('an edit that lands while the pass is already on its way still wins', async () => {
    const f = await fixture();
    await billAndStop(f, 'before');
    const { invoice } = await state(f);
    h.beforeIssue = async () => {
      h.beforeIssue = null;
      await runOutsideDbContext(() => system(() => updateInvoice(invoice.id, { notes: 'Just now' }, f.actor)));
    };
    await drainContractAutoIssues(later(10 * MINUTE));
    const s = await state(f);
    expect(s.invoice).toMatchObject({ status: 'draft', notes: 'Just now', invoiceNumber: null });
    expect(s.period.autoIssueState).toBe('left');
    expect(s.numbersUsed).toBe(0);
    expect(h.sendEmail).not.toHaveBeenCalled();
  });
  it('excluding the draft from automatic payment, or including it again, is not an edit: it is still issued and mailed', async () => {
    const f = await fixture();
    await billAndStop(f, 'before');
    const { invoice } = await state(f);
    await system(() => setInvoiceAutopayExcluded(db, invoice.id, true, f.actor));
    await system(() => setInvoiceAutopayExcluded(db, invoice.id, false, f.actor));
    await system(() => setInvoiceAutopayExcluded(db, invoice.id, true, f.actor));
    await drainContractAutoIssues(later(10 * MINUTE));
    expect((await state(f)).invoice).toMatchObject({ status: 'sent', sentAt: expect.any(Date), autopayExcluded: true });
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
  });
  it('an invoice that staff issued by hand is not mailed', async () => {
    const f = await fixture();
    await billAndStop(f, 'before');
    const { invoice } = await state(f);
    await system(() => issueInvoice(invoice.id, f.actor));
    const s = await settled(f);
    expect(s.invoice).toMatchObject({ status: 'sent', sentAt: null });
    expect(s.period).toMatchObject({ autoIssueState: 'left', autoIssuedAt: null });
  });
  it('a voided invoice and a deleted draft are left alone', async () => {
    const voided = await fixture();
    await billAndStop(voided, 'mail');
    const wrong = (await state(voided)).invoice.id;
    await system(() => voidInvoice(wrong, 'Wrong month', {}, voided.actor));
    expect((await settled(voided)).invoice.status).toBe('void');

    const deleted = await fixture();
    await billAndStop(deleted, 'before');
    await system(async () => deleteDraftInvoice((await db.select().from(invoices).where(eq(invoices.orgId, deleted.org.id)))[0]!.id, deleted.actor));
    const s = await settled(deleted);
    expect(s.invoices).toHaveLength(0);
    expect(s.period.autoIssueState).toBe('left');
  });
  it('automatic issue that was switched off stops it, and staff are told that a draft waits', async () => {
    const off = await fixture();
    await billAndStop(off, 'before');
    await system(() => db.update(contracts).set({ autoIssue: false }).where(eq(contracts.id, off.contract.id)));
    h.issueCalls = 0;
    await drainFor(4 * HOUR);
    const s = await state(off);
    expect(h.issueCalls).toBe(0);
    expect(s.invoice.status).toBe('draft');
    expect(s.told).toHaveLength(1);
    expect(s.told[0]!.message).toContain('automatic issue was switched off');
  });
});

describe('Breeze gives up and tells staff', () => {
  it('after three days: nothing is issued or mailed', async () => {
    const f = await fixture();
    await billAndStop(f, 'before');
    h.issueCalls = 0;
    await drainContractAutoIssues(later(72 * HOUR + MINUTE));
    await drainContractAutoIssues(later(80 * HOUR));
    const s = await state(f);
    expect(h.issueCalls).toBe(0);
    expect(h.sendEmail).not.toHaveBeenCalled();
    expect(s.invoice.status).toBe('draft');
    expect(s.period.autoIssueState).toBe('failed');
    expect(s.told).toHaveLength(1);
    expect(s.told[0]).toMatchObject({ type: 'billing', priority: 'high', link: `/billing/invoices/${s.invoice.id}` });
    expect(s.told[0]!.message).toContain('Managed services');
  });
  it('at once when the invoice cannot be issued as it is', async () => {
    const f = await fixture();
    await billAndStop(f, 'before');
    // A background change, so the draft still counts as untouched by staff.
    await system(() => db.update(invoiceLines).set({ customerVisible: false }).where(eq(invoiceLines.orgId, f.org.id)));
    await drainContractAutoIssues(later(10 * MINUTE));
    const s = await state(f);
    expect(s.period).toMatchObject({ autoIssueState: 'failed', autoIssueLastError: 'Invoice has no customer-visible lines' });
    expect(s.told).toHaveLength(1);
    expect(s.told[0]!.message).toContain('Invoice has no customer-visible lines');
  });
  it('an email that never goes out: the invoice stays issued', async () => {
    const f = await fixture();
    await billAndStop(f, 'mail');
    await drainContractAutoIssues(later(73 * HOUR));
    const s = await state(f);
    expect(s.invoice).toMatchObject({ status: 'sent', sentAt: null });
    expect(s.period.autoIssueState).toBe('failed');
    expect(s.told).toHaveLength(1);
    expect(s.told[0]!.title).toContain('email');
  });
});

it.each([
  ['still on the old day', '2027-01-01T05:40:00Z', { issueDate: '2026-12-31', dueDate: '2027-01-14' }, 2026],
  ['on the next day, in the next year', '2027-01-01T06:20:00Z', { issueDate: '2027-01-01', dueDate: '2027-01-15' }, 2027],
] as const)('a partner behind UTC, first try at 23:08 on New Year\'s Eve; the pass comes %s: dates and number are from its own day', async (_name, at, dates, year) => {
  const f = await fixture();
  await system(async () => {
    await db.update(partners).set({ timezone: 'America/Chicago', invoiceTermsDays: 14 }).where(eq(partners.id, f.partner.id));
    await db.update(contracts).set({ startDate: '2026-12-31', nextBillingAt: '2026-12-31' }).where(eq(contracts.id, f.contract.id));
  });
  // Only Date is faked: the timers of the database driver stay real.
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2027-01-01T05:08:00Z'));
    h.stop = 'before';
    await runContractBillingSweep(new Date());
    h.stop = null;
    vi.setSystemTime(new Date(at));
    await drainContractAutoIssues(new Date());
    const s = await state(f);
    expect(s.invoice).toMatchObject({ status: 'sent', ...dates });
    expect(s.invoice.invoiceNumber).toContain(`-${year}-`);
    const used = await system(() => db.execute(sql`SELECT year, counter FROM partner_invoice_sequences WHERE partner_id = ${f.partner.id}`));
    expect(used.map((r) => [Number(r.year), Number(r.counter)])).toEqual([[year, 1]]);
  } finally { vi.useRealTimers(); h.stop = null; }
});

it('no billing contact: issued, and the period says why nothing was emailed', async () => {
  const f = await fixture();
  await system(() => db.update(organizations).set({ billingContact: null }).where(eq(organizations.id, f.org.id)));
  await runContractBillingSweep(DUE);
  const s = await state(f);
  expect(s.invoice.status).toBe('sent');
  expect(s.period).toMatchObject({ autoIssueState: 'done', autoIssueLastError: 'Issued, not emailed: the organization has no billing contact' });
  expect(h.sendEmail).not.toHaveBeenCalled();
});

it('a draft from before this change carries no mark and is never touched', async () => {
  const f = await fixture();
  await billAndStop(f, 'before');
  await system(() => db.update(contractBillingPeriods).set({
    autoIssueState: null, autoIssueOwedAt: null, autoIssueNextAttemptAt: null, autoIssueDraftUpdatedAt: null, autoIssueAttempts: 0,
  }).where(eq(contractBillingPeriods.contractId, f.contract.id)));
  h.issueCalls = 0;
  await drainContractAutoIssues(later(10 * MINUTE));
  await drainContractAutoIssues(later(100 * HOUR));
  expect(h.issueCalls).toBe(0);
  expect((await state(f)).invoice.status).toBe('draft');
  expect(h.sendEmail).not.toHaveBeenCalled();
});

it('automatic payment starts as if the first try had worked', async () => {
  const enroll = (f: Fixture) => system(async () => {
    await db.update(partners).set({ autopayEnabled: true }).where(eq(partners.id, f.partner.id));
    await db.update(organizations).set({ billingAddressCountry: 'US', billingAddressRegion: 'NY' }).where(eq(organizations.id, f.org.id));
    const accountId = `acct_${f.org.id.slice(0, 8)}`;
    const [connection] = await db.insert(stripeConnectAccounts).values({
      partnerId: f.partner.id, stripeAccountId: accountId, status: 'connected', accountCountry: 'US', defaultCurrency: 'USD', keyLast4: 'only',
      apiKey: encryptSecret(['sk', 'test', 'fixture_only'].join('_')), autopayMissingPermissions: [], autopayCapabilitiesCheckedAt: new Date(),
    }).returning();
    const [enrollment] = await db.insert(orgAutopayEnrollments).values({
      orgId: f.org.id, partnerId: f.partner.id, status: 'active', generation: 1, stripeConnectionId: connection!.id, stripeAccountId: accountId,
      stripeCustomerId: 'cus_test', effectiveFrom: new Date('2020-01-01T00:00Z'), requestedAt: new Date(),
    }).returning();
    const [method] = await db.insert(orgPaymentMethods).values({
      orgId: f.org.id, enrollmentId: enrollment!.id, stripePaymentMethodId: `pm_${f.org.id}`, stripeSetupIntentId: `seti_${f.org.id}`, type: 'card',
      cardBrand: 'visa', cardLast4: '4242', cardFunding: 'credit', status: 'active', isAutopayMethod: true,
    }).returning();
    await db.insert(orgAutopayConsents).values({
      orgId: f.org.id, enrollmentId: enrollment!.id, generation: 1, paymentMethodId: method!.id, consentTextVersion: '2026-10-01.v1',
      consentTextHash: 'a'.repeat(64), source: 'setup_page', contactEmail: 'billing@example.test',
      scheduleTerms: { offsetDays: 0, rule: 'later', cap: { enabled: false } },
      feeTerms: { methodType: 'card', cardFeeBps: 0, achFeeAmount: '0.00', feeAttested: true, currency: 'USD' },
    });
  });
  const plan = (f: Fixture) => system(async () => {
    const [schedule] = await db.select().from(invoiceAutopaySchedules).where(eq(invoiceAutopaySchedules.orgId, f.org.id));
    const notices = await db.select().from(billingNoticeOutbox).where(eq(billingNoticeOutbox.orgId, f.org.id));
    return { schedule, notices };
  });
  const direct = await fixture(); await enroll(direct);
  await runContractBillingSweep(DUE);
  const retried = await fixture(); await enroll(retried);
  await billAndStop(retried, 'before');
  expect((await plan(retried)).schedule).toBeUndefined();
  await drainContractAutoIssues(later(10 * MINUTE));

  const [a, b] = [await plan(direct), await plan(retried)];
  for (const p of [a, b]) {
    expect(p.schedule).toMatchObject({ eligible: true, state: 'awaiting_notice', attemptCount: 0 });
    expect(p.notices).toHaveLength(1);
    expect(p.notices[0]).toMatchObject({ kind: 'invoice_autopay', status: 'pending' });
  }
  expect(b.schedule!.collectOn).toBe(a.schedule!.collectOn);
  // The notice carries the invoice to the client; no second, ordinary invoice email.
  expect(h.sendEmail).not.toHaveBeenCalled();
  expect((await state(retried)).period.autoIssueState).toBe('done');
});
